import { isTauri } from '@/hooks/useTauri'
import { loadSetting, persistSetting } from '@/services/database/persistence'
import { checkpointUsageTracking, getLocalDateKey, getUsageSnapshot, queryUsageTodayWithPending, subscribeUsageSnapshot } from '@/services/usageTracking'
import { toast } from '@/services/toast'
import { useSettingsStore } from '@/stores/settingsStore'
import { getHolidayRuleForDateKey, HOLIDAY_RULES } from './proactiveCareHolidays'
import {
  CONTINUOUS_USE_RULE,
  getReachedDurationRules,
  isContinuousResumeWithinGrace,
  selectCareMessage,
  selectHighestPriorityRule,
  USAGE_DURATION_RULES,
  type ProactiveCareRule,
  type ProactiveCareRuleId,
} from './proactiveCareRules'

const STATE_KEY = 'proactive-care:v1'
const DURATION_NOTICE_COOLDOWN_MS = 30 * 60 * 1000

interface ProactiveCareState {
  version: 1
  dateKey: string
  dailyNoticeCount: number
  consumedRuleIds: ProactiveCareRuleId[]
  lastMessageByRule: Partial<Record<ProactiveCareRuleId, string>>
  continuousMs: number
  continuousActive: boolean
  lastActiveAt: number | null
  pausedAt: number | null
  continuousNotified: boolean
  lastDurationNoticeAt: number | null
}

const ruleIds = new Set<ProactiveCareRuleId>([
  ...USAGE_DURATION_RULES.map((rule) => rule.id),
  CONTINUOUS_USE_RULE.id,
  ...HOLIDAY_RULES.map((rule) => rule.id),
])
const dailyRuleIdsToPreserveOnUsageReset = new Set<ProactiveCareRuleId>([
  ...HOLIDAY_RULES.map((rule) => rule.id),
])

let generation = 0
let activeGeneration: number | null = null
let stopUsageSubscription: (() => void) | null = null
let stopSettingsSubscription: (() => void) | null = null
let stopCloseSubscription: (() => void) | null = null
let stopHolidayDateMonitor: (() => void) | null = null
let stopDebugCommands: (() => void) | null = null
let state: ProactiveCareState | null = null
let todayUsageMs = 0
let debugDateKey: string | null = null
const queuedCapturedMsByDate = new Map<string, number>()
let processing: Promise<void> = Promise.resolve()

function getCareDateKey(now = Date.now()): string {
  return debugDateKey ?? getLocalDateKey(new Date(now))
}

function isValidDateKey(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const [year, month, day] = value.split('-').map(Number)
  if (year < 1900 || month < 1 || month > 12 || day < 1 || day > 31) return false
  const date = new Date(year, month - 1, day, 12)
  return date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day
}

function createEmptyState(dateKey = getLocalDateKey()): ProactiveCareState {
  return {
    version: 1,
    dateKey,
    dailyNoticeCount: 0,
    consumedRuleIds: [],
    lastMessageByRule: {},
    continuousMs: 0,
    continuousActive: false,
    lastActiveAt: null,
    pausedAt: null,
    continuousNotified: false,
    lastDurationNoticeAt: null,
  }
}

function normalizeState(value: unknown): ProactiveCareState | null {
  if (!value || typeof value !== 'object') return null
  const source = value as Partial<ProactiveCareState>
  if (source.version !== 1 || typeof source.dateKey !== 'string') return null
  const consumedRuleIds = Array.isArray(source.consumedRuleIds)
    ? source.consumedRuleIds.filter((id): id is ProactiveCareRuleId => typeof id === 'string' && ruleIds.has(id as ProactiveCareRuleId) && id !== CONTINUOUS_USE_RULE.id)
    : []
  const lastMessageByRule: ProactiveCareState['lastMessageByRule'] = {}
  if (source.lastMessageByRule && typeof source.lastMessageByRule === 'object') {
    for (const [id, message] of Object.entries(source.lastMessageByRule)) {
      if (ruleIds.has(id as ProactiveCareRuleId) && typeof message === 'string') {
        lastMessageByRule[id as ProactiveCareRuleId] = message
      }
    }
  }
  const finiteTimestamp = (timestamp: unknown) => typeof timestamp === 'number' && Number.isFinite(timestamp) ? timestamp : null
  return {
    version: 1,
    dateKey: source.dateKey,
    dailyNoticeCount: Number.isInteger(source.dailyNoticeCount)
      ? Math.max(0, source.dailyNoticeCount ?? 0)
      : 0,
    consumedRuleIds,
    lastMessageByRule,
    continuousMs: typeof source.continuousMs === 'number' && Number.isFinite(source.continuousMs)
      ? Math.max(0, source.continuousMs)
      : 0,
    continuousActive: source.continuousActive === true,
    lastActiveAt: finiteTimestamp(source.lastActiveAt),
    pausedAt: finiteTimestamp(source.pausedAt),
    continuousNotified: source.continuousNotified === true,
    lastDurationNoticeAt: finiteTimestamp(source.lastDurationNoticeAt),
  }
}

