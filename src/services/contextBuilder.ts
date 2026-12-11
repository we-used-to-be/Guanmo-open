import { createExactContentHash } from '@/services/rag/contentHash'
import type { ContextTag } from '@/types/contextTag'
import type { ReadingSourceCoverage } from '@/services/ai/types'
import { buildReadingEvidence } from './readingEvidence'

// Trusted receipt: produced only when the complete bytes of a direct attachment are actually
// placed in this turn's model context. Not a model argument or a persisted permission.
export interface AttachedFileReceipt { path: string; version: string; length: number }

export interface BuildContextOptions {
  tags: ContextTag[]
  readFile: (path: string) => Promise<string>
  maxChars?: number
  readingQuery?: string
}

export const CONTEXT_BLOCK_PREFIX = '【当前文档上下文】'

const TAG_PRIORITY: Record<ContextTag['type'], number> = {
  selection: 0,
  file: 1,
  memory: 2,
  web: 3,
  folder: 4,
}

const MAX_CHARS_PER_TAG: Record<ContextTag['type'], number> = {
  selection: 4000,
  file: 3000,
  memory: 1200,
  web: 1200,
  folder: 240,
}

function getTagIdentity(tag: ContextTag): string {
  if (tag.type === 'selection') {
    return [
      tag.type,
      tag.filePath || '',
      tag.selectionFrom ?? '',
      tag.selectionTo ?? '',
      tag.content || '',
    ].join('|')
  }
  if (tag.type === 'file') {
    return [tag.type, tag.filePath || ''].join('|')
  }
  if (tag.type === 'folder') {
    return [tag.type, tag.folderPath || tag.filePath || ''].join('|')
  }
  return [tag.type, tag.title, tag.filePath || '', tag.folderPath || '', tag.content || ''].join('|')
}

function clipText(content: string, maxChars: number): string {
  if (content.length <= maxChars) return content
  return `${content.slice(0, maxChars)}\n...（内容已截断）`
}

function orderTags(tags: ContextTag[]): Array<{ tag: ContextTag; index: number }> {
  const seen = new Set<string>()
  return tags
    .map((tag, index) => ({ tag, index }))
    .filter(({ tag }) => {
      const identity = getTagIdentity(tag)
      if (seen.has(identity)) return false
      seen.add(identity)
      return true
    })
    .sort((a, b) => {
      const priorityDiff = TAG_PRIORITY[a.tag.type] - TAG_PRIORITY[b.tag.type]
      if (priorityDiff !== 0) return priorityDiff
      return a.index - b.index
    })
}

function buildTypeLabel(tag: ContextTag): string {
  switch (tag.type) {
    case 'selection':
      return '选中文本'
    case 'file':
      return '文件'
    case 'folder':
      return '文件夹'
    case 'memory':
      return '记忆'
    case 'web':
      return 'Web'
    default:
      return tag.type
  }
}

async function resolveTagContent(tag: ContextTag, readFile: (path: string) => Promise<string>): Promise<string | null> {
  if (tag.type === 'selection' || tag.type === 'memory' || tag.type === 'web') {
    return tag.content || ''
  }
  if (tag.type === 'folder') {
    return `[文件夹] ${tag.folderPath || tag.filePath || '未知路径'}`
  }
  if (!tag.filePath) return ''

  try {
    return await readFile(tag.filePath)
  } catch {
    return null
  }
}

export async function buildContextFromTags(options: BuildContextOptions): Promise<{
  text: string
  fileCoverage?: ReadingSourceCoverage
  fullFileReceipts: AttachedFileReceipt[]
  partialFileReceipts: AttachedFileReceipt[]
}> {
  const { tags, readFile, maxChars = 8000, readingQuery } = options

  const orderedTags = orderTags(tags)
  const parts: string[] = []
  let usedChars = CONTEXT_BLOCK_PREFIX.length
  let remainingFiles = orderedTags.filter(({ tag }) => tag.type === 'file').length
  const fileCount = remainingFiles
  const fileCoverage: ReadingSourceCoverage[] = []
  const fullFileReceipts: AttachedFileReceipt[] = []
  const partialFileReceipts: AttachedFileReceipt[] = []

  for (const { tag } of orderedTags) {
    const remaining = maxChars - usedChars
    if (remaining <= 180) break
    const resolvedContent = await resolveTagContent(tag, readFile)
    const rawContent = resolvedContent ?? `[无法读取文件] ${tag.filePath}`
    const tagBudget = tag.type === 'file' && readingQuery ? Math.floor(remaining / remainingFiles) : remaining
    if (tag.type === 'file') remainingFiles--
    if (!rawContent.trim()) continue

    const locationInfo = tag.type === 'selection' && tag.startLine
      ? `\n行号: ${tag.startLine}${tag.endLine ? `-${tag.endLine}` : ''}`
      : ''
    const rangeInfo = tag.type === 'selection'
      && typeof tag.selectionFrom === 'number'
      && typeof tag.selectionTo === 'number'
      ? `\n字符范围: ${tag.selectionFrom}-${tag.selectionTo}`
      : ''

    const header = [
      `[上下文: ${tag.title}]（${buildTypeLabel(tag)}）`,
      `文件: ${tag.filePath || tag.folderPath || '未知'}`,
      `${locationInfo}${rangeInfo}`.trim(),
      '---',
    ].filter(Boolean).join('\n')
    const available = tagBudget - header.length - 3
    if (available < 120) continue
    const evidence = tag.type === 'file' && readingQuery && resolvedContent !== null
      ? buildReadingEvidence(rawContent, readingQuery, available)
      : undefined
    if (evidence && evidence.coverage !== 'none') fileCoverage.push(evidence.coverage)
    const content = evidence?.text ?? clipText(tag.type === 'selection' ? rawContent : rawContent.trim(),
      Math.min(MAX_CHARS_PER_TAG[tag.type], available - 16))
    const part = `${header}\n${content}`

    parts.push(part)
    if (evidence && evidence.coverage !== 'none' && tag.type === 'file' && tag.filePath && resolvedContent !== null) {
      const version = await createExactContentHash(resolvedContent).catch(() => undefined)
      if (version) {
        const receipts = evidence.coverage === 'document_full' ? fullFileReceipts : partialFileReceipts
        receipts.push({ path: tag.filePath, version, length: resolvedContent.length })
      }
    }
    usedChars += part.length + 2
  }

  const coverage = fileCoverage.length === fileCount && fileCoverage.every(value => value === 'document_full')
    ? 'document_full'
    : fileCoverage.length === 1 && fileCount === 1 ? fileCoverage[0]
      : fileCoverage.length ? 'document_partial' : 'none'
  return {
    fullFileReceipts,
    partialFileReceipts,
    text: parts.length ? `${CONTEXT_BLOCK_PREFIX}\n\n${parts.join('\n\n')}` : '',
    ...(readingQuery && fileCount ? { fileCoverage: coverage } : {}),
  }
}
