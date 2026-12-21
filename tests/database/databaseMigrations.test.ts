// @vitest-environment node
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { initializeDatabaseSchema } from '@/services/database/db'
import {
  CURRENT_DB_SCHEMA_VERSION,
  DB_LEGACY_BACKFILL_STATEMENTS,
  DB_MIGRATIONS,
  DB_POST_MIGRATION_STATEMENTS,
} from '@/services/database/schema'

class FakeSchemaDatabase {
  userVersion: number
  existingSchema: boolean
  columns = new Map<string, Set<string>>()
  executed: string[] = []
  selected: string[] = []

  constructor(options: { userVersion?: number; existingSchema?: boolean; missing?: string[] } = {}) {
    this.userVersion = options.userVersion ?? 0
    this.existingSchema = options.existingSchema ?? false
    for (const migration of DB_MIGRATIONS) {
      const set = this.columns.get(migration.table) ?? new Set<string>()
      if (!options.missing?.includes(`${migration.table}.${migration.column}`)) set.add(migration.column)
      this.columns.set(migration.table, set)
    }
  }

  async select<T>(sql: string): Promise<T[]> {
    this.selected.push(sql)
    if (sql === 'PRAGMA user_version') return [{ user_version: this.userVersion }] as T[]
    if (sql.includes('sqlite_master')) return (this.existingSchema ? [{ name: 'documents' }] : []) as T[]
    const table = sql.match(/PRAGMA table_info\(([^)]+)\)/)?.[1]
    if (table) return [...(this.columns.get(table) ?? [])].map((name) => ({ name })) as T[]
    throw new Error(`Unexpected select: ${sql}`)
  }

  async execute(sql: string): Promise<{ rowsAffected: number }> {
    this.executed.push(sql)
    const version = sql.match(/^PRAGMA user_version = (\d+)$/)?.[1]
    if (version) this.userVersion = Number(version)
    const alter = DB_MIGRATIONS.find((migration) => migration.sql === sql)
    if (alter) {
      const set = this.columns.get(alter.table) ?? new Set<string>()
      set.add(alter.column)
      this.columns.set(alter.table, set)
    }
    return { rowsAffected: 0 }
  }

  async close(): Promise<void> {}
}

