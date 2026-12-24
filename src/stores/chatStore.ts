import { duringAnswerSave } from '@/services/updateBusy'
import { create } from 'zustand'
import type { ActionProposal, ChatMessage, ChatMessageContextMeta, ChatMessageSource, EditConfirmation, ReadingArtifactMessageReference } from '@/services/ai/types'
import { normalizeSafeWebSourceUrl, type SourceReferenceId } from '@/services/ai/sourceReferences'
import type { AgentStep, AgentTaskContext } from '@/services/agent/types'
import type { ContextTag } from '@/types/contextTag'
import { MAX_CONTEXT_TAGS } from '@/types/contextTag'
import {
  loadRecentConversationTurns,
  persistConversationSession,
  type LoadedConversationMessageRow,
} from '@/services/agent/conversationCommands'
import {
  decodeReadingScope,
  decodeReadingSourceCoverage,
  normalizeStoredDisplayContent,
} from '@/services/aiChatMessages'
import { buildLinkedQaRows } from '@/services/chatHistory'

const MAX_MESSAGES = 100
const HISTORY_QA_GROUP_SIZE = 5

export type RagStatus = 'idle' | 'initializing' | 'searching' | 'fallback' | 'found' | 'empty' | 'error'
export type TimelineType =
  | 'index_initializing'
  | 'index_ready'
  | 'index_fallback'
  | 'local_search_start'
  | 'local_search_found'
  | 'local_search_empty'
  | 'web_search_start'
  | 'web_search_done'
  | 'answer_streaming'
  | 'done'
  | 'cancelled'
  | 'error'

export interface TimelineItem {
  id: string
  type: TimelineType
  label: string
  detail?: string
  timestamp: number
}

export interface RagSource {
  title: string
  filePath: string
  fileName: string
  titlePath?: string[]
  heading?: string
  score: number
  startLine: number
  endLine: number
}

export type PendingEdit = EditConfirmation

interface ChatState {
  messages: ChatMessage[]
  streaming: boolean
  retryingMessageId: string | null
  error: string | null
  agentMode: boolean
  agentSteps: AgentStep[]
  ragStatus: RagStatus
  ragSources: RagSource[]
  timeline: TimelineItem[]
  draftInput: string
  contextTags: ContextTag[]
  pendingEdit: PendingEdit | null
  agentTaskContext: AgentTaskContext | null
  currentSessionId: string
  historyOffset: number
  hasMoreHistory: boolean

  addMessage: (msg: ChatMessage) => void
  updateLastAssistantMessage: (content: string) => void
  updateMessageContent: (id: string, content: string, tags?: ChatMessage['tags']) => void
  updateMessage: (id: string, patch: Partial<ChatMessage>) => void
  updateMessageActionProposal: (id: string | undefined, actionProposal: ActionProposal, error?: string) => void
  updateMessageContextMeta: (id: string, contextMeta: ChatMessageContextMeta) => void
  updateMessageSources: (id: string, sources: ChatMessageSource[]) => void
  updateMessageReferencedSourceIds: (id: string, referencedSourceIds: SourceReferenceId[]) => void
  updateMessageArtifactReferences: (id: string, artifactReferences: ReadingArtifactMessageReference[]) => void
  removeLastMessage: () => void
  removeMessageById: (id: string) => void
  setStreaming: (v: boolean) => void
  startSelectionRetry: (id: string) => void
  finishSelectionRetry: (replacement?: ChatMessage) => void
  setError: (err: string | null) => void
  clearMessages: () => void
  removeSessionMessages: (sessionId: string) => void
  resetHistoryState: () => void
  setAgentMode: (v: boolean) => void
  addAgentStep: (step: AgentStep) => void
  clearAgentSteps: () => void
  setRagStatus: (status: RagStatus) => void
  setRagSources: (sources: RagSource[]) => void
  addTimelineItem: (item: Omit<TimelineItem, 'id' | 'timestamp'> & { timestamp?: number }) => void
  clearTimeline: () => void
  setDraftInput: (content: string) => void
  appendDraftInput: (content: string) => void
  addContextTag: (tag: Omit<ContextTag, 'id'>) => void
  removeContextTag: (id: string) => void
  clearContextTags: () => void
  setPendingEdit: (edit: PendingEdit | null) => void
  setAgentTaskContext: (context: AgentTaskContext | null) => void
  completePendingEdit: (edit: PendingEdit) => void
  applyPendingEdit: (editId?: string) => void
  rejectPendingEdit: (editId?: string) => void
  createUndoPendingEdit: (editId: string) => void
  saveCurrentSession: () => Promise<void>
  loadMoreHistory: () => Promise<void>
}

