import { isTauri } from '@/hooks/useTauri'
import { desktopConnection, syncDesktopCredential, useSettingsStore, isChatCredentialWritePending } from '@/stores/settingsStore'
import { configureApiConnection } from '@/services/secureStorage'
import { connectionIdentity } from './apiConnection'
import { reviewTargetKey } from './ai/modelCapabilities'
import type { AiConfig } from './ai/types'
import { toast } from '@/services/toast'

import { pendingLegacyCredentials, acknowledgeLegacyCredential } from './legacyApiCredentials'

let hydrationPromise: Promise<void> | null = null
const chatIdentity = () => connectionIdentity(desktopConnection('chat'))
const chatEpoch = () => useSettingsStore.getState().ai.credentialVersion
let chatProbe: { identity: string; version?: number; ok: boolean } | undefined
const migrationIdentity = (connection: ReturnType<typeof desktopConnection>) =>
  reviewTargetKey({ ...connection, protocol: connection.protocol as AiConfig['protocol'], chatModel: 'credential' }) ?? connectionIdentity(connection)
// Capture original targets before a user can switch presets; legacy DPAPI slots have no target metadata.
let originalTargets = (['chat', 'embedding', 'search'] as const).map(kind => desktopConnection(kind))

async function hydrateSettingsSecretsOnce(): Promise<boolean> {
  if (!isTauri()) return true
  const failedKinds = new Set<string>()
  const failedChatTargets = new Set<string>()
  for (const entry of pendingLegacyCredentials()) {
    if (!entry.connection.baseUrl) continue
    try {
      await configureApiConnection(entry.connection, { value: entry.value, importLegacy: true })
      acknowledgeLegacyCredential(entry)
    } catch {
      failedKinds.add(entry.connection.kind)
      if (entry.connection.kind === 'chat') failedChatTargets.add(migrationIdentity(entry.connection))
    }
  }
  const pendingTargets: typeof originalTargets = []
  for (const connection of originalTargets) {
    if (!connection.baseUrl) continue
    try {
      await configureApiConnection(connection, { migrateLegacy: true })
    } catch {
      pendingTargets.push(connection)
      failedKinds.add(connection.kind)
      if (connection.kind === 'chat') failedChatTargets.add(migrationIdentity(connection))
    }
  }
  originalTargets = pendingTargets
  let syncedKinds = 0
  for (const kind of ['chat', 'embedding', 'search'] as const) {
    const connection = desktopConnection(kind)
    if (!connection.baseUrl) continue
    const identity = connectionIdentity(connection)
    let ok = false
    try {
      ok = await syncDesktopCredential(kind)
      if (ok) syncedKinds += 1
      else failedKinds.add(kind)
    } catch {
      failedKinds.add(kind)
    }
    if (kind === 'chat') chatProbe = { identity, version: chatEpoch(),
      ok: ok && identity === chatIdentity() && !failedChatTargets.has(migrationIdentity(connection)) }
  }
  if (failedKinds.size) {
    const labels = { chat: '对话', embedding: 'Embedding', search: '搜索' }
    const failed = (['chat', 'embedding', 'search'] as const).filter(kind => failedKinds.has(kind)).map(kind => labels[kind]).join('、')
    const message = `${failed} API 安全配置恢复失败，旧数据已保留，请在设置中重试`
    toast.error(message)
    if (!syncedKinds) throw new Error(message)
  }
  return failedKinds.size === 0
}

export function ensureSettingsSecretsHydrated(): Promise<void> {
  if (!hydrationPromise) {
    hydrationPromise = hydrateSettingsSecretsOnce().then((complete) => {
      // Let consumers initialize valid connections; retry retained failures on the next call.
      if (!complete) hydrationPromise = null
    }).catch((error: unknown) => {
      hydrationPromise = null
      throw error
    })
  }
  return hydrationPromise
}

/** Ordinary chat and review require the selected destination's own confirmation.
 * Unrelated embedding/search recovery and earlier presets remain best-effort. */
export async function ensureChatSecretsHydrated(): Promise<void> {
  if (!isTauri()) return
  const identity = chatIdentity()
  const failure = () => new Error('无法确认当前 AI 对话凭据，请在设置中重试。')
  try { await ensureSettingsSecretsHydrated() } catch { /* check chat's actual result below */ }
  if (identity !== chatIdentity() || isChatCredentialWritePending()) throw failure()
  if (chatProbe?.identity === identity && !chatProbe.ok) throw failure()
  if (chatProbe?.identity === identity && chatProbe.version === chatEpoch()) return
  // A completed generic hydration may predate a preset/credential change.
  // Confirm that exact current target once rather than treating cached hydration as authorization.
  let ok = false
  try { ok = await syncDesktopCredential('chat') } catch { /* fail closed */ }
  ok = ok && identity === chatIdentity() && !isChatCredentialWritePending()
  chatProbe = { identity, version: chatEpoch(), ok }
  if (!ok) { hydrationPromise = null; throw failure() }
}

export function hydrateSettingsSecrets(): Promise<void> {
  return ensureSettingsSecretsHydrated()
}

export function resetSettingsSecretsHydrationForTest(): void {
  hydrationPromise = null
  chatProbe = undefined
  originalTargets = (['chat', 'embedding', 'search'] as const).map(kind => desktopConnection(kind))
}
