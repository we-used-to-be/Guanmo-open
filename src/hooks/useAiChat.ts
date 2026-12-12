import { captureForegroundTurn, retrySourceWitness, watchRetrySource, retrySourceMatches, snapshotConversation, authorizedSummaryRows, guardSource, openSubscriptionTurn, type ForegroundLease, type ForegroundTurn } from '@/services/subscriptionSession'
import { createSourceReferenceRegistry } from '@/services/ai/sourceReferences'
import { streamDirectChat as streamReadOnlyRetry } from '@/services/agent/directChat'
import { buildChatTurn } from '@/services/agent/chatTurn'
import { resolveNamedFolderFiles } from '@/services/agent/chatCatalog'
import { hasApiCredential } from '@/services/apiConnection'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useChatStore } from '@/stores/chatStore'
import { useEditorStore } from '@/stores/editorStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { getAiClient, getEmbeddingConfig, initAiClient, initEmbeddingClient, isAiReady, isEmbeddingReady, isLocalApi } from '@/services/ai/aiClient'
import { SYSTEM_TEMPERATURE } from '@/services/ai/types'
import { initAgent, runAgent } from '@/services/agent'
import type { AgentRunRequest, AgentStep, AgentTaskContext } from '@/services/agent/types'
import { invoke } from '@tauri-apps/api/core'
import { executeTool, prepareAgentToolResultForModel } from '@/services/agent/executor'
import { useReadingArtifactsStore } from '@/stores/readingArtifactsStore'
import { createAgentTaskContext, decodeAgentStepEvent, decodeKnowledgeSearchOutcome } from '@/services/agent/session'
import { createActionProposal } from '@/services/agent/actionProposal'
import { matchesSelectionText, type ContextTag } from '@/types/contextTag'
import type { ChatMessage } from '@/services/ai/types'
import { readMarkdownFileForOpen, readRememberedMarkdownFileForOpen } from '@/services/markdownFileOpenPolicy'
import { isSameFilePath } from '@/services/pathIdentity'
import { getAgentScopeContext, setAgentScopeContext } from '@/services/aiScope'
import { resolveDirectRagSources, streamFinalAnswer } from '@/services/aiChatFlow'
import { prepareChatHistoryForModel, buildAgentFinalAnswerMessages, buildChatMessageTags, buildMessagesForModel, createContextMeta, createUserChatMessage } from '@/services/aiChatMessages'
import { prepareCompressedChatHistory } from '@/services/aiChatSummary'
import { captureDocumentAnchors } from '@/services/aiChatDocumentAnchors'
import { hideLikelyToolJsonPrefix, parseInlineSelectionEditBlock, stripToolCallJson } from '@/services/agent/toolCallParser'
import { scheduleGlobalWindowExtraction, setWindowSchedulerForegroundBusy } from '@/services/memory/memoryWindowScheduler'
import { persistGlobalMemoryMessage } from '@/services/memory/memoryIntake'
import { loadEarlyChatMessages, persistChatMessage } from '@/services/database/persistence'
import { getDatabase, isDatabaseReady } from '@/services/database/db'
import { requestsProjectMemoryScope, CHAT_GLOBAL_MEMORY_NOTICE } from '@/services/memory/memoryPolicy'
import type { ManualCapability } from '@/components/ai/ManualToolToggle'
import { ensureSettingsSecretsHydrated } from '@/services/settingsSecrets'
import { isWebRuntime } from '@/services/runtimeCapabilities'
import { encodeChatMessageMetadata } from '@/stores/chatStore'
import { singletonManager, SINGLETON_IDS } from '@/services/singletonPromise'
import { promoteTask } from '@/services/idleScheduler'
import { prepareConversationContext } from '@/services/agent/conversationRequest'
import { buildAgentRunRequest, buildEditTargets } from '@/services/agent/requestBuilder'
import { resolveRouterConfig } from '@/services/agent/routerConfig'
import { routingModelChat } from '@/services/agent/routingModel'
import { currentToolEligibilityContext } from '@/services/agent/toolEligibilityContext'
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
    case 'read_reading_artifacts':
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
      return '正在生成记忆确认卡...'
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
    read_reading_artifacts: '阅读成果读取',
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

