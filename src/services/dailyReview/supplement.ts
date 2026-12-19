import { createMarkdownPreviewModel, findBlockIndexByOffset, type MarkdownPreviewModel, type PreviewBlock } from '@/services/markdownPreviewModel'
import { readFile } from '@/hooks/useTauri'
import { getReadingMarkById, resolveReadingMarkAnchors, type ReadingMark } from '@/services/readingMarks'
import { getTextForSourceRange } from '@/services/previewHighlight'
import { readReviewMarkProof, type ReviewMaterial } from './collector'
import type { ReviewDocument } from './sections'
import { isDailyReviewDocument } from './marker'

export interface ReviewSupplementCandidate {
  material: ReviewMaterial
  fileName: string
  sectionTitle?: string
  fromLine: number
  toLine: number
}

interface SupplementInput {
  selectedMarks: readonly ReviewMaterial[]
  excludedMarks?: readonly ReviewMaterial[]
  excludedDocumentPaths?: readonly string[]
  documents: readonly ReviewDocument[]
  selectedDocumentIds: ReadonlySet<string>
  signal?: AbortSignal
}

interface SupplementDependencies {
  readFile: (path: string, options: { maxBytes:number }) => Promise<string>
  getMark: (id: string) => Promise<ReadingMark>
}

const MAX_FILES = 6
const MAX_MARKS = 24
const MAX_BLOCKS = 6
const MAX_PARSE_CHARS = 192 * 1024
const MAX_BLOCK_CHARS = 1200
type Range = { from: number; to: number }
const defaults: SupplementDependencies = {
  // Unlike the remembered/recovery variant, this does not prompt for a new grant.
  readFile,
  getMark: getReadingMarkById,
}

const FILE_HINT = '原文无法安全读取，未加入补读。原标注仍保留。'
const ANCHOR_HINT = '部分标注位置不明确或原文已改动，仅保留原标注。'
const SCOPE_HINT = '部分原文位置未被选中或已排除，未补入正文。'
const MARK_HINT = '部分标注已修改或无法读取，未根据该标注补读。'
const LIMIT_HINT = '补读建议有数量和篇幅上限，更多材料请手动选择。'

function abort(signal?: AbortSignal): void {
  if (signal?.aborted) throw new DOMException('已取消补读', 'AbortError')
}

function basename(path: string): string {
  return path.replace(/\\/g, '/').split('/').pop() || ''
}

function pathKey(path: string): string | undefined {
  // Rust canonicalizes local drive paths with a verbatim prefix. Keep the
  // original path for native authorization and reject UNC/device namespaces.
  if (/^\\\\\?\\[A-Za-z]:\\/.test(path)) path = path.slice(4)
  const posix = path.startsWith('/') && !path.startsWith('//') && !path.includes('\\')
  const windows = /^[A-Za-z]:[\\/]/.test(path)
  const normalized = windows ? path.replace(/\\/g, '/') : path
  const tail = windows ? normalized.slice(3) : normalized.slice(1)
  // Do not auto-read relative paths, network paths, alternate data streams or traversal.
  for (let i = 0; i < path.length; i++) if (path.charCodeAt(i) < 0x20) return undefined
  if ((!posix && !windows) || (windows && tail.includes(':'))
    || tail.split('/').some(part => part === '..' || part === '.' || !part)
    || !/\.(?:md|markdown|mdown)$/i.test(tail)) return undefined
  return windows ? normalized.toLowerCase() : normalized
}

function sourceMaterial(mark: ReadingMark): string {
  return mark.note?.trim() ? `${mark.anchor.quote}\n批注：${mark.note}` : mark.anchor.quote
}

function matchesFrozenMaterial(mark: ReadingMark, id: string, material: ReviewMaterial): boolean {
  const name = basename(mark.documentPath)
  const proof = readReviewMarkProof(material)
  const { startOffset,endOffset,range,contextBefore,contextAfter } = mark.anchor
  const actual = [mark.documentId,mark.documentPath,startOffset,endOffset,range.startBlockId,range.startOffset,
    range.endBlockId,range.endOffset,contextBefore,contextAfter,mark.updatedAt]
  return !!proof && proof.every((value,i)=>value === actual[i])
    && mark.id === id && (!material.sourceLabel || name === material.sourceLabel) && Boolean(mark.anchor.quote)
    && (material.kind === 'highlight'
      ? mark.anchor.quote === material.text
      : mark.type === 'annotation' && sourceMaterial(mark) === material.text)
}

function markId(material: ReviewMaterial): string | undefined {
  if (material.kind !== 'highlight' && material.kind !== 'annotation') return undefined
  const prefix = material.kind + ':'
  return material.id.startsWith(prefix) && material.id.length > prefix.length ? material.id.slice(prefix.length) : undefined
}

