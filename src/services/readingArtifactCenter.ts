import { markResultTime } from './database/markTime'
import type { ReadingArtifact, ReadingArtifactReference } from '@/services/database/readingArtifacts'
import {
  getAnnotationStructuredContent,
  getReadingArtifactQuestion,
  getReadingArtifactReferences,
  getReadingArtifactOriginalSelections,
  getReadingArtifactReferencedSourceIds,
  getEffectiveReadingArtifactSource,
  getReadingArtifactRelinkProjection,
  decodeReadingArtifact,
  type ReadingArtifactRelinkProjection,
  type ReadingArtifactRelinkProof,
  type ReadingArtifactRow,
  computeMarkdownBlockFingerprint,
} from '@/services/database/readingArtifacts'
import type { OriginalSelectionSnapshot } from '@/services/originalSelections'
import type { SourceReferenceId } from '@/services/ai/sourceReferences'
import { normalizeFilePath } from '@/services/pathIdentity'
import type { ReadingMark, ReadingMarkAnchor, ReadingMarkColor } from '@/services/readingMarks'
import { createReadingMarkAnchor, decodeReadingMarkRow, resolveReadingMarkRelinkAnchor } from '@/services/readingMarks'
import { inspectReadingRelinkCandidate, inspectWorkspaceRelinkCandidate, type ReadingRelinkCandidate } from '@/hooks/useTauri'
import { createMarkdownPreviewModel, searchVisibleText } from '@/services/markdownPreviewModel'
import { buildDocumentRangeInfo, getTextForSourceRange } from '@/services/previewHighlight'
import { isSameFilePath } from '@/services/pathIdentity'
import { isWebRuntime } from '@/services/runtimeCapabilities'
import { UnsupportedCapabilityError } from '@/services/externalHttp'
import { normalizeWorkspacePath, type WorkspaceRoot } from '@/services/workspaceIdentity'
import { workspaceRelativePath } from '@/services/workspaceIdentity'

export type ReadingArtifactItemType =
  | 'highlight'
  | 'annotation'
  | 'summary'
  | 'question_set'
  | 'reading_note'
  | 'ai_explanation'

export interface ReadingArtifactLocation {
  headingPath?: string[]
  startLine?: number
  endLine?: number
  startOffset?: number
  endOffset?: number
}

export interface ReadingArtifactDocumentRef {
  documentId: string
  filePath?: string
  fileName: string
  /** 经 SQLite 来源快照或已核验重关联投影保存的完整文件 SHA-256。 */
  contentHash?: string
  workspaceId?: string
  locations: ReadingArtifactLocation[]
}

export interface ReadingArtifactItem {
  key: `mark:${string}` | `ai:${string}`
  id: string
  backing: 'reading_mark' | 'reading_artifact'
  source: 'user' | 'ai'
  type: ReadingArtifactItemType
  title: string
  documentRefs: ReadingArtifactDocumentRef[]
  workspaceId?: string
  conversationId?: string
  anchor?: ReadingMarkAnchor
  quote?: string
  content?: string
  color?: ReadingMarkColor
  question?: string
  references?: ReadingArtifactReference[]
  originalSelections?: OriginalSelectionSnapshot[]
  referencedSourceIds?: SourceReferenceId[]
  createdAt: number
  noteUpdatedAt?: number
  noteDateEstimated?: boolean
  updatedAt: number
}

export type ReadingArtifactTypeFilter = ReadingArtifactItemType

export interface ReadingArtifactDocumentSummary {
  documentRef: ReadingArtifactDocumentRef | null
  total: number
  highlights: number
  annotations: number
  aiArtifacts: number
  latestCreatedAt: number
}

const AI_TYPE_MAP: Record<ReadingArtifact['type'], ReadingArtifactItemType> = {
  summary: 'summary',
  question_set: 'question_set',
  annotation: 'ai_explanation',
  note: 'reading_note',
}

