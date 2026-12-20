import { defaultReportYear, reportYears } from './reportPeriod'

const OPEN_ANNUAL_REPORT = 'guanmo:open-annual-report'

export function requestAnnualReport(year = defaultReportYear(new Date())): void {
  if (year === null || !reportYears(new Date()).includes(year)) return
  window.dispatchEvent(new CustomEvent(OPEN_ANNUAL_REPORT, { detail: year }))
}

export function subscribeAnnualReport(listener: (year: number) => void): () => void {
  function handle(event: Event) {
    const year: unknown = (event as CustomEvent).detail
    if (typeof year === 'number' && reportYears(new Date()).includes(year)) listener(year)
  }
  window.addEventListener(OPEN_ANNUAL_REPORT, handle)
  return () => window.removeEventListener(OPEN_ANNUAL_REPORT, handle)
}
