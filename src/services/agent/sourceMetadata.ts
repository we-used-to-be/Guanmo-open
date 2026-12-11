import type {
  ChatMessageSource,
  ReadingScope,
  ReadingSourceCoverage,
} from '@/services/ai/types'
import type { ContextTag } from '@/types/contextTag'
import type { AgentResult, AgentStep } from './types'
import { stripToolCallJson } from './toolCallParser'
import { createContextMeta } from '@/services/aiChatMessages'
import { parseSourceReferences, type SourceReferenceRegistry } from '@/services/ai/sourceReferences'

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function sourceFileName(filePath: string, fallback?: string): string {
  return filePath.split(/[/\\]/).pop() || fallback || filePath
}

export function extractKnowledgeSourcesFromSteps(steps: AgentStep[]): ChatMessageSource[] {
  const sources: ChatMessageSource[] = []
  const seen = new Set<string>()

  for (const step of steps) {
    if (step.type !== 'observation') continue
    try {
      const parsed = JSON.parse(step.content)
      if (!isPlainObject(parsed) || !Array.isArray(parsed.results)) continue

      for (const item of parsed.results) {
        if (!isPlainObject(item)) continue
        if (
          typeof item.filePath !== 'string'
          || typeof item.startLine !== 'number'
          || typeof item.endLine !== 'number'
        ) {
          continue
        }
        const key = `${item.filePath}:${item.startLine}:${item.endLine}`
        if (seen.has(key)) continue
        seen.add(key)
        sources.push({
          kind: 'local',
          filePath: item.filePath,
          fileName: sourceFileName(item.filePath, typeof item.title === 'string' ? item.title : undefined),
          titlePath: Array.isArray(item.titlePath)
            ? item.titlePath.filter((part): part is string => typeof part === 'string')
            : undefined,
          heading: typeof item.heading === 'string' ? item.heading : undefined,
          startLine: item.startLine,
          endLine: item.endLine,
        })
      }
    } catch {
      // 非知识库 observation 不携带 JSON 结果。
    }
  }

  return sources
}

export function buildAgentResultPresentation(result: AgentResult, tagCount: number) {
  const candidateSources = result.sources?.length
    ? result.sources
    : result.sourceRegistry
      ? result.sourceRegistry.entries.map((entry) => entry.source)
      : extractKnowledgeSourcesFromSteps(result.steps)
  const resolved = resolveAgentAnswerSources(result.answer, result.sourceRegistry, candidateSources)
  const sources = candidateSources
  return {
    sources,
    referencedSourceIds: resolved.referencedIds,
    contextMeta: createContextMeta({
      tagCount,
      ragSourceCount: sources.filter(source => source.kind !== 'memory').length,
      webSearchUsed: result.steps.some(
        (step) => step.type === 'action' && step.toolName === 'web_search'
      ),
    }),
    answer: (result.answerIsDecoded ? result.answer : stripToolCallJson(result.answer)) || '已生成修改确认卡片，请在下方确认。',
  }
}

export function resolveAgentAnswerSources(
  content: string,
  registry: SourceReferenceRegistry | undefined,
  fallbackSources: ChatMessageSource[],
) {
  if (!registry) {
    return {
      content,
      referencedIds: [],
      referencedSources: [],
      hasValidReferences: false,
      sources: fallbackSources,
    }
  }

  const parsed = parseSourceReferences(content, registry)
  return {
    ...parsed,
    sources: parsed.hasValidReferences ? parsed.referencedSources : fallbackSources,
  }
}