function isInsideWorkspace(filePath: string, workspacePath: string): boolean {
  const file = normalizeFilePath(filePath)
  const workspace = normalizeWorkspacePath(workspacePath)
  return Boolean(file && workspace && (file === workspace || file.startsWith(`${workspace}/`)))
}

function findWorkspaceId(filePath: string | undefined, workspaceRoots: readonly WorkspaceRoot[]): string | undefined {
  if (!filePath) return undefined
  return workspaceRoots
    .filter((root) => isInsideWorkspace(filePath, root.path))
    .sort((left, right) => normalizeWorkspacePath(right.path).length - normalizeWorkspacePath(left.path).length)[0]?.id
}

function fileNameFromPath(filePath: string): string {
  return filePath.split(/[/\\]/).filter(Boolean).pop() || filePath
}

function documentIdFor(filePath: string): string {
  return `path:${normalizeFilePath(filePath)}`
}

function appendLocation(ref: ReadingArtifactDocumentRef, location: ReadingArtifactLocation): void {
  const sameRange = location.startLine !== undefined && location.endLine !== undefined
    ? ref.locations.find((item) => item.startLine === location.startLine && item.endLine === location.endLine)
    : undefined
  if (sameRange) {
    if (location.startOffset !== undefined) sameRange.startOffset = location.startOffset
    if (location.endOffset !== undefined) sameRange.endOffset = location.endOffset
    return
  }
  const key = JSON.stringify(location)
  if (!ref.locations.some((item) => JSON.stringify(item) === key)) ref.locations.push(location)
}

function buildAiDocumentRefs(
  artifact: ReadingArtifact,
  references: readonly ReadingArtifactReference[],
  workspaceRoots: readonly WorkspaceRoot[],
): ReadingArtifactDocumentRef[] {
  const refs = new Map<string, ReadingArtifactDocumentRef>()
  const add = (filePath: string | undefined, fileName: string | undefined, location: ReadingArtifactLocation, contentHash?: string | null) => {
    const normalized = normalizeFilePath(filePath)
    const name = fileName?.trim() || (filePath ? fileNameFromPath(filePath) : '')
    if (!normalized && !name) return
    const documentId = normalized
      ? documentIdFor(filePath!)
      : `legacy-source:${artifact.id}:${name.toLocaleLowerCase()}`
    const current = refs.get(documentId) ?? {
      documentId,
      ...(filePath ? { filePath } : {}),
      fileName: name,
      workspaceId: findWorkspaceId(filePath, workspaceRoots),
      locations: [],
    }
    if (contentHash) current.contentHash = contentHash
    appendLocation(current, location)
    refs.set(documentId, current)
  }

  for (const reference of references) {
    if (reference.kind !== 'local') continue
    add(reference.filePath, reference.fileName, {
      headingPath: reference.titlePath,
      startLine: reference.startLine,
      endLine: reference.endLine,
    })
  }

  const source = getEffectiveReadingArtifactSource(artifact)
  if (source?.filePath || source?.fileName) {
    const annotation = getAnnotationStructuredContent(artifact)
    const projection = getReadingArtifactRelinkProjection(artifact)
    const sourceProof = projection?.proofs.find((proof) =>
      isSameFilePath(proof.filePath, source.filePath) && proof.startLine === source.startLine && proof.endLine === source.endLine)
    const relocatedSource = Boolean(sourceProof)
    add(source.filePath || undefined, source.fileName || undefined, {
      headingPath: source.headingPath || undefined,
      startLine: source.startLine || undefined,
      endLine: source.endLine || undefined,
      startOffset: relocatedSource ? undefined : annotation?.startOffset ?? undefined,
      endOffset: relocatedSource ? undefined : annotation?.endOffset ?? undefined,
    }, sourceProof?.contentHash ?? source.contentHash)
  }

  return [...refs.values()]
}

export interface PreparedReadingRelink {
  kind: 'mark' | 'ai'
  id: string
  expectedSnapshot: string
  candidatePath: string
  candidate: ReadingRelinkCandidate
  oldPath: string
  oldStartLine?: number
  oldEndLine?: number
  quote: string
  anchor: ReadingMarkAnchor | null
  failureReason?: string
  projection?: ReadingArtifactRelinkProjection
}