function getAnchorBlock(model: MarkdownPreviewModel, mark: ReadingMark, resolved: Range | null): number {
  if (!resolved || resolved.to <= resolved.from) return -1
  const index = findBlockIndexByOffset(model, resolved.from)
  if (index < 0 || index !== findBlockIndexByOffset(model, resolved.to - 1)) return -1
  const { contextBefore, contextAfter, range, startOffset, endOffset } = mark.anchor
  const block = model.blocks[index]
  if (getTextForSourceRange(model, resolved.from, resolved.to) !== mark.anchor.quote) return -1
  // The generic resolver also accepts a unique quote after surrounding text changes.
  // For supplemental disclosure, require the saved neighboring context if present.
  if (contextBefore && !getTextForSourceRange(model, Math.max(0, resolved.from - 512), resolved.from).endsWith(contextBefore)) return -1
  if (contextAfter && !getTextForSourceRange(model, resolved.to, Math.min(model.rawContent.length, resolved.to + 512)).startsWith(contextAfter)) return -1
  if (!contextBefore && !contextAfter && (resolved.from !== startOffset || resolved.to !== endOffset
    || range.startBlockId !== block.blockId || range.endBlockId !== block.blockId)) return -1
  return index
}

const standalone = new Set<PreviewBlock['type']>(['paragraph', 'list', 'blockquote', 'code', 'math', 'table'])
function target(model: MarkdownPreviewModel, index: number): PreviewBlock | undefined {
  const anchor = model.blocks[index]
  if (!anchor) return undefined
  if (anchor.type !== 'heading') return standalone.has(anchor.type) ? anchor : undefined
  for (let n = index + 1; n < model.blocks.length; n++) {
    const candidate = model.blocks[n]
    // Never consume a child's contents or cross into the next peer.
    if (candidate.type === 'heading') return undefined
    if (candidate.type === 'thematicBreak' || candidate.type === 'definition' || candidate.type === 'footnoteDefinition') continue
    // Do not jump past an unsupported/large meaningful body block to cherry-pick another.
    return standalone.has(candidate.type) ? candidate : undefined
  }
  return undefined
}

