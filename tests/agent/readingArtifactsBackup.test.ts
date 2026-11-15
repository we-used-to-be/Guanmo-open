import { beforeEach, describe, expect, it, vi } from 'vitest'

const database = vi.hoisted(() => ({
  select: vi.fn(),
  execute: vi.fn(),
}))

vi.mock('@/services/database/db', () => ({
  isDatabaseReady: () => true,
  getDatabase: () => database,
}))

import { decodeReadingArtifact, getEffectiveReadingArtifactSource, getReadingArtifactOriginalSelections, getReadingArtifactReferences, getReadingArtifactReferencedSourceIds, loadReadingArtifacts, loadReadingArtifactsForBackup } from '@/services/database/readingArtifacts'

describe('阅读成果来源数据库与备份读取', () => {
  beforeEach(() => {
    database.select.mockReset().mockResolvedValue([{
      id: 'artifact-1',
      type: 'summary',
      title: '匿名摘要',
      content: '匿名正文',
      structured_content: JSON.stringify({
        question: '匿名问题',
        references: [
          {
            kind: 'local',
            filePath: 'C:/anonymous/note.md',
            fileName: 'note.md',
            startLine: 2,
            endLine: 4,
          },
          {
            kind: 'web',
            title: '匿名网页',
            url: 'https://example.com/anonymous',
          },
        ],
      }),
      source_file_path: 'C:/anonymous/note.md',
      source_file_name: 'note.md',
      source_content_hash: 'hash-1',
      source_heading_path: null,
      source_start_line: 2,
      source_end_line: 4,
      source_quote: null,
      source_message_id: 'message-1',
      source_scope: 'workspace',
      status: 'active',
      created_at: 1700000000,
      updated_at: 1700000001,
    }])
  })

  it('数据库重新加载后完整解码 references', async () => {
    const [artifact] = await loadReadingArtifacts({ status: 'active' })
    expect(getReadingArtifactReferences(artifact)).toEqual([
      {
        kind: 'local',
        filePath: 'C:/anonymous/note.md',
        fileName: 'note.md',
        startLine: 2,
        endLine: 4,
      },
      {
        kind: 'web',
        title: '匿名网页',
        url: 'https://example.com/anonymous',
      },
    ])
  })

  it('备份条目保留完整 structuredContent 来源列表', async () => {
    const [entry] = await loadReadingArtifactsForBackup()
    expect(JSON.parse(entry.structuredContent || '{}')).toMatchObject({
      question: '匿名问题',
      references: [
        expect.objectContaining({ kind: 'local', fileName: 'note.md' }),
        expect.objectContaining({ kind: 'web', title: '匿名网页' }),
      ],
    })
  })

  it('成果快照在重新加载和备份中自包含，旧成果缺字段仍可读', async () => {
    const [oldArtifact] = await loadReadingArtifacts()
    expect(getReadingArtifactOriginalSelections(oldArtifact)).toEqual([])
    expect(getReadingArtifactReferencedSourceIds(oldArtifact)).toBeUndefined()
    const row = database.select.mock.results[0]
    const [fixture] = await row.value
    const originalSelections = [{ title: '匿名选区', text: '当轮历史文本', filePath: null, truncated: false, previewOnly: false }]
    const metadata = { ...JSON.parse(fixture.structured_content), originalSelections, referencedSourceIds: ['S2'],
      sourceCandidates: [{ kind: 'local', filePath: 'C:/anonymous/note.md', fileName: 'note.md', startLine: 2, endLine: 4 }, { kind: 'web', title: '匿名网页', url: 'https://example.com/anonymous', snippet: '候选正文' }] }
    database.select.mockResolvedValue([{ ...fixture, structured_content: JSON.stringify(metadata) }])
    const [reloaded] = await loadReadingArtifacts()
    expect(getReadingArtifactOriginalSelections(reloaded)).toEqual(originalSelections)
    expect(getReadingArtifactReferencedSourceIds(reloaded)).toEqual(['S2'])
    const [backup] = await loadReadingArtifactsForBackup()
    expect(JSON.parse(backup.structuredContent!)).toEqual(metadata)
    // 读取成果只查询成果表，不需要原聊天存在。
    expect(database.select.mock.calls.every(([query]) => !String(query).includes('chat_messages'))).toBe(true)
  })

  it('备份往返保留有效来源投影和原始历史快照', async () => {
    const [fixture] = await database.select()
    const reference = { kind: 'local', filePath: 'C:/anonymous/moved.md', fileName: 'moved.md', startLine: 3, endLine: 3 }
    const metadata = { ...JSON.parse(fixture.structured_content), sourceRelinkProjection: {
      source: { filePath: reference.filePath, fileName: reference.fileName, startLine: 3, endLine: 3 }, references: [reference], citedReferences: [reference],
      proofs: [{ filePath: reference.filePath, startLine: 3, endLine: 3, contentHash: 'hash', anchor: { range: { startBlockId: 'p', startOffset: 0, endBlockId: 'p', endOffset: 2 }, startOffset: 0, endOffset: 2, quote: '原文', contextBefore: '', contextAfter: '' } }],
    } }
    database.select.mockResolvedValue([{ ...fixture, structured_content: JSON.stringify(metadata) }])
    const [backup] = await loadReadingArtifactsForBackup()
    expect(JSON.parse(backup.structuredContent!)).toEqual(metadata)
    const restored = decodeReadingArtifact({ ...fixture, structured_content: backup.structuredContent })
    expect(getEffectiveReadingArtifactSource(restored)?.filePath).toBe(reference.filePath)
    expect(getReadingArtifactReferences(restored)).toEqual([reference])
    expect(restored.source?.filePath).toBe('C:/anonymous/note.md')
  })
})
