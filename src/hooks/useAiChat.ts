import { hasApiCredential } from '@/services/apiConnection'
import { useCallback, useRef } from 'react'
import { useChatStore } from '@/stores/chatStore'
import { useEditorStore } from '@/stores/editorStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { selectPrimaryWorkspacePath, useAppStore } from '@/stores/appStore'
import { getAiClient, getEmbeddingClient, getEmbeddingConfig, initAiClient, initEmbeddingClient, isAiReady, isEmbeddingReady, isLocalApi } from '@/services/ai/aiClient'
import { SYSTEM_TEMPERATURE } from '@/services/ai/types'
import { initAgent, runAgent } from '@/services/agent'
import type { AgentRunRequest, AgentStep, AgentTaskContext } from '@/services/agent/types'
import { annotateMemoryContext, registerSourceReferences, createSourceReferenceRegistry, type SourceReferenceRegistry } from '@/services/ai/sourceReferences'
import { invoke } from '@tauri-apps/api/core'
import { executeTool, prepareAgentToolResultForModel } from '@/services/agent/executor'
import { useReadingArtifactsStore } from '@/stores/readingArtifactsStore'
import { createAgentTaskContext, decodeAgentStepEvent, decodeKnowledgeSearchOutcome } from '@/services/agent/session'
import { createActionProposal } from '@/services/agent/actionProposal'
import type { ContextTag } from '@/types/contextTag'
import type { ChatMessage } from '@/services/ai/types'
import { readRememberedMarkdownFileForOpen } from '@/services/markdownFileOpenPolicy'
import { isSameFilePath } from '@/services/pathIdentity'
import { setAgentScopeContext } from '@/services/aiScope'
import { isExplicitFullFileReadIntent } from '@/services/agent/intentDetector'
import { resolveDirectRagSources, searchScopedKnowledge, shouldTriggerScopedRag, streamFinalAnswer } from '@/services/aiChatFlow'
import { buildAgentFinalAnswerMessages, buildChatMessageTags, buildMessagesForModel, buildSupplementalAiContext, countRagSourcesInContext, createContextMeta, createUserChatMessage, resolveAiAnswerMode } from '@/services/aiChatMessages'
import { prepareCompressedChatHistory } from '@/services/aiChatSummary'
import { captureDocumentAnchors } from '@/services/aiChatDocumentAnchors'
import { hideLikelyToolJsonPrefix, stripToolCallJson } from '@/services/agent/toolCallParser'
import { buildMemoryContextWithSources, isPersonalizedRewriteMemoryIntent, loadMemorySourceContext, searchMemories } from '@/services/memory/memoryService'
import { scheduleGlobalWindowExtraction, setWindowSchedulerForegroundBusy } from '@/services/memory/memoryWindowScheduler'
import { persistGlobalMemoryMessage } from '@/services/memory/memoryIntake'
import { loadEarlyChatMessages, persistChatMessage } from '@/services/database/persistence'
import { getDatabase, isDatabaseReady } from '@/services/database/db'
import { normalizeMemoryScopeKey } from '@/services/memory/memoryPolicy'
import type { ManualCapability } from '@/components/ai/ManualToolToggle'
import { ensureSettingsSecretsHydrated } from '@/services/settingsSecrets'
import { isWebRuntime } from '@/services/runtimeCapabilities'
import { encodeChatMessageMetadata } from '@/stores/chatStore'
import { singletonManager, SINGLETON_IDS } from '@/services/singletonPromise'
import { promoteTask } from '@/services/idleScheduler'
import { prepareConversationContext, prepareConversationRouting } from '@/services/agent/conversationRequest'
import { buildAgentRunRequest, buildEditTargets, buildRoutingAppContext } from '@/services/agent/requestBuilder'
import { resolveRouterConfig } from '@/services/agent/routerConfig'
import { resolveSemanticRouting, semanticRoutingTriggers } from '@/services/agent/semanticRouter'
import { routingModelChat } from '@/services/agent/routingModel'
import { qualifyAgentCoreReadTools, qualifyCandidates, qualifyTool } from '@/services/agent/toolEligibility'
import { currentToolEligibilityContext } from '@/services/agent/toolEligibilityContext'
import { recordRoutingMetric } from '@/services/agent/routingDiagnostics'
import { recordDirectChatMetric, streamDirectChat } from '@/services/agent/directChat'
import { createExactContentHash } from '@/services/rag/contentHash'
import {
  buildScopedAgentResultPresentation,
  resolveAgentAnswerSources,
  resolveReadingSourceCoverage,
  toContextTagSources,
} from '@/services/agent/sourceMetadata'
import { READING_REMINDER_FEATURE_AVAILABLE } from '@/services/readingReminderFeature'
import { finishAgentTrace, finishAgentTraceSpan, startAgentTrace, startAgentTraceSpan, type AgentTraceStatus } from '@/services/devAgentDiagnostics'

function getContextFileReadLabel(mode: unknown): string {
  if (mode === 'outline') return '查看文件标题目录'
  if (mode === 'section') return '读取文件章节'
  if (mode === 'range') return '读取文件行范围'
  if (mode === 'full') return '读取文件全文'
  return '读取文件内容'
}

export function getAgentProgressText(step: AgentStep, knowledgeActionMessage?: string): string {
  if (step.type === 'progress') {
    if (knowledgeActionMessage) return knowledgeActionMessage
    return {
      rag_initializing: '正在初始化索引库…',
      rag_ready: '索引库已就绪，正在检索…',
      rag_searching: '索引库已就绪，正在检索…',
      rag_fallback: '索引库初始化失败，正在使用关键词检索…',
    }[step.progressStage || 'rag_searching']
  }
  if (step.type === 'thought') return 'AI 正在判断下一步处理方式...'
  if (step.type === 'observation') {
    return step.toolName
      ? `${getAgentToolLabel(step.toolName)}已完成，正在整理下一步...`
      : '工具结果已返回，正在整理下一步...'
  }
  if (step.actionMessage) return step.actionMessage

  switch (step.toolName) {
    case 'search_knowledge':
      return '正在检索本地知识库索引...'
    case 'search_reading_artifacts':
      return '正在检索阅读成果...'
    case 'get_reading_artifact':
      return '正在读取阅读成果详情...'
    case 'search_memory':
      return '正在读取长期记忆库...'
    case 'list_database_contents':
      return '正在查看知识库索引概览...'
    case 'list_memories':
      return '正在查看记忆库概览...'
    case 'web_search':
      return '正在执行联网搜索...'
    case 'save_memory':
      return '正在写入长期记忆...'
    case 'read_context_file':
      return `正在${getContextFileReadLabel(step.toolArgs?.mode)}...`
    case 'read_attachment':
      return '正在读取附件标题或章节...'
    case 'read_selection_context':
      return '正在读取选区上下文...'
    case 'get_recent_context_tag':
      return '正在读取最近上下文标签...'
    case 'knowledge_stats':
      return '正在读取知识库统计...'
    case 'list_current_edit_targets':
      return '正在读取可修改目标...'
    case 'get_current_tab_text':
      return '正在读取当前文档内容...'
    case 'replace_current_tab_text':
      return '正在调用文档修改工具...'
    case 'propose_save_reading_artifact':
      return '正在生成阅读成果确认卡片...'
    case 'propose_create_markdown_note':
      return '正在生成阅读笔记确认卡片...'
    case 'propose_create_reading_reminder':
      return READING_REMINDER_FEATURE_AVAILABLE
        ? '正在生成阅读提醒确认卡片...'
        : '正在检查提醒功能状态...'
    case 'get_current_time':
      return '正在读取当前系统时间...'
    default:
      return step.toolName ? `正在执行工具：${step.toolName}...` : 'Agent 正在执行工具...'
  }
}

export function getAgentToolLabel(toolName: string): string {
  return {
    search_knowledge: '本地知识库检索',
    search_reading_artifacts: '阅读成果检索',
    get_reading_artifact: '阅读成果详情读取',
    search_memory: '长期记忆读取',
    list_database_contents: '知识库索引概览读取',
    list_memories: '记忆库概览读取',
    web_search: '联网搜索',
    save_memory: '长期记忆写入',
    read_context_file: '文件内容读取',
    read_attachment: '附件标题或章节读取',
    read_selection_context: '选区上下文读取',
    get_recent_context_tag: '最近上下文标签读取',
    knowledge_stats: '知识库统计读取',
    list_current_edit_targets: '可修改目标读取',
    get_current_tab_text: '当前文档内容读取',
    replace_current_tab_text: '文档修改工具调用',
    propose_save_reading_artifact: '阅读成果确认卡片生成',
    propose_create_markdown_note: '阅读笔记确认卡片生成',
    propose_create_reading_reminder: READING_REMINDER_FEATURE_AVAILABLE
      ? '阅读提醒确认卡片生成'
      : '提醒功能状态检查',
    get_current_time: '系统时间读取',
  }[toolName] || `工具 ${toolName}`
}

