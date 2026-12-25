import { nativeModalOwnsShortcuts } from '@/services/nativeModalShortcuts'
import './aiChatLayout.css'
import 'katex/dist/katex.min.css'
import { History, Brain, FileText, Globe, Check, CircleAlert, CirclePause, ChevronsRight } from 'lucide-react'
import { lazy, Suspense, memo, useId, useState, useRef, useEffect, useLayoutEffect, useCallback, useMemo, type CSSProperties, type PointerEventHandler } from 'react'
import { createPortal, flushSync } from 'react-dom'
import { motion } from 'motion/react'
import { useAppStore } from '@/stores/appStore'
import { useChatStore } from '@/stores/chatStore'
import { useSettingsStore } from '@/stores/settingsStore'
import type { RagSource, TimelineItem, PendingEdit } from '@/stores/chatStore'
import { canRetrySelectionAnswer, useAiChat } from '@/hooks/useAiChat'
import { useDebugBridgeCommands } from '@/hooks/useDebugBridgeCommands'
import { Button } from 'animal-island-ui'
import { AiReplyMarkdown } from '@/components/ai/AiReplyMarkdown'
import type { Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import rehypeKatex from 'rehype-katex'
import { normalizeLatexBlockDelimiters, remarkStandaloneDisplayMath } from '@/services/markdownMath'
import { AssistantVisual } from '@/components/ai/AssistantVisual'
import type { AssistantReaction } from '@/components/ai/AiSprite'
import { SmoothStreamingText, StreamingBubbleContent } from '@/components/ai/SmoothStreamingText'
import { hasMarkdownSyntax, StreamingReplyMarkdown } from '@/components/ai/StreamingReplyMarkdown'
import { PromptComposer } from '@/components/ai/PromptComposer'
import { bindAiDropTarget } from './aiDropTarget'
import { FullscreenPanelNavigation } from './FullscreenPanelNavigation'
import { ContextMenu, ContextMenuItem } from '@/components/common/ContextMenu'
import { readRememberedMarkdownFileForOpen } from '@/services/markdownFileOpenPolicy'
import { describeFileOperationError } from '@/services/fileOperationErrors'
import { useEditorStore } from '@/stores/editorStore'
import { isSameFilePath } from '@/services/pathIdentity'
import { toast } from '@/services/toast'
import type {
  ChatMessageContextMeta,
  ChatMessage,
  ChatMessageSource,
  LocalChatMessageSource,
  ActionProposal,
  ReadingArtifactMessageReference,
} from '@/services/ai/types'
import { resolveStoredSourceReferences, type SourceReferenceId } from '@/services/ai/sourceReferences'
import { buildOriginalSelections, type OriginalSelectionSnapshot } from '@/services/originalSelections'
import { addFileContextTag, addSelectionContextTag, AI_SHORTCUT_SUBMIT_EVENT, clearPendingAiShortcut, hasPendingAiShortcut } from '@/services/aiContext'
import {
  consumePendingPanelNavigation,
  OPEN_AI_CHAT_EVENT,
  OPEN_READING_ARTIFACTS_EVENT,
  OPEN_READING_REMINDERS_EVENT,
  TOGGLE_AI_CHAT_EVENT,
  TOGGLE_READING_ARTIFACTS_EVENT,
  TOGGLE_READING_REMINDERS_EVENT,
  requestOpenReadingArtifact,
  reportAiPanelView,
  type AiPanelView,
} from '@/services/aiPanelNavigation'
import { applyInlineSelectionEditCommand, applyPendingEditCommand } from '@/services/pendingEditCommand'
import { saveAssistantMessageAsMarkdown } from '@/services/assistantMessageExport'
import { ReadingArtifactCenter } from '@/components/reading-artifacts/ReadingArtifactCenter'
import { resolveRelinkedAiAnchor, type ReadingArtifactDocumentRef, type ReadingArtifactLocation } from '@/services/readingArtifactCenter'
import { useReadingArtifactsStore, type ReadingArtifactFilter } from '@/stores/readingArtifactsStore'
import {
  type ReadingArtifact,
  type ReadingArtifactReference,
  type ReadingArtifactType,
  type SourceAnchorStatus,
  type AnnotationStructuredContent,
  getAnnotationStructuredContent,
  getReadingArtifactQuestion,
  getReadingArtifactReferences,
  buildReadingArtifactReferences,
  resolveAnnotationPosition,
  getEffectiveReadingArtifactSource,
  getReadingArtifactRelinkProjection,
  loadReadingArtifactItemByKeyCommand,
  loadReadingArtifactItemsPageCommand,
} from '@/services/agent/artifactCommands'
import { loadConversationMessages } from '@/services/agent/conversationCommands'
import {
  cancelReadingReminder,
  deleteReadingReminder,
  editReadingReminderTime,
  loadReadingRemindersCommand,
  retryReadingReminder,
  type ReadingReminder,
} from '@/services/readingReminders'
import {
  READING_REMINDER_DEVELOPMENT_MESSAGE,
  READING_REMINDER_FEATURE_AVAILABLE,
} from '@/services/readingReminderFeature'
import { getRuntimeCapabilities } from '@/services/runtimeCapabilities'
import { MORPHING_MOTION_TOKENS } from '@/components/common/useMorphingMotion'
import { createMarkdownPreviewModel } from '@/services/markdownPreviewModel'
import { buildDocumentRangeInfo, getTextForSourceRange } from '@/services/previewHighlight'
import { navigateToReadingMark } from '@/services/readingMarkNavigation'
import { getReadingMarkById } from '@/services/readingMarks'

type AiPanelProps = {
  productTourActive?: boolean
  fullscreenDragHandleProps?: {
    onPointerDown: PointerEventHandler<HTMLDivElement>
    onPointerMove: PointerEventHandler<HTMLDivElement>
    onPointerUp: PointerEventHandler<HTMLDivElement>
    onPointerCancel: PointerEventHandler<HTMLDivElement>
  }
}

const DailyReviewDialog = lazy(() => import('@/components/reading-artifacts/DailyReviewDialog').then(module => ({ default: module.DailyReviewDialog })))

const COMPACT_REPLY_TOP_INSET_PX = 72
const REPLY_BOTTOM_GAP_PX = 32
let fullscreenChatScrollAnchor: { sessionId: string; messageId?: string; offset: number; scrollTop: number } | null = null
const SEND_ANIMATION_DURATION_MS = 260
const SEND_ANIMATION_FADE_MS = 120
const SEND_ANIMATION_REVEAL_MS = 360
const SEND_ANIMATION_POINT_SIZE = 12
const DEBUG_AI_PLACEHOLDERS = new Set(['正在读取上下文...', '正在准备 AI 请求...', '正在初始化模型连接...'])
const DEBUG_ARTIFACT_TYPES = ['summary', 'question_set', 'ai_explanation', 'reading_note', 'highlight', 'annotation']

type DebugAiRequest = { userMessageId: string; sessionId: string; cancelled: boolean }

type SendAnimationPhase = 'waiting' | 'flying' | 'arrived' | 'cancelled'

type SendAnimationState = {
  token: number
  phase: SendAnimationPhase
  previousUserKey: string | null
  sessionId: string
  messageKey: string | null
  sourceX: number
  sourceY: number
  sourceColor: string
  targetLeft: number
  targetTop: number
  targetWidth: number
  targetHeight: number
  bubbleColor: string
}

function prefersReducedMotion() {
  return typeof window !== 'undefined'
    && typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

function getVisibleSendBubble(container: HTMLElement | null, messageKey: string) {
  const row = container
    ? Array.from(container.querySelectorAll<HTMLElement>('[data-chat-message-id]'))
      .find((element) => element.dataset.chatMessageId === messageKey)
    : null
  const target = row?.querySelector<HTMLElement>('[data-send-animation-bubble]')
  if (!target || !container) return null
  const containerRect = container.getBoundingClientRect()
  const rect = target.getBoundingClientRect()
  return rect.width > 0 && rect.height > 0 && rect.bottom > containerRect.top && rect.top < containerRect.bottom
    ? { target, rect }
    : null
}

export function buildUserQuestionMap(messages: ChatMessage[]): Map<string, string> {
  const questions = new Map<string, string>()
  for (const message of messages) {
    if (message.role !== 'user' || !message.id) continue
    const question = (message.displayContent ?? message.content).trim()
    if (question) questions.set(message.id, question)
  }
  return questions
}

export function buildUserSelectionMap(messages: ChatMessage[]): Map<string, OriginalSelectionSnapshot[]> {
  return new Map(messages.filter((message) => message.role === 'user' && message.id)
    .map((message) => [message.id!, buildOriginalSelections(message.tags)]))
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function debugText(value: string | undefined, limit = 12_000) {
  const text = value ?? ''
  return { text: text.slice(0, limit), truncated: text.length > limit }
}

function debugBridgeError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code })
}

async function waitForDebugCondition<T>(read: () => T | null | undefined | false, code: string): Promise<T> {
  const deadline = Date.now() + 5_000
  while (Date.now() < deadline) {
    const value = read()
    if (value) return value as T
    await new Promise((resolvePromise) => window.setTimeout(resolvePromise, 25))
  }
  throw debugBridgeError(code, 'Timed out waiting for the reading source to open')
}

type DebugAiOutcome =
  | { status: 'completed'; user: ChatMessage; assistant: ChatMessage }
  | { status: 'failed'; error: string; user?: ChatMessage; assistant?: ChatMessage }
  | { status: 'cancelled' | 'superseded' | 'timeout'; user?: ChatMessage; assistant?: ChatMessage }

function waitForDebugAiOutcome(
  userMessageId: string,
  sessionId: string,
  timeoutMs: number,
  isCancelled: () => boolean,
): Promise<DebugAiOutcome> {
  return new Promise((resolve) => {
    let done = false
    let unsubscribe = () => {}
    let timer: number | undefined
    const finish = (outcome: DebugAiOutcome) => {
      if (done) return
      done = true
      unsubscribe()
      if (timer !== undefined) window.clearTimeout(timer)
      resolve(outcome)
    }
    const inspect = () => {
      const state = useChatStore.getState()
      const user = state.messages.find((message) => message.id === userMessageId && message.role === 'user')
      const assistant = state.messages.find((message) => message.parentId === userMessageId && message.role === 'assistant')
      if (state.currentSessionId !== sessionId) {
        finish({ status: 'superseded', user, assistant })
        return
      }
      if (state.streaming) return
      if (isCancelled()) {
        finish({ status: 'cancelled', user, assistant })
        return
      }
      if (state.error) {
        finish({ status: 'failed', error: state.error, user, assistant })
        return
      }
      if (!assistant) {
        finish({ status: 'cancelled', user })
        return
      }
      if (user && !DEBUG_AI_PLACEHOLDERS.has(assistant.content)) {
        finish({ status: 'completed', user, assistant })
        return
      }
      finish({ status: 'failed', error: 'AI stream ended without a final answer', user, assistant })
    }
    unsubscribe = useChatStore.subscribe(inspect)
    timer = window.setTimeout(() => finish({ status: 'timeout' }), timeoutMs)
    inspect()
  })
}