function hasCompleteDocumentResult(steps: AgentStep[]): boolean {
  const bodyGroups = new Map<string, { totalLength: number; intervals: Array<[number, number]> }>()
  for (const step of steps) {
    if (step.type !== 'observation' || step.toolName !== 'read_context_file') continue
    try {
      const parsed: unknown = JSON.parse(step.content)
      if (!isPlainObject(parsed) || parsed.mode !== 'full' || typeof parsed.content !== 'string' || !parsed.content.length) continue
      if (!isPlainObject(parsed.source) || parsed.source.mode !== 'full' || typeof parsed.source.filePath !== 'string') continue
      const version = typeof parsed.version === 'string' ? parsed.version : undefined
      const sourceVersion = typeof parsed.source.version === 'string' ? parsed.source.version : parsed.source.contentHash
      const start = parsed.startOffset
      const end = parsed.endOffset
      const totalLength = parsed.totalLength
      if (!version || sourceVersion !== version
        || typeof start !== 'number' || !Number.isInteger(start) || start < 0
        || typeof end !== 'number' || !Number.isInteger(end) || end <= start
        || typeof totalLength !== 'number' || !Number.isInteger(totalLength) || totalLength <= 0 || end > totalLength
        || parsed.content.length !== end - start
        || parsed.source.startOffset !== start || parsed.source.endOffset !== end || parsed.source.totalLength !== totalLength) {
        continue
      }
      const normalizedPath = parsed.source.filePath.trim().replace(/\\/g, '/').toLowerCase()
      const key = `${normalizedPath}\u0000${version}\u0000${totalLength}`
      const group = bodyGroups.get(key) || { totalLength, intervals: [] }
      group.intervals.push([start, end])
      bodyGroups.set(key, group)
    } catch {
      // 非正文读取或被截断的 observation 不构成全文覆盖证据。
    }
  }

  if (bodyGroups.size === 0) return false
  return Array.from(bodyGroups.values()).every(({ totalLength, intervals }) => {
    intervals.sort((a, b) => a[0] - b[0])
    let coveredUntil = 0
    for (const [start, end] of intervals) {
      if (start > coveredUntil) return false
      coveredUntil = Math.max(coveredUntil, end)
    }
    return coveredUntil >= totalLength
  })
}

export function resolveReadingSourceCoverage(
  readingScope: ReadingScope | undefined,
  steps: AgentStep[],
  sourceCount: number,
  fileCoverage?: ReadingSourceCoverage,
  documentCoverage?: AgentResult['documentCoverage'],
): ReadingSourceCoverage | undefined {
  if (!readingScope) return fileCoverage === undefined ? undefined : documentCoverage ?? fileCoverage
  if (readingScope === 'selection') return sourceCount > 0 ? 'selected_range' : 'none'
  if (readingScope === 'section') return sourceCount > 0 ? 'section_chunks' : 'none'
  if (readingScope === 'workspace') return sourceCount > 0 ? 'workspace_topk' : 'none'
  if (documentCoverage !== undefined) return documentCoverage
  if (fileCoverage && fileCoverage !== 'none') return fileCoverage
  if (sourceCount === 0) return 'none'
  return hasCompleteDocumentResult(steps) ? 'document_full' : 'document_partial'
}

export function buildScopedAgentResultPresentation(
  result: AgentResult,
  tagCount: number,
  readingScope?: ReadingScope,
  fileCoverage?: ReadingSourceCoverage,
) {
  const presentation = buildAgentResultPresentation(result, tagCount)
  return {
    ...presentation,
    contextMeta: createContextMeta({
      ...presentation.contextMeta,
      readingScope,
      sourceCoverage: resolveReadingSourceCoverage(readingScope, result.steps, presentation.sources.filter(source => source.kind !== 'memory').length, fileCoverage, result.documentCoverage),
    }),
  }
}

export function toLocalMessageSources(sources: Array<{
  filePath: string
  fileName: string
  titlePath?: string[]
  heading?: string
  startLine: number
  endLine: number
}>): ChatMessageSource[] {
  return sources.map((source) => ({
    kind: 'local',
    filePath: source.filePath,
    fileName: source.fileName,
    titlePath: source.titlePath,
    heading: source.heading,
    startLine: source.startLine,
    endLine: source.endLine,
  }))
}

export function toContextTagSources(tags: ContextTag[]): ChatMessageSource[] {
  return tags.flatMap((tag): ChatMessageSource[] => {
    if (
      tag.type !== 'selection'
      || typeof tag.filePath !== 'string'
      || typeof tag.startLine !== 'number'
      || typeof tag.endLine !== 'number'
    ) {
      return []
    }
    return [{
      kind: 'local',
      filePath: tag.filePath,
      fileName: sourceFileName(tag.filePath, tag.title),
      startLine: tag.startLine,
      endLine: tag.endLine,
    }]
  })
}
