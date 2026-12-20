import { isTauri } from '@/hooks/useTauri'
import { toast } from '@/services/toast'
import { useSettingsStore } from '@/stores/settingsStore'
import { claimAnnualReportInvite } from './annualReportData'
import { requestAnnualReport } from './annualReportNavigation'
import { FIRST_REPORT_YEAR } from './reportPeriod'

export function annualReportInviteYear(date: Date): number | null {
  const year = date.getFullYear()
  return year >= FIRST_REPORT_YEAR && date.getMonth() === 11 && date.getDate() === 31 ? year : null
}

/** Only a launch on December 31 qualifies, even if the first surface appears later. */
export function startAnnualReportReminder(startedAt = new Date()): () => void {
  const launchYear = annualReportInviteYear(startedAt)
  if (!isTauri() || launchYear === null) return () => undefined
  let stopped = false
  let checking = false
  let shownYear: number | null = null
  let pendingYear: number | null = null
  const allowed = () => !stopped && document.visibilityState === 'visible' && document.hasFocus()
    && useSettingsStore.getState().proactiveCare.enabled
  function showPending() {
    const year = pendingYear
    if (year === null) return
    if (annualReportInviteYear(new Date()) !== year) { pendingYear = null; return }
    if (!allowed()) return
    pendingYear = null
    shownYear = year
    toast.show({
      id: `annual-report:${year}`,
      message: `快来接收${year}年度报告~`,
      duration: 9000,
      type: 'info',
      actions: [{ label: '立即拆信', primary: true, onClick: () => requestAnnualReport(year) }],
    })
  }
  async function check() {
    showPending()
    const date = new Date()
    const year = annualReportInviteYear(date)
    if (year === null || year !== launchYear || shownYear === year || checking || !allowed()) return
    checking = true
    try {
      if (await claimAnnualReportInvite(year, date)) {
        pendingYear = year
        showPending()
      }
    } catch {
      // Reminders never block the app; Settings remains a permanent entry.
    } finally {
      checking = false
    }
  }
  function wake() {
    void check()
  }
  const unsubscribe = useSettingsStore.subscribe((state, previous) => {
    if (state.proactiveCare.enabled && !previous.proactiveCare.enabled) void check()
  })
  document.addEventListener('visibilitychange', wake)
  window.addEventListener('focus', wake)
  wake()
  return () => {
    stopped = true
    document.removeEventListener('visibilitychange', wake)
    window.removeEventListener('focus', wake)
    unsubscribe()
  }
}