function enqueue(task: () => Promise<void>): void {
  processing = processing.then(task, task).catch(() => undefined)
}

function enqueueUsageSnapshot(
  snapshot: Parameters<Parameters<typeof subscribeUsageSnapshot>[0]>[0],
  token: number,
): void {
  for (const [date, ms] of snapshot.capturedMsByDate) {
    if (!Number.isFinite(ms) || ms <= 0) continue
    queuedCapturedMsByDate.set(date, (queuedCapturedMsByDate.get(date) ?? 0) + ms)
  }
  enqueue(async () => {
    try {
      await processSnapshot(snapshot, token)
    } finally {
      for (const [date, ms] of snapshot.capturedMsByDate) {
        if (!Number.isFinite(ms) || ms <= 0) continue
        const remaining = (queuedCapturedMsByDate.get(date) ?? 0) - ms
        if (remaining > 0) queuedCapturedMsByDate.set(date, remaining)
        else queuedCapturedMsByDate.delete(date)
      }
    }
  })
}

async function saveState(): Promise<void> {
  if (!state) return
  await persistSetting(STATE_KEY, state)
}

function currentDurationCareEnabled(): boolean {
  const settings = useSettingsStore.getState()
  return settings.usageTracking.enabled
    && settings.proactiveCare.enabled
    && settings.proactiveCare.durationEnabled
}

function markReachedDurationRulesAsConsumed(totalMs: number): void {
  if (!state) return
  for (const rule of getReachedDurationRules(totalMs, state.consumedRuleIds)) {
    state.consumedRuleIds.push(rule.id)
  }
}

function sumCapturedMs(capturedMsByDate: ReadonlyMap<string, number>): number {
  let total = 0
  for (const ms of capturedMsByDate.values()) {
    if (Number.isFinite(ms) && ms > 0) total += ms
  }
  return total
}

function getTodayCapturedMs(capturedMsByDate: ReadonlyMap<string, number>, dateKey: string): number {
  const ms = capturedMsByDate.get(dateKey) ?? 0
  return Number.isFinite(ms) && ms > 0 ? ms : 0
}

async function refreshDateIfNeeded(now: number): Promise<void> {
  if (!state) return
  const dateKey = getCareDateKey(now)
  if (dateKey === state.dateKey) return
  // 串行查询结果已包含运行时队列里的快照增量；先扣除待处理量，
  // 再由各快照逐条累加，避免跨日时重复计入。
  let queuedMs = 0
  const seconds = await queryUsageTodayWithPending(dateKey, () => {
    queuedMs = queuedCapturedMsByDate.get(dateKey) ?? 0
  })
  todayUsageMs = Math.max(0, seconds * 1000 - queuedMs)
  const continuousMs = state.continuousMs
  const next = createEmptyState(dateKey)
  next.lastMessageByRule = state.lastMessageByRule
  next.lastDurationNoticeAt = state.lastDurationNoticeAt
  next.continuousMs = continuousMs
  next.continuousActive = state.continuousActive
  next.lastActiveAt = state.lastActiveAt
  next.pausedAt = state.pausedAt
  next.continuousNotified = state.continuousNotified
  state = next
  markReachedDurationRulesAsConsumed(todayUsageMs)
}

async function showCareNotice(rule: ProactiveCareRule, message: string, token: number): Promise<void> {
  if (token !== activeGeneration) return
  const settings = useSettingsStore.getState().proactiveCare
  if (settings.systemNotificationsEnabled && isTauri()) {
    try {
      const notifications = await import('@/services/readingReminderNotifications')
      const status = await notifications.getWindowsNotificationStatus()
      if (status.supported && status.registered && !status.errorCode) {
        await notifications.showWindowsNotification({ title: '温馨提示', body: message })
        return
      }
    } catch {
      // 系统通知不可用时，继续用应用内提示。
    }
  }
  toast.show({
    id: `proactive-care:${rule.id}:${getCareDateKey()}`,
    title: '温馨提示',
    message,
    type: 'info',
    duration: 7000,
  })
}

