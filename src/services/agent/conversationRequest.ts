import type { ManualCapability } from '@/components/ai/ManualToolToggle'
import { isExplicitDocumentWriteIntent, shouldIncludeFullDocumentContext } from '@/services/agent/intentDetector'
import { makeRoutingDecision } from '@/services/agent/routingService'
import type { AgentTaskContext, RoutingDecision } from '@/services/agent/types'
import type { ChatMessage, ReadingSourceCoverage } from '@/services/ai/types'
import { buildChatMessageTags, createUserChatMessage } from '@/services/aiChatMessages'
import { buildContextFromTags } from '@/services/contextBuilder'
import type { ContextTag } from '@/types/contextTag'
import { buildRoutingAppContext } from './requestBuilder'

export interface ConversationContextPreparationInput {
  content: string
  contextTags?: ContextTag[]
  readFile: (path: string) => Promise<string>
}

export interface PreparedConversationContext {
  tagContext: string
  tagMetadata: ReturnType<typeof buildChatMessageTags>
  userMessage: ChatMessage
  fileCoverage?: ReadingSourceCoverage
}

export async function prepareConversationContext(
  input: ConversationContextPreparationInput,
): Promise<PreparedConversationContext> {
  const contextTags = input.contextTags || []
  const readingQuery = !contextTags.some(tag => tag.type === 'selection') && !isExplicitDocumentWriteIntent(input.content)
    ? input.content
    : undefined
  const { text: tagContext, fileCoverage } = await buildContextFromTags({
    tags: contextTags,
    readFile: input.readFile,
    readingQuery,
    maxChars: shouldIncludeFullDocumentContext(input.content) ? 30000 : 8000,
  })
  const tagMetadata = buildChatMessageTags(contextTags)
  const userMessage = createUserChatMessage(input.content, tagContext, tagMetadata)

  return { tagContext, tagMetadata, userMessage, fileCoverage }
}

export interface ConversationRoutingPreparationInput {
  content: string
  contextTags?: ContextTag[]
  forceAgent?: boolean
  manualCapabilities?: ManualCapability[]
  agentTaskContext?: AgentTaskContext | null
  hasRecentEditContext: boolean
  messages: ChatMessage[]
  fileCoverage?: ReadingSourceCoverage
}

export function prepareConversationRouting(
  input: ConversationRoutingPreparationInput,
): RoutingDecision {
  const contextTags = input.contextTags || []
  const appContext = buildRoutingAppContext(contextTags, input.hasRecentEditContext,
    input.fileCoverage === 'document_full' || input.fileCoverage === 'section_chunks')

  return makeRoutingDecision(input.content.trim(), appContext, {
    forceAgent: input.forceAgent,
    manualCapabilities: input.manualCapabilities,
    agentTaskContext: input.agentTaskContext,
    hasRecentEditContext: input.hasRecentEditContext,
    contextTagCount: contextTags.length,
    messages: input.messages,
  })
}
