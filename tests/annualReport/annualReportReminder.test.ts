// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { startAnnualReportReminder } from '@/features/annualReport/annualReportReminder'

const fakes = vi.hoisted(() => ({
  desktop: true, visible: 'visible', focused: true, enabled: true, claim: vi.fn(), notify: vi.fn(), open: vi.fn(), unsubscribe: vi.fn(),
}))
vi.mock('@/hooks/useTauri', () => ({ isTauri: () => fakes.desktop }))
vi.mock('@/services/toast', () => ({ toast: { show: fakes.notify } }))
vi.mock('@/features/annualReport/annualReportData', () => ({ claimAnnualReportInvite: fakes.claim }))
vi.mock('@/features/annualReport/annualReportNavigation', () => ({ requestAnnualReport: fakes.open }))
vi.mock('@/stores/settingsStore', () => ({ useSettingsStore: {
  getState: () => ({ proactiveCare: { enabled: fakes.enabled } }), subscribe: () => fakes.unsubscribe,
} }))

describe('desktop annual-report Toast lifecycle', () => {
  let stop: (() => void) | undefined
  beforeEach(() => {
    vi.useFakeTimers()
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => fakes.visible as DocumentVisibilityState)
    vi.spyOn(document, 'hasFocus').mockImplementation(() => fakes.focused)
    fakes.desktop = fakes.enabled = fakes.focused = true; fakes.visible = 'visible'
    fakes.claim.mockReset().mockResolvedValue(true)
    fakes.notify.mockClear(); fakes.open.mockClear(); fakes.unsubscribe.mockClear()
  })
  afterEach(() => { stop?.(); stop = undefined; vi.useRealTimers(); vi.restoreAllMocks() })
  async function microtasks() { await Promise.resolve(); await Promise.resolve() }

  it('waits for a December 31 launch instead of notifying a running window at midnight', async () => {
    vi.setSystemTime(new Date(2026, 11, 30, 23, 59, 58))
    stop = startAnnualReportReminder()
    expect(fakes.claim).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(3000)
    window.dispatchEvent(new Event('focus'))
    expect(fakes.claim).not.toHaveBeenCalled()
    stop()
    stop = startAnnualReportReminder()
    await microtasks()
    expect(fakes.claim).toHaveBeenCalledTimes(1)
    expect(fakes.notify).toHaveBeenCalledTimes(1)
    const toast = fakes.notify.mock.calls[0][0]
    expect(toast.message).toBe('快来接收2026年度报告~')
    expect(toast.actions[0].label).toBe('立即拆信')
    toast.actions[0].onClick()
    expect(fakes.open).toHaveBeenCalledWith(2026)
    window.dispatchEvent(new Event('focus'))
    document.dispatchEvent(new Event('visibilitychange'))
    await microtasks()
    expect(fakes.notify).toHaveBeenCalledTimes(1)
  })

  it('does not attempt a hidden window until resume; a losing atomic claim is quiet across remount', async () => {
    vi.setSystemTime(new Date(2026, 11, 31, 15))
    fakes.visible = 'hidden'
    stop = startAnnualReportReminder()
    expect(fakes.claim).not.toHaveBeenCalled()
    fakes.visible = 'visible'
    document.dispatchEvent(new Event('visibilitychange'))
    await microtasks()
    expect(fakes.notify).toHaveBeenCalledTimes(1)
    stop()
    fakes.claim.mockResolvedValue(false)
    stop = startAnnualReportReminder()
    await microtasks()
    expect(fakes.claim).toHaveBeenCalledTimes(2)
    expect(fakes.notify).toHaveBeenCalledTimes(1)
  })

  it('does not show the Toast behind another focused application', async () => {
    vi.setSystemTime(new Date(2026, 11, 31, 15))
    fakes.focused = false
    stop = startAnnualReportReminder()
    expect(fakes.claim).not.toHaveBeenCalled()
    fakes.focused = true
    window.dispatchEvent(new Event('focus'))
    await microtasks()
    expect(fakes.notify).toHaveBeenCalledTimes(1)
  })

  it('holds an already claimed toast when the window hides while SQLite is writing', async () => {
    vi.setSystemTime(new Date(2026, 11, 31, 15))
    let databaseWrite!: (claimed: boolean) => void
    fakes.claim.mockReturnValueOnce(new Promise<boolean>(resolve => { databaseWrite = resolve }))
    stop = startAnnualReportReminder()
    fakes.visible = 'hidden'
    databaseWrite(true)
    await microtasks()
    expect(fakes.notify).not.toHaveBeenCalled()
    fakes.visible = 'visible'
    document.dispatchEvent(new Event('visibilitychange'))
    expect(fakes.claim).toHaveBeenCalledTimes(1)
    expect(fakes.notify).toHaveBeenCalledTimes(1)
  })

  it('does not run on Web or if proactive notices are off, nor on January 1', async () => {
    vi.setSystemTime(new Date(2026, 11, 31, 15))
    fakes.desktop = false
    stop = startAnnualReportReminder()
    stop()
    fakes.desktop = true; fakes.enabled = false
    stop = startAnnualReportReminder()
    stop()
    fakes.enabled = true
    vi.setSystemTime(new Date(2027, 0, 1, 12))
    stop = startAnnualReportReminder()
    await microtasks()
    expect(fakes.claim).not.toHaveBeenCalled()
    expect(fakes.notify).not.toHaveBeenCalled()
  })
})
