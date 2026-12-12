// @vitest-environment node
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const harness = vi.hoisted(() => ({
  queue: [] as Array<() => Promise<void>>,
  db: vi.fn(), web: false,
  proposals: vi.fn(async (_claim: unknown) => ({ kind: 'noop' })),
}))
vi.mock('@/services/runtimeCapabilities', () => ({ isWebRuntime: () => harness.web }))
vi.mock('@/services/database/db', () => ({ isDatabaseReady: () => !!harness.db(), getDatabase: harness.db }))
vi.mock('@/services/idleScheduler', () => ({ idleScheduler: {
  enqueueOptional: (fn: () => Promise<void>) => { harness.queue.push(fn); return () => {} },
} }))
vi.mock('@/services/database/persistence', () => ({ loadMemories: async () => [] }))
vi.mock('@/services/memory/memoryExtractionHistory', () => ({ saveExtractionHistory: async () => {} }))
vi.mock('@/services/memory/memoryWindowInput', () => ({
  buildMemoryWindowInput: async ({ record }: { record: { sourceIds: string[] } }) => ({
    kind: 'ready', packets: [{ needsModel: true, newSourceIds: record.sourceIds }], invalidatedSourceIds: [],
  }),
}))
vi.mock('@/services/memory/memoryWindowModel', () => ({ requestMemoryWindowProposals: harness.proposals }))
vi.mock('@/services/memory/memoryWindowPersistence', () => ({}))
vi.mock('@/services/memory/memoryIntake', () => ({}))
import { __resetMemoryWindowSchedulerForTests, scheduleWindowRecovery, setWindowSchedulerForegroundBusy } from '@/services/memory/memoryWindowScheduler'
import { useSettingsStore } from '@/stores/settingsStore'

const client = { chat: vi.fn() }
const bind = (params: unknown[]) => Object.fromEntries(params.map((v, i) => [`$${i + 1}`, v]))
let db: DatabaseSync
const read = (sql: string, params: unknown[] = []) => db.prepare(sql).all(bind(params))
const select = vi.fn(async (sql: string, params: unknown[] = []) => read(sql, params))
function duringCount(callback: () => void) {
  select.mockImplementationOnce(async (sql, params) => read(sql, params))
    .mockImplementationOnce(async (sql, params) => {
      expect(sql).toContain('json_each')
      const rows = read(sql, params)
      callback()
      return rows
    })
}
const adapter = { select, execute: async (sql: string, params: unknown[]) => ({
  rowsAffected: Number(db.prepare(sql).run(bind(params)).changes),
}) }
const uri = 'file:memory-recovery?mode=memory&cache=shared'
const takeJob = () => {
  const job = harness.queue.shift()
  if (!job) throw Error('Expected queued memory job')
  return job()
}
function seed(n: number, session: (i: number) => string, first = 0) {
  const statement = db.prepare('INSERT INTO settings(key, value) VALUES (?, ?)')
  for (let i = first; i < first + n; i++) {
    const sourceId = String(i).padStart(5, '0')
    statement.run('memory-extraction:v3:intake:' + sourceId, JSON.stringify({
      version: 3, sourceId, sessionId: session(i), scopeKey: null, epoch: 0, sequence: i + 1,
      createdAt: Date.now(), sourceFingerprint: 'a'.repeat(64), status: 'pending',
    }))
  }
}

beforeEach(() => {
  db = new DatabaseSync(uri)
  db.exec('CREATE TABLE settings(key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL DEFAULT (unixepoch()))')
  harness.db.mockReturnValue(adapter)
  harness.web = false
  useSettingsStore.getState().updateKnowledgeSettings({ autoMemoryExtractionEnabled: true })
  __resetMemoryWindowSchedulerForTests()
  harness.queue.length = 0
})
afterEach(() => {
  __resetMemoryWindowSchedulerForTests()
  vi.useRealTimers()
  db.close()
})

