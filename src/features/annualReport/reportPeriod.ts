export const FIRST_REPORT_YEAR = 2026

/** The app's reporting day is the OS local calendar day, not the learning-day cutoff. */
export function localReportDate(date: Date): string {
  return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')].join('-')
}

export function reportYears(now: Date): number[] {
  const year = now.getFullYear()
  return Number.isInteger(year) && year >= FIRST_REPORT_YEAR
    ? [year, ...(year > FIRST_REPORT_YEAR ? [year - 1] : [])]
    : []
}

export function defaultReportYear(now: Date): number | null {
  const years = reportYears(now)
  if (now.getMonth() === 0 && now.getDate() <= 15 && years.length > 1) return years[1]
  return years[0] ?? null
}

export function annualReportPeriod(year: number, now: Date) {
  const today = now.getTime()
  if (!Number.isFinite(today) || !reportYears(now).includes(year)) {
    throw new RangeError('年度报告日期超出范围')
  }
  const monthStarts = Array.from({ length: 13 }, (_, month) => new Date(year, month, 1))
  const start = monthStarts[0]
  const yearEnd = monthStarts[12]
  const end = new Date(Math.min(yearEnd.getTime(), today + 1))
  const usageEnd = new Date(Math.min(
    yearEnd.getTime(),
    new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime(),
  ))
  return {
    year,
    startDate: localReportDate(start),
    usageEndDate: localReportDate(usageEnd),
    startMs: start.getTime(),
    endMs: end.getTime(),
    monthStarts: monthStarts.map((date) => date.getTime()),
    throughDate: localReportDate(new Date(end.getTime() - 1)),
    closedYear: year < now.getFullYear(),
  }
}
