import { act, fireEvent, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useChatStore } from '@/stores/chatStore'
import { AiPanel } from '@/components/ai/AiPanel'

const state = vi.hoisted(() => ({ streaming: true, renders: 0 }))
vi.mock('@/hooks/useAiChat', () => ({ useAiChat: () => {
  state.renders++
  return { messages: useChatStore((s) => s.messages), timeline: [], streaming: state.streaming,
    error: null, sendMessage: vi.fn(), cancelStream: vi.fn() }
} }))
vi.mock('@/services/runtimeCapabilities', () => ({
  isWebRuntime: () => false, getRuntimeCapabilities: () => ({ database: false }),
}))
vi.mock('@/components/reading-artifacts/ReadingArtifactCenter', () => ({ ReadingArtifactCenter: () => null }))

const originalResizeObserver = window.ResizeObserver

describe('AI 回复滚动', () => {
  let frames: FrameRequestCallback[]
  let observers: Array<() => void>
  let height: number
  let container: HTMLElement
  let reply: HTMLElement
  const renderedHeight = () => Math.max(height, parseFloat(reply.style.minHeight) || 0)
  // JSDOM has no layout: model browser scroll-range clamping from the live
  // row height, the message-list's 12px bottom inset and composer reservation.
  const composerPadding = () => parseFloat(container.style.paddingBottom)
  const maxScrollTop = () => Math.max(0, 200 + renderedHeight() + 12 + composerPadding() - container.clientHeight)
  const expectNaturalTail = () => {
    expect(reply.getBoundingClientRect().height).toBe(height)
    expect(container.scrollHeight - (reply.getBoundingClientRect().bottom + container.scrollTop))
      .toBe(12 + composerPadding())
    expect(container.scrollHeight).toBe(Math.max(container.clientHeight, 200 + height + 12 + composerPadding()))
  }
  const flush = () => act(() => { const pending = frames; frames = []; pending.forEach((frame) => frame(0)) })
  const update = (content: string) => act(() => useChatStore.setState({ messages: [
    { id: 'question', role: 'user', content: '问题', timestamp: 1 },
    { id: 'answer', role: 'assistant', content, timestamp: 2 },
  ] }))
  beforeEach(() => {
    frames = []
    observers = []
    height = 100
    state.streaming = true
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { frames.push(callback); return frames.length })
    vi.stubGlobal('cancelAnimationFrame', () => {})
    window.ResizeObserver = class {
      targets: Element[] = []
      constructor(callback: (entries: Array<{ target: Element }>) => void) {
        observers.push(() => callback(this.targets.filter((target) => target === reply).map((target) => ({ target }))))
      }
      observe(target: Element) { this.targets.push(target) }
      disconnect() {}
    } as unknown as typeof ResizeObserver
    Object.defineProperty(HTMLElement.prototype, 'scrollTo', { configurable: true, value: function (this: HTMLElement, options: ScrollToOptions) { this.scrollTop = options.top || 0 } })
    update('回复')
    render(<AiPanel />)
    container = document.querySelector<HTMLElement>('[data-chat-streaming]')!.parentElement!.parentElement!
    reply = container.querySelector<HTMLElement>('[data-chat-streaming]')!
    let position = 0
    Object.defineProperties(container, {
      clientHeight: { configurable: true, value: 300 },
      scrollHeight: { configurable: true, get: () => container.clientHeight + maxScrollTop() },
      scrollTop: {
        configurable: true,
        get: () => (position = Math.min(position, maxScrollTop())),
        set: (value: number) => { position = Math.max(0, Math.min(value, maxScrollTop())) },
      },
    })
    vi.spyOn(container, 'getBoundingClientRect').mockReturnValue({ top: 0, bottom: 300 } as DOMRect)
    vi.spyOn(reply, 'getBoundingClientRect').mockImplementation(() => {
      const top = 200 - container.scrollTop
      const actualHeight = renderedHeight()
      return { top, bottom: top + actualHeight, height: actualHeight } as DOMRect
    })
    flush()
  })
  afterEach(() => { window.ResizeObserver = originalResizeObserver; vi.unstubAllGlobals() })

  it('随增长到顶后停止；缩高完成时自然收缩并受真实滚动范围限制', () => {
    height = 160
    act(() => observers.forEach((callback) => callback()))
    flush()
    expect(container.scrollTop).toBe(92)
    height = 400
    act(() => observers.forEach((callback) => callback()))
    flush()
    expect(container.scrollTop).toBe(200)
    height = 100
    state.streaming = false
    update('最终回复')
    act(() => observers.forEach((callback) => callback()))
    flush()
    expectNaturalTail()
    expect(container.scrollTop).toBe(200 + height + 12 + composerPadding() - container.clientHeight)
    expect(container.scrollTop).toBeLessThan(200)
  })

  it('未到顶部时回复缩高及完成保留可达位置，不遗留历史高度空白', () => {
    height = 160
    act(() => observers.forEach((callback) => callback()))
    flush()
    expect(container.scrollTop).toBe(92)
    height = 80
    state.streaming = false
    update('最终回复')
    flush()
    expect(container.scrollTop).toBe(92)
    expectNaturalTail()
  })

  it('流式高度变化直接安排滚动，不重渲染整个面板', () => {
    const renders = state.renders
    height = 160
    act(() => observers.forEach((callback) => callback()))
    flush()
    expect(container.scrollTop).toBe(92)
    expect(state.renders).toBe(renders)
  })

  it('手动滚动后不再抢占位置', () => {
    fireEvent.wheel(container)
    container.scrollTop = 20
    height = 200
    update('继续回复')
    flush()
    expect(container.scrollTop).toBe(20)
  })

  it.each([true, false])('同帧大尾收尾仍在回复顶部停住，用户中断=%s', (interrupt) => {
    height = 110
    // Supersede an active update before its RAF with a terminal render.
    update('正在生成回答...')
    state.streaming = false
    update('最终回复')
    flush()
    const before = container.scrollTop
    if (interrupt) fireEvent.wheel(container)
    height = 1200
    act(() => observers.forEach(callback => callback()))
    flush()
    expect(container.scrollTop).toBe(interrupt ? before : 200)
    height = 1800
    act(() => observers.forEach(callback => callback()))
    flush()
    expect(container.scrollTop).toBe(interrupt ? before : 200)
  })

  it('同帧多批内容与尺寸更新不取消重排，只读取一次容器几何', () => {
    const measure = vi.mocked(container.getBoundingClientRect)
    measure.mockClear()
    const cancel = vi.spyOn(window, 'cancelAnimationFrame')
    for (let i = 1; i <= 8; i++) {
      update('答'.repeat(i))
      height = 100 + i * 5
      act(() => observers.forEach(callback => callback()))
    }
    flush()
    expect(measure).toHaveBeenCalledTimes(1)
    expect(container.scrollTop).toBe(72)
    expect(cancel).not.toHaveBeenCalled()
  })
})
