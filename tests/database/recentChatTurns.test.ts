// @vitest-environment node
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DB_SCHEMA, splitDatabaseSchemaStatements } from '@/services/database/schema'
import type { ChatMessageRow } from '@/services/database/persistence'
import { loadRecentConversationTurns } from '@/services/agent/conversationCommands'

const db = vi.hoisted(() => ({ ready: true, get: vi.fn(), select: vi.fn() }))
vi.mock('@/services/database/db', () => ({ isDatabaseReady: () => db.ready, getDatabase: db.get }))

let sqlite: DatabaseSync
beforeEach(() => {
  sqlite = new DatabaseSync(':memory:')
  for (const statement of splitDatabaseSchemaStatements(DB_SCHEMA)) sqlite.exec(statement)
  db.ready = true
  db.get.mockReset().mockReturnValue({ select: db.select })
  db.select.mockReset().mockImplementation(async (sql: string, params: number[] = []) =>
    sqlite.prepare(sql).all(Object.fromEntries(params.map((value, index) => [`$${index + 1}`, value]))))
})
afterEach(() => sqlite.close())

// Independent reference: the former full-table JS pairing, sorting and title fallback.
function referenceTurns() {
  const titles = new Map(sqlite.prepare('SELECT id, title FROM chat_sessions').all().map(row => [row.id, row.title]))
  const rows = sqlite.prepare('SELECT *, rowid AS message_order FROM chat_messages').all() as unknown as ChatMessageRow[]
  const byId = new Map(rows.map(row => [row.id, row]))
  return rows.flatMap(assistant => {
    if (assistant.role !== 'assistant' || !assistant.parent_id) return []
    const user = byId.get(assistant.parent_id)
    if (!user || user.role !== 'user' || user.session_id !== assistant.session_id) return []
    return [{ user, assistant }]
  }).sort(({ assistant: a }, { assistant: b }) =>
    b.created_at - a.created_at || b.message_order! - a.message_order! || b.id.localeCompare(a.id))
    .map(({ user, assistant }) => [user, assistant].map(row => ({
      ...row, session_title: titles.get(row.session_id) || '历史对话',
    })))
}

async function checkPage(turns: ReturnType<typeof referenceTurns>, offset: number, limit: number) {
  db.select.mockClear()
  const rows = await loadRecentConversationTurns(offset, limit)
  expect(db.select).toHaveBeenCalledTimes(1)
  expect(db.select).toHaveBeenCalledWith(expect.any(String), [limit, offset])
  expect(await db.select.mock.results[0].value).toHaveLength(rows.length)
  expect(rows).toEqual(turns.slice(offset, offset + limit).flat())
  expect(rows.length).toBeLessThanOrEqual(2 * limit)
}

describe('SQLite recent chat turn paging', () => {
  it('pairs by explicit same-session user before paging; repeats shared parents and preserves metadata', async () => {
    sqlite.exec(`
      INSERT INTO chat_sessions (id, title) VALUES ('s', '一 🐾'), ('t', ''), ('other', '  ');
      INSERT INTO chat_messages (id, session_id, role, parent_id, content, metadata, created_at) VALUES
        ('u','s','user',NULL,'问题','{"tags":[]}',10),
        ('z','s','assistant','u','旧','{}',11),
        ('a','s','assistant','u','新🟣','{"sources":["🟢"]}',11),
        ('v','t','user',NULL,'ask',NULL,20),
        ('b','t','assistant','v','answer','not-json',21),
        ('system','s','system',NULL,'system',NULL,30),
        ('','s','user',NULL,'empty id',NULL,31),
        ('empty','s','assistant','','ignored',NULL,32),
        ('null','s','assistant',NULL,'ignored',NULL,33),
        ('orphan','s','assistant','missing','ignored',NULL,34),
        ('cross','s','assistant','v','ignored',NULL,35),
        ('bad','s','assistant','system','ignored',NULL,36),
        ('nested','s','assistant','z','ignored',NULL,37),
        ('w','other','user',NULL,'question',NULL,50),
        ('c','other','assistant','w','reply',NULL,5);
    `)
    const turns = referenceTurns()
    expect(turns.flat().map(row => row.id)).toEqual(['v', 'b', 'u', 'a', 'u', 'z', 'w', 'c'])
    await checkPage(turns, 0, 5)
    await checkPage(turns, 0, 2)
    await checkPage(turns, 2, 2)
    await checkPage(turns, 4, 2)
    // Emulate an old database with a missing session, using only the in-memory fixture.
    sqlite.exec("PRAGMA foreign_keys=OFF; DELETE FROM chat_sessions WHERE id='s'; PRAGMA foreign_keys=ON")
    await checkPage(referenceTurns(), 0, 5)
  })

  it('bounds the bridge result to a single page for 20,004 messages across 200 sessions', async () => {
    const session = sqlite.prepare('INSERT INTO chat_sessions (id, title) VALUES (?, ?)')
    const insert = sqlite.prepare('INSERT INTO chat_messages (id, session_id, role, parent_id, content, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    for (let i = 0; i < 200; i++) session.run(i, `会话${i}`)
    for (let i = 0; i < 10002; i++) {
      insert.run(`u${i}`, i % 200, 'user', null, '匿名问题', i)
      insert.run(`a${i}`, i % 200, 'assistant', `u${i}`, '匿名回复', i)
    }
    const turns = referenceTurns()
    expect(turns).toHaveLength(10002)
    for (const offset of [0, 5000, 10000, 10005]) await checkPage(turns, offset, 5)
  })

  it('does not acquire a database during maintenance or for invalid paging values', async () => {
    db.ready = false
    await expect(loadRecentConversationTurns(0, 5)).resolves.toEqual([])
    db.ready = true
    for (const value of [-1, 0.1, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      await expect(loadRecentConversationTurns(value, 5)).resolves.toEqual([])
      await expect(loadRecentConversationTurns(0, value)).resolves.toEqual([])
    }
    await expect(loadRecentConversationTurns(0, 0)).resolves.toEqual([])
    expect(db.get).not.toHaveBeenCalled()
  })

  it('returns an empty page on empty databases but propagates adapter failures after reconnect', async () => {
    await checkPage([], 0, 5)
    const failure = new Error('unavailable')
    db.get.mockReturnValueOnce({ select: vi.fn().mockRejectedValue(failure) })
    await expect(loadRecentConversationTurns(0, 5)).rejects.toBe(failure)
  })
})