export function AiPanel({ fullscreenDragHandleProps, productTourActive = false }: AiPanelProps = {}) {
  const toggleAiPanel = useAppStore((s) => s.toggleAiPanel)
  const aiPanelOpen = useAppStore((s) => s.aiPanelOpen)
  const { messages, streamedMessageId, streaming, error, timeline, sendMessage, retrySelectionAnswer, cancelStream } = useAiChat()
  const retryingMessageId = useChatStore((state) => state.retryingMessageId)
  const databaseEnabled = getRuntimeCapabilities().database
  const assistantVisualId = useSettingsStore((s) => s.appearance.assistantVisualId)
  const assistantFontSize = useSettingsStore((s) => s.appearance.aiAssistantFontSize)
  const assistantNameSetting = useSettingsStore((s) => s.appearance.aiAssistantName)
  const assistantName = assistantNameSetting.trim() || 'Momo'
  const sendMessageAnimationEnabled = useSettingsStore((s) => s.appearance.sendMessageAnimationEnabled)
  const currentSessionId = useChatStore((s) => s.currentSessionId)
  const setDraftInput = useChatStore((s) => s.setDraftInput)
  const clearMessages = useChatStore((s) => s.clearMessages)
  const hasMoreHistory = useChatStore((s) => s.hasMoreHistory)
  const loadMoreHistory = useChatStore((s) => s.loadMoreHistory)
  const [loadingHistory, setLoadingHistory] = useState(false)
  const historyAutoLoadRef = useRef(false)
  const historyRequestRef = useRef(false)
  const historyAnchorRef = useRef<{ element: HTMLElement; top: number; firstId: string | undefined } | null>(null)
  const chatContainerRef = useRef<HTMLDivElement>(null)
  const [chatViewportVersion, setChatViewportVersion] = useState(0)
  const [compactComposerHeight, setCompactComposerHeight] = useState(0)
  const autoFollowRef = useRef(true)
  const scrollFrameRef = useRef<number | null>(null)
  const scheduleChatScrollRef = useRef<(() => void) | null>(null)
  const lastRowRef = useRef<HTMLDivElement>(null)
  const streamingMessageIdRef = useRef<string | null>(null)
  const streamingReplyBottomRef = useRef<number | null>(null)
  const compactReplyAnchoredRef = useRef(false)
  const programmaticScrollUntilRef = useRef(0)
  const streamingRef = useRef(streaming)
  const streamScrollInterruptedRef = useRef(false)
  const waitingForReplyRef = useRef(false)
  const scrollActionRef = useRef<(() => void) | null>(null)
  const returnToChatScrollFrameRef = useRef<number | null>(null)
  const shouldScrollAfterReturnRef = useRef(false)
  const sendAnimationRef = useRef<SendAnimationState | null>(null)
  const debugAiRequestRef = useRef<DebugAiRequest | null>(null)
  const sendAnimationTokenRef = useRef(0)
  const sendAnimationFrameRef = useRef<number | null>(null)
  const sendAnimationTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const sendFlightDotRef = useRef<HTMLDivElement>(null)
  const animatedSendMessageKeysRef = useRef(new Set<string>())
  const [sendAnimation, setSendAnimation] = useState<SendAnimationState | null>(null)
  const visibleMessages = useMemo(() => messages.filter((msg) => !msg.hidden), [messages])
  const visibleMessagesRef = useRef(visibleMessages)
  visibleMessagesRef.current = visibleMessages
  const userQuestionsById = useMemo(() => buildUserQuestionMap(messages), [messages])
  const userSelectionsById = useMemo(() => buildUserSelectionMap(messages), [messages])
  const [reasoningMode, setReasoningMode] = useState<'off' | 'on'>('off')
  const [resetManualToggle, setResetManualToggle] = useState(0)
  const [panelView, setPanelView] = useState<AiPanelView>('chat')
  const dropZoneRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    // 聊天视图由输入组件注册，其他视图也允许拖入引用并返回聊天。
    if (panelView !== 'chat' && dropZoneRef.current) return bindAiDropTarget(dropZoneRef.current)
  }, [panelView])
  const [agentTimelineOpen, setAgentTimelineOpen] = useState(false)
  const [timelineSessionId, setTimelineSessionId] = useState(currentSessionId)
  const agentTimelineTriggerRef = useRef<HTMLButtonElement>(null)
  const agentTimelineDialogRef = useRef<HTMLDivElement>(null)
  const agentTimelineDialogId = useId()
  const timelineSessionMatches = timelineSessionId === currentSessionId
  const latestUserIndex = visibleMessages.reduce((last, message, index) => message.role === 'user' ? index : last, -1)
  // The store evicts older rows at 100 messages. Length is not an arrival signal.
  const latestUser = visibleMessages[latestUserIndex]
  const latestUserKey = latestUser
    ? latestUser.id || `user-${latestUser.sessionId || 'live'}-${latestUser.timestamp || latestUserIndex}`
    : null
  const latestMessageId = visibleMessages[visibleMessages.length - 1]?.id
  const pendingConfirmation = visibleMessages.slice(latestUserIndex + 1).some((message) => message.role === 'assistant' && (!message.sessionId || message.sessionId === currentSessionId) && (message.editConfirmation?.status === 'pending' || message.actionProposal?.status === 'pending'))
  const latestTimelineType = timelineSessionMatches ? timeline[timeline.length - 1]?.type : undefined
  const agentStatus = pendingConfirmation ? '待确认' : error || latestTimelineType === 'error' ? '异常'
    : !streaming ? (latestTimelineType === 'done' ? '已完成' : latestTimelineType === 'cancelled' ? '已取消' : '就绪') : latestTimelineType === 'answer_streaming' ? '回复中'
      : latestTimelineType === 'index_initializing' || latestTimelineType === 'local_search_start' || latestTimelineType === 'web_search_start' ? '执行中' : '思考中'
  const [inputFocusRequest, setInputFocusRequest] = useState(0)
  const [artifactsVisited, setArtifactsVisited] = useState(false)
  useEffect(() => { if (panelView === 'artifacts') setArtifactsVisited(true) }, [panelView])
  useEffect(() => { reportAiPanelView(panelView) }, [panelView])
  useEffect(() => {
    if (timelineSessionMatches) return
    setTimelineSessionId(currentSessionId)
    setAgentTimelineOpen(false)
  }, [currentSessionId, timelineSessionMatches])
  useEffect(() => {
    if (panelView !== 'chat' || agentStatus === '就绪') setAgentTimelineOpen(false)
  }, [panelView, agentStatus])
  useEffect(() => {
    if (!agentTimelineOpen) return
    agentTimelineDialogRef.current?.focus()
    const handlePointerDown = (event: PointerEvent) => {
      if (!(event.target instanceof Node)) return
      if (agentTimelineDialogRef.current?.contains(event.target) || agentTimelineTriggerRef.current?.contains(event.target)) return
      setAgentTimelineOpen(false)
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (nativeModalOwnsShortcuts()) return
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopImmediatePropagation()
      setAgentTimelineOpen(false)
      agentTimelineTriggerRef.current?.focus()
    }
    document.addEventListener('pointerdown', handlePointerDown, true)
    document.addEventListener('keydown', handleKeyDown, true)
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown, true)
      document.removeEventListener('keydown', handleKeyDown, true)
    }
  }, [agentTimelineOpen])
  const [artifactFocusKey, setArtifactFocusKey] = useState<string | null>(null)
  const [reminders, setReminders] = useState<ReadingReminder[]>([])
  const [remindersLoading, setRemindersLoading] = useState(false)
  const saveArtifactFromMessage = useReadingArtifactsStore((s) => s.saveArtifactFromMessage)

  const updateSendAnimation = useCallback((next: SendAnimationState | null) => {
    sendAnimationRef.current = next
    setSendAnimation(next)
  }, [])

  const clearSendAnimation = useCallback(() => {
    if (sendAnimationFrameRef.current !== null) {
      cancelAnimationFrame(sendAnimationFrameRef.current)
      sendAnimationFrameRef.current = null
    }
    if (sendAnimationTimerRef.current !== null) {
      clearTimeout(sendAnimationTimerRef.current)
      sendAnimationTimerRef.current = null
    }
    sendAnimationRef.current = null
    setSendAnimation(null)
  }, [])

  const finishSendAnimation = useCallback((phase: 'arrived' | 'cancelled') => {
    const current = sendAnimationRef.current
    if (!current || current.phase === 'arrived' || current.phase === 'cancelled') return

    if (sendAnimationTimerRef.current !== null) clearTimeout(sendAnimationTimerRef.current)
    const pointRect = phase === 'cancelled' ? sendFlightDotRef.current?.getBoundingClientRect() : null
    const next: SendAnimationState = {
      ...current,
      phase,
      ...(pointRect ? {
        targetLeft: pointRect.left,
        targetTop: pointRect.top,
        targetWidth: pointRect.width,
        targetHeight: pointRect.height,
      } : {}),
    }
    updateSendAnimation(next)
    sendAnimationTimerRef.current = setTimeout(() => {
      if (sendAnimationRef.current?.token === next.token && sendAnimationRef.current.phase === phase) {
        clearSendAnimation()
      }
    }, phase === 'arrived' ? SEND_ANIMATION_REVEAL_MS : SEND_ANIMATION_FADE_MS)
  }, [clearSendAnimation, updateSendAnimation])

  const syncSendAnimationTarget = useCallback(() => {
    const current = sendAnimationRef.current
    if (!current || current.phase !== 'flying' || !current.messageKey) return false
    const measured = getVisibleSendBubble(chatContainerRef.current, current.messageKey)
    if (!measured) {
      clearSendAnimation()
      return true
    }
    const { rect } = measured
    const changed = Math.abs(rect.left - current.targetLeft) > 0.5
      || Math.abs(rect.top - current.targetTop) > 0.5
      || Math.abs(rect.width - current.targetWidth) > 0.5
      || Math.abs(rect.height - current.targetHeight) > 0.5
    if (changed) {
      updateSendAnimation({
        ...current,
        targetLeft: rect.left,
        targetTop: rect.top,
        targetWidth: rect.width,
        targetHeight: rect.height,
      })
    }
    return changed
  }, [clearSendAnimation, updateSendAnimation])

  useEffect(() => {
    if (panelView !== 'chat' || !shouldScrollAfterReturnRef.current) return
    shouldScrollAfterReturnRef.current = false
    returnToChatScrollFrameRef.current = requestAnimationFrame(() => {
      returnToChatScrollFrameRef.current = null
      const container = chatContainerRef.current
      if (!container) return
      programmaticScrollUntilRef.current = Date.now() + 120
      container.scrollTo({ top: container.scrollHeight })
    })
    return () => {
      if (returnToChatScrollFrameRef.current !== null) {
        cancelAnimationFrame(returnToChatScrollFrameRef.current)
        returnToChatScrollFrameRef.current = null
      }
    }
  }, [panelView])

  const refreshReminders = useCallback(async () => {
    setRemindersLoading(true)
    try {
      setReminders(await loadReadingRemindersCommand())
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '加载提醒失败')
    } finally {
      setRemindersLoading(false)
    }
  }, [])

  useEffect(() => {
    if (databaseEnabled && panelView === 'reminders' && READING_REMINDER_FEATURE_AVAILABLE) void refreshReminders()
  }, [databaseEnabled, panelView, refreshReminders])

  useEffect(() => {
    if (!databaseEnabled && panelView !== 'chat') setPanelView('chat')
  }, [databaseEnabled, panelView])

  useEffect(() => {
    const applyNavigation = (navigation: { mode: 'open' | 'toggle'; view: AiPanelView; artifactKey?: string; focusInput?: boolean }) => {
      if (navigation.view === 'artifacts' && !databaseEnabled) return
      if (navigation.mode === 'open') {
        setPanelView(navigation.view)
        if (navigation.view === 'chat' && navigation.focusInput) setInputFocusRequest((request) => request + 1)
        if (navigation.view === 'artifacts' && navigation.artifactKey) setArtifactFocusKey(navigation.artifactKey)
      } else if (panelView === navigation.view) {
        useAppStore.getState().closeAiPanel()
      } else {
        setPanelView(navigation.view)
        if (navigation.view === 'artifacts' && navigation.artifactKey) setArtifactFocusKey(navigation.artifactKey)
      }
    }
    const handleNavigation = (fallback: { mode: 'open' | 'toggle'; view: AiPanelView }) => {
      applyNavigation(consumePendingPanelNavigation() ?? fallback)
    }
    const handleOpenAiChat = () => handleNavigation({ mode: 'open', view: 'chat' })
    const handleToggleAiChat = () => handleNavigation({ mode: 'toggle', view: 'chat' })
    const handleOpenReadingArtifacts = () => handleNavigation({ mode: 'open', view: 'artifacts' })
    const handleOpenReadingReminders = () => handleNavigation({ mode: 'open', view: 'reminders' })
    const handleToggleReadingArtifacts = () => handleNavigation({ mode: 'toggle', view: 'artifacts' })
    const handleToggleReadingReminders = () => handleNavigation({ mode: 'toggle', view: 'reminders' })
    const pendingNavigation = consumePendingPanelNavigation()
    if (pendingNavigation) applyNavigation(pendingNavigation)
    window.addEventListener(OPEN_AI_CHAT_EVENT, handleOpenAiChat)
    window.addEventListener(TOGGLE_AI_CHAT_EVENT, handleToggleAiChat)
    window.addEventListener(OPEN_READING_ARTIFACTS_EVENT, handleOpenReadingArtifacts)
    window.addEventListener(OPEN_READING_REMINDERS_EVENT, handleOpenReadingReminders)
    window.addEventListener(TOGGLE_READING_ARTIFACTS_EVENT, handleToggleReadingArtifacts)
    window.addEventListener(TOGGLE_READING_REMINDERS_EVENT, handleToggleReadingReminders)
    return () => {
      window.removeEventListener(OPEN_AI_CHAT_EVENT, handleOpenAiChat)
      window.removeEventListener(TOGGLE_AI_CHAT_EVENT, handleToggleAiChat)
      window.removeEventListener(OPEN_READING_ARTIFACTS_EVENT, handleOpenReadingArtifacts)
      window.removeEventListener(OPEN_READING_REMINDERS_EVENT, handleOpenReadingReminders)
      window.removeEventListener(TOGGLE_READING_ARTIFACTS_EVENT, handleToggleReadingArtifacts)
      window.removeEventListener(TOGGLE_READING_REMINDERS_EVENT, handleToggleReadingReminders)
    }
  }, [databaseEnabled, panelView])

  const handleCancelReminder = useCallback(async (id: string) => {
    try {
      await cancelReadingReminder(id)
      await refreshReminders()
      toast.success('提醒已取消')
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '取消提醒失败')
    }
  }, [refreshReminders])

  const handleRetryReminder = useCallback(async (id: string) => {
    try {
      await retryReadingReminder(id)
      await refreshReminders()
      toast.success('提醒已重新安排')
    } catch (error) {
      await refreshReminders()
      toast.error(error instanceof Error ? error.message : '重试提醒失败')
    }
  }, [refreshReminders])

  const handleEditReminder = useCallback(async (id: string, dueAtUtc: number, timezone: string) => {
    try {
      await editReadingReminderTime(id, dueAtUtc, timezone)
      await refreshReminders()
      toast.success('提醒时间已更新')
    } catch (error) {
      await refreshReminders()
      toast.error(error instanceof Error ? error.message : '修改提醒失败')
      throw error
    }
  }, [refreshReminders])

  const handleDeleteReminder = useCallback(async (id: string) => {
    try {
      await deleteReadingReminder(id)
      await refreshReminders()
      toast.success('提醒已删除')
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '删除提醒失败')
    }
  }, [refreshReminders])

  // 检测是否在底部（距离底部 50px 以内视为底部）
  const isAtBottom = useCallback(() => {
    const el = chatContainerRef.current
    if (!el) return true
    return el.scrollHeight - el.scrollTop - el.clientHeight < 50
  }, [])

  useEffect(() => {
    streamingRef.current = streaming
  }, [streaming])

  useLayoutEffect(() => {
    const container = chatContainerRef.current
    if (!container) return
    autoFollowRef.current = true
    streamScrollInterruptedRef.current = false
    streamingMessageIdRef.current = null
    compactReplyAnchoredRef.current = false
    waitingForReplyRef.current = false
    const fullscreen = useAppStore.getState().isFullscreen
    const resumedAnchor = fullscreenChatScrollAnchor
    if (resumedAnchor && resumedAnchor.sessionId !== currentSessionId) fullscreenChatScrollAnchor = null
    if (resumedAnchor?.sessionId === currentSessionId) {
      const message = Array.from(container.querySelectorAll<HTMLElement>('[data-chat-message-id]'))
        .find((element) => element.dataset.chatMessageId === resumedAnchor.messageId)
      autoFollowRef.current = false
      streamScrollInterruptedRef.current = true
      programmaticScrollUntilRef.current = Date.now() + 120
      const viewportTop = container.getBoundingClientRect().top + (fullscreen ? COMPACT_REPLY_TOP_INSET_PX : 0)
      container.scrollTop = message
        ? container.scrollTop + message.getBoundingClientRect().top - viewportTop - resumedAnchor.offset
        : resumedAnchor.scrollTop
    }

    return () => {
      if (fullscreen === useAppStore.getState().isFullscreen || autoFollowRef.current
        || !container.classList.contains('gm-ai-chat-viewport')) return
      const viewportTop = container.getBoundingClientRect().top + (fullscreen ? COMPACT_REPLY_TOP_INSET_PX : 0)
      const message = Array.from(container.querySelectorAll<HTMLElement>('[data-chat-message-id]'))
        .find((element) => element.getBoundingClientRect().bottom > viewportTop)
      fullscreenChatScrollAnchor = {
        sessionId: currentSessionId,
        messageId: message?.dataset.chatMessageId,
        offset: message ? message.getBoundingClientRect().top - viewportTop : 0,
        scrollTop: container.scrollTop,
      }
    }
  }, [currentSessionId])

  // 监听用户手动滚动：滚到底部恢复跟随，滚离底部关闭跟随
  useEffect(() => {
    const el = chatContainerRef.current
    if (!el) return
    const stopStreamingFollow = () => {
      if (sendAnimationRef.current
        && (sendAnimationRef.current.phase !== 'waiting' || Date.now() >= programmaticScrollUntilRef.current)) {
        finishSendAnimation('cancelled')
      }
      if (!streamingRef.current && scrollFrameRef.current === null && !streamingMessageIdRef.current) return
      autoFollowRef.current = false
      streamScrollInterruptedRef.current = true
      if (scrollFrameRef.current !== null) {
        cancelAnimationFrame(scrollFrameRef.current)
        scrollFrameRef.current = null
      }
    }
    const handleScroll = () => {
      if (sendAnimationRef.current && Date.now() >= programmaticScrollUntilRef.current) {
        finishSendAnimation('cancelled')
      } else if (sendAnimationRef.current?.phase === 'flying') {
        syncSendAnimationTarget()
      }
      if (Date.now() < programmaticScrollUntilRef.current) return
      autoFollowRef.current = isAtBottom()
      if (autoFollowRef.current) {
        fullscreenChatScrollAnchor = null
        streamScrollInterruptedRef.current = false
      }
    }
    el.addEventListener('wheel', stopStreamingFollow, { passive: true })
    el.addEventListener('touchstart', stopStreamingFollow, { passive: true })
    el.addEventListener('pointerdown', stopStreamingFollow, { passive: true })
    el.addEventListener('scroll', handleScroll, { passive: true })
    return () => {
      el.removeEventListener('wheel', stopStreamingFollow)
      el.removeEventListener('touchstart', stopStreamingFollow)
      el.removeEventListener('pointerdown', stopStreamingFollow)
      el.removeEventListener('scroll', handleScroll)
    }
  }, [finishSendAnimation, isAtBottom, syncSendAnimationTarget])

  useEffect(() => {
    const container = chatContainerRef.current
    if (!container || typeof ResizeObserver === 'undefined') return
    const composer = container.parentElement?.querySelector<HTMLElement>('[data-ai-prompt-composer]')
    // Observe the natural row height; pinning a streaming peak leaves empty space
    // when long source, or another pending preview, resolves to a smaller figure.
    const observer = new ResizeObserver((entries) => {
      if (entries.some((entry) => entry.target === container || entry.target === composer)) {
        if (composer) setCompactComposerHeight(composer.getBoundingClientRect().height)
        setChatViewportVersion((version) => version + 1)
      }
      if (reply && entries.some((entry) => entry.target === reply)) scheduleChatScrollRef.current?.()
    })
    observer.observe(container)
    if (composer) observer.observe(composer)
    const row = lastRowRef.current
    const reply = row && (row.dataset.chatStreaming === 'true' || row.dataset.chatMessageId === streamingMessageIdRef.current)
      ? row : null
    if (reply) observer.observe(reply)
    return () => observer.disconnect()
  }, [fullscreenDragHandleProps, panelView, streaming, visibleMessages.length, latestMessageId, currentSessionId])

  // Keep a single frame, but read the newest committed message and viewport.
  const scheduleScroll = useCallback(() => {
    if (!autoFollowRef.current || streamScrollInterruptedRef.current || scrollFrameRef.current !== null) return
    let ran = false
    const id = requestAnimationFrame(() => {
      ran = true
      scrollFrameRef.current = null
      if (autoFollowRef.current && !streamScrollInterruptedRef.current) scrollActionRef.current?.()
    })
    if (!ran) scrollFrameRef.current = id
  }, [])

  useLayoutEffect(() => {
    scheduleChatScrollRef.current = scheduleScroll
    return () => {
      scheduleChatScrollRef.current = null
      if (scrollFrameRef.current !== null) cancelAnimationFrame(scrollFrameRef.current)
      scrollFrameRef.current = null
    }
  }, [scheduleScroll])

  useLayoutEffect(() => {
    const lastMessage = visibleMessages[visibleMessages.length - 1]
    const lastMessageKey = lastMessage
      ? lastMessage.id || `${lastMessage.role}-${lastMessage.sessionId || 'live'}-${lastMessage.timestamp || visibleMessages.length - 1}`
      : null
    const isAssistantStreaming = Boolean(streaming && lastMessage?.role === 'assistant' && lastMessageKey)
    // Register the row before the first RAF. Fast streams can complete in the
    // same frame, while their visible tail continues growing under ResizeObserver.
    const finishing = waitingForReplyRef.current && streamedMessageId === lastMessageKey && lastMessageKey !== null
    if (streamingMessageIdRef.current !== lastMessageKey) {
      streamingMessageIdRef.current = null
      streamingReplyBottomRef.current = null
      compactReplyAnchoredRef.current = false
    }
    if (isAssistantStreaming || finishing) {
      streamingMessageIdRef.current = lastMessageKey
      waitingForReplyRef.current = false
    }
    scrollActionRef.current = () => {
      const container = chatContainerRef.current
      if (!container || panelView !== 'chat') return
      if (!streamingMessageIdRef.current) {
        if (streaming && waitingForReplyRef.current) return
        programmaticScrollUntilRef.current = Date.now() + 120
        container.scrollTo({ top: container.scrollHeight })
        return
      }
      const reply = lastRowRef.current
      if (!reply || compactReplyAnchoredRef.current || reply.dataset.chatMessageId !== streamingMessageIdRef.current) return
      const rect = reply.getBoundingClientRect()
      const previousBottom = streamingReplyBottomRef.current
      streamingReplyBottomRef.current = rect.bottom
      if (!isAssistantStreaming && previousBottom !== null && rect.bottom <= previousBottom) return

      const containerTop = container.getBoundingClientRect().top + container.clientTop
      const viewportTop = containerTop + (fullscreenDragHandleProps ? COMPACT_REPLY_TOP_INSET_PX : 0)
      const viewportBottom = containerTop + container.clientHeight - compactComposerHeight
      const available = Math.max(0, rect.top - viewportTop)
      const distance = Math.min(available, Math.max(0, rect.bottom + REPLY_BOTTOM_GAP_PX - viewportBottom))
      if (distance > 0) {
        programmaticScrollUntilRef.current = Date.now() + 120
        container.scrollTo({ top: container.scrollTop + distance })
      }
      if (available <= distance + 0.5) compactReplyAnchoredRef.current = true
    }
    return () => { scrollActionRef.current = null }
  }, [visibleMessages, streaming, fullscreenDragHandleProps, compactComposerHeight, panelView, streamedMessageId, currentSessionId])

  useLayoutEffect(() => {
    scheduleScroll()
  }, [visibleMessages, streaming, fullscreenDragHandleProps, chatViewportVersion, compactComposerHeight, scheduleScroll, currentSessionId])

  // 发送后的自动滚动完成后，再测量气泡并启动形变。
  useEffect(() => {
    const current = sendAnimationRef.current
    if (!current || current.phase !== 'waiting') return
    if (!latestUserKey || latestUserKey === current.previousUserKey) return
    if (panelView !== 'chat') {
      clearSendAnimation()
      return
    }

    const messageKey = latestUserKey
    const token = current.token

    if (sendAnimationFrameRef.current !== null) cancelAnimationFrame(sendAnimationFrameRef.current)
    let retries = 2
    const launch = () => {
      sendAnimationFrameRef.current = null
      if (sendAnimationRef.current?.token !== token || sendAnimationRef.current.phase !== 'waiting') return
      const measured = getVisibleSendBubble(chatContainerRef.current, messageKey)
      if (!measured) {
        if (retries-- > 0) {
          sendAnimationFrameRef.current = requestAnimationFrame(launch)
          return
        }
        clearSendAnimation()
        return
      }
      const { target, rect: targetRect } = measured

      animatedSendMessageKeysRef.current.add(messageKey)
      updateSendAnimation({
        ...current,
        phase: 'flying',
        messageKey,
        targetLeft: targetRect.left,
        targetTop: targetRect.top,
        targetWidth: targetRect.width,
        targetHeight: targetRect.height,
        bubbleColor: getComputedStyle(target).backgroundColor || 'var(--gm-user-bubble-bg)',
      })
      if (sendAnimationTimerRef.current !== null) clearTimeout(sendAnimationTimerRef.current)
      sendAnimationTimerRef.current = setTimeout(() => {
        if (sendAnimationRef.current?.token === token && sendAnimationRef.current.phase === 'flying') {
          if (syncSendAnimationTarget()) {
            sendAnimationTimerRef.current = setTimeout(() => {
              if (sendAnimationRef.current?.token === token && sendAnimationRef.current.phase === 'flying') {
                finishSendAnimation('cancelled')
              }
            }, SEND_ANIMATION_FADE_MS)
          } else {
            finishSendAnimation('arrived')
          }
        }
      }, SEND_ANIMATION_DURATION_MS + SEND_ANIMATION_FADE_MS)
    }
    sendAnimationFrameRef.current = requestAnimationFrame(launch)

    return () => {
      if (sendAnimationFrameRef.current !== null) {
        cancelAnimationFrame(sendAnimationFrameRef.current)
        sendAnimationFrameRef.current = null
      }
    }
  }, [clearSendAnimation, finishSendAnimation, panelView, syncSendAnimationTarget, updateSendAnimation, latestUserKey, sendAnimation?.token])

  useEffect(() => {
    if (sendAnimationRef.current?.phase !== 'flying') return
    const frame = requestAnimationFrame(syncSendAnimationTarget)
    return () => cancelAnimationFrame(frame)
  }, [syncSendAnimationTarget, chatViewportVersion, compactComposerHeight, latestMessageId])

  useLayoutEffect(() => {
    if (sendAnimationRef.current && (!aiPanelOpen || latestTimelineType === 'cancelled')) clearSendAnimation()
  }, [aiPanelOpen, latestTimelineType, clearSendAnimation])

  useLayoutEffect(() => {
    if (sendAnimationRef.current && (panelView !== 'chat' || !sendMessageAnimationEnabled
      || sendAnimationRef.current.sessionId !== currentSessionId || error)) clearSendAnimation()
  }, [clearSendAnimation, panelView, sendMessageAnimationEnabled, currentSessionId, error])

  useEffect(() => {
    const media = window.matchMedia('(prefers-reduced-motion: reduce)')
    const skip = () => {
      if (sendAnimationRef.current && (document.hidden || media.matches)) clearSendAnimation()
    }
    document.addEventListener('visibilitychange', skip)
    media.addEventListener?.('change', skip)
    return () => {
      document.removeEventListener('visibilitychange', skip)
      media.removeEventListener?.('change', skip)
    }
  }, [clearSendAnimation])

  useEffect(() => () => {
    if (sendAnimationFrameRef.current !== null) cancelAnimationFrame(sendAnimationFrameRef.current)
    if (sendAnimationTimerRef.current !== null) clearTimeout(sendAnimationTimerRef.current)
    sendAnimationRef.current = null
  }, [])

  const handleSend = useCallback((source?: HTMLElement) => {
    const chatState = useChatStore.getState()
    const currentDraft = chatState.draftInput
    const currentContextTags = chatState.contextTags
    if ((!currentDraft.trim() && currentContextTags.length === 0) || chatState.streaming) return
    if (sendAnimationRef.current) clearSendAnimation()
    if (source && !document.hidden && sendMessageAnimationEnabled && !prefersReducedMotion()) {
      const sourceRect = source.getBoundingClientRect()
      const sourceX = sourceRect.left + sourceRect.width / 2
      const sourceY = sourceRect.top + sourceRect.height / 2
      const buttonColor = getComputedStyle(source).backgroundColor
      const token = ++sendAnimationTokenRef.current
      updateSendAnimation({
        token,
        phase: 'waiting',
        previousUserKey: latestUserKey,
        sessionId: chatState.currentSessionId,
        messageKey: null,
        sourceX,
        sourceY,
        sourceColor: buttonColor === 'transparent' || buttonColor === 'rgba(0, 0, 0, 0)'
          ? getComputedStyle(document.documentElement).getPropertyValue('--gm-primary').trim()
          : buttonColor,
        targetLeft: sourceX - SEND_ANIMATION_POINT_SIZE / 2,
        targetTop: sourceY - SEND_ANIMATION_POINT_SIZE / 2,
        targetWidth: SEND_ANIMATION_POINT_SIZE,
        targetHeight: SEND_ANIMATION_POINT_SIZE,
        bubbleColor: 'var(--gm-user-bubble-bg)',
      })
      if (sendAnimationTimerRef.current !== null) clearTimeout(sendAnimationTimerRef.current)
      sendAnimationTimerRef.current = setTimeout(() => {
        if (sendAnimationRef.current?.token === token && sendAnimationRef.current.phase === 'waiting') {
          clearSendAnimation()
        }
      }, 1000)
    }
    fullscreenChatScrollAnchor = null
    autoFollowRef.current = true
    streamScrollInterruptedRef.current = false
    waitingForReplyRef.current = true
    streamingMessageIdRef.current = null
    streamingReplyBottomRef.current = null
    compactReplyAnchoredRef.current = false
    sendMessage(currentDraft, undefined, currentContextTags.length > 0 ? currentContextTags : undefined, undefined, reasoningMode)
    setDraftInput('')
    chatState.clearContextTags()
    // 重置深度思考开关
    setReasoningMode('off')
    setResetManualToggle((prev) => prev + 1)
  }, [clearSendAnimation, reasoningMode, sendMessage, sendMessageAnimationEnabled, setDraftInput, updateSendAnimation, latestUserKey])

  useEffect(() => {
    const handleShortcutSubmit = () => {
      clearPendingAiShortcut()
      if (panelView !== 'chat') flushSync(() => setPanelView('chat'))
      handleSend()
    }
    window.addEventListener(AI_SHORTCUT_SUBMIT_EVENT, handleShortcutSubmit)
    return () => window.removeEventListener(AI_SHORTCUT_SUBMIT_EVENT, handleShortcutSubmit)
  }, [handleSend, panelView])

  // 挂载时检查是否有待发送的快捷提问（解决首次使用时事件监听器未注册的问题）
  useEffect(() => {
    if (hasPendingAiShortcut()) {
      // 延迟发送，确保事件监听器已注册
      const timer = window.setTimeout(() => {
        if (hasPendingAiShortcut()) window.dispatchEvent(new Event(AI_SHORTCUT_SUBMIT_EVENT))
      }, 100)
      return () => window.clearTimeout(timer)
    }
  }, [])

  const handleRetry = () => {
    // Find the last user message and resend it
    for (let i = visibleMessages.length - 1; i >= 0; i--) {
      if (visibleMessages[i].role === 'user') {
        // Remove the last assistant message (the failed one)
        useChatStore.getState().removeLastMessage()
        useChatStore.getState().setError(null)
        sendMessage(visibleMessages[i].content)
        return
      }
    }
  }

  useLayoutEffect(() => {
    const anchor = historyAnchorRef.current
    const container = chatContainerRef.current
    if (!anchor || !container) return
    if (panelView !== 'chat' || !anchor.element.isConnected) {
      historyAnchorRef.current = null
    } else if (visibleMessages[0]?.id !== anchor.firstId) {
      container.scrollTop += anchor.element.getBoundingClientRect().top - anchor.top
      historyAnchorRef.current = null
    } else if (!loadingHistory) {
      historyAnchorRef.current = null
    }
  }, [visibleMessages, panelView, loadingHistory])

  const handleLoadHistory = useCallback(async () => {
    if (!databaseEnabled || !hasMoreHistory || historyRequestRef.current) return
    historyAutoLoadRef.current = true
    historyRequestRef.current = true
    const container = chatContainerRef.current
    const anchor = container && Array.from(container.querySelectorAll<HTMLElement>('[data-chat-message-id]'))
      .find((element) => element.getBoundingClientRect().bottom > container.getBoundingClientRect().top)
    if (anchor) {
      historyAnchorRef.current = { element: anchor, top: anchor.getBoundingClientRect().top, firstId: visibleMessagesRef.current[0]?.id }
      autoFollowRef.current = false
      if (scrollFrameRef.current !== null) {
        cancelAnimationFrame(scrollFrameRef.current)
        scrollFrameRef.current = null
      }
    }
    setLoadingHistory(true)
    try {
      await loadMoreHistory()
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '历史记录加载失败，请重试')
    } finally {
      historyRequestRef.current = false
      setLoadingHistory(false)
    }
  }, [databaseEnabled, hasMoreHistory, loadMoreHistory])

  useEffect(() => {
    const container = chatContainerRef.current
    if (!container || panelView !== 'chat') return
    let previousTop = container.scrollTop
    const handleScroll = () => {
      const top = container.scrollTop
      const upwards = top < previousTop
      previousTop = top
      const anchor = historyAnchorRef.current
      if (anchor) anchor.top = anchor.element.getBoundingClientRect().top
      if (upwards && top <= 120 && historyAutoLoadRef.current
        && Date.now() >= programmaticScrollUntilRef.current) {
        void handleLoadHistory()
      }
    }
    container.addEventListener('scroll', handleScroll, { passive: true })
    return () => container.removeEventListener('scroll', handleScroll)
  }, [panelView, handleLoadHistory])

  const handleOpenRagSource = useCallback(async (source: Pick<RagSource, 'filePath' | 'startLine' | 'endLine'>) => {
    try {
      const editorState = useEditorStore.getState()
      const existing = editorState.tabs.find((tab) => isSameFilePath(tab.filePath, source.filePath))
      let tabId = existing?.id
      if (!tabId) {
        const content = await readRememberedMarkdownFileForOpen(source.filePath)
        const name = source.filePath.split(/[/\\]/).pop() || source.filePath
        editorState.addTab(source.filePath, name, content)
        tabId = useEditorStore.getState().activeTabId || undefined
      } else {
        editorState.setActiveTab(tabId)
      }
      if (!tabId) return
      editorState.setViewMode('preview')
      editorState.requestReveal(tabId, source.startLine, source.endLine, 'preview')
    } catch (err) {
      toast.error(describeFileOperationError(err, '打开来源失败'))
    }
  }, [])

  const handleOpenArtifactSource = useCallback(async (artifact: ReadingArtifact, documentRef: ReadingArtifactDocumentRef, selectedLocation?: ReadingArtifactLocation) => {
    const location = selectedLocation ?? documentRef.locations[0]
    if (!documentRef.filePath) {
      toast.error('该成果未绑定来源文件')
      return
    }
    const source = getEffectiveReadingArtifactSource(artifact)
    const proof = getReadingArtifactRelinkProjection(artifact)?.proofs.find((entry) =>
      isSameFilePath(entry.filePath, documentRef.filePath)
      && entry.startLine === location?.startLine && entry.endLine === location?.endLine)
    const anchorLines = location?.startLine && location?.endLine
      ? { startLine: location.startLine, endLine: location.endLine }
      : null
    // 批注按 Markdown model/source offset 定位；其他类型直接用锚点行号。
    const annotation = artifact.type === 'annotation' && source?.filePath && isSameFilePath(source.filePath, documentRef.filePath)
      && (!selectedLocation || (location?.startOffset !== undefined
        || (location?.startLine === source.startLine && location?.endLine === source.endLine)))
      ? getAnnotationStructuredContent(artifact)
      : null
    try {
      const editorState = useEditorStore.getState()
      const existing = editorState.tabs.find((tab) => isSameFilePath(tab.filePath, documentRef.filePath))
      let tabId = existing?.id
      let content = existing?.content ?? ''
      if (!tabId) {
        content = await readRememberedMarkdownFileForOpen(documentRef.filePath)
        editorState.addTab(documentRef.filePath, documentRef.fileName, content)
        tabId = useEditorStore.getState().activeTabId || undefined
      } else {
        editorState.setActiveTab(tabId)
      }
      if (!tabId) return
      editorState.setViewMode('preview')
      // 批注：用当前文档内容解析定位（基于 Markdown model，不遍历 DOM）
      let revealStart = anchorLines?.startLine
      let revealEnd = anchorLines?.endLine
      if (proof) {
        const verified = resolveRelinkedAiAnchor(content, proof)
        if (!verified) {
          toast.error('原文位置已失效，无法准确定位')
          return
        }
        revealStart = content.slice(0, verified.startOffset).split(/\r\n|\r|\n/).length
        revealEnd = content.slice(0, Math.max(verified.startOffset, verified.endOffset - 1)).split(/\r\n|\r|\n/).length
      } else if (annotation) {
        const position = resolveAnnotationPosition(content, annotation, source)
        if (position) {
          revealStart = position.startLine
          revealEnd = position.endLine
        }
      }
      if (revealStart && revealEnd) {
        editorState.requestReveal(tabId, revealStart, revealEnd, 'preview')
      }
    } catch (err) {
      toast.error(describeFileOperationError(err, '打开来源失败'))
    }
  }, [])

  const handleReturnToChat = useCallback(() => {
    autoFollowRef.current = true
    streamScrollInterruptedRef.current = false
    shouldScrollAfterReturnRef.current = true
    setPanelView('chat')
  }, [])

  const handleSaveAssistantAsMarkdown = useCallback(async (
    content: string,
    sources?: ChatMessageSource[],
    question?: string,
  ) => {
    await saveAssistantMessageAsMarkdown(content, sources, question)
  }, [])

  const handleSaveAssistantAsArtifact = useCallback(async (
    type: ReadingArtifactType,
    content: string,
    sources: ChatMessageSource[] | undefined,
    contextMeta: ChatMessageContextMeta | undefined,
    messageId: string | undefined,
    question: string | undefined,
    originalSelections: OriginalSelectionSnapshot[] | undefined,
    referencedSourceIds: SourceReferenceId[] | undefined,
  ) => {
    if (!databaseEnabled) {
      toast.error('阅读成果仅桌面版可用')
      return undefined
    }
    const trimmed = content.trim()
    if (!trimmed) return undefined

    // 批注：必须有本地来源锚点；批注正文为 AI 回答，引用快照取来源标题或行号
    if (type === 'annotation') {
      const localSource = sources?.find((s): s is LocalChatMessageSource => s.kind !== 'web' && s.kind !== 'memory')
      if (!localSource || !localSource.filePath) {
        toast.error('AI 解读需要绑定本地来源，请先选择带文件来源的回答')
        return
      }
      const quote = localSource.heading
        || formatSourceHeading(localSource)
        || `${localSource.fileName} L${localSource.startLine}-${localSource.endLine}`
      const structured: AnnotationStructuredContent = { quote, note: trimmed }
      const title = quote.length > 40 ? `${quote.slice(0, 40)}…` : quote
      try {
        const saved = await saveArtifactFromMessage({
          type,
          title,
          content: trimmed,
          sources,
          contextScope: contextMeta?.readingScope,
          messageId,
          question,
          structuredContent: structured,
          originalSelections,
          referencedSourceIds,
        })
        if (saved) {
          toast.success('已保存为 AI 解读')
          return saved
        } else {
          toast.error('保存 AI 解读失败')
          return undefined
        }
      } catch (err) {
        toast.error(err instanceof Error ? err.message : '保存 AI 解读失败')
        return undefined
      }
    }

    const title = deriveArtifactTitle(type, trimmed)
    try {
      const saved = await saveArtifactFromMessage({
        type,
        title,
        content: trimmed,
        sources,
        contextScope: contextMeta?.readingScope,
        messageId,
        question,
        originalSelections,
        referencedSourceIds,
      })
      if (saved) {
        toast.success(`已保存为${ARTIFACT_TYPE_LABELS[type]}`)
        return saved
      } else {
        toast.error('保存阅读成果失败')
        return undefined
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '保存阅读成果失败')
      return undefined
    }
  }, [databaseEnabled, saveArtifactFromMessage])

  useDebugBridgeCommands(((typeof __GUANMO_DEBUG_BRIDGE_RELEASE_TEST__ === 'boolean' && __GUANMO_DEBUG_BRIDGE_RELEASE_TEST__)
    || (import.meta.env.DEV && import.meta.env.VITE_GUANMO_DEBUG_BRIDGE === '1')) ? {
    'ai.context.selection': (args) => {
      if (!isRecord(args) || typeof args.tabId !== 'string'
        || typeof args.from !== 'number' || !Number.isInteger(args.from)
        || typeof args.to !== 'number' || !Number.isInteger(args.to)) {
        throw debugBridgeError('invalid_selection', 'tabId, from and to are required')
      }
      const state = useEditorStore.getState()
      const tab = state.tabs.find((item) => item.id === state.activeTabId)
      if (!tab || tab.id !== args.tabId) throw debugBridgeError('document_changed', 'The requested document is no longer active')
      const from = args.from as number
      const to = args.to as number
      if (from < 0 || to <= from || to > tab.content.length) throw debugBridgeError('selection_out_of_range', 'The selection is outside the current document')
      const model = createMarkdownPreviewModel(tab.content)
      const range = buildDocumentRangeInfo(model, from, to)
      const text = getTextForSourceRange(model, from, to)
      if (!range || !text.trim()) throw debugBridgeError('selection_not_visible', 'The selected source range has no visible Markdown text')
      if (typeof args.expectedText === 'string' && args.expectedText !== text) {
        throw debugBridgeError('selection_changed', 'The selected text no longer matches expectedText')
      }
      addSelectionContextTag({
        title: tab.title,
        filePath: tab.filePath,
        text,
        startLine: range.startLine,
        endLine: range.endLine,
        selectionFrom: from,
        selectionTo: to,
      })
      const tag = useChatStore.getState().contextTags.find((item) => item.type === 'selection'
        && item.filePath === (tab.filePath ?? null)
        && item.selectionFrom === from && item.selectionTo === to)
      if (!tag) throw debugBridgeError('context_limit_reached', 'The selection could not be added to the AI context')
      return { tagId: tag.id, title: tag.title, text: tag.content, startLine: tag.startLine, endLine: tag.endLine, selectionFrom: from, selectionTo: to }
    },
    'ai.context.file': (args) => {
      if (!isRecord(args) || typeof args.tabId !== 'string') throw debugBridgeError('invalid_file_context', 'tabId is required')
      const state = useEditorStore.getState()
      const tab = state.tabs.find((item) => item.id === state.activeTabId)
      if (!tab || tab.id !== args.tabId) throw debugBridgeError('document_changed', 'The requested document is no longer active')
      if (!tab.filePath) throw debugBridgeError('file_not_saved', 'Only a saved, open Markdown document can be attached')
      if (args.filePath !== undefined && (typeof args.filePath !== 'string' || !isSameFilePath(args.filePath, tab.filePath))) {
        throw debugBridgeError('file_not_authorized', 'Only the active, already-open document can be attached')
      }
      addFileContextTag({ title: tab.title, filePath: tab.filePath })
      const tag = [...useChatStore.getState().contextTags].reverse().find((item) => item.type === 'file' && isSameFilePath(item.filePath, tab.filePath))
      if (!tag) throw debugBridgeError('context_limit_reached', 'The file could not be added to the AI context')
      return { tagId: tag.id, title: tag.title, filePath: tag.filePath, preview: tag.preview }
    },
    'ai.context.remove': (args) => {
      if (!isRecord(args) || typeof args.tagId !== 'string') throw debugBridgeError('invalid_context_tag', 'tagId is required')
      const state = useChatStore.getState()
      if (!state.contextTags.some((tag) => tag.id === args.tagId)) throw debugBridgeError('context_tag_not_found', 'The context tag does not exist')
      state.removeContextTag(args.tagId)
      return { tagId: args.tagId, remaining: useChatStore.getState().contextTags.length }
    },
    'ai.send': (args) => {
      if (args !== undefined && args !== null && (!isRecord(args) || (args.prompt !== undefined && typeof args.prompt !== 'string'))) {
        throw debugBridgeError('invalid_ai_send', 'prompt must be a string')
      }
      const before = useChatStore.getState()
      if (before.streaming) throw debugBridgeError('ai_busy', 'An AI response is already in progress')
      const prompt = isRecord(args) && typeof args.prompt === 'string' ? args.prompt : undefined
      if (prompt !== undefined) setDraftInput(prompt)
      const current = useChatStore.getState()
      if (!current.draftInput.trim() && current.contextTags.length === 0) throw debugBridgeError('empty_ai_request', 'A prompt or context tag is required')
      const previousIds = new Set(current.messages.map((message) => message.id).filter((id): id is string => Boolean(id)))
      const sessionId = current.currentSessionId
      setPanelView('chat')
      handleSend()
      const sent = useChatStore.getState()
      const user = [...sent.messages].reverse().find((message) => message.role === 'user' && message.id && !previousIds.has(message.id))
      if (!user?.id) throw debugBridgeError('ai_send_not_accepted', 'The production send handler did not accept the request')
      const assistant = sent.messages.find((message) => message.parentId === user.id && message.role === 'assistant')
      debugAiRequestRef.current = { userMessageId: user.id, sessionId, cancelled: false }
      return {
        status: 'sent',
        userMessageId: user.id,
        assistantMessageId: assistant?.id,
        sessionId,
        promptLength: current.draftInput.length,
        contextTagCount: current.contextTags.length,
        remainingContextTags: sent.contextTags.length,
      }
    },
    'ai.cancel': (args) => {
      if (!isRecord(args) || typeof args.userMessageId !== 'string') throw debugBridgeError('invalid_ai_cancel', 'userMessageId is required')
      const request = debugAiRequestRef.current
      if (!request || request.userMessageId !== args.userMessageId) throw debugBridgeError('ai_request_not_owned', 'The request was not started through this Debug Bridge session')
      const state = useChatStore.getState()
      const latestUser = [...state.messages].reverse().find((message) => message.role === 'user')
      if (!state.streaming || state.currentSessionId !== request.sessionId || latestUser?.id !== request.userMessageId) {
        return { cancelled: false, status: 'already_finished', userMessageId: request.userMessageId }
      }
      request.cancelled = true
      cancelStream()
      return { cancelled: true, userMessageId: request.userMessageId }
    },
    'ai.wait': async (args) => {
      if (!isRecord(args) || typeof args.userMessageId !== 'string') throw debugBridgeError('invalid_ai_wait', 'userMessageId is required')
      const request = debugAiRequestRef.current
      const state = useChatStore.getState()
      const user = state.messages.find((message) => message.id === args.userMessageId && message.role === 'user')
      if (!user) throw debugBridgeError('ai_message_not_found', 'The requested user message is not available in this session')
      const sessionId = request?.userMessageId === args.userMessageId ? request.sessionId : state.currentSessionId
      const timeoutMs = Number.isInteger(args.timeoutMs) ? Math.min(Math.max(args.timeoutMs as number, 100), 180_000) : 90_000
      const outcome = await waitForDebugAiOutcome(
        args.userMessageId,
        sessionId,
        timeoutMs,
        () => {
          const current = debugAiRequestRef.current
          return current !== null && current.userMessageId === args.userMessageId && current.cancelled
        },
      )
      if (outcome.status !== 'completed') {
        return {
          status: outcome.status,
          userMessageId: args.userMessageId,
          sessionId,
          error: outcome.status === 'failed' ? outcome.error : undefined,
          assistantMessageId: outcome.assistant?.id,
        }
      }

      let persisted = false
      let persistenceError: string | undefined
      try {
        await useChatStore.getState().saveCurrentSession()
        const rows = await loadConversationMessages(sessionId)
        persisted = rows.some((row) => row.id === outcome.user.id && row.role === 'user')
          && rows.some((row) => row.id === outcome.assistant.id && row.role === 'assistant' && row.parent_id === outcome.user.id)
      } catch (error) {
        persistenceError = error instanceof Error ? error.message : 'Chat persistence check failed'
      }
      const answer = debugText(outcome.assistant.content)
      return {
        status: 'completed',
        userMessageId: outcome.user.id,
        assistantMessageId: outcome.assistant.id,
        sessionId,
        answer: answer.text,
        answerTruncated: answer.truncated,
        sources: outcome.assistant.sources?.slice(0, 20) ?? [],
        persisted,
        persistenceError,
      }
    },
    'reading.artifacts.list': async (args) => {
      const options = isRecord(args) ? args : {}
      const limit = Number.isInteger(options.limit) ? Math.min(Math.max(options.limit as number, 1), 50) : 20
      const offset = Number.isInteger(options.offset) ? Math.max(options.offset as number, 0) : 0
      const types = Array.isArray(options.types)
        ? options.types.filter((type): type is string => typeof type === 'string' && DEBUG_ARTIFACT_TYPES.includes(type))
        : DEBUG_ARTIFACT_TYPES
      const page = await loadReadingArtifactItemsPageCommand({
        view: 'recent',
        independent: false,
        types,
        query: typeof options.query === 'string' ? options.query.slice(0, 200) : undefined,
        sort: options.sort === 'source' ? 'source' : 'time',
        limit,
        offset,
      })
      return {
        total: page.total,
        hasMore: page.hasMore,
        items: page.items.map((item) => {
          const content = debugText(item.content, 3_000)
          return {
            key: item.key,
            id: item.id,
            backing: item.backing,
            source: item.source,
            type: item.type,
            title: item.title,
            documentRefs: item.documentRefs,
            conversationId: item.conversationId,
            createdAt: item.createdAt,
            updatedAt: item.updatedAt,
            content: content.text,
            contentTruncated: content.truncated,
          }
        }),
      }
    },
    'reading.artifacts.get': async (args) => {
      if (!isRecord(args) || typeof args.key !== 'string') throw debugBridgeError('invalid_artifact_key', 'key is required')
      const detail = await loadReadingArtifactItemByKeyCommand(args.key)
      if (!detail) throw debugBridgeError('reading_artifact_not_found', 'The requested reading result does not exist')
      const itemContent = debugText(detail.item.content, 12_000)
      const artifactContent = debugText(detail.artifact?.content, 12_000)
      return {
        item: { ...detail.item, content: itemContent.text, contentTruncated: itemContent.truncated },
        artifact: detail.artifact ? { ...detail.artifact, content: artifactContent.text, contentTruncated: artifactContent.truncated } : undefined,
      }
    },
    'reading.artifacts.save': async (args) => {
      if (!isRecord(args) || typeof args.messageId !== 'string'
        || !['summary', 'question_set', 'annotation', 'note'].includes(String(args.type))) {
        throw debugBridgeError('invalid_artifact_save', 'messageId and a supported reading result type are required')
      }
      const messages = useChatStore.getState().messages
      const message = messages.find((item) => item.id === args.messageId && item.role === 'assistant')
      if (!message || !message.content.trim() || useChatStore.getState().streaming) {
        throw debugBridgeError('assistant_message_not_ready', 'A completed assistant message is required')
      }
      const parent = messages.find((item) => item.id === message.parentId && item.role === 'user')
      const saved = await handleSaveAssistantAsArtifact(
        args.type as ReadingArtifactType,
        message.content,
        message.sources,
        message.contextMeta,
        message.id,
        parent?.displayContent ?? parent?.content,
        parent ? buildOriginalSelections(parent.tags) : undefined,
        message.referencedSourceIds,
      )
      if (!saved) throw debugBridgeError('artifact_save_failed', 'The assistant message could not be saved as a reading result')
      return saved
    },
    'reading.artifacts.delete': async (args) => {
      if (!isRecord(args) || typeof args.id !== 'string') throw debugBridgeError('invalid_artifact_id', 'id is required')
      await useReadingArtifactsStore.getState().deleteArtifact(args.id)
      const item = await loadReadingArtifactItemByKeyCommand(`ai:${args.id}`)
      if (item) throw debugBridgeError('artifact_delete_unconfirmed', 'The reading result is still present after deletion')
      return { id: args.id, deleted: true }
    },
    'reading.source.navigate': async (args) => {
      if (!isRecord(args) || typeof args.key !== 'string') throw debugBridgeError('invalid_reading_source', 'key is required')
      if (args.key.startsWith('mark:')) {
        const markId = args.key.slice('mark:'.length)
        if (!markId) throw debugBridgeError('invalid_reading_source', 'A reading mark ID is required')
        const mark = await getReadingMarkById(markId)
        const opened = await navigateToReadingMark(markId)
        if (!opened) throw debugBridgeError('reading_source_not_opened', 'The reading mark source could not be opened')
        return waitForDebugCondition(() => {
          const state = useEditorStore.getState()
          const tab = state.tabs.find((item) => item.filePath && isSameFilePath(item.filePath, mark.documentPath))
          return tab && state.activeTabId === tab.id && state.viewMode === 'preview'
            ? { tabId: tab.id, filePath: tab.filePath, viewMode: state.viewMode }
            : null
        }, 'reading_source_not_ready')
      }
      if (!args.key.startsWith('ai:')) throw debugBridgeError('invalid_reading_source', 'Unsupported reading result key')
      const detail = await loadReadingArtifactItemByKeyCommand(args.key)
      if (!detail?.artifact) throw debugBridgeError('reading_artifact_not_found', 'The requested AI reading result does not exist')
      const documentRef = detail.item.documentRefs.find((reference) => reference.filePath)
      if (!documentRef) throw debugBridgeError('reading_source_missing', 'The reading result has no local source file')
      await handleOpenArtifactSource(detail.artifact, documentRef, documentRef.locations[0])
      return waitForDebugCondition(() => {
        const state = useEditorStore.getState()
        const tab = state.tabs.find((item) => item.filePath && isSameFilePath(item.filePath, documentRef.filePath))
        return tab && state.activeTabId === tab.id && state.viewMode === 'preview'
          ? { tabId: tab.id, filePath: tab.filePath, viewMode: state.viewMode }
          : null
      }, 'reading_source_not_ready')
    },
  } : undefined)

  const [dailyReviewOpen, setDailyReviewOpen] = useState(false)

  // Empty fixed-size proxy: animate transforms instead of relaying out a
  // left/top/width/height rectangle during every frame of the spring.
  const dot = SEND_ANIMATION_POINT_SIZE
  const flightTransform = (x: number, y: number, width = dot, height = dot) =>
    `translate3d(${x}px, ${y}px, 0) scale(${width / dot}, ${height / dot})`

  return (
    <div
      ref={dropZoneRef}
      data-ai-drop-zone=""
      className="gm-instant-color h-full min-h-0 flex flex-col relative"
      style={{
        '--gm-ai-chat-font-size': `${assistantFontSize}px`,
        '--gm-ai-chat-meta-font-size': `calc(${assistantFontSize}px - 2px)`,
      } as CSSProperties}
    >
      {dailyReviewOpen && <Suspense fallback={null}><DailyReviewDialog onClose={() => setDailyReviewOpen(false)} /></Suspense>}
      {fullscreenDragHandleProps && aiPanelOpen && panelView === 'chat' && messages.length > 0 && (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 top-0 z-20 h-16 backdrop-blur-[6px]"
          style={{
            maskImage: 'linear-gradient(to bottom, black, transparent)',
            WebkitMaskImage: 'linear-gradient(to bottom, black, transparent)',
          }}
        />
      )}
      {/* Header */}
      <div
        className={`flex items-center ${
          fullscreenDragHandleProps ? 'absolute inset-x-0 top-0 z-30 h-6 cursor-grab touch-none bg-transparent px-3 active:cursor-grabbing' : 'gm-panel-toolbar relative z-10 px-3'
        }`}
        aria-label={fullscreenDragHandleProps ? '拖动 AI 助手' : undefined}
        data-fullscreen-ai-drag-handle={fullscreenDragHandleProps ? '' : undefined}
        {...fullscreenDragHandleProps}
      >
        <div className={`flex min-w-0 items-center gap-2 ${fullscreenDragHandleProps ? 'flex-1 justify-center' : ''}`}>
          {fullscreenDragHandleProps ? (
            <FullscreenPanelNavigation
              productTourActive={productTourActive}
              active={aiPanelOpen}
              view={panelView}
              databaseEnabled={databaseEnabled}
              onSelect={(view) => {
                if (view === panelView) return
                if (view === 'chat') handleReturnToChat()
                else setPanelView(view)
              }}
            />
          ) : (
            <span className="text-body font-bold text-gm-text">
              {panelView === 'artifacts' ? '阅读成果' : panelView === 'reminders' ? '阅读提醒' : 'AI 助手'}
            </span>
          )}
          {(fullscreenDragHandleProps || panelView === 'artifacts') && panelView !== 'reminders' && (
            <button type="button" title="今日回顾" aria-label="今日回顾" aria-haspopup="dialog"
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-gm-text-secondary hover:bg-gm-surface-hover hover:text-gm-text focus-visible:ring-1 focus-visible:ring-gm-primary"
              onPointerDown={event => event.stopPropagation()} onClick={() => setDailyReviewOpen(true)}>
              <History size={16} aria-hidden="true" />
            </button>
          )}

        </div>
        {!fullscreenDragHandleProps && <div className="flex-1" />}
        <div className={`flex items-center ${fullscreenDragHandleProps ? 'gap-1 pointer-events-none ml-auto [&_button]:pointer-events-auto' : 'gap-0'}`} onPointerDown={(e) => e.stopPropagation()}>
          {!fullscreenDragHandleProps && panelView === 'chat' && agentStatus !== '就绪' && timelineSessionMatches && (
            <button
              ref={agentTimelineTriggerRef}
              type="button"
              aria-label="Agent 状态链路"
              aria-haspopup="dialog"
              aria-expanded={agentTimelineOpen}
              aria-controls={agentTimelineOpen ? agentTimelineDialogId : undefined}
              title={timeline.length > 0 ? `${agentStatus} · ${timeline[timeline.length - 1].label}` : agentStatus}
              onClick={() => setAgentTimelineOpen((open) => !open)}
              className={`flex flex-shrink-0 items-center justify-center gap-1.5 rounded-md text-caption text-gm-text-secondary transition-colors hover:bg-gm-surface-hover hover:text-gm-text focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-gm-primary ${fullscreenDragHandleProps ? 'absolute right-0.5 top-0 h-6 w-4' : 'h-7 w-[68px]'} ${agentTimelineOpen ? 'bg-gm-surface-hover' : ''}`}
            >
              <span aria-hidden="true" className={`h-2 w-2 flex-shrink-0 rounded-full ${agentStatus === '异常' ? 'bg-gm-error' : agentStatus === '待确认' ? 'bg-gm-warning' : agentStatus === '已完成' ? 'bg-gm-success' : agentStatus === '已取消' ? 'bg-gm-text-tertiary' : 'bg-gm-primary'}`} />
              <span className={fullscreenDragHandleProps ? 'sr-only' : undefined}>{agentStatus}</span>
            </button>
          )}
          {panelView === 'chat' && !fullscreenDragHandleProps && agentStatus !== '就绪' && timelineSessionMatches && <span aria-hidden="true" className="flex w-4 shrink-0 justify-center"><span className="h-4 w-px bg-gm-border-subtle" /></span>}
          {!fullscreenDragHandleProps && <div className="flex items-center gap-1">
          {panelView === 'chat' && messages.length > 0 && (
            <button
              type="button"
              onClick={() => {
                historyAutoLoadRef.current = false
                historyAnchorRef.current = null
                cancelStream()
                clearMessages()
              }}
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-gm-text-secondary hover:bg-gm-surface-hover hover:text-gm-text focus-visible:ring-1 focus-visible:ring-gm-primary"
              title="清空对话"
              aria-label="清空对话"
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
                <path d="M3 6h18M19 6v14a2 2 0 01-2 2H7a2 2 0 01-2-2V6m3 0V4a2 2 0 012-2h4a2 2 0 012 2v2" />
              </svg>
            </button>
          )}
          {panelView === 'chat' && (
            <button type="button" title="今日回顾" aria-label="今日回顾" aria-haspopup="dialog"
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-gm-text-secondary hover:bg-gm-surface-hover hover:text-gm-text focus-visible:ring-1 focus-visible:ring-gm-primary"
              onClick={() => setDailyReviewOpen(true)}>
              <History size={16} aria-hidden="true" />
            </button>
          )}
          <button
            type="button"
            onClick={toggleAiPanel}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-gm-text-secondary hover:bg-gm-surface-hover hover:text-gm-text focus-visible:ring-1 focus-visible:ring-gm-primary"
            title="关闭面板"
            aria-label="关闭面板"
          >
            <ChevronsRight size={16} aria-hidden="true" />
          </button>
          </div>}
        </div>
      </div>

      {!fullscreenDragHandleProps && panelView === 'chat' && agentStatus !== '就绪' && agentTimelineOpen && timelineSessionMatches && (
        <div
          ref={agentTimelineDialogRef}
          id={agentTimelineDialogId}
          role="dialog"
          aria-label="Agent 状态链路"
          data-agent-timeline=""
          tabIndex={-1}
          onPointerDown={(event) => event.stopPropagation()}
          className={`absolute right-2 z-40 min-h-0 overflow-y-auto rounded-xl border border-gm-border bg-gm-surface-elevated p-3 shadow-md backdrop-blur-md outline-none ${fullscreenDragHandleProps ? 'top-6' : 'top-10'}`}
          style={{ width: 'min(272px, calc(100% - 16px))', maxHeight: 'calc(100% - 48px)', backgroundColor: 'color-mix(in srgb, var(--gm-surface-elevated) 97%, transparent)' }}
        >
          <AgentTimelineDetails timeline={timeline} streaming={streaming} pendingConfirmation={pendingConfirmation} />
        </div>
      )}

      {(artifactsVisited || panelView === 'artifacts') && (
        <div hidden={panelView !== 'artifacts'} className={panelView === 'artifacts' ? `flex-1 min-h-0 flex flex-col overflow-hidden min-w-0 bg-gm-canvas ${fullscreenDragHandleProps ? 'pt-3' : ''}` : 'hidden'}>
          <div className="min-h-0 flex-1 overflow-hidden">
            <ReadingArtifactCenter active={aiPanelOpen && panelView === 'artifacts'} onOpenAiSource={handleOpenArtifactSource} focusKey={artifactFocusKey} onCloseFocus={() => setArtifactFocusKey(null)} />
          </div>
        </div>
      )}

      {/* Chat Content - 聊天保持外层滚动，阅读成果由页面内部接管滚动 */}
      <div ref={chatContainerRef} hidden={panelView === 'artifacts'} style={{ ...(loadingHistory ? { overflowAnchor: 'none' } : {}), paddingBottom: panelView === 'chat' ? (compactComposerHeight || 128) + REPLY_BOTTOM_GAP_PX : undefined }} className={`flex-1 min-h-0 ${panelView === 'artifacts' ? 'hidden' : 'overflow-y-auto'} overflow-x-hidden min-w-0 bg-gm-surface ${panelView === 'chat' ? 'gm-ai-chat-viewport' : ''} ${panelView === 'chat' ? '' : 'pb-0'}`}>
        {panelView === 'artifacts' ? null : panelView === 'reminders' ? (
          READING_REMINDER_FEATURE_AVAILABLE ? (
            <ReadingRemindersPanel
              reminders={reminders}
              loading={remindersLoading}
              onCancel={handleCancelReminder}
              onRetry={handleRetryReminder}
              onEdit={handleEditReminder}
              onDelete={handleDeleteReminder}
            />
          ) : (
            <div className="flex h-full flex-col items-center justify-center p-6 text-center">
              <p className="mb-1 font-bold text-gm-text-secondary">提醒功能开发中</p>
              <p className="text-caption text-gm-text-tertiary">{READING_REMINDER_DEVELOPMENT_MESSAGE}</p>
            </div>
          )
        ) : visibleMessages.length === 0 ? (
          <div className="flex h-full min-h-fit flex-col items-center justify-center p-6 text-center animate-fadeIn">
            <AiAvatar size="empty" animated={aiPanelOpen && panelView === 'chat'} visualId={assistantVisualId} />
            <p className="mb-1 text-body font-bold text-gm-text">今天想聊些什么？</p>
            <p className="text-caption leading-relaxed text-gm-text-secondary">
              选中文档内容，或直接向我提问
            </p>
            {hasMoreHistory && (
              <button
                type="button"
                onClick={handleLoadHistory}
                disabled={!databaseEnabled || loadingHistory}
                title={!databaseEnabled ? '历史会话仅桌面版可用' : undefined}
                className="mt-6 inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-caption text-gm-text-tertiary hover:bg-gm-surface-hover hover:text-gm-text-secondary focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-gm-primary disabled:opacity-50"
              >
                <History size={14} aria-hidden="true" />
                {loadingHistory ? '加载中...' : '加载历史记录'}
              </button>
            )}
          </div>
        ) : (
          <div className="gm-ai-message-list">
            {hasMoreHistory && (
              <div className="flex justify-center">
                <button
                  onClick={handleLoadHistory}
                  disabled={!databaseEnabled || loadingHistory}
                  title={!databaseEnabled ? '历史会话仅桌面版可用' : undefined}
                  className="px-4 py-1.5 rounded-md border border-gm-border text-caption text-gm-text-secondary hover:text-gm-text hover:bg-gm-surface-hover disabled:opacity-50"
                >
                  {loadingHistory ? '加载中...' : '加载更早的记录'}
                </button>
              </div>
            )}
            {visibleMessages.map((msg, i) => {
              const messageKey = msg.id || `${msg.role}-${msg.sessionId || 'live'}-${msg.timestamp || i}`
              const isPendingSendMessage = sendAnimation?.phase === 'waiting'
                && msg.role === 'user'
                && i === latestUserIndex && messageKey !== sendAnimation.previousUserKey
              const isSendAnimationTarget = sendAnimation?.messageKey === messageKey
              const hideForSendAnimation = isPendingSendMessage
                || (isSendAnimationTarget && sendAnimation?.phase === 'flying')
              const revealForSendAnimation = isSendAnimationTarget
                && sendAnimation?.phase === 'arrived'
              const parentQuestion = msg.parentId ? userQuestionsById.get(msg.parentId) : undefined
              const originalSelections = msg.parentId ? userSelectionsById.get(msg.parentId) : undefined
              const parentMessage = msg.parentId ? messages.find(message => message.id === msg.parentId) : undefined
              return (
              <div
                key={messageKey}
                ref={i === visibleMessages.length - 1 ? lastRowRef : undefined}
                data-chat-role={msg.role}
                data-chat-message-id={messageKey}
                data-chat-streaming={msg.role === 'assistant' && i === visibleMessages.length - 1 && streaming ? 'true' : undefined}
              >
                <ChatBubble
                  role={msg.role}
                  assistantName={assistantName}
                  content={msg.displayContent ?? msg.content}
                  isLast={i === visibleMessages.length - 1}
                  animateAvatar={i === visibleMessages.length - 1 && aiPanelOpen && panelView === 'chat'}
                  streaming={streaming}
                  retrying={retryingMessageId === msg.id}
                  onRetry={databaseEnabled && !streaming && i === visibleMessages.length - 1 && msg.id
                    && canRetrySelectionAnswer(msg, parentMessage) ? () => void retrySelectionAnswer(msg.id!) : undefined}
                  showRewriteLabel={Boolean(msg.inlineSelectionEdit || (msg.editConfirmation?.appliedInline && msg.editConfirmation.status === 'applied'))}
                  onReplaceSelection={msg.id && msg.inlineSelectionEdit && !msg.editConfirmation
                    ? () => void applyInlineSelectionEditCommand(msg.id!) : undefined}
                  streamingAnimationEnabled={sendMessageAnimationEnabled}
                  paceStream={Boolean(msg.id && msg.id === streamedMessageId)}
                  finishStream={Boolean(msg.id && msg.id === streamedMessageId && !error && latestTimelineType === 'done')}
                  visualId={assistantVisualId}
                  sources={msg.sources}
                  referencedSourceIds={msg.referencedSourceIds}
                  originalSelections={originalSelections}
                  onOpenSource={handleOpenRagSource}
                  artifactReferences={msg.artifactReferences}
                  suppressEntranceAnimation={hideForSendAnimation || animatedSendMessageKeysRef.current.has(messageKey)}
                  hideForSendAnimation={hideForSendAnimation}
                  sendRevealAnimation={revealForSendAnimation}
                  onOpenArtifact={(key) => requestOpenReadingArtifact(key)}
                  onSaveAsMarkdown={
                    msg.role === 'assistant'
                      && Boolean((msg.displayContent ?? msg.content).trim())
                      && !(i === visibleMessages.length - 1 && streaming)
                      ? () => handleSaveAssistantAsMarkdown(msg.displayContent ?? msg.content, msg.sources, parentQuestion)
                      : undefined
                  }
                  onSaveAsArtifact={
                    databaseEnabled && msg.role === 'assistant'
                      && Boolean((msg.displayContent ?? msg.content).trim())
                      && !(i === visibleMessages.length - 1 && streaming)
                      ? (type) => handleSaveAssistantAsArtifact(
                          type,
                          msg.displayContent ?? msg.content,
                          msg.sources,
                          msg.contextMeta,
                          msg.id,
                          parentQuestion,
                          originalSelections,
                          msg.referencedSourceIds,
                        )
                      : undefined
                  }
                />
                {msg.role === 'assistant' && msg.editConfirmation && (
                  <div className="mt-2">
                    <PendingEditCard
                      edit={msg.editConfirmation}
                      actionable={msg.editConfirmation.status === 'pending'}
                    />
                  </div>
                )}
                {msg.role === 'assistant' && msg.actionProposal && (
                  <div className="mt-2">
                    <ActionProposalCard proposal={msg.actionProposal} />
                  </div>
                )}
                {msg.tags && msg.tags.length > 0 && (
                  <div className={`flex flex-wrap gap-1 mt-1 ${msg.role === 'user' ? 'justify-end' : 'justify-start'}`}>
                    {msg.tags.map((tag, j) => (
                      <span key={`${tag.type}-${tag.filePath ?? tag.folderPath ?? tag.title}-${j}`} className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-gm-surface-elevated border border-gm-border text-micro text-gm-text-tertiary">
                        <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                          {tag.type === 'file'
                            ? <path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z" />
                            : <path d="M4 7V4h16v3M9 20h6M12 4v16" />}
                        </svg>
                        {tag.title}
                      </span>
                    ))}
                  </div>
                )}
              </div>
              )
            })}
            {error && (
              <div className="flex items-start gap-2 animate-slideInUp">
                <div className="flex-1 px-3 py-2 rounded-xl bg-gm-error/10 border border-gm-error/20 text-caption text-gm-error">
                  {error}
                </div>
                <button
                  onClick={handleRetry}
                  className="flex-shrink-0 px-2 py-1 rounded-lg text-micro text-gm-text-secondary hover:text-gm-text hover:bg-gm-surface-hover border border-gm-border"
                  title="重试"
                >
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M1 4v6h6" />
                    <path d="M3.51 15a9 9 0 102.13-9.36L1 10" />
                  </svg>
                </button>
              </div>
            )}
          </div>
        )}
      </div>

      {panelView === 'chat' && (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute bottom-0 left-0 right-2 z-10"
          style={{
            height: compactComposerHeight || 128,
            background: 'linear-gradient(to bottom, transparent calc(100% - 36px), var(--gm-surface) calc(100% - 12px))',
          }}
        />
      )}
      {/* Prompt Composer */}
      {panelView === 'chat' && (
        <PromptComposer
          focusRequest={inputFocusRequest}
          subtleBorder={Boolean(fullscreenDragHandleProps)}
          onSend={handleSend}
          streaming={streaming}
          onCancel={cancelStream}
          onReasoningModeChange={setReasoningMode}
          resetManualToggle={resetManualToggle}
        />
      )}
      {sendAnimation && createPortal((
        <motion.div
          key={sendAnimation.token}
          ref={sendFlightDotRef}
          className={`gm-ai-send-flight-dot ${
            sendAnimation.phase === 'flying' ? 'gm-ai-send-flight-dot--flying' : ''
          } ${
            sendAnimation.phase === 'arrived' || sendAnimation.phase === 'cancelled'
              ? 'gm-ai-send-flight-dot--fading'
              : ''
          }`}
          data-send-animation-dot="true"
          initial={{
            transform: flightTransform(sendAnimation.sourceX - dot / 2, sendAnimation.sourceY - dot / 2),
            backgroundColor: sendAnimation.sourceColor, opacity: 1,
          }}
          animate={{
            transform: flightTransform(sendAnimation.targetLeft, sendAnimation.targetTop, sendAnimation.targetWidth, sendAnimation.targetHeight),
            backgroundColor: sendAnimation.phase === 'waiting' ? sendAnimation.sourceColor : sendAnimation.bubbleColor,
            opacity: sendAnimation.phase === 'arrived' || sendAnimation.phase === 'cancelled' ? 0 : 1,
          }}
          transition={sendAnimation.phase === 'arrived' || sendAnimation.phase === 'cancelled'
            ? { duration: SEND_ANIMATION_FADE_MS / 1000 }
            : MORPHING_MOTION_TOKENS.surface}
          onAnimationComplete={() => {
            if (sendAnimation.phase === 'flying' && sendAnimationRef.current === sendAnimation) {
              if (!syncSendAnimationTarget()) finishSendAnimation('arrived')
            }
          }}
          style={{
            position: 'fixed', left: 0, top: 0, width: dot, height: dot, transformOrigin: '0 0',
            borderRadius: sendAnimation.phase === 'waiting' ? '50%' :
              `${12 * dot / Math.max(1, sendAnimation.targetWidth)}px / ${12 * dot / Math.max(1, sendAnimation.targetHeight)}px`,
            zIndex: 120,
            pointerEvents: 'none',
            boxShadow: sendAnimation.phase === 'waiting'
              ? '0 0 0 3px color-mix(in srgb, var(--gm-primary) 18%, transparent), 0 0 12px color-mix(in srgb, var(--gm-primary) 62%, transparent)'
              : 'none',
            transition: 'box-shadow 120ms ease-out',
          }}
          aria-hidden="true"
        />
      ), document.body)}
    </div>
  )
}