// The desktop can remount the panel while a request is still streaming.
export interface AcceptedMessageIds {userMessageId:string;assistantMessageId:string;sessionId:string}
type ForegroundRequest = {
  registered?:(ids:AcceptedMessageIds)=>void
  id: string
  sessionId: string
  signal: AbortSignal
  isCurrent: () => boolean
  cancel: (reason: 'user_cancelled' | 'scope_changed') => boolean
  finish: (replacement?: ChatMessage) => void
}

let activeRequest: ForegroundRequest | null = null

function beginForegroundRequest(sessionId: string, retryAnswerId?: string, isCommitting?: () => boolean): ForegroundRequest {
  const controller = new AbortController()
  const id = `ai-request-${Date.now()}-${Math.random().toString(36).slice(2)}`
  const isCurrent = () => {
    const state = useChatStore.getState()
    return activeRequest === request && !controller.signal.aborted && state.currentSessionId === sessionId
      && (!retryAnswerId || state.messages.filter(message => !message.hidden
        && (!message.sessionId || message.sessionId === sessionId)).slice(-1)[0]?.id === retryAnswerId)
  }
  const request: ForegroundRequest = {
    id, sessionId, signal: controller.signal, isCurrent,
    cancel: (reason) => {
      if (activeRequest !== request || controller.signal.aborted || (reason === 'user_cancelled' && isCommitting?.())) return false
      controller.abort(reason)
      if (!retryAnswerId && useChatStore.getState().currentSessionId === sessionId) {
        useChatStore.getState().removeMessageById(`assistant-${id}`)
      }
      request.finish()
      return true
    },
    finish: (replacement) => {
      if (activeRequest !== request) return
      unsubscribe()
      if (!retryAnswerId) setAgentScopeContext(null)
      setWindowSchedulerForegroundBusy(false)
      activeRequest = null
      const state = useChatStore.getState()
      if (retryAnswerId) state.finishSelectionRetry(replacement)
      else state.setStreaming(false)
    },
  }
  activeRequest = request
  const unsubscribe = useChatStore.subscribe(() => {
    if (!isCurrent()) request.cancel('scope_changed')
  })
  setWindowSchedulerForegroundBusy(true)
  if (retryAnswerId) useChatStore.getState().startSelectionRetry(retryAnswerId)
  else useChatStore.getState().setStreaming(true)
  return request
}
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

