// @vitest-environment node
import { DatabaseSync } from 'node:sqlite'
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import { DB_SCHEMA, REVIEW_DATE_INDEXES } from '@/services/database/schema'
import { annualReportPeriod, defaultReportYear, reportYears } from '@/features/annualReport/reportPeriod'
import { claimAnnualReportInvite, loadAnnualReport } from '@/features/annualReport/annualReportData'

const mocked = vi.hoisted(() => ({ desktop: true, ready: true, select: vi.fn(), execute: vi.fn() }))
vi.mock('@/hooks/useTauri', () => ({ isTauri: () => mocked.desktop }))
vi.mock('@/services/database/db', () => ({
  isDatabaseReady: () => mocked.ready,
  getDatabase: () => ({ select: mocked.select, execute: mocked.execute }),
}))

let sqlite: DatabaseSync
const params = (values: unknown[]) => Object.fromEntries(values.map((v, i) => ['$' + (i + 1), v])) as Record<string, string | number>
const ms = (year: number, month = 0, day = 1) => new Date(year, month, day).getTime()
const current = new Date(2026, 11, 31, 16)
describe('annual local reports on real SQLite with synthetic records', () => {
  beforeEach(() => {
    mocked.desktop = mocked.ready = true
    sqlite = new DatabaseSync(':memory:')
    sqlite.exec(DB_SCHEMA)
    REVIEW_DATE_INDEXES.forEach(sql => sqlite.exec(sql))
    mocked.select.mockReset().mockImplementation(async (sql, values) => sqlite.prepare(sql).all(params(values)))
    mocked.execute.mockReset().mockImplementation(async (sql, values) => ({ rowsAffected: Number(sqlite.prepare(sql).run(params(values)).changes) }))
  })
  afterEach(() => sqlite.close())

  function addMark(id: string, created: number, noteAt: number | null, note: string | null) {
    sqlite.prepare(`INSERT INTO reading_marks
      (id, document_id, document_path, type, start_block_id,start_block_offset,end_block_id,end_block_offset,
        start_offset,end_offset,quote,color,note,note_created_at,created_at,updated_at)
      VALUES (?, 'doc','LOCAL_PATH','highlight','b',0,'b',5,0,5,'SECRET_QUOTE','yellow',?,?,?,?)`).run(id, note, noteAt, created, ms(2026, 3))
  }
  function addMessage(id: string, session: string, role: string, created: number) {
    sqlite.prepare('INSERT OR IGNORE INTO chat_sessions (id,title,created_at,updated_at) VALUES (?,\'SECRET_SESSION\',?,?)').run(session, ms(2025), ms(2027))
    sqlite.prepare('INSERT INTO chat_messages (id,session_id,role,content,created_at) VALUES (?,?,?,\'SECRET_MESSAGE\',?)').run(id, session, role, created)
  }

  it('groups only rows inside local year, normalizes seconds and milliseconds, retains archive and distinct sessions', async () => {
    sqlite.exec(`INSERT INTO usage_daily VALUES ('2025-12-31',40,0),('2026-01-01',70,0),
      ('2026-01-05',20,0),('2026-04-01',0,0),('2026-12-31',50,0),('2027-01-01',120,0)`)
    addMessage('m0', 'a', 'user', ms(2026) - 1)
    addMessage('m1', 'a', 'user', ms(2026) / 1000)
    addMessage('m2', 'a', 'user', ms(2026, 4))
    addMessage('m3', 'b', 'user', ms(2026, 4) / 1000)
    addMessage('m4', 'c', 'assistant', ms(2026, 4))
    addMessage('m5', 'c', 'user', ms(2027))
    addMark('a', ms(2025), ms(2026, 6), 'SECRET_NOTE')
    addMark('b', ms(2026, 4), null, 'OLD_UNDATED')
    addMark('c', ms(2026, 4), ms(2026, 5), '')
    addMark('d', ms(2025), ms(2025), 'OLD_NOTE')
    addMark('e', ms(2026, 3) / 1000, ms(2026, 3) / 1000, 'NEW_NOTE')
    sqlite.prepare(`INSERT INTO reading_artifacts(id,type,title,content,status,created_at,updated_at)
      VALUES ('a','summary','SECRET_TITLE','SECRET_BODY','archived',?,?),
      ('b','note','SECRET_TITLE','SECRET_BODY','active',?,?),
      ('c','question_set','SECRET_TITLE','SECRET_BODY','active',?,?)`).run(
      ms(2026) / 1000, ms(2027), ms(2025), ms(2026), ms(2027), ms(2027),
    )
    const report = await loadAnnualReport(2026, current)
    expect(report.usage).toEqual({ seconds: 140, days: 3, months: [90,null,null,null,null,null,null,null,null,null,null,50] })
    expect(report.chat).toEqual({ messages: 3, conversations: 2, months: [1,null,null,null,2,null,null,null,null,null,null,null] })
    expect(report.marks).toBe(3)
    expect(report.annotatedMarks).toBe(2)
    expect(report.priorMarkNotes).toBe(1)
    expect(report.annotations).toBe(2)
    expect(report.artifacts).toEqual({ summary: 1 })
    expect(report.throughDate).toBe('2026-12-31')
    expect(JSON.stringify(report)).not.toMatch(/SECRET|LOCAL_PATH/)
  })

  it('splits retained marks by note content even without legacy timestamps', async () => {
    addMark('legacy', ms(2026), null, 'note')
    sqlite.prepare('INSERT INTO reading_mark_events VALUES (?, ?), (?, ?)').run('legacy',ms(2026,3),'legacy',ms(2026,5))
    addMark('blank', ms(2026), null, '　\n\t')
    addMark('new', ms(2026), ms(2026), 'note')
    expect(await loadAnnualReport(2026, current)).toMatchObject({
      marks: 3, annotatedMarks: 2, annotations: 1, priorMarkNotes: 0,
    })
  })

  it('never invents zero for missing sections, and ignores future records in current annual report', async () => {
    addMark('old', ms(2025), ms(2026, 2), 'NOTE')
    addMessage('future', 'a', 'user', ms(2026, 10))
    sqlite.exec("INSERT INTO usage_daily VALUES ('2026-12-01',40,0)")
    const report = await loadAnnualReport(2026, new Date(2026, 2, 3))
    expect(report).toMatchObject({ usage: null, chat: null, marks: null, annotations: 1, artifacts: null, throughDate: '2026-03-03' })
  })

  it('claims only Dec 31, only once per year, and only with a retained local record', async () => {
    expect(await claimAnnualReportInvite(2026, current)).toBe(false)
    addMark('old', ms(2025), ms(2026, 2), 'NOTE')
    expect(await claimAnnualReportInvite(2026, new Date(2026, 11, 30))).toBe(false)
    expect(await claimAnnualReportInvite(2026, new Date(2027, 0, 1))).toBe(false)
    const claims = await Promise.all([claimAnnualReportInvite(2026, current), claimAnnualReportInvite(2026, current)])
    expect(claims.filter(Boolean)).toHaveLength(1)
    expect(await claimAnnualReportInvite(2027, new Date(2027, 11, 31))).toBe(false)
    addMessage('new-year', 'valid', 'user', ms(2027))
    expect(await claimAnnualReportInvite(2027, new Date(2027, 11, 31))).toBe(true)
  })

  it('does not silently hide database errors as a sparse report and never queries on Web', async () => {
    mocked.select.mockRejectedValueOnce(new Error('fake database failure'))
    await expect(loadAnnualReport(2026, current)).rejects.toThrow('fake database failure')
    mocked.select.mockClear()
    mocked.desktop = false
    await expect(loadAnnualReport(2026, current)).rejects.toThrow('本机数据库暂不可用')
    expect(await claimAnnualReportInvite(2026, current)).toBe(false)
    expect(mocked.select).not.toHaveBeenCalled()
    expect(mocked.execute).not.toHaveBeenCalled()
  })
})

it('uses inclusive local start, exclusive year end, and shows previous year through Jan 15', () => {
  const january = new Date(2027, 0, 1)
  const period = annualReportPeriod(2026, january)
  expect(period.startMs).toBe(ms(2026))
  expect(period.endMs).toBe(ms(2027))
  expect(period.closedYear).toBe(true)
  expect(reportYears(january)).toEqual([2027, 2026])
  expect(defaultReportYear(january)).toBe(2026)
  expect(defaultReportYear(new Date(2027, 0, 16))).toBe(2027)
  expect(() => annualReportPeriod(2028, january)).toThrow(RangeError)
})