const REMINDER_STATUS_LABELS: Record<ReadingReminder['status'], string> = {
  pending: '待注册',
  scheduled: '已安排',
  fired: '已到期',
  cancel_pending: '待取消',
  cancelled: '已取消',
  failed: '失败',
}

function ReadingRemindersPanel({
  reminders,
  loading,
  onCancel,
  onRetry,
  onEdit,
  onDelete,
}: {
  reminders: ReadingReminder[]
  loading: boolean
  onCancel: (id: string) => void | Promise<void>
  onRetry: (id: string) => void | Promise<void>
  onEdit: (id: string, dueAtUtc: number, timezone: string) => void | Promise<void>
  onDelete: (id: string) => void | Promise<void>
}) {
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editingTime, setEditingTime] = useState('')
  const [savingEdit, setSavingEdit] = useState(false)
  if (loading) {
    return <div className="p-6 text-center text-caption text-gm-text-secondary" style={{ fontSize: 'var(--gm-ai-chat-font-size)' }}>正在加载提醒…</div>
  }
  if (reminders.length === 0) {
    return (
      <div className="flex h-full flex-col items-center justify-center p-6 text-center">
        <p className="mb-1 font-bold text-gm-text-secondary" style={{ fontSize: 'var(--gm-ai-chat-font-size)' }}>还没有阅读提醒</p>
        <p className="text-caption text-gm-text-tertiary" style={{ fontSize: 'var(--gm-ai-chat-font-size)' }}>可在对话中让 AI 提出一次性提醒，确认后才会注册。</p>
      </div>
    )
  }
  return (
    <div className="space-y-2 p-3">
      {reminders.map((reminder) => {
        const cancellable = ['pending', 'scheduled', 'cancel_pending', 'failed'].includes(reminder.status)
        const editable = reminder.dueAtUtc > Date.now()
          && !['cancelled', 'fired', 'cancel_pending'].includes(reminder.status)
          && reminder.errorCode !== 'notification_cancel_failed'
        const editing = editingId === reminder.id
        return (
          <div key={reminder.id} className="rounded-xl border border-gm-border bg-gm-surface-elevated p-3">
            <div className="flex items-start gap-2">
              <div className="min-w-0 flex-1">
                <p className="truncate text-body font-bold text-gm-text" style={{ fontSize: 'var(--gm-ai-chat-font-size)' }}>{reminder.title}</p>
                <p className="mt-1 text-caption text-gm-text-secondary" style={{ fontSize: 'var(--gm-ai-chat-meta-font-size)' }}>
                  {new Intl.DateTimeFormat('zh-CN', {
                    timeZone: reminder.createdTimezone,
                    year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'short',
                    hour: '2-digit', minute: '2-digit',
                  }).format(reminder.dueAtUtc)}
                </p>
                {reminder.description && (
                  <p className="mt-1 whitespace-pre-wrap text-caption text-gm-text-tertiary" style={{ fontSize: 'var(--gm-ai-chat-font-size)' }}>{reminder.description}</p>
                )}
                <p className="mt-2 text-micro text-gm-text-tertiary">
                  {REMINDER_STATUS_LABELS[reminder.status]}
                  {reminder.errorCode ? ` · ${reminder.errorCode}` : ''}
                </p>
                {editing && (
                  <div className="mt-2 flex flex-wrap items-center gap-2">
                    <input
                      type="datetime-local"
                      value={editingTime}
                      min={toDatetimeLocalValue(Date.now() + 60_000)}
                      onChange={(event) => setEditingTime(event.target.value)}
                      className="min-w-0 rounded-lg border border-gm-border bg-gm-surface px-2 py-1 text-micro text-gm-text"
                    />
                    <Button
                      type="default"
                      size="small"
                      disabled={savingEdit || !editingTime}
                      onClick={async () => {
                        const dueAtUtc = new Date(editingTime).getTime()
                        if (!Number.isFinite(dueAtUtc) || dueAtUtc <= Date.now()) {
                          toast.error('请选择未来时间')
                          return
                        }
                        setSavingEdit(true)
                        try {
                          await onEdit(
                            reminder.id,
                            dueAtUtc,
                            Intl.DateTimeFormat().resolvedOptions().timeZone,
                          )
                          setEditingId(null)
                        } finally {
                          setSavingEdit(false)
                        }
                      }}
                    >
                      保存
                    </Button>
                    <Button type="text" size="small" onClick={() => setEditingId(null)}>取消编辑</Button>
                  </div>
                )}
              </div>
              <div className="flex shrink-0 flex-col items-end gap-1">
                {reminder.status === 'failed' && (
                  <Button type="default" size="small" onClick={() => void onRetry(reminder.id)}>重试</Button>
                )}
                {editable && !editing && (
                  <Button
                    type="default"
                    size="small"
                    onClick={() => {
                      setEditingId(reminder.id)
                      setEditingTime(toDatetimeLocalValue(reminder.dueAtUtc))
                    }}
                  >
                    改期
                  </Button>
                )}
                {cancellable && (
                  <Button
                    type="default"
                    size="small"
                    className="text-red-600 hover:text-red-700"
                    onClick={() => void onCancel(reminder.id)}
                  >
                    取消
                  </Button>
                )}
                <Button danger size="small" onClick={() => void onDelete(reminder.id)}>删除</Button>
              </div>
            </div>
          </div>
        )
      })}
    </div>
  )
}