type OnComposerAccepted=()=>void|((failed:boolean)=>void)
type FailedComposerSend={
  operation:'send-draft';attemptId:string;sessionId:string;sourceGeneration:string|undefined;config:number;
  messages:ChatMessage[];text:string;tags:ContextTag[];reasoning?:'off'|'on';error:string;expires:number;
  accepted:OnComposerAccepted
}
const configIds=new WeakMap<object,number>();let configSequence=0
function configWitness(){
  const config=useSettingsStore.getState().ai
  if(!configIds.has(config))configIds.set(config,++configSequence)
  return configIds.get(config)!
}
function ownsDraft(f:FailedComposerSend){
  const s=useChatStore.getState(),known=retrySourceWitness()
  return Date.now()<f.expires && s.currentSessionId===f.sessionId && s.messages===f.messages &&
    s.draftInput===f.text && s.contextTags===f.tags && s.error===f.error && configWitness()===f.config &&
    (!f.sourceGeneration || known===f.sourceGeneration)
}
export function useAiChat() {
  const messages = useChatStore((s) => s.messages)
  const [failedDraft,setFailedDraft]=useState<FailedComposerSend|null>(null)
  const retryRef=useRef<FailedComposerSend|null>(null)
  const clearFailed=useCallback(()=>{if(retryRef.current){retryRef.current=null;setFailedDraft(null)}},[])
  useEffect(()=>{
    if(!failedDraft)return
    const check=()=>{if(retryRef.current===failedDraft && !ownsDraft(failedDraft))clearFailed()}
    const offChat=useChatStore.subscribe(check),offConfig=useSettingsStore.subscribe(check),offSource=watchRetrySource(check)
    const timer=setTimeout(check,Math.max(0,failedDraft.expires-Date.now()))
    check();return ()=>{offChat();offConfig();offSource();clearTimeout(timer)}
  },[failedDraft,clearFailed])
  const summaryCache = useRef<Parameters<typeof prepareCompressedChatHistory>[0]['cache']['current']>(null)
  const streaming = useChatStore((s) => s.streaming)
  const error = useChatStore((s) => s.error)
  const agentMode = useChatStore((s) => s.agentMode)
  const ragStatus = useChatStore((s) => s.ragStatus)
  const ragSources = useChatStore((s) => s.ragSources)
  const timeline = useChatStore((s) => s.timeline)
  const agentTaskContext = useChatStore((s) => s.agentTaskContext)
  const addMessage = useChatStore((s) => s.addMessage)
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
    if (request.cancel('user_cancelled') && useChatStore.getState().currentSessionId === request.sessionId) {
      addTimelineItem({ type: 'cancelled', label: '已停止生成' })
    }
  }, [addTimelineItem])

  const retrySelectionAnswer = useCallback(async (answerId: string) => {
    clearFailed()
    const state = useChatStore.getState()
    if (state.streaming || activeRequest || isWebRuntime() || !isDatabaseReady()) return
    const conversation=snapshotConversation()
    const visible = conversation.history.filter(message=>!message.hidden)
    const answer = visible[visible.length - 1]
    const parent = visible.find(message => message.id === answer?.parentId && message.role === 'user')
    if (!answer || answer.id !== answerId || !parent || !canRetrySelectionAnswer(answer, parent)) return
    const tag = parent.tags![0]
    const selection: ContextTag = { ...tag, id: `retry-${answerId}`, content: tag.content ?? null }
    const selectionScope = { contextTags: [selection], editTargets: buildEditTargets([selection]) }
    const targetId = selectionScope.editTargets[0].id
    const sessionId = state.currentSessionId
    let committing = false
    let lease: ForegroundLease | undefined
    let releaseGuard:(()=>void)|undefined
    const request = beginForegroundRequest(sessionId, answerId, () => committing)
    const isCurrent=()=>request.isCurrent() && !lease?.signal.aborted
    let signal=request.signal
    try {
      const turn=await captureForegroundTurn(conversation,request.signal)
      const {source}=turn
      if(!request.isCurrent())return
      releaseGuard=guardSource(source,()=>request.cancel('scope_changed'))
      if (source?.billing==='subscription') {
        lease=await openSubscriptionTurn(signal,sessionId,source);signal=lease.signal
      }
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
        parent.displayContent || parent.content, signal, undefined, undefined,
        { selectionScope })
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
      if ((!lease && !await ensureClient(isCurrent)) || !isCurrent()) throw new Error(useChatStore.getState().error || 'AI 配置未就绪')
      const client = lease?.client ?? getAiClient()
      const earlier = visible.slice(0, visible.findIndex(message => message.id === parent.id))
      const modelHistory = lease ? prepareChatHistoryForModel(earlier) : await prepareCompressedChatHistory({
        client, messages: earlier, userMessage: parent, sessionId,
        loadEarly: async () => authorizedSummaryRows(turn,await loadEarlyChatMessages(sessionId)).filter(row => row.id !== parent.id && row.id !== answerId),
        readOpenDocuments: () => useEditorStore.getState().tabs,
        getLiveHistoryVersion: () => useChatStore.getState().messages.filter(message => message.id !== parent.id && message.id !== answerId),
        isCurrent, signal, cache: summaryCache,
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
      await streamReadOnlyRetry({ client, messages: modelMessages, query: parent.displayContent || parent.content,
        enabled: false,
        ...(levelTwoResult === undefined ? { selectionScope, selectionLevelOne: { targetId, direction } } : {}),
        rejectEmptyAnswer: true, sourceRegistry: registry,
        streamEnabled: ai.streamEnabled, temperature: ai.temperature, signal, requireCompleteAnswer: true,
        isCancelled: () => !isCurrent(), onUpdate: text => { answerText = text },
        onSources: next => { registry = next },
        onStep: step => { if (isCurrent()) addTimelineItem({ type: 'local_search_start', label: getAgentProgressText(step) }) },
      })
      if (!isCurrent()) return
      if (!answerText.trim()) throw new Error('模型返回空回复，请重试。')
      const openDocument = useEditorStore.getState().tabs.find(tab => isSameFilePath(tab.filePath, selection.filePath))
      const currentContent = openDocument?.content ?? await readMarkdownFileForOpen(selection.filePath!)
      if (!isCurrent()) return
      const currentVersion = await createExactContentHash(currentContent)
      if (!isCurrent()) return
      const liveDocument = useEditorStore.getState().tabs.find(tab => isSameFilePath(tab.filePath, selection.filePath))
      if (currentVersion !== selection.selectionDocumentVersion || liveDocument?.content !== openDocument?.content) {
        throw new Error('文档内容已变化，请重新选择目标文本。')
      }
      const latestDiskContent = await readMarkdownFileForOpen(selection.filePath!)
      if (!isCurrent()) return
      const latestDocument = useEditorStore.getState().tabs.find(tab => isSameFilePath(tab.filePath, selection.filePath))
      if (latestDocument?.content !== openDocument?.content || (!openDocument && latestDiskContent !== currentContent)) {
        throw new Error('文档内容已变化，请重新选择目标文本。')
      }
      const liveAnswer = useChatStore.getState().messages.find(message => message.id === answerId)
      if (liveAnswer?.content !== answer.content || liveAnswer.parentId !== parent.id) {
        throw new Error('原回复已变化，请重试。')
      }
      const sources = registry.entries.map(entry => entry.source)
      const references = resolveDirectRagSources(answerText, registry, sources).referencedIds
      const replacement: ChatMessage = { ...answer, content: answerText, displayContent: undefined, inlineSelectionEdit: undefined,
        selectionContextAttempted: true, sources, referencedSourceIds: references,
        contextMeta: createContextMeta({ tagCount: 1, ragSourceCount: sources.length, webSearchUsed: false }),
        artifactReferences: undefined }
      addTimelineItem({ type: 'local_search_start', label: '保存重答' })
      if (!isCurrent()) return
      committing = true
      await invoke('replace_chat_answer_transaction', { request: { sessionId, messageId: answerId,
        parentId: parent.id, originalContent: rows[0].content, originalMetadata: rows[0].metadata,
        content: replacement.content, metadata: encodeChatMessageMetadata(replacement) ?? null } })
      void useReadingArtifactsStore.getState().loadArtifacts()
      void useReadingArtifactsStore.getState().loadAllArtifacts()
      if (isCurrent()) {
        addTimelineItem({ type: 'done', label: '重答完成' })
        lease?.close(); request.finish(replacement)
      }
    } catch (error) {
      if (isCurrent()) {
        const message = error instanceof Error ? error.message : String(error)
        setError(`重答失败：${message}`)
        addTimelineItem({ type: 'error', label: '重答失败', detail: message })
      }
    } finally {
      releaseGuard?.();lease?.close(); request.finish()
    }
  }, [addTimelineItem, ai, clearFailed, ensureClient, setError])

  const sendRequest = useCallback(
    async (request: ForegroundRequest, turn:ForegroundTurn,lease: ForegroundLease | undefined, content: string, forceAgent?: boolean, contextTags?: ContextTag[], manualCapabilities?: ManualCapability[], reasoningMode?: 'off' | 'on') => {
      const hasTags = Boolean(contextTags?.length)
      const requestTabs = useEditorStore.getState().tabs
      const versionedTags = Promise.all((contextTags || []).map(async tag => {
        if (tag.type !== 'selection' || !tag.filePath
          || !Number.isInteger(tag.selectionFrom) || !Number.isInteger(tag.selectionTo)
          || (tag.selectionFrom as number) < 0 || (tag.selectionTo as number) <= (tag.selectionFrom as number)) return tag
        const tab = requestTabs.find(candidate => isSameFilePath(candidate.filePath, tag.filePath))
        try {
          const source = tab?.content ?? await readRememberedMarkdownFileForOpen(tag.filePath)
          if (!matchesSelectionText(tag, source)) return { ...tag, selectionDocumentVersion: undefined }
          return { ...tag, selectionDocumentVersion: await createExactContentHash(source) }
        } catch {
          return { ...tag, selectionDocumentVersion: undefined }
        }
      }))
      const requestStartedAt = performance.now()
      const {id:requestId,sessionId:requestSessionId}=request
      const signal=lease?.signal??request.signal
      const isCurrentRequest=()=>request.isCurrent() && !signal.aborted
      const assistantMessageId = `assistant-${requestId}`
      const readOpenDocuments = () => useEditorStore.getState().tabs
      const updateRequestMessage = (nextContent: string) => {
        if (isCurrentRequest()) updateMessageContent(assistantMessageId, nextContent)
      }

      const initialUserMessage = createUserChatMessage(content, '', buildChatMessageTags(contextTags))
      const memorySourceSessionId = requestSessionId
      if (hasTags) initialUserMessage.displayContent = content.trim()
      if(lease)initialUserMessage.subscriptionOwner=lease.owner
      addMessage(initialUserMessage)
      addMessage({
        id: assistantMessageId,
        subscriptionOwner:lease?.owner,
        parentId: initialUserMessage.id,
        role: 'assistant',
        content: hasTags ? '正在读取上下文...' : '正在准备 AI 请求...',
        timestamp: Date.now(),
      })
      request.registered?.({userMessageId:initialUserMessage.id!,assistantMessageId,sessionId:requestSessionId})
      contextTags = await versionedTags
      initialUserMessage.tags = buildChatMessageTags(contextTags)
      if (isCurrentRequest()) updateMessageContent(initialUserMessage.id!, initialUserMessage.content, initialUserMessage.tags)
      const persistAcceptedGlobalMessage = async () => {
        if (isWebRuntime()) return
        const message = initialUserMessage
        const title = (message.displayContent || message.content).slice(0, 30).replace(/\n/g, ' ') || '新对话'
        if (lease || !useSettingsStore.getState().knowledge.autoMemoryExtractionEnabled) {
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
        // The user message was accepted before preparation. Persist it under its original session.
        await persistAcceptedGlobalMessage()
      } catch (persistError) {
        console.error('[Chat] accepted message was not persisted', persistError instanceof Error ? persistError.message : persistError)
        if (isCurrentRequest()) {
          setError('消息未能安全保存，请重试后再发送。')
          addTimelineItem({ type: 'error', label: '消息保存失败' })
          removeMessageById(assistantMessageId)
        }
        return
      }
      if (!isCurrentRequest()) return
      if (requestsProjectMemoryScope(content)) {
        updateRequestMessage(CHAT_GLOBAL_MEMORY_NOTICE)
        addTimelineItem({ type: 'done', label: '已说明记忆作用域' })
        trackAnswerPersistence(assistantMessageId, useChatStore.getState().saveCurrentSession())
        return
      }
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
        }
        return
      }
      const { tagContext, tagMetadata, fileCoverage, fullFileReceipts, partialFileReceipts } = preparedContext
      const userMsg = { ...preparedContext.userMessage, id: initialUserMessage.id, timestamp: initialUserMessage.timestamp }
      const persistAndQueueMemory = async () => {
        if (useChatStore.getState().currentSessionId !== memorySourceSessionId) return
        await useChatStore.getState().saveCurrentSession()
      }
      const anchoredTags = initialUserMessage.tags?.some(tag => tag.type === 'selection' && tag.filePath)
        ? await captureDocumentAnchors(initialUserMessage.tags, readOpenDocuments)
        : undefined
      if (isCurrentRequest()) updateMessageContent(initialUserMessage.id!, userMsg.content, anchoredTags)
      if (!isCurrentRequest()) return
      updateRequestMessage('正在准备 AI 请求...')
      setRagStatus('idle')
      setRagSources([])

      updateRequestMessage('正在读取 AI 配置...')
      const clientReady = lease ? true : await ensureClient(isCurrentRequest)
      if (!isCurrentRequest()) return
      if (!clientReady) {
        addTimelineItem({ type: 'error', label: 'AI 客户端配置未就绪', detail: useChatStore.getState().error ?? undefined })
        removeMessageById(assistantMessageId)
        return
      }
      updateRequestMessage('正在初始化模型连接...')

      initAgent()
      const hasRecentEditContext = false
      const turnScope = { contextTags: contextTags || [], editTargets: buildEditTargets(contextTags),
        namedFolderFiles: resolveNamedFolderFiles(content, contextTags || []), acceptedAt: initialUserMessage.timestamp! }
      const context = currentToolEligibilityContext(content, turnScope)
      const heading = contextTags?.find(tag => tag.type === 'selection' && /^\s*#{1,6}\s+\S+[^\n]*$/.test(tag.content || ''))
      const readingScope = context.hasSelection
        ? (heading && /(?:标题|章节|本节).{0,10}(?:正文|内容)/.test(content) ? 'section' : 'selection')
        : context.hasReadableContext ? 'document' : undefined
      const routingDecision = buildChatTurn(content, context, manualCapabilities, readingScope)
      const candidateToolNames = routingDecision.candidateTools
      const mergedCandidates = routingDecision.candidates
      const mergedRequired = routingDecision.required
      clearAgentSteps()

      const activeClient = lease?.client ?? getAiClient()
      const modelHistory = lease ? prepareChatHistoryForModel(turn.history) : await prepareCompressedChatHistory({
        client: activeClient,
        messages:turn.history,
        userMessage: userMsg,
        sessionId: requestSessionId,
        loadEarly: async () => isWebRuntime() ? [] : authorizedSummaryRows(turn,await loadEarlyChatMessages(turn.sessionId)),
        readOpenDocuments,
        getLiveHistoryVersion: () => useChatStore.getState().messages.filter(
          message => message.id !== assistantMessageId && message.id !== initialUserMessage.id,
        ),
        isCurrent: isCurrentRequest,
        signal,
        cache: summaryCache,
      })
      if (!isCurrentRequest()) return
      const diagnosticMetadata = {
        routeMode: 'agent',
        routeReasons: routingDecision.reasonCodes.join(','),
        candidateToolCount: candidateToolNames.length,
        streamEnabled: ai.streamEnabled,
      }
      const agentDiagnosticRunId = startAgentTrace({ mode: 'agent', metadata: diagnosticMetadata })

      const executeAgentRequest = async () => {
        let diagnosticStatus: AgentTraceStatus = 'completed'
        let diagnosticReason = 'completed'
        let diagnosticToolCalls = 0
        let diagnosticStepCount = 0
        clearAgentSteps()
        initAgent()
        const planningText = '正在生成回答...'
        updateRequestMessage(planningText)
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
            addTimelineItem({ type: 'local_search_start', label: '准备全局记忆确认卡' })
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
            if (event.pendingAction) {
              const targetMessageId = pendingActionCount === 0
                ? assistantMessageId
                : `assistant-${requestId}-action-${pendingActionCount}`
              if (targetMessageId !== assistantMessageId) {
                addMessage({ id: targetMessageId, subscriptionOwner:lease?.owner, parentId: userMsg.id, role: 'assistant', content: '已生成行动确认卡片，请在下方确认。', timestamp: Date.now() })
              }
              pendingActionCount++
              const proposal = createActionProposal(event.pendingAction, {
                id: `action-${Date.now()}-${pendingActionCount}`,
                messageId: targetMessageId,
                memoryScopeKey: null,
              })
              if (lease) proposal.subscriptionGeneration=lease.generation
              useChatStore.getState().updateMessageActionProposal(targetMessageId, proposal)
            }
          }
        }

        const createAgentRequest = () => buildAgentRunRequest({
            content,
            messages:turn.history,
            modelHistory,
            contextTags,
            tagContext,
            memoryContext: '',
            routingDecision,
            hasRecentEditContext,
            hasPrefetchedMemoryLookup: false,
            signal,
            customPreferencePrompt: ai.customPreferencePrompt,
            temperature: ai.temperature,
            streamEnabled: ai.streamEnabled,
            onStep: handleAgentStep,
            onStreamContent: (streamedContent) => {
              if (!isCurrentRequest()) return
              const visibleContent = routingDecision.candidateTools.includes('replace_current_tab_text')
                ? parseInlineSelectionEditBlock(streamedContent, true).answer
                : hideLikelyToolJsonPrefix(streamedContent)
              if (!visibleContent) return
              hasVisibleStreamContent = true
              updateRequestMessage(visibleContent)
            },
          })
        const agentRequest = createAgentRequest()
        const { editTargets, originalRequest: contextOriginalRequest } = agentRequest

        try {
          setAgentScopeContext(turnScope)
          const result = await runAgent({
            ...agentRequest.request,
            foregroundClient: activeClient,
            fullFileReceipts,
            partialFileReceipts,
            reasoningMode,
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
            const client = activeClient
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
              signal,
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
            const selectionContextAttempted = result.steps.some(step =>
              step.type === 'action' && step.toolName === 'read_selection_context')
            useChatStore.getState().updateMessage(assistantMessageId, {
              selectionContextAttempted,
              inlineSelectionEdit: result.inlineSelectionEdit && lease ? {...result.inlineSelectionEdit, subscriptionGeneration:lease.generation} : result.inlineSelectionEdit,
            })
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
          if (getAgentScopeContext() === turnScope) setAgentScopeContext(null)
          finishAgentTrace(
            agentDiagnosticRunId,
            signal.aborted ? 'cancelled' : diagnosticStatus,
            { reason: diagnosticReason, toolCalls: diagnosticToolCalls, stepCount: diagnosticStepCount },
          )
        }
      }

      await executeAgentRequest()
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [agentMode, ai, ensureClient, agentTaskContext]
  )

  const sendMessage = useCallback(async (content: string, forceAgent?: boolean, contextTags?: ContextTag[], manualCapabilities?: ManualCapability[], reasoningMode?: 'off' | 'on', onAccepted?:OnComposerAccepted,registered?:(ids:AcceptedMessageIds)=>void,expected?:FailedComposerSend) => {
    const state = useChatStore.getState()
    if ((!content.trim() && !contextTags?.length) || state.streaming || activeRequest) return
    if(expected && (retryRef.current!==expected || !ownsDraft(expected))){clearFailed();return}
    const initialGeneration=expected?expected.sourceGeneration:retrySourceWitness()
    const config=expected?.config??configWitness()
    clearFailed()
    const conversation=snapshotConversation()
    const request = beginForegroundRequest(conversation.sessionId)
    request.registered=registered
    let accepted=false, canOfferRetry=true, settle:ReturnType<OnComposerAccepted>=undefined
    let sourceGeneration=initialGeneration
    const offConfig=expected?useSettingsStore.subscribe(()=>{if(configWitness()!==config)request.cancel('scope_changed')}):undefined
    let lease:ForegroundLease | undefined
    let releaseGuard:(()=>void)|undefined
    try {
      if (!request.isCurrent()) return
      setError(null)
      clearTimeline()
      const turn=await captureForegroundTurn(conversation,request.signal)
      const {source}=turn
      if(!request.isCurrent())return
      releaseGuard=guardSource(source,()=>request.cancel('scope_changed'))
      if(expected && (!retrySourceMatches(expected.sourceGeneration,source) || configWitness()!==expected.config)){
        canOfferRetry=false;throw new Error('本次失败尝试的来源已变化。草稿已保留，请检查后手动发送。')
      }
      sourceGeneration=source?.generation
      if (source?.billing==='subscription') lease = await openSubscriptionTurn(request.signal,request.sessionId,source)
      if (!request.isCurrent()) return
      // A pending check is not permission to replay an edited/retargeted draft.
      if(expected && (state.currentSessionId!==useChatStore.getState().currentSessionId ||
        state.messages!==useChatStore.getState().messages || state.draftInput!==useChatStore.getState().draftInput ||
        state.contextTags!==useChatStore.getState().contextTags || config!==configWitness())){
        canOfferRetry=false;throw new Error('草稿或对话已变化，未重试。')
      }
      accepted=true;settle=onAccepted?.()
      await sendRequest(request, turn, lease, content, forceAgent, contextTags, manualCapabilities, reasoningMode)
    } catch (err) {
      if (!request.isCurrent()) return
      const message = err instanceof Error ? err.message : String(err)
      if(accepted)removeMessageById(`assistant-${request.id}`)
      const error=`请求失败：${message}`;setError(error)
      addTimelineItem({ type: 'error', label: 'AI 请求失败', detail: message })
      // Only an unaccepted, unchanged composer submission has a provable safe
      // replay. Unknown/accepted/model/tool/selection errors are not generic sends.
      if(!accepted && canOfferRetry && onAccepted && !forceAgent && !manualCapabilities?.length &&
        content===state.draftInput && (contextTags===state.contextTags || !contextTags && !state.contextTags.length)){
        const f:FailedComposerSend={operation:'send-draft',attemptId:request.id,sessionId:conversation.sessionId,
          sourceGeneration,config,messages:state.messages,text:content,tags:state.contextTags,reasoning:reasoningMode,
          error,expires:Date.now()+300_000,accepted:onAccepted}
        if(ownsDraft(f)){retryRef.current=f;setFailedDraft(f)}
      }
    } finally {
      offConfig?.()
      if(typeof settle==='function')settle(request.isCurrent() && Boolean(useChatStore.getState().error))
      releaseGuard?.();lease?.close(); request.finish()
    }
  }, [addTimelineItem, clearFailed, clearTimeline, removeMessageById, sendRequest, setError])
  const retryFailedDraft=failedDraft && ownsDraft(failedDraft)?()=>{
    if(retryRef.current!==failedDraft || !ownsDraft(failedDraft)){clearFailed();return}
    void sendMessage(failedDraft.text,undefined,failedDraft.tags.length?failedDraft.tags:undefined,undefined,
      failedDraft.reasoning,failedDraft.accepted,undefined,failedDraft)
  }:undefined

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
    retryFailedDraft,
    cancelStream,
    setAgentMode,
  }
}