async function relinkInvoke<T>(command: string, payload: Record<string, unknown>): Promise<T> {
  if (isWebRuntime()) throw new UnsupportedCapabilityError('数据库相关能力')
  const [{ isDatabaseReady }, { invoke }] = await Promise.all([import('@/services/database/db'), import('@tauri-apps/api/core')])
  if (!isDatabaseReady()) throw new Error('数据库尚未就绪')
  return invoke<T>(command, payload)
}

function lineAt(content: string, offset: number): number {
  return content.slice(0, offset).split(/\r\n|\r|\n/).length
}

function anchorByFingerprint(model: ReturnType<typeof createMarkdownPreviewModel>, quote: string, fingerprint: string): ReadingMarkAnchor | null {
  const blocks = model.blocks.filter((block) => computeMarkdownBlockFingerprint(block.rawSource) === fingerprint)
  if (blocks.length !== 1) return null
  const block = blocks[0]
  const visible = getTextForSourceRange(model, block.startOffset, block.endOffset)
  const first = visible.indexOf(quote)
  if (first < 0 || visible.indexOf(quote, first + 1) >= 0) return null
  const matches = searchVisibleText(model, quote).filter((hit) => hit.from >= block.startOffset && hit.to <= block.endOffset && getTextForSourceRange(model, hit.from, hit.to) === quote)
  const hit = matches.length === 1 ? matches[0] : undefined
  const info = hit && buildDocumentRangeInfo(model, hit.from, hit.to)
  return hit && info ? createReadingMarkAnchor(model, { range: info.range, from: hit.from, to: hit.to, text: quote, startLine: block.startLine, endLine: block.endLine }) : null
}

export function resolveRelinkedAiAnchor(content: string, proof: ReadingArtifactRelinkProof): ReadingMarkAnchor | null {
  const mark: ReadingMark = { id: '', documentId: '', documentPath: proof.filePath, type: 'highlight', anchor: proof.anchor, color: 'yellow', createdAt: 0, updatedAt: 0 }
  const model = createMarkdownPreviewModel(content)
  return resolveReadingMarkRelinkAnchor(model, mark)
    ?? (proof.blockFingerprint ? anchorByFingerprint(model, proof.anchor.quote, proof.blockFingerprint) : null)
}

function sameLocation(path: string | null | undefined, start: number | null | undefined, end: number | null | undefined, oldPath: string, location?: ReadingArtifactLocation): boolean {
  return isSameFilePath(path, oldPath) && (location?.startLine === undefined
    ? start == null && end == null
    : (start ?? undefined) === location.startLine && (end ?? undefined) === location.endLine)
}

/** 重新读取 SQLite 行和候选文件，核对阶段不修改任何持久数据。 */
export async function prepareReadingRelink(item: ReadingArtifactItem, oldPath: string, location: ReadingArtifactLocation | undefined, candidatePath: string): Promise<PreparedReadingRelink> {
  const kind = item.source === 'user' ? 'mark' : 'ai'
  const [expectedSnapshot, candidate] = await Promise.all([
    relinkInvoke<string>('read_relink_snapshot', { kind, id: item.id }),
    inspectReadingRelinkCandidate(candidatePath),
  ])
  return prepareReadingRelinkFromSnapshot(item, oldPath, location, candidatePath, expectedSnapshot, candidate, createMarkdownPreviewModel(candidate.content))
}