function toDatetimeLocalValue(timestamp: number): string {
  const date = new Date(timestamp)
  return new Date(timestamp - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16)
}

const ARTIFACT_FILTER_OPTIONS: Array<{ value: ReadingArtifactFilter; label: string }> = [
  { value: 'all', label: '全部' },
  { value: 'summary', label: '摘要' },
  { value: 'question_set', label: '问题集' },
  { value: 'annotation', label: 'AI 解读' },
  { value: 'note', label: '阅读笔记' },
]

const READING_ARTIFACT_SEARCH_DEBOUNCE_MS = 180

function ReadingArtifactsPanel({
  artifacts,
  loading,
  filter,
  query,
  page,
  pageSize,
  total,
  onFilterChange,
  onQueryChange,
  onPageChange,
  onDelete,
  onOpenSource,
  onOpenArtifactSource,
  anchorStatuses,
  onCheckAnchor,
}: {
  artifacts: ReadingArtifact[]
  loading: boolean
  filter: ReadingArtifactFilter
  query: string
  page: number
  pageSize: number
  total: number
  onFilterChange: (filter: ReadingArtifactFilter) => void
  onQueryChange: (query: string) => void
  onPageChange: (page: number) => void
  onDelete: (id: string) => void | Promise<void>
  onOpenSource: (source: { filePath: string; startLine: number; endLine: number }) => void | Promise<void>
  onOpenArtifactSource: (artifact: ReadingArtifact) => void | Promise<void>
  anchorStatuses: Record<string, SourceAnchorStatus>
  onCheckAnchor: (artifact: ReadingArtifact) => void | Promise<void>
}) {
  const [searchInput, setSearchInput] = useState(query)
  const searchDebounceRef = useRef<number | null>(null)
  const totalPages = Math.max(1, Math.ceil(total / pageSize))
  const hasNoResults = total === 0
  const hasNoArtifacts = hasNoResults && filter === 'all' && !query.trim()

  useEffect(() => {
    setSearchInput(query)
  }, [query])

  useEffect(() => () => {
    if (searchDebounceRef.current !== null) {
      window.clearTimeout(searchDebounceRef.current)
    }
  }, [])

  const handleSearchChange = (value: string) => {
    setSearchInput(value)
    if (searchDebounceRef.current !== null) {
      window.clearTimeout(searchDebounceRef.current)
    }
    searchDebounceRef.current = window.setTimeout(() => {
      searchDebounceRef.current = null
      onQueryChange(value)
    }, READING_ARTIFACT_SEARCH_DEBOUNCE_MS)
  }

  return (
    <div className="p-3 space-y-3 animate-fadeIn">
      <div className="flex items-center gap-2">
        <label className="sr-only" htmlFor="reading-artifact-search">搜索阅读成果</label>
        <input
          id="reading-artifact-search"
          type="search"
          value={searchInput}
          onChange={(event) => handleSearchChange(event.target.value)}
          placeholder="搜索阅读成果"
          className="min-w-0 flex-1 rounded-lg border border-gm-border bg-gm-surface px-2.5 py-1.5 text-caption text-gm-text outline-none transition-colors placeholder:text-gm-text-disabled focus:border-gm-primary"
        />
        <span className="shrink-0 text-micro text-gm-text-tertiary">{total} 条</span>
      </div>

      <div className="flex items-center gap-1.5 flex-wrap">
        {ARTIFACT_FILTER_OPTIONS.map((option) => (
          <button
            key={option.value}
            type="button"
            onClick={() => onFilterChange(option.value)}
            className={`px-2.5 py-1 rounded-md text-micro font-bold border transition-colors ${
              filter === option.value
                ? 'bg-gm-primary text-white border-gm-primary'
                : 'bg-gm-surface text-gm-text-secondary border-gm-border hover:bg-gm-surface-hover'
            }`}
          >
            {option.label}
          </button>
        ))}
        {loading && <span className="ml-auto text-micro text-gm-text-tertiary">更新中…</span>}
      </div>

      {loading && artifacts.length === 0 ? (
        <div className="text-center text-caption text-gm-text-tertiary py-8">加载中...</div>
      ) : hasNoResults ? (
        <div className="text-center text-caption text-gm-text-tertiary py-12">
          <p className="font-bold text-gm-text-secondary mb-1">
            {hasNoArtifacts ? '还没有阅读成果' : '当前条件无匹配结果'}
          </p>
          <p>{hasNoArtifacts ? '在 AI 回答上点击「摘要 / 问题集 / AI 解读 / 阅读笔记」即可保存' : '请尝试更换搜索词或筛选条件'}</p>
        </div>
      ) : (
        <div className="space-y-2">
          {artifacts.map((artifact) => (
            <ReadingArtifactCard
              key={artifact.id}
              artifact={artifact}
              anchorStatus={anchorStatuses[artifact.id]}
              onDelete={onDelete}
              onOpenSource={onOpenSource}
              onOpenArtifactSource={onOpenArtifactSource}
              onCheckAnchor={onCheckAnchor}
            />
          ))}
        </div>
      )}

      {total > 0 && (
        <div className="flex items-center gap-2 border-t border-gm-border-subtle pt-2 text-micro text-gm-text-tertiary">
          <span>第 {page} / {totalPages} 页</span>
          <div className="ml-auto flex items-center gap-1">
            <button
              type="button"
              onClick={() => onPageChange(page - 1)}
              disabled={page <= 1 || loading}
              className="rounded-md border border-gm-border px-2 py-1 transition-colors hover:bg-gm-surface-hover disabled:cursor-not-allowed disabled:opacity-40"
            >
              上一页
            </button>
            <button
              type="button"
              onClick={() => onPageChange(page + 1)}
              disabled={page >= totalPages || loading}
              className="rounded-md border border-gm-border px-2 py-1 transition-colors hover:bg-gm-surface-hover disabled:cursor-not-allowed disabled:opacity-40"
            >
              下一页
            </button>
          </div>
        </div>
      )}
    </div>
  )
}

