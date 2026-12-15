import { beforeEach, describe, expect, it, vi } from 'vitest'
import { registerBuiltinTools } from '@/services/agent/tools'
import { getTool } from '@/services/agent/toolRegistry'
import { loadReadingArtifactItemsPageCommand, loadReadingArtifactItemByKeyCommand } from '@/services/agent/artifactCommands'
import { extractReadingArtifactReferences } from '@/services/agent/readingArtifactReferences'
import type { ReadingArtifactItem } from '@/services/readingArtifactCenter'

vi.mock('@/services/agent/artifactCommands', () => ({
  loadReadingArtifactItemsPageCommand: vi.fn(),
  loadReadingArtifactItemByKeyCommand: vi.fn(),
}))

const mark: ReadingArtifactItem = {
  key: 'mark:m1', id: 'm1', backing: 'reading_mark', source: 'user',
  type: 'annotation', title: '批注', documentRefs: [],
  content: '会议编号', quote: 'FROST-7931', createdAt: 1, updatedAt: 1,
}

function provide(item: ReadingArtifactItem) {
  vi.mocked(loadReadingArtifactItemsPageCommand).mockResolvedValue({ items: [item], total: 1, hasMore: false })
  vi.mocked(loadReadingArtifactItemByKeyCommand).mockResolvedValue({ item })
  return getTool('read_reading_artifacts')!
}

describe('reading artifact agent tools', () => {
  beforeEach(() => { registerBuiltinTools() })
  it('registers read-only search and detail contracts', () => {
    const combined = getTool('read_reading_artifacts')
    expect(combined?.effect).toBe('read')
    expect(combined?.confirmationPolicy).toBe('never')
    expect(combined?.parameters.map(p => p.name)).toEqual(['key', 'query', 'types', 'documentPath', 'limit'])
    expect(getTool('search_reading_artifacts')).toBeUndefined()
    expect(getTool('get_reading_artifact')).toBeUndefined()
  })
  it.each(['会议编号', 'FROST-7931'])('keeps note and excerpt distinct for %s', async query => {
    const tool = provide(mark)
    const raw = await tool.execute({ query })
    expect(loadReadingArtifactItemsPageCommand).toHaveBeenCalledWith(expect.objectContaining({ query }), expect.any(Array))
    const expected = { quote: mark.quote, preview: mark.content }
    expect(JSON.parse(raw).results[0]).toMatchObject(expected)
    const detail = await tool.execute({ key: mark.key })
    expect(JSON.parse(detail)).toMatchObject({ result: expected, content: mark.content, truncated: false })
    expect(extractReadingArtifactReferences(tool.name, raw)[0]).not.toHaveProperty('quote')
    expect(extractReadingArtifactReferences(tool.name, detail)[0]).not.toHaveProperty('quote')
  })
  it('does not fabricate missing excerpts or expose extra AI source data', async () => {
    const ai: ReadingArtifactItem = {
      ...mark, key: 'ai:a1', id: 'a1', backing: 'reading_artifact', source: 'ai', type: 'ai_explanation',
    }
    for (const item of [{ ...mark, quote: undefined }, ai]) {
      const tool = provide(item)
      const row = JSON.parse(await tool.execute({})).results[0]
      const detail = JSON.parse(await tool.execute({ key: item.key }))
      expect(row).not.toHaveProperty('quote')
      expect(detail.result).not.toHaveProperty('quote')
      expect(detail.content).toBe(item.content)
      expect(detail.truncated).toBe(false)
    }
  })
  it('keeps the existing excerpt fallback for highlights without a note', async () => {
    const tool = provide({ ...mark, type: 'highlight', content: undefined })
    expect(JSON.parse(await tool.execute({})).results[0].preview).toBe(mark.quote)
    expect(JSON.parse(await tool.execute({ key: mark.key })).content).toBe(mark.quote)
  })
  it('bounds excerpts independently without splitting Unicode or truncating short notes', async () => {
    const tool = provide({ ...mark, quote: 'a'.repeat(238) + '🌲' + 'b'.repeat(2000) })
    const row = JSON.parse(await tool.execute({})).results[0]
    expect(row.quote).toBe('a'.repeat(238) + '…')
    const detail = JSON.parse(await tool.execute({ key: mark.key }))
    expect(detail.result.quote).toBe('a'.repeat(238) + '🌲' + 'b'.repeat(959) + '…')
    expect(detail.content).toBe(mark.content)
    expect(detail.truncated).toBe(true)
  })
  it('rejects mixed search and detail or invalid keys without touching the database', async () => {
    const tool = getTool('read_reading_artifacts')!
    expect(await tool.execute({key: 'ai:x', query: 'y'})).toContain('错误')
    expect(await tool.execute({key: '../document.md'})).toContain('错误')
  })
})
