import { normalizeFilePath } from '@/services/pathIdentity'
import { getVisibleTextProjection, type MarkdownPreviewModel } from '@/services/markdownPreviewModel'
import { getTextForSourceRange, buildDocumentRangeInfo, type DocumentRange } from '@/services/previewHighlight'
import type { PreviewSelectionSnapshot } from '@/components/editor/markdownPreviewTypes'
import { isWebRuntime } from '@/services/runtimeCapabilities'
import { UnsupportedCapabilityError } from '@/services/externalHttp'

export type ReadingMarkType = 'highlight' | 'annotation'
export type ReadingMarkColor = 'yellow' | 'green' | 'blue' | 'pink'

export interface ReadingMarkAnchor {
  range: DocumentRange
  startOffset: number
  endOffset: number
  quote: string
  contextBefore: string
  contextAfter: string
}

export interface ReadingMark {
  id: string
  documentId: string
  documentPath: string
  type: ReadingMarkType
  anchor: ReadingMarkAnchor
  color: ReadingMarkColor
  note?: string
  noteCreatedAt?: number
  noteUpdatedAt?: number
  createdAt: number
  updatedAt: number
}

export interface CreateReadingMarkInput {
  documentPath: string
  type?: ReadingMarkType
  color?: ReadingMarkColor
  note?: string
  selection: PreviewSelectionSnapshot
  model?: MarkdownPreviewModel
}

export interface UpdateReadingMarkPatch {
  color?: ReadingMarkColor
  note?: string
  type?: ReadingMarkType
}

export type ReadingMarkConflictKind = 'exact' | 'overlap'

export interface ReadingMarkCreateConflict {
  mark: ReadingMark
  kind: ReadingMarkConflictKind
}

export type CreateReadingMarkResult =
  | { status: 'created'; mark: ReadingMark }
  | { status: 'conflict'; mark: ReadingMark; kind: ReadingMarkConflictKind }

export interface ResolvedReadingMark {
  mark: ReadingMark
  from: number
  to: number
}

export interface ReadingMarkRangeIndex {
  byId: Map<string, { from: number; to: number }>
  byBlockId: Map<string, ResolvedReadingMark[]>
  sorted: ResolvedReadingMark[]
}

async function invokeDatabase<T>(command: string, payload?: unknown): Promise<T> {
  if (isWebRuntime()) throw new UnsupportedCapabilityError('数据库相关能力')
  const [{ invoke }, { isDatabaseReady }] = await Promise.all([
    import('@tauri-apps/api/core'),
    import('@/services/database/db'),
  ])
  if (!isDatabaseReady()) throw new Error('数据库尚未就绪')
  return payload == null ? invoke<T>(command) : invoke<T>(command, payload as Record<string, unknown>)
}

export function readingDocumentId(documentPath: string): string {
  return `path:${normalizeFilePath(documentPath)}`
}

function clampContext(value: string, fromEnd: boolean): string {
  const chars = Array.from(value)
  return (fromEnd ? chars.slice(-64) : chars.slice(0, 64)).join('')
}

export function createReadingMarkAnchor(model: MarkdownPreviewModel, selection: PreviewSelectionSnapshot): ReadingMarkAnchor {
  const { from, to } = selection
  const rangeInfo = buildDocumentRangeInfo(model, from, to)
  if (!rangeInfo) throw new Error('无法为选区建立稳定的全文范围')
  const quote = getTextForSourceRange(model, from, to)
  if (!quote) throw new Error('选区没有可持久化的可见文本')
  return {
    range: rangeInfo.range,
    startOffset: from,
    endOffset: to,
    quote,
    contextBefore: clampContext(getTextForSourceRange(model, Math.max(0, from - 512), from), true),
    contextAfter: clampContext(getTextForSourceRange(model, to, Math.min(model.rawContent.length, to + 512)), false),
  }
}

interface ReadingMarkRow {
  id: string
  document_id: string
  document_path: string
  type: ReadingMarkType
  start_block_id: string
  start_block_offset: number
  end_block_id: string
  end_block_offset: number
  start_offset: number
  end_offset: number
  quote: string
  context_before: string
  context_after: string
  color: ReadingMarkColor
  note: string | null
  created_at: number
  updated_at: number
}