function ReadingArtifactCard({
  artifact,
  anchorStatus,
  onDelete,
  onOpenSource,
  onOpenArtifactSource,
  onCheckAnchor,
}: {
  artifact: ReadingArtifact
  anchorStatus?: SourceAnchorStatus
  onDelete: (id: string) => void | Promise<void>
  onOpenSource: (source: { filePath: string; startLine: number; endLine: number }) => void | Promise<void>
  onOpenArtifactSource: (artifact: ReadingArtifact) => void | Promise<void>
  onCheckAnchor: (artifact: ReadingArtifact) => void | Promise<void>
}) {
  const [expanded, setExpanded] = useState(false)

  useEffect(() => {
    if (artifact.source?.filePath && anchorStatus === undefined) {
      onCheckAnchor(artifact)
    }
  }, [artifact, anchorStatus, onCheckAnchor])

  const annotation = artifact.type === 'annotation'
    ? getAnnotationStructuredContent(artifact)
    : null
  const question = getReadingArtifactQuestion(artifact)
  const references = getReadingArtifactReferences(artifact, true)

  const sourceLabel = artifact.source?.fileName
    ? [
        artifact.source.fileName,
        artifact.source.headingPath?.length ? artifact.source.headingPath.join(' / ') : null,
        artifact.source.startLine ? `L${artifact.source.startLine}-${artifact.source.endLine}` : null,
      ].filter(Boolean).join(' · ')
    : null

  const hasAnchorLines = Boolean(artifact.source?.filePath && artifact.source?.startLine && artifact.source?.endLine)
  const canOpenSource = hasAnchorLines || artifact.type === 'annotation'
  const anchorChanged = anchorStatus === 'changed'
  const anchorMissing = anchorStatus === 'missing'

  const handleOpen = () => {
    // 批注统一走 onOpenArtifactSource 以便按 Markdown model 解析定位
    if (artifact.type === 'annotation' || annotation) {
      onOpenArtifactSource(artifact)
      return
    }
    if (hasAnchorLines) {
      onOpenSource({
        filePath: artifact.source!.filePath,
        startLine: artifact.source!.startLine!,
        endLine: artifact.source!.endLine!,
      })
    }
  }

  return (
    <div className="rounded-xl border border-gm-border-subtle bg-gm-surface px-3 py-2.5 transition-colors hover:border-gm-border animate-slideInUp">
      <button
        type="button"
        onClick={() => setExpanded((value) => !value)}
        className="flex w-full min-w-0 items-center gap-2 text-left"
        aria-expanded={expanded}
      >
        <span className="flex-shrink-0 rounded-md bg-gm-surface-hover px-1.5 py-0.5 text-micro font-bold text-gm-text-tertiary">
          {ARTIFACT_TYPE_LABELS[artifact.type]}
        </span>
        <span className="min-w-0 flex-1 truncate text-caption font-bold text-gm-text">{artifact.title}</span>
        <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true" className={`ml-auto flex-shrink-0 text-gm-text-tertiary transition-transform ${expanded ? 'rotate-90' : ''}`}>
          <path d="M9 18l6-6-6-6" />
        </svg>
      </button>

      {sourceLabel && (
        <div className="mt-1.5 flex items-center gap-1.5 text-micro text-gm-text-tertiary">
          <span className="flex-shrink-0 font-bold">来源</span>
          <span className="truncate">{sourceLabel}</span>
          {anchorChanged && (
            <span className="flex-shrink-0 rounded bg-[#f5c31c]/15 text-[#b8860b] px-1.5 py-0.5 font-bold">来源已变化</span>
          )}
          {anchorMissing && (
            <span className="flex-shrink-0 rounded bg-gm-error/10 text-gm-error px-1.5 py-0.5 font-bold">来源缺失</span>
          )}
        </div>
      )}
      {(anchorChanged || anchorMissing) && (
        <div className="mt-1.5 text-micro text-gm-text-tertiary">
          {anchorChanged
            ? '原文已修改，定位可能偏移；打开来源时会尝试用引用快照重新定位。'
            : '来源文件已不可访问或未索引。'}
        </div>
      )}

      {expanded && (
        <div className="mt-3 max-h-[360px] space-y-3 overflow-auto border-t border-gm-border-subtle pt-3 pr-1">
          {question && (
            <ArtifactQuestion question={question} />
          )}
          {annotation ? (
            <AnnotationDetail annotation={annotation} fallbackContent={artifact.content} />
          ) : (
            <div className="rounded-lg bg-gm-canvas px-2.5 py-2.5">
              <div className="mb-1.5 text-micro font-bold text-gm-text-tertiary">成果内容</div>
              <AssistantMarkdown content={artifact.content} compact />
            </div>
          )}
          {references.length > 0 && (
            <ArtifactReferences references={references} onOpenSource={onOpenSource} />
          )}
          {artifact.source?.quote && !annotation && (
            <div className="rounded-lg bg-gm-surface-hover px-2.5 py-2">
              <div className="mb-1 text-micro font-bold text-gm-text-tertiary">引用原文</div>
              <div className="border-l-2 border-gm-border pl-2.5 text-micro leading-relaxed text-gm-text-secondary italic">
                「{artifact.source.quote}」
              </div>
            </div>
          )}
        </div>
      )}

      <div className="mt-3 flex items-center gap-1 border-t border-gm-border-subtle pt-2">
        {canOpenSource && (
          <button
            type="button"
            onClick={handleOpen}
            className="rounded-md px-1.5 py-1 text-micro text-gm-primary hover:bg-gm-surface-hover"
            title="打开来源"
          >
            打开来源
          </button>
        )}
        <button
          type="button"
          onClick={() => {
            if (window.confirm('确认删除这条阅读成果吗？删除后不可恢复，不会改动原文。')) {
              onDelete(artifact.id)
            }
          }}
          className="rounded-md px-1.5 py-1 text-micro text-gm-text-tertiary hover:bg-gm-error/10 hover:text-gm-error"
          title="删除成果"
        >
          删除
        </button>
        <span className="ml-auto text-micro text-gm-text-disabled">
          {new Date(artifact.createdAt).toLocaleDateString('zh-CN')}
        </span>
      </div>
    </div>
  )
}

