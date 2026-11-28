import { describe, expect, it } from 'vitest'
import { getDatabase, getDatabaseRuntimeState, isDatabaseReady, subscribeDatabaseRuntimeState } from '@/web/databaseDb'

describe('Web database boundary', () => {
  it('exposes a stable idle snapshot without enabling database access', () => {
    const snapshot = getDatabaseRuntimeState()
    expect(snapshot.status).toBe('idle')
    expect(getDatabaseRuntimeState()).toBe(snapshot)
    expect(isDatabaseReady()).toBe(false)
    expect(() => getDatabase()).toThrow()
    expect(() => subscribeDatabaseRuntimeState()()).not.toThrow()
  })
})