function getFullReadSelectionPath(tags: ContextTag[], query: string, isDocumentRewrite: boolean): string | undefined {
  if (isDocumentRewrite || !isExplicitFullFileReadIntent(query)
    || tags.some((tag) => tag.type === 'file' || tag.type === 'folder')) return undefined
  const selections = tags.filter((tag) => tag.type === 'selection' && typeof tag.filePath === 'string')
  return selections.length === 1 ? selections[0].filePath || undefined : undefined
}

// The desktop can remount the panel while a request is still streaming.
let activeRequest: { id: string; sessionId: string; cancel: () => void } | null = null
const pendingAnswerPersistence = new Map<string, Promise<void>>()

function trackAnswerPersistence(answerId: string, persistence: Promise<void>) {
  const pending = persistence.catch(() => {
    console.warn('[Chat] session or memory queue persistence failed')
  }).finally(() => {
    if (pendingAnswerPersistence.get(answerId) === pending) pendingAnswerPersistence.delete(answerId)
  })
  pendingAnswerPersistence.set(answerId, pending)
}

export function canRetrySelectionAnswer(answer: ChatMessage, parent: ChatMessage | undefined): boolean {
  const tags = parent?.tags
  const tag = tags?.[0]
  return answer.role === 'assistant' && answer.selectionContextAttempted === false
    && !answer.actionProposal && !answer.editConfirmation && Boolean(answer.content.trim())
    && tags?.length === 1 && tag?.type === 'selection' && Boolean(tag.filePath && tag.selectionDocumentVersion)
    && Number.isInteger(tag.selectionFrom) && Number.isInteger(tag.selectionTo)
    && (tag.selectionFrom as number) >= 0 && (tag.selectionTo as number) > (tag.selectionFrom as number)
}