function prepareReadingRelinkFromSnapshot(item: ReadingArtifactItem, oldPath: string, location: ReadingArtifactLocation | undefined, candidatePath: string, expectedSnapshot: string, candidate: ReadingRelinkCandidate, model: ReturnType<typeof createMarkdownPreviewModel>): PreparedReadingRelink {
  const kind = item.source === 'user' ? 'mark' : 'ai'
  const row = JSON.parse(expectedSnapshot) as Record<string, unknown>
  if (kind === 'mark') {
    const mark = decodeReadingMarkRow(row)
    if (!isSameFilePath(mark.documentPath, oldPath)) throw new Error('成果来源已变化，请重新选择')
    const anchor = resolveReadingMarkRelinkAnchor(model, mark)
    return { kind, id: item.id, expectedSnapshot, candidatePath, candidate, oldPath, quote: mark.anchor.quote, anchor }
  }
  const artifact = decodeReadingArtifact(row as unknown as ReadingArtifactRow)
  const source = getEffectiveReadingArtifactSource(artifact)
  const references = getReadingArtifactReferences(artifact)
  const citedReferences = getReadingArtifactReferences(artifact, true)
  const matchesReference = (ref: ReadingArtifactReference) => ref.kind === 'local' && sameLocation(ref.filePath, ref.startLine, ref.endLine, oldPath, location)
  const sourceMatches = source && sameLocation(source.filePath, source.startLine, source.endLine, oldPath, location)
  if (!sourceMatches && !references.some(matchesReference)) throw new Error('成果来源已变化，请重新选择')
  const oldProjection = getReadingArtifactRelinkProjection(artifact)
  const oldProof = oldProjection?.proofs.find((proof) => sameLocation(proof.filePath, proof.startLine, proof.endLine, oldPath, location))
  const selections = getReadingArtifactOriginalSelections(artifact).filter((entry) => !entry.truncated && !entry.previewOnly
    && sameLocation(entry.filePath, entry.startLine, entry.endLine, oldPath, location))
  const annotation = sourceMatches ? getAnnotationStructuredContent(artifact) : null
  const quotes = [...new Set(selections.map((entry) => entry.text))]
  // AI 解读的 quote 在旧数据中可能只是标题，不能单独作为真实选区。
  const fingerprintQuote = !oldProof && quotes.length === 0 && annotation?.contextFingerprint ? annotation.quote : ''
  const quote = oldProof?.anchor.quote ?? (quotes.length === 1 ? quotes[0] : fingerprintQuote)
  const blankAnchor: ReadingMarkAnchor = { range: { startBlockId: '', startOffset: 0, endBlockId: '', endOffset: 0 }, startOffset: 0, endOffset: 0, quote, contextBefore: '', contextAfter: '' }
  const mark: ReadingMark = { id: artifact.id, documentId: '', documentPath: oldPath, type: 'highlight', anchor: oldProof?.anchor ?? blankAnchor, color: 'yellow', createdAt: 0, updatedAt: 0 }
  const fingerprint = oldProof?.blockFingerprint ?? (fingerprintQuote ? annotation?.contextFingerprint ?? undefined : undefined)
  const anchor = (quote && !fingerprintQuote ? resolveReadingMarkRelinkAnchor(model, mark) : null)
    ?? (quote && fingerprint ? anchorByFingerprint(model, quote, fingerprint) : null)
  if (!anchor) return { kind, id: item.id, expectedSnapshot, candidatePath, candidate, oldPath, oldStartLine: location?.startLine, oldEndLine: location?.endLine, quote, anchor }
  const startLine = lineAt(candidate.content, anchor.startOffset)
  const endLine = lineAt(candidate.content, Math.max(anchor.startOffset, anchor.endOffset - 1))
  const filePath = candidate.displayPath
  const fileName = filePath.split(/[/\\]/).pop() || filePath
  const collidesWithOtherSource = references.some((ref) => ref.kind === 'local' && !matchesReference(ref)
    && isSameFilePath(ref.filePath, filePath) && ref.startLine === startLine && ref.endLine === endLine)
    || Boolean(source && !sourceMatches && isSameFilePath(source.filePath, filePath) && source.startLine === startLine && source.endLine === endLine)
  if (collidesWithOtherSource) return { kind, id: item.id, expectedSnapshot, candidatePath, candidate, oldPath, oldStartLine: location?.startLine, oldEndLine: location?.endLine, quote, anchor: null, failureReason: '候选位置与该成果的其他来源重叠，无法区分' }
  const verifiedBlock = fingerprint ? model.blocks.find((block) => block.startOffset <= anchor.startOffset && block.endOffset >= anchor.endOffset) : undefined
  const verifiedFingerprint = verifiedBlock ? computeMarkdownBlockFingerprint(verifiedBlock.rawSource) : undefined
  const replaceReference = (ref: ReadingArtifactReference): ReadingArtifactReference => matchesReference(ref) && ref.kind === 'local'
    ? { ...ref, filePath, fileName, startLine, endLine, titlePath: undefined, heading: undefined } : ref
  const projection: ReadingArtifactRelinkProjection = {
    source: sourceMatches && source ? { ...source, filePath, fileName, startLine, endLine, headingPath: null, contentHash: null } : source,
    references: references.map(replaceReference),
    citedReferences: citedReferences.map(replaceReference),
    proofs: [...(oldProjection?.proofs ?? []).filter((proof) => !sameLocation(proof.filePath, proof.startLine, proof.endLine, oldPath, location)), { filePath, startLine, endLine, anchor, contentHash: candidate.contentHash, ...(verifiedFingerprint ? { blockFingerprint: verifiedFingerprint } : {}) }],
  }
  return { kind, id: item.id, expectedSnapshot, candidatePath, candidate, oldPath, oldStartLine: location?.startLine, oldEndLine: location?.endLine, quote, anchor, projection }
}

