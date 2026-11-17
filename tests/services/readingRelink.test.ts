import { beforeEach, describe, expect, it, vi } from 'vitest'
import { adaptAiReadingArtifact, adaptReadingMark, prepareReadingRelink, commitReadingRelink, prepareReadingRelinkBatch, commitReadingRelinkBatch, prepareWorkspaceRelink, commitWorkspaceRelink, resolveRelinkedAiAnchor } from '@/services/readingArtifactCenter'
import { computeMarkdownBlockFingerprint, decodeReadingArtifact, getReadingArtifactReferences, getEffectiveReadingArtifactSource, type ReadingArtifactRow } from '@/services/database/readingArtifacts'
import { createMarkdownPreviewModel } from '@/services/markdownPreviewModel'
import { buildDocumentRangeInfo } from '@/services/previewHighlight'
import { createReadingMarkAnchor, type ReadingMark } from '@/services/readingMarks'

const mocks = vi.hoisted(() => ({ invoke: vi.fn(), inspect: vi.fn(), inspectWorkspace: vi.fn(), load: vi.fn(), loadPaths: vi.fn() }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }))
vi.mock('@/services/database/db', () => ({ isDatabaseReady: () => true, getDatabase: vi.fn() }))
vi.mock('@/services/database/readingArtifactCenter', () => ({ loadReadingArtifactsForRelink: mocks.load, loadWorkspaceRelinkPaths: mocks.loadPaths }))
vi.mock('@/hooks/useTauri', () => ({ inspectReadingRelinkCandidate: mocks.inspect, inspectWorkspaceRelinkCandidate: mocks.inspectWorkspace }))
vi.mock('@/services/runtimeCapabilities', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/services/runtimeCapabilities')>()), isWebRuntime: () => false }))

const row: ReadingArtifactRow = {
  id: 'ai-1', type: 'summary', title: '匿名摘要', content: '正文', status: 'active', created_at: 1, updated_at: 1,
  source_file_path: 'C:/old.md', source_file_name: 'old.md', source_content_hash: null, source_heading_path: null,
  source_start_line: 2, source_end_line: 2, source_quote: '标题不能作为引文', source_message_id: null, source_scope: null,
  structured_content: JSON.stringify({
    originalSelections: [{ title: '选区', text: '目标🙂文字', filePath: 'C:/old.md', startLine: 2, endLine: 2, truncated: false, previewOnly: false }],
    references: [{ kind: 'local', filePath: 'C:/old.md', fileName: 'old.md', startLine: 2, endLine: 2 }, { kind: 'local', filePath: 'C:/other.md', fileName: 'other.md', startLine: 4, endLine: 4 }, { kind: 'web', title: '网页', url: 'https://example.com' }],
    referencedSourceIds: ['S1'],
  }),
}

describe('单条阅读成果重新关联核对', () => {
  beforeEach(() => {
    mocks.invoke.mockReset()
    mocks.load.mockReset()
    mocks.loadPaths.mockReset()
    mocks.inspectWorkspace.mockReset()
    mocks.inspect.mockReset().mockResolvedValue({ canonicalPath: 'canonical', displayPath: 'C:/new.md', content: '前文\r\n\r\n目标🙂文字\r\n\r\n后文', contentHash: 'hash' })
  })
  it('工作区迁移跨文件累计同一 AI 成果的投影并作为一个事务提交', async () => {
    const a = 'C:/old/a.md', b = 'C:/old/b.md'
    const multi = { ...row, source_file_path: a, source_file_name: 'a.md', structured_content: JSON.stringify({
      originalSelections: [
        { title: '一', text: '目标🙂文字', filePath: a, startLine: 2, endLine: 2, truncated: false, previewOnly: false },
        { title: '二', text: '目标🙂文字', filePath: b, startLine: 2, endLine: 2, truncated: false, previewOnly: false },
      ],
      references: [a, b].map((filePath) => ({ kind: 'local', filePath, fileName: filePath.split('/').pop(), startLine: 2, endLine: 2 })),
    }) }
    mocks.loadPaths.mockResolvedValue([a, b])
    mocks.load.mockResolvedValue({ marks: [], artifacts: [decodeReadingArtifact(multi)] })
    mocks.inspectWorkspace.mockImplementation(async (_root: string, relative: string) => ({ canonicalPath: `canonical/${relative}`, displayPath: `D:/new/${relative}`, content: '目标🙂文字', contentHash: 'hash' }))
    mocks.invoke.mockResolvedValueOnce(JSON.stringify(multi)).mockResolvedValueOnce(JSON.stringify(multi))
    const files = await prepareWorkspaceRelink('C:/old', 'D:/new')
    expect(files).toHaveLength(2)
    mocks.invoke.mockResolvedValueOnce([JSON.stringify(multi), JSON.stringify(multi)])
    await commitWorkspaceRelink('C:/old', 'D:/new', files)
    const request = mocks.invoke.mock.calls.at(-1)?.[1] as { requests: Array<{ request: { projection: { references: Array<{ filePath: string }> } } }> }
    expect(request.requests[1].request.projection.references.map((ref) => ref.filePath)).toEqual(['D:/new/a.md', 'D:/new/b.md'])
  })
  it('批量核对复用候选文件并只提交选中且可定位的成果', async () => {
    mocks.load.mockResolvedValue({ marks: [], artifacts: [decodeReadingArtifact(row)] })
    mocks.invoke.mockResolvedValueOnce(JSON.stringify(row))
    const groups = await prepareReadingRelinkBatch('C:/old.md', 'C:/new.md')
    expect(mocks.inspect).toHaveBeenCalledTimes(1)
    expect(groups).toHaveLength(1)
    expect(groups[0].locations[0].anchor?.quote).toBe('目标🙂文字')
    mocks.invoke.mockResolvedValueOnce([JSON.stringify(row)])
    await commitReadingRelinkBatch(groups)
    expect(mocks.invoke).toHaveBeenLastCalledWith('commit_reading_relink_batch', { requests: [expect.objectContaining({ id: 'ai-1', oldPath: 'C:/old.md', contentHash: 'hash' })] })
  })
  it('同一 AI 成果的多个位置累计投影且保持同一原始快照', async () => {
    const multi = { ...row, structured_content: JSON.stringify({
      originalSelections: [
        { title: '第一处', text: '目标🙂文字', filePath: 'C:/old.md', startLine: 2, endLine: 2, truncated: false, previewOnly: false },
        { title: '第二处', text: '后文', filePath: 'C:/old.md', startLine: 4, endLine: 4, truncated: false, previewOnly: false },
      ],
      references: [
        { kind: 'local', filePath: 'C:/old.md', fileName: 'old.md', startLine: 2, endLine: 2 },
        { kind: 'local', filePath: 'C:/old.md', fileName: 'old.md', startLine: 4, endLine: 4 },
      ],
    }) }
    mocks.load.mockResolvedValue({ marks: [], artifacts: [decodeReadingArtifact(multi)] })
    mocks.invoke.mockResolvedValueOnce(JSON.stringify(multi))
    const groups = await prepareReadingRelinkBatch('C:/old.md', 'C:/new.md')
    expect(groups[0].locations).toHaveLength(2)
    expect(groups[0].locations[1].projection?.references).toMatchObject([{ filePath: 'C:/new.md', startLine: 3 }, { filePath: 'C:/new.md', startLine: 5 }])
    expect(groups[0].locations.every((entry) => entry.expectedSnapshot === JSON.stringify(multi))).toBe(true)
  })
  it('只更新选中的 AI 来源投影并保留原始引用快照', async () => {
    mocks.invoke.mockResolvedValueOnce(JSON.stringify(row)).mockResolvedValueOnce(JSON.stringify(row))
    const artifact = decodeReadingArtifact(row)
    const prepared = await prepareReadingRelink(adaptAiReadingArtifact(artifact), 'C:/old.md', { startLine: 2, endLine: 2 }, 'C:/new.md')
    expect(prepared.anchor?.quote).toBe('目标🙂文字')
    expect(prepared.projection?.source?.filePath).toBe('C:/new.md')
    expect(prepared.projection?.references).toMatchObject([{ filePath: 'C:/new.md' }, { filePath: 'C:/other.md' }, { kind: 'web' }])
    const proof = prepared.projection!.proofs[0]
    expect(resolveRelinkedAiAnchor('内容已删除', proof)).toBeNull()
    expect(resolveRelinkedAiAnchor('前置内容\n\n目标🙂文字', proof)?.quote).toBe('目标🙂文字')
    const projected = { ...artifact, structuredContent: { ...JSON.parse(row.structured_content!), sourceRelinkProjection: prepared.projection } }
    expect(getEffectiveReadingArtifactSource(projected)?.filePath).toBe('C:/new.md')
    expect(getReadingArtifactReferences(projected).some((ref) => ref.kind === 'local' && ref.filePath === 'C:/old.md')).toBe(false)
    expect((projected.structuredContent.originalSelections as { filePath: string }[])[0].filePath).toBe('C:/old.md')
    await commitReadingRelink(prepared)
    expect(mocks.invoke).toHaveBeenLastCalledWith('commit_reading_relink', { request: expect.objectContaining({ id: 'ai-1', expectedSnapshot: JSON.stringify(row), canonicalPath: 'canonical', contentHash: 'hash' }) })
  })
  it('仅有标题和行号时不能确认，重复引文也不能确认', async () => {
    const noSelection = { ...row, structured_content: JSON.stringify({ references: [{ kind: 'local', filePath: 'C:/old.md', fileName: 'old.md', startLine: 2, endLine: 2 }] }) }
    mocks.invoke.mockResolvedValueOnce(JSON.stringify(noSelection)).mockResolvedValueOnce(JSON.stringify(row))
    const missing = await prepareReadingRelink(adaptAiReadingArtifact(decodeReadingArtifact(noSelection)), 'C:/old.md', { startLine: 2, endLine: 2 }, 'C:/new.md')
    expect(missing.anchor).toBeNull()
    mocks.inspect.mockResolvedValueOnce({ canonicalPath: 'canonical', displayPath: 'C:/new.md', content: '目标🙂文字\n\n目标🙂文字', contentHash: 'hash' })
    const duplicate = await prepareReadingRelink(adaptAiReadingArtifact(decodeReadingArtifact(row)), 'C:/old.md', { startLine: 2, endLine: 2 }, 'C:/new.md')
    expect(duplicate.anchor).toBeNull()
  })
  it('同一旧文件的多个位置只更新选中的位置', async () => {
    const multi = { ...row, type: 'annotation', source_start_line: 1, source_end_line: 1, structured_content: JSON.stringify({
      quote: '标题', note: '解读', startOffset: 2, endOffset: 4,
      references: [{ kind: 'local', filePath: 'C:/old.md', fileName: 'old.md', startLine: 1, endLine: 1 }, { kind: 'local', filePath: 'C:/old.md', fileName: 'old.md', startLine: 2, endLine: 2 }],
      originalSelections: [{ title: '第二处', text: '目标🙂文字', filePath: 'C:/old.md', startLine: 2, endLine: 2, truncated: false, previewOnly: false }],
    }) }
    mocks.invoke.mockResolvedValueOnce(JSON.stringify(multi))
    const prepared = await prepareReadingRelink(adaptAiReadingArtifact(decodeReadingArtifact(multi)), 'C:/old.md', { startLine: 2, endLine: 2 }, 'C:/new.md')
    expect(prepared.projection?.source?.filePath).toBe('C:/old.md')
    expect(prepared.projection?.references).toMatchObject([{ filePath: 'C:/old.md', startLine: 1 }, { filePath: 'C:/new.md', startLine: 3 }])
    const artifact = decodeReadingArtifact(multi)
    const projected = { ...artifact, structuredContent: { ...JSON.parse(multi.structured_content), sourceRelinkProjection: prepared.projection } }
    expect(adaptAiReadingArtifact(projected).documentRefs.find((ref) => ref.filePath === 'C:/old.md')?.locations[0]).toMatchObject({ startOffset: 2, endOffset: 4 })
  })
  it('候选位置与其他来源相同时拒绝关联，避免混淆来源', async () => {
    const collision = { ...row, structured_content: JSON.stringify({ ...JSON.parse(row.structured_content!), references: [
      { kind: 'local', filePath: 'C:/old.md', fileName: 'old.md', startLine: 2, endLine: 2 },
      { kind: 'local', filePath: 'C:/new.md', fileName: 'new.md', startLine: 3, endLine: 3 },
    ] }) }
    mocks.invoke.mockResolvedValueOnce(JSON.stringify(collision))
    const prepared = await prepareReadingRelink(adaptAiReadingArtifact(decodeReadingArtifact(collision)), 'C:/old.md', { startLine: 2, endLine: 2 }, 'C:/new.md')
    expect(prepared.anchor).toBeNull()
    expect(prepared.failureReason).toContain('其他来源重叠')
    expect(prepared.projection).toBeUndefined()
    expect(mocks.invoke).toHaveBeenCalledTimes(1)
  })
  it('批注的候选位置由引文计算而非旧 offset 决定', async () => {
    const model = createMarkdownPreviewModel('目标🙂文字')
    const range = buildDocumentRangeInfo(model, 0, model.rawContent.length)!.range
    const mark: ReadingMark = { id: 'm', documentId: 'path:c:/old.md', documentPath: 'C:/old.md', type: 'annotation', color: 'pink', note: '笔记', createdAt: 1, updatedAt: 1, anchor: createReadingMarkAnchor(model, { range, from: 0, to: model.rawContent.length, text: model.rawContent, startLine: 1, endLine: 1 }) }
    mocks.invoke.mockResolvedValueOnce(JSON.stringify(mark))
    const prepared = await prepareReadingRelink(adaptReadingMark(mark), mark.documentPath, undefined, 'C:/new.md')
    expect(prepared.anchor?.startOffset).toBe('前文\r\n\r\n'.length)
  })
  it('AI 解读的标题不能单独充当选区，但唯一块指纹可以辅助定位', async () => {
    const annotation = { ...row, type: 'annotation', structured_content: JSON.stringify({ quote: '标题', note: '解读', references: [{ kind: 'local', filePath: 'C:/old.md', fileName: 'old.md', startLine: 2, endLine: 2 }] }) }
    const candidate = { canonicalPath: 'canonical', displayPath: 'C:/new.md', content: '# 标题\n\n正文', contentHash: 'hash' }
    mocks.inspect.mockResolvedValue(candidate)
    mocks.invoke.mockResolvedValueOnce(JSON.stringify(annotation))
    const noFingerprint = await prepareReadingRelink(adaptAiReadingArtifact(decodeReadingArtifact(annotation)), 'C:/old.md', { startLine: 2, endLine: 2 }, 'C:/new.md')
    expect(noFingerprint.anchor).toBeNull()
    const withFingerprint = { ...annotation, structured_content: JSON.stringify({ ...JSON.parse(annotation.structured_content), contextFingerprint: computeMarkdownBlockFingerprint('# 标题') }) }
    mocks.invoke.mockResolvedValueOnce(JSON.stringify(withFingerprint))
    const verified = await prepareReadingRelink(adaptAiReadingArtifact(decodeReadingArtifact(withFingerprint)), 'C:/old.md', { startLine: 2, endLine: 2 }, 'C:/new.md')
    expect(verified.anchor?.quote).toBe('标题')
    expect(verified.projection?.proofs[0].blockFingerprint).toBe(computeMarkdownBlockFingerprint('# 标题'))
    const relocated = { ...withFingerprint, structured_content: JSON.stringify({ ...JSON.parse(withFingerprint.structured_content), sourceRelinkProjection: verified.projection }) }
    mocks.invoke.mockResolvedValueOnce(JSON.stringify(relocated))
    mocks.inspect.mockResolvedValueOnce({ ...candidate, canonicalPath: 'canonical-2', displayPath: 'C:/newer.md', content: '## 标题 已修改' })
    const again = await prepareReadingRelink(adaptAiReadingArtifact(decodeReadingArtifact(relocated)), 'C:/new.md', { startLine: 1, endLine: 1 }, 'C:/newer.md')
    expect(again.projection?.proofs[0].blockFingerprint).toBe(computeMarkdownBlockFingerprint('## 标题 已修改'))
  })
})