function timestamp(value: number): number {
  return value > 0 && value < 1_000_000_000_000 ? value * 1000 : value
}

export function decodeReadingMarkRow(row: ReadingMarkRow | Record<string, any>): ReadingMark {
  const raw = row as any
  const note = raw.note?.trim() || undefined
  const anchor = raw.anchor ?? {
    range: {
      startBlockId: raw.start_block_id ?? raw.startBlockId,
      startOffset: raw.start_block_offset ?? raw.startBlockOffset,
      endBlockId: raw.end_block_id ?? raw.endBlockId,
      endOffset: raw.end_block_offset ?? raw.endBlockOffset,
    },
    startOffset: raw.start_offset ?? raw.startOffset,
    endOffset: raw.end_offset ?? raw.endOffset,
    quote: raw.quote,
    contextBefore: raw.context_before ?? raw.contextBefore,
    contextAfter: raw.context_after ?? raw.contextAfter,
  }
  const rawRange = anchor.range ?? {}
  return {
    id: raw.id,
    documentId: raw.document_id ?? raw.documentId,
    documentPath: raw.document_path ?? raw.documentPath,
    // type 仅作为旧数据库字段保留；业务语义统一由 note 是否为空派生。
    type: note ? 'annotation' : 'highlight',
    anchor: {
      range: {
        startBlockId: rawRange.startBlockId ?? rawRange.start_block_id,
        startOffset: rawRange.startOffset ?? rawRange.start_offset,
        endBlockId: rawRange.endBlockId ?? rawRange.end_block_id,
        endOffset: rawRange.endOffset ?? rawRange.end_offset,
      },
      startOffset: anchor.startOffset ?? anchor.start_offset,
      endOffset: anchor.endOffset ?? anchor.end_offset,
      quote: anchor.quote,
      contextBefore: anchor.contextBefore ?? anchor.context_before ?? '',
      contextAfter: anchor.contextAfter ?? anchor.context_after ?? '',
    },
    color: raw.color,
    note,
    ...(typeof (raw.note_created_at ?? raw.noteCreatedAt) === 'number'
      ? { noteCreatedAt: timestamp(raw.note_created_at ?? raw.noteCreatedAt) } : {}),
    ...(Number.isSafeInteger(raw.note_updated_at ?? raw.noteUpdatedAt)
      ? { noteUpdatedAt: raw.note_updated_at ?? raw.noteUpdatedAt } : {}),
    createdAt: timestamp(raw.created_at ?? raw.createdAt),
    updatedAt: timestamp(raw.updated_at ?? raw.updatedAt),
  }
}

function toRustMark(mark: ReadingMark) {
  return {
    id: mark.id,
    documentId: mark.documentId,
    documentPath: mark.documentPath,
    type: mark.type,
    anchor: {
      range: mark.anchor.range,
      startOffset: mark.anchor.startOffset,
      endOffset: mark.anchor.endOffset,
      quote: mark.anchor.quote,
      contextBefore: mark.anchor.contextBefore,
      contextAfter: mark.anchor.contextAfter,
    },
    color: mark.color,
    note: mark.note ?? null,
    createdAt: mark.createdAt,
    updatedAt: mark.updatedAt,
  }
}

export async function loadReadingMarks(documentPath: string): Promise<ReadingMark[]> {
  if (!documentPath || isWebRuntime()) return []
  const rows = await invokeDatabase<ReadingMarkRow[]>('load_reading_marks', { documentId: readingDocumentId(documentPath) })
  return rows.map(decodeReadingMarkRow)
}

export async function loadReadingMarksPage(limit = 200, offset = 0): Promise<ReadingMark[]> {
  if (isWebRuntime()) return []
  const rows = await invokeDatabase<ReadingMarkRow[]>('load_reading_marks_page', { limit, offset })
  return rows.map(decodeReadingMarkRow)
}