describe('database schema versioning', () => {
  it('creates a new database at the latest version without historical probes or backfill', async () => {
    const database = new FakeSchemaDatabase()

    await initializeDatabaseSchema(database)

    expect(database.userVersion).toBe(CURRENT_DB_SCHEMA_VERSION)
    expect(database.selected.some((sql) => sql.startsWith('PRAGMA table_info'))).toBe(false)
    expect(database.executed).not.toContain(DB_LEGACY_BACKFILL_STATEMENTS[0])
  })

  it('upgrades an unversioned legacy database once and applies only missing columns', async () => {
    const missing = ['chat_messages.parent_id', 'chunks.heading']
    const database = new FakeSchemaDatabase({ existingSchema: true, missing })

    await initializeDatabaseSchema(database)

    expect(database.userVersion).toBe(CURRENT_DB_SCHEMA_VERSION)
    expect(database.executed).toContain(DB_MIGRATIONS.find((item) => item.column === 'parent_id')?.sql)
    expect(database.executed).toContain(DB_MIGRATIONS.find((item) => item.column === 'heading')?.sql)
    expect(database.executed.filter((sql) => DB_MIGRATIONS.some((item) => item.sql === sql))).toHaveLength(2)
    expect(database.executed).toContain(DB_LEGACY_BACKFILL_STATEMENTS[0])
    const parentMigrationIndex = database.executed.indexOf(
      DB_MIGRATIONS.find((item) => item.column === 'parent_id')!.sql,
    )
    const parentIndexIndex = database.executed.findIndex((sql) => sql.includes('idx_chat_messages_parent_id'))
    expect(parentMigrationIndex).toBeLessThan(parentIndexIndex)
  })

  it('does no schema traversal or historical backfill after the version gate is current', async () => {
    const database = new FakeSchemaDatabase({
      userVersion: CURRENT_DB_SCHEMA_VERSION,
      existingSchema: true,
    })

    await initializeDatabaseSchema(database)

    expect(database.selected).toEqual(['PRAGMA user_version'])
    expect(database.executed).toEqual([])
  })

  it('upgrades version 2 by creating and rebuilding the derived FTS index before advancing the version', async () => {
    const database = new FakeSchemaDatabase({ userVersion: 2, existingSchema: true })

    await initializeDatabaseSchema(database)

    const createIndex = database.executed.indexOf(DB_POST_MIGRATION_STATEMENTS[1])
    const rebuild = database.executed.indexOf(DB_POST_MIGRATION_STATEMENTS.at(-1)!)
    expect(createIndex).toBeGreaterThanOrEqual(0)
    expect(rebuild).toBeGreaterThan(createIndex)
    expect(database.executed.at(-1)).toBe(`PRAGMA user_version = ${CURRENT_DB_SCHEMA_VERSION}`)
  })

  it('keeps version 2 when the FTS rebuild fails so the upgrade can retry', async () => {
    const database = new FakeSchemaDatabase({ userVersion: 2, existingSchema: true })
    const originalExecute = database.execute.bind(database)
    database.execute = async (sql: string) => {
      if (sql === DB_POST_MIGRATION_STATEMENTS.at(-1)) throw new Error('FTS rebuild failed')
      return originalExecute(sql)
    }

    await expect(initializeDatabaseSchema(database)).rejects.toThrow('FTS rebuild failed')
    expect(database.userVersion).toBe(2)
  })

  it('does not advance user_version when a legacy migration fails', async () => {
    const database = new FakeSchemaDatabase({ existingSchema: true })
    const originalExecute = database.execute.bind(database)
    database.execute = async (sql: string) => {
      if (sql === DB_LEGACY_BACKFILL_STATEMENTS[0]) throw new Error('backfill failed')
      return originalExecute(sql)
    }

    await expect(initializeDatabaseSchema(database)).rejects.toThrow('backfill failed')
    expect(database.userVersion).toBe(0)
  })

  it('replaces v6 triggers and treats Unicode whitespace as empty', async () => {
    const db = new DatabaseSync(':memory:')
    try {
      db.exec(`PRAGMA user_version=6;
        CREATE TABLE reading_marks(id TEXT PRIMARY KEY, note TEXT, updated_at INTEGER);
        CREATE TABLE reading_mark_events(mark_id TEXT, edited_at INTEGER, PRIMARY KEY(mark_id, edited_at));
        CREATE TRIGGER reading_mark_note_edit AFTER UPDATE ON reading_marks BEGIN SELECT 1; END;
        CREATE TRIGGER reading_mark_note_clear AFTER UPDATE ON reading_marks BEGIN SELECT 1; END;
        INSERT INTO reading_marks VALUES ('m',char(12288,10,9,65279),1);`)
      await initializeDatabaseSchema({
        select: async <T>(sql: string) => db.prepare(sql).all() as T[],
        execute: async (sql: string) => { db.exec(sql); return { rowsAffected: 0 } },
      })
      const events = db.prepare('SELECT edited_at FROM reading_mark_events')
      db.exec("UPDATE reading_marks SET note='first',updated_at=2")
      db.exec("UPDATE reading_marks SET note=char(9)||'first',updated_at=3")
      expect(events.all()).toEqual([])
      db.exec("UPDATE reading_marks SET note='second',updated_at=4")
      expect(events.all()).toEqual([{ edited_at: 4 }])
      db.exec('UPDATE reading_marks SET note=char(12288,10,9,65279),updated_at=5')
      expect(events.all()).toEqual([])
    } finally { db.close() }
  })

  it('upgrades v5 without synthesizing edits and commits edits with the mark', async () => {
    const db = new DatabaseSync(':memory:')
    try {
      db.exec(`PRAGMA user_version=5;
        CREATE TABLE reading_marks(id TEXT PRIMARY KEY, created_at INTEGER, updated_at INTEGER, note TEXT, note_created_at INTEGER);
        CREATE TABLE chat_messages(id TEXT PRIMARY KEY,created_at INTEGER);
        CREATE TABLE reading_artifacts(id TEXT PRIMARY KEY,created_at INTEGER);
        INSERT INTO reading_marks VALUES ('m',1,2,'old',NULL);`)
      await initializeDatabaseSchema({
        select: async <T>(sql: string) => db.prepare(sql).all() as T[],
        execute: async (sql: string) => { db.exec(sql); return { rowsAffected: 0 } },
      })
      expect(db.prepare('SELECT * FROM reading_mark_events').all()).toEqual([])
      db.exec("UPDATE reading_marks SET note='changed',updated_at=3")
      expect(db.prepare('SELECT * FROM reading_mark_events').all()).toEqual([{mark_id:'m',edited_at:3}])
      expect(() => db.exec("UPDATE reading_marks SET note='bad',updated_at=0")).toThrow()
      expect(db.prepare('SELECT note FROM reading_marks').get()?.note).toBe('changed')
    } finally { db.close() }
  })

  it('preserves v4 notes when retrying a partially completed SQLite upgrade', async () => {
    const db = new DatabaseSync(':memory:')
    try {
      db.exec(`
        PRAGMA user_version = 4;
        CREATE TABLE reading_marks (id TEXT PRIMARY KEY, created_at INTEGER, note TEXT);
        INSERT INTO reading_marks VALUES ('m', 123, '旧批注');
        CREATE TABLE chat_messages (id TEXT PRIMARY KEY, created_at INTEGER);
        CREATE TABLE reading_artifacts (id TEXT PRIMARY KEY, created_at INTEGER);
      `)
      let interrupt = true
      const adapter = {
        select: async <T>(sql: string) => db.prepare(sql).all() as T[],
        execute: async (sql: string) => {
          if (interrupt && sql.includes('idx_review_reading_marks_created_at')) throw new Error('interrupted')
          db.exec(sql)
          return { rowsAffected: 0 }
        },
      }
      await expect(initializeDatabaseSchema(adapter)).rejects.toThrow('interrupted')
      expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(4)
      interrupt = false
      await initializeDatabaseSchema(adapter)
      expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(CURRENT_DB_SCHEMA_VERSION)
      expect(db.prepare('SELECT * FROM reading_marks').all()).toEqual([
        { id: 'm', created_at: 123, note: '旧批注', note_created_at: null },
      ])
    } finally {
      db.close()
    }
  })

  it('adds missing note timestamp to a v4 database without FTS rebuild or assigning dates to old notes',async()=>{
    const db = new FakeSchemaDatabase({userVersion:4, existingSchema:true})
    await initializeDatabaseSchema(db)
    expect(db.executed).toContain('ALTER TABLE reading_marks ADD COLUMN note_created_at INTEGER')
    expect(db.executed.filter(sql=>sql.startsWith('CREATE INDEX IF NOT EXISTS idx_review_'))).toHaveLength(4)
    expect(db.executed.some(sql=>/rebuild|UPDATE reading_marks|CREATE VIRTUAL TABLE/i.test(sql))).toBe(false)
    expect(db.userVersion).toBe(CURRENT_DB_SCHEMA_VERSION)
  })

  it('upgrades version 3 with additive organization tables and cleanup triggers, then stays idempotent', async () => {
    const database = new FakeSchemaDatabase({ userVersion: 3, existingSchema: true })
    await initializeDatabaseSchema(database)
    expect(database.executed.some((sql) => sql.startsWith('CREATE TABLE IF NOT EXISTS reading_artifact_categories'))).toBe(true)
    expect(database.executed.some((sql) => sql.startsWith('CREATE TABLE IF NOT EXISTS reading_artifact_organization'))).toBe(true)
    expect(database.executed.filter((sql) => sql.includes('organization_delete'))).toHaveLength(2)
    expect(database.executed).not.toContain(DB_LEGACY_BACKFILL_STATEMENTS[0])
    expect(database.selected.filter((sql) => sql.startsWith('PRAGMA table_info'))).toEqual(['PRAGMA table_info(reading_marks)'])
    expect(database.executed.some((sql) => /DROP TABLE|DELETE FROM reading_artifacts|DELETE FROM reading_marks/.test(sql))).toBe(false)
    database.executed = []
    await initializeDatabaseSchema(database)
    expect(database.executed).toEqual([])
  })
})
