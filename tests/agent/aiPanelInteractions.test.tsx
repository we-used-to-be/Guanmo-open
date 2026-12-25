import { act, fireEvent, render, screen, within } from '@testing-library/react'
import type { ChatMessage } from '@/services/ai/types'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AiPanel } from '@/components/ai/AiPanel'
import { StatusBar } from '@/components/layout/StatusBar'
import { useSidebarContent } from '@/components/layout/useSidebarContent'
import { consumePendingPanelNavigation, OPEN_AI_CHAT_EVENT, OPEN_READING_ARTIFACTS_EVENT, OPEN_READING_REMINDERS_EVENT, requestOpenReadingArtifacts } from '@/services/aiPanelNavigation'
import type { TimelineItem } from '@/stores/chatStore'
import { useChatStore } from '@/stores/chatStore'
import { useAppStore } from '@/stores/appStore'
import { useSettingsStore, syncDesktopCredential } from '@/stores/settingsStore'
import * as secureStorage from '@/services/secureStorage'
import { AI_SHORTCUT_SUBMIT_EVENT, setAiShortcutPrompt } from '@/services/aiContext'
import { aiDropTarget, dropIntoComposer } from '@/services/internalDrag'

const aiChat = vi.hoisted(() => ({
  messages: [
    { id: 'user-1', role: 'user' as const, content: '匿名问题', timestamp: 1 },
    { id: 'assistant-1', parentId: 'user-1', role: 'assistant' as const, content: '匿名回答', timestamp: 2 },
  ] as ChatMessage[],
  streaming: false,
  error: null,
  timeline: [],
  sendMessage: vi.fn(),
  cancelStream: vi.fn(),
}))

const readingArtifacts = vi.hoisted(() => ({
  artifacts: [{
    id: 'artifact-1',
    type: 'summary' as const,
    title: '匿名摘要',
    content: '匿名成果正文',
    structuredContent: {
      question: '这是一个较长的原问题，用来验证阅读成果展开后默认只显示三行内容，并且用户可以根据需要继续展开查看完整问题。为了确保测试稳定，这段问题会明显超过默认收起阈值。',
      references: [
        {
          kind: 'local' as const,
          filePath: 'C:/anonymous/note.md',
          fileName: 'note.md',
          titlePath: ['章节A'],
          startLine: 2,
          endLine: 4,
        },
        {
          kind: 'web' as const,
          title: '匿名网页',
          url: 'https://example.com/anonymous',
          siteName: 'Example',
          publishedAt: '2026-08-10',
        },
      ],
    },
    source: null,
    status: 'active' as const,
    createdAt: 1,
    updatedAt: 1,
  }],
  loading: false,
  filter: 'all' as 'all' | 'summary' | 'question_set' | 'annotation' | 'note',
  query: '',
  page: 1,
  pageSize: 20,
  total: 1,
  selectedId: null,
  anchorStatuses: {},
  loadArtifacts: vi.fn(),
  setFilter: vi.fn(),
  setQuery: vi.fn(),
  setPage: vi.fn(),
  setSelected: vi.fn(),
  deleteArtifact: vi.fn(),
  saveArtifactFromMessage: vi.fn(),
  checkAnchor: vi.fn(),
  resetAnchorStatus: vi.fn(),
}))

const artifactFixture = readingArtifacts.artifacts[0]

function RetainedAiPanel() {
  const open = useAppStore((state) => state.aiPanelOpen)
  const { contentRef, present } = useSidebarContent(open, 'button[aria-label^="打开 AI 助手"]', { keepMounted: true })
  return present ? <div ref={contentRef} aria-hidden={!open}><AiPanel /></div> : null
}

vi.mock('@/hooks/useAiChat', () => ({
  canRetrySelectionAnswer: () => false,
  useAiChat: () => aiChat,
}))

vi.mock('@/services/runtimeCapabilities', () => ({
  isWebRuntime: () => false,
  getRuntimeCapabilities: () => ({ database: true }),
}))

vi.mock('@/stores/readingArtifactsStore', () => ({
  useReadingArtifactsStore: (selector: (state: typeof readingArtifacts) => unknown) => selector(readingArtifacts),
}))

