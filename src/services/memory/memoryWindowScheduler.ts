/**
 * B/C window extraction scheduler.
 *
 * V2: four user turns and a 60-second tail; v3: eight user messages and a five-minute tail.
 *
 * Design constraints (from docs/plans/memory-extraction-optimization.md §4.1 §4.2 §7):
 * - Global model concurrency = 1; reuses idleScheduler priority-60 slot.
 * - Does not touch the existing A (v1 queue) path; runs alongside it.
 * - Does not read from Store at dispatch time; scope/sessionId captured at message persist.
 * - Foreground model connection takes priority; scheduler yields when foregroundBusy.
 * - C idle timer fires only after DB ready and after foreground generation ends.
 * - No infinite retry: acquireMemoryWindow handles MAX_ATTEMPTS and lease expiry.
 * - Not called on Web runtime; callers must guard with isWebRuntime().
 */

import { getDatabase, isDatabaseReady } from '@/services/database/db'
import { loadMemories } from '@/services/database/persistence'
import { idleScheduler } from '@/services/idleScheduler'
import { isWebRuntime } from '@/services/runtimeCapabilities'
import { useSettingsStore } from '@/stores/settingsStore'
import type { ChatRequest } from '@/services/ai/types'
import { persistMemoryIntake } from './memoryIntake'
import { acquireMemoryWindow, countPendingMemoryWindowSources, countV3RecoveryPage, deferMemoryWindow, finishMemoryWindow,
  getMemoryWindowGroupForSource, getMemoryWindowRetryAt, listPendingMemoryWindowGroupsPage } from './memoryWindowLedger'
import type { MemoryWindowGroup } from './memoryWindowLedger'
import { buildMemoryWindowInput } from './memoryWindowInput'
import { compareMemoryWindowCandidates, requestMemoryWindowProposals, verifyMemoryWindowProposals } from './memoryWindowModel'
import { prepareMemoryWindowWrite, persistMemoryWindowCandidate } from './memoryWindowPersistence'
import { saveExtractionHistory } from './memoryExtractionHistory'
import { findActiveFactConflict } from './memoryPolicy'
import type { MemoryWindowCandidate } from './memoryWindowCandidates'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface ModelClient {
  chat(request: ChatRequest): Promise<{ content: string; usage?: unknown }>
}

export interface WindowSchedulerGroup {
  /** Captured at message persist time; never read from current Store state. */
  sessionId: string
  /** Normalized workspace scope key (null = global). */
  scopeKey: string | null
}

// ---------------------------------------------------------------------------
// Internal state (module-singleton, no shared closure leaks across tests)
// ---------------------------------------------------------------------------

const scheduledB = new Set<string>()
interface CIdleEntry { group: MemoryWindowGroup; client: ModelClient; timer: ReturnType<typeof setTimeout> | null;
  lastActivityAt: number; retryAt?: number; retryReady: boolean }
const cIdleEntries = new Map<string, CIdleEntry>()
interface RecoveryScan {
  db: ReturnType<typeof getDatabase>
  cancelled: boolean
  resume?: { client: ModelClient; db: ReturnType<typeof getDatabase> }
}
const cRecoveryScheduled = new Map<2 | 3, RecoveryScan>()
let lastActivityAt = 0
let foregroundBusy = false
let activeWindowController: AbortController | null = null
let recoveryClient: ModelClient | null = null

const extractionEnabled = () => useSettingsStore.getState().knowledge.autoMemoryExtractionEnabled
useSettingsStore.subscribe((state, previous) => {
  if (state.knowledge.autoMemoryExtractionEnabled === previous.knowledge.autoMemoryExtractionEnabled) return
  if (!state.knowledge.autoMemoryExtractionEnabled) {
    activeWindowController?.abort('memory_extraction_disabled')
    const scan = cRecoveryScheduled.get(3)
    if (scan) { scan.cancelled = true; scan.resume = undefined }
    for (const entry of cIdleEntries.values()) if (entry.timer !== null) clearTimeout(entry.timer)
    cIdleEntries.clear()
  } else if (recoveryClient) scheduleWindowRecovery(recoveryClient, 3)
})

