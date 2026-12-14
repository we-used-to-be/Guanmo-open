import { act, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SmoothStreamingText, StreamingBubbleContent } from '@/components/ai/SmoothStreamingText'
import { ChatBubble } from '@/components/ai/AiPanel'

describe('SmoothStreamingText', () => {
  afterEach(() => vi.restoreAllMocks())

  it('逐帧显示突发文本，并在三帧内追平', () => {
    const frames: FrameRequestCallback[] = []
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      frames.push(callback)
      return frames.length
    })
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {})
    vi.spyOn(window, 'matchMedia').mockReturnValue({ matches: false } as MediaQueryList)

    const view = render(<SmoothStreamingText content="开" />)
    view.rerender(<SmoothStreamingText content="开始输出一大段连续文字" />)
    expect(view.container.textContent).toBe('开')

    act(() => { frames.shift()?.(0) })
    expect(view.container.textContent?.length).toBeGreaterThan(1)
    expect(view.container.textContent?.length).toBeLessThan('开始输出一大段连续文字'.length)

    act(() => { frames.shift()?.(16) })
    act(() => { frames.shift()?.(32) })
    expect(view.container.textContent).toBe('开始输出一大段连续文字')

    view.rerender(<SmoothStreamingText content="开始输出一大段连续文字，继续" />)
    view.unmount()
    expect(window.cancelAnimationFrame).toHaveBeenCalled()
  })

  it('前缀被替换时立即显示新内容', () => {
    vi.spyOn(window, 'matchMedia').mockReturnValue({ matches: false } as MediaQueryList)
    const view = render(<SmoothStreamingText content="旧内容" />)
    view.rerender(<SmoothStreamingText content="新回答" />)
    expect(view.container.textContent).toBe('新回答')
  })

  it('新增词独立显现，保留旧词节点及换行、emoji', () => {
    const frames: FrameRequestCallback[] = []
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      frames.push(callback)
      return frames.length
    })
    vi.spyOn(window, 'matchMedia').mockReturnValue({ matches: false } as MediaQueryList)
    const view = render(<SmoothStreamingText content="Hello" />)
    const firstWord = view.container.querySelector('span > span')
    const content = 'Hello world\n第二段🙂'
    view.rerender(<SmoothStreamingText content={content} />)
    for (let i = 0; i < 3; i++) act(() => { frames.shift()?.(i * 16) })

    expect(view.container.textContent).toBe(content)
    expect(view.container.querySelector('span > span')).toBe(firstWord)
    expect(firstWord).not.toHaveClass('gm-streaming-word')
    expect(view.container.querySelectorAll('.gm-streaming-word').length).toBeGreaterThan(1)
  })

  it('减少动态效果时直接显示全文，不排队播放文字动画', () => {
    const raf = vi.spyOn(window, 'requestAnimationFrame').mockImplementation(() => 1)
    vi.spyOn(window, 'matchMedia').mockReturnValue({ matches: true } as MediaQueryList)
    const view = render(<SmoothStreamingText content="开" />)
    view.rerender(<SmoothStreamingText content="开始完整回答" />)
    expect(view.container.textContent).toBe('开始完整回答')
    expect(view.container.querySelector('.gm-streaming-word')).toBeNull()
    expect(raf).not.toHaveBeenCalled()
  })

  it('切入后台立即追平并取消待展示帧', () => {
    vi.spyOn(window, 'matchMedia').mockReturnValue({ matches: false } as MediaQueryList)
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation(() => 42)
    const cancel = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {})
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
    const view = render(<SmoothStreamingText content="开" />)
    view.rerender(<SmoothStreamingText content="开始完整回答" />)
    hidden.mockReturnValue(true)
    act(() => { document.dispatchEvent(new Event('visibilitychange')) })
    expect(view.container.textContent).toBe('开始完整回答')
    expect(cancel).toHaveBeenCalledWith(42)
  })

  it('流结束时立即显示完整最终回答', () => {
    vi.spyOn(window, 'matchMedia').mockReturnValue({ matches: false } as MediaQueryList)
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation(() => 1)
    const view = render(<ChatBubble role="assistant" content="开" isLast streaming />)
    expect(view.container.querySelectorAll('.gm-streaming-caret')).toHaveLength(1)
    view.rerender(<ChatBubble role="assistant" content="开始输出完整回答" isLast streaming />)
    expect(view.container.textContent).not.toContain('开始输出完整回答')
    view.rerender(<ChatBubble role="assistant" content="开始输出完整回答" isLast streaming={false} />)
    expect(view.container.textContent).toContain('开始输出完整回答')
    expect(view.container.querySelector('.gm-streaming-caret')).toBeNull()
  })

  it('关闭消息动画时立即显示流式内容并取消待展示帧', () => {
    vi.spyOn(window, 'matchMedia').mockReturnValue({ matches: false } as MediaQueryList)
    vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(42)
    const cancel = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {})
    const view = render(<ChatBubble role="assistant" content="开" isLast streaming />)
    view.rerender(<ChatBubble role="assistant" content="开始完整回答" isLast streaming />)
    view.rerender(<ChatBubble role="assistant" content="开始完整回答" isLast streaming streamingAnimationEnabled={false} />)
    expect(view.container.textContent).toContain('开始完整回答')
    expect(view.container.querySelector('.gm-streaming-word')).toBeNull()
    expect(cancel).toHaveBeenCalledWith(42)
  })

  it('只在输出期间测量自然高度，结束及卸载时释放观察器', () => {
    const observe = vi.spyOn(ResizeObserver.prototype, 'observe')
    const disconnect = vi.spyOn(ResizeObserver.prototype, 'disconnect')
    const view = render(<StreamingBubbleContent active={false}>历史回答</StreamingBubbleContent>)
    expect(observe).not.toHaveBeenCalled()
    view.rerender(<StreamingBubbleContent active>新增回答</StreamingBubbleContent>)
    expect(observe).toHaveBeenCalledTimes(1)
    expect(observe.mock.calls[0][0].textContent).toBe('新增回答')
    view.rerender(<StreamingBubbleContent active={false}>完整回答</StreamingBubbleContent>)
    expect(disconnect).toHaveBeenCalledTimes(1)
    view.rerender(<StreamingBubbleContent active>第二次输出</StreamingBubbleContent>)
    view.unmount()
    expect(disconnect).toHaveBeenCalledTimes(2)
  })

  it('大首块、占位替换和持续大块都分帧展示，长回复的动态词节点有上限', () => {
    const frames: FrameRequestCallback[] = []
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation(callback => frames.push(callback))
    vi.spyOn(window, 'matchMedia').mockReturnValue({ matches: false } as MediaQueryList)
    const burst = '夏日海风🙂。'.repeat(300)
    const view = render(<SmoothStreamingText content={burst} />)
    expect(view.container.textContent!.length).toBeGreaterThan(0)
    expect(view.container.textContent!.length).toBeLessThan(32)
    view.rerender(<SmoothStreamingText content="正在生成回答..." />)
    view.rerender(<SmoothStreamingText content={burst} />)
    for (let i = 0; i < 4; i++) act(() => { frames.shift()?.(i * 16) })
    expect(view.container.textContent).not.toBe(burst)
    expect(burst.startsWith(view.container.textContent!)).toBe(true)
    for (let i = 4; i < 40; i++) act(() => { frames.shift()?.(i * 16) })
    expect(view.container.textContent).toBe(burst)
    expect(view.container.querySelectorAll('span > span').length).toBeLessThanOrEqual(66)
  })

  it('大块与完成同帧时，只有真实成功流短暂追平，暂停帧 240ms 后仍可获得 Markdown 全文', () => {
    vi.useFakeTimers()
    try {
      vi.spyOn(window, 'matchMedia').mockReturnValue({ matches: false } as MediaQueryList)
      vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(7)
      const content = '海风吹过山坡'.repeat(200)
      const view = render(<ChatBubble role="assistant" content="正在生成回答..." paceStream={false} isLast streaming />)
      view.rerender(<ChatBubble role="assistant" content={content} finishStream isLast streaming={false} />)
      expect(view.container.textContent).toContain('海风吹过')
      expect(view.container.textContent).not.toContain(content)
      expect(view.container.querySelector('.gm-streaming-caret')).toBeNull()
      act(() => vi.advanceTimersByTime(240))
      expect(view.container.querySelector('.ai-message-content')?.textContent).toBe(content)
      view.rerender(<ChatBubble role="assistant" content="正在生成回答..." paceStream={false} isLast streaming />)
      view.rerender(<ChatBubble role="assistant" content={content} isLast streaming={false} />)
      expect(view.container.querySelector('.ai-message-content')?.textContent).toBe(content)
    } finally {
      vi.useRealTimers()
    }
  })

  it('短增量末帧到达的新大包独立追赶，不随旧帧一次吐出', () => {
    const frames: FrameRequestCallback[] = []
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation(callback => frames.push(callback))
    vi.spyOn(window, 'matchMedia').mockReturnValue({ matches: false } as MediaQueryList)
    const view = render(<SmoothStreamingText content="开" />)
    view.rerender(<SmoothStreamingText content="开始展示本文" />)
    act(() => frames.shift()?.(0))
    const whole = '开始展示本文' + '风'.repeat(1000)
    view.rerender(<SmoothStreamingText content={whole} />)
    act(() => frames.shift()?.(16))
    expect(view.container.textContent).toBe('开始展示本文')
    act(() => frames.shift()?.(32))
    expect(view.container.textContent!.length).toBeGreaterThan(6)
    expect(view.container.textContent!.length).toBeLessThan(100)
    for (let i = 3; i < 30; i++) act(() => frames.shift()?.(16 * i))
    expect(view.container.textContent).toBe(whole)
  })

  it.each([30, 60, 120])('%i Hz 下跨过短包阈值不突增等待，连续大包加速且仍分帧', (hz) => {
    vi.spyOn(window, 'matchMedia').mockReturnValue({ matches: false } as MediaQueryList)
    const frames: FrameRequestCallback[] = []
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation(cb => frames.push(cb))
    const replay = (size: number, twice = false) => {
      const view = render(<SmoothStreamingText content="开" />)
      const chunk = '云'.repeat(size)
      const answer = '开' + chunk
      view.rerender(<SmoothStreamingText content={answer} />)
      const lengths: number[] = []
      for (let i = 0; frames.length && i < hz; i++) {
        if (i === 1 && twice) view.rerender(<SmoothStreamingText content={answer + chunk} />)
        act(() => frames.shift()?.(i * 1000 / hz))
        lengths.push(view.container.textContent!.length - 1)
      }
      expect(view.container.textContent).toBe(twice ? answer + chunk : answer)
      expect(frames).toHaveLength(0)
      view.unmount()
      return lengths
    }

    expect(replay(4)).toEqual([4])
    const threshold = replay(32)
    const next = replay(33)
    expect(next.length).toBeGreaterThan(1)
    expect(next.length).toBeLessThanOrEqual(threshold.length + 1)
    const pair = replay(1000, true)
    expect(pair[0]).toBeLessThan(1000)
    expect(pair.some(n => n > 1000 && n < 2000)).toBe(true)
    expect((pair.length - 1) * 1000 / hz).toBeLessThanOrEqual(340)
  })
})