async function processSnapshot(
  snapshot: Parameters<Parameters<typeof subscribeUsageSnapshot>[0]>[0],
  token: number,
): Promise<void> {
  if (token !== activeGeneration || !state) return
  const now = Date.now()
  await refreshDateIfNeeded(now)
  if (!state || token !== activeGeneration) return

  if (snapshot.reset) {
    todayUsageMs = 0
    state.consumedRuleIds = state.consumedRuleIds.filter((id) => dailyRuleIdsToPreserveOnUsageReset.has(id))
    state.continuousMs = 0
    state.continuousActive = snapshot.isActive
    state.lastActiveAt = snapshot.isActive ? now : null
    state.pausedAt = snapshot.isActive ? null : now
    state.continuousNotified = false
    await saveState()
  } else {
    const previousActive = state.continuousActive
    const capturedMs = sumCapturedMs(snapshot.capturedMsByDate)
    const capturedBelongsToContinuous = previousActive || (!snapshot.isActive && state.pausedAt !== null)
    if (capturedBelongsToContinuous && capturedMs > 0) state.continuousMs += capturedMs
    todayUsageMs += getTodayCapturedMs(snapshot.capturedMsByDate, state.dateKey)

    if (snapshot.isActive) {
      if (!state.continuousActive) {
        const resumeAt = state.pausedAt ?? state.lastActiveAt
        if (state.continuousMs > 0 && !isContinuousResumeWithinGrace(resumeAt, now)) {
          state.continuousMs = 0
          state.continuousNotified = false
        }
        state.continuousActive = true
        state.pausedAt = null
      }
      state.lastActiveAt = now
    } else if (state.continuousActive) {
      state.continuousActive = false
      state.lastActiveAt = null
      state.pausedAt = now
    }
  }

  const durationCareEnabled = currentDurationCareEnabled()
  if (!durationCareEnabled) {
    markReachedDurationRulesAsConsumed(todayUsageMs)
    state.continuousMs = 0
    state.continuousActive = false
    state.lastActiveAt = null
    state.pausedAt = null
    state.continuousNotified = false
  }

  const reachedDurationRules = durationCareEnabled
    ? getReachedDurationRules(todayUsageMs, state.consumedRuleIds)
    : []
  const durationCandidates: ProactiveCareRule[] = snapshot.isActive ? [...reachedDurationRules] : []
  if (durationCareEnabled) {
    const continuousThresholdMs = CONTINUOUS_USE_RULE.thresholdSeconds * 1000
    let continuousCycles = 0
    while (state.continuousMs >= continuousThresholdMs) {
      state.continuousMs -= continuousThresholdMs
      continuousCycles += 1
    }
    if (snapshot.isActive && continuousCycles > 0) durationCandidates.push(CONTINUOUS_USE_RULE)
  }
  for (const rule of reachedDurationRules) {
    if (!state.consumedRuleIds.includes(rule.id)) state.consumedRuleIds.push(rule.id)
  }
  const settings = useSettingsStore.getState().proactiveCare
  const holidayRule = settings.enabled && settings.holidayEnabled
    ? getHolidayRuleForDateKey(state.dateKey)
    : null
  const selectedHoliday = holidayRule && !state.consumedRuleIds.includes(holidayRule.id) ? holidayRule : null
  if (selectedHoliday && !state.consumedRuleIds.includes(selectedHoliday.id)) {
    state.consumedRuleIds.push(selectedHoliday.id)
  }
  const selectedDuration = selectHighestPriorityRule(durationCandidates)
  const durationCoolingDown = state.lastDurationNoticeAt !== null
    && now < state.lastDurationNoticeAt + DURATION_NOTICE_COOLDOWN_MS
  const showDuration = selectedDuration !== null && !durationCoolingDown

  if (selectedHoliday) {
    state.lastMessageByRule[selectedHoliday.id] = selectCareMessage(selectedHoliday, state.lastMessageByRule[selectedHoliday.id] ?? null)
    state.dailyNoticeCount += 1
  }
  if (showDuration && selectedDuration) {
    state.lastMessageByRule[selectedDuration.id] = selectCareMessage(selectedDuration, state.lastMessageByRule[selectedDuration.id] ?? null)
    state.lastDurationNoticeAt = now
    state.dailyNoticeCount += 1
  }

  await saveState()
  if (selectedHoliday && token === activeGeneration) {
    await showCareNotice(selectedHoliday, state.lastMessageByRule[selectedHoliday.id] ?? '', token)
  }
  if (showDuration && selectedDuration && token === activeGeneration) {
    await showCareNotice(selectedDuration, state.lastMessageByRule[selectedDuration.id] ?? '', token)
  }
}