/** Reset module-local scheduling state for deterministic scheduler tests. */
export function __resetMemoryWindowSchedulerForTests(): void {
  for (const entry of cIdleEntries.values()) if (entry.timer !== null) clearTimeout(entry.timer)
  activeWindowController?.abort('test_reset')
  activeWindowController = null
  cIdleEntries.clear()
  scheduledB.clear()
  cRecoveryScheduled.clear()
  recoveryClient = null
  lastActivityAt = 0
  foregroundBusy = false
}

function groupKey(group: MemoryWindowGroup): string {
  return JSON.stringify([group.policyVersion ?? 2, group.sessionId, group.scopeKey, group.epoch])
}

function versionOf(group: MemoryWindowGroup): 2 | 3 { return group.policyVersion ?? 2 }
function batchSize(group: MemoryWindowGroup): number { return versionOf(group) === 3 ? 8 : 4 }
function idleMs(group: MemoryWindowGroup): number { return versionOf(group) === 3 ? 300_000 : 60_000 }

// ---------------------------------------------------------------------------
// Foreground busy signal
// ---------------------------------------------------------------------------

/** Called by useAiChat before and after each generation to signal foreground state. */
export function setWindowSchedulerForegroundBusy(busy: boolean): void {
  if (foregroundBusy === busy) return
  foregroundBusy = busy
  lastActivityAt = Date.now()
  if (busy) activeWindowController?.abort('foreground_priority')
  for (const [key, entry] of cIdleEntries) {
    if (entry.timer !== null) clearTimeout(entry.timer)
    entry.timer = null
    if (versionOf(entry.group) === 2) entry.lastActivityAt = lastActivityAt
    if (!busy) {
      if (versionOf(entry.group) === 3) {
        void countPendingMemoryWindowSources(entry.group).then(pending => {
          if (pending >= batchSize(entry.group)) scheduleB(entry.group, entry.client)
          else armCIdleTail(key, entry)
        })
      } else armCIdleTail(key, entry)
    }
  }
}

async function runScheduledWindow(group: MemoryWindowGroup, strategy: 'B' | 'C', client: ModelClient,
  groupLastActivityAt = lastActivityAt): Promise<void> {
  if (!isDatabaseReady() || !extractionEnabled()) return
  const controller = new AbortController()
  activeWindowController = controller
  try { await runOneWindow(group, strategy, client, controller.signal, groupLastActivityAt) }
  finally { if (activeWindowController === controller) activeWindowController = null }
}

function armCIdleTail(key: string, entry: CIdleEntry): void {
  if (foregroundBusy || isWebRuntime() || !entry.retryReady || !extractionEnabled()) return
  const remaining = Math.max(idleMs(entry.group) - (Date.now() - entry.lastActivityAt), (entry.retryAt ?? 0) - Date.now(), 0)
  entry.timer = setTimeout(() => {
    entry.timer = null
    if (foregroundBusy) return
    if (!isDatabaseReady()) {
      entry.timer = setTimeout(() => { entry.timer = null; armCIdleTail(key, entry) }, 5_000)
      return
    }
    idleScheduler.enqueueOptional(async () => {
      await runScheduledWindow(entry.group, 'C', entry.client, entry.lastActivityAt)
      const pending = await countPendingMemoryWindowSources(entry.group)
      if (pending >= batchSize(entry.group)) scheduleB(entry.group, entry.client)
      else if (pending > 0) scheduleCIdleTail(entry.group, entry.client, entry.lastActivityAt)
      else if (cIdleEntries.get(key) === entry) cIdleEntries.delete(key)
    }, 60, '长期记忆尾批补偿 C')
  }, remaining)
}

// ---------------------------------------------------------------------------
// Core single-window execution
// ---------------------------------------------------------------------------