export async function getReadingMarkById(id: string): Promise<ReadingMark> {
  return decodeReadingMarkRow(await invokeDatabase<ReadingMarkRow>('get_reading_mark', { id }))
}

export async function createReadingMark(input: CreateReadingMarkInput, model?: MarkdownPreviewModel): Promise<ReadingMark> {
  const documentPath = input.documentPath.trim()
  if (!normalizeFilePath(documentPath)) throw new Error('批注仅支持已保存的 Markdown 文件')
  const now = Date.now()
  const anchor = model
    ? createReadingMarkAnchor(model, input.selection)
    : {
        range: input.selection.range,
        startOffset: input.selection.from,
        endOffset: input.selection.to,
        quote: input.selection.text,
        contextBefore: '',
        contextAfter: '',
      }
  const mark: ReadingMark = {
    id: globalThis.crypto?.randomUUID?.() ?? `mark-${now}-${Math.random().toString(36).slice(2)}`,
    documentId: readingDocumentId(documentPath),
    documentPath,
    type: input.note?.trim() ? 'annotation' : 'highlight',
    anchor,
    color: input.color ?? 'yellow',
    note: input.note?.trim() || undefined,
    createdAt: now,
    updatedAt: now,
  }
  return decodeReadingMarkRow(await invokeDatabase<ReadingMarkRow>('upsert_reading_mark', { mark: toRustMark(mark) }))
}

export async function updateReadingMark(id: string, patch: UpdateReadingMarkPatch): Promise<ReadingMark> {
  if (isWebRuntime()) throw new UnsupportedCapabilityError('数据库相关能力')
  const current = decodeReadingMarkRow(await invokeDatabase<ReadingMarkRow>('get_reading_mark', { id }))
  const next: ReadingMark = {
    ...current,
    ...patch,
    note: patch.note === undefined ? current.note : (patch.note.trim() || undefined),
    type: patch.note !== undefined ? (patch.note.trim() ? 'annotation' : 'highlight') : (current.note?.trim() ? 'annotation' : 'highlight'),
    updatedAt: Date.now(),
  }
  return decodeReadingMarkRow(await invokeDatabase<ReadingMarkRow>('upsert_reading_mark', { mark: toRustMark(next) }))
}

export async function deleteReadingMark(id: string): Promise<void> {
  await invokeDatabase('delete_reading_mark', { id })
}

function getMarkVisibleText(model: MarkdownPreviewModel, from: number, to: number): string {
  let low = 0
  let high = model.blocks.length
  while (low < high) {
    const middle = (low + high) >> 1
    if (model.blocks[middle].endOffset <= from) low = middle + 1
    else high = middle
  }
  const first = low
  high = model.blocks.length
  while (low < high) {
    const middle = (low + high) >> 1
    if (model.blocks[middle].startOffset < to) low = middle + 1
    else high = middle
  }
  return getTextForSourceRange({ ...model, blocks: model.blocks.slice(first, low) }, from, to)
}