describe('AI 面板视图返回', () => {
  const scrollTo = vi.fn()

  beforeEach(() => {
    aiChat.streaming = false
    aiChat.messages = [
      { id: 'user-1', role: 'user' as const, content: '匿名问题', timestamp: 1 },
      { id: 'assistant-1', parentId: 'user-1', role: 'assistant' as const, content: '匿名回答', timestamp: 2 },
    ]
    aiChat.sendMessage.mockReset()
    aiChat.cancelStream.mockReset()
    useChatStore.getState().setDraftInput('')
    useChatStore.getState().clearContextTags()
    useSettingsStore.getState().updateEditorSettings({ autoSendAiShortcut: false })
    readingArtifacts.artifacts = [artifactFixture]
    readingArtifacts.loading = false
    readingArtifacts.filter = 'all'
    readingArtifacts.query = ''
    readingArtifacts.page = 1
    readingArtifacts.pageSize = 20
    readingArtifacts.total = 1
    aiChat.timeline = []
    useSettingsStore.getState().updateAppearanceSettings({ aiAssistantFontSize: 14, sendMessageAnimationEnabled: false })
    readingArtifacts.setQuery.mockReset()
    readingArtifacts.setPage.mockReset()
    readingArtifacts.saveArtifactFromMessage.mockReset().mockResolvedValue(artifactFixture)
    scrollTo.mockReset()
    Object.defineProperty(HTMLElement.prototype, 'scrollTo', {
      configurable: true,
      value: scrollTo,
    })
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      callback(0)
      return 1
    })
    vi.stubGlobal('cancelAnimationFrame', vi.fn())
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    delete (HTMLElement.prototype as { scrollTo?: unknown }).scrollTo
  })

  it.each([false, true])('仅普通聊天顶栏显示今日回顾，紧凑模式 %s', compact => {
    render(<AiPanel fullscreenDragHandleProps={compact ? {} : undefined} />)
    const review = () => screen.queryByRole('button', { name: '今日回顾' })
    if (compact) expect(review()).toBeNull()
    else expect(review()).toBeInTheDocument()
    fireEvent(window, new Event(OPEN_READING_ARTIFACTS_EVENT))
    expect(screen.getByRole('region', { name: '阅读成果内容' })).toBeInTheDocument()
    expect(review()).toBeNull()
  })

  it.each([false, true])('AI 整个面板共享落放区域，消息区引用不改写草稿，紧凑模式 %s', compact => {
    const props = { onPointerDown: vi.fn(), onPointerMove: vi.fn(), onPointerCancel: vi.fn(), onPointerUp: vi.fn() }
    useChatStore.getState().setDraftInput('已有草稿')
    const { container } = render(<AiPanel fullscreenDragHandleProps={compact ? props : undefined} />)
    const panel = container.querySelector('[data-ai-drop-zone]')!
    const reply = container.querySelector('[data-chat-message-id="assistant-1"]')!
    const composer = container.querySelector('[data-ai-prompt-composer]')!
    expect(aiDropTarget(reply)).toBe(panel)
    expect(aiDropTarget(composer)).toBe(panel)
    expect(aiDropTarget(container)).toBeNull()
    act(() => dropIntoComposer(reply, { kind: 'selection', selection: { title: '文档', text: '选文' } }))
    expect(useChatStore.getState().draftInput).toBe('已有草稿')
    expect(useChatStore.getState().contextTags).toMatchObject([{ type: 'selection', content: '选文' }])
    const dataTransfer = { types: ['application/x-guanmo-file'], getData: () => JSON.stringify({ name: 'a.md', path: 'D:/tmp/a.md' }) }
    fireEvent.dragOver(reply, { dataTransfer })
    expect(panel).toHaveAttribute('data-gm-drop')
    // jsdom 没有 DragEvent 构造器，需要显式保留鼠标事件的 relatedTarget。
    fireEvent(reply, new MouseEvent('dragleave', { bubbles: true, relatedTarget: composer }))
    expect(panel).toHaveAttribute('data-gm-drop')
    fireEvent.drop(composer, { dataTransfer })
    expect(panel).not.toHaveAttribute('data-gm-drop')
    expect(useChatStore.getState().contextTags).toHaveLength(2)
  })

  it('凭据写入未确认时点击发送不会吞掉输入草稿或附件', async () => {
    const previous = useSettingsStore.getState().ai
    useSettingsStore.setState({ ai: { ...previous, baseUrl: 'https://fixture-draft.invalid/v1', chatModel: 'fixture', apiKeyConfigured: true, credentialVersion: 1 } })
    let complete!: (value: { configId: string; configured: boolean }) => void
    const gate = new Promise<{ configId: string; configured: boolean }>(resolve => { complete = resolve })
    const native = vi.spyOn(secureStorage, 'configureApiConnection').mockReturnValueOnce(gate)
    const fixture = { id: 'draft-tag', type: 'selection' as const, title: '匿名选区', content: '待发选区', preview: '待发选区' }
    useChatStore.setState({ draftInput: '待发草稿', contextTags: [fixture] })
    render(<AiPanel />)
    let mutation!: Promise<boolean>
    try {
      act(() => { mutation = syncDesktopCredential('chat', { value: 'synthetic-nonsecret' }) })
      fireEvent.click(screen.getByRole('button', { name: '发送' }))
      expect(aiChat.sendMessage).not.toHaveBeenCalled()
      expect(useChatStore.getState().draftInput).toBe('待发草稿')
      expect(useChatStore.getState().contextTags).toEqual([fixture])
    } finally {
      await act(async () => { complete({ configId: 'fixture', configured: true }); await mutation })
      native.mockRestore()
      useSettingsStore.setState({ ai: previous })
    }
    fireEvent.click(screen.getByRole('button', { name: '发送' }))
    expect(aiChat.sendMessage).toHaveBeenCalledTimes(1)
    expect(useChatStore.getState().draftInput).toBe('')
  })

  it('空会话发送首条长消息时不主动滚到底部', () => {
    useChatStore.getState().clearMessages()
    aiChat.messages = []
    useChatStore.getState().setDraftInput('长消息'.repeat(500))
    const view = render(<AiPanel />)
    fireEvent.click(screen.getByRole('button', { name: '发送' }))
    scrollTo.mockClear()
    aiChat.streaming = true
    aiChat.messages = [{ id: 'first', role: 'user', content: '长消息'.repeat(500), timestamp: 1 }]
    view.rerender(<AiPanel />)
    expect(scrollTo).not.toHaveBeenCalled()
  })

  it.each([false, true])('模式 %s 发送后只滚动足够露出占位，短回复可见时不再移动', (compact) => {
    vi.stubGlobal('matchMedia', () => ({ matches: true, addListener: vi.fn(), removeListener: vi.fn() }))
    const observe = vi.spyOn(ResizeObserver.prototype, 'observe').mockImplementation(() => {})
    const props = { onPointerDown: vi.fn(), onPointerMove: vi.fn(), onPointerUp: vi.fn(), onPointerCancel: vi.fn() }
    useChatStore.getState().clearMessages()
    useChatStore.getState().setDraftInput('问题')
    const view = render(<AiPanel fullscreenDragHandleProps={compact ? props : undefined} />)
    const reply = document.querySelector<HTMLElement>('[data-chat-message-id="assistant-1"]')!
    const container = reply.parentElement!.parentElement!
    Object.defineProperty(container, 'clientHeight', { configurable: true, value: 200 })
    Object.defineProperty(container, 'scrollHeight', { configurable: true, value: 600 })
    vi.spyOn(container, 'getBoundingClientRect').mockReturnValue({ top: 0 } as DOMRect)
    const replyRect = vi.spyOn(reply, 'getBoundingClientRect').mockReturnValue({ top: 170, bottom: 220, height: 50 } as DOMRect)
    if (compact) {
      const composer = container.parentElement!.querySelector<HTMLElement>('[data-ai-prompt-composer]')!
      vi.spyOn(composer, 'getBoundingClientRect').mockReturnValue({ height: 60 } as DOMRect)
      const index = observe.mock.calls.findIndex(([target]) => target === composer)
      const observer = observe.mock.contexts[index] as ResizeObserver
      act(() => (observer as unknown as { _cb: ResizeObserverCallback })._cb([{ target: composer } as ResizeObserverEntry], observer))
    }
    fireEvent.click(screen.getByRole('button', { name: '发送' }))
    aiChat.streaming = true
    aiChat.messages = [...aiChat.messages.slice(0, 1), { ...aiChat.messages[1], content: '正在生成回答' }]
    scrollTo.mockClear()
    view.rerender(<AiPanel fullscreenDragHandleProps={compact ? props : undefined} />)
    expect(scrollTo).toHaveBeenCalledWith({ top: compact ? 98 : 52 })
    scrollTo.mockClear()
    replyRect.mockReturnValue({ top: compact ? 80 : 100, bottom: compact ? 130 : 150, height: 50 } as DOMRect)
    aiChat.streaming = false
    view.rerender(<AiPanel fullscreenDragHandleProps={compact ? props : undefined} />)
    expect(scrollTo).not.toHaveBeenCalled()
    observe.mockRestore()
  })

  it.each([false, true])('模式 %s 的长回复定位到顶部一次，后续更新和结束保持位置', (compact) => {
    vi.stubGlobal('matchMedia', () => ({ matches: true, addListener: vi.fn(), removeListener: vi.fn() }))
    const props = { onPointerDown: vi.fn(), onPointerMove: vi.fn(), onPointerUp: vi.fn(), onPointerCancel: vi.fn() }
    const view = render(<AiPanel fullscreenDragHandleProps={compact ? props : undefined} />)
    const container = document.querySelector<HTMLElement>('[data-chat-message-id="assistant-1"]')!.parentElement!.parentElement!
    Object.defineProperty(container, 'clientHeight', { configurable: true, value: 200 })
    Object.defineProperty(container, 'scrollHeight', { configurable: true, value: 800 })
    const reply = document.querySelector<HTMLElement>('[data-chat-message-id="assistant-1"]')!
    vi.spyOn(container, 'getBoundingClientRect').mockReturnValue({ top: 100 } as DOMRect)
    vi.spyOn(reply, 'getBoundingClientRect').mockReturnValue({ top: 300, bottom: 550, height: 250 } as DOMRect)
    scrollTo.mockClear()
    aiChat.streaming = true
    aiChat.messages = [...aiChat.messages.slice(0, 1), { ...aiChat.messages[1], content: '流式内容' }]
    view.rerender(<AiPanel fullscreenDragHandleProps={compact ? props : undefined} />)
    expect(scrollTo).toHaveBeenCalledWith({ top: compact ? 128 : 200 })
    scrollTo.mockClear()
    aiChat.messages = [...aiChat.messages.slice(0, 1), { ...aiChat.messages[1], content: '继续输出' }]
    view.rerender(<AiPanel fullscreenDragHandleProps={compact ? props : undefined} />)
    aiChat.streaming = false
    view.rerender(<AiPanel fullscreenDragHandleProps={compact ? props : undefined} />)
    expect(scrollTo).not.toHaveBeenCalled()
  })

  it.each([false, true])('模式 %s 的短回复滚入可视区后，结束时不重置位置', (compact) => {
    vi.stubGlobal('matchMedia', () => ({ matches: true, addListener: vi.fn(), removeListener: vi.fn() }))
    const props = { onPointerDown: vi.fn(), onPointerMove: vi.fn(), onPointerUp: vi.fn(), onPointerCancel: vi.fn() }
    const view = render(<AiPanel fullscreenDragHandleProps={compact ? props : undefined} />)
    const container = document.querySelector<HTMLElement>('[data-chat-message-id="assistant-1"]')!.parentElement!.parentElement!
    Object.defineProperty(container, 'clientHeight', { configurable: true, value: 200 })
    Object.defineProperty(container, 'scrollHeight', { configurable: true, value: 500 })
    const reply = document.querySelector<HTMLElement>('[data-chat-message-id="assistant-1"]')!
    vi.spyOn(reply, 'getBoundingClientRect').mockReturnValue({ top: 400, bottom: 480, height: 80 } as DOMRect)
    scrollTo.mockClear()
    aiChat.streaming = true
    aiChat.messages = [...aiChat.messages.slice(0, 1), { ...aiChat.messages[1], content: '短回复' }]
    view.rerender(<AiPanel fullscreenDragHandleProps={compact ? props : undefined} />)
    expect(scrollTo).toHaveBeenCalledWith({ top: 312 })
    scrollTo.mockClear()
    aiChat.streaming = false
    view.rerender(<AiPanel fullscreenDragHandleProps={compact ? props : undefined} />)
    expect(scrollTo).not.toHaveBeenCalled()
  })

  it.each([false, true])('图形回复高度收缩后不保留 SVG 源码的空白，结束流也不抢回视口（已上翻：%s）', (readHistory) => {
    const observe = vi.spyOn(ResizeObserver.prototype, 'observe').mockImplementation(() => {})
    try {
      const view = render(<AiPanel />)
      const reply = view.container.querySelector<HTMLElement>('[data-chat-message-id="assistant-1"]')!
      const container = reply.closest<HTMLElement>('.gm-ai-chat-viewport')!
      Object.defineProperty(container, 'clientHeight', { configurable: true, value: 500 })
      // jsdom has no layout. Supply the content's natural height while honoring an
      // inline minimum just as a browser would when long source becomes a figure.
      let naturalHeight = 2400
      vi.spyOn(reply, 'getBoundingClientRect').mockImplementation(() => {
        const height = Math.max(naturalHeight, parseFloat(reply.style.minHeight) || 0)
        return { top: 0, bottom: height, height } as DOMRect
      })
      aiChat.streaming = true
      view.rerender(<AiPanel />)
      const index = observe.mock.calls.findLastIndex(([target]) => target === reply)
      const observer = observe.mock.contexts[index] as ResizeObserver & { _cb: ResizeObserverCallback }
      const notifySize = () => act(() => observer._cb([{ target: reply } as ResizeObserverEntry], observer))
      notifySize()
      if (readHistory) fireEvent.wheel(container, { deltaY: -100 })
      scrollTo.mockClear()
      naturalHeight = 164
      notifySize()
      aiChat.streaming = false
      view.rerender(<AiPanel />)
      expect(reply.getBoundingClientRect().height).toBe(naturalHeight)
      expect(scrollTo).not.toHaveBeenCalled()
    } finally {
      observe.mockRestore()
    }
  })

  it('回复结束后高度继续变化时，仍校正短回复底部', () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true, addListener: vi.fn(), removeListener: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn() }))
    const observe = vi.spyOn(ResizeObserver.prototype, 'observe').mockImplementation(() => {})
    const view = render(<AiPanel />)
    const reply = document.querySelector<HTMLElement>('[data-chat-message-id="assistant-1"]')!
    const container = reply.parentElement!.parentElement!
    Object.defineProperty(container, 'clientHeight', { configurable: true, value: 200 })
    vi.spyOn(container, 'getBoundingClientRect').mockReturnValue({ top: 0 } as DOMRect)
    const rect = vi.spyOn(reply, 'getBoundingClientRect').mockReturnValue({ top: 80, bottom: 180, height: 100 } as DOMRect)
    aiChat.streaming = true
    aiChat.messages = [...aiChat.messages.slice(0, 1), { ...aiChat.messages[1], content: '短回复' }]
    view.rerender(<AiPanel />)
    aiChat.streaming = false
    view.rerender(<AiPanel />)
    scrollTo.mockClear()
    rect.mockReturnValue({ top: 80, bottom: 230, height: 150 } as DOMRect)
    const index = observe.mock.calls.findLastIndex(([target]) => target === reply)
    const observer = observe.mock.contexts[index] as ResizeObserver
    act(() => (observer as unknown as { _cb: ResizeObserverCallback })._cb([{ target: reply } as ResizeObserverEntry], observer))
    expect(scrollTo).toHaveBeenCalledWith({ top: 62 })
    observe.mockRestore()
  })

  it('回复滚动动画期间尺寸变化不会跳到底部，并追随最终高度', () => {
    vi.stubGlobal('matchMedia', () => ({ matches: false, addListener: vi.fn(), removeListener: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn() }))
    let frameTime = performance.now()
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => frameTime)
    const frames = new Map<number, FrameRequestCallback>()
    let frameId = 0
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { frames.set(++frameId, callback); return frameId })
    vi.stubGlobal('cancelAnimationFrame', (id: number) => { frames.delete(id) })
    const flush = () => { const pending = [...frames.values()]; frames.clear(); act(() => pending.forEach((callback) => callback(frameTime))) }
    const observe = vi.spyOn(ResizeObserver.prototype, 'observe').mockImplementation(() => {})
    const view = render(<AiPanel />)
    flush()
    const reply = document.querySelector<HTMLElement>('[data-chat-message-id="assistant-1"]')!
    const container = reply.parentElement!.parentElement!
    Object.defineProperty(container, 'clientHeight', { configurable: true, value: 200 })
    vi.spyOn(container, 'getBoundingClientRect').mockReturnValue({ top: 0 } as DOMRect)
    let height = 100
    vi.spyOn(reply, 'getBoundingClientRect').mockImplementation(() => ({ top: 150 - container.scrollTop, bottom: 150 - container.scrollTop + height, height } as DOMRect))
    aiChat.streaming = true
    aiChat.messages = [...aiChat.messages.slice(0, 1), { ...aiChat.messages[1], content: '短回复' }]
    view.rerender(<AiPanel />)
    flush()
    aiChat.streaming = false
    view.rerender(<AiPanel />)
    flush()
    frameTime += 200
    flush()
    const before = container.scrollTop
    height = 140
    scrollTo.mockClear()
    const index = observe.mock.calls.findLastIndex(([target]) => target === reply)
    const observer = observe.mock.contexts[index] as ResizeObserver
    act(() => (observer as unknown as { _cb: ResizeObserverCallback })._cb([{ target: reply } as ResizeObserverEntry], observer))
    flush()
    expect(scrollTo).toHaveBeenCalledWith({ top: 122 })
    expect(scrollTo).not.toHaveBeenCalledWith({ top: container.scrollHeight })
    expect(container.scrollTop).toBeGreaterThanOrEqual(before)
    clock.mockRestore()
    observe.mockRestore()
  })

  it('Agent 状态链路浮层打开时不改变消息列表位置', () => {
    aiChat.timeline = [{ id: 'timeline', type: 'done', label: '完成', timestamp: 1 }]
    render(<AiPanel />)
    const reply = document.querySelector<HTMLElement>('[data-chat-message-id="assistant-1"]')!
    const container = reply.parentElement!.parentElement!
    container.scrollTop = 120
    const initialStyle = container.style.cssText
    fireEvent.click(screen.getByRole('button', { name: 'Agent 状态链路' }))
    expect(screen.getByRole('dialog', { name: 'Agent 状态链路' })).toHaveClass('absolute')
    expect(container.scrollTop).toBe(120)
    expect(container.style.cssText).toBe(initialStyle)
  })

  it('普通模式可见区域缩小时重新判断流式回复高度', () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true, addListener: vi.fn(), removeListener: vi.fn() }))
    const observe = vi.spyOn(ResizeObserver.prototype, 'observe').mockImplementation(() => {})
    const view = render(<AiPanel />)
    const reply = document.querySelector<HTMLElement>('[data-chat-message-id="assistant-1"]')!
    const container = reply.parentElement!.parentElement!
    const observer = observe.mock.contexts[observe.mock.calls.findIndex(([target]) => target === container)] as ResizeObserver
    Object.defineProperty(container, 'clientHeight', { configurable: true, value: 300 })
    Object.defineProperty(container, 'scrollHeight', { configurable: true, value: 800 })
    vi.spyOn(container, 'getBoundingClientRect').mockReturnValue({ top: 100 } as DOMRect)
    vi.spyOn(reply, 'getBoundingClientRect').mockReturnValue({ top: 300, bottom: 550, height: 250 } as DOMRect)
    aiChat.streaming = true
    aiChat.messages = [...aiChat.messages.slice(0, 1), { ...aiChat.messages[1], content: '流式内容' }]
    view.rerender(<AiPanel />)
    scrollTo.mockClear()
    Object.defineProperty(container, 'clientHeight', { configurable: true, value: 200 })
    act(() => (observer as unknown as { _cb: ResizeObserverCallback })._cb([{ target: container } as ResizeObserverEntry], observer))
    expect(scrollTo).toHaveBeenCalledWith({ top: 200 })
    observe.mockRestore()
  })

  it('小窗接近一屏的回复结束时避开顶部模糊区域和底部留白', () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true, addListener: vi.fn(), removeListener: vi.fn() }))
    const props = { onPointerDown: vi.fn(), onPointerMove: vi.fn(), onPointerUp: vi.fn(), onPointerCancel: vi.fn() }
    const view = render(<AiPanel fullscreenDragHandleProps={props} />)
    const reply = document.querySelector<HTMLElement>('[data-chat-message-id="assistant-1"]')!
    const container = reply.parentElement!.parentElement!
    Object.defineProperty(container, 'clientHeight', { configurable: true, value: 300 })
    Object.defineProperty(container, 'scrollHeight', { configurable: true, value: 700 })
    vi.spyOn(container, 'getBoundingClientRect').mockReturnValue({ top: 100 } as DOMRect)
    const replyRect = vi.spyOn(reply, 'getBoundingClientRect').mockReturnValue({ top: 450, bottom: 650, height: 200 } as DOMRect)
    aiChat.streaming = true
    aiChat.messages = [...aiChat.messages.slice(0, 1), { ...aiChat.messages[1], content: '流式内容' }]
    scrollTo.mockClear()
    view.rerender(<AiPanel fullscreenDragHandleProps={props} />)
    expect(scrollTo).toHaveBeenCalledWith({ top: 278 })
    scrollTo.mockClear()
    replyRect.mockReturnValue({ top: 450, bottom: 710, height: 260 } as DOMRect)
    aiChat.streaming = false
    view.rerender(<AiPanel fullscreenDragHandleProps={props} />)
    expect(scrollTo).not.toHaveBeenCalled()
    scrollTo.mockClear()
    aiChat.messages = [...aiChat.messages.slice(0, 1), { ...aiChat.messages[1], content: '完成后的内容' }]
    view.rerender(<AiPanel fullscreenDragHandleProps={props} />)
    expect(scrollTo).not.toHaveBeenCalled()
  })

  it('小窗流式期间手动滚动后，回复结束不再自动滚动', () => {
    const props = { onPointerDown: vi.fn(), onPointerMove: vi.fn(), onPointerUp: vi.fn(), onPointerCancel: vi.fn() }
    const view = render(<AiPanel fullscreenDragHandleProps={props} />)
    const container = document.querySelector<HTMLElement>('[data-chat-message-id="assistant-1"]')!.parentElement!.parentElement!
    Object.defineProperty(container, 'clientHeight', { configurable: true, value: 200 })
    aiChat.streaming = true
    aiChat.messages = [...aiChat.messages.slice(0, 1), { ...aiChat.messages[1], content: '短回复' }]
    view.rerender(<AiPanel fullscreenDragHandleProps={props} />)
    fireEvent.wheel(container)
    scrollTo.mockClear()
    aiChat.streaming = false
    view.rerender(<AiPanel fullscreenDragHandleProps={props} />)
    expect(scrollTo).not.toHaveBeenCalled()
  })

  it('小窗流式回复定位后允许用户中断后续跟随', () => {
    const frameTime = performance.now()
    const frames = new Map<number, FrameRequestCallback>()
    let frameId = 0
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { frames.set(++frameId, callback); return frameId })
    vi.stubGlobal('cancelAnimationFrame', (id: number) => { frames.delete(id) })
    const flush = () => { const pending = [...frames.values()]; frames.clear(); act(() => pending.forEach((callback) => callback(frameTime))) }
    const props = { onPointerDown: vi.fn(), onPointerMove: vi.fn(), onPointerUp: vi.fn(), onPointerCancel: vi.fn() }
    const view = render(<AiPanel fullscreenDragHandleProps={props} />)
    flush()
    scrollTo.mockClear()
    const reply = document.querySelector<HTMLElement>('[data-chat-message-id="assistant-1"]')!
    const container = reply.parentElement!.parentElement!
    Object.defineProperty(container, 'clientHeight', { configurable: true, value: 200 })
    Object.defineProperty(container, 'scrollHeight', { configurable: true, value: 500 })
    vi.spyOn(reply, 'getBoundingClientRect').mockReturnValue({ top: 400, bottom: 480, height: 80 } as DOMRect)
    aiChat.streaming = true
    aiChat.messages = [...aiChat.messages.slice(0, 1), { ...aiChat.messages[1], content: '短回复' }]
    view.rerender(<AiPanel fullscreenDragHandleProps={props} />)
    flush()
    expect(scrollTo).toHaveBeenCalledWith({ top: 312 })
    scrollTo.mockClear()
    aiChat.streaming = false
    view.rerender(<AiPanel fullscreenDragHandleProps={props} />)
    flush()
    fireEvent.wheel(container)
    flush()
    expect(scrollTo).not.toHaveBeenCalled()
  })

  it('流式输出时手动滚动暂停跟随，回到底部后恢复', () => {
    let now = Date.now()
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now)
    vi.stubGlobal('matchMedia', () => ({ matches: true, addListener: vi.fn(), removeListener: vi.fn() }))
    const view = render(<AiPanel />)
    const reply = document.querySelector<HTMLElement>('[data-chat-message-id="assistant-1"]')!
    const container = reply.parentElement!.parentElement!
    Object.defineProperty(container, 'clientHeight', { configurable: true, value: 200 })
    Object.defineProperty(container, 'scrollHeight', { configurable: true, value: 500 })
    vi.spyOn(reply, 'getBoundingClientRect').mockImplementation(() => ({
      top: 400 - container.scrollTop,
      bottom: 480 - container.scrollTop,
      height: 80,
    } as DOMRect))
    aiChat.streaming = true
    aiChat.messages = [...aiChat.messages.slice(0, 1), { ...aiChat.messages[1], content: '流式内容' }]
    view.rerender(<AiPanel />)
    fireEvent.wheel(container)
    scrollTo.mockClear()
    aiChat.messages = [...aiChat.messages.slice(0, 1), { ...aiChat.messages[1], content: '用户阅读历史' }]
    view.rerender(<AiPanel />)
    expect(scrollTo).not.toHaveBeenCalled()
    now += 1000
    container.scrollTop = 300
    fireEvent.scroll(container)
    aiChat.messages = [...aiChat.messages.slice(0, 1), { ...aiChat.messages[1], content: '回到底部后继续输出' }]
    view.rerender(<AiPanel />)
    expect(scrollTo).toHaveBeenCalledWith({ top: 312 })
    scrollTo.mockClear()
    aiChat.streaming = false
    view.rerender(<AiPanel />)
    expect(scrollTo).not.toHaveBeenCalled()
    clock.mockRestore()
  })

  it('流式期间全屏重新挂载后保留手动上翻位置', () => {
    const fullscreen = useAppStore.getState().isFullscreen
    aiChat.streaming = true
    const sidebar = render(<AiPanel />)
    const container = sidebar.container.querySelector<HTMLElement>('.gm-ai-chat-viewport')!
    container.scrollTop = 120
    fireEvent.wheel(container)

    act(() => useAppStore.setState({ isFullscreen: !fullscreen }))
    sidebar.unmount()
    scrollTo.mockClear()
    const popup = render(<AiPanel fullscreenDragHandleProps={{}} />)
    expect(popup.container.querySelector('.gm-ai-chat-viewport')?.scrollTop).toBe(120)
    expect(scrollTo).not.toHaveBeenCalled()

    popup.unmount()
    act(() => useAppStore.setState({ isFullscreen: fullscreen }))
    act(() => useChatStore.getState().clearMessages())
  })

  it('收起侧栏时暂停最新回复的头像动画，重开后恢复', () => {
    const previousOpen = useAppStore.getState().aiPanelOpen
    useAppStore.setState({ aiPanelOpen: true })
    const view = render(<AiPanel />)
    const message = view.container.querySelector('[data-chat-message-id="assistant-1"]')
    try {
      expect(message?.querySelector('[data-animated="true"]')).toBeTruthy()
      act(() => useAppStore.getState().closeAiPanel())
      expect(message?.querySelector('[data-animated="false"]')).toBeTruthy()
      expect(message?.textContent).toContain('匿名回答')
      act(() => useAppStore.getState().toggleAiPanel())
      expect(message?.querySelector('[data-animated="true"]')).toBeTruthy()
    } finally {
      act(() => useAppStore.setState({ aiPanelOpen: previousOpen }))
    }
  })

  it('普通模式移除顶部导航，切回聊天保留滚动位置', () => {
    render(<AiPanel />)
    const container = document.querySelector<HTMLElement>('.overflow-y-auto')!
    Object.defineProperty(container, 'scrollHeight', { configurable: true, value: 960 })

    fireEvent(window, new Event(OPEN_READING_ARTIFACTS_EVENT))
    expect(screen.getByRole('region', { name: '阅读成果内容' }).closest('.overflow-hidden')).toBeInTheDocument()
    scrollTo.mockClear()
    fireEvent(window, new Event(OPEN_AI_CHAT_EVENT))

    expect(scrollTo).not.toHaveBeenCalled()
    expect(screen.queryByTitle('返回')).toBeNull()
    expect(screen.queryByTitle('阅读成果')).toBeNull()
    expect(screen.queryByTitle('阅读提醒（功能开发中）')).toBeNull()
  })

  it('Agent 状态链路通过浮层查看，Esc 恢复焦点且切换阅读成果后关闭', () => {
    aiChat.timeline = [{ id: 'timeline-1', type: 'done', label: '生成回答完成', timestamp: 1 } as TimelineItem]
    render(<AiPanel />)

    const trigger = screen.getByRole('button', { name: 'Agent 状态链路' })
    fireEvent.click(trigger)
    expect(screen.getByRole('dialog', { name: 'Agent 状态链路' })).toHaveTextContent('生成回答完成')
    expect(screen.getByRole('dialog', { name: 'Agent 状态链路' })).toHaveFocus()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('dialog', { name: 'Agent 状态链路' })).not.toBeInTheDocument()
    expect(trigger).toHaveFocus()

    fireEvent.click(trigger)
    fireEvent(window, new Event(OPEN_READING_ARTIFACTS_EVENT))
    expect(screen.queryByRole('dialog', { name: 'Agent 状态链路' })).not.toBeInTheDocument()
  })

  it('状态入口固定宽度并实时展示真实状态，空链路可展开和关闭', () => {
    aiChat.timeline = []
    aiChat.streaming = true
    const view = render(<AiPanel />)
    const trigger = screen.getByRole('button', { name: 'Agent 状态链路' })
    expect(trigger).toHaveTextContent('思考中')
    expect(trigger).toHaveClass('w-[68px]')
    fireEvent.click(trigger)
    expect(screen.getByRole('dialog', { name: 'Agent 状态链路' })).toHaveTextContent('暂无 Agent 阶段记录')
    aiChat.timeline = [{ id: 'one', type: 'local_search_start', label: '检索资料', timestamp: 1 }]
    view.rerender(<AiPanel />)
    expect(trigger).toHaveTextContent('执行中')
    expect(screen.getByRole('dialog', { name: 'Agent 状态链路' })).toHaveTextContent('检索资料')
    aiChat.timeline = [{ id: 'two', type: 'answer_streaming', label: '生成回答', timestamp: 2 }]
    view.rerender(<AiPanel />)
    expect(trigger).toHaveTextContent('回复中')
    fireEvent.click(trigger)
    expect(screen.queryByRole('dialog', { name: 'Agent 状态链路' })).not.toBeInTheDocument()
    aiChat.streaming = false
    aiChat.timeline = [{ id: 'three', type: 'done', label: '完成', timestamp: 3 }]
    view.rerender(<AiPanel />)
    expect(trigger).toHaveTextContent('已完成')
    aiChat.timeline = []
    view.rerender(<AiPanel />)
    expect(screen.queryByRole('button', { name: 'Agent 状态链路' })).not.toBeInTheDocument()
    aiChat.timeline = [{ id: 'four', type: 'error', label: '请求失败', timestamp: 4 }]
    view.rerender(<AiPanel />)
    const errorTrigger = screen.getByRole('button', { name: 'Agent 状态链路' })
    expect(errorTrigger).toHaveTextContent('异常')
    fireEvent.click(errorTrigger)
    expect(screen.getByRole('img', { name: '异常' })).toBeInTheDocument()
  })

  it('全屏小窗隐藏 Agent 状态链路入口', () => {
    aiChat.timeline = [{ id: 'cancelled', type: 'cancelled', label: '已停止生成', timestamp: 1 }]
    render(<AiPanel fullscreenDragHandleProps={{ onPointerDown: vi.fn() }} />)
    expect(screen.queryByRole('button', { name: 'Agent 状态链路' })).not.toBeInTheDocument()
    expect(screen.queryByRole('dialog', { name: 'Agent 状态链路' })).not.toBeInTheDocument()
  })

  it('阅读成果首次访问后切换聊天和提醒仍保留页面与滚动位置', () => {
    render(<AiPanel />)
    expect(screen.queryByRole('region', { name: '阅读成果内容', hidden: true })).toBeNull()
    fireEvent(window, new Event(OPEN_READING_ARTIFACTS_EVENT))
    const region = screen.getByRole('region', { name: '阅读成果内容' })
    region.scrollTop = 420
    fireEvent(window, new Event(OPEN_AI_CHAT_EVENT))
    expect(region).toBeInTheDocument()
    expect(region).not.toBeVisible()
    fireEvent(window, new Event(OPEN_READING_REMINDERS_EVENT))
    expect(region).toBeInTheDocument()
    fireEvent(window, new Event(OPEN_READING_ARTIFACTS_EVENT))
    expect(screen.getByRole('region', { name: '阅读成果内容' })).toBe(region)
    expect(region.scrollTop).toBe(420)
    expect(region).toBeVisible()
  })

  it('快捷提问发送前先渲染聊天界面，并保留阅读成果', () => {
    render(<AiPanel />)
    fireEvent(window, new Event(OPEN_READING_ARTIFACTS_EVENT))
    const region = screen.getByRole('region', { name: '阅读成果内容' })
    useChatStore.getState().setDraftInput('解释选中文本')
    aiChat.sendMessage.mockImplementationOnce(() => {
      expect(screen.getByText('AI 助手')).toBeVisible()
      expect(screen.getByPlaceholderText('输入消息... (Enter 发送)')).toBeVisible()
      expect(region).not.toBeVisible()
    })
    act(() => window.dispatchEvent(new Event(AI_SHORTCUT_SUBMIT_EVENT)))
    expect(aiChat.sendMessage).toHaveBeenCalledTimes(1)
    expect(aiChat.sendMessage).toHaveBeenCalledWith('解释选中文本', undefined, undefined, undefined, 'off')
    expect(region).toBeInTheDocument()
  })

  it('旧设置关闭自动发送时快捷提问仍会发送', () => {
    vi.useFakeTimers()
    useSettingsStore.getState().updateEditorSettings({ autoSendAiShortcut: false })
    render(<AiPanel />)
    fireEvent(window, new Event(OPEN_READING_ARTIFACTS_EVENT))
    act(() => setAiShortcutPrompt('解释选中文本'))
    act(() => vi.runOnlyPendingTimers())
    expect(screen.getByText('AI 助手')).toBeVisible()
    expect(useChatStore.getState().draftInput).toBe('')
    expect(aiChat.sendMessage).toHaveBeenCalledTimes(1)
    useChatStore.getState().setDraftInput('')
  })

  it('打开助手时保留普通草稿，不自动发送', () => {
    vi.useFakeTimers()
    useChatStore.getState().setDraftInput('尚未发送的草稿')
    render(<AiPanel />)
    act(() => vi.runOnlyPendingTimers())
    expect(aiChat.sendMessage).not.toHaveBeenCalled()
    expect(useChatStore.getState().draftInput).toBe('尚未发送的草稿')
    useChatStore.getState().setDraftInput('')
  })

  it('关闭面板后从底部重开阅读成果仍使用同一页面和滚动位置', () => {
    vi.useFakeTimers()
    useAppStore.getState().closeAiPanel()
    render(<><StatusBar /><RetainedAiPanel /></>)
    expect(screen.queryByText('AI 助手')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '打开阅读成果' }))
    act(() => vi.runOnlyPendingTimers())
    const region = screen.getByRole('region', { name: '阅读成果内容' })
    region.scrollTop = 520
    fireEvent.click(screen.getByTitle('关闭面板'))
    act(() => vi.advanceTimersByTime(300))
    expect(region).toBeInTheDocument()
    expect(region.closest('[aria-hidden="true"]')).not.toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '打开阅读成果' }))
    act(() => vi.runOnlyPendingTimers())
    expect(screen.getByRole('region', { name: '阅读成果内容' })).toBe(region)
    expect(region.scrollTop).toBe(520)
  })

  it('开启自动发送时快捷提问从阅读成果切到聊天且只发送一次', () => {
    vi.useFakeTimers()
    useSettingsStore.getState().updateEditorSettings({ autoSendAiShortcut: true })
    render(<AiPanel />)
    fireEvent(window, new Event(OPEN_READING_ARTIFACTS_EVENT))
    act(() => setAiShortcutPrompt('解释选中文本'))
    act(() => vi.runOnlyPendingTimers())
    expect(screen.getByText('AI 助手')).toBeVisible()
    expect(aiChat.sendMessage).toHaveBeenCalledTimes(1)
    act(() => vi.advanceTimersByTime(150))
    expect(aiChat.sendMessage).toHaveBeenCalledTimes(1)
    expect(useChatStore.getState().draftInput).toBe('')
  })

  it('底部提醒、阅读成果和 AI 入口按当前页面切换或收起侧边栏', () => {
    vi.useFakeTimers()
    useAppStore.getState().closeAiPanel()
    render(<><StatusBar /><AiPanel /></>)

    const aiButton = screen.getByRole('button', { name: /打开 AI 助手/ })
    const artifactsButton = screen.getByRole('button', { name: '打开阅读成果' })
    const remindersButton = screen.getByRole('button', { name: '打开阅读提醒' })
    expect(remindersButton.compareDocumentPosition(artifactsButton) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    const flushNavigation = () => act(() => { vi.runOnlyPendingTimers() })

    fireEvent.click(aiButton)
    flushNavigation()
    expect(useAppStore.getState().aiPanelOpen).toBe(true)
    expect(screen.getByText('AI 助手')).toBeInTheDocument()

    fireEvent.click(artifactsButton)
    flushNavigation()
    expect(screen.getByText('阅读成果')).toBeInTheDocument()
    expect(useAppStore.getState().aiPanelOpen).toBe(true)

    fireEvent.click(aiButton)
    flushNavigation()
    expect(screen.getByText('AI 助手')).toBeInTheDocument()
    expect(useAppStore.getState().aiPanelOpen).toBe(true)

    fireEvent.click(aiButton)
    flushNavigation()
    expect(useAppStore.getState().aiPanelOpen).toBe(false)

    fireEvent.click(artifactsButton)
    flushNavigation()
    expect(screen.getByText('阅读成果')).toBeInTheDocument()
    fireEvent.click(artifactsButton)
    flushNavigation()
    expect(useAppStore.getState().aiPanelOpen).toBe(false)

    fireEvent.click(remindersButton)
    flushNavigation()
    expect(useAppStore.getState().aiPanelOpen).toBe(true)
    expect(screen.getByText('阅读提醒')).toBeInTheDocument()
    fireEvent.click(artifactsButton)
    flushNavigation()
    expect(screen.getByText('阅读成果')).toBeInTheDocument()
    fireEvent.click(remindersButton)
    flushNavigation()
    expect(screen.getByText('阅读提醒')).toBeInTheDocument()
    fireEvent.click(remindersButton)
    flushNavigation()
    expect(useAppStore.getState().aiPanelOpen).toBe(false)
  })

  it('全屏固定三个导航入口，切换选中态且不触发拖动', () => {
    if (!useAppStore.getState().aiPanelOpen) useAppStore.getState().toggleAiPanel()
    const onPointerDown = vi.fn()
    render(<AiPanel fullscreenDragHandleProps={{
      onPointerDown, onPointerMove: vi.fn(), onPointerUp: vi.fn(), onPointerCancel: vi.fn(),
    }} />)
    expect(screen.queryByRole('navigation', { name: '侧栏页面' })).toBeNull()
    expect(screen.queryByTitle('清空对话')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '切换页面' }), { detail: 1 })
    const nav = screen.getByRole('navigation', { name: '侧栏页面' })
    const buttons = within(nav).getAllByRole('button')
    expect(buttons.map((button) => button.textContent)).toEqual(['AI 助手', '阅读成果', '阅读提醒'])
    expect(buttons[0]).toHaveAttribute('aria-current', 'page')
    for (const index of [1, 2, 0]) {
      fireEvent.pointerDown(buttons[index])
      fireEvent.click(buttons[index])
      expect(buttons[index]).toHaveAttribute('aria-current', 'page')
      expect(within(nav).getAllByRole('button')).toEqual(buttons)
      expect(buttons.filter((button) => button.getAttribute('aria-current') === 'page')).toHaveLength(1)
    }
    expect(onPointerDown).not.toHaveBeenCalled()
    expect(screen.queryByTitle('返回')).toBeNull()
    expect(screen.queryByTitle('关闭面板')).toBeNull()
    const dragArea = screen.getByLabelText('拖动 AI 助手')
    fireEvent.pointerDown(dragArea)
    expect(onPointerDown).toHaveBeenCalledOnce()
    act(() => useAppStore.getState().closeAiPanel())
    expect(useAppStore.getState().aiPanelOpen).toBe(false)
  })

  it('侧边栏懒加载前会保留阅读成果导航意图', () => {
    requestOpenReadingArtifacts()
    expect(consumePendingPanelNavigation()).toEqual({ mode: 'open', view: 'artifacts' })
  })

  it('AI 助手字号会同步应用到消息和输入框', () => {
    render(<AiPanel />)

    const panel = document.querySelector('.gm-instant-color') as HTMLElement
    const userBubble = screen.getByText('匿名问题').closest('.select-text') as HTMLElement
    const assistantBubble = screen.getByText('匿名回答').closest('.select-text') as HTMLElement
    const input = screen.getByPlaceholderText('输入消息... (Enter 发送)') as HTMLTextAreaElement

    expect(panel.style.getPropertyValue('--gm-ai-chat-font-size')).toBe('14px')
    expect(panel.style.getPropertyValue('--gm-ai-chat-meta-font-size')).toBe('calc(14px - 2px)')
    expect(userBubble.style.fontSize).toBe('var(--gm-ai-chat-font-size)')
    expect(assistantBubble.style.fontSize).toBe('var(--gm-ai-chat-font-size)')
    expect(input.style.fontSize).toBe('var(--gm-ai-chat-font-size)')

    act(() => {
      useSettingsStore.getState().updateAppearanceSettings({ aiAssistantFontSize: 18 })
    })

    expect(panel.style.getPropertyValue('--gm-ai-chat-font-size')).toBe('18px')
    expect(panel.style.getPropertyValue('--gm-ai-chat-meta-font-size')).toBe('calc(18px - 2px)')
  })

  it.each(['selection', 'rag', 'web', 'mixed'] as const)('按parentId显示并保存%s回复的原始选区，候选/引用保持分离', async (mode) => {
    const sources: ChatMessage['sources'] = mode === 'selection' ? [] : [
      ...(mode !== 'web' ? [{ kind: 'local' as const, filePath: 'C:/anonymous/Rag.md', fileName: 'Rag.md', startLine: 8, endLine: 9 }] : []),
      ...(mode !== 'rag' ? [{ kind: 'web' as const, title: '检索网页', url: 'https://example.com' }] : []),
    ]
    aiChat.messages = [
      { id: 'user-old', role: 'user', content: '旧问题', tags: [{ type: 'selection', title: '旧选区', filePath: null, content: '旧轮文本', preview: '旧轮文本' }] },
      { id: 'user-1', role: 'user', content: '当轮问题', tags: [
        { type: 'selection', title: 'A.md', filePath: 'C:/anonymous/A.md', content: '当轮选中文本', preview: '预览', startLine: 2, endLine: 3 },
        { type: 'selection', title: 'A.md', filePath: 'C:/anonymous/A.md', content: '当轮第二选区', preview: '预览', startLine: 5, endLine: 6 },
      ] },
      { id: 'assistant-1', parentId: 'user-1', role: 'assistant', content: '匿名回答', sources, referencedSourceIds: sources.length ? ['S1'] : [] },
    ]
    useChatStore.getState().addContextTag({ type: 'selection', title: '新草稿', filePath: null, content: '不能用的当前选区', preview: '新草稿' })
    render(<AiPanel />)
    const assistant = document.querySelector('[data-chat-message-id="assistant-1"]')!
    const contextToggle = within(assistant as HTMLElement).getByRole('button', { name: /^\d+ 个来源$/ })
    expect(contextToggle).toHaveAttribute('aria-expanded', 'false')
    expect(within(assistant as HTMLElement).queryByText('当轮选中文本')).not.toBeInTheDocument()
    fireEvent.click(contextToggle)
    expect(contextToggle).toHaveAttribute('aria-expanded', 'true')
    expect(within(assistant as HTMLElement).getByTitle('A.md / C:/anonymous/A.md:2-3')).toBeInTheDocument()
    expect(within(assistant as HTMLElement).getByTitle('A.md / C:/anonymous/A.md:5-6')).toBeInTheDocument()
    expect(assistant).not.toHaveTextContent('原始选区')
    expect(within(assistant as HTMLElement).queryByText('当轮选中文本')).not.toBeInTheDocument()
    expect(within(assistant as HTMLElement).queryByText('当轮第二选区')).not.toBeInTheDocument()
    expect(assistant).not.toHaveTextContent('旧轮文本')
    expect(assistant).not.toHaveTextContent('不能用的当前选区')
    fireEvent.click(within(assistant as HTMLElement).getByRole('button', { name: '保存回复' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '摘要' }))
    expect(readingArtifacts.saveArtifactFromMessage).toHaveBeenCalledWith(expect.objectContaining({
      question: '当轮问题', sources, referencedSourceIds: sources.length ? ['S1'] : [],
      originalSelections: [expect.objectContaining({ text: '当轮选中文本', startLine: 2 }), expect.objectContaining({ text: '当轮第二选区', startLine: 5 })],
    }))
  })

  it('历史消息连续展示，来源使用简洁信息并保留完整提示', () => {
    aiChat.messages = [
      { id: 'old', role: 'user', content: '历史问题', sessionId: 'old-session', sessionTitle: '旧标题', timestamp: 1 },
      { id: 'answer', role: 'assistant', content: '当前回答', sources: [
        { kind: 'local', fileName: 'A.md', filePath: 'C:/anonymous/A.md', titlePath: ['上级', '章节'], startLine: 7, endLine: 7 },
        { kind: 'memory', memoryId: 'm1', content: '匿名记忆内容' },
        { kind: 'web', title: '网页标题', url: 'https://example.com', siteName: '网站' },
      ] },
    ]
    render(<AiPanel />)
    expect(screen.queryByText('旧标题')).not.toBeInTheDocument()
    expect(screen.queryByTitle('删除这组历史会话')).not.toBeInTheDocument()
    expect(screen.getByTitle('清空对话')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '3 个来源' }))
    const local = screen.getByTitle('A.md / 上级 / 章节 / C:/anonymous/A.md:7-7')
    expect(local).toHaveTextContent('章节 · L7')
    expect(local).not.toHaveTextContent('上级')
    expect(screen.getByTitle('匿名记忆内容')).toHaveTextContent('匿名记忆内容')
    expect(screen.getByTitle('网页标题 / 网站 / https://example.com')).toHaveTextContent('网站')
  })

  it('没有关联用户消息时不猜相邻选区', () => {
    aiChat.messages = [
      { id: 'user-1', role: 'user', content: '问题', tags: [{ type: 'selection', title: '片段', filePath: null, content: '不可猜测', preview: '预览' }] },
      { id: 'assistant-1', parentId: 'missing', role: 'assistant', content: '匿名回答' },
    ]
    render(<AiPanel />)
    expect(document.querySelector('[data-chat-message-id="assistant-1"]')).not.toHaveTextContent('个来源')
  })

  it('默认关闭时按 Enter 发送不会创建光点', () => {
    act(() => { useChatStore.getState().setDraftInput('键盘发送') })
    render(<AiPanel />)
    fireEvent.keyDown(screen.getByPlaceholderText('输入消息... (Enter 发送)'), { key: 'Enter', shiftKey: false })
    expect(aiChat.sendMessage).toHaveBeenCalledTimes(1)
    expect(document.querySelector('.gm-ai-send-flight-dot')).not.toBeInTheDocument()
  })

  it('系统减少动态效果时跳过发送光点动画', () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true, addListener: vi.fn(), removeListener: vi.fn() }))
    act(() => {
      useSettingsStore.getState().updateAppearanceSettings({ sendMessageAnimationEnabled: true })
      useChatStore.getState().setDraftInput('减少动态效果')
    })
    render(<AiPanel />)
    fireEvent.click(screen.getByRole('button', { name: '发送' }))
    expect(document.querySelector('.gm-ai-send-flight-dot')).not.toBeInTheDocument()
  })

  it('开启动画后按 Enter 也从发送按钮发射且只发送一次', () => {
    act(() => {
      useSettingsStore.getState().updateAppearanceSettings({ sendMessageAnimationEnabled: true })
      useChatStore.getState().setDraftInput('键盘直接发送')
    })
    render(<AiPanel />)
    const sendButton = screen.getByRole('button', { name: '发送' })
    vi.spyOn(sendButton, 'getBoundingClientRect').mockReturnValue({ left: 20, top: 30, width: 40, height: 28 } as DOMRect)
    fireEvent.keyDown(screen.getByPlaceholderText('输入消息... (Enter 发送)'), { key: 'Enter', shiftKey: false })
    expect(aiChat.sendMessage).toHaveBeenCalledTimes(1)
    expect(document.querySelector('.gm-ai-send-flight-dot')).toBeInTheDocument()
  })

  it('点击发送时光点飞入新用户消息并在到达后显现气泡', () => {
    vi.useFakeTimers()
    vi.stubGlobal('matchMedia', () => ({ matches: false, addListener: vi.fn(), removeListener: vi.fn() }))
    const rafCallbacks: FrameRequestCallback[] = []
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      rafCallbacks.push(callback)
      return rafCallbacks.length
    })
    vi.stubGlobal('cancelAnimationFrame', vi.fn())
    act(() => {
      useSettingsStore.getState().updateAppearanceSettings({ sendMessageAnimationEnabled: true })
      useChatStore.getState().setDraftInput('新的匿名问题')
    })

    const view = render(<AiPanel />)
    const sendButton = screen.getByRole('button', { name: '发送' })
    vi.spyOn(sendButton, 'getBoundingClientRect').mockReturnValue({ left: 20, top: 30, width: 40, height: 28 } as DOMRect)
    fireEvent.click(sendButton)
    expect(aiChat.sendMessage).toHaveBeenCalledTimes(1)

    aiChat.messages = [
      ...aiChat.messages,
      { id: 'user-2', role: 'user' as const, content: '新的匿名问题', timestamp: 3 },
      { id: 'assistant-2', parentId: 'user-2', role: 'assistant' as const, content: '正在准备 AI 请求...', timestamp: 4 },
    ]
    view.rerender(<AiPanel />)
    const container = document.querySelector<HTMLElement>('[data-chat-message-id="user-2"]')!.parentElement!.parentElement!
    vi.spyOn(container, 'getBoundingClientRect').mockReturnValue({ top: 0, bottom: 600, left: 0, right: 360, width: 360, height: 600 } as DOMRect)
    const target = document.querySelector<HTMLElement>('[data-chat-message-id="user-2"]')!
    const bubble = target.querySelector<HTMLElement>('[data-send-animation-bubble]')!
    vi.spyOn(bubble, 'getBoundingClientRect').mockReturnValue({ left: 180, top: 420, width: 120, height: 40, bottom: 460, right: 300 } as DOMRect)

    // 流式消息在测量前更新内容时，不应取消待起飞的帧。
    aiChat.messages = aiChat.messages.map((message) => message.id === 'assistant-2'
      ? { ...message, content: '正在处理匿名请求...' }
      : message)
    view.rerender(<AiPanel />)

    act(() => {
      while (rafCallbacks.length > 0) rafCallbacks.shift()!(0)
    })
    const flightDot = document.querySelector('.gm-ai-send-flight-dot--flying')
    expect(flightDot).toBeInTheDocument()
    expect(flightDot?.parentElement).toBe(document.body)
    expect(target.firstElementChild).toHaveStyle({ opacity: '0' })

    act(() => { vi.advanceTimersByTime(380) })
    expect(target.firstElementChild).toHaveClass('gm-ai-send-message-reveal')
    expect(target.firstElementChild).toHaveStyle({ opacity: '1' })
    expect(target.firstElementChild).not.toHaveStyle({ transform: 'translateY(0)' })
    act(() => { vi.advanceTimersByTime(120) })
    expect(target.firstElementChild).not.toHaveClass('animate-slideInUp')
  })

  it('发送动画飞行期间滚动会停在当前位置并渐隐光点', () => {
    vi.useFakeTimers()
    vi.stubGlobal('matchMedia', () => ({ matches: false, addListener: vi.fn(), removeListener: vi.fn() }))
    const rafCallbacks: FrameRequestCallback[] = []
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      rafCallbacks.push(callback)
      return rafCallbacks.length
    })
    vi.stubGlobal('cancelAnimationFrame', vi.fn())
    act(() => {
      useSettingsStore.getState().updateAppearanceSettings({ sendMessageAnimationEnabled: true })
      useChatStore.getState().setDraftInput('滚动测试')
    })

    const view = render(<AiPanel />)
    const sendButton = screen.getByRole('button', { name: '发送' })
    vi.spyOn(sendButton, 'getBoundingClientRect').mockReturnValue({ left: 20, top: 30, width: 40, height: 28 } as DOMRect)
    fireEvent.click(sendButton)
    aiChat.messages = [
      ...aiChat.messages,
      { id: 'user-2', role: 'user' as const, content: '滚动测试', timestamp: 3 },
      { id: 'assistant-2', parentId: 'user-2', role: 'assistant' as const, content: '正在准备 AI 请求...', timestamp: 4 },
    ]
    view.rerender(<AiPanel />)
    const target = document.querySelector<HTMLElement>('[data-chat-message-id="user-2"]')!
    const container = target.parentElement!.parentElement!
    vi.spyOn(container, 'getBoundingClientRect').mockReturnValue({ top: 0, bottom: 600, left: 0, right: 360, width: 360, height: 600 } as DOMRect)
    const bubble = target.querySelector<HTMLElement>('[data-send-animation-bubble]')!
    let bubbleTop = 420
    const measureBubble = vi.spyOn(bubble, 'getBoundingClientRect').mockImplementation(() => ({
      left: 180, top: bubbleTop, width: 120, height: 40, bottom: bubbleTop + 40, right: 300,
    } as DOMRect))
    act(() => {
      while (rafCallbacks.length > 0) rafCallbacks.shift()!(0)
    })

    // 发送时的程序滚动不能打断飞行；用户主动滚动则立即取消。
    bubbleTop = 350
    const measureCount = measureBubble.mock.calls.length
    fireEvent.scroll(container)
    expect(measureBubble.mock.calls.length).toBeGreaterThan(measureCount)
    expect(document.querySelector('.gm-ai-send-flight-dot--flying')).toBeInTheDocument()
    fireEvent.wheel(container)
    expect(document.querySelector('.gm-ai-send-flight-dot--fading')).toBeInTheDocument()
    expect(target.firstElementChild).not.toHaveStyle({ opacity: '0' })
    act(() => { vi.advanceTimersByTime(120) })
    expect(document.querySelector('.gm-ai-send-flight-dot')).not.toBeInTheDocument()
  })

  it('消息未出现时自动清理发射物', () => {
    vi.useFakeTimers()
    vi.stubGlobal('matchMedia', () => ({ matches: false, addListener: vi.fn(), removeListener: vi.fn() }))
    act(() => {
      useSettingsStore.getState().updateAppearanceSettings({ sendMessageAnimationEnabled: true })
      useChatStore.getState().setDraftInput('等待超时')
    })
    render(<AiPanel />)
    fireEvent.click(screen.getByRole('button', { name: '发送' }))
    expect(document.querySelector('.gm-ai-send-flight-dot')).toBeInTheDocument()
    act(() => { vi.advanceTimersByTime(1000) })
    expect(document.querySelector('.gm-ai-send-flight-dot')).not.toBeInTheDocument()
  })


  it('满 100 条时，消息窗口滑动后仍跟随新回复，气泡首次不可测可在下一帧起飞', () => {
    const frames = new Map<number, FrameRequestCallback>()
    let id = 0
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { frames.set(++id, cb); return id })
    vi.stubGlobal('cancelAnimationFrame', (n: number) => frames.delete(n))
    const flush = () => { const pending = [...frames.values()]; frames.clear(); act(() => pending.forEach(cb => cb(16))) }
    useSettingsStore.getState().updateAppearanceSettings({ sendMessageAnimationEnabled: true })
    useChatStore.getState().setDraftInput('新问题')
    aiChat.messages = Array.from({ length: 100 }, (_, i) => ({ id: 'old-' + i, role: 'user', content: String(i) }))
    useChatStore.setState({ messages: aiChat.messages })
    const view = render(<AiPanel />)
    flush()
    fireEvent.click(screen.getByRole('button', { name: '发送' }))
    aiChat.streaming = true
    aiChat.messages = [...aiChat.messages.slice(2),
      { id: 'new-u', role: 'user', content: '新问题' },
      { id: 'new-a', parentId: 'new-u', role: 'assistant', content: '正在生成回答...' }]
    view.rerender(<AiPanel />)
    const reply = document.querySelector<HTMLElement>('[data-chat-message-id="new-a"]')!
    const container = reply.parentElement!.parentElement!
    vi.spyOn(container, 'getBoundingClientRect').mockReturnValue({ top: 0, bottom: 400 } as DOMRect)
    Object.defineProperty(container, 'clientHeight', { configurable: true, value: 400 })
    vi.spyOn(reply, 'getBoundingClientRect').mockReturnValue({ top: 370, bottom: 420 } as DOMRect)
    const target = document.querySelector<HTMLElement>('[data-chat-message-id="new-u"]')!
    const bubble = target.querySelector<HTMLElement>('[data-send-animation-bubble]')!
    const measure = vi.spyOn(bubble, 'getBoundingClientRect').mockReturnValueOnce({ width: 0, height: 0 } as DOMRect)
      .mockReturnValue({ left: 160, top: 280, width: 120, height: 40, bottom: 320 } as DOMRect)
    scrollTo.mockClear()
    flush()
    expect(scrollTo).toHaveBeenCalledWith({ top: 52 })
    flush()
    expect(measure).toHaveBeenCalledTimes(2)
    expect(document.querySelector('.gm-ai-send-flight-dot--flying')).toBeInTheDocument()
    act(() => useSettingsStore.getState().updateAppearanceSettings({ sendMessageAnimationEnabled: false }))
    expect(target.firstElementChild).not.toHaveStyle({ opacity: '0' })
    expect(document.querySelector('.gm-ai-send-flight-dot')).toBeNull()
    useChatStore.setState({ messages: [] })
  })

  it('收起仍挂载的侧栏会清理发送光点 portal', () => {
    const initial = useAppStore.getState().aiPanelOpen
    try {
      useAppStore.setState({ aiPanelOpen: true })
      useSettingsStore.getState().updateAppearanceSettings({ sendMessageAnimationEnabled: true })
      useChatStore.getState().setDraftInput('收起侧栏')
      render(<AiPanel />)
      fireEvent.click(screen.getByRole('button', { name: '发送' }))
      expect(document.querySelector('.gm-ai-send-flight-dot')).toBeInTheDocument()
      act(() => useAppStore.getState().closeAiPanel())
      expect(document.querySelector('.gm-ai-send-flight-dot')).toBeNull()
    } finally {
      act(() => useAppStore.setState({ aiPanelOpen: initial }))
    }
  })
})
