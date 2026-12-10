import { isDebugBridgeEnabled } from './debugBridgeAvailability'
import { AI_CHAT_PRESETS, type ChatProtocol } from './ai/types'
import { syncDesktopCredential, useSettingsStore } from '@/stores/settingsStore'

type DebugCommand = (args: unknown) => unknown | Promise<unknown>

type DebugResponse = {
  requestId: string
  status: 'ok' | 'error'
  result?: unknown
  error?: { code: string; message: string }
}

type DebugBridge = {
  protocolVersion: 1
  sessionId: string
  invoke: (requestId: string, name: string, args: unknown) => Promise<DebugResponse>
}

declare global {
  interface Window {
    __GUANMO_DEBUG_BRIDGE__?: DebugBridge
  }
}

const allowedCommands = new Set([
  'document.snapshot',
  'document.edit',
  'document.setMode',
  'document.save',
  'ai.open',
  'ai.configureDeepSeek',
  'ai.context.selection',
  'ai.context.file',
  'ai.context.remove',
  'ai.send',
  'ai.cancel',
  'ai.wait',
  'reading.artifacts.list',
  'reading.artifacts.get',
  'reading.artifacts.save',
  'reading.artifacts.delete',
  'reading.marks.list',
  'reading.marks.create',
  'reading.marks.update',
  'reading.marks.delete',
  'reading.source.navigate',
  'care.prepare',
  'care.advance',
  'care.snapshot',
  'care.setDate',
  'care.resetHoliday',
  'care.resetCooldown',
  'care.check',
])

const commands = new Map<string, DebugCommand>()
const createdArtifactIds = new Set<string>()
const createdMarkIds = new Set<string>()

export function installDebugBridge(): (() => void) | null {
  if (!isDebugBridgeEnabled()) return null
  if (window.__GUANMO_DEBUG_BRIDGE__) throw new Error('debug_bridge_already_installed')

  const requestIds = new Set<string>()
  const closedResponse = (requestId: string): DebugResponse => ({
    requestId,
    status: 'error',
    error: { code: 'bridge_closed', message: 'The Bridge session is closed' },
  })
  const bridge: DebugBridge = {
    protocolVersion: 1,
    sessionId: import.meta.env.VITE_GUANMO_DEBUG_BRIDGE_SESSION_ID || '',
    async invoke(requestId, name, args) {
      if (window.__GUANMO_DEBUG_BRIDGE__ !== bridge) return closedResponse(requestId)
      if (!requestId.trim()) return { requestId, status: 'error', error: { code: 'invalid_request_id', message: 'requestId is required' } }
      if (requestIds.has(requestId)) return { requestId, status: 'error', error: { code: 'duplicate_request_id', message: 'requestId was already used in this session' } }
      requestIds.add(requestId)
      if (!allowedCommands.has(name)) return { requestId, status: 'error', error: { code: 'command_not_allowed', message: 'command is not available' } }
      if (name === 'reading.artifacts.delete' && (!isRecord(args) || typeof args.id !== 'string' || !createdArtifactIds.has(args.id))) {
        return { requestId, status: 'error', error: { code: 'debug_record_not_owned', message: 'Only a reading result created in this Bridge session can be deleted' } }
      }
      if ((name === 'reading.marks.update' || name === 'reading.marks.delete')
        && (!isRecord(args) || typeof args.id !== 'string' || !createdMarkIds.has(args.id))) {
        return { requestId, status: 'error', error: { code: 'debug_record_not_owned', message: 'Only a reading mark created in this Bridge session can be changed' } }
      }
      const command = commands.get(name)
      if (!command && name !== 'ai.configureDeepSeek') return { requestId, status: 'error', error: { code: 'command_not_ready', message: 'command is not registered' } }

      try {
        if (name === 'ai.configureDeepSeek') {
          const preset = AI_CHAT_PRESETS.find((item) => item.key === 'deepseek')
          if (!preset) throw new Error('deepseek_preset_missing')
          useSettingsStore.getState().updateAiConfig({ protocol: preset.protocol as ChatProtocol, provider: preset.provider, baseUrl: preset.baseUrl, chatModel: preset.chatModel ?? '' })
          const synced = await syncDesktopCredential('chat')
          if (!synced) throw new Error('deepseek_configuration_failed')
          return { requestId, status: 'ok', result: { configured: useSettingsStore.getState().ai.apiKeyConfigured === true } }
        }
        const result = await command!(args)
        if (window.__GUANMO_DEBUG_BRIDGE__ !== bridge) return closedResponse(requestId)
        if (name === 'reading.artifacts.save' && isRecord(result) && typeof result.id === 'string') createdArtifactIds.add(result.id)
        if (name === 'reading.marks.create' && isRecord(result) && typeof result.id === 'string') createdMarkIds.add(result.id)
        return { requestId, status: 'ok', result }
      } catch (error) {
        if (window.__GUANMO_DEBUG_BRIDGE__ !== bridge) return closedResponse(requestId)
        const message = error instanceof Error ? error.message : String(error)
        return { requestId, status: 'error', error: { code: getErrorCode(error), message } }
      }
    },
  }

  window.__GUANMO_DEBUG_BRIDGE__ = bridge
  return () => {
    if (window.__GUANMO_DEBUG_BRIDGE__ === bridge) delete window.__GUANMO_DEBUG_BRIDGE__
    commands.clear()
    createdArtifactIds.clear()
    createdMarkIds.clear()
  }
}

export function registerDebugCommands(handlers: Record<string, DebugCommand>): () => void {
  const registered: string[] = []
  for (const [name, handler] of Object.entries(handlers)) {
    if (!allowedCommands.has(name)) throw new Error(`debug_bridge_command_not_allowed:${name}`)
    if (commands.has(name)) throw new Error(`debug_bridge_command_already_registered:${name}`)
    commands.set(name, handler)
    registered.push(name)
  }

  return () => {
    for (const name of registered) {
      if (commands.get(name) === handlers[name]) commands.delete(name)
    }
  }
}

export function hasDebugCommand(name: string): boolean {
  return commands.has(name)
}

function getErrorCode(error: unknown): string {
  if (error instanceof Error && 'code' in error && typeof error.code === 'string') return error.code
  if (error instanceof Error && /^[a-z0-9_:-]+$/.test(error.message)) return error.message
  return 'debug_command_failed'
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