function ArtifactQuestion({ question }: { question: string }) {
  const textRef = useRef<HTMLDivElement>(null)
  const [expanded, setExpanded] = useState(false)
  const [collapsible, setCollapsible] = useState(false)

  useEffect(() => {
    setExpanded(false)
    const text = textRef.current
    if (!text) return
    const updateCollapsible = () => {
      const hasManyLines = question.split('\n').length > 3
      setCollapsible(hasManyLines || question.length > 72 || text.scrollHeight > text.clientHeight + 1)
    }
    updateCollapsible()
    const observer = new ResizeObserver(updateCollapsible)
    observer.observe(text)
    return () => observer.disconnect()
  }, [question])

  return (
    <div className="rounded-lg bg-gm-primary/5 px-2.5 py-2.5">
      <div className="mb-1.5 text-micro font-bold text-gm-primary">原问题</div>
      <div
        ref={textRef}
        className="whitespace-pre-wrap break-words text-caption leading-relaxed text-gm-text-secondary"
        style={expanded ? undefined : {
          display: '-webkit-box',
          WebkitBoxOrient: 'vertical',
          WebkitLineClamp: 3,
          overflow: 'hidden',
        }}
      >
        {question}
      </div>
      {collapsible && (
        <button
          type="button"
          onClick={() => setExpanded((value) => !value)}
          className="mt-1 rounded px-1 py-0.5 text-micro text-gm-primary hover:bg-gm-surface"
          aria-expanded={expanded}
        >
          {expanded ? '收起问题' : '展开问题'}
        </button>
      )}
    </div>
  )
}

