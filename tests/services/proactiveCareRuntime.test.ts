import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

type MockSettings = {
  usageTracking: { enabled: boolean }
  proactiveCare: {
    enabled: boolean
    durationEnabled: boolean
    holidayEnabled: boolean
    systemNotificationsEnabled: boolean
  }
}

const mocks = vi.hoisted(() => ({
  listener: null as ((snapshot: { isActive: boolean; capturedMsByDate: ReadonlyMap<string, number>; reset?: boolean }) => void) | null,
  closeListener: null as ((event: { preventDefault: () => void }) => void) | null,
  storedState: null as unknown,
  savedState: null as Record<string, unknown> | null,
  dateKey: '2026-11-21' as string,
  todaySeconds: 0,
  beforeUsageRead: null as null | (() => Promise<void>),
  settings: {
    usageTracking: { enabled: true as boolean },
    proactiveCare: { enabled: true as boolean, durationEnabled: true as boolean, holidayEnabled: true as boolean, systemNotificationsEnabled: false as boolean },
  } as MockSettings,
  settingsListener: null as ((next: MockSettings, previous: MockSettings) => void) | null,
  toastShow: vi.fn(),
  windowsNotificationStatus: { supported: true, registered: true, errorCode: null as string | null },
  windowsNotificationShow: vi.fn(async (_input: { title: string; body: string }) => {}),
  close: vi.fn(async () => {}),
  destroy: vi.fn(async () => {}),
  checkpoint: vi.fn(async () => {}),
  debugCommands: {} as Record<string, (args: unknown) => unknown | Promise<unknown>>,
}))

vi.mock('@/hooks/useTauri', () => ({ isTauri: () => true }))
vi.mock('@/services/database/persistence', () => ({
  loadSetting: vi.fn(async () => mocks.storedState),
  persistSetting: vi.fn(async (_key: string, value: Record<string, unknown>) => {
    mocks.savedState = JSON.parse(JSON.stringify(value)) as Record<string, unknown>
  }),
}))
vi.mock('@/services/usageTracking', () => ({
  checkpointUsageTracking: mocks.checkpoint,
  getLocalDateKey: () => mocks.dateKey,
  getPendingSnapshot: () => new Map(),
  getUsageSnapshot: () => ({ isActive: true }),
  queryUsageToday: vi.fn(async () => mocks.todaySeconds),
  subscribeUsageSnapshot: (listener: typeof mocks.listener) => {
    mocks.listener = (snapshot) => {
      if (!snapshot.reset) {
        for (const [date, capturedMs] of snapshot.capturedMsByDate) {
          if (date === mocks.dateKey) mocks.todaySeconds += Math.floor(capturedMs / 1000)
        }
      }
      listener?.(snapshot)
    }
    return () => { mocks.listener = null }
  },
  queryUsageTodayWithPending: vi.fn(async (_date?: string, onRead?: () => void) => {
    await mocks.beforeUsageRead?.()
    const seconds = mocks.todaySeconds
    onRead?.()
    return seconds
  }),
}))
vi.mock('@/services/toast', () => ({ toast: { show: mocks.toastShow } }))
vi.mock('@/services/readingReminderNotifications', () => ({
  getWindowsNotificationStatus: async () => mocks.windowsNotificationStatus,
  showWindowsNotification: mocks.windowsNotificationShow,
}))
vi.mock('@/stores/settingsStore', () => ({
  useSettingsStore: {
    getState: () => mocks.settings,
    subscribe: (listener: typeof mocks.settingsListener) => {
      mocks.settingsListener = listener
      return () => { mocks.settingsListener = null }
    },
  },
}))
vi.mock('@/services/debugBridge', () => ({
  registerDebugCommands: (handlers: Record<string, (args: unknown) => unknown | Promise<unknown>>) => {
    mocks.debugCommands = handlers
    return () => { mocks.debugCommands = {} }
  },
}))
vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => ({
    onCloseRequested: async (listener: typeof mocks.closeListener) => {
      mocks.closeListener = listener
      return () => { mocks.closeListener = null }
    },
    close: mocks.close,
    destroy: mocks.destroy,
  }),
}))

async function settleRuntimeQueue(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0))
}

let stopRuntime: (() => void) | null = null

function savedSession(continuousMs: number, pausedAt: number, dateKey = '2026-11-21') {
  return {
    version: 1,
    dateKey,
    dailyNoticeCount: 0,
    consumedRuleIds: [],
    lastMessageByRule: {},
    continuousMs,
    continuousActive: false,
    lastActiveAt: null,
    pausedAt,
    continuousNotified: false,
  }
}

