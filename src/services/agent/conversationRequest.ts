import { explicitlyDeniesTool } from './toolEligibility'
import { isExplicitDocumentWriteIntent, shouldIncludeFullDocumentContext } from '@/services/agent/intentDetector'
import type { ChatMessage, ReadingSourceCoverage } from '@/services/ai/types'
import { buildChatMessageTags, createUserChatMessage } from '@/services/aiChatMessages'
import { buildContextFromTags, type AttachedFileReceipt } from '@/services/contextBuilder'
import type { ContextTag } from '@/types/contextTag'

export interface ConversationContextPreparationInput {
  content: string
  contextTags?: ContextTag[]
  readFile: (path: string) => Promise<string>
}

export interface PreparedConversationContext {
  tagContext: string
  tagMetadata: ReturnType<typeof buildChatMessageTags>
  userMessage: ChatMessage
  fullFileReceipts: AttachedFileReceipt[]
  partialFileReceipts: AttachedFileReceipt[]
  fileCoverage?: ReadingSourceCoverage
}

export async function prepareConversationContext(
  input: ConversationContextPreparationInput,
): Promise<PreparedConversationContext> {
  const contextTags = (input.contextTags || []).filter(tag => !(tag.type === 'file' && explicitlyDeniesTool('read_context_file', input.content)))
  const readingQuery = !contextTags.some(tag => tag.type === 'selection') && !isExplicitDocumentWriteIntent(input.content)
    ? input.content
    : undefined
  const { text: tagContext, fileCoverage, fullFileReceipts, partialFileReceipts } = await buildContextFromTags({
    tags: contextTags,
    readFile: input.readFile,
    readingQuery,
    maxChars: shouldIncludeFullDocumentContext(input.content) ? 30000 : 8000,
  })
  const tagMetadata = buildChatMessageTags(contextTags)
  const userMessage = createUserChatMessage(input.content, tagContext, tagMetadata)

  return { tagContext, tagMetadata, userMessage, fileCoverage, fullFileReceipts, partialFileReceipts }
}
