import { createMarkdownPreviewModel, type MarkdownPreviewModel, type PreviewBlock } from '@/services/markdownPreviewModel'
import { createReadingMarkAnchor, resolveReadingMarkAnchors, type ReadingMark, type ReadingMarkAnchor } from '@/services/readingMarks'
import { buildDocumentRangeInfo, getTextForSourceRange } from '@/services/previewHighlight'

const legacyLanguages = /^(?:js|javascript|jsx|ts|typescript|tsx|html|xml|css|scss|json|bash|shell|sh|python|py|java|c|cpp|csharp|cs|go|rust|sql|yaml|yml|markdown|md|php|ruby|swift|kotlin|dockerfile)$/i

/** Reproduce the v1.13.0 block boundaries for migration only. */
function legacyModel(model: MarkdownPreviewModel): MarkdownPreviewModel {
  const blocks: PreviewBlock[] = []
  for (let index = 0; index < model.blocks.length; index += 1) {
    const paragraph = model.blocks[index]
    const code = model.blocks[index + 1]
    if (paragraph.type === 'paragraph' && code?.type === 'code' && !code.codeMeta?.lang
      && legacyLanguages.test(paragraph.rawSource.trim())
      && /^(?:\r?\n){2}$/.test(model.normalizedContent.slice(paragraph.endOffset, code.startOffset))
      && /^(?: {0,3})(?:`{3,}|~{3,})[ \t]*(?:\r?\n|$)/.test(model.normalizedContent.slice(code.startOffset))) {
      blocks.push({ ...code, startOffset: paragraph.startOffset, startLine: paragraph.startLine })
      index += 1
    } else {
      blocks.push(paragraph)
    }
  }
  return { ...model, blocks, _blockStartOffsets: blocks.map((block) => block.startOffset) }
}

export type LegacyMarkResult =
  | { status: 'migrate'; anchor: ReadingMarkAnchor }
  | { status: 'unchanged' | 'unresolved' }

/** Prepare once per document and never write to the document or database. */
export function prepareLegacyMarkMigration(content: string, marks: ReadingMark[]): LegacyMarkResult[] {
  const model = createMarkdownPreviewModel(content)
  const oldModel = legacyModel(model)
  const currentRanges = resolveReadingMarkAnchors(model, marks.map((mark) => mark.anchor))
  const unresolvedIndices = marks.flatMap((_, index) => currentRanges[index] ? [] : [index])
  const oldRanges = resolveReadingMarkAnchors(oldModel, unresolvedIndices.map((index) => marks[index].anchor))
  const oldRangesByIndex = new Map(unresolvedIndices.map((index, offset) => [index, oldRanges[offset]]))

  const results = marks.map((mark, index): LegacyMarkResult => {
    const current = currentRanges[index]
    if (current && current.from === mark.anchor.startOffset && current.to === mark.anchor.endOffset) {
      return { status: 'unchanged' }
    }
    if (current) return { status: 'unresolved' }
    const old = oldRangesByIndex.get(index)
    if (!old || old.from !== mark.anchor.startOffset || old.to !== mark.anchor.endOffset) return { status: 'unresolved' }
    const oldInfo = buildDocumentRangeInfo(oldModel, old.from, old.to)
    if (!oldInfo) return { status: 'unresolved' }
    const oldAnchor = createReadingMarkAnchor(oldModel, { range: oldInfo.range, from: old.from, to: old.to, text: mark.anchor.quote, startLine: oldInfo.startLine, endLine: oldInfo.endLine })
    if (oldAnchor.contextBefore !== mark.anchor.contextBefore || oldAnchor.contextAfter !== mark.anchor.contextAfter
      || getTextForSourceRange(oldModel, old.from, old.to) !== mark.anchor.quote) return { status: 'unresolved' }
    const info = buildDocumentRangeInfo(model, old.from, old.to)
    if (!info) return { status: 'unresolved' }
    const anchor = createReadingMarkAnchor(model, { range: info.range, from: old.from, to: old.to, text: mark.anchor.quote, startLine: info.startLine, endLine: info.endLine })
    if (anchor.quote !== mark.anchor.quote) return { status: 'unresolved' }
    return { status: 'migrate', anchor }
  })

  const migrations = results.flatMap((result, index) => result.status === 'migrate' ? [{ index, anchor: result.anchor }] : [])
  const verifiedRanges = resolveReadingMarkAnchors(model, migrations.map(({ anchor }) => anchor))
  migrations.forEach(({ index, anchor }, offset) => {
    const verified = verifiedRanges[offset]
    if (verified?.from !== anchor.startOffset || verified.to !== anchor.endOffset) {
      results[index] = { status: 'unresolved' }
    }
  })
  return results
}