/** 批量构建引文命中，避免每条标记再次扫描整篇大文档。 */
function collectReadingMarkQuoteIndices(model: MarkdownPreviewModel, marks: ReadingMark[]): Map<string, number[] | null> {
  type Node = { next: Map<string, number>; fail: number; output: string | null; outputLink: number }
  const nodes: Node[] = [{ next: new Map(), fail: 0, output: null, outputLink: 0 }]
  const matches = new Map<string, number[] | null>()
  let size = 0
  for (const { anchor } of marks) {
    const quote = anchor.quote
    if (!quote || matches.has(quote)) continue
    matches.set(quote, [])
    size += quote.length
    // 极端长选区回到逐条扫描，避免构造无界前缀树。
    if (size > 250_000) { matches.set(quote, null); continue }
    let state = 0
    for (let index = 0; index < quote.length; index += 1) {
      const char = quote[index]
      let next = nodes[state].next.get(char)
      if (next === undefined) {
        next = nodes.length
        nodes[state].next.set(char, next)
        nodes.push({ next: new Map(), fail: 0, output: null, outputLink: 0 })
      }
      state = next
    }
    nodes[state].output = quote
  }
  if (nodes[0].next.size === 0) return matches
  const queue = [...nodes[0].next.values()]
  for (let index = 0; index < queue.length; index += 1) {
    const state = queue[index]
    for (const [char, child] of nodes[state].next) {
      let fallback = nodes[state].fail
      while (fallback && !nodes[fallback].next.has(char)) fallback = nodes[fallback].fail
      nodes[child].fail = nodes[fallback].next.get(char) ?? 0
      const failure = nodes[child].fail
      nodes[child].outputLink = nodes[failure].output ? failure : nodes[failure].outputLink
      queue.push(child)
    }
  }
  const text = getVisibleTextProjection(model).text
  let state = 0
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]
    while (state && !nodes[state].next.has(char)) state = nodes[state].fail
    state = nodes[state].next.get(char) ?? 0
    for (let found = state; found; found = nodes[found].outputLink) {
      const quote = nodes[found].output
      if (!quote) continue
      const positions = matches.get(quote)
      if (!positions) continue
      // 高频引文不在内存中累积无界位置；需要时改用逐条扫描。
      if (positions.length >= 10_000) matches.set(quote, null)
      else positions.push(index - quote.length + 1)
    }
  }
  return matches
}

type ReadingMarkQuoteRange = { from: number; to: number }

function findReadingMarkQuoteCandidates(model: MarkdownPreviewModel, quote: string, indices?: number[] | null): ReadingMarkQuoteRange[] | null {
  if (!quote) return null
  const projection = getVisibleTextProjection(model)
  const visible = projection.text
  const sourceOffset = (index: number, end: boolean): number | null => {
    let low = 0
    let high = projection.parts.length
    while (low < high) {
      const middle = (low + high) >> 1
      if (projection.parts[middle].projFrom <= index) low = middle + 1
      else high = middle
    }
    const part = projection.parts[low - 1]
    if (!part || index >= part.projFrom + part.text.length) return null
    const offset = index - part.projFrom + (end ? 1 : 0)
    return part.sourceBoundaries?.[offset] ?? part.srcFrom + offset
  }
  const candidates: ReadingMarkQuoteRange[] = []
  const positions = indices ?? (() => {
    const found: number[] = []
    for (let index = visible.indexOf(quote); index !== -1; index = visible.indexOf(quote, index + 1)) found.push(index)
    return found
  })()
  for (const index of positions) {
    const from = sourceOffset(index, false)
    const to = sourceOffset(index + quote.length - 1, true)
    if (from === null || to === null || getMarkVisibleText(model, from, to) !== quote) return null
    candidates.push({ from, to })
  }
  return candidates
}

function matchReadingMarkQuoteCandidates(
  model: MarkdownPreviewModel,
  candidates: ReadingMarkQuoteRange[] | null,
  anchors: ReadingMarkAnchor[],
): Array<ReadingMarkQuoteRange | null> {
  if (!candidates || candidates.length < 2) return anchors.map(() => candidates?.[0] ?? null)
  // undefined means no match yet; null means more than one match.
  const matches: Array<ReadingMarkQuoteRange | null | undefined> = Array(anchors.length).fill(undefined)
  for (const candidate of candidates) {
    const { from, to } = candidate
    const before = getMarkVisibleText(model, Math.max(0, from - 512), from)
    const after = getMarkVisibleText(model, to, Math.min(model.rawContent.length, to + 512))
    anchors.forEach(({ contextBefore, contextAfter }, index) => {
      if (matches[index] !== null && before.endsWith(contextBefore) && after.startsWith(contextAfter)) {
        matches[index] = matches[index] === undefined ? candidate : null
      }
    })
  }
  return matches.map((match) => match ?? null)
}

function findReliableReadingMarkQuote(model: MarkdownPreviewModel, mark: ReadingMark, indices?: number[] | null): ReadingMarkQuoteRange | null {
  const candidates = findReadingMarkQuoteCandidates(model, mark.anchor.quote, indices)
  return matchReadingMarkQuoteCandidates(model, candidates, [mark.anchor])[0]
}