export async function commitReadingRelink(prepared: PreparedReadingRelink): Promise<{ kind: 'mark'; mark: ReadingMark } | { kind: 'ai'; artifact: ReadingArtifact }> {
  if (!prepared.anchor) throw new Error('未找到可靠的原文位置')
  const snapshot = await relinkInvoke<string>('commit_reading_relink', { request: {
    kind: prepared.kind, id: prepared.id, expectedSnapshot: prepared.expectedSnapshot,
    oldPath: prepared.oldPath, oldStartLine: prepared.oldStartLine ?? null, oldEndLine: prepared.oldEndLine ?? null,
    candidatePath: prepared.candidatePath, canonicalPath: prepared.candidate.canonicalPath,
    contentHash: prepared.candidate.contentHash, anchor: prepared.kind === 'mark' ? prepared.anchor : null,
    projection: prepared.projection ?? null,
  } })
  const row = JSON.parse(snapshot) as Record<string, unknown>
  return prepared.kind === 'mark'
    ? { kind: 'mark', mark: decodeReadingMarkRow(row) }
    : { kind: 'ai', artifact: decodeReadingArtifact(row as unknown as ReadingArtifactRow) }
}

export interface PreparedReadingRelinkGroup {
  item: ReadingArtifactItem
  locations: PreparedReadingRelink[]
  model?: ReturnType<typeof createMarkdownPreviewModel>
}

/** 按数据库完整结果核对，候选内容和全文模型只读取、解析一次。 */
export async function prepareReadingRelinkBatch(oldPath: string, candidatePath: string): Promise<PreparedReadingRelinkGroup[]> {
  const candidate = await inspectReadingRelinkCandidate(candidatePath)
  return prepareReadingRelinkBatchForCandidate(oldPath, candidatePath, candidate)
}

export async function prepareReadingRelinkBatchForCandidate(oldPath: string, candidatePath: string, candidate: ReadingRelinkCandidate): Promise<PreparedReadingRelinkGroup[]> {
  const { loadReadingArtifactsForRelink } = await import('@/services/database/readingArtifactCenter')
  const { marks, artifacts } = await loadReadingArtifactsForRelink(oldPath)
  const model = createMarkdownPreviewModel(candidate.content)
  const result: PreparedReadingRelinkGroup[] = []
  for (const item of [...marks.map((mark) => adaptReadingMark(mark)), ...artifacts.map((artifact) => adaptAiReadingArtifact(artifact))]) {
    const kind = item.source === 'user' ? 'mark' : 'ai'
    const original = await relinkInvoke<string>('read_relink_snapshot', { kind, id: item.id })
    let working = original
    const locations: PreparedReadingRelink[] = []
    const refs = item.documentRefs.filter((ref) => isSameFilePath(ref.filePath, oldPath))
    const targets = kind === 'mark' ? [undefined] : refs.flatMap((ref) => ref.locations.length ? ref.locations : [undefined])
    for (const location of targets) {
      const prepared = prepareReadingRelinkFromSnapshot(item, oldPath, location, candidatePath, working, candidate, model)
      prepared.expectedSnapshot = original
      locations.push(prepared)
      if (prepared.projection) {
        const row = JSON.parse(working) as ReadingArtifactRow
        const structured = row.structured_content ? JSON.parse(row.structured_content) as Record<string, unknown> : {}
        row.structured_content = JSON.stringify({ ...structured, sourceRelinkProjection: prepared.projection })
        working = JSON.stringify(row)
      }
    }
    if (locations.length) result.push({ item, locations, model })
  }
  return result
}