describe('v3 recovery through the SQLite ledger', () => {
  it('uses one global count query for a full page of 64 groups, then probes an empty page', async () => {
    seed(512, i => 'session-' + i % 64)
    scheduleWindowRecovery(client, 3)
    scheduleWindowRecovery(client, 3)
    await takeJob()
    expect(harness.queue).toHaveLength(64)
    expect(select).toHaveBeenCalledTimes(3)
  })

  it('claims the first group in page order across a 7+1 split, once only', async () => {
    seed(513, i => i < 7 || i === 512 ? 'z' : i < 15 ? 'x' : i < 23 ? 'y' : 'a')
    scheduleWindowRecovery(client, 3)
    await takeJob()
    expect(harness.queue).toHaveLength(4)
    await takeJob()
    expect(harness.proposals).toHaveBeenCalledTimes(1)
    expect(harness.proposals).toHaveBeenCalledWith(expect.objectContaining({
      record: expect.objectContaining({ sessionId: 'z', sourceIds: ['00000', '00001', '00002', '00003', '00004', '00005', '00006', '00512'] }),
    }), expect.anything(), [], client, expect.anything())
    expect(db.prepare("SELECT count(*) AS n FROM settings WHERE json_extract(value, '$.status')='noop'").get()?.n).toBe(8)
    expect(client.chat).not.toHaveBeenCalled()
    expect(harness.queue).toHaveLength(4) // Three other B jobs and the follow-up recovery.
  })

  it.each([0, 8, 511, 512, 513])('keeps the single-session path for %i rows', async n => {
    seed(n, () => 'one')
    scheduleWindowRecovery(client, 3)
    await takeJob()
    expect(select).toHaveBeenCalledTimes(n === 0 ? 1 : n < 512 ? 2 : n === 512 ? 3 : 4)
    expect(harness.queue).toHaveLength(n ? 1 : 0)
    expect(select.mock.calls.some(([sql]) => sql.includes('json_each'))).toBe(false)
  })

  it('keeps the raw cursor even when all 512 rows on a page fail receipt validation', async () => {
    seed(512, () => 'bad')
    db.exec("UPDATE settings SET value=json_set(value, '$.sourceFingerprint', 'bad')")
    seed(8, () => 'valid', 512)
    scheduleWindowRecovery(client, 3)
    await takeJob()
    expect(select).toHaveBeenCalledTimes(3)
    expect(harness.queue).toHaveLength(1)
  })

  it('defers a seven-source tail for five minutes and yields to foreground before claiming', async () => {
    vi.useFakeTimers()
    const start = Date.now()
    seed(7, () => 'tail')
    scheduleWindowRecovery(client, 3)
    await takeJob()
    await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1))
    await vi.advanceTimersByTimeAsync(start + 299_999 - Date.now())
    expect(harness.queue).toHaveLength(0)
    setWindowSchedulerForegroundBusy(true)
    await vi.advanceTimersByTimeAsync(1)
    expect(harness.queue).toHaveLength(0)
    setWindowSchedulerForegroundBusy(false)
    await vi.advanceTimersByTimeAsync(1)
    await takeJob()
    expect(harness.proposals).toHaveBeenCalledTimes(1)
  })

  it('uses fresh global counts on intake and rechecks settled sources at claim time', async () => {
    seed(31, i => String(i % 4))
    const peer = new DatabaseSync(uri)
    try {
      select.mockImplementationOnce(async (sql, params) => {
        const rows = read(sql, params)
        peer.exec(`INSERT INTO settings(key,value) SELECT 'memory-extraction:v3:intake:00031',
          json_set(value, '$.sourceId','00031','$.sequence',32) FROM settings WHERE key='memory-extraction:v3:intake:00027'`)
        return rows
      }).mockImplementationOnce(async (sql, params) => {
        const rows = read(sql, params)
        peer.exec("UPDATE settings SET value=json_set(value, '$.status','completed') WHERE json_extract(value,'$.sessionId')='0'")
        return rows
      })
      scheduleWindowRecovery(client, 3)
      await takeJob()
      expect(harness.queue).toHaveLength(4)
      await takeJob()
      expect(harness.proposals).not.toHaveBeenCalled()
      expect(db.prepare("SELECT count(*) AS n FROM settings WHERE key LIKE '%:window:%'").get()?.n).toBe(0)
    } finally { peer.close() }
  })

  it.each(['disable', 'reopen'])('discards stale counts and resumes once after %s', async mode => {
    seed(32, i => String(i % 4))
    duringCount(() => {
      if (mode === 'disable') {
        useSettingsStore.getState().updateKnowledgeSettings({ autoMemoryExtractionEnabled: false })
        useSettingsStore.getState().updateKnowledgeSettings({ autoMemoryExtractionEnabled: true })
      } else {
        harness.db.mockReturnValue(null)
        scheduleWindowRecovery(client, 3)
        harness.db.mockReturnValue({ ...adapter })
      }
      scheduleWindowRecovery(client, 3)
      expect(harness.queue).toHaveLength(0)
    })
    scheduleWindowRecovery(client, 3)
    await takeJob()
    expect(harness.queue).toHaveLength(1)
    await takeJob()
    expect(harness.queue).toHaveLength(4)
  })

  it('releases recovery after a failed query without falling back to N queries', async () => {
    seed(32, i => String(i % 4))
    duringCount(() => { throw Error('SQLITE_BUSY') })
    scheduleWindowRecovery(client, 3)
    await expect(takeJob()).rejects.toThrow('SQLITE_BUSY')
    expect(select).toHaveBeenCalledTimes(2)
    expect(harness.queue).toHaveLength(0)
    scheduleWindowRecovery(client, 3)
    await takeJob()
    expect(harness.queue).toHaveLength(4)
  })

  it('does not scan on Web, when disabled, or before the DB is ready', () => {
    harness.web = true
    scheduleWindowRecovery(client, 3)
    harness.web = false
    harness.db.mockReturnValue(null)
    scheduleWindowRecovery(client, 3)
    harness.db.mockReturnValue(adapter)
    useSettingsStore.getState().updateKnowledgeSettings({ autoMemoryExtractionEnabled: false })
    scheduleWindowRecovery(client, 3)
    expect(harness.queue).toHaveLength(0)
    expect(select).not.toHaveBeenCalled()
  })
})