function AnnotationDetail({
  annotation,
  fallbackContent,
}: {
  annotation: AnnotationStructuredContent
  fallbackContent: string
}) {
  return (
    <div className="space-y-3">
      <div className="rounded-lg bg-gm-surface-hover px-2.5 py-2.5">
        <div className="mb-1.5 text-micro font-bold text-gm-text-tertiary">引用原文</div>
        <div className="border-l-2 border-gm-primary pl-2.5 text-micro leading-relaxed text-gm-text-secondary italic break-words">
          「{annotation.quote}」
        </div>
      </div>
      <div className="rounded-lg bg-gm-canvas px-2.5 py-2.5">
        <div className="mb-1.5 text-micro font-bold text-gm-text-tertiary">批注内容</div>
        <AssistantMarkdown content={annotation.note || fallbackContent} compact />
      </div>
    </div>
  )
}

function ArtifactReferences({
  references,
  onOpenSource,
}: {
  references: readonly ReadingArtifactReference[]
  onOpenSource: (source: { filePath: string; startLine: number; endLine: number }) => void | Promise<void>
}) {
  return (
    <div className="rounded-lg bg-gm-surface-hover px-2.5 py-2.5">
      <div className="mb-1.5 text-micro font-bold text-gm-text-tertiary">参考来源</div>
      <div className="space-y-1">
        {references.map((reference, index) => (
          reference.kind === 'memory' ? (
            <div key={`memory-${reference.memoryId}-${index}`} className="rounded-lg px-2 py-1 text-micro leading-relaxed text-gm-text-secondary">
              <span className="mr-1 rounded border border-gm-border px-1 text-[10px] font-bold text-gm-text-tertiary">记忆</span>
              <span className="whitespace-pre-wrap break-words">{reference.content}</span>
            </div>
          ) : reference.kind === 'web' ? (
            <a
              key={`${reference.url}-${index}`}
              href={reference.url}
              target="_blank"
              rel="noreferrer"
              className="block w-full rounded-lg px-2 py-1 text-left text-micro leading-relaxed text-gm-text-secondary hover:bg-gm-surface hover:text-gm-primary"
              title={reference.url}
            >
              <span className="mr-1 rounded border border-gm-border px-1 text-[10px] font-bold text-gm-text-tertiary">Web</span>
              <span className="font-bold">{reference.title}</span>
              {(reference.siteName || reference.publishedAt) && (
                <span> / {[reference.siteName, reference.publishedAt].filter(Boolean).join(' / ')}</span>
              )}
            </a>
          ) : (
            <button
              key={`${reference.filePath}-${reference.startLine}-${reference.endLine}-${index}`}
              type="button"
              onClick={() => onOpenSource(reference)}
              className="block w-full rounded-lg px-2 py-1 text-left text-micro leading-relaxed text-gm-text-secondary hover:bg-gm-surface hover:text-gm-primary"
              title={`打开 ${reference.fileName}:${reference.startLine}-${reference.endLine}`}
            >
              <span className="mr-1 rounded border border-gm-border px-1 text-[10px] font-bold text-gm-text-tertiary">Local</span>
              <span className="font-bold">{reference.fileName}</span>
              {formatArtifactReferenceHeading(reference) && (
                <span> / {formatArtifactReferenceHeading(reference)}</span>
              )}
              <span> / L{reference.startLine}-{reference.endLine}</span>
            </button>
          )
        ))}
      </div>
    </div>
  )
}

function formatArtifactReferenceHeading(reference: Extract<ReadingArtifactReference, { kind: 'local' }>): string {
  if (reference.titlePath?.length) return reference.titlePath.join(' / ')
  return reference.heading || ''
}

function AgentTimelineDetails({ timeline, streaming, pendingConfirmation }: { timeline: TimelineItem[]; streaming: boolean; pendingConfirmation: boolean }) {
  if (timeline.length === 0) {
    return <div className="text-caption text-gm-text-tertiary">暂无 Agent 阶段记录</div>
  }

  return (
    <ol className="m-0 list-none p-0">
      {timeline.map((item, index) => {
        const last = index === timeline.length - 1
        const state = item.type === 'error' ? '异常' : item.type === 'cancelled' ? '已取消'
          : last && pendingConfirmation ? '待确认' : last && streaming ? '执行中' : '已完成'
        return (
          <li key={item.id} className="relative grid grid-cols-[14px_minmax(0,1fr)] gap-2 pb-3 last:pb-0 text-caption">
            {index < timeline.length - 1 && <span aria-hidden="true" className="absolute left-[6px] top-4 bottom-0 w-px bg-gm-border" />}
            <span role="img" aria-label={state} className={`relative mt-0.5 flex h-3.5 w-3.5 items-center justify-center ${state === '异常' ? 'text-gm-error' : state === '已取消' ? 'text-gm-text-tertiary' : state === '待确认' ? 'text-gm-warning' : state === '执行中' ? 'text-gm-primary' : 'text-gm-success'}`}>
              {state === '异常' ? <CircleAlert size={14} /> : state === '待确认' || state === '已取消' ? <CirclePause size={14} /> : state === '执行中' ? <span className="h-2.5 w-2.5 rounded-full border-2 border-current" /> : <Check size={14} />}
            </span>
            <div className="min-w-0">
              <div className="text-gm-text-secondary [overflow-wrap:anywhere]">{item.label}</div>
              {item.detail && <div className="mt-1 whitespace-pre-wrap text-micro text-gm-text-tertiary [overflow-wrap:anywhere]">{item.detail}</div>}
            </div>
          </li>
        )
      })}
    </ol>
  )
}

export const ChatBubble = memo(function ChatBubble({
  role,
  assistantName = 'Momo',
  content,
  isLast,
  streaming,
  streamingAnimationEnabled = true,
  finishStream = false,
  paceStream = true,
  animateAvatar = true,
  visualId,
  sources,
  referencedSourceIds,
  originalSelections,
  artifactReferences,
  onOpenArtifact,
  onOpenSource,
  onSaveAsMarkdown,
  onSaveAsArtifact,
  onRetry,
  onReplaceSelection,
  showRewriteLabel,
  retrying = false,
  suppressEntranceAnimation,
  hideForSendAnimation,
  sendRevealAnimation,
}: {
  role: 'system' | 'user' | 'assistant'
  assistantName?: string
  content: string
  isLast: boolean
  streaming: boolean
  streamingAnimationEnabled?: boolean
  finishStream?: boolean
  paceStream?: boolean
  animateAvatar?: boolean
  visualId?: string | null
  sources?: ChatMessageSource[]
  referencedSourceIds?: SourceReferenceId[]
  originalSelections?: OriginalSelectionSnapshot[]
  artifactReferences?: ReadingArtifactMessageReference[]
  onOpenArtifact?: (key: string) => void
  onOpenSource?: (source: LocalChatMessageSource) => void
  onSaveAsMarkdown?: () => void
  onSaveAsArtifact?: (type: ReadingArtifactType) => void
  onRetry?: () => void
  onReplaceSelection?: () => void
  showRewriteLabel?: boolean
  retrying?: boolean
  suppressEntranceAnimation?: boolean
  hideForSendAnimation?: boolean
  sendRevealAnimation?: boolean
}) {
  const isUser = role === 'user'
  const isEmpty = !content && isLast && streaming
  const isLatestAssistant = !isUser && isLast
  const isAssistantStreaming = isLatestAssistant && streaming
  const displayedSources = useMemo(
    () => resolveStoredSourceReferences(sources, referencedSourceIds),
    [referencedSourceIds, sources],
  )
  const messageSources = buildReadingArtifactReferences(displayedSources.sources, originalSelections)
  const bubbleRef = useRef<HTMLDivElement>(null)
  const saveMenuRef = useRef<HTMLDivElement>(null)
  const saveMenuId = useId()
  const [saveMenuOpen, setSaveMenuOpen] = useState(false)
  // AI 解读需绑定本地文档来源范围。
  const hasLocalSource = Boolean(sources?.some((s) => s.kind !== 'web' && s.kind !== 'memory'))

  const handleKeyDown = useCallback((e: React.KeyboardEvent) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'a') {
      e.preventDefault()
      const el = bubbleRef.current
      if (!el) return
      const range = document.createRange()
      range.selectNodeContents(el)
      const sel = window.getSelection()
      sel?.removeAllRanges()
      sel?.addRange(range)
    }
  }, [])

  const runSaveAction = (action: () => void) => {
    setSaveMenuOpen(false)
    action()
  }

  const canSave = !isUser && !isEmpty && Boolean(content.trim()) && Boolean(onSaveAsMarkdown || onSaveAsArtifact)

  return (
    <div
      className={`flex min-w-0 ${isUser ? 'justify-end' : 'justify-start'} ${suppressEntranceAnimation ? '' : 'animate-slideInUp'} ${sendRevealAnimation ? 'gm-ai-send-message-reveal' : ''}`}
      style={hideForSendAnimation || sendRevealAnimation ? {
        opacity: hideForSendAnimation ? 0 : 1,
      } : undefined}

    >
      <div className={`group relative min-w-0 ${isUser ? 'w-fit max-w-[80%]' : 'w-full'}`}>
        {!isUser && (
          <div className="mb-3 flex min-w-0 items-center gap-1.5">
            <AiAvatar size="message" animated={isLatestAssistant && animateAvatar} streaming={isAssistantStreaming} visualId={visualId} />
            <span className="min-w-0 truncate text-[16px] leading-normal font-semibold text-gm-text" title={assistantName}>{assistantName}</span>
          </div>
        )}
        <div
          ref={bubbleRef}
          data-send-animation-bubble={isUser ? 'true' : undefined}
          tabIndex={-1}
          onKeyDown={handleKeyDown}
          className={`select-text max-w-full min-w-0 text-body focus:outline-none ${
            isUser
              ? 'rounded-xl px-4 py-2.5'
              : 'gm-ai-reply-body relative px-0 py-0 text-gm-text'
          }`}
          style={{
            fontSize: 'var(--gm-ai-chat-font-size)',
            ...(isUser ? { backgroundColor: 'var(--gm-user-bubble-bg)', color: 'var(--gm-user-bubble-text)' } : {}),
          }}
        >
          <div className={`transition-[filter,opacity] duration-200 ease-out motion-reduce:transition-none ${retrying ? 'blur-[2px] opacity-50' : 'blur-0 opacity-100'}`}>
          <StreamingBubbleContent active={isAssistantStreaming && streamingAnimationEnabled && !retrying}>
          {showRewriteLabel && <div className="mb-2">改写后:</div>}
          {isEmpty ? (
            <div className="gm-typing-loader" aria-label="正在生成">
              <span style={{ animationDelay: '0ms' }} />
              <span style={{ animationDelay: '140ms' }} />
              <span style={{ animationDelay: '280ms' }} />
            </div>
          ) : isLatestAssistant && !retrying && (streaming || finishStream) && hasMarkdownSyntax(content) ? (
            streaming ? <StreamingReplyMarkdown content={content} Markdown={AssistantMarkdown} animateText={streamingAnimationEnabled} /> : <AssistantMarkdown content={content} />
          ) : isLatestAssistant && !retrying && streamingAnimationEnabled && (streaming || finishStream) ? (
            <SmoothStreamingText content={content} pace={paceStream} finalContent={!streaming ? <AssistantMarkdown content={content} /> : undefined} />
          ) : isUser || (isLast && streaming && !retrying) ? (
            <div className="whitespace-pre-wrap overflow-wrap-anywhere" style={{ wordBreak: 'normal' }}>
              <span>{content}</span>
            </div>
          ) : (
            <AssistantMarkdown content={content} />
          )}
          {!isUser && artifactReferences?.length && onOpenArtifact && (
            <ReadingArtifactMessageCards references={artifactReferences} onOpen={onOpenArtifact} />
          )}
          {onReplaceSelection && <div className="mt-2">可以点击下方“替换”按钮替换原文</div>}
          </StreamingBubbleContent>
          </div>
          <div className={`pointer-events-none absolute inset-0 flex items-center justify-center transition-opacity duration-200 ease-out motion-reduce:transition-none ${retrying ? 'opacity-100' : 'opacity-0'}`}
            aria-hidden={!retrying}>
            {retrying && <div role="status" className="flex items-center gap-2 rounded-md border border-gm-border bg-gm-surface-elevated px-3 py-2 text-caption text-gm-text-secondary shadow-sm">
              <span aria-hidden="true" className="h-3 w-3 shrink-0 animate-spin rounded-full border-[1.5px] border-gm-border border-t-gm-primary motion-reduce:animate-none" style={{ animationDuration: '1.4s' }} />
              <span>读取上下文重新回答中</span>
            </div>}
          </div>
        </div>
        {!isUser && (messageSources.length > 0 || canSave || onRetry || onReplaceSelection) && (
          <MessageSources sources={messageSources} onOpenSource={onOpenSource} action={(canSave || onRetry || onReplaceSelection) ? (
          <div className="flex min-w-0 flex-wrap items-center justify-end gap-x-1">
          {onRetry && <button type="button" onClick={onRetry} title="读取邻文后重答" aria-label="读取邻文后重答"
            className="flex h-7 w-7 items-center justify-center rounded-md text-gm-text-secondary opacity-0 pointer-events-none transition-opacity group-hover:opacity-100 group-hover:pointer-events-auto group-focus-within:opacity-100 group-focus-within:pointer-events-auto hover:bg-gm-surface-hover focus-visible:opacity-100 focus-visible:pointer-events-auto focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-gm-primary">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M20 11a8 8 0 1 1-2.3-5.7L20 8" /><path d="M20 3v5h-5" /></svg>
          </button>}
          {canSave && (
          <div
            ref={saveMenuRef}
            className={`relative transition-opacity group-hover:opacity-100 group-hover:pointer-events-auto group-focus-within:opacity-100 group-focus-within:pointer-events-auto ${saveMenuOpen ? 'opacity-100' : 'pointer-events-none opacity-0'}`}
          >
            <button
              type="button"
              data-product-tour="ai-save"
              onClick={() => {
                setSaveMenuOpen((open) => !open)
              }}
              title="保存回复"
              aria-label="保存回复"
              aria-expanded={saveMenuOpen}
              aria-haspopup="menu"
              aria-controls={saveMenuOpen ? saveMenuId : undefined}
              className={`flex h-7 w-7 items-center justify-center rounded-md text-gm-text-secondary hover:bg-gm-surface-hover focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-gm-primary ${saveMenuOpen ? 'bg-gm-surface-hover' : ''}`}
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                <path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4" />
                <path d="M7 10l5 5 5-5" />
                <path d="M12 15V3" />
              </svg>
            </button>
            {saveMenuOpen && (
              <ContextMenu id={saveMenuId} aria-label="保存回复格式" anchor={saveMenuRef.current?.querySelector('button')} placement="top-end" minWidth={144} onClose={() => setSaveMenuOpen(false)}>
                {onSaveAsMarkdown && (
                  <ContextMenuItem onClick={() => runSaveAction(onSaveAsMarkdown)}>Markdown</ContextMenuItem>
                )}
                {onSaveAsArtifact && (
                  <>
                    <ContextMenuItem onClick={() => runSaveAction(() => onSaveAsArtifact('summary'))}>摘要</ContextMenuItem>
                    <ContextMenuItem onClick={() => runSaveAction(() => onSaveAsArtifact('question_set'))}>问题集</ContextMenuItem>
                    {hasLocalSource && (
                      <ContextMenuItem onClick={() => runSaveAction(() => onSaveAsArtifact('annotation'))}>AI 解读</ContextMenuItem>
                    )}
                    <ContextMenuItem onClick={() => runSaveAction(() => onSaveAsArtifact('note'))}>阅读笔记</ContextMenuItem>
                  </>
                )}
              </ContextMenu>
            )}
          </div>
          )}
          {onReplaceSelection && <button type="button" onClick={onReplaceSelection} disabled={streaming || retrying}
            className="gm-ai-replace-button min-h-7 rounded-md px-2 text-caption hover:bg-gm-surface-hover disabled:opacity-50 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-gm-primary">
            替换
          </button>}
          </div>
          ) : null} />
        )}
      </div>
    </div>
  )
})

function ReadingArtifactMessageCards({
  references,
  onOpen,
}: {
  references: ReadingArtifactMessageReference[]
  onOpen: (key: string) => void
}) {
  return (
    <div className="mt-3 border-t border-gm-border-subtle pt-2" aria-label="相关阅读成果">
      <div className="mb-1 text-micro font-semibold text-gm-text-secondary">相关阅读成果</div>
      <div className="space-y-1">
        {references.slice(0, 10).map((reference) => (
          <button
            key={reference.key}
            type="button"
            className="block w-full rounded-lg border border-gm-border-subtle bg-gm-surface px-2 py-1.5 text-left transition-colors hover:bg-gm-surface-hover focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-gm-primary"
            onClick={() => onOpen(reference.key)}
          >
            <div className="truncate text-caption font-medium text-gm-text">{reference.title}</div>
            {reference.preview && <div className="mt-0.5 line-clamp-2 text-micro text-gm-text-tertiary">{reference.preview}</div>}
            <div className="mt-1 text-micro text-gm-primary">打开成果详情</div>
          </button>
        ))}
      </div>
    </div>
  )
}