export async function commitReadingRelinkBatch(groups: PreparedReadingRelinkGroup[], expectedFileIdentity?: string): Promise<Array<{ kind: 'mark'; mark: ReadingMark } | { kind: 'ai'; artifact: ReadingArtifact }>> {
  const selected = groups.flatMap((group) => group.locations.filter((entry) => entry.anchor))
  if (!selected.length) throw new Error('未选择可以恢复的成果')
  const requests = selected.map((entry) => ({
    kind: entry.kind, id: entry.id, expectedSnapshot: entry.expectedSnapshot,
    oldPath: entry.oldPath, oldStartLine: entry.oldStartLine ?? null, oldEndLine: entry.oldEndLine ?? null,
    candidatePath: entry.candidatePath, canonicalPath: entry.candidate.canonicalPath,
    contentHash: entry.candidate.contentHash, anchor: entry.kind === 'mark' ? entry.anchor : null,
    projection: entry.projection ?? null,
  }))
  const snapshots = await relinkInvoke<string[]>('commit_reading_relink_batch', { requests, ...(expectedFileIdentity ? { expectedFileIdentity } : {}) })
  return snapshots.map((snapshot, index) => {
    const row = JSON.parse(snapshot) as Record<string, unknown>
    return selected[index].kind === 'mark'
      ? { kind: 'mark' as const, mark: decodeReadingMarkRow(row) }
      : { kind: 'ai' as const, artifact: decodeReadingArtifact(row as unknown as ReadingArtifactRow) }
  })
}

export interface WorkspaceRelinkFile {
  oldPath: string
  relativePath: string
  groups: PreparedReadingRelinkGroup[]
  error?: string
}

export async function prepareWorkspaceRelink(oldRoot: string, newRoot: string, cancelled: () => boolean = () => false): Promise<WorkspaceRelinkFile[]> {
  const { loadWorkspaceRelinkPaths } = await import('@/services/database/readingArtifactCenter')
  const paths = await loadWorkspaceRelinkPaths(oldRoot)
  const files: WorkspaceRelinkFile[] = []
  for (const oldPath of paths) {
    if (cancelled()) throw new Error('核对已取消')
    const relativePath = workspaceRelativePath(oldRoot, oldPath)
    if (!relativePath) continue
    let candidate: ReadingRelinkCandidate
    try {
      candidate = await inspectWorkspaceRelinkCandidate(newRoot, relativePath)
    } catch (error) {
      if (cancelled()) throw error
      files.push({ oldPath, relativePath, groups: [], error: error instanceof Error ? error.message : String(error) })
      continue
    }
    if (cancelled()) throw new Error('核对已取消')
    const groups = await prepareReadingRelinkBatchForCandidate(oldPath, candidate.displayPath, candidate)
    files.push({ oldPath, relativePath, groups })
  }
  return files
}

