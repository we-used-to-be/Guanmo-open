import { CHAT_CATALOG } from './chatCatalog'
import { explicitlyDeniesTool, qualifyCandidates, type ToolEligibilityContext } from './toolEligibility'
import type { RoutingDecision } from './types'
import type { Capability } from './intentDetector'
import type { ReadingScope } from '@/services/ai/types'

/** Explicit demands are evidence obligations, not tool selection. Never use them to prune the catalog. */
export function buildChatTurn(query: string, context: ToolEligibilityContext, manual: readonly Capability[] = [], scope?: ReadingScope): RoutingDecision {
  const candidateTools = qualifyCandidates(CHAT_CATALOG, context).available
  const required = new Set(manual)
  const request = query.trim()
  // Do not reinterpret user-provided examples, quotations, translations or a refusal as an instruction.
  if (!/^(?:(?:请|帮我)\s*)?(?:翻译|举例|解释这句话|分析这句话|引用|假设)|[「“\x22].*(?:记忆|知识库|联网)/.test(request)) {
    if (/(?:查找|搜索|检索|查看|查询|查一下|查查|查).{0,8}(?:知识库|资料库)|(?:知识库|资料库)(?:里|中).{0,8}(?:找|查|搜)/.test(request)) required.add('knowledge')
    if (/(?:查询|检索|搜索|查看|查一下|回忆).{0,8}(?:长期记忆|记忆库|我的记忆)/.test(request)) required.add('memory')
    if (/(?:查找|搜索|检索|回顾|列出).{0,8}(?:阅读成果|高亮|批注)/.test(request)) required.add('artifact_read')
    if (/(?:请|帮我|需要|先|^)(?:联网|上网)(?:查|搜)/.test(request)) required.add('web')
    if (scope === 'section' && /(?:标题|章节|本节).{0,10}(?:正文|内容)/.test(request)) required.add('selection_context')
    if (/(?:结合|查看|阅读|读取|参考).{0,4}(?:前后文|上下文|上文|下文)/.test(request) && scope === 'selection') required.add('selection_context')
    if (/(?:读完|阅读|读取|总结|分析|概括).{0,5}(?:全文|整篇|整份|整本)|(?:阅读|总结|分析).{0,10}(?:附件|\.md)/i.test(request)) required.add('file_read')
  }
  // Refusal of one capability must not erase an explicit obligation for another.
  for (const [cap, name] of Object.entries({ knowledge:'search_knowledge', memory:'search_memory',
    web:'web_search', artifact_read:'read_reading_artifacts', selection_context:'read_selection_context', file_read:'read_context_file' })) {
    if (explicitlyDeniesTool(name, request)) required.delete(cap as Capability)
  }
  return { mode: 'agent', reasonCodes: [], candidates: [...required], required: [...required], candidateTools,
    selectionRequestKind: 'none', requiresEditConfirmation: false, shouldLookupMemory: false, memoryIntent: 'none',
    shouldLookupKnowledge: false, isDocumentRewrite: false, isWebComparison: false, isLocalResearch: false,
    isFileSummary: required.has('file_read'), readingScope: scope, explicitMemoryWriteIntent: false }
}