async function runOneWindow(group: MemoryWindowGroup, strategy: 'B' | 'C', client: ModelClient, signal: AbortSignal,
  groupLastActivityAt: number): Promise<void> {
  if (signal.aborted || !isDatabaseReady()) return
  const now = Date.now()
  const acquire = await acquireMemoryWindow(group, strategy, 'window-scheduler', {
    now, lastActivityAt: groupLastActivityAt, foregroundBusy,
  })
  if (acquire.kind !== 'claimed') return

  const { claim } = acquire
  try {
    if (signal.aborted) { await deferMemoryWindow(claim, 'foreground', Date.now()); return }
    const built = await buildMemoryWindowInput(claim)
    if (built.kind === 'blocked') { await deferMemoryWindow(claim, 'retry', Date.now()); return }
    if (built.kind === 'lost_lease') return
    if (built.kind !== 'ready') {
      await deferMemoryWindow(claim, 'retry', Date.now())
      return
    }

    if (versionOf(group) === 3 && built.packets.length !== 1) throw new Error('invalid_memory_v3_packet_count')
    const invalidated = new Set(built.invalidatedSourceIds)
    const results: Record<string, 'completed' | 'noop' | 'invalidated' | 'failed'> = {}
    const history: Parameters<typeof saveExtractionHistory>[1] = { modelCalled: false, proposed: 0, rejected: 0, inserted: 0, skipped: 0, decisions: [], rejectionReasons: [] }
    for (const id of claim.record.sourceIds) {
      if (invalidated.has(id)) results[id] = 'invalidated'
    }
    for (const id of built.failedSourceIds ?? []) results[id] = 'failed'

    const scopeKey = (JSON.parse(claim.value) as { scopeKey: string | null }).scopeKey
    const existingMemories = isDatabaseReady()
      ? await loadMemories({ scopeType: scopeKey ? 'project' : 'global', scopeKey: scopeKey ?? undefined })
      : []

    for (const packet of built.packets) {
      if (signal.aborted || !isDatabaseReady()) { await deferMemoryWindow(claim, signal.aborted ? 'foreground' : 'retry', Date.now()); return }
      if (!packet.needsModel) {
        for (const id of packet.newSourceIds) { if (!results[id]) results[id] = 'noop' }
        continue
      }

      const proposals = await requestMemoryWindowProposals(claim, packet, existingMemories, client,
        { signal, foregroundBusy: () => foregroundBusy })
      if (proposals.kind === 'deferred' || proposals.kind === 'lost_lease' || proposals.kind === 'retry') {
        await deferMemoryWindow(claim, proposals.kind === 'deferred' ? 'foreground' : 'retry', Date.now()); return
      }
      if (proposals.kind === 'noop' || proposals.kind === 'oversize') {
        for (const id of packet.newSourceIds) { if (!results[id]) results[id] = proposals.kind === 'oversize' ? 'failed' : 'noop' }
        continue
      }
      if (proposals.kind !== 'proposals') continue
      history.modelCalled = true
      if (proposals.reasons) history.reasons = proposals.reasons
      if (proposals.formatRepaired || claim.record.formatRepairAttempted) history.formatRepaired = true
      history.proposed += proposals.candidates.length + proposals.rejected
      history.rejected += proposals.rejected
      history.rejectionReasons?.push(...(proposals.rejectionReasons ?? []))

      if (!proposals.candidates.length) {
        for (const id of packet.newSourceIds) { if (!results[id]) results[id] = 'noop' }
        continue
      }

      let supportedCandidates: Array<{ candidate: MemoryWindowCandidate; supported: true }>
      let relations: Awaited<ReturnType<typeof compareMemoryWindowCandidates>> | undefined
      if (versionOf(group) === 3) {
        relations = await compareMemoryWindowCandidates(claim, proposals.candidates, existingMemories, client,
          { signal, foregroundBusy: () => foregroundBusy })
        if (relations.kind !== 'compared') {
          await deferMemoryWindow(claim, relations.kind === 'deferred' ? 'foreground' : 'retry', Date.now()); return
        }
        supportedCandidates = proposals.candidates.map(candidate => ({ candidate, supported: true }))
      } else {
        const verified = await verifyMemoryWindowProposals(claim, packet, proposals.candidates, client,
          { signal, foregroundBusy: () => foregroundBusy })
        if (verified.kind === 'deferred' || verified.kind === 'lost_lease' || verified.kind === 'retry') {
          await deferMemoryWindow(claim, verified.kind === 'deferred' ? 'foreground' : 'retry', Date.now()); return
        }
        if (signal.aborted || !isDatabaseReady()) { await deferMemoryWindow(claim, signal.aborted ? 'foreground' : 'retry', Date.now()); return }
        supportedCandidates = verified.kind === 'verified'
          ? verified.verdicts.filter((v): v is { candidate: MemoryWindowCandidate; supported: true } => v.supported)
          : []
      }

      for (const [index, original] of supportedCandidates.entries()) {
        if (signal.aborted || !isDatabaseReady()) { await deferMemoryWindow(claim, signal.aborted ? 'foreground' : 'retry', Date.now()); return }
        try {
          const relation = relations?.kind === 'compared' ? relations.relations[index] : undefined
          if (relation?.action === 'duplicate') {
            const old = existingMemories.find(memory => memory.id === relation.targetId)
            const current = (await loadMemories({ scopeType: 'global' })).find(memory => memory.id === relation.targetId)
            if (!old || !current || current.status !== 'active' || current.content !== old.content || current.updatedAt !== old.updatedAt) {
              await deferMemoryWindow(claim, 'retry', Date.now()); return
            }
            history.skipped++
            history.decisions?.push({ sourceId: original.candidate.primarySourceId, outcome: 'skipped', reason: 'duplicate' })
            continue
          }
          const target = relation?.targetId ? existingMemories.find(memory => memory.id === relation.targetId) : undefined
          const merge = relation?.action === 'enrich' && target && target.source === 'auto_extracted' && !target.locked
            && relation.content ? { target, content: relation.content } : undefined
          const review = relation && relation.action !== 'add' && !merge && target ? target : undefined
          const verdict = review && relation?.action === 'enrich' && relation.content
            ? { ...original, candidate: { ...original.candidate, content: relation.content } } : original
          const replacement = review && (relation?.action === 'replace' || relation?.action === 'review' || relation?.action === 'enrich') ? review : undefined
          const writeRequest = await prepareMemoryWindowWrite(claim, packet, { ...verdict, merge, replacement, related: review }, existingMemories)
          if (!writeRequest) {
            history.skipped++
            const reason = findActiveFactConflict(existingMemories, { ...verdict.candidate, scopeType: verdict.candidate.scope, scopeKey }) ? 'conflict' : 'policy'
            history.decisions?.push({ sourceId: verdict.candidate.primarySourceId, outcome: 'skipped', reason })
            continue
          }
          const outcome = await persistMemoryWindowCandidate(writeRequest)
          if (outcome === 'invalidated' || outcome === 'lost_lease' || (outcome === 'conflict' && versionOf(group) === 2)) {
            await deferMemoryWindow(claim, 'retry', Date.now())
            return
          }
          if (outcome === 'inserted') {
            history.inserted++
            if (writeRequest.merge) {
              const merged = existingMemories.find(memory => memory.id === writeRequest.merge!.id)
              if (merged) { merged.content = writeRequest.memory.content; merged.updatedAt = writeRequest.memory.updatedAt }
            } else if (versionOf(group) === 3 && writeRequest.memory.status === 'active') {
              existingMemories.push({ ...writeRequest.memory, source: 'auto_extracted', locked: false })
            }
          }
          else history.skipped++
          history.decisions?.push(outcome === 'inserted'
            ? { sourceId: verdict.candidate.primarySourceId, outcome: 'inserted', state: writeRequest.memory.status }
            : { sourceId: verdict.candidate.primarySourceId, outcome: 'skipped', reason: outcome === 'conflict' ? 'conflict' : 'duplicate' })
        } catch (err) {
          console.warn('[Memory] window candidate write error', err instanceof Error ? err.message : err)
          await deferMemoryWindow(claim, 'retry', Date.now())
          return
        }
      }
      if (signal.aborted || !isDatabaseReady()) { await deferMemoryWindow(claim, signal.aborted ? 'foreground' : 'retry', Date.now()); return }
      for (const id of packet.newSourceIds) { if (!results[id]) results[id] = 'completed' }
    }

    // Fill any remaining unresolved sources as noop.
    for (const id of claim.record.sourceIds) { if (!results[id]) results[id] = 'noop' }
    const finished = await finishMemoryWindow(claim, results, Date.now())
    if (finished && versionOf(group) === 3) {
      try { await saveExtractionHistory(claim, history) }
      catch { console.warn('[Memory] extraction history unavailable') }
    }
    const pending = await countPendingMemoryWindowSources(group)
    if (pending >= batchSize(group)) scheduleB(group, client)
    else if (pending > 0) scheduleCIdleTail(group, client, cIdleEntries.get(groupKey(group))?.lastActivityAt ?? Date.now())
  } catch (err) {
    console.warn('[Memory] window extraction error', err instanceof Error ? err.message : err)
    try { await deferMemoryWindow(claim, 'retry', Date.now()) } catch { /* lease may already be lost */ }
  }
}