export async function commitWorkspaceRelink(oldRoot: string, newRoot: string, files: WorkspaceRelinkFile[]): Promise<Array<{ oldPath: string; result: { kind: 'mark'; mark: ReadingMark } | { kind: 'ai'; artifact: ReadingArtifact } }>> {
  const originals = new Map<string, string>()
  const working = new Map<string, string>()
  const prepared: Array<{ relativePath: string; entry: PreparedReadingRelink }> = []
  for (const file of files) for (const group of file.groups) for (const initial of group.locations) {
    if (!initial.anchor || !group.model) continue
    const key = `${initial.kind}:${initial.id}`
    const original = originals.get(key) ?? initial.expectedSnapshot
    if (original !== initial.expectedSnapshot) throw new Error('成果在核对期间发生变化，请重新核对')
    originals.set(key, original)
    const location = initial.oldStartLine === undefined ? undefined : { startLine: initial.oldStartLine, endLine: initial.oldEndLine }
    const entry = prepareReadingRelinkFromSnapshot(group.item, file.oldPath, location, initial.candidatePath, working.get(key) ?? original, initial.candidate, group.model)
    if (!entry.anchor) throw new Error('多个来源的候选位置冲突，请重新核对')
    entry.expectedSnapshot = original
    prepared.push({ relativePath: file.relativePath, entry })
    if (entry.projection) {
      const row = JSON.parse(working.get(key) ?? original) as ReadingArtifactRow
      const structured = row.structured_content ? JSON.parse(row.structured_content) as Record<string, unknown> : {}
      row.structured_content = JSON.stringify({ ...structured, sourceRelinkProjection: entry.projection })
      working.set(key, JSON.stringify(row))
    }
  }
  if (!prepared.length) return []
  const requests = prepared.map(({ relativePath, entry }) => ({ relativePath, request: {
    kind: entry.kind, id: entry.id, expectedSnapshot: entry.expectedSnapshot,
    oldPath: entry.oldPath, oldStartLine: entry.oldStartLine ?? null, oldEndLine: entry.oldEndLine ?? null,
    candidatePath: entry.candidatePath, canonicalPath: entry.candidate.canonicalPath,
    contentHash: entry.candidate.contentHash, anchor: entry.kind === 'mark' ? entry.anchor : null,
    projection: entry.projection ?? null,
  } }))
  const snapshots = await relinkInvoke<string[]>('commit_workspace_relink', { oldRoot, newRoot, requests })
  return snapshots.map((snapshot, index) => {
    const row = JSON.parse(snapshot) as Record<string, unknown>
    const entry = prepared[index].entry
    return { oldPath: entry.oldPath, result: entry.kind === 'mark'
      ? { kind: 'mark' as const, mark: decodeReadingMarkRow(row) }
      : { kind: 'ai' as const, artifact: decodeReadingArtifact(row as unknown as ReadingArtifactRow) } }
  })
}

export function adaptReadingMark(
  mark: ReadingMark,
  workspaceRoots: readonly WorkspaceRoot[] = [],
): ReadingArtifactItem {
  const workspaceId = findWorkspaceId(mark.documentPath, workspaceRoots)
  const type = mark.note?.trim() ? 'annotation' : 'highlight'
  return {
    key: `mark:${mark.id}`,
    id: mark.id,
    backing: 'reading_mark',
    source: 'user',
    type,
    title: type === 'annotation' ? '批注' : '高亮',
    documentRefs: [{
      documentId: documentIdFor(mark.documentPath),
      filePath: mark.documentPath,
      fileName: fileNameFromPath(mark.documentPath),
      workspaceId,
      locations: [{ startOffset: mark.anchor.startOffset, endOffset: mark.anchor.endOffset }],
    }],
    workspaceId,
    anchor: mark.anchor,
    quote: mark.anchor.quote,
    content: mark.note,
    color: mark.color,
    createdAt: markResultTime(mark),
    ...(type === 'annotation' ? { noteUpdatedAt: mark.noteUpdatedAt, noteDateEstimated: !mark.noteCreatedAt } : {}),
    updatedAt: mark.updatedAt,
  }
}

