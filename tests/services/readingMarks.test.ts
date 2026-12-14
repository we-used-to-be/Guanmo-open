import { describe, expect, it } from 'vitest'
import { createMarkdownPreviewModel } from '@/services/markdownPreviewModel'
import { buildDocumentRangeInfo, getTextForSourceRange } from '@/services/previewHighlight'
import { buildReadingMarkRangeIndex, createReadingMarkAnchor, findReadingMarkConflict, resolveReadingMarkAnchor, resolveReadingMarkRelinkAnchor, readingDocumentId, type ReadingMark } from '@/services/readingMarks'

describe('ReadingMark source anchor', () => {
  it('uses UTF-16 offsets and preserves emoji/context across blocks', () => {
    const model = createMarkdownPreviewModel('前🙂后\n\n第二段文本')
    const from = model.rawContent.indexOf('🙂')
    const to = from + '🙂后'.length
    const info = buildDocumentRangeInfo(model, from, to)
    const anchor = createReadingMarkAnchor(model, { range: info!.range, from, to, text: '🙂后', startLine: 1, endLine: 1 })
    expect(anchor.startOffset).toBe(from)
    expect(anchor.endOffset).toBe(to)
    expect(anchor.quote).toBe('🙂后')
    expect(resolveReadingMarkAnchor(model, { id: 'm', documentId: 'd', documentPath: 'C:/x.md', type: 'highlight', anchor, color: 'yellow', createdAt: 1, updatedAt: 1 })).toEqual({ from, to })
  })

  it('rejects an ambiguous quote without unique context', () => {
    const model = createMarkdownPreviewModel('重复文本\n\n重复文本')
    const from = model.rawContent.indexOf('重复文本')
    const info = buildDocumentRangeInfo(model, from, from + 4)!
    const anchor = { ...createReadingMarkAnchor(model, { range: info.range, from, to: from + 4, text: '重复文本', startLine: 1, endLine: 1 }), range: { ...info.range, startBlockId: 'missing' }, startOffset: 100, endOffset: 104, contextBefore: '', contextAfter: '' }
    expect(resolveReadingMarkAnchor(model, { id: 'm', documentId: 'd', documentPath: 'C:/x.md', type: 'highlight', anchor, color: 'yellow', createdAt: 1, updatedAt: 1 })).toBeNull()
  })

  it.each([
    { type: '实体转义', head: '# Start\n\n', line: 'text '.repeat(25) + 'A &amp; B \\*literal\\*\n\n', tail: '', raw: 'A &amp; B \\*literal\\*', quote: 'A & B *literal*' },
    { type: '高亮代码', head: '```ts\n', line: 'const item = {name: "sample", value: 123};\n', tail: '```', raw: 'item = {name: "sample"', quote: 'item = {name: "sample"' },
  ])('$type：拒绝重复上下文，但唯一上下文或唯一引文可准确回显', ({ head, line, tail, raw, quote }) => {
    const content = head + line.repeat(9) + tail
    const from = head.length + line.length * 4 + line.indexOf(raw)
    const to = from + raw.length
    const resolve = (source: string, expectedQuote: string) => {
      const model = createMarkdownPreviewModel(source)
      const info = buildDocumentRangeInfo(model, from, to)!
      const anchor = createReadingMarkAnchor(model, { ...info, from, to, text: expectedQuote })
      expect(anchor.quote).toBe(expectedQuote)
      const mark: ReadingMark = { id: 'm', documentId: 'd', documentPath: 'C:/x.md', type: 'annotation', anchor, color: 'yellow', note: 'note', createdAt: 1, updatedAt: 1 }
      const index = buildReadingMarkRangeIndex(model, [mark])
      expect(index.byId.get('m') ?? null).toEqual(resolveReadingMarkAnchor(model, mark))
      return index.byId.get('m')
    }
    expect(resolve(content, quote)).toBeUndefined()
    const uniqueContext = content.slice(0, from - 3) + 'Z' + content.slice(from - 2)
    expect(resolve(uniqueContext, quote)).toEqual({ from, to })
    const uniqueQuote = content.slice(0, from) + 'Z' + content.slice(from + 1)
    expect(resolve(uniqueQuote, 'Z' + quote.slice(1))).toEqual({ from, to })
  })

  it('normalizes document identity without changing persisted path display', () => {
    expect(readingDocumentId('C:\\Docs\\Note.md')).toBe('path:c:/docs/note.md')
  })

  it('relinks a moved quote without trusting the old offset and rejects ambiguous candidates', () => {
    const original = createMarkdownPreviewModel('前🙂后\n\n目标文字\n\n结尾')
    const from = original.rawContent.indexOf('目标文字')
    const info = buildDocumentRangeInfo(original, from, from + 4)!
    const mark: ReadingMark = { id: 'm', documentId: 'd', documentPath: 'C:/old.md', type: 'highlight', anchor: createReadingMarkAnchor(original, { range: info.range, from, to: from + 4, text: '目标文字', startLine: 3, endLine: 3 }), color: 'yellow', createdAt: 1, updatedAt: 1 }
    const moved = createMarkdownPreviewModel('新增\r\n\r\n前🙂后\r\n\r\n目标文字\r\n\r\n结尾')
    expect(resolveReadingMarkRelinkAnchor(moved, mark)?.startOffset).toBe(moved.rawContent.indexOf('目标文字'))
    const ambiguous = createMarkdownPreviewModel('目标文字\n\n目标文字')
    expect(resolveReadingMarkRelinkAnchor(ambiguous, mark)).toBeNull()
    expect(resolveReadingMarkRelinkAnchor(createMarkdownPreviewModel('内容已删除'), mark)).toBeNull()
  })

  it('does not highlight a stale offset even if different repeated text now occupies that position', () => {
    const original = createMarkdownPreviewModel('左侧\n\n目标\n\n右侧')
    const from = original.rawContent.indexOf('目标')
    const range = buildDocumentRangeInfo(original, from, from + 2)!.range
    const mark: ReadingMark = { id: 'm', documentId: 'd', documentPath: 'C:/old.md', type: 'highlight', anchor: createReadingMarkAnchor(original, { range, from, to: from + 2, text: '目标', startLine: 3, endLine: 3 }), color: 'yellow', createdAt: 1, updatedAt: 1 }
    const changed = createMarkdownPreviewModel('其他\n\n目标\n\n其他\n\n目标')
    expect(resolveReadingMarkAnchor(changed, mark)).toBeNull()
    expect(buildReadingMarkRangeIndex(changed, [mark]).byId.has('m')).toBe(false)
  })

  it('recovers cross-block emoji selections after CRLF conversion and resolves duplicate quotes only with unique context', () => {
    const original = createMarkdownPreviewModel('起点🙂\n\n终点文字\n\n末尾')
    const from = original.rawContent.indexOf('🙂')
    const to = original.rawContent.indexOf('文字') + 2
    const range = buildDocumentRangeInfo(original, from, to)!.range
    const mark: ReadingMark = { id: 'm', documentId: 'd', documentPath: 'C:/old.md', type: 'highlight', anchor: createReadingMarkAnchor(original, { range, from, to, text: '', startLine: 1, endLine: 3 }), color: 'yellow', createdAt: 1, updatedAt: 1 }
    const moved = createMarkdownPreviewModel('新段\r\n\r\n起点🙂\r\n\r\n终点文字\r\n\r\n末尾')
    const found = resolveReadingMarkRelinkAnchor(moved, mark)
    expect(found?.quote).toBe(mark.anchor.quote)
    expect(found?.startOffset).toBe(moved.rawContent.indexOf('🙂'))
    const duplicateOriginal = createMarkdownPreviewModel('独特前文\n\n相同引文\n\n独特后文')
    const start = duplicateOriginal.rawContent.indexOf('相同引文')
    const duplicateRange = buildDocumentRangeInfo(duplicateOriginal, start, start + 4)!.range
    const duplicate = { ...mark, anchor: createReadingMarkAnchor(duplicateOriginal, { range: duplicateRange, from: start, to: start + 4, text: '相同引文', startLine: 3, endLine: 3 }) }
    const target = createMarkdownPreviewModel('相同引文\n\n无关\n\n独特前文\n\n相同引文\n\n独特后文')
    expect(resolveReadingMarkRelinkAnchor(target, duplicate)?.startOffset).toBe(target.rawContent.lastIndexOf('相同引文'))
  })

  it('批量索引与逐条定位对重叠和共享前缀引文保持一致', () => {
    const model = createMarkdownPreviewModel('前🙂abababa后\n\n别处🙂aba尾')
    const ranges = [[1, 3], [3, 6], [4, 8], [5, 10], [model.rawContent.lastIndexOf('🙂'), model.rawContent.lastIndexOf('🙂') + 5]]
    const marks: ReadingMark[] = ranges.map(([from, to], index) => ({
      id: String(index), documentId: 'd', documentPath: 'C:/a.md', type: 'highlight', color: 'yellow', createdAt: 1, updatedAt: 1,
      anchor: createReadingMarkAnchor(model, { range: buildDocumentRangeInfo(model, from, to)!.range, from, to, text: '', startLine: 1, endLine: 1 }),
    }))
    const index = buildReadingMarkRangeIndex(model, marks)
    for (const mark of marks) expect(index.byId.get(mark.id) ?? null).toEqual(resolveReadingMarkAnchor(model, mark))
  })

  it('转义与实体的可见文本使用源码映射，不把标记语法当作引文', () => {
    const original = createMarkdownPreviewModel('前 **A &amp; B** 后')
    const from = original.rawContent.indexOf('A')
    const to = original.rawContent.indexOf('** 后')
    const range = buildDocumentRangeInfo(original, from, to)!.range
    const mark: ReadingMark = { id: 'm', documentId: 'd', documentPath: 'C:/old.md', type: 'highlight', color: 'yellow', createdAt: 1, updatedAt: 1,
      anchor: createReadingMarkAnchor(original, { range, from, to, text: '', startLine: 1, endLine: 1 }) }
    expect(mark.anchor.quote).toBe('A & B')
    const moved = createMarkdownPreviewModel('新段\n\n前 **A &amp; B** 后')
    const relinked = resolveReadingMarkRelinkAnchor(moved, mark)
    expect(relinked?.quote).toBe('A & B')
    expect(getTextForSourceRange(moved, relinked!.startOffset, relinked!.endOffset)).toBe('A & B')
  })
})