describe('proactive care runtime', () => {
  beforeEach(() => {
    vi.resetModules()
    stopRuntime = null
    mocks.listener = null
    mocks.closeListener = null
    mocks.storedState = null
    mocks.savedState = null
    mocks.dateKey = '2026-11-21'
    mocks.todaySeconds = 0
    mocks.beforeUsageRead = null
    mocks.settings = {
      usageTracking: { enabled: true },
      proactiveCare: { enabled: true, durationEnabled: true, holidayEnabled: true, systemNotificationsEnabled: false },
    }
    mocks.settingsListener = null
    mocks.toastShow.mockClear()
    mocks.windowsNotificationStatus = { supported: true, registered: true, errorCode: null }
    mocks.windowsNotificationShow.mockReset()
    mocks.windowsNotificationShow.mockResolvedValue(undefined)
    mocks.close.mockClear()
    mocks.destroy.mockClear()
    mocks.checkpoint.mockClear()
    mocks.debugCommands = {}
  })

  afterEach(() => {
    stopRuntime?.()
    vi.unstubAllEnvs()
  })

  it('continues a session paused within three minutes and warns at 50 minutes', async () => {
    mocks.storedState = savedSession(49 * 60 * 1000, Date.now() - 179_000)
    const runtime = await import('@/services/proactiveCareRuntime')
    const stop = await runtime.startProactiveCareRuntime()
    stopRuntime = stop
    mocks.listener?.({ isActive: true, capturedMsByDate: new Map([['2026-11-21', 60_000]]) })
    await settleRuntimeQueue()
    expect(mocks.toastShow).toHaveBeenCalledTimes(1)
    expect(mocks.toastShow.mock.calls[0]?.[0].id).toContain('continuous-use-50m')
    expect(mocks.toastShow.mock.calls[0]?.[0].message).toBeTruthy()
    stop()
    stopRuntime = null
  })

  it('falls back to an in-app toast when Windows notification permission is disabled', async () => {
    mocks.storedState = savedSession(49 * 60 * 1000, Date.now() - 179_000)
    mocks.settings.proactiveCare.systemNotificationsEnabled = true
    mocks.windowsNotificationShow.mockRejectedValueOnce(new Error('notification_permission_denied'))
    const runtime = await import('@/services/proactiveCareRuntime')
    const stop = await runtime.startProactiveCareRuntime()
    stopRuntime = stop
    mocks.listener?.({ isActive: true, capturedMsByDate: new Map([['2026-11-21', 60_000]]) })

    await vi.waitFor(() => expect(mocks.toastShow).toHaveBeenCalledTimes(1))

    expect(mocks.windowsNotificationShow).toHaveBeenCalledWith({ title: '温馨提示', body: expect.any(String) })
    expect(mocks.toastShow.mock.calls[0]?.[0].id).toContain('continuous-use-50m')
    stop()
    stopRuntime = null
  })

  it('shows a randomized duration message when the daily usage threshold is crossed', async () => {
    mocks.todaySeconds = 59 * 60
    mocks.storedState = savedSession(0, Date.now())
    const runtime = await import('@/services/proactiveCareRuntime')
    const stop = await runtime.startProactiveCareRuntime()
    stopRuntime = stop
    mocks.listener?.({ isActive: true, capturedMsByDate: new Map([['2026-11-21', 60_000]]) })
    await settleRuntimeQueue()
    expect(mocks.toastShow).toHaveBeenCalledTimes(1)
    expect(mocks.toastShow.mock.calls[0]?.[0].id).toContain('usage-duration-60m')
    expect(mocks.savedState?.consumedRuleIds).toContain('usage-duration-60m')
    stop()
    stopRuntime = null
  })

  it('restores legacy milestones without replaying already reached new thresholds', async () => {
    mocks.todaySeconds = 100 * 60
    mocks.storedState = { ...savedSession(0, Date.now()), consumedRuleIds: ['usage-duration-30m', 'usage-duration-90m'] }
    const runtime = await import('@/services/proactiveCareRuntime')
    stopRuntime = await runtime.startProactiveCareRuntime()
    await settleRuntimeQueue()
    expect(mocks.toastShow).not.toHaveBeenCalled()
    expect(mocks.savedState?.consumedRuleIds).toEqual(['usage-duration-60m'])
    mocks.listener?.({ isActive: true, capturedMsByDate: new Map([['2026-11-21', 20 * 60 * 1000]]) })
    await settleRuntimeQueue()
    expect(mocks.toastShow.mock.calls[0]?.[0].id).toContain('usage-duration-120m')
  })

  it('greets on a holiday at startup even when usage tracking is disabled', async () => {
    mocks.dateKey = '2026-02-17'
    mocks.settings.usageTracking.enabled = false
    const runtime = await import('@/services/proactiveCareRuntime')
    const stop = await runtime.startProactiveCareRuntime()
    stopRuntime = stop
    await settleRuntimeQueue()
    expect(mocks.toastShow).toHaveBeenCalledTimes(1)
    expect(mocks.toastShow.mock.calls[0]?.[0].id).toContain('holiday-lunar-new-year')
    expect(mocks.savedState?.consumedRuleIds).toContain('holiday-lunar-new-year')
    stop()
    stopRuntime = null
  })

  it('checks the holiday when local date changes while the app is open', async () => {
    mocks.dateKey = '2026-02-15'
    const runtime = await import('@/services/proactiveCareRuntime')
    const stop = await runtime.startProactiveCareRuntime()
    stopRuntime = stop
    await settleRuntimeQueue()
    expect(mocks.toastShow).not.toHaveBeenCalled()
    mocks.dateKey = '2026-02-17'
    mocks.listener?.({ isActive: true, capturedMsByDate: new Map() })
    await settleRuntimeQueue()
    expect(mocks.toastShow).toHaveBeenCalledTimes(1)
    expect(mocks.toastShow.mock.calls[0]?.[0].id).toContain('holiday-lunar-new-year')
    stop()
    stopRuntime = null
  })

  it('checks the holiday on focus even when usage tracking is disabled', async () => {
    mocks.dateKey = '2026-02-15'
    mocks.settings.usageTracking.enabled = false
    const runtime = await import('@/services/proactiveCareRuntime')
    const stop = await runtime.startProactiveCareRuntime()
    stopRuntime = stop
    await settleRuntimeQueue()
    expect(mocks.toastShow).not.toHaveBeenCalled()
    mocks.dateKey = '2026-02-17'
    window.dispatchEvent(new Event('focus'))
    await vi.waitFor(() => expect(mocks.toastShow).toHaveBeenCalledTimes(1))
    expect(mocks.toastShow.mock.calls[0]?.[0].id).toContain('holiday-lunar-new-year')
    stop()
    stopRuntime = null
  })

  it('shows both holidays and only the unconsumed holiday after restart', async () => {
    mocks.dateKey = '2031-10-01'
    const runtime = await import('@/services/proactiveCareRuntime')
    stopRuntime = await runtime.startProactiveCareRuntime()
    await vi.waitFor(() => expect(mocks.toastShow).toHaveBeenCalledTimes(2))
    expect(mocks.toastShow.mock.calls.map((call) => call[0].id)).toEqual([
      'proactive-care:holiday-national-day:2031-10-01',
      'proactive-care:holiday-mid-autumn:2031-10-01',
    ])
    stopRuntime()
    stopRuntime = null
    mocks.toastShow.mockClear()
    mocks.storedState = { ...savedSession(0, Date.now(), mocks.dateKey), consumedRuleIds: ['holiday-national-day'] }
    stopRuntime = await runtime.startProactiveCareRuntime()
    await vi.waitFor(() => expect(mocks.toastShow).toHaveBeenCalledTimes(1))
    expect(mocks.toastShow.mock.calls[0][0].id).toContain('holiday-mid-autumn')
    window.dispatchEvent(new Event('focus'))
    await settleRuntimeQueue()
    expect(mocks.toastShow).toHaveBeenCalledTimes(1)
  })

  it.each([true, false])('delivers both holidays using available notification channel: %s', async (available) => {
    mocks.dateKey = '2031-10-01'
    mocks.settings.proactiveCare.systemNotificationsEnabled = true
    mocks.windowsNotificationStatus.registered = available
    const runtime = await import('@/services/proactiveCareRuntime')
    stopRuntime = await runtime.startProactiveCareRuntime()
    const delivery = available ? mocks.windowsNotificationShow : mocks.toastShow
    await vi.waitFor(() => expect(delivery).toHaveBeenCalledTimes(2))
  })

  it('does not repeat a holiday already consumed earlier that day', async () => {
    mocks.dateKey = '2026-02-17'
    mocks.storedState = {
      ...savedSession(0, Date.now(), '2026-02-17'),
      dailyNoticeCount: 1,
      consumedRuleIds: ['holiday-lunar-new-year'],
    }
    const runtime = await import('@/services/proactiveCareRuntime')
    const stop = await runtime.startProactiveCareRuntime()
    stopRuntime = stop
    await settleRuntimeQueue()
    expect(mocks.toastShow).not.toHaveBeenCalled()
    stop()
    stopRuntime = null
  })

  it('simulates a holiday date and can reset its consumed state through the debug bridge', async () => {
    vi.stubEnv('VITE_GUANMO_DEBUG_BRIDGE', '1')
    const runtime = await import('@/services/proactiveCareRuntime')
    stopRuntime = await runtime.startProactiveCareRuntime()
    await settleRuntimeQueue()

    await mocks.debugCommands['care.setDate']?.({ dateKey: '2026-02-17' })
    expect(mocks.toastShow).not.toHaveBeenCalled()
    await mocks.debugCommands['care.check']?.({})
    expect(mocks.toastShow).toHaveBeenCalledTimes(1)
    expect(mocks.savedState?.consumedRuleIds).toContain('holiday-lunar-new-year')

    await mocks.debugCommands['care.resetHoliday']?.({})
    expect(mocks.toastShow).toHaveBeenCalledTimes(2)
    expect(mocks.savedState?.consumedRuleIds).toContain('holiday-lunar-new-year')
  })

  it('shows a holiday even after more than four notices that day', async () => {
    mocks.dateKey = '2026-02-17'
    mocks.storedState = {
      ...savedSession(0, Date.now(), '2026-02-17'),
      dailyNoticeCount: 4,
    }
    const runtime = await import('@/services/proactiveCareRuntime')
    const stop = await runtime.startProactiveCareRuntime()
    stopRuntime = stop
    await settleRuntimeQueue()
    expect(mocks.toastShow).toHaveBeenCalledTimes(1)
    expect(mocks.savedState?.consumedRuleIds).toContain('holiday-lunar-new-year')
    expect(mocks.savedState?.dailyNoticeCount).toBe(5)
    stop()
    stopRuntime = null
  })

  it('checks the current holiday when its setting is enabled', async () => {
    mocks.dateKey = '2026-03-03'
    mocks.settings.proactiveCare.holidayEnabled = false
    const runtime = await import('@/services/proactiveCareRuntime')
    const stop = await runtime.startProactiveCareRuntime()
    stopRuntime = stop
    await settleRuntimeQueue()
    expect(mocks.toastShow).not.toHaveBeenCalled()
    const previous = mocks.settings
    const next = {
      ...previous,
      proactiveCare: { ...previous.proactiveCare, holidayEnabled: true },
    }
    mocks.settings = next
    mocks.settingsListener?.(next, previous)
    await vi.waitFor(() => expect(mocks.toastShow).toHaveBeenCalledTimes(1))
    expect(mocks.toastShow.mock.calls[0]?.[0].id).toContain('holiday-lantern-festival')
    stop()
    stopRuntime = null
  })

  it('resets continuity after more than three minutes away', async () => {
    mocks.storedState = savedSession(49 * 60 * 1000, Date.now() - 180_001)
    const runtime = await import('@/services/proactiveCareRuntime')
    const stop = await runtime.startProactiveCareRuntime()
    stopRuntime = stop
    mocks.listener?.({ isActive: true, capturedMsByDate: new Map([['2026-11-21', 60_000]]) })
    await settleRuntimeQueue()
    expect(mocks.toastShow).not.toHaveBeenCalled()
    stop()
    stopRuntime = null
  })

  it('ignores the legacy daily continuous-use marker and starts a new cycle', async () => {
    mocks.storedState = {
      ...savedSession(49 * 60 * 1000, Date.now() - 60_000),
      consumedRuleIds: ['continuous-use-50m'],
      continuousNotified: true,
    }
    const runtime = await import('@/services/proactiveCareRuntime')
    const stop = await runtime.startProactiveCareRuntime()
    stopRuntime = stop
    mocks.listener?.({ isActive: true, capturedMsByDate: new Map([['2026-11-21', 60_000]]) })
    await settleRuntimeQueue()
    expect(mocks.toastShow).toHaveBeenCalledTimes(1)
    expect(mocks.toastShow.mock.calls[0]?.[0].id).toContain('continuous-use-50m')
    expect(mocks.savedState?.continuousMs).toBe(0)
    expect(mocks.savedState?.consumedRuleIds).not.toContain('continuous-use-50m')
    stop()
    stopRuntime = null
  })

  it('resets each continuous cycle even when the next cycle is cooled down', async () => {
    mocks.storedState = savedSession(49 * 60 * 1000, Date.now() - 60_000)
    const runtime = await import('@/services/proactiveCareRuntime')
    stopRuntime = await runtime.startProactiveCareRuntime()
    mocks.listener?.({ isActive: true, capturedMsByDate: new Map([['2026-11-21', 60_000]]) })
    await settleRuntimeQueue()
    expect(mocks.toastShow).toHaveBeenCalledTimes(1)
    expect(mocks.savedState?.continuousMs).toBe(0)

    mocks.listener?.({ isActive: true, capturedMsByDate: new Map([['2026-11-21', 50 * 60 * 1000]]) })
    await settleRuntimeQueue()
    expect(mocks.toastShow).toHaveBeenCalledTimes(1)
    expect(mocks.savedState?.continuousMs).toBe(0)
  })

  it('shows only the highest priority duration notice when milestones coincide', async () => {
    mocks.todaySeconds = 59 * 60
    mocks.storedState = savedSession(49 * 60 * 1000, Date.now() - 60_000)
    const runtime = await import('@/services/proactiveCareRuntime')
    stopRuntime = await runtime.startProactiveCareRuntime()
    mocks.listener?.({ isActive: true, capturedMsByDate: new Map([['2026-11-21', 60_000]]) })
    await settleRuntimeQueue()
    expect(mocks.toastShow).toHaveBeenCalledTimes(1)
    expect(mocks.toastShow.mock.calls[0]?.[0].id).toContain('continuous-use-50m')
    expect(mocks.savedState?.consumedRuleIds).toContain('usage-duration-60m')
    expect(mocks.savedState?.continuousMs).toBe(0)
  })

  it('suppresses duration milestones reached while the window is unfocused without replaying them', async () => {
    mocks.todaySeconds = 59 * 60
    const runtime = await import('@/services/proactiveCareRuntime')
    stopRuntime = await runtime.startProactiveCareRuntime()
    mocks.listener?.({ isActive: false, capturedMsByDate: new Map([['2026-11-21', 60_000]]) })
    await settleRuntimeQueue()
    expect(mocks.toastShow).not.toHaveBeenCalled()
    expect(mocks.savedState?.consumedRuleIds).toContain('usage-duration-60m')
    mocks.listener?.({ isActive: true, capturedMsByDate: new Map() })
    await settleRuntimeQueue()
    expect(mocks.toastShow).not.toHaveBeenCalled()
  })

  it('does not double count queued usage snapshots after a date rollover', async () => {
    mocks.todaySeconds = 0
    const runtime = await import('@/services/proactiveCareRuntime')
    stopRuntime = await runtime.startProactiveCareRuntime()
    mocks.dateKey = '2026-11-22'
    mocks.todaySeconds = 0
    mocks.listener?.({ isActive: false, capturedMsByDate: new Map([['2026-11-22', 30 * 60 * 1000]]) })
    mocks.listener?.({ isActive: false, capturedMsByDate: new Map([['2026-11-22', 30 * 60 * 1000]]) })
    await settleRuntimeQueue()
    expect(mocks.toastShow).not.toHaveBeenCalled()
    expect(mocks.savedState?.consumedRuleIds).toContain('usage-duration-60m')
    expect(mocks.savedState?.consumedRuleIds).not.toContain('usage-duration-120m')
  })

  it('accounts for a snapshot arriving while the rollover baseline is being read', async () => {
    const runtime = await import('@/services/proactiveCareRuntime')
    stopRuntime = await runtime.startProactiveCareRuntime()
    await settleRuntimeQueue()
    let resume!: () => void
    let started!: () => void
    const reading = new Promise<void>((resolve) => { started = resolve })
    const blocked = new Promise<void>((resolve) => { resume = resolve })
    mocks.beforeUsageRead = async () => { started(); await blocked }
    mocks.dateKey = '2026-11-22'
    mocks.listener?.({ isActive: false, capturedMsByDate: new Map([['2026-11-22', 30 * 60 * 1000]]) })
    await reading
    mocks.listener?.({ isActive: false, capturedMsByDate: new Map([['2026-11-22', 30 * 60 * 1000]]) })
    resume()
    await settleRuntimeQueue()
    expect(mocks.savedState?.consumedRuleIds).toContain('usage-duration-60m')
    expect(mocks.savedState?.consumedRuleIds).not.toContain('usage-duration-120m')
    expect(mocks.toastShow).not.toHaveBeenCalled()
  })

  it('lets a holiday display during the duration reminder cooldown', async () => {
    mocks.dateKey = '2026-02-17'
    mocks.todaySeconds = 59 * 60
    mocks.settings.proactiveCare.holidayEnabled = false
    const lastDurationNoticeAt = Date.now() - 60_000
    mocks.storedState = {
      ...savedSession(0, Date.now(), '2026-02-17'),
      lastDurationNoticeAt,
    }
    const runtime = await import('@/services/proactiveCareRuntime')
    stopRuntime = await runtime.startProactiveCareRuntime()
    mocks.settings.proactiveCare.holidayEnabled = true
    mocks.listener?.({ isActive: true, capturedMsByDate: new Map([['2026-02-17', 60_000]]) })
    await settleRuntimeQueue()
    expect(mocks.toastShow).toHaveBeenCalledTimes(1)
    expect(mocks.toastShow.mock.calls[0]?.[0].id).toContain('holiday-lunar-new-year')
    expect(mocks.savedState?.consumedRuleIds).toContain('usage-duration-60m')
    expect(mocks.savedState?.lastDurationNoticeAt).toBe(lastDurationNoticeAt)
  })

  it('restores the 30 minute duration cooldown from persisted state', async () => {
    mocks.dateKey = '2026-11-22'
    mocks.todaySeconds = 59 * 60
    mocks.storedState = {
      ...savedSession(0, Date.now(), '2026-11-21'),
      lastDurationNoticeAt: Date.now() - 29 * 60 * 1000,
    }
    const runtime = await import('@/services/proactiveCareRuntime')
    stopRuntime = await runtime.startProactiveCareRuntime()
    mocks.listener?.({ isActive: true, capturedMsByDate: new Map([['2026-11-22', 60_000]]) })
    await settleRuntimeQueue()
    expect(mocks.toastShow).not.toHaveBeenCalled()
    expect(mocks.savedState?.consumedRuleIds).toContain('usage-duration-60m')
  })

  it('allows a duration reminder exactly at the 30 minute cooldown boundary', async () => {
    const now = 1_800_000_000_000
    vi.spyOn(Date, 'now').mockReturnValue(now)
    mocks.todaySeconds = 59 * 60
    mocks.storedState = {
      ...savedSession(0, now),
      lastDurationNoticeAt: now - 30 * 60 * 1000,
    }
    const runtime = await import('@/services/proactiveCareRuntime')
    stopRuntime = await runtime.startProactiveCareRuntime()
    mocks.listener?.({ isActive: true, capturedMsByDate: new Map([['2026-11-21', 60_000]]) })
    await settleRuntimeQueue()
    expect(mocks.toastShow).toHaveBeenCalledTimes(1)
    expect(mocks.toastShow.mock.calls[0]?.[0].id).toContain('usage-duration-60m')
  })

  it('persists a pause point before allowing a Tauri window close', async () => {
    const runtime = await import('@/services/proactiveCareRuntime')
    const stop = await runtime.startProactiveCareRuntime()
    stopRuntime = stop
    mocks.listener?.({ isActive: true, capturedMsByDate: new Map([['2026-11-21', 30_000]]) })
    await settleRuntimeQueue()
    const preventDefault = vi.fn()
    mocks.closeListener?.({ preventDefault })
    await vi.waitFor(() => expect(mocks.destroy).toHaveBeenCalledTimes(1))
    expect(preventDefault).toHaveBeenCalledTimes(1)
    expect(mocks.savedState?.continuousActive).toBe(false)
    expect(mocks.savedState?.pausedAt).toEqual(expect.any(Number))
    stop()
    stopRuntime = null
  })

  it('clears daily milestones and continuous progress when usage data is cleared', async () => {
    mocks.storedState = {
      ...savedSession(40 * 60 * 1000, Date.now() - 10_000),
      dailyNoticeCount: 2,
      consumedRuleIds: ['usage-duration-30m', 'continuous-use-50m', 'holiday-lantern-festival'],
    }
    const runtime = await import('@/services/proactiveCareRuntime')
    const stop = await runtime.startProactiveCareRuntime()
    stopRuntime = stop
    mocks.listener?.({ isActive: true, capturedMsByDate: new Map(), reset: true })
    await settleRuntimeQueue()
    expect(mocks.savedState?.dailyNoticeCount).toBe(2)
    expect(mocks.savedState?.consumedRuleIds).toEqual(['holiday-lantern-festival'])
    expect(mocks.savedState?.continuousMs).toBe(0)
    stop()
    stopRuntime = null
  })
})