function restoreContinuousState(saved: ProactiveCareState | null, now: number): Pick<
  ProactiveCareState,
  'continuousMs' | 'continuousActive' | 'lastActiveAt' | 'pausedAt' | 'continuousNotified'
> {
  if (!saved || saved.continuousMs <= 0) {
    return { continuousMs: 0, continuousActive: false, lastActiveAt: null, pausedAt: null, continuousNotified: false }
  }
  const continuousMs = saved.continuousNotified
    ? saved.continuousMs % (CONTINUOUS_USE_RULE.thresholdSeconds * 1000)
    : saved.continuousMs
  const reference = saved.continuousActive ? saved.lastActiveAt : saved.pausedAt
  if (!isContinuousResumeWithinGrace(reference, now)) {
    return { continuousMs: 0, continuousActive: false, lastActiveAt: null, pausedAt: null, continuousNotified: false }
  }
  return {
    continuousMs,
    continuousActive: false,
    lastActiveAt: null,
    pausedAt: now,
    continuousNotified: saved.continuousNotified,
  }
}

function startHolidayDateMonitor(token: number): () => void {
  let stopped = false
  let timer: number | null = null
  const checkCurrentDate = () => {
    if (token !== activeGeneration || !state) return
    const dateKey = getCareDateKey()
    if (dateKey === state.dateKey) {
      const settings = useSettingsStore.getState().proactiveCare
      const holidayRule = getHolidayRuleForDateKey(dateKey)
      if (!settings.enabled || !settings.holidayEnabled || !holidayRule || state.consumedRuleIds.includes(holidayRule.id)) return
    }
    const snapshot = getUsageSnapshot()
    enqueue(() => processSnapshot({ ...snapshot, capturedMsByDate: new Map() }, token))
  }
  const onVisibilityChange = () => {
    if (document.visibilityState === 'visible') checkCurrentDate()
  }
  const onWindowFocus = () => checkCurrentDate()
  const scheduleNextMidnight = () => {
    const now = new Date()
    const nextMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 1)
    timer = window.setTimeout(() => {
      timer = null
      if (stopped) return
      checkCurrentDate()
      scheduleNextMidnight()
    }, Math.max(1, nextMidnight.getTime() - now.getTime()))
  }

  document.addEventListener('visibilitychange', onVisibilityChange)
  window.addEventListener('focus', onWindowFocus)
  scheduleNextMidnight()

  return () => {
    stopped = true
    document.removeEventListener('visibilitychange', onVisibilityChange)
    window.removeEventListener('focus', onWindowFocus)
    if (timer !== null) window.clearTimeout(timer)
  }
}