function createSessionId(): string {
  return `session-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`
}

/** 将聊天消息的可选元数据编码为兼容旧行的 JSON。 */
export function encodeChatMessageMetadata(msg: ChatMessage): string | undefined {
  const metadata: Record<string, unknown> = {}
  if (msg.tags?.length) metadata.tags = msg.tags
  if (msg.displayContent) metadata.displayContent = msg.displayContent
  if (msg.contextMeta) metadata.contextMeta = msg.contextMeta
  if (msg.sources?.length) metadata.sources = msg.sources
  if (msg.referencedSourceIds) metadata.referencedSourceIds = msg.referencedSourceIds
  if (msg.artifactReferences?.length) metadata.artifactReferences = msg.artifactReferences
  if (msg.editConfirmation) metadata.editConfirmation = msg.editConfirmation
  if (msg.actionProposal) metadata.actionProposal = msg.actionProposal
  if (typeof msg.selectionContextAttempted === 'boolean') metadata.selectionContextAttempted = msg.selectionContextAttempted
  return Object.keys(metadata).length > 0 ? JSON.stringify(metadata) : undefined
}

export const useChatStore = create<ChatState>((set, get) => ({
  messages: [],
  streaming: false,
  retryingMessageId: null,
  error: null,
  agentMode: false,
  agentSteps: [],
  ragStatus: 'idle',
  ragSources: [],
  timeline: [],
  draftInput: '',
  contextTags: [],
  pendingEdit: null,
  agentTaskContext: null,
  currentSessionId: createSessionId(),
  historyOffset: 0,
  hasMoreHistory: true,

  addMessage: (msg) => set((s) => {
    const nextMessages = [...s.messages, msg]
    if (nextMessages.length > MAX_MESSAGES) {
      return { messages: nextMessages.slice(-MAX_MESSAGES) }
    }
    return { messages: nextMessages }
  }),

  updateLastAssistantMessage: (content) => set((s) => {
    const nextMessages = [...s.messages]
    for (let i = nextMessages.length - 1; i >= 0; i -= 1) {
      if (nextMessages[i].role === 'assistant') {
        nextMessages[i] = { ...nextMessages[i], content }
        break
      }
    }
    return { messages: nextMessages }
  }),

  updateMessageContent: (id, content, tags) => set((s) => {
    const current = s.messages.find((msg) => msg.id === id)
    if (!current || (current.content === content && !tags)) return s
    return {
      messages: s.messages.map((msg) => (msg.id === id ? { ...msg, content, ...(tags ? { tags } : {}) } : msg)),
    }
  }),

  updateMessage: (id, patch) => set((s) => ({
    messages: s.messages.map((msg) => msg.id === id ? { ...msg, ...patch } : msg),
  })),

  updateMessageActionProposal: (id, actionProposal, error) => set((s) => {
    if (!id) return s
    return {
      ...(error === undefined ? {} : { error }),
      messages: s.messages.map((msg) => (msg.id === id ? { ...msg, actionProposal } : msg)),
    }
  }),

  updateMessageContextMeta: (id, contextMeta) => set((s) => ({
    messages: s.messages.map((msg) => (msg.id === id ? { ...msg, contextMeta } : msg)),
  })),

  updateMessageSources: (id, sources) => set((s) => ({
    messages: s.messages.map((msg) => (msg.id === id ? { ...msg, sources } : msg)),
  })),

  updateMessageReferencedSourceIds: (id, referencedSourceIds) => set((s) => ({
    messages: s.messages.map((msg) => (msg.id === id ? { ...msg, referencedSourceIds } : msg)),
  })),

  updateMessageArtifactReferences: (id, artifactReferences) => set((s) => ({
    messages: s.messages.map((msg) => (msg.id === id ? { ...msg, artifactReferences } : msg)),
  })),

  removeLastMessage: () => set((s) => {
    if (s.messages.length === 0) return s
    return { messages: s.messages.slice(0, -1) }
  }),

  removeMessageById: (id) => set((s) => ({
    messages: s.messages.filter((msg) => msg.id !== id),
  })),

  setStreaming: (v) => set({ streaming: v }),
  startSelectionRetry: (id) => set({ streaming: true, retryingMessageId: id, error: null, timeline: [] }),
  finishSelectionRetry: (replacement) => set((state) => ({
    ...(replacement ? { messages: state.messages.map(message => message.id === replacement.id ? replacement : message) } : {}),
    retryingMessageId: null, streaming: false,
  })),
  setError: (err) => set({ error: err }),

  clearMessages: () => set({
    messages: [],
    error: null,
    agentMode: false,
    agentSteps: [],
    ragStatus: 'idle',
    ragSources: [],
    timeline: [],
    draftInput: '',
    contextTags: [],
    pendingEdit: null,
    agentTaskContext: null,
    currentSessionId: createSessionId(),
    historyOffset: 0,
    hasMoreHistory: true,
  }),

  removeSessionMessages: (sessionId) => set((s) => ({
    messages: s.messages.filter((message) => message.sessionId !== sessionId),
  })),

  resetHistoryState: () => set({
    messages: [],
    currentSessionId: createSessionId(),
    historyOffset: 0,
    hasMoreHistory: false,
    streaming: false,
    error: null,
    agentMode: false,
    agentSteps: [],
    ragStatus: 'idle',
    ragSources: [],
    timeline: [],
    draftInput: '',
    pendingEdit: null,
    agentTaskContext: null,
    contextTags: [],
  }),

  setAgentMode: (v) => set({ agentMode: v }),
  addAgentStep: (step) => set((s) => ({ agentSteps: [...s.agentSteps, step] })),
  clearAgentSteps: () => set({ agentSteps: [] }),
  setRagStatus: (status) => set({ ragStatus: status }),
  setRagSources: (sources) => set({ ragSources: sources }),
  addTimelineItem: (item) => set((s) => ({
    timeline: [
      ...s.timeline,
      {
        ...item,
        id: `timeline-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        timestamp: item.timestamp ?? Date.now(),
      },
    ],
  })),
  clearTimeline: () => set({ timeline: [] }),
  setDraftInput: (content) => set({ draftInput: content }),
  appendDraftInput: (content) => set((s) => ({
    draftInput: s.draftInput.trim()
      ? `${s.draftInput.trimEnd()}\n\n${content}`
      : content,
  })),

  addContextTag: (tag) => set((s) => {
    if (s.contextTags.length >= MAX_CONTEXT_TAGS) return s

    const isDuplicate = s.contextTags.some((current) => {
      if (current.type !== tag.type) return false
      if (current.type === 'file' && tag.type === 'file') {
        return Boolean(current.filePath && tag.filePath && current.filePath === tag.filePath)
      }
      if (current.type === 'folder' && tag.type === 'folder') {
        return Boolean(current.folderPath && tag.folderPath && current.folderPath === tag.folderPath)
      }
      if (current.type === 'selection' && tag.type === 'selection') {
        return (
          current.filePath === tag.filePath
          && current.startLine === tag.startLine
          && current.endLine === tag.endLine
          && current.content === tag.content
        )
      }
      return false
    })
    if (isDuplicate) return s

    const id = `tag-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
    return { contextTags: [...s.contextTags, { ...tag, id }] }
  }),

  removeContextTag: (id) => set((s) => ({
    contextTags: s.contextTags.filter((tag) => tag.id !== id),
  })),
  clearContextTags: () => set({ contextTags: [] }),

  setPendingEdit: (edit) => set((s) => ({
    pendingEdit: edit,
    messages: edit?.messageId
      ? s.messages.map((msg) => (
          msg.id === edit.messageId ? { ...msg, editConfirmation: edit } : msg
        ))
      : s.messages,
  })),
  setAgentTaskContext: (agentTaskContext) => set({ agentTaskContext }),

  completePendingEdit: (pendingEdit) => set((s) => {
      const { newText } = pendingEdit
      const confirmMessage: ChatMessage = {
        role: 'user',
        content: [
          `[系统] 用户确认并应用了对文件《${pendingEdit.tabTitle}》的文本修改。`,
          `原文：\n${pendingEdit.oldText}`,
          `新文本：\n${pendingEdit.newText}`,
          '该记录仅用于理解上下文，不提供后续修改授权。若继续修改，请重新添加目标 tag。',
        ].join('\n\n'),
        timestamp: Date.now(),
        hidden: true,
      }

      const appliedEdit: PendingEdit = {
        ...pendingEdit,
        status: 'applied',
        ...(typeof pendingEdit.replaceFrom === 'number'
          ? { replaceTo: pendingEdit.replaceFrom + newText.length }
          : {}),
      }
      const nextMessages = [...s.messages, confirmMessage].map((msg) => (
        msg.id === appliedEdit.messageId ? { ...msg, editConfirmation: appliedEdit, inlineSelectionEdit: undefined } : msg
      ))
      const nextPendingEdit = [...nextMessages]
        .reverse()
        .find((msg) => msg.editConfirmation?.status === 'pending')
        ?.editConfirmation || appliedEdit

      return {
        pendingEdit: nextPendingEdit,
        messages: nextMessages.length > MAX_MESSAGES ? nextMessages.slice(-MAX_MESSAGES) : nextMessages,
      }
  }),

  applyPendingEdit: (editId) => {
    void import('@/services/pendingEditCommand')
      .then(({ applyPendingEditCommand }) => applyPendingEditCommand(editId))
      .catch(() => set({ error: '修改未应用：无法启动修改命令。' }))
  },

  rejectPendingEdit: (editId) => {
    set((s) => {
      const pendingEdit = editId
        ? s.messages.find((msg) => msg.editConfirmation?.id === editId)?.editConfirmation
        : s.pendingEdit
      if (!pendingEdit || pendingEdit.status !== 'pending') return s

      const rejectMessage: ChatMessage = {
        role: 'user',
        content: `[系统] 用户拒绝了对文件《${pendingEdit.tabTitle}》的文本修改。`,
        timestamp: Date.now(),
        hidden: true,
      }
      const rejectedEdit: PendingEdit = { ...pendingEdit, status: 'rejected' }
      const nextMessages = [...s.messages, rejectMessage].map((msg) => (
        msg.id === rejectedEdit.messageId ? { ...msg, editConfirmation: rejectedEdit } : msg
      ))
      const nextPendingEdit = [...nextMessages]
        .reverse()
        .find((msg) => msg.editConfirmation?.status === 'pending')
        ?.editConfirmation || rejectedEdit

      return {
        pendingEdit: nextPendingEdit,
        messages: nextMessages.length > MAX_MESSAGES ? nextMessages.slice(-MAX_MESSAGES) : nextMessages,
      }
    })

    void get().saveCurrentSession().catch((err) => {
      console.warn('[Chat] save edit rejection failed:', err)
    })
  },

  createUndoPendingEdit: (editId) => set((s) => {
    const targetMessage = s.messages.find((msg) => msg.editConfirmation?.id === editId)
    const edit = targetMessage?.editConfirmation
    if (!edit || edit.status !== 'applied' || !edit.appliedInline) return s

    const undoId = `undo-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
    const undoMessageId = `assistant-${undoId}`
    const undoEdit: PendingEdit = {
      ...edit,
      id: undoId,
      messageId: undoMessageId,
      oldText: edit.newText,
      newText: edit.oldText,
      replaceWholeDocument: edit.replaceWholeDocument,
      undoOf: edit.id,
      appliedInline: undefined,
      changeSummary: `撤销修改：将恢复 ${edit.oldText.length} 字符的原文`,
      status: 'pending',
    }
    const assistantMessage: ChatMessage = {
      id: undoMessageId,
      role: 'assistant',
      content: '已根据你的撤销操作生成反向修改确认卡片，请确认是否恢复到修改前内容。',
      timestamp: Date.now(),
      editConfirmation: undoEdit,
    }
    const nextMessages = [...s.messages, assistantMessage]

    return {
      pendingEdit: undoEdit,
      messages: nextMessages.length > MAX_MESSAGES ? nextMessages.slice(-MAX_MESSAGES) : nextMessages,
    }
  }),

  saveCurrentSession: async () => {
    const state = get()
    const sessionId = state.currentSessionId
    const visibleMessages = state.messages.filter(
      (msg) => !msg.hidden && (!msg.sessionId || msg.sessionId === sessionId)
    )
    if (visibleMessages.length === 0) return

    const assignedIds = new Map<ChatMessage, string>()
    const normalizedVisibleMessages = visibleMessages.map((msg, index) => {
      if (msg.id) return msg
      const nextId = `msg-${sessionId}-${index}-${msg.timestamp ?? Date.now()}`
      assignedIds.set(msg, nextId)
      return { ...msg, id: nextId }
    })

    if (assignedIds.size > 0) {
      set((s) => ({
        messages: s.messages.map((msg) => (
          assignedIds.has(msg) ? { ...msg, id: assignedIds.get(msg)! } : msg
        )),
      }))
    }

    const firstUserMessage = normalizedVisibleMessages.find((msg) => msg.role === 'user')
    const title = firstUserMessage
      ? (firstUserMessage.displayContent || firstUserMessage.content).slice(0, 30).replace(/\n/g, ' ')
      : '新对话'

    await duringAnswerSave(persistConversationSession(
      { id: sessionId, title },
      normalizedVisibleMessages.map((msg) => ({
        id: msg.id!,
        sessionId,
        parentId: msg.parentId,
        role: msg.role,
        content: msg.content,
        metadata: encodeChatMessageMetadata(msg),
        createdAt: msg.timestamp,
      })),
    ))

    if (get().currentSessionId === sessionId && !get().hasMoreHistory) {
      set({ hasMoreHistory: true })
    }
  },

  loadMoreHistory: async () => {
    const state = get()
    if (!state.hasMoreHistory) return

    const rows = await loadRecentConversationTurns(state.historyOffset, HISTORY_QA_GROUP_SIZE)

    if (get().currentSessionId !== state.currentSessionId || get().historyOffset !== state.historyOffset) return

    if (rows.length === 0) {
      set({ hasMoreHistory: false })
      return
    }

    const historyMessages = await buildCompleteQaMessages(rows)
    const loadedTurnCount = historyMessages.length / 2
    set((s) => {
      if (s.currentSessionId !== state.currentSessionId || s.historyOffset !== state.historyOffset) return s
      const seen = new Set(s.messages.map((message) => message.id))
      const uniqueHistory = historyMessages.filter((message) => {
        if (seen.has(message.id)) return false
        seen.add(message.id)
        return true
      })
      return {
        messages: [
          ...uniqueHistory,
          ...s.messages,
        ],
        historyOffset: s.historyOffset + loadedTurnCount,
        hasMoreHistory: loadedTurnCount === HISTORY_QA_GROUP_SIZE,
      }
    })
  },
}))

type LoadedChatMessageRow = LoadedConversationMessageRow

function buildCompleteQaMessages(rows: LoadedChatMessageRow[]): Promise<ChatMessage[]> {
  return import('@/services/agent/actionProposal').then(({ decodeActionProposal, decodeEditConfirmation }) =>
    buildLinkedQaRows(rows).map((row) => toChatMessage(row, decodeActionProposal, decodeEditConfirmation)))
}

function toChatMessage(
  row: LoadedChatMessageRow,
  decodeActionProposal: (value: unknown) => ActionProposal | undefined,
  decodeEditConfirmation: (value: unknown) => EditConfirmation | undefined,
): ChatMessage {
  let tags: ChatMessage['tags']
  let displayContent: string | undefined
  let contextMeta: ChatMessageContextMeta | undefined
  let sources: ChatMessageSource[] | undefined
  let referencedSourceIds: SourceReferenceId[] | undefined
  let artifactReferences: ReadingArtifactMessageReference[] | undefined
  let editConfirmation: EditConfirmation | undefined
  let actionProposal: ActionProposal | undefined
  let selectionContextAttempted: boolean | undefined

  if (row.metadata) {
    try {
      const meta = JSON.parse(row.metadata)
      tags = sanitizeMessageTags(meta.tags)
      displayContent = typeof meta.displayContent === 'string' ? meta.displayContent : undefined
      contextMeta = sanitizeContextMeta(meta.contextMeta)
      sources = sanitizeMessageSources(meta.sources)
      referencedSourceIds = sanitizeSourceReferenceIds(meta.referencedSourceIds)
      artifactReferences = sanitizeArtifactReferences(meta.artifactReferences)
      editConfirmation = decodeEditConfirmation(meta.editConfirmation)
      actionProposal = decodeActionProposal(meta.actionProposal)
      selectionContextAttempted = typeof meta.selectionContextAttempted === 'boolean' ? meta.selectionContextAttempted : undefined
    } catch {
      // ignore corrupted metadata
    }
  }

  displayContent = normalizeStoredDisplayContent(row.content, displayContent, Boolean(tags?.length))

  return {
    id: row.id,
    parentId: row.parent_id ?? undefined,
    role: row.role as 'system' | 'user' | 'assistant',
    content: row.content,
    timestamp: row.created_at > 100000000000 ? row.created_at : row.created_at * 1000,
    tags,
    displayContent,
    contextMeta,
    sources,
    referencedSourceIds,
    artifactReferences,
    editConfirmation,
    actionProposal,
    selectionContextAttempted,
    sessionId: row.session_id,
    sessionTitle: row.session_title,
  }
}
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function sanitizeMessageSources(value: unknown): ChatMessageSource[] | undefined {
  if (!Array.isArray(value)) return undefined

  const normalized = value.flatMap((item): ChatMessageSource[] => {
    if (!isPlainObject(item)) return []
    if (item.kind === 'memory') {
      return typeof item.memoryId === 'string' && item.memoryId.trim()
        && typeof item.content === 'string' && item.content.trim()
        ? [{ kind: 'memory', memoryId: item.memoryId, content: item.content }]
        : []
    }
    if (item.kind === 'web') {
      if (typeof item.url !== 'string') return []
      const url = normalizeSafeWebSourceUrl(item.url)
      if (!url) return []
      return [{
        kind: 'web' as const,
        title: typeof item.title === 'string' && item.title.trim() ? item.title : url,
        url,
        siteName: typeof item.siteName === 'string' ? item.siteName : undefined,
        publishedAt: typeof item.publishedAt === 'string' ? item.publishedAt : undefined,
        snippet: typeof item.snippet === 'string' ? item.snippet : undefined,
      }]
    }
    if (
      typeof item.filePath !== 'string'
      || typeof item.fileName !== 'string'
      || typeof item.startLine !== 'number'
      || typeof item.endLine !== 'number'
    ) {
      return []
    }

    return [{
      kind: 'local' as const,
      filePath: item.filePath,
      fileName: item.fileName,
      titlePath: Array.isArray(item.titlePath)
        ? item.titlePath.filter((part): part is string => typeof part === 'string')
        : undefined,
      heading: typeof item.heading === 'string' ? item.heading : undefined,
      startLine: item.startLine,
      endLine: item.endLine,
    }]
  })

  return normalized.length > 0 ? normalized : undefined
}

function sanitizeArtifactReferences(value: unknown): ReadingArtifactMessageReference[] | undefined {
  if (!Array.isArray(value)) return undefined
  const allowedTypes = new Set(['highlight', 'annotation', 'summary', 'question_set', 'reading_note', 'ai_explanation'])
  const refs: ReadingArtifactMessageReference[] = []
  const seen = new Set<string>()
  for (const valueItem of value) {
    if (!isPlainObject(valueItem)) continue
    const key = typeof valueItem.key === 'string' ? valueItem.key : ''
    if (!/^(mark|ai):[^\s:]+$/.test(key) || seen.has(key)) continue
    if (valueItem.backing !== 'reading_mark' && valueItem.backing !== 'reading_artifact') continue
    if (typeof valueItem.type !== 'string' || !allowedTypes.has(valueItem.type)) continue
    if (typeof valueItem.title !== 'string' || typeof valueItem.preview !== 'string' || !Array.isArray(valueItem.documentRefs)) continue
    const documentRefs = valueItem.documentRefs.flatMap((doc): ReadingArtifactMessageReference['documentRefs'] => {
      if (!isPlainObject(doc) || typeof doc.documentId !== 'string' || typeof doc.fileName !== 'string' || !Array.isArray(doc.locations)) return []
      const locations = doc.locations.flatMap((location) => {
        if (!isPlainObject(location)) return []
        const clean: NonNullable<ReadingArtifactMessageReference['documentRefs'][number]['locations']>[number] = {}
        for (const field of ['startLine', 'endLine', 'startOffset', 'endOffset'] as const) {
          if (typeof location[field] === 'number' && Number.isFinite(location[field])) clean[field] = location[field]
        }
        return [clean]
      })
      return [{ documentId: doc.documentId, fileName: doc.fileName, ...(typeof doc.filePath === 'string' ? { filePath: doc.filePath } : {}), locations }]
    })
    seen.add(key)
    refs.push({
      key: key as ReadingArtifactMessageReference['key'],
      backing: valueItem.backing,
      type: valueItem.type as ReadingArtifactMessageReference['type'],
      title: valueItem.title.slice(0, 200),
      preview: valueItem.preview.slice(0, 12000),
      documentRefs: documentRefs.slice(0, 8),
    })
    if (refs.length >= 10) break
  }
  return refs.length ? refs : undefined
}

export function sanitizeSourceReferenceIds(value: unknown): SourceReferenceId[] | undefined {
  if (!Array.isArray(value)) return undefined
  const ids: SourceReferenceId[] = []
  const seen = new Set<SourceReferenceId>()
  for (const item of value) {
    if (typeof item !== 'string' || !/^S[1-9]\d*$/.test(item)) continue
    const id = item as SourceReferenceId
    if (seen.has(id)) continue
    seen.add(id)
    ids.push(id)
  }
  return ids
}

function sanitizeMessageTags(value: unknown): ChatMessage['tags'] {
  if (!Array.isArray(value)) return undefined

  const normalized = value.flatMap((item) => {
    if (!isPlainObject(item)) return []
    const type = item.type
    const title = item.title
    if (
      typeof type !== 'string'
      || typeof title !== 'string'
      || !['file', 'selection', 'folder', 'memory', 'web'].includes(type)
    ) {
      return []
    }

    return [{
      type: type as NonNullable<ChatMessage['tags']>[number]['type'],
      title,
      filePath: typeof item.filePath === 'string' ? item.filePath : null,
      folderPath: typeof item.folderPath === 'string' ? item.folderPath : undefined,
      content: typeof item.content === 'string' || item.content === null ? item.content : undefined,
      preview: typeof item.preview === 'string' ? item.preview : title,
      startLine: typeof item.startLine === 'number' ? item.startLine : undefined,
      endLine: typeof item.endLine === 'number' ? item.endLine : undefined,
      selectionFrom: typeof item.selectionFrom === 'number' ? item.selectionFrom : undefined,
      selectionTo: typeof item.selectionTo === 'number' ? item.selectionTo : undefined,
      selectionDocumentVersion: typeof item.selectionDocumentVersion === 'string' ? item.selectionDocumentVersion : undefined,
      documentVersion: typeof item.documentVersion === 'string' ? item.documentVersion : undefined,
      documentWorkspace: typeof item.documentWorkspace === 'string' || item.documentWorkspace === null
        ? item.documentWorkspace : undefined,
    }]
  })

  return normalized.length > 0 ? normalized : undefined
}

function sanitizeContextMeta(value: unknown): ChatMessageContextMeta | undefined {
  if (!isPlainObject(value)) return undefined
  if (
    typeof value.tagCount !== 'number'
    || typeof value.ragSourceCount !== 'number'
    || typeof value.webSearchUsed !== 'boolean'
  ) {
    return undefined
  }
  return {
    tagCount: value.tagCount,
    ragSourceCount: value.ragSourceCount,
    webSearchUsed: value.webSearchUsed,
    readingScope: decodeReadingScope(value.readingScope),
    sourceCoverage: decodeReadingSourceCoverage(value.sourceCoverage),
  }
}