export function useAiChat() {
  const messages = useChatStore((s) => s.messages)
  const summaryCache = useRef<Parameters<typeof prepareCompressedChatHistory>[0]['cache']['current']>(null)
  const streaming = useChatStore((s) => s.streaming)
  const error = useChatStore((s) => s.error)
  const agentMode = useChatStore((s) => s.agentMode)
  const ragStatus = useChatStore((s) => s.ragStatus)
  const ragSources = useChatStore((s) => s.ragSources)
  const timeline = useChatStore((s) => s.timeline)
  const agentTaskContext = useChatStore((s) => s.agentTaskContext)
  const addMessage = useChatStore((s) => s.addMessage)
  const setStreaming = useChatStore((s) => s.setStreaming)
  const setError = useChatStore((s) => s.setError)
  const addAgentStep = useChatStore((s) => s.addAgentStep)
  const clearAgentSteps = useChatStore((s) => s.clearAgentSteps)
  const setAgentMode = useChatStore((s) => s.setAgentMode)
  const updateMessageContent = useChatStore((s) => s.updateMessageContent)
  const updateMessageContextMeta = useChatStore((s) => s.updateMessageContextMeta)
  const updateMessageSources = useChatStore((s) => s.updateMessageSources)
  const updateMessageArtifactReferences = useChatStore((s) => s.updateMessageArtifactReferences)
  const updateMessageReferencedSourceIds = useChatStore((s) => s.updateMessageReferencedSourceIds)
  const removeMessageById = useChatStore((s) => s.removeMessageById)
  const setRagStatus = useChatStore((s) => s.setRagStatus)
  const setRagSources = useChatStore((s) => s.setRagSources)
  const addTimelineItem = useChatStore((s) => s.addTimelineItem)
  const clearTimeline = useChatStore((s) => s.clearTimeline)
  const setAgentTaskContext = useChatStore((s) => s.setAgentTaskContext)
  const ai = useSettingsStore((s) => s.ai)
  const workspacePath = useAppStore(selectPrimaryWorkspacePath)
  const lastConfigRef = useRef('')

  const ensureClient = useCallback(async (isCurrentRequest: () => boolean): Promise<boolean> => {
    try {
      await ensureSettingsSecretsHydrated()
    } catch (err) {
      console.warn('[AI] Settings secret hydration retry failed:', err)
    }
    if (!isCurrentRequest()) return false
    const currentAi = useSettingsStore.getState().ai

    // 初始化对话客户端（本地 API 无需 apiKey）
    const chatReady = (hasApiCredential(currentAi) || isLocalApi(currentAi.baseUrl)) && currentAi.baseUrl && currentAi.chatModel
    if (chatReady) {
      const configKey = `${currentAi.baseUrl}|${currentAi.credentialVersion ?? currentAi.apiKey}|${currentAi.chatModel}`
      if (configKey !== lastConfigRef.current || !isAiReady()) {
        // 提升 AI 客户端初始化优先级（如果正在闲时加载）
        promoteTask(SINGLETON_IDS.CHAT_AI)
        try {
          // 如果闲时初始化已完成，直接使用
          if (!isAiReady()) {
            // 等待闲时初始化完成
            await singletonManager.init(SINGLETON_IDS.CHAT_AI, async () => {
              const provider = initAiClient(currentAi)
              lastConfigRef.current = configKey
              return provider
            })
          }
          if (!isCurrentRequest()) return false
          if (!isAiReady() || configKey !== lastConfigRef.current) {
            initAiClient(currentAi)
            lastConfigRef.current = configKey
          }
        } catch (err) {
          if (!isCurrentRequest()) return false
          const msg = err instanceof Error ? err.message : String(err)
          setError(`AI 初始化失败：${msg}`)
        }
      }
    }

    if (!isCurrentRequest()) return false
    // 初始化 embedding 客户端（独立配置，本地 API 无需 apiKey）
    const emb = currentAi.embedding
    const embReady = ((emb && hasApiCredential(emb)) || isLocalApi(emb?.baseUrl || '')) && emb?.baseUrl && emb?.embeddingModel
    if (embReady) {
      const currentEmbeddingConfig = getEmbeddingConfig()
      const embeddingConfigChanged = !currentEmbeddingConfig
        || currentEmbeddingConfig.credentialVersion !== emb.credentialVersion
        || currentEmbeddingConfig.apiKey !== emb.apiKey
        || currentEmbeddingConfig.baseUrl !== emb.baseUrl
        || currentEmbeddingConfig.embeddingModel !== emb.embeddingModel
      if (embeddingConfigChanged || !isEmbeddingReady()) {
        // 提升 Embedding 客户端初始化优先级
        promoteTask(SINGLETON_IDS.EMBEDDING_AI)
        try {
          if (!isEmbeddingReady()) {
            await singletonManager.init(SINGLETON_IDS.EMBEDDING_AI, async () => {
              return initEmbeddingClient(emb)
            })
          }
          if (!isCurrentRequest()) return false
          if (!isEmbeddingReady() || embeddingConfigChanged) initEmbeddingClient(emb)
        } catch (err) {
          console.warn('[AI] Embedding client init failed:', err)
        }
      }
    }

    if (!isCurrentRequest()) return false
    if (!isAiReady()) {
      setError('请先在设置中配置 API Key 或选择本地模型（如 Ollama）')
      return false
    }

    return true
  }, [setError])

  const cancelStream = useCallback(() => {
    const request = activeRequest
    const { currentSessionId, streaming } = useChatStore.getState()
    if (!streaming || !request || currentSessionId !== request.sessionId) return
    request.cancel()
    addTimelineItem({ type: 'cancelled', label: '已停止生成' })
  }, [addTimelineItem])

  const retrySelectionAnswer = useCallback(async (answerId: string) => {
    const state = useChatStore.getState()
    if (state.streaming || isWebRuntime() || !isDatabaseReady()) return
    const visible = state.messages.filter(message => !message.hidden && (!message.sessionId || message.sessionId === state.currentSessionId))
    const answer = visible[visible.length - 1]
    const parent = visible.find(message => message.id === answer?.parentId && message.role === 'user')
    if (!answer || answer.id !== answerId || !parent || !canRetrySelectionAnswer(answer, parent)) return
    const tag = parent.tags![0]
    const selection: ContextTag = { ...tag, id: `retry-${answerId}`, content: tag.content ?? null }
    const selectionScope = { contextTags: [selection], editTargets: buildEditTargets([selection]) }
    const targetId = selectionScope.editTargets[0].id
    const sessionId = state.currentSessionId
    const workspaceKey = normalizeMemoryScopeKey('project', selectPrimaryWorkspacePath(useAppStore.getState()))
    const requestId = `selection-retry-${Date.now()}-${Math.random().toString(36).slice(2)}`
    const controller = new AbortController()
    let committing = false
    const isCurrent = () => activeRequest?.id === requestId && !controller.signal.aborted
      && useChatStore.getState().currentSessionId === sessionId
      && normalizeMemoryScopeKey('project', selectPrimaryWorkspacePath(useAppStore.getState())) === workspaceKey
      && useChatStore.getState().messages.filter(message => !message.hidden).slice(-1)[0]?.id === answerId
    activeRequest = { id: requestId, sessionId, cancel: () => {
      if (committing || activeRequest?.id !== requestId) return
      controller.abort('user_cancelled')
      activeRequest = null
      useChatStore.setState({ streaming: false, retryingMessageId: null })
      setWindowSchedulerForegroundBusy(false)
    } }
    useChatStore.setState({ streaming: true, retryingMessageId: answerId, error: null, timeline: [] })
    setWindowSchedulerForegroundBusy(true)
    const unsubscribeChat = useChatStore.subscribe(() => { if (!committing && !isCurrent()) controller.abort('scope_changed') })
    const unsubscribeWorkspace = useAppStore.subscribe(() => { if (!committing && !isCurrent()) controller.abort('scope_changed') })
    try {
      await pendingAnswerPersistence.get(answerId)
      if (!isCurrent()) return
      const rows = await getDatabase().select<{ content: string; metadata: string | null }>(
        'SELECT content, metadata FROM chat_messages WHERE id = $1 AND session_id = $2', [answerId, sessionId])
      if (!isCurrent()) return
      if (!rows[0] || rows[0].content !== answer.content) throw new Error('原回复尚未保存或已变化，请重试。')
      addTimelineItem({ type: 'local_search_start', label: '正在读取选区上下文' })
      initAgent()
      const direction = 'auto'
      const readLevel = (level: 1 | 2) => executeTool('read_selection_context', { level, direction }, 10000,
        parent.displayContent || parent.content, controller.signal, undefined, undefined,
        { workspacePath: workspacePath || null, selectionScope })
      const read = await readLevel(1)
      if (!isCurrent()) return
      const noNeighbor = '未读取到有效邻文，请检查文档后重试。'
      if (read.status !== 'success') throw new Error(read.rawResult || noNeighbor)
      if (read.hasTextOutsideSelection === undefined) throw new Error(noNeighbor)
      let levelTwoResult: string | undefined
      if (!read.hasTextOutsideSelection) {
        const expanded = await readLevel(2)
        if (!isCurrent()) return
        if (expanded.status !== 'success') throw new Error(expanded.rawResult || noNeighbor)
        if (!expanded.hasTextOutsideSelection) throw new Error(noNeighbor)
        levelTwoResult = expanded.result
      }
      if (!await ensureClient(isCurrent) || !isCurrent()) throw new Error(useChatStore.getState().error || 'AI 配置未就绪')
      const client = getAiClient()
      const earlier = visible.slice(0, visible.findIndex(message => message.id === parent.id))
      const modelHistory = await prepareCompressedChatHistory({
        client, messages: earlier, userMessage: parent, sessionId, workspaceKey,
        loadEarly: async () => (await loadEarlyChatMessages(sessionId)).filter(row => row.id !== parent.id && row.id !== answerId),
        readOpenDocuments: () => useEditorStore.getState().tabs,
        getLiveHistoryVersion: () => useChatStore.getState().messages.filter(message => message.id !== parent.id && message.id !== answerId),
        isCurrent, signal: controller.signal, cache: summaryCache,
      })
      if (!isCurrent()) return
      let registry = createSourceReferenceRegistry()
      const prepared = prepareAgentToolResultForModel(registry, 'read_selection_context', read.result)
      registry = prepared.registry
      const contextParts = [`选区上下文 Level 1：\n${prepared.result}`]
      if (levelTwoResult !== undefined) {
        const expanded = prepareAgentToolResultForModel(registry, 'read_selection_context', levelTwoResult)
        registry = expanded.registry
        contextParts.push(`选区上下文 Level 2：\n${expanded.result}`)
      }
      const modelMessages = buildMessagesForModel({ history: modelHistory, userMessage: parent,
        supplementalContext: contextParts.join('\n\n'),
        customPreferencePrompt: ai.customPreferencePrompt })
      modelMessages.splice(modelMessages.length - 1, 0, { role: 'user',
        content: levelTwoResult === undefined
          ? '用户选择了读取邻文后重答。请结合已提供的 Level 1 结果回答原问题，证据不足时可沿原方向读取 Level 2。'
          : '用户选择了读取邻文后重答。请结合已提供的两级上下文回答原问题。' })
      let answerText = ''
      addTimelineItem({ type: 'answer_streaming', label: '生成回答' })
      await streamDirectChat({ client, messages: modelMessages, query: parent.displayContent || parent.content,
        enabled: false, workspacePath: workspacePath || null,
        ...(levelTwoResult === undefined ? { selectionScope, selectionLevelOne: { targetId, direction } } : {}),
        rejectEmptyAnswer: true, sourceRegistry: registry,
        streamEnabled: ai.streamEnabled, temperature: ai.temperature, signal: controller.signal, requireCompleteAnswer: true,
        isCancelled: () => !isCurrent(), onUpdate: text => { answerText = text },
        onSources: next => { registry = next },
        onStep: step => { if (isCurrent()) addTimelineItem({ type: 'local_search_start', label: getAgentProgressText(step) }) },
      })
      if (!isCurrent()) return
      if (!answerText.trim()) throw new Error('模型返回空回复，请重试。')
      const openDocument = useEditorStore.getState().tabs.find(tab => isSameFilePath(tab.filePath, selection.filePath))
      const currentContent = openDocument?.content ?? await readRememberedMarkdownFileForOpen(selection.filePath!)
      if (!isCurrent()) return
      if (await createExactContentHash(currentContent) !== selection.selectionDocumentVersion) {
        throw new Error('文档内容已变化，请重新选择目标文本。')
      }
      if (!isCurrent()) return
      const sources = registry.entries.map(entry => entry.source)
      const references = resolveDirectRagSources(answerText, registry, sources).referencedIds
      const replacement: ChatMessage = { ...answer, content: answerText, displayContent: undefined,
        selectionContextAttempted: true, sources, referencedSourceIds: references,
        contextMeta: createContextMeta({ tagCount: 1, ragSourceCount: sources.length, webSearchUsed: false }),
        artifactReferences: undefined }
      addTimelineItem({ type: 'local_search_start', label: '保存重答' })
      committing = true
      await invoke('replace_chat_answer_transaction', { request: { sessionId, messageId: answerId,
        parentId: parent.id, originalContent: rows[0].content, originalMetadata: rows[0].metadata,
        content: replacement.content, metadata: encodeChatMessageMetadata(replacement) ?? null } })
      if (useChatStore.getState().currentSessionId === sessionId) {
        useChatStore.setState(current => ({ messages: current.messages.map(message => message.id === answerId ? replacement : message),
          retryingMessageId: null, streaming: false }))
      }
      void useReadingArtifactsStore.getState().loadArtifacts()
      void useReadingArtifactsStore.getState().loadAllArtifacts()
      if (isCurrent()) addTimelineItem({ type: 'done', label: '重答完成' })
    } catch (error) {
      if (isCurrent()) {
        const message = error instanceof Error ? error.message : String(error)
        setError(`重答失败：${message}`)
        addTimelineItem({ type: 'error', label: '重答失败', detail: message })
      }
    } finally {
      unsubscribeChat()
      unsubscribeWorkspace()
      if (activeRequest?.id === requestId) {
        activeRequest = null
        useChatStore.setState({ streaming: false, retryingMessageId: null })
        setWindowSchedulerForegroundBusy(false)
      }
    }
  }, [addTimelineItem, ai, ensureClient, setError, workspacePath])

  const sendMessage = useCallback(
    async (content: string, forceAgent?: boolean, contextTags?: ContextTag[], manualCapabilities?: ManualCapability[], reasoningMode?: 'off' | 'on') => {
      const hasText = content.trim().length > 0
      const hasTags = contextTags && contextTags.length > 0
      if ((!hasText && !hasTags) || useChatStore.getState().streaming) return
      setStreaming(true)
      const requestTabs = useEditorStore.getState().tabs
      const versionedTags = Promise.all((contextTags || []).map(async tag => {
        if (tag.type !== 'selection' || !tag.filePath
          || !Number.isInteger(tag.selectionFrom) || !Number.isInteger(tag.selectionTo)
          || (tag.selectionFrom as number) < 0 || (tag.selectionTo as number) <= (tag.selectionFrom as number)) return tag
        const tab = requestTabs.find(candidate => isSameFilePath(candidate.filePath, tag.filePath))
        try {
          const source = tab?.content ?? await readRememberedMarkdownFileForOpen(tag.filePath)
          if ((tag.selectionTo as number) > source.length) return { ...tag, selectionDocumentVersion: undefined }
          return { ...tag, selectionDocumentVersion: await createExactContentHash(source) }
        } catch {
          return { ...tag, selectionDocumentVersion: undefined }
        }
      }))
      const requestStartedAt = performance.now()
      setWindowSchedulerForegroundBusy(true)
      setError(null)
      clearTimeline()
      const requestId = `ai-request-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
      const assistantMessageId = `assistant-${requestId}`
      const requestController = new AbortController()
      const requestSessionId = useChatStore.getState().currentSessionId
      const requestWorkspaceKey = normalizeMemoryScopeKey('project', workspacePath)
      const readOpenDocuments = () => useEditorStore.getState().tabs
      const isCurrentRequest = () => activeRequest?.id === requestId
        && useChatStore.getState().currentSessionId === requestSessionId
        && normalizeMemoryScopeKey('project', selectPrimaryWorkspacePath(useAppStore.getState())) === requestWorkspaceKey
      const updateRequestMessage = (nextContent: string) => {
        if (isCurrentRequest()) updateMessageContent(assistantMessageId, nextContent)
      }
      activeRequest = {
        id: requestId,
        sessionId: requestSessionId,
        cancel: () => {
          if (activeRequest?.id !== requestId) return
          activeRequest = null
          requestController.abort('user_cancelled')
          removeMessageById(assistantMessageId)
          setStreaming(false)
          setWindowSchedulerForegroundBusy(false)
        },
      }

      const initialUserMessage = createUserChatMessage(content, '', buildChatMessageTags(contextTags))
      const memorySourceSessionId = useChatStore.getState().currentSessionId
      if (hasTags) initialUserMessage.displayContent = content.trim()
      addMessage(initialUserMessage)
      addMessage({
        id: assistantMessageId,
        parentId: initialUserMessage.id,
        role: 'assistant',
        content: hasTags ? '正在读取上下文...' : '正在准备 AI 请求...',
        timestamp: Date.now(),
      })
      contextTags = await versionedTags
      initialUserMessage.tags = buildChatMessageTags(contextTags)
      if (isCurrentRequest()) updateMessageContent(initialUserMessage.id!, initialUserMessage.content, initialUserMessage.tags)
      const persistAcceptedGlobalMessage = async () => {
        if (isWebRuntime()) return
        const message = initialUserMessage
        const title = (message.displayContent || message.content).slice(0, 30).replace(/\n/g, ' ') || '新对话'
        if (!useSettingsStore.getState().knowledge.autoMemoryExtractionEnabled) {
          if (!isDatabaseReady()) throw new Error('memory_intake_database_not_ready')
          const now = Math.floor(Date.now() / 1000)
          await getDatabase().execute(`INSERT INTO chat_sessions (id, title, created_at, updated_at)
            VALUES ($1, $2, $3, $3) ON CONFLICT(id) DO UPDATE SET updated_at = excluded.updated_at`,
          [memorySourceSessionId, title, now])
          await persistChatMessage({
            id: message.id!, sessionId: memorySourceSessionId, role: 'user', content: message.content,
            metadata: encodeChatMessageMetadata(message), createdAt: message.timestamp!,
          })
          return
        }
        await persistGlobalMemoryMessage({ id: memorySourceSessionId, title }, {
          id: message.id!, sessionId: memorySourceSessionId, content: message.content,
          metadata: encodeChatMessageMetadata(message), createdAt: message.timestamp!,
        })
        try {
          await scheduleGlobalWindowExtraction(message.id!, memorySourceSessionId,
            { chat: request => routingModelChat(resolveRouterConfig(ai.routing).model || ai.chatModel, request) })
        } catch (scheduleError) {
          console.warn('[Memory] global intake scheduling deferred to recovery', scheduleError instanceof Error ? scheduleError.message : scheduleError)
        }
      }
      if (isCurrentRequest() && contextTags && contextTags.length > 0) {
        addTimelineItem({ type: 'local_search_start', label: '正在准备附件上下文' })
      }
      try {
        await persistAcceptedGlobalMessage()
      } catch (persistError) {
        console.error('[Chat] accepted message was not persisted', persistError instanceof Error ? persistError.message : persistError)
        if (isCurrentRequest()) {
          setError('消息未能安全保存，请重试后再发送。')
          addTimelineItem({ type: 'error', label: '消息保存失败' })
          removeMessageById(assistantMessageId)
          activeRequest = null
          setStreaming(false)
          setWindowSchedulerForegroundBusy(false)
        }
        return
      }
      if (!isCurrentRequest()) return
      let preparedContext: Awaited<ReturnType<typeof prepareConversationContext>>
      try {
        preparedContext = await prepareConversationContext({
          content,
          contextTags,
          readFile: async path => {
            if (!isCurrentRequest()) throw new DOMException('Cancelled', 'AbortError')
            const tab = readOpenDocuments().find(document => isSameFilePath(document.filePath, path))
            return tab?.content ?? readRememberedMarkdownFileForOpen(path)
          },
        })
      } catch (err) {
        if (isCurrentRequest()) {
          const msg = err instanceof Error ? err.message : String(err)
          setError(`读取上下文失败：${msg}`)
          addTimelineItem({ type: 'error', label: '读取上下文失败' })
          removeMessageById(assistantMessageId)
          activeRequest = null
          setStreaming(false)
          setWindowSchedulerForegroundBusy(false)
        }
        return
      }
      const { tagContext, tagMetadata, fileCoverage } = preparedContext
      const preferFileEvidence = (fileCoverage === 'document_full' || fileCoverage === 'section_chunks')
        && !/(知识库|笔记库|文档库|资料库|库里|库中|库里面|本地资料|检索|搜索|查找|对照其他|对比其他)/.test(content)
        && !manualCapabilities?.includes('knowledge')
      const userMsg = { ...preparedContext.userMessage, id: initialUserMessage.id, timestamp: initialUserMessage.timestamp }
      const persistAndQueueMemory = async () => {
        if (useChatStore.getState().currentSessionId !== memorySourceSessionId) return
        await useChatStore.getState().saveCurrentSession()
      }
      const anchoredTags = initialUserMessage.tags?.some(tag => tag.type === 'selection' && tag.filePath)
        ? await captureDocumentAnchors(initialUserMessage.tags, requestWorkspaceKey, readOpenDocuments)
        : undefined
      if (isCurrentRequest()) updateMessageContent(initialUserMessage.id!, userMsg.content, anchoredTags)
      if (!isCurrentRequest()) {
        if (activeRequest?.id === requestId) setWindowSchedulerForegroundBusy(false)
        return
      }
      updateRequestMessage('正在准备 AI 请求...')
      setRagStatus('idle')
      setRagSources([])

      updateRequestMessage('正在读取 AI 配置...')
      const clientReady = await ensureClient(isCurrentRequest)
      if (!isCurrentRequest()) {
        if (activeRequest?.id === requestId) setWindowSchedulerForegroundBusy(false)
        return
      }
      if (!clientReady) {
        addTimelineItem({ type: 'error', label: 'AI 客户端配置未就绪', detail: useChatStore.getState().error ?? undefined })
        removeMessageById(assistantMessageId)
        activeRequest = null
        setStreaming(false)
        setWindowSchedulerForegroundBusy(false)
        return
      }
      updateRequestMessage('正在初始化模型连接...')

      // Agent 自动切换：统一路由决策
      const latestVisibleAssistant = [...messages].reverse().find(
        (msg) => msg.role === 'assistant' && !msg.hidden && !msg.sessionId
      )
      const hasRecentEditContext = Boolean(latestVisibleAssistant?.editConfirmation)

      // 统一路由决策（一次性生成，消除 useAiChat 与 executor 的重复判断）
      const routerConfig = resolveRouterConfig(ai.routing)
      const routingStartedAt = routerConfig.diagnostics ? performance.now() : 0
      let routingDecision = prepareConversationRouting({
        content,
        contextTags,
        forceAgent,
        manualCapabilities,
        agentTaskContext,
        hasRecentEditContext,
        messages,
        fileCoverage,
      })
      const selectionContextTags = (contextTags || []).filter(tag => tag.type === 'selection')
      const selectionContextScope = selectionContextTags.length
        ? { contextTags: selectionContextTags, editTargets: buildEditTargets(selectionContextTags) }
        : undefined

      const routingContext = buildRoutingAppContext(contextTags, hasRecentEditContext,
        fileCoverage === 'document_full' || fileCoverage === 'section_chunks')
      const triggers = semanticRoutingTriggers(content, routingDecision, routingContext, routerConfig,
        messages.some(message => !message.hidden && message.role !== 'system'))
      let semanticStatus: Awaited<ReturnType<typeof resolveSemanticRouting>>['status'] | undefined
      if (triggers.length > 0) {
        initAgent() // One-time registration; never initialize on an ordinary Direct request.
        if (isCurrentRequest()) addTimelineItem({ type: 'local_search_start', label: '模型辅助判断' })
        const semantic = await resolveSemanticRouting({
          query: content, original: routingDecision, context: routingContext,
          config: routerConfig, signal: requestController.signal,
          chat: request => routingModelChat(routerConfig.model, request),
        })
        if (!isCurrentRequest()) return
        routingDecision = semantic.decision
        semanticStatus = semantic.status
      }
      if (routingDecision.mode === 'agent' || routingDecision.shouldLookupMemory) {
        initAgent()
        const fullReadSelectionPath = getFullReadSelectionPath(
          contextTags || [], routingDecision.inheritedOriginalRequest || content, routingDecision.isDocumentRewrite,
        )
        const qualificationContext = currentToolEligibilityContext(content, {
          contextTags: contextTags || [], editTargets: buildEditTargets(contextTags),
          fullReadSelectionPath,
        })
        const qualified = qualifyCandidates([
          ...routingDecision.candidateTools.filter(name => !preferFileEvidence || name !== 'search_knowledge'),
          ...(qualifyTool('read_selection_context', qualificationContext) === 'available' ? ['read_selection_context' as const] : []),
          ...qualifyAgentCoreReadTools(routingDecision, content, qualificationContext).filter(name => !preferFileEvidence || name !== 'search_knowledge'),
        ], qualificationContext)
        routingDecision = {
          ...routingDecision, candidateTools: qualified.available, needsInputTools: qualified.needsInput, blockedTools: qualified.blocked,
          shouldLookupMemory: routingDecision.shouldLookupMemory
            && qualifyTool('search_memory', qualificationContext) === 'available',
        }
      }
      if (routerConfig.diagnostics) recordRoutingMetric({
        source: routingDecision.selectionSource || 'rules', mode: routingDecision.mode,
        durationMs: performance.now() - routingStartedAt, trigger: triggers,
        status: semanticStatus, candidateCount: routingDecision.candidateTools.length,
      })

      const selectionRequestKind = routingDecision.selectionRequestKind
      const candidateToolNames = routingDecision.candidateTools
      const mergedCandidates = routingDecision.candidates
      const mergedRequired = routingDecision.required
      const useAgentMode = routingDecision.mode === 'agent'
      if (isCurrentRequest()) addTimelineItem({ type: 'local_search_found',
        label: useAgentMode ? 'Agent 流程 · 处理复杂任务' : '普通请求 · 快速回答问题' })

      // --- 记忆预检索 ---
      let memoryContext = ''
      let memoryLookupAttempted = false
      let prefetchedMemory: AgentRunRequest['prefetchedMemory']
      const memoryIntent = routingDecision.memoryIntent
      const personalizedRewriteMemory = isPersonalizedRewriteMemoryIntent(content.trim())
      const shouldLookupMemory = routingDecision.shouldLookupMemory

      clearAgentSteps()

      if (shouldLookupMemory) {
        updateRequestMessage('正在检查长期记忆...')
        addAgentStep({
          type: 'action',
          content: memoryIntent === 'strong' ? '按用户明确记忆意图触发强检索' : '按用户弱记忆意图触发轻量检索',
          toolName: 'search_memory',
          toolArgs: { query: content.trim(), topK: memoryIntent === 'strong' ? 10 : 3 },
          timestamp: Date.now(),
        })

        try {
          const embeddingClient = isEmbeddingReady() ? getEmbeddingClient() : null
          const embedding = embeddingClient
            ? async (text: string, signal?: AbortSignal) => (await embeddingClient.embedding(text, signal)).embedding
            : undefined
          const batchEmbedding = embeddingClient
            ? async (texts: string[], signal?: AbortSignal) => embeddingClient.batchEmbedding(texts, signal)
            : undefined
          const memories = await searchMemories(content.trim(), {
            mode: memoryIntent === 'strong' ? 'strong' : 'light',
            embedding,
            batchEmbedding,
            scopeType: workspacePath ? 'project' : 'global',
            scopeKey: workspacePath,
            embeddingModel: getEmbeddingConfig()?.embeddingModel,
            categories: personalizedRewriteMemory ? ['preference', 'instruction'] : undefined,
            signal: requestController.signal,
          })
          if (!isCurrentRequest()) return
          const sourceDetails = await loadMemorySourceContext(memories, content)
          if (!isCurrentRequest()) return
          const memorySnapshot = buildMemoryContextWithSources(memories, sourceDetails ? 600 : 250, sourceDetails)
          memoryContext = memorySnapshot.context
          memoryLookupAttempted = true
          prefetchedMemory = { query: content.trim(), result: memoryContext || '未找到相关记忆。',
            topK: memoryIntent === 'strong' ? 10 : 3, categories: personalizedRewriteMemory ? ['preference', 'instruction'] : undefined,
            sources: memorySnapshot.sources }
          if (memoryIntent === 'strong' && !memoryContext) {
            memoryContext = '系统已按需检索长期记忆：未找到相关长期记忆。'
          }
          addAgentStep({
            type: 'observation',
            content: memories.length > 0
              ? `检索到 ${memories.length} 条长期记忆`
              : '未检索到相关长期记忆',
            timestamp: Date.now(),
          })
        } catch (err) {
          console.warn('[Memory] retrieval failed:', err)
          if (!isCurrentRequest()) return
          memoryContext = '长期记忆检索失败；这不代表没有相关记忆。仅依据本轮已提供的信息回答，不得编造个人历史。'
          memoryLookupAttempted = true
          addAgentStep({
            type: 'observation',
            content: '长期记忆检索失败，已降级继续回答',
            timestamp: Date.now(),
          })
        }
      }

      const activeClient = getAiClient()
      const abortStaleScope = () => { if (!isCurrentRequest()) requestController.abort('scope_changed') }
      const stopSummaryChatWatch = useChatStore.subscribe(abortStaleScope)
      const stopSummaryWorkspaceWatch = useAppStore.subscribe(abortStaleScope)
      const modelHistory = await prepareCompressedChatHistory({
        client: activeClient,
        messages,
        userMessage: userMsg,
        sessionId: requestSessionId,
        workspaceKey: requestWorkspaceKey,
        loadEarly: () => isWebRuntime() ? Promise.resolve([]) : loadEarlyChatMessages(requestSessionId),
        readOpenDocuments,
        getLiveHistoryVersion: () => useChatStore.getState().messages.filter(
          message => message.id !== assistantMessageId && message.id !== initialUserMessage.id,
        ),
        isCurrent: isCurrentRequest,
        signal: requestController.signal,
        cache: summaryCache,
      }).finally(() => {
        stopSummaryChatWatch()
        stopSummaryWorkspaceWatch()
      })
      if (!isCurrentRequest() || requestController.signal.aborted) {
        if (activeRequest?.id === requestId) {
          removeMessageById(assistantMessageId)
          activeRequest = null
          setStreaming(false)
          setWindowSchedulerForegroundBusy(false)
        }
        return
      }
      const diagnosticMetadata = {
        routeMode: routingDecision.mode,
        routeReasons: routingDecision.reasonCodes.join(','),
        candidateToolCount: candidateToolNames.length,
        streamEnabled: ai.streamEnabled,
      }
      const agentDiagnosticRunId = useAgentMode
        ? startAgentTrace({ mode: 'agent', metadata: diagnosticMetadata })
        : undefined

      const executeAgentRequest = async () => {
        let diagnosticStatus: AgentTraceStatus = 'completed'
        let diagnosticReason = 'completed'
        let diagnosticToolCalls = 0
        let diagnosticStepCount = 0
        clearAgentSteps()
        initAgent()
        const planningText = routingDecision.requiresEditConfirmation
          ? '正在分析文档修改要求...'
          : candidateToolNames.some((name) => name === 'read_context_file' || name === 'read_selection_context')
            ? '正在确定上下文读取范围...'
            : 'Agent 正在规划工具链路...'
        updateRequestMessage(planningText)
        addTimelineItem({ type: 'local_search_start', label: planningText.replace(/\.\.\.$/, '') })
        let pendingEditCount = 0
        let pendingActionCount = 0
        let liveAgentStepCount = 0
        let hasVisibleStreamContent = false
        let knowledgeActionMessage: string | undefined
        const handleAgentStep = (step: AgentStep) => {
          if (!isCurrentRequest()) return
          liveAgentStepCount++
          addAgentStep(step)
          if (step.type === 'action' && step.toolName === 'search_knowledge') {
            knowledgeActionMessage = step.actionMessage
          } else if (step.type === 'thought' || step.type === 'observation' && step.toolName === 'search_knowledge') {
            knowledgeActionMessage = undefined
          }
          if (step.type !== 'thought' || !hasVisibleStreamContent) {
            updateRequestMessage(step.type === 'thought' ? planningText : getAgentProgressText(step, knowledgeActionMessage))
          }
          if (step.type !== 'thought') hasVisibleStreamContent = false
          const event = decodeAgentStepEvent(step)
          const knowledgeOutcome = decodeKnowledgeSearchOutcome(event)
          if (event.type === 'progress') {
            if (event.stage === 'rag_initializing') {
              setRagStatus('initializing')
              addTimelineItem({ type: 'index_initializing', label: '正在初始化索引库…' })
            } else if (event.stage === 'rag_ready') {
              setRagStatus('searching')
              addTimelineItem({ type: 'index_ready', label: '索引库已就绪，正在检索…' })
            } else if (event.stage === 'rag_fallback') {
              setRagStatus('fallback')
              addTimelineItem({ type: 'index_fallback', label: '索引库初始化失败，正在使用关键词检索…' })
            } else {
              setRagStatus('searching')
            }
          } else if (event.type === 'observation' && step.reused) {
            addTimelineItem({ type: 'local_search_found', label: `复用本轮${getAgentToolLabel(step.toolName || '')}结果` })
          } else if (knowledgeOutcome) {
            setRagStatus(knowledgeOutcome)
            if (knowledgeOutcome === 'found') {
              addTimelineItem({ type: 'local_search_found', label: '本地知识库检索完成' })
            } else if (knowledgeOutcome === 'empty') {
              addTimelineItem({ type: 'local_search_empty', label: '本地知识库没有命中' })
            } else {
              addTimelineItem({ type: 'error', label: '本地知识库检索失败' })
            }
          } else if (event.type === 'action' && event.toolName === 'search_knowledge') {
            addTimelineItem({ type: 'local_search_start', label: '检索本地知识库索引' })
          } else if (event.type === 'action' && event.toolName === 'read_selection_context') {
            addTimelineItem({ type: 'local_search_start', label: '正在读取选区上下文' })
          } else if (event.type === 'action' && event.toolName === 'read_context_file') {
            addTimelineItem({ type: 'local_search_start', label: `正在${getContextFileReadLabel(step.toolArgs?.mode)}` })
          } else if (event.type === 'action' && event.toolName === 'read_attachment') {
            addTimelineItem({ type: 'local_search_start', label: step.toolArgs?.mode === 'outline' ? '正在查看附件标题' : step.toolArgs?.mode === 'range' ? '正在读取附件正文范围' : '正在读取附件章节' })
          } else if (event.type === 'action' && event.toolName === 'replace_current_tab_text') {
            addTimelineItem({ type: 'local_search_start', label: '正在调用文档修改工具' })
          } else if (event.type === 'action' && event.toolName === 'web_search') {
            addTimelineItem({ type: 'web_search_start', label: '执行联网搜索' })
          } else if (event.type === 'action' && event.toolName === 'search_memory') {
            addTimelineItem({ type: 'local_search_start', label: '读取长期记忆库' })
          } else if (event.type === 'action' && event.toolName === 'save_memory') {
            addTimelineItem({ type: 'local_search_start', label: '写入长期记忆库' })
          } else if (event.type === 'action' && event.toolName === 'list_database_contents') {
            addTimelineItem({ type: 'local_search_start', label: '查看知识库索引概览' })
          } else if (event.type === 'action' && event.toolName === 'list_memories') {
            addTimelineItem({ type: 'local_search_start', label: '查看记忆库概览' })
          } else if (event.type === 'action' && event.toolName) {
            addTimelineItem({ type: 'local_search_start', label: `执行${getAgentToolLabel(event.toolName)}` })
          } else if (event.type === 'observation') {
            addTimelineItem({
              type: 'web_search_done',
              label: event.toolName ? `${getAgentToolLabel(event.toolName)}已完成` : '工具结果已返回',
            })
            if (event.pendingEdit) {
              const targetMessageId = pendingEditCount === 0
                ? assistantMessageId
                : `assistant-${requestId}-edit-${pendingEditCount}`
              if (pendingEditCount > 0) {
                addMessage({ id: targetMessageId, parentId: userMsg.id, role: 'assistant', content: '已生成修改确认卡片，请在下方确认。', timestamp: Date.now() })
              }
              pendingEditCount++
              useChatStore.getState().setPendingEdit({
                id: `edit-${Date.now()}`,
                messageId: targetMessageId,
                ...event.pendingEdit,
                status: 'pending',
              })
            }
            if (event.pendingAction) {
              const targetMessageId = pendingActionCount === 0 && pendingEditCount === 0
                ? assistantMessageId
                : `assistant-${requestId}-action-${pendingActionCount}`
              if (targetMessageId !== assistantMessageId) {
                addMessage({ id: targetMessageId, parentId: userMsg.id, role: 'assistant', content: '已生成行动确认卡片，请在下方确认。', timestamp: Date.now() })
              }
              pendingActionCount++
              const proposal = createActionProposal(event.pendingAction, {
                id: `action-${Date.now()}-${pendingActionCount}`,
                messageId: targetMessageId,
                memoryScopeKey: normalizeMemoryScopeKey('project', workspacePath),
              })
              useChatStore.getState().updateMessageActionProposal(targetMessageId, proposal)
            }
          }
        }

        const createAgentRequest = () => buildAgentRunRequest({
            content,
            messages,
            modelHistory,
            contextTags,
            tagContext,
            memoryContext,
            routingDecision,
            hasRecentEditContext,
            hasPrefetchedMemoryLookup: memoryLookupAttempted,
            prefetchedMemory,
            signal: requestController.signal,
            temperature: SYSTEM_TEMPERATURE.agentPlanning,
            streamEnabled: ai.streamEnabled,
            onStep: handleAgentStep,
            onStreamContent: (streamedContent) => {
              if (!isCurrentRequest()) return
              const visibleContent = hideLikelyToolJsonPrefix(streamedContent)
              if (!visibleContent) return
              hasVisibleStreamContent = true
              updateRequestMessage(visibleContent)
            },
          })
        const agentRequest = createAgentRequest()
        const { editTargets, originalRequest: contextOriginalRequest } = agentRequest

        try {
          const fullReadSelectionPath = getFullReadSelectionPath(
            contextTags || [], routingDecision.inheritedOriginalRequest || content, routingDecision.isDocumentRewrite,
          )
          setAgentScopeContext({ contextTags: contextTags || [], editTargets, workspacePath, fullReadSelectionPath })
          const result = await runAgent({
            ...agentRequest.request,
            hasFileReadingEvidence: fileCoverage === 'document_full' || fileCoverage === 'section_chunks',
            preferFileEvidence,
            diagnosticRunId: agentDiagnosticRunId,
          })
          diagnosticReason = result.reason
          diagnosticToolCalls = result.toolCalls
          diagnosticStepCount = result.steps.length
          if (result.reason === 'deadline') diagnosticStatus = 'timeout'
          else if (result.reason === 'error') diagnosticStatus = 'error'
          if (!isCurrentRequest()) return
          if (candidateToolNames.length > 0) {
            setAgentTaskContext(createAgentTaskContext({
              originalRequest: contextOriginalRequest,
              intent: mergedCandidates,
              requiredCapabilities: mergedRequired,
              candidateToolNames,
              result,
            }))
          }
          for (const step of result.steps.slice(liveAgentStepCount)) {
            if (!isCurrentRequest()) return
            handleAgentStep(step)
          }
          const presentation = buildScopedAgentResultPresentation(
            result,
            tagMetadata.length,
            routingDecision.readingScope,
            fileCoverage,
          )
          const updateAgentSourceMetadata = () => {
            if (!isCurrentRequest()) return
            updateMessageContextMeta(assistantMessageId, presentation.contextMeta)
            if (presentation.sources.length > 0) {
              updateMessageSources(assistantMessageId, presentation.sources)
            }
            updateMessageReferencedSourceIds(assistantMessageId, presentation.referencedSourceIds)
            if (result.artifactReferences?.length) {
              updateMessageArtifactReferences(assistantMessageId, result.artifactReferences)
            }
          }

          if (result.finalMessages) {
            const client = getAiClient()
            const finalAnswerMessages = buildAgentFinalAnswerMessages(result.finalMessages)
            updateRequestMessage('正在生成最终回答...')
            addTimelineItem({ type: 'answer_streaming', label: '生成最终回答' })

            const finalAnswerSpanId = startAgentTraceSpan(agentDiagnosticRunId, 'final_answer', { streaming: ai.streamEnabled })
            let finalAnswerFirstText = false
            await streamFinalAnswer({
              client,
              messages: finalAnswerMessages,
              streamEnabled: ai.streamEnabled,
              onUpdate: (answer) => {
                const visible = stripToolCallJson(answer)
                if (ai.streamEnabled && visible && !finalAnswerFirstText && isCurrentRequest()) {
                  finalAnswerFirstText = true
                  finishAgentTraceSpan(agentDiagnosticRunId, finalAnswerSpanId, 'success')
                }
                updateRequestMessage(visible)
              },
              isCancelled: () => !isCurrentRequest(),
              filterToolJson: true,
              signal: requestController.signal,
              temperature: SYSTEM_TEMPERATURE.agentAnswer,
              reasoningMode,
            })
            finishAgentTraceSpan(agentDiagnosticRunId, finalAnswerSpanId, isCurrentRequest() ? 'skipped' : 'cancelled')

            if (!isCurrentRequest()) return
            updateAgentSourceMetadata()
            // 解析正文中的稳定引用，只更新已确认的来源展示；无引用时保留候选来源。
            if (isCurrentRequest()) {
              const agentMsg = useChatStore.getState().messages.find((m) => m.id === assistantMessageId)
              if (agentMsg && result.sourceRegistry) {
                const resolved = resolveAgentAnswerSources(
                  agentMsg.content,
                  result.sourceRegistry,
                  presentation.sources,
                )
                updateMessageReferencedSourceIds(assistantMessageId, resolved.referencedIds)
              }
            }
          } else {
            updateRequestMessage(presentation.answer)
            updateAgentSourceMetadata()
          }
          addTimelineItem({ type: 'done', label: '生成回答完成' })
          // 异步提取候选记忆（Agent 模式）
          if (isCurrentRequest()) {
            trackAnswerPersistence(assistantMessageId, persistAndQueueMemory())
          }
        } catch (err) {
          diagnosticStatus = 'error'
          diagnosticReason = 'error'
          if (!isCurrentRequest()) return
          const msg = err instanceof Error ? err.message : String(err)
          if (candidateToolNames.length > 0) {
            const failedContext: AgentTaskContext = {
              intent: mergedCandidates,
              requiredCapabilities: mergedRequired,
              candidateToolNames,
              usedToolNames: [],
              originalRequest: contextOriginalRequest,
              status: 'failed',
              resultSummary: msg.slice(0, 500),
            }
            setAgentTaskContext(failedContext)
          }
          setError(`Agent 执行失败：${msg}`)
          addTimelineItem({ type: 'error', label: 'Agent 执行失败', detail: msg })
        } finally {
          finishAgentTrace(
            agentDiagnosticRunId,
            requestController.signal.aborted ? 'cancelled' : diagnosticStatus,
            { reason: diagnosticReason, toolCalls: diagnosticToolCalls, stepCount: diagnosticStepCount },
          )
          if (activeRequest?.id === requestId) {
            setAgentScopeContext(null)
            activeRequest = null
            setStreaming(false)
            setWindowSchedulerForegroundBusy(false)
          }
        }
      }

      if (useAgentMode) {
        await executeAgentRequest()
        return
      }

      setAgentTaskContext(null)
      const client = activeClient
      let ragContext = ''
      let directRagRegistry: SourceReferenceRegistry = { entries: [] }
      let directKnowledgeChunks: Array<{ id: string; contentHash?: string | null }> = []

      // --- 轻量 RAG：仅在规则放行时检索已添加的 ContextTag 文件 ---
      const shouldRag = !preferFileEvidence && (routingDecision.selectionSource === 'semantic'
        ? routingDecision.shouldLookupKnowledge
        : shouldTriggerScopedRag(content.trim(), contextTags || []))

      if (shouldRag) {
        updateRequestMessage('正在检索本地知识库...')
        addAgentStep({
          type: 'action',
          content: '检索已添加文件的知识库',
          toolName: 'search_knowledge',
          toolArgs: { query: content.trim(), topK: 3 },
          timestamp: Date.now(),
        })
        addTimelineItem({ type: 'local_search_start', label: '检索本地知识库', detail: content.trim() })

        try {
          const scopedKnowledge = await searchScopedKnowledge(
            content.trim(),
            contextTags || [],
            requestController.signal,
            (progress) => {
              if (!isCurrentRequest()) return
              if (progress === 'initializing') {
                setRagStatus('initializing')
                updateRequestMessage('正在初始化索引库…')
                addTimelineItem({ type: 'index_initializing', label: '正在初始化索引库…' })
              } else if (progress === 'ready') {
                setRagStatus('searching')
                updateRequestMessage('索引库已就绪，正在检索…')
                addTimelineItem({ type: 'index_ready', label: '索引库已就绪，正在检索…' })
              } else if (progress === 'fallback') {
                setRagStatus('fallback')
                updateRequestMessage('索引库初始化失败，正在使用关键词检索…')
                addTimelineItem({ type: 'index_fallback', label: '索引库初始化失败，正在使用关键词检索…' })
              } else {
                setRagStatus('searching')
              }
            },
          )
          if (!isCurrentRequest()) return
          if (scopedKnowledge.status === 'empty' && scopedKnowledge.emptyReason) {
            setRagStatus('empty')
            addTimelineItem({
              type: 'local_search_empty',
              label: '当前范围没有可检索文件',
              detail: scopedKnowledge.emptyReason,
            })
            addAgentStep({ type: 'observation', content: '当前上下文没有可检索的文件，跳过本地知识库检索', timestamp: Date.now() })
          } else if (scopedKnowledge.status === 'found') {
            ragContext = scopedKnowledge.context
            directRagRegistry = scopedKnowledge.sourceRegistry
            directKnowledgeChunks = scopedKnowledge.includedChunks || []
            setRagSources(scopedKnowledge.sources)
            setRagStatus('found')
            addTimelineItem({ type: 'local_search_found', label: '命中本地资料', detail: `${scopedKnowledge.sources.length} 个片段` })
            addAgentStep({ type: 'observation', content: `检索到 ${scopedKnowledge.sources.length} 个本地知识片段`, timestamp: Date.now() })
          } else {
            setRagStatus('empty')
            addTimelineItem({ type: 'local_search_empty', label: '本地资料不足', detail: '继续使用当前对话上下文回答' })
            addAgentStep({ type: 'observation', content: '本地知识库没有命中，继续使用当前对话上下文回答', timestamp: Date.now() })
          }
        } catch (err) {
          if (!isCurrentRequest()) return
          const msg = err instanceof Error ? err.message : String(err)
          console.warn('RAG search failed:', err)
          setRagStatus('error')
          addTimelineItem({ type: 'error', label: '本地知识库检索失败', detail: msg })
          addAgentStep({ type: 'observation', content: `本地知识库检索失败：${msg}`, timestamp: Date.now() })
        }
      }

      const ragMessageSources = directRagRegistry.entries.map((entry) => entry.source)
      const tagMessageSources = routingDecision.readingScope === 'selection'
        ? toContextTagSources(contextTags || [])
        : []
      const messageSources = [...(ragMessageSources.length > 0 ? ragMessageSources : tagMessageSources), ...(prefetchedMemory?.sources || [])]
      directRagRegistry = registerSourceReferences(directRagRegistry, messageSources)

      // 注入 RAG 上下文和 Memory 上下文，共用消息来源编号。
      const injectedContext = buildSupplementalAiContext({
        knowledgeContext: ragContext,
        memoryContext: annotateMemoryContext(memoryContext, prefetchedMemory?.sources || [], directRagRegistry),
      })
      const finalMessages = buildMessagesForModel({
        history: modelHistory,
        userMessage: userMsg,
        supplementalContext: injectedContext,
        customPreferencePrompt: ai.customPreferencePrompt,
        answerMode: resolveAiAnswerMode(selectionRequestKind, useAgentMode),
      })

      const contextMeta = createContextMeta({
        tagCount: tagMetadata.length,
        ragSourceCount: countRagSourcesInContext(ragContext),
        webSearchUsed: false,
        readingScope: routingDecision.readingScope,
        sourceCoverage: resolveReadingSourceCoverage(
          routingDecision.readingScope,
          [],
          messageSources.filter(source => source.kind !== 'memory').length,
          fileCoverage,
        ),
      })
      if (isCurrentRequest()) updateMessageContextMeta(assistantMessageId, contextMeta)
      if (isCurrentRequest() && messageSources.length > 0) {
        updateMessageSources(assistantMessageId, messageSources)
      }

      updateRequestMessage('正在判断处理方式...')
      addTimelineItem({ type: 'answer_streaming', label: '判断处理方式' })

      const directDiagnosticRunId = startAgentTrace({ mode: 'direct', metadata: diagnosticMetadata })
      const directAnswerSpanId = startAgentTraceSpan(directDiagnosticRunId, 'final_answer', { streaming: ai.streamEnabled })
      let directFirstText = false
      let directDiagnosticStatus: AgentTraceStatus = 'completed'
      const unsubscribeChatScope = useChatStore.subscribe(abortStaleScope)
      const unsubscribeWorkspaceScope = useAppStore.subscribe(abortStaleScope)
      const directToolSteps = new Map<string, AgentStep>()
      let selectionContextAttempted = false
      try {
        updateRequestMessage('正在生成回答...')
        addTimelineItem({ type: 'answer_streaming', label: '生成回答' })
        await streamDirectChat({
          client,
          messages: finalMessages,
          query: content.trim(),
          preferFileEvidence,
          startedAt: requestStartedAt,
          enabled: routerConfig.coreToolsEnabled && selectionRequestKind !== 'fast' && selectionRequestKind !== 'context',
          workspacePath: workspacePath || null,
          prefetchedMemory,
          sourceRegistry: directRagRegistry,
          includedKnowledgeChunks: directKnowledgeChunks,
          selectionScope: selectionContextScope,
          onSelectionAttempt: () => { selectionContextAttempted = true },
          onStep: step => {
            if (!isCurrentRequest()) return
            if (step.toolName === 'read_selection_context' && step.type === 'action') selectionContextAttempted = true
            addAgentStep(step)
            const key = JSON.stringify([step.toolName, step.toolArgs])
            if (step.type === 'action' || step.type === 'progress') directToolSteps.set(key, step)
            else if (step.type === 'observation') directToolSteps.delete(key)
            const activeStatuses = [...new Set([...directToolSteps.values()].map(activeStep => getAgentProgressText(activeStep)))]
            updateRequestMessage(activeStatuses.length ? activeStatuses.join('；')
              : step.type === 'thought' ? step.content : getAgentProgressText(step))
            if (step.type === 'progress') {
              const type = step.progressStage === 'rag_initializing' ? 'index_initializing'
                : step.progressStage === 'rag_ready' ? 'index_ready'
                : step.progressStage === 'rag_fallback' ? 'index_fallback' : 'local_search_start'
              addTimelineItem({ type, label: getAgentProgressText(step) })
            } else {
              addTimelineItem({ type: step.type === 'thought' ? 'answer_streaming'
                : step.type === 'action' ? 'local_search_start' : 'local_search_found',
              label: step.type === 'thought' ? step.content : getAgentProgressText(step) })
            }
          },
          onSources: registry => {
            if (!isCurrentRequest()) return
            directRagRegistry = registry
            const sources = registry.entries.map(entry => entry.source)
            if (!sources.length) return
            updateMessageSources(assistantMessageId, sources)
            updateMessageContextMeta(assistantMessageId, createContextMeta({
              tagCount: tagMetadata.length, ragSourceCount: sources.filter(source => source.kind !== 'memory').length, webSearchUsed: false,
              readingScope: routingDecision.readingScope,
              sourceCoverage: resolveReadingSourceCoverage(routingDecision.readingScope, [],
                sources.filter(source => source.kind !== 'memory').length, fileCoverage),
            }))
          },
          onMetric: routerConfig.diagnostics ? recordDirectChatMetric : undefined,
          streamEnabled: ai.streamEnabled,
          onUpdate: (answer) => {
            if (ai.streamEnabled && answer && !directFirstText && isCurrentRequest()) {
              directFirstText = true
              finishAgentTraceSpan(directDiagnosticRunId, directAnswerSpanId, 'success')
            }
            updateRequestMessage(answer)
          },
          isCancelled: () => !isCurrentRequest(),
          signal: requestController.signal,
          temperature: ai.temperature,
          reasoningMode,
        })
        finishAgentTraceSpan(directDiagnosticRunId, directAnswerSpanId, isCurrentRequest() ? 'skipped' : 'cancelled')
        if (!isCurrentRequest()) return
        if (isCurrentRequest()) {
          if (!(selectionRequestKind === 'fast' && /翻译/.test(content))) {
            useChatStore.getState().updateMessage(assistantMessageId, { selectionContextAttempted })
          }
          addTimelineItem({ type: 'done', label: '生成回答完成' })
          // 解析正文中的稳定引用，只更新已确认的来源展示；未引用时保留候选来源。
          const assistantMsg = useChatStore.getState().messages.find((m) => m.id === assistantMessageId)
          if (assistantMsg && directRagRegistry.entries.length > 0) {
            const resolved = resolveDirectRagSources(
              assistantMsg.content,
              directRagRegistry,
              messageSources,
            )
            updateMessageReferencedSourceIds(assistantMessageId, resolved.referencedIds)
          }
        }
        // 异步提取候选记忆（不阻塞用户）
        if (isCurrentRequest()) {
          trackAnswerPersistence(assistantMessageId, persistAndQueueMemory())
        }
      } catch (err) {
        directDiagnosticStatus = 'error'
        if (!isCurrentRequest()) return
        const msg = err instanceof Error ? err.message : String(err)
        setError(`请求失败：${msg}`)
        addTimelineItem({ type: 'error', label: 'AI 请求失败', detail: msg })
        const partialContent = useChatStore.getState().messages.find(
          (message) => message.id === assistantMessageId
        )?.content.trim()
        if (!partialContent || partialContent.startsWith('正在')) {
          removeMessageById(assistantMessageId)
        }
      } finally {
        unsubscribeChatScope()
        unsubscribeWorkspaceScope()
        finishAgentTrace(
          directDiagnosticRunId,
          requestController.signal.aborted ? 'cancelled' : directDiagnosticStatus,
        )
        if (activeRequest?.id === requestId) {
          activeRequest = null
          setStreaming(false)
          setWindowSchedulerForegroundBusy(false)
        }
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [streaming, agentMode, ai, ensureClient, workspacePath, agentTaskContext]
  )

  return {
    messages,
    streaming,
    error,
    agentMode,
    ragStatus,
    ragSources,
    timeline,
    sendMessage,
    retrySelectionAnswer,
    cancelStream,
    setAgentMode,
  }
}