async function initialize(token: number): Promise<void> {
  try {
    debugDateKey = null
    const [storedValue, todaySeconds] = await Promise.all([
      loadSetting<unknown>(STATE_KEY),
      queryUsageTodayWithPending(),
    ])
    if (token !== activeGeneration) return
    const now = Date.now()
    const dateKey = getLocalDateKey(new Date(now))
    const saved = normalizeState(storedValue)
    state = saved && saved.dateKey === dateKey ? saved : createEmptyState(dateKey)
    if (saved && saved.dateKey !== dateKey) {
      state.lastMessageByRule = saved.lastMessageByRule
      state.lastDurationNoticeAt = saved.lastDurationNoticeAt
    }
    Object.assign(state, restoreContinuousState(saved, now))
    todayUsageMs = todaySeconds * 1000
    markReachedDurationRulesAsConsumed(todayUsageMs)
    state.continuousNotified = false

    stopUsageSubscription = subscribeUsageSnapshot((snapshot) => {
      enqueueUsageSnapshot(snapshot, token)
    })
    stopSettingsSubscription = useSettingsStore.subscribe((next, previous) => {
      const wasEnabled = previous.usageTracking.enabled
        && previous.proactiveCare.enabled
        && previous.proactiveCare.durationEnabled
      const isEnabled = next.usageTracking.enabled
        && next.proactiveCare.enabled
        && next.proactiveCare.durationEnabled
      const holidaySettingsChanged = previous.proactiveCare.enabled !== next.proactiveCare.enabled
        || previous.proactiveCare.holidayEnabled !== next.proactiveCare.holidayEnabled
      if (wasEnabled === isEnabled && !holidaySettingsChanged) return
      enqueue(async () => {
        if (!state || token !== activeGeneration) return
        if (wasEnabled !== isEnabled) {
          if (!isEnabled) {
            markReachedDurationRulesAsConsumed(todayUsageMs)
            state.continuousMs = 0
            state.continuousActive = false
            state.lastActiveAt = null
            state.pausedAt = null
            state.continuousNotified = false
          } else {
            const current = getUsageSnapshot()
            state.continuousActive = current.isActive
            state.lastActiveAt = current.isActive ? Date.now() : null
            state.pausedAt = current.isActive ? null : Date.now()
          }
        }
        await saveState()
        const current = getUsageSnapshot()
        await processSnapshot({ ...current, capturedMsByDate: new Map() }, token)
      })
    })

    const initialSnapshot = getUsageSnapshot()
    if (initialSnapshot.isActive) {
      state.continuousActive = true
      state.pausedAt = null
      state.lastActiveAt = now
    }
    await saveState()
    const { getCurrentWindow } = await import('@tauri-apps/api/window')
    if (token !== activeGeneration) return
    const appWindow = getCurrentWindow()
    stopCloseSubscription = await appWindow.onCloseRequested((event) => {
      event.preventDefault()
      void (async () => {
        const finalize = async () => {
          await checkpointUsageTracking()
          await processing
          if (!state || token !== activeGeneration) return
          if (state.continuousActive) {
            state.continuousActive = false
            state.lastActiveAt = null
            state.pausedAt = Date.now()
          }
          await saveState()
        }
        let timeout: ReturnType<typeof setTimeout> | undefined
        await Promise.race([
          finalize().catch(() => undefined),
          new Promise<void>((resolve) => { timeout = setTimeout(resolve, 1_500) }),
        ])
        if (timeout) clearTimeout(timeout)
        stopCloseSubscription?.()
        stopCloseSubscription = null
        try {
          await appWindow.destroy()
        } catch {
          // If forced destruction is unavailable, removing the listener lets a
          // normal close request finish without re-entering this handler.
          try {
            await appWindow.close()
          } catch {
            // The next user close request can still proceed without this listener.
          }
        }
      })()
    })
    stopHolidayDateMonitor = startHolidayDateMonitor(token)
    if (import.meta.env.DEV && import.meta.env.VITE_GUANMO_DEBUG_BRIDGE === '1') {
      const { registerDebugCommands } = await import('@/services/debugBridge')
      if (token !== activeGeneration) return
      const runDebug = <T>(task: () => Promise<T>): Promise<T> => {
        const result = processing.then(task)
        processing = result.then(() => undefined, () => undefined)
        return result
      }
      const getDebugState = () => {
        const now = Date.now()
        const holidayRule = state ? getHolidayRuleForDateKey(state.dateKey) : null
        return {
          todayUsageMs,
          continuousMs: state
            ? state.continuousMs + (state.continuousActive && state.lastActiveAt !== null ? Math.max(0, now - state.lastActiveAt) : 0)
            : 0,
          continuousActive: state?.continuousActive ?? false,
          pausedForMs: state?.pausedAt == null ? 0 : Math.max(0, now - state.pausedAt),
          dateKey: state?.dateKey ?? null,
          simulatedDate: debugDateKey,
          holidayId: holidayRule?.id ?? null,
          holidayConsumed: holidayRule !== null && state?.consumedRuleIds.includes(holidayRule.id) === true,
          consumedRuleIds: state?.consumedRuleIds ?? [],
          lastDurationNoticeAt: state?.lastDurationNoticeAt,
          cooldownRemainingMs: state?.lastDurationNoticeAt == null
            ? 0
            : Math.max(0, state.lastDurationNoticeAt + DURATION_NOTICE_COOLDOWN_MS - now),
        }
      }
      stopDebugCommands = registerDebugCommands({
        'care.snapshot': () => runDebug(async () => getDebugState()),
        'care.setDate': (args) => runDebug(async () => {
          if (!state || !args || typeof args !== 'object') throw new Error('care_invalid_state')
          const dateKey = (args as Record<string, unknown>).dateKey
          if (dateKey !== null && !isValidDateKey(dateKey)) throw new Error('care_invalid_date')
          const wasSimulated = debugDateKey !== null
          debugDateKey = dateKey
          const nextDateKey = getCareDateKey()
          if (state.dateKey !== nextDateKey || wasSimulated !== (dateKey !== null)) {
            state.dateKey = nextDateKey
            state.dailyNoticeCount = 0
            state.consumedRuleIds = []
            todayUsageMs = 0
          }
          await saveState()
          return getDebugState()
        }),
        'care.resetHoliday': () => runDebug(async () => {
          if (!state) throw new Error('care_invalid_state')
          const holidayRule = getHolidayRuleForDateKey(state.dateKey)
          if (!holidayRule) return getDebugState()
          state.consumedRuleIds = state.consumedRuleIds.filter((id) => id !== holidayRule.id)
          await saveState()
          await processSnapshot({ ...getUsageSnapshot(), capturedMsByDate: new Map() }, token)
          return getDebugState()
        }),
        'care.resetCooldown': () => runDebug(async () => {
          if (!state) throw new Error('care_invalid_state')
          state.lastDurationNoticeAt = null
          await saveState()
          return getDebugState()
        }),
        'care.check': () => runDebug(async () => {
          if (!state) throw new Error('care_invalid_state')
          await processSnapshot({ ...getUsageSnapshot(), capturedMsByDate: new Map() }, token)
          return getDebugState()
        }),
        'care.prepare': (args) => runDebug(async () => {
          if (!state || !args || typeof args !== 'object') throw new Error('care_invalid_state')
          const input = args as Record<string, unknown>
          const totalMs = input.totalMs
          const continuousMs = input.continuousMs
          if (typeof totalMs !== 'number' || !Number.isFinite(totalMs) || totalMs < 0 || totalMs > 12 * 3600_000 || typeof continuousMs !== 'number' || !Number.isFinite(continuousMs) || continuousMs < 0 || continuousMs >= 50 * 60_000) throw new Error('care_invalid_values')
          todayUsageMs = totalMs
          state.continuousMs = continuousMs
          state.continuousActive = getUsageSnapshot().isActive
          state.lastActiveAt = state.continuousActive ? Date.now() : null
          state.pausedAt = state.continuousActive ? null : Date.now()
          state.consumedRuleIds = state.consumedRuleIds.filter((id) => !id.startsWith('usage-duration-'))
          markReachedDurationRulesAsConsumed(totalMs)
          state.lastDurationNoticeAt = input.cooldown === true ? Date.now() : null
          await saveState()
          return getDebugState()
        }),
        'care.advance': (args) => runDebug(async () => {
          if (!state || !args || typeof args !== 'object') throw new Error('care_invalid_state')
          const ms = (args as Record<string, unknown>).ms
          if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0 || ms > 60_000) throw new Error('care_invalid_values')
          const snapshot = getUsageSnapshot()
          await processSnapshot({ ...snapshot, capturedMsByDate: new Map([[state.dateKey, ms]]) }, token)
          return getDebugState()
        }),
      })
    }
    enqueue(() => processSnapshot({ ...initialSnapshot, capturedMsByDate: new Map() }, token))
  } catch {
    if (token === activeGeneration) {
      stopUsageSubscription?.()
      stopUsageSubscription = null
      stopSettingsSubscription?.()
      stopSettingsSubscription = null
      stopCloseSubscription?.()
      stopCloseSubscription = null
      stopHolidayDateMonitor?.()
      stopHolidayDateMonitor = null
      stopDebugCommands?.()
      stopDebugCommands = null
      activeGeneration = null
      console.warn('[ProactiveCare] runtime initialization failed')
    }
  }
}

export async function startProactiveCareRuntime(): Promise<() => void> {
  if (!isTauri()) return () => {}
  const existingGeneration = activeGeneration
  if (existingGeneration !== null) return () => stopProactiveCareRuntime(existingGeneration)
  const token = ++generation
  activeGeneration = token
  await initialize(token)
  return () => stopProactiveCareRuntime(token)
}

function stopProactiveCareRuntime(token: number): void {
  if (activeGeneration !== token) return
  activeGeneration = null
  generation += 1
  stopUsageSubscription?.()
  stopUsageSubscription = null
  stopSettingsSubscription?.()
  stopSettingsSubscription = null
  stopCloseSubscription?.()
  stopCloseSubscription = null
  stopHolidayDateMonitor?.()
  stopHolidayDateMonitor = null
  stopDebugCommands?.()
  stopDebugCommands = null
  debugDateKey = null
}