export function adaptAiReadingArtifact(
  artifact: ReadingArtifact,
  workspaceRoots: readonly WorkspaceRoot[] = [],
): ReadingArtifactItem {
  const references = getReadingArtifactReferences(artifact)
  const documentRefs = buildAiDocumentRefs(artifact, references, workspaceRoots)
  const workspaceIds = [...new Set(documentRefs.map((ref) => ref.workspaceId).filter(Boolean))]
  return {
    key: `ai:${artifact.id}`,
    id: artifact.id,
    backing: 'reading_artifact',
    source: 'ai',
    type: AI_TYPE_MAP[artifact.type],
    title: artifact.title,
    documentRefs,
    workspaceId: workspaceIds.length === 1 ? workspaceIds[0] : undefined,
    quote: artifact.source?.quote || getAnnotationStructuredContent(artifact)?.quote || undefined,
    content: artifact.content,
    question: getReadingArtifactQuestion(artifact) || undefined,
    references: getReadingArtifactReferences(artifact, true),
    originalSelections: getReadingArtifactOriginalSelections(artifact),
    referencedSourceIds: getReadingArtifactReferencedSourceIds(artifact),
    createdAt: artifact.createdAt,
    updatedAt: artifact.updatedAt,
  }
}

export function buildReadingArtifactItems(
  marks: readonly ReadingMark[],
  aiArtifacts: readonly ReadingArtifact[],
  workspaceRoots: readonly WorkspaceRoot[] = [],
): ReadingArtifactItem[] {
  return [
    ...marks.map((mark) => adaptReadingMark(mark, workspaceRoots)),
    ...aiArtifacts.map((artifact) => adaptAiReadingArtifact(artifact, workspaceRoots)),
  ]
}

export function listRecentArtifacts(items: readonly ReadingArtifactItem[]): ReadingArtifactItem[] {
  return [...items].sort((left, right) => right.createdAt - left.createdAt || left.key.localeCompare(right.key))
}

export function getArtifactDocumentRefs(item: ReadingArtifactItem): ReadingArtifactDocumentRef[] {
  return item.documentRefs
}

export function listArtifactsByDocument(
  items: readonly ReadingArtifactItem[],
  documentId: string | null,
): ReadingArtifactItem[] {
  return items.filter((item) => documentId === null
    ? item.documentRefs.length === 0
    : item.documentRefs.some((ref) => ref.documentId === documentId))
}

export function listArtifactDocuments(items: readonly ReadingArtifactItem[]): ReadingArtifactDocumentSummary[] {
  const summaries = new Map<string, ReadingArtifactDocumentSummary>()
  for (const item of items) {
    const refs = item.documentRefs.length > 0 ? item.documentRefs : [null]
    for (const documentRef of refs) {
      const key = documentRef?.documentId ?? '__independent__'
      const summary = summaries.get(key) ?? {
        documentRef,
        total: 0,
        highlights: 0,
        annotations: 0,
        aiArtifacts: 0,
        latestCreatedAt: 0,
      }
      summary.total += 1
      summary.latestCreatedAt = Math.max(summary.latestCreatedAt, item.createdAt)
      if (item.source === 'ai') summary.aiArtifacts += 1
      else if (item.type === 'highlight') summary.highlights += 1
      else summary.annotations += 1
      summaries.set(key, summary)
    }
  }
  return [...summaries.values()].sort((left, right) => {
    if (left.documentRef === null) return 1
    if (right.documentRef === null) return -1
    return right.latestCreatedAt - left.latestCreatedAt || left.documentRef.fileName.localeCompare(right.documentRef.fileName)
  })
}

export function filterReadingArtifactItems(
  items: readonly ReadingArtifactItem[],
  selectedTypes: ReadonlySet<ReadingArtifactItemType>,
  query: string,
): ReadingArtifactItem[] {
  const needle = query.trim().toLocaleLowerCase()
  return items.filter((item) => {
    if (!selectedTypes.has(item.type)) return false
    if (!needle) return true
    const haystack = [
      item.title,
      item.quote,
      item.content,
      ...item.documentRefs.flatMap((ref) => [ref.fileName, ref.filePath]),
    ].filter(Boolean).join('\n').toLocaleLowerCase()
    return haystack.includes(needle)
  })
}