describe('ReadingMark range conflicts', () => {
  const model = createMarkdownPreviewModel('0123456789')
  const makeMark = (id: string, from: number, to: number): ReadingMark => {
    const info = buildDocumentRangeInfo(model, from, to)
    if (!info) throw new Error('range missing')
    return {
      id,
      documentId: 'path:c:/anonymous/a.md',
      documentPath: 'C:/anonymous/a.md',
      type: 'highlight',
      anchor: { ...createReadingMarkAnchor(model, { range: info.range, from, to, text: getTextForSourceRange(model, from, to), startLine: 1, endLine: 1 }) },
      color: 'yellow',
      createdAt: 1,
      updatedAt: 1,
    }
  }

  it.each([
    ['exact', 2, 5, 'exact'],
    ['contains', 1, 6, 'overlap'],
    ['contained', 3, 4, 'overlap'],
    ['overlap-left', 1, 3, 'overlap'],
    ['overlap-right', 4, 7, 'overlap'],
  ])('%s ranges are rejected', (_label, from, to, kind) => {
    const index = buildReadingMarkRangeIndex(model, [makeMark('existing', 2, 5)])
    expect(findReadingMarkConflict(index, from as number, to as number)?.kind).toBe(kind)
  })

  it('allows adjacent and disjoint ranges', () => {
    const index = buildReadingMarkRangeIndex(model, [makeMark('existing', 2, 5)])
    expect(findReadingMarkConflict(index, 0, 2)).toBeNull()
    expect(findReadingMarkConflict(index, 5, 8)).toBeNull()
    expect(findReadingMarkConflict(index, 7, 9)).toBeNull()
  })
})