function eligible(block: PreviewBlock, mark: ReadingMark): boolean {
  const { rawSource, type, footnoteDefinitionIdentifiers } = block
  if (rawSource.length > MAX_BLOCK_CHARS || rawSource.trim().length < 12 || footnoteDefinitionIdentifiers?.length) return false
  // The request strips outer whitespace. Indented code may change meaning;
  // send only fenced code, and use the same canonical text for preview and wire.
  if (type === 'code' && !/^ {0,3}[\x60~]{3}/.test(rawSource)) return false
  if (type !== 'code' && type !== 'math'
    && (/!\[|\]\s*[([]|<(?:https?:|file:|[a-z]+[\s>])/i.test(rawSource))) return false
  const visible = block.textSegments.map(segment => segment.text).join(' ').trim()
  if (!visible || visible.replace(/\s/g, '') === mark.anchor.quote.replace(/\s/g, '')) return false
  return true
}

export async function discoverReviewSupplements(
  input: SupplementInput,
  deps: SupplementDependencies = defaults,
): Promise<{candidates: ReviewSupplementCandidate[]; notices: string[]; covered: number}> {
  abort(input.signal)
  const notices = new Set<string>()
  const candidates: ReviewSupplementCandidate[] = []
  let covered = 0
  const groups = new Map<string, { path: string; marks: ReadingMark[] }>()
  const excludedPaths = new Set(input.excludedDocumentPaths?.map(pathKey).filter(Boolean))
  const loaded = new Map<string, ReadingMark | undefined>()
  async function fetchMark(id: string): Promise<ReadingMark | undefined> {
    abort(input.signal)
    if (!loaded.has(id)) {
      try { loaded.set(id, await deps.getMark(id)) } catch { loaded.set(id, undefined) }
      abort(input.signal)
    }
    return loaded.get(id)
  }

  const selected = input.selectedMarks.filter(markId)
  if (selected.length > MAX_MARKS) notices.add(LIMIT_HINT)
  for (const material of selected.slice(0, MAX_MARKS)) {
    const id = markId(material)!
    if (!readReviewMarkProof(material)) { notices.add(MARK_HINT); continue }
    const mark = await fetchMark(id)
    if (!mark || !matchesFrozenMaterial(mark, id, material)) { notices.add(MARK_HINT); continue }
    const key = pathKey(mark.documentPath)
    if (!key) { notices.add(FILE_HINT); continue }
    if (excludedPaths.has(key)) { notices.add(SCOPE_HINT); continue }
    if (!groups.has(key)) {
      if (groups.size >= MAX_FILES) { notices.add(LIMIT_HINT); continue }
      groups.set(key, { path: mark.documentPath, marks: [] })
    }
    groups.get(key)!.marks.push(mark)
  }

  for (const [key, group] of groups) {
    abort(input.signal)
    const fileName = basename(group.path)
    const attached = input.documents.filter(doc => doc.sourcePath && pathKey(doc.sourcePath) === key)
    const nameOnly = input.documents.some(doc => !doc.sourcePath && doc.name.toLowerCase() === fileName.toLowerCase())
    if (nameOnly || attached.some(doc => doc.text !== attached[0].text)
      || (attached.length && !attached.some(doc => input.selectedDocumentIds.has(doc.id) || doc.sections.some(section => input.selectedDocumentIds.has(section.id))))) {
      notices.add(SCOPE_HINT); continue
    }

    // Unselected mark text never becomes a candidate. Resolve only possibly same-file
    // exclusion anchors, with no additional file reads. Refuse unknown identities.
    const excluded = (input.excludedMarks ?? []).filter(item => {
      if (!markId(item)) return false
      const proof = readReviewMarkProof(item)
      const otherKey = proof && pathKey(proof[1])
      return otherKey ? otherKey === key : !item.sourceLabel || item.sourceLabel.toLowerCase() === fileName.toLowerCase()
    })
    if (excluded.length > MAX_MARKS || excluded.some(item => !readReviewMarkProof(item))) { notices.add(SCOPE_HINT); continue }
    const vetoes: ReadingMark[] = []
    let unknownExcluded = false
    for (const material of excluded) {
      const id = markId(material)!
      const mark = await fetchMark(id)
      if (!mark || !matchesFrozenMaterial(mark, id, material) || !pathKey(mark.documentPath)) {
        unknownExcluded = true; break
      }
      if (pathKey(mark.documentPath) === key) vetoes.push(mark)
    }
    if (unknownExcluded) { notices.add(SCOPE_HINT); continue }

    let text: string
    try { text = attached.length ? attached[0].text : await deps.readFile(group.path, {maxBytes:MAX_PARSE_CHARS}) }
    catch { abort(input.signal); notices.add(FILE_HINT); continue }
    abort(input.signal)
    if (!text.trim() || isDailyReviewDocument(text)) { notices.add(FILE_HINT); continue }
    if (text.length > MAX_PARSE_CHARS) { notices.add(LIMIT_HINT); continue }
    // Yield between files so cancellation and progress remain responsive while
    // reusing the synchronous existing preview parser for the small bounded file.
    await new Promise<void>(resolve => setTimeout(resolve, 0))
    abort(input.signal)
    let model: MarkdownPreviewModel
    try { model = createMarkdownPreviewModel(text) } catch { notices.add(FILE_HINT); continue }
    const all = [...group.marks, ...vetoes]
    let resolved: (Range | null)[]
    try { resolved = resolveReadingMarkAnchors(model, all.map(mark => mark.anchor)) } catch { notices.add(ANCHOR_HINT); continue }
    const vetoRanges = resolved.slice(group.marks.length)
    const vetoBlocks = vetoes.map((mark, i) => getAnchorBlock(model, mark, vetoRanges[i]))
    if (vetoBlocks.some(i => i < 0)) { notices.add(SCOPE_HINT); continue }
    const excludedIntervals = [...vetoRanges, ...vetoBlocks.flatMap(i => {
      // Excluding a heading also excludes the direct body block that heading
      // would have opened; a selected body mark cannot reopen it indirectly.
      if (model.blocks[i].type !== 'heading') return []
      const block = target(model, i)
      return block ? [{from:block.startOffset,to:block.endOffset}] : []
    })]
    const emitted = new Set<number>()
    for (const [i, mark] of group.marks.entries()) {
      abort(input.signal)
      const index = getAnchorBlock(model, mark, resolved[i])
      if (index < 0) { notices.add(ANCHOR_HINT); continue }
      const block = target(model, index)
      if (!block) { notices.add('部分标注所在位置没有可独立补入的正文块。'); continue }
      if (attached.length) {
        if (attached.some(doc => input.selectedDocumentIds.has(doc.id) || doc.sections.some(section =>
          input.selectedDocumentIds.has(section.id) && section.from < block.startLine && section.to >= block.endLine))) {
          covered++; continue
        }
        notices.add(SCOPE_HINT); continue
      }
      if (excludedIntervals.some(range => range && range.from < block.endOffset && range.to > block.startOffset)) {
        notices.add(SCOPE_HINT); continue
      }
      if (!eligible(block, mark)) { notices.add('部分正文块太短、过长或含外部引用，请手动选择需要的内容。'); continue }
      if (emitted.has(block.startOffset)) continue
      if (candidates.length >= MAX_BLOCKS) { notices.add(LIMIT_HINT); break }
      emitted.add(block.startOffset)
      const fromLine = block.startLine, toLine = block.endLine
      const title = `${fileName} · ${fromLine}${toLine === fromLine ? '' : '–'+toLine} 行`
      let heading = model.toc.length - 1
      while (heading >= 0 && model.toc[heading].line > fromLine) heading--
      const sectionTitle = model.toc[heading]?.text
      candidates.push({
        material: { id: `supplement:${candidates.length+1}`, kind:'document', title, text:block.rawSource.trim() },
        fileName, sectionTitle, fromLine, toLine,
      })
    }
  }
  return {candidates, notices:[...notices], covered}
}