// ---------------------------------------------------------------------------
// B scheduler: fires after each intake registration
// ---------------------------------------------------------------------------

function scheduleB(group: MemoryWindowGroup, client: ModelClient): void {
  if (isWebRuntime() || !extractionEnabled()) return
  const key = groupKey(group)
  if (scheduledB.has(key)) return
  scheduledB.add(key)
  idleScheduler.enqueueOptional(async () => {
    scheduledB.delete(key)
    if (!extractionEnabled()) return
    if (foregroundBusy) {
      scheduleCIdleTail(group, client, cIdleEntries.get(key)?.lastActivityAt ?? Date.now())
      return
    }
    const retryAt = await getMemoryWindowRetryAt(group)
    if (retryAt && retryAt > Date.now()) {
      scheduleCIdleTail(group, client, cIdleEntries.get(key)?.lastActivityAt ?? Date.now())
      return
    }
    await runScheduledWindow(group, 'B', client)
    if (!scheduledB.has(key)) {
      const pending = await countPendingMemoryWindowSources(group)
      const nextAttemptAt = await getMemoryWindowRetryAt(group)
      if (pending >= batchSize(group) && (!nextAttemptAt || nextAttemptAt <= Date.now())) scheduleB(group, client)
      else if (pending > 0) scheduleCIdleTail(group, client, cIdleEntries.get(key)?.lastActivityAt ?? Date.now())
      void scheduleWindowRecovery(client, versionOf(group))
    }
  }, 60, '长期记忆窗口提取 B')
}

