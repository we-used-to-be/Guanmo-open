import { hasNote } from '@/services/database/markTime'
import { isTauri } from '@/hooks/useTauri'
import { getDatabase, isDatabaseReady } from '@/services/database/db'
import { annualReportPeriod } from './reportPeriod'

export const ARTIFACT_TYPES = ['summary', 'question_set', 'annotation', 'note'] as const
export type ArtifactType = typeof ARTIFACT_TYPES[number]
export interface AnnualReport {
  year: number
  throughDate: string
  closedYear: boolean
  usage: { seconds: number; days: number; months: (number | null)[] } | null
  chat: { messages: number; conversations: number; months: (number | null)[] } | null
  marks: number | null
  annotatedMarks: number
  annotations: number | null
  priorMarkNotes: number
  artifacts: Partial<Record<ArtifactType, number>> | null
}

interface AggregateRow {
  kind: 'usage' | 'messages' | 'sessions' | 'marks' | 'annotations' | ArtifactType
  bucket: number
  value: number
  days: number
}

/* Keep this expression aligned with REVIEW_DATE_INDEXES; SQLite skips out-of-range source data.
 * No content, SQL per-row payload, path, or identifiers are returned to the renderer. */
const millis = (column: 'created_at' | 'note_created_at') => `CASE WHEN ${column} > 100000000000 THEN ${column} ELSE ${column}*1000 END`
const created = millis('created_at')
const noteCreated = millis('note_created_at')
const within = (expression: string) => `(${expression}) >= $3 AND (${expression}) < $4`

export const ANNUAL_REPORT_SQL = `
  WITH bounds(start_date, end_date, start_ms, end_ms) AS (VALUES ($1, $2, $3, $4)),
  months(month, starts, ends) AS (
    VALUES ${Array.from({ length: 12 }, (_, i) => `(${i + 1}, $${i + 5}, $${i + 6})`).join(', ')}
  ),
  user_messages AS MATERIALIZED (
    SELECT session_id, (${created}) AS created_ms
    FROM chat_messages
    WHERE role = 'user' AND ${within(created)}
  )
  SELECT 'usage' AS kind, CAST(substr(date, 6, 2) AS INTEGER) AS bucket,
    SUM(foreground_seconds) AS value, COUNT(*) AS days
    FROM usage_daily WHERE date >= $1 AND date < $2 AND foreground_seconds > 0 GROUP BY bucket
  UNION ALL
  SELECT 'messages', month, COUNT(*), 0 FROM user_messages
    JOIN months ON created_ms >= starts AND created_ms < ends GROUP BY month
  UNION ALL
  SELECT 'sessions', 0, COUNT(DISTINCT session_id), 0 FROM user_messages
  UNION ALL
  SELECT 'marks', ${hasNote} AS bucket, COUNT(*), 0 FROM reading_marks WHERE ${within(created)} GROUP BY bucket
  UNION ALL
  SELECT 'annotations', (${created}) < $3 AS bucket, COUNT(*), 0 FROM reading_marks
    WHERE ${hasNote} AND ${within(noteCreated)} GROUP BY bucket
  UNION ALL
  SELECT type, 0, COUNT(*), 0 FROM reading_artifacts WHERE ${within(created)} GROUP BY type
`

const months = () => Array<number | null>(12).fill(null)
const positive = (value: number) => Number.isSafeInteger(value) && value > 0
const monthIndex = (bucket: number) => Number.isInteger(bucket) && bucket >= 1 && bucket <= 12

export async function loadAnnualReport(year: number, now = new Date()): Promise<AnnualReport> {
  if (!isTauri() || !isDatabaseReady()) throw new Error('本机数据库暂不可用')
  const period = annualReportPeriod(year, now)
  const rows = await getDatabase().select<AggregateRow>(ANNUAL_REPORT_SQL, [
    period.startDate, period.usageEndDate, period.startMs, period.endMs, ...period.monthStarts,
  ])
  const result: AnnualReport = {
    year, throughDate: period.throughDate, closedYear: period.closedYear,
    usage: null, chat: null, marks: null, annotatedMarks: 0, annotations: null, priorMarkNotes: 0, artifacts: null,
  }
  const monthSeconds = months()
  const monthMessages = months()
  let seconds = 0
  let days = 0
  let messages = 0
  let conversations = 0
  for (const row of rows) {
    if (!positive(row.value)) continue
    if (row.kind === 'usage' && monthIndex(row.bucket) && positive(row.days)) {
      monthSeconds[row.bucket - 1] = row.value; seconds += row.value; days += row.days
    } else if (row.kind === 'messages' && monthIndex(row.bucket)) {
      monthMessages[row.bucket - 1] = row.value; messages += row.value
    } else if (row.kind === 'sessions') conversations = row.value
    else if (row.kind === 'marks') {
      result.marks = (result.marks ?? 0) + row.value
      if (row.bucket === 1) result.annotatedMarks = row.value
    } else if (row.kind === 'annotations') {
      result.annotations = (result.annotations ?? 0) + row.value
      if (row.bucket === 1) result.priorMarkNotes = row.value
    } else if ((ARTIFACT_TYPES as readonly string[]).includes(row.kind)) {
      const artifacts = result.artifacts ?? (result.artifacts = {})
      artifacts[row.kind as ArtifactType] = row.value
    }
  }
  if (seconds > 0) result.usage = { seconds, days, months: monthSeconds }
  if (messages > 0) result.chat = { messages, conversations, months: monthMessages }
  return result
}

/** Only the winning writer can show a toast, including across multiple app instances. */
export async function claimAnnualReportInvite(year: number, now: Date): Promise<boolean> {
  if (!isTauri() || !isDatabaseReady() || now.getFullYear() !== year || now.getMonth() !== 11 || now.getDate() !== 31) return false
  const period = annualReportPeriod(year, now)
  const result = await getDatabase().execute(`
    WITH bounds(start_date, end_date, start_ms, end_ms, invite_key) AS (VALUES ($1, $2, $3, $4, $5))
    INSERT OR IGNORE INTO settings (key, value, updated_at)
    SELECT $5, 'true', unixepoch()
    WHERE NOT EXISTS (SELECT 1 FROM settings WHERE key = $5)
      AND (
        EXISTS (SELECT 1 FROM usage_daily WHERE date >= $1 AND date < $2 AND foreground_seconds > 0)
        OR EXISTS (SELECT 1 FROM chat_messages WHERE role = 'user' AND ${within(created)})
        OR EXISTS (SELECT 1 FROM reading_marks WHERE ${within(created)})
        OR EXISTS (SELECT 1 FROM reading_marks WHERE ${hasNote} AND ${within(noteCreated)})
        OR EXISTS (SELECT 1 FROM reading_artifacts WHERE ${within(created)})
      )
  `, [period.startDate, period.usageEndDate, period.startMs, period.endMs, `annual-report:invite:v1:${year}`])
  return result.rowsAffected === 1
}
