import { describe, expect, it } from 'vitest'
import { registerBuiltinTools } from '@/services/agent/tools'
import { getTool } from '@/services/agent/toolRegistry'
import { detectIntentScores } from '../fixtures/legacy-router/intentDetector'

describe('reading artifact agent tools', () => {
  it('registers read-only search and detail contracts', () => {
    registerBuiltinTools()
    const combined = getTool('read_reading_artifacts')
    expect(combined?.effect).toBe('read')
    expect(combined?.confirmationPolicy).toBe('never')
    expect(combined?.parameters.map(p => p.name)).toEqual(['key', 'query', 'types', 'documentPath', 'limit'])
    expect(getTool('search_reading_artifacts')).toBeUndefined()
    expect(getTool('get_reading_artifact')).toBeUndefined()
  })
  it('rejects mixed search and detail or invalid keys without touching the database', async () => {
    const tool = getTool('read_reading_artifacts')!
    expect(await tool.execute({key: 'ai:x', query: 'y'})).toContain('错误')
    expect(await tool.execute({key: '../document.md'})).toContain('错误')
  })
})
