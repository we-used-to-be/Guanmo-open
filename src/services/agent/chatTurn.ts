import { CHAT_CATALOG } from './chatCatalog'
import { qualifyCandidates, type ToolEligibilityContext } from './toolEligibility'
import type { RoutingDecision } from './types'
import type { Capability } from './intentDetector'
import type { ReadingScope } from '@/services/ai/types'

/** Explicit demands are evidence obligations, not tool selection. Never use them to prune the catalog. */
export function buildChatTurn(_query: string, context: ToolEligibilityContext, manual: readonly Capability[] = [], scope?: ReadingScope): RoutingDecision {
  const candidateTools = qualifyCandidates(CHAT_CATALOG, context).available
  const required = new Set(manual)
  return { mode: 'agent', reasonCodes: [], candidates: [...required], required: [...required], candidateTools,
    selectionRequestKind: 'none', requiresEditConfirmation: false, shouldLookupMemory: false, memoryIntent: 'none',
    shouldLookupKnowledge: false, isDocumentRewrite: false, isWebComparison: false, isLocalResearch: false,
    isFileSummary: required.has('file_read'), readingScope: scope, explicitMemoryWriteIntent: false }
}
