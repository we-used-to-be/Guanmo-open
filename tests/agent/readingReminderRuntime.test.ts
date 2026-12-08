// @vitest-environment node
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  loadReadingReminderById,
  persistReadingReminder,
} from '@/services/database/readingReminders'
import { DB_SCHEMA, splitDatabaseSchemaStatements } from '@/services/database/schema'
import { processDueReadingReminders } from '@/services/readingReminderRuntime'
import { cancelReadingReminder, deleteReadingReminder, editReadingReminderTime } from '@/services/readingReminders'
import { toast } from '@/services/toast'

const database = vi.hoisted(() => ({
  execute: vi.fn(),
  select: vi.fn(),
}))
vi.mock('@/services/database/db', () => ({
  getDatabase: () => database,
  isDatabaseReady: () => true,
}))
vi.mock('@/services/toast', () => ({ toast: { show: vi.fn() } }))

const now = 1_800_000_000_100
const dueAtUtc = now - 100
const notifications = {
  ensurePermission: async () => true,
  schedule: async () => {},
  pendingIds: async () => new Set<number>(),
  cancel: async () => {},
}

let sqlite: DatabaseSync

function sqliteBindings(args: Array<SQLInputValue | boolean>) {
  return Object.fromEntries(args.map((value, index) => [
    `$${index + 1}`, typeof value === 'boolean' ? Number(value) : value,
  ]))
}

async function seed(id: string) {
  await persistReadingReminder({
    id, title: id, dueAtUtc, createdTimezone: 'UTC', status: 'scheduled', notificationId: 42,
  })
}

function deferReminderSnapshot() {
  const snapshot = sqlite.prepare('SELECT * FROM reading_reminders ORDER BY id').all()
  const deferred = Promise.withResolvers<typeof snapshot>()
  database.select.mockReturnValueOnce(deferred.promise)
  return () => deferred.resolve(snapshot)
}

describe('reading reminder due-state races against SQLite', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now })
    vi.mocked(toast.show).mockClear()
    sqlite = new DatabaseSync(':memory:')
    const table = splitDatabaseSchemaStatements(DB_SCHEMA)
      .find((statement) => /^CREATE TABLE IF NOT EXISTS reading_reminders\s*\(/i.test(statement))!
    sqlite.exec(table)
    database.execute.mockReset().mockImplementation(async (sql: string, args: Array<SQLInputValue | boolean> = []) => ({
      rowsAffected: Number(sqlite.prepare(sql).run(sqliteBindings(args)).changes),
    }))
    database.select.mockReset().mockImplementation(async (sql: string, args: SQLInputValue[] = []) => (
      sqlite.prepare(sql).all(sqliteBindings(args))
    ))
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    sqlite.close()
  })

  it.each(['cancelled', 'deleted', 'rescheduled'] as const)(
    'ignores a previously read reminder that was %s before the write',
    async (operation) => {
      await seed('stale')
      const release = deferReminderSnapshot()
      const processing = processDueReadingReminders()
      const nextDueAt = now + 60_000

      if (operation === 'cancelled') await cancelReadingReminder('stale', notifications)
      if (operation === 'deleted') await deleteReadingReminder('stale', notifications)
      if (operation === 'rescheduled') await editReadingReminderTime('stale', nextDueAt, 'UTC', notifications)
      release()
      await processing

      const current = await loadReadingReminderById('stale')
      if (operation === 'deleted') expect(current).toBeUndefined()
      if (operation === 'cancelled') expect(current?.status).toBe('cancelled')
      if (operation === 'rescheduled') expect(current).toMatchObject({ status: 'scheduled', dueAtUtc: nextDueAt })
      expect(toast.show).not.toHaveBeenCalled()
    },
  )

  it('honors cancel_pending while native cancellation is still in flight', async () => {
    await seed('cancelling')
    const release = deferReminderSnapshot()
    const processing = processDueReadingReminders()
    const enteredCancel = Promise.withResolvers<void>()
    const finishCancel = Promise.withResolvers<void>()
    const cancellation = cancelReadingReminder('cancelling', {
      ...notifications,
      cancel: () => {
        enteredCancel.resolve()
        return finishCancel.promise
      },
    })
    await enteredCancel.promise
    release()
    await processing
    const stateWhileCancelling = await loadReadingReminderById('cancelling')
    finishCancel.resolve()
    await cancellation

    expect(stateWhileCancelling?.status).toBe('cancel_pending')
    expect(toast.show).not.toHaveBeenCalled()
  })

  it('shows only persisted reminders, retries failures and rejects duplicate snapshots', async () => {
    await seed('failed-write')
    await seed('legacy-seconds')
    sqlite.prepare('UPDATE reading_reminders SET due_at_utc = ? WHERE id = ?')
      .run(dueAtUtc / 1000, 'legacy-seconds')
    const staleRows = sqlite.prepare('SELECT * FROM reading_reminders ORDER BY id').all()
    const replay = deferReminderSnapshot()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    database.execute.mockRejectedValueOnce(new Error('temporary write failure'))
    const first = processDueReadingReminders()
    const concurrent = processDueReadingReminders()
    replay()
    await Promise.all([first, concurrent])

    expect((await loadReadingReminderById('failed-write'))?.status).toBe('scheduled')
    expect((await loadReadingReminderById('legacy-seconds'))?.status).toBe('fired')
    expect(toast.show).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: 'legacy-seconds' }))
    expect(warn).toHaveBeenCalledTimes(1)

    database.select.mockResolvedValueOnce(staleRows)
    await processDueReadingReminders()
    await processDueReadingReminders()
    expect((await loadReadingReminderById('failed-write'))?.status).toBe('fired')
    expect(toast.show).toHaveBeenCalledTimes(2)
    expect(toast.show).toHaveBeenLastCalledWith(expect.objectContaining({ message: 'failed-write' }))
  })
})