/** Resolve in input order, sharing candidate and context extraction for identical quotes. */
export function resolveReadingMarkAnchors(model: MarkdownPreviewModel, anchors: ReadingMarkAnchor[]): Array<ReadingMarkQuoteRange | null> {
  const indicesByQuote = new Map<string, number[]>()
  anchors.forEach(({ quote }, index) => {
    const indices = indicesByQuote.get(quote)
    if (indices) indices.push(index)
    else indicesByQuote.set(quote, [index])
  })
  const results: Array<ReadingMarkQuoteRange | null> = Array(anchors.length).fill(null)
  for (const [quote, indices] of indicesByQuote) {
    const candidates = findReadingMarkQuoteCandidates(model, quote)
    const matches = matchReadingMarkQuoteCandidates(model, candidates, indices.map((index) => anchors[index]))
    indices.forEach((index, offset) => { results[index] = matches[offset] })
  }
  return results
}

export function resolveReadingMarkAnchor(model: MarkdownPreviewModel, mark: ReadingMark): { from: number; to: number } | null {
  return findReliableReadingMarkQuote(model, mark)
}

/** 新文件的旧坐标不是定位证据；只接受唯一引文或上下文唯一的引文。 */
export function resolveReadingMarkRelinkAnchor(model: MarkdownPreviewModel, mark: ReadingMark): ReadingMarkAnchor | null {
  const candidate = findReliableReadingMarkQuote(model, mark)
  if (!candidate) return null
  const info = buildDocumentRangeInfo(model, candidate.from, candidate.to)
  if (!info) return null
  return createReadingMarkAnchor(model, { range: info.range, from: candidate.from, to: candidate.to, text: mark.anchor.quote, startLine: 1, endLine: 1 })
}

/** 构建文档级 ReadingMark 索引；DOM 不是索引来源，虚拟块挂载状态不参与计算。 */
export function buildReadingMarkRangeIndex(model: MarkdownPreviewModel, marks: ReadingMark[]): ReadingMarkRangeIndex {
  const byId = new Map<string, { from: number; to: number }>()
  const byBlockId = new Map<string, ResolvedReadingMark[]>()
  const sorted: ResolvedReadingMark[] = []
  if (!marks.length) return { byId, byBlockId, sorted }
  const blockCount = model.blocks.length
  const quoteIndices = collectReadingMarkQuoteIndices(model, marks)

  for (const mark of marks) {
    // 旧坐标只能作为候选，正文变化后必须核对引文，避免错误高亮。
    const range = findReliableReadingMarkQuote(model, mark, quoteIndices.get(mark.anchor.quote))
    if (!range || range.to <= range.from) continue
    const entry = { mark, from: range.from, to: range.to }
    byId.set(mark.id, range)
    sorted.push(entry)
    if (blockCount === 0) continue
    let first = 0
    let low = 0
    let high = blockCount
    while (low < high) {
      const middle = (low + high) >> 1
      if (model.blocks[middle].endOffset <= range.from) low = middle + 1
      else high = middle
    }
    first = low
    for (let index = first; index < blockCount; index += 1) {
      const block = model.blocks[index]
      if (block.startOffset >= range.to) break
      if (block.endOffset <= range.from) continue
      const list = byBlockId.get(block.blockId)
      if (list) list.push(entry)
      else byBlockId.set(block.blockId, [entry])
    }
  }

  sorted.sort((left, right) => left.from - right.from || left.to - right.to || left.mark.id.localeCompare(right.mark.id))
  return { byId, byBlockId, sorted }
}

/** 按半开区间判断冲突；首尾相邻不冲突。 */
export function findReadingMarkConflict(
  index: ReadingMarkRangeIndex,
  from: number,
  to: number,
): ReadingMarkCreateConflict | null {
  if (to <= from) return null
  for (const entry of index.sorted) {
    if (entry.from >= to) break
    if (entry.to <= from) continue
    const kind: ReadingMarkConflictKind = entry.from === from && entry.to === to ? 'exact' : 'overlap'
    return { mark: entry.mark, kind }
  }
  return null
}