// ---------------------------------------------------------------------------
// C idle tail-flush: starts 60 s after last activity
// ---------------------------------------------------------------------------

function scheduleCIdleTail(group: MemoryWindowGroup, client: ModelClient, lastActivityAt = Date.now()): void {
  if (isWebRuntime() || !extractionEnabled()) return
  const key = groupKey(group)
  const previous = cIdleEntries.get(key)
  if (previous?.timer !== null && previous?.timer !== undefined) clearTimeout(previous.timer)
  const entry: CIdleEntry = { group, client, timer: null,
    lastActivityAt: previous ? Math.max(previous.lastActivityAt, lastActivityAt) : lastActivityAt,
    retryAt: previous?.retryAt, retryReady: false }
  cIdleEntries.set(key, entry)
  void getMemoryWindowRetryAt(group).then(retryAt => {
    if (cIdleEntries.get(key) !== entry) return
    entry.retryAt = retryAt ?? undefined
    entry.retryReady = true
    armCIdleTail(key, entry)
  })
}

// ---------------------------------------------------------------------------
// C recovery: scan pending receipts after startup, re-enable, intake and B completion.
// ---------------------------------------------------------------------------

export function scheduleWindowRecovery(client: ModelClient, policyVersion: 2 | 3 = 2): void {
  if (policyVersion === 3) recoveryClient = client
  if (isWebRuntime() || !extractionEnabled() || !isDatabaseReady()) return
  const db = getDatabase()
  const active = cRecoveryScheduled.get(policyVersion)
  if (active) {
    // A replacement request must wait for the in-flight SELECT to settle.
    if (policyVersion === 3 && (active.cancelled || active.db !== db)) {
      active.cancelled = true
      active.resume = { client, db }
    }
    return
  }
  const scan: RecoveryScan = { db, cancelled: false }
  cRecoveryScheduled.set(policyVersion, scan)
  const current = () => !scan.cancelled && cRecoveryScheduled.get(policyVersion) === scan
    && extractionEnabled() && isDatabaseReady() && (policyVersion !== 3 || getDatabase() === db)
  idleScheduler.enqueueOptional(async () => {
    try {
      let cursor: string | null = null
      while (current()) {
        const page = await listPendingMemoryWindowGroupsPage(policyVersion, cursor)
        if (!current()) return
        const counts = policyVersion === 3 && page.groups.length > 1 ? await countV3RecoveryPage(page.groups) : null
        if (!current()) return
        for (const [index, pending] of page.groups.entries()) {
          const actualPending = counts ? counts[index] : await countPendingMemoryWindowSources(pending.group)
          if (!current()) return
          if (actualPending >= batchSize(pending.group)) {
            scheduleB(pending.group, client)
            continue
          }
          scheduleCIdleTail(pending.group, client, pending.lastActivityAt)
        }
        if (!page.nextCursor) break
        cursor = page.nextCursor
      }
    } finally {
      if (cRecoveryScheduled.get(policyVersion) === scan) {
        cRecoveryScheduled.delete(policyVersion)
        if (scan.resume && isDatabaseReady() && scan.resume.db === getDatabase()) {
          scheduleWindowRecovery(scan.resume.client, policyVersion)
        }
      }
    }
  }, 61, '长期记忆启动恢复 C')
}