const ARTIFACT_TYPE_LABELS: Record<ReadingArtifactType, string> = {
  summary: '摘要',
  question_set: '问题集',
  annotation: 'AI 解读',
  note: '阅读笔记',
}

function deriveArtifactTitle(type: ReadingArtifactType, content: string): string {
  // 取正文首行非空文本作为标题，截断到合理长度；不调用模型二次改写
  const firstLine = content
    .split('\n')
    .map((line) => line.replace(/^#+\s*/, '').trim())
    .find((line) => line.length > 0) || ARTIFACT_TYPE_LABELS[type]
  return firstLine.length > 40 ? `${firstLine.slice(0, 40)}…` : firstLine
}

function AiAvatar({
  size,
  animated = true,
  streaming = false,
  visualId,
}: {
  size: 'empty' | 'message'
  animated?: boolean
  streaming?: boolean
  visualId?: string | null
}) {
  const interactive = size === 'message' && animated && !streaming
  const [reaction, setReaction] = useState<AssistantReaction | null>(null)
  const reactionTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    if (!interactive) setReaction(null)
    return () => {
      if (reactionTimer.current !== null) clearTimeout(reactionTimer.current)
    }
  }, [interactive])

  const playReaction = () => {
    if (reactionTimer.current !== null) clearTimeout(reactionTimer.current)
    setReaction((previous) => {
      const choices = (['heart', 'happy', 'wink', 'star', 'shy'] as const).filter((value) => value !== previous)
      return choices[Math.floor(Math.random() * choices.length)]
    })
    reactionTimer.current = setTimeout(() => setReaction(null), 1400)
  }

  const className = size === 'empty'
    ? 'gm-ai-empty-icon-shell w-16 h-16 flex items-center justify-center mb-4'
    : 'gm-ai-avatar w-9 h-9 rounded-xl flex items-center justify-center mr-2 flex-shrink-0'

  // 历史消息头像固定 idle 静态展示，最新回复使用 idle 动画，当前流式消息跟随实时状态。
  const forceIdle = size === 'message' && !streaming
  const spriteClassName = size === 'message' ? `${className} gm-ai-avatar--sprite` : className
  const visual = (
    <AssistantVisual
      visualId={visualId}
      size={size === 'empty' ? 56 : 44}
      state={forceIdle ? 'idle' : undefined}
      animated={animated}
      reaction={interactive ? reaction : null}
    />
  )
  if (interactive) {
    return (
      <button type="button" className={`${spriteClassName} gm-ai-avatar--interactive`}
        aria-label="逗逗 AI 助手" onClick={playReaction}>
        {visual}
      </button>
    )
  }
  return (
    <div className={spriteClassName}>
      {visual}
    </div>
  )
}

function MessageSources({
  sources,
  onOpenSource,
  action,
}: {
  sources: ChatMessageSource[]
  onOpenSource?: (source: LocalChatMessageSource) => void
  action?: React.ReactNode
}) {
  const [expanded, setExpanded] = useState(false)

  return (
    <div className="gm-ai-message-actions">
      <div className="flex items-center justify-between gap-2">
      {sources.length > 0 ? <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((value) => !value)}
        className={`flex items-center gap-1.5 rounded-md px-1 py-1 text-left text-caption text-gm-text-secondary hover:bg-gm-surface-hover focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-gm-primary ${expanded ? 'bg-gm-surface-hover' : ''}`}
      >
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M12 7v14M3 18V5a2 2 0 0 1 2-2h2a5 5 0 0 1 5 4 5 5 0 0 1 5-4h2a2 2 0 0 1 2 2v13h-4a5 5 0 0 0-5 3 5 5 0 0 0-5-3z" /></svg>
        <span>{sources.length} 个来源</span>
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className={`transition-transform ${expanded ? 'rotate-180' : ''}`} aria-hidden="true"><path d="m6 9 6 6 6-6" /></svg>
      </button> : <span />}
      {action}
      </div>
      {expanded && (
        <div className="mt-2 space-y-1">
          {sources.map((source, index) => (
            source.kind === 'memory' ? (
              <div key={`memory-${source.memoryId}-${index}`} title={source.content} className="flex min-w-0 items-start gap-2 rounded-md px-2 py-1 text-micro leading-relaxed text-gm-text-secondary">
                <Brain size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
                <span className="min-w-0"><span className="block font-bold">记忆</span><span className="block truncate text-gm-text-tertiary">{source.content}</span></span>
              </div>
            ) : source.kind === 'web' ? (
              <a
                key={`${source.url}-${index}`}
                href={source.url}
                target="_blank"
                rel="noreferrer"
                className="flex w-full min-w-0 items-start gap-2 rounded-md px-2 py-1 text-left text-micro leading-relaxed text-gm-text-secondary hover:bg-gm-surface hover:text-gm-primary"
                title={[source.title, source.siteName, source.publishedAt, source.url].filter(Boolean).join(' / ')}
              >
                <Globe size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
                <span className="min-w-0"><span className="block truncate font-bold">{source.title}</span><span className="block truncate text-gm-text-tertiary">{[source.siteName, source.publishedAt].filter(Boolean).join(' · ') || source.url}</span></span>
              </a>
            ) : (
              <button
                key={`${source.filePath}-${source.startLine}-${source.endLine}-${index}`}
                type="button"
                disabled={!onOpenSource}
                onClick={() => onOpenSource?.(source)}
                className="flex w-full min-w-0 items-start gap-2 rounded-md px-2 py-1 text-left text-micro leading-relaxed text-gm-text-secondary hover:bg-gm-surface hover:text-gm-primary"
                title={[source.fileName, formatSourceHeading(source), `${source.filePath}:${source.startLine}-${source.endLine}`].filter(Boolean).join(' / ')}
              >
                <FileText size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
                <span className="min-w-0"><span className="block truncate font-bold">{source.fileName}</span>
                <span className="block truncate text-gm-text-tertiary">
                  {[source.titlePath?.[source.titlePath.length - 1] || source.heading, source.startLine === source.endLine ? `L${source.startLine}` : `L${source.startLine}-${source.endLine}`].filter(Boolean).join(' · ')}
                </span></span>
              </button>
            )
          ))}
        </div>
      )}
    </div>
  )
}

function formatSourceHeading(source: LocalChatMessageSource): string {
  if (source.titlePath?.length) return source.titlePath.join(' / ')
  return source.heading || ''
}

const ASSISTANT_MARKDOWN_REMARK_PLUGINS = [remarkGfm, remarkMath, remarkStandaloneDisplayMath]
const ASSISTANT_MARKDOWN_REHYPE_PLUGINS = [rehypeKatex]

const ASSISTANT_MARKDOWN_COMPONENTS: Components = {
  p: ({ children }) => <p className="my-1.5 leading-relaxed">{children}</p>,
  strong: ({ children }) => <strong className="font-bold">{children}</strong>,
  em: ({ children }) => <em className="italic">{children}</em>,
  code: ({ children, className }) => {
    const isBlock = className?.includes('language-')
    if (isBlock) {
      return (
        <div className="gm-ai-markdown-block my-2 rounded-lg bg-gm-canvas border border-gm-border overflow-hidden max-w-full">
          {className && (
            <div className="px-3 py-1 border-b border-gm-border text-micro text-gm-text-secondary font-mono">
              {className.replace('language-', '')}
            </div>
          )}
          <pre className="p-3 m-0 max-w-full overflow-x-auto">
            <code className="font-mono leading-5 whitespace-pre-wrap">{children}</code>
          </pre>
        </div>
      )
    }
    return (
      <code className="px-1.5 py-0.5 rounded bg-gm-canvas text-gm-accent font-mono whitespace-pre-wrap">
        {children}
      </code>
    )
  },
  blockquote: ({ children }) => (
    <blockquote className="pl-3 border-l-3 border-gm-primary my-2 text-gm-text-secondary">
      {children}
    </blockquote>
  ),
  ul: ({ children }) => <ul className="my-1.5 pl-4 space-y-0.5 list-disc">{children}</ul>,
  ol: ({ children }) => <ol className="my-1.5 pl-4 space-y-0.5 list-decimal">{children}</ol>,
  li: ({ children }) => <li className="leading-relaxed">{children}</li>,
  a: ({ href, children }) => (
    <a href={href} className="text-gm-primary hover:underline" target="_blank" rel="noopener noreferrer">
      {children}
    </a>
  ),
  hr: () => <hr className="my-3 border-gm-border" />,
  table: ({ children }) => (
    <div className="gm-ai-markdown-block my-2 overflow-x-auto rounded-lg border border-gm-border">
      <table className="w-full border-collapse">{children}</table>
    </div>
  ),
  th: ({ children }) => (
    <th className="px-2 py-1 text-left font-bold border-b border-gm-border">{children}</th>
  ),
  td: ({ children }) => (
    <td className="px-2 py-1 border-b border-gm-border-subtle">{children}</td>
  ),
  del: ({ children }) => <del className="text-gm-text-tertiary">{children}</del>,
}

const ARTIFACT_MARKDOWN_COMPONENTS: Components = {
  ...ASSISTANT_MARKDOWN_COMPONENTS,
  p: ({ children }) => <p className="my-2 text-caption leading-relaxed">{children}</p>,
  h1: ({ children }) => <h1 className="mt-3.5 mb-1.5 text-caption font-bold text-gm-text">{children}</h1>,
  h2: ({ children }) => <h2 className="mt-3.5 mb-1.5 text-caption font-bold text-gm-text">{children}</h2>,
  h3: ({ children }) => <h3 className="mt-3 mb-1.5 text-caption font-bold text-gm-text">{children}</h3>,
  h4: ({ children }) => <h4 className="mt-3 mb-1.5 text-caption font-bold text-gm-text">{children}</h4>,
  h5: ({ children }) => <h5 className="mt-3 mb-1.5 text-caption font-bold text-gm-text">{children}</h5>,
  h6: ({ children }) => <h6 className="mt-3 mb-1.5 text-caption font-bold text-gm-text">{children}</h6>,
  ul: ({ children }) => <ul className="my-2 space-y-1.5 pl-4 text-caption list-disc">{children}</ul>,
  ol: ({ children }) => <ol className="my-2 space-y-1.5 pl-4 text-caption list-decimal">{children}</ol>,
  li: ({ children }) => <li className="leading-relaxed marker:text-gm-text-tertiary">{children}</li>,
  hr: () => <hr className="my-3.5 border-gm-border-subtle" />,
}

const AssistantMarkdown = memo(function AssistantMarkdown({
  content,
  compact = false,
  animateText = false,
  fadeInitial = false,
}: {
  content: string
  compact?: boolean
  animateText?: boolean
  fadeInitial?: boolean
}) {
  return (
    <div className={`ai-message-content max-w-none min-w-0 overflow-wrap-anywhere [&>*:first-child]:mt-0 [&>*:last-child]:mb-0 ${compact ? 'text-caption text-gm-text-secondary' : ''}`}>
      <AiReplyMarkdown
        remarkPlugins={ASSISTANT_MARKDOWN_REMARK_PLUGINS}
        rehypePlugins={ASSISTANT_MARKDOWN_REHYPE_PLUGINS}
        components={compact ? ARTIFACT_MARKDOWN_COMPONENTS : ASSISTANT_MARKDOWN_COMPONENTS}
        animateText={animateText}
        fadeInitial={fadeInitial}
      >
        {normalizeLatexBlockDelimiters(content)}
      </AiReplyMarkdown>
    </div>
  )
})

function ActionProposalCard({ proposal }: { proposal: ActionProposal }) {
  const reminderUnavailable = proposal.kind === 'create_reading_reminder'
    && !READING_REMINDER_FEATURE_AVAILABLE
  const statusLabel: Record<ActionProposal['status'], string> = {
    pending: '待确认',
    executing: '执行中',
    completed: '已完成',
    rejected: '已拒绝',
    expired: '已过期',
    failed: '执行失败',
  }

  return (
    <div className="animate-slideInUp">
      <div className="rounded-xl p-3" style={{ border: '1px solid var(--gm-warning)', backgroundColor: 'color-mix(in srgb, var(--gm-warning) 8%, transparent)' }}>
        <div className="text-caption font-bold text-gm-text-primary">{proposal.title}</div>
        <div className="mt-1 text-caption text-gm-text-secondary">目标：{proposal.target}</div>
        <div className="mt-2 max-h-32 overflow-auto whitespace-pre-wrap rounded-lg border border-gm-border bg-gm-surface-elevated px-3 py-2 text-caption text-gm-text-primary">
          {proposal.preview}
        </div>
        <div className="mt-2 text-caption text-gm-text-secondary">风险：{proposal.riskDescription}</div>
        <div className="mt-1 text-caption text-gm-text-secondary">
          {proposal.reversible ? '可撤销' : '不可自动撤销'}：{proposal.reversibleDescription}
        </div>
        {proposal.status === 'pending' && reminderUnavailable ? (
          <div className="mt-3 rounded-lg border border-gm-border bg-gm-surface-elevated px-3 py-1.5 text-caption text-gm-text-secondary">
            {READING_REMINDER_DEVELOPMENT_MESSAGE}
          </div>
        ) : proposal.status === 'pending' ? (
          <div className="mt-3 flex gap-2">
            <button
              onClick={() => void import('@/services/actionProposalCommand')
                .then(({ confirmActionProposalCommand }) => confirmActionProposalCommand(proposal.id))}
              className="flex-1 rounded-lg bg-gm-primary px-3 py-1.5 text-caption font-bold text-white transition-opacity hover:opacity-90"
            >
              确认执行
            </button>
            <button
              onClick={() => void import('@/services/actionProposalCommand')
                .then(({ rejectActionProposalCommand }) => rejectActionProposalCommand(proposal.id))}
              className="flex-1 rounded-lg border border-gm-border px-3 py-1.5 text-caption text-gm-text-secondary hover:bg-gm-surface-hover"
            >
              拒绝
            </button>
          </div>
        ) : (
          <div className="mt-3 rounded-lg border border-gm-border bg-gm-surface-elevated px-3 py-1.5 text-caption text-gm-text-secondary">
            {statusLabel[proposal.status]}
          </div>
        )}
      </div>
    </div>
  )
}

function PendingEditCard({ edit, actionable }: { edit: PendingEdit; actionable: boolean }) {
  const rejectPendingEdit = useChatStore((s) => s.rejectPendingEdit)
  const createUndoPendingEdit = useChatStore((s) => s.createUndoPendingEdit)

  return (
    <div className="animate-slideInUp">
      <div className="rounded-xl p-3" style={{ border: '1px solid var(--gm-warning)', backgroundColor: 'color-mix(in srgb, var(--gm-warning) 8%, transparent)' }}>
        <div className="flex items-center gap-2 mb-2">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" style={{ stroke: 'var(--gm-warning)' }} strokeWidth="2">
            <path d="M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z" />
            <line x1="12" y1="9" x2="12" y2="13" />
            <line x1="12" y1="17" x2="12.01" y2="17" />
          </svg>
          <span className="text-caption font-bold" style={{ color: 'var(--gm-warning)' }}>文件修改确认</span>
        </div>
        <p className="text-micro text-gm-text-secondary mb-2">
          AI 要求修改文件「{edit.tabTitle}」中的文本
        </p>
        {edit.changeSummary && (
          <div className="mb-2 rounded-lg border border-gm-border bg-gm-surface px-2 py-1 text-micro text-gm-text-secondary">
            {edit.changeSummary}
          </div>
        )}
        <details className="mb-2">
          <summary className="text-micro text-gm-text-tertiary cursor-pointer hover:text-gm-text-secondary">
            查看变更详情
          </summary>
          <div className="mt-1 rounded-lg bg-gm-canvas border border-gm-border p-2 text-micro font-mono max-h-[150px] overflow-auto">
            <div style={{ color: 'var(--gm-error)' }}>- {edit.oldText.slice(0, 200)}</div>
            <div style={{ color: 'var(--gm-success)' }}>+ {edit.newText.slice(0, 200)}</div>
          </div>
        </details>
        {edit.status === 'applied' ? (
          <div className="space-y-2">
            <div className="rounded-lg bg-gm-surface-elevated border border-gm-border px-3 py-1.5 text-caption text-gm-text-secondary">
              {edit.appliedInline ? '已替换' : '已确认应用'}
            </div>
            <button
              onClick={() => createUndoPendingEdit(edit.id)}
              className="w-full rounded-lg border border-gm-border px-3 py-1.5 text-caption text-gm-text-secondary hover:bg-gm-surface-hover"
            >
              生成撤销确认卡片
            </button>
          </div>
        ) : edit.status === 'rejected' ? (
          <div className="rounded-lg bg-gm-surface-elevated border border-gm-border px-3 py-1.5 text-caption text-gm-text-secondary">
            已拒绝修改
          </div>
        ) : actionable ? (
          <div className="flex gap-2">
          <button onClick={() => applyPendingEditCommand(edit.id)}
            className="flex-1 px-3 py-1.5 rounded-lg bg-gm-primary text-white text-caption font-bold hover:opacity-90 transition-opacity">
            确认应用
          </button>
          <button onClick={() => rejectPendingEdit(edit.id)}
            className="flex-1 px-3 py-1.5 rounded-lg border border-gm-border text-caption text-gm-text-secondary hover:bg-gm-surface-hover">
            拒绝
          </button>
          </div>
        ) : (
          <div className="rounded-lg bg-gm-surface-elevated border border-gm-border px-3 py-1.5 text-caption text-gm-text-secondary">
            待确认的历史修改
          </div>
        )}
      </div>
    </div>
  )
}