/** Schedule only v3 global intake receipts created by the atomic chat-message command. */
export async function scheduleGlobalWindowExtraction(sourceId: string, sessionId: string, client: ModelClient): Promise<void> {
  recoveryClient = client
  if (isWebRuntime() || !isDatabaseReady() || !extractionEnabled()) return
  const group = await getMemoryWindowGroupForSource(sourceId, sessionId, null, 3)
  if (!group) return
  const pending = await countPendingMemoryWindowSources(group)
  if (pending >= batchSize(group)) scheduleB(group, client)
  scheduleCIdleTail(group, client, Date.now())
  void scheduleWindowRecovery(client, 3)
}

interface PersistedUserSource {
  id: string
  session_id: string
  role: string
  parent_id: string | null
  content: string
  metadata: string | null
  created_at: number
}

/** Read the already-persisted source and capture the scope before background work. */
export async function schedulePersistedWindowExtraction(sourceId: string, sessionId: string,
  scopeKey: string | null, strategy: 'B' | 'C', client: ModelClient): Promise<void> {
  if (isWebRuntime() || !isDatabaseReady() || !extractionEnabled()) return
  const [source] = await getDatabase().select<PersistedUserSource>(
    "SELECT id, session_id, role, parent_id, content, metadata, created_at FROM chat_messages WHERE id = $1 AND session_id = $2 AND role = 'user'",
    [sourceId, sessionId],
  )
  if (!source || source.parent_id !== null || !Number.isSafeInteger(source.created_at) || source.created_at <= 0) return
  await scheduleWindowExtraction({ id: source.id, sessionId: source.session_id, content: source.content,
    metadata: source.metadata, createdAt: source.created_at },
  { sessionId, scopeKey }, strategy, client)
}

// ---------------------------------------------------------------------------
// Public entry point: called from useAiChat (or conversationCommands) after
// a user message is successfully persisted.
// ---------------------------------------------------------------------------

/**
 * Register a persisted user message into the B/C window pipeline and schedule processing.
 *
 * Must be called AFTER the message is durably stored in SQLite.
 * The scopeKey and sessionId are captured here; they must not be read from Store later.
 */
export async function scheduleWindowExtraction(
  message: { id: string; sessionId: string; content: string; metadata?: string | null; createdAt: number },
  group: WindowSchedulerGroup,
  strategy: 'B' | 'C',
  client: ModelClient,
): Promise<void> {
  if (isWebRuntime() || !isDatabaseReady() || !extractionEnabled()) return
  lastActivityAt = Date.now()
  for (const [key, entry] of cIdleEntries) {
    if (entry.timer !== null) clearTimeout(entry.timer)
    entry.timer = null
    entry.lastActivityAt = lastActivityAt
    armCIdleTail(key, entry)
  }

  try {
    await persistMemoryIntake(
      { id: message.id, sessionId: message.sessionId, content: message.content, metadata: message.metadata, createdAt: message.createdAt },
      group.scopeKey,
    )
  } catch (err) {
    // Non-fatal: intake failure means this message won't enter B/C, but A path still runs.
    console.warn('[Memory] window intake registration failed', err instanceof Error ? err.message : err)
    return
  }

  const ledgerGroup = await getMemoryWindowGroupForSource(message.id, message.sessionId, group.scopeKey)
  if (!ledgerGroup) return
  scheduleB(ledgerGroup, client)
  if (strategy === 'C') scheduleCIdleTail(ledgerGroup, client)
  scheduleWindowRecovery(client)
}
