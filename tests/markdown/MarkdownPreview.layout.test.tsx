import { act, render } from '@testing-library/react'
import { createRef, Profiler } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useSettingsStore } from '@/stores/settingsStore'
import { MarkdownPreview } from '@/components/editor/MarkdownPreview'
import { previewHighlightRegistry } from '@/services/previewHighlight'
import type { MarkdownPreviewHandle } from '@/components/editor/markdownPreviewTypes'

const MINIMAL_FRONT_MATTER_DOCUMENT = [
  '---',
  'ai_question: |-',
  '  联网搜索一下广东什么时候才会正式进入秋天',
  '---',
  '',
  '# AI 阅读回复',
  '',
  '> 生成于 2026-08-10',
  '',
  '---',
].join('\n')

class TestResizeObserver {
  static instances: TestResizeObserver[] = []

  readonly targets = new Set<Element>()

  constructor(private readonly callback: ResizeObserverCallback) {
    TestResizeObserver.instances.push(this)
  }

  observe(target: Element) {
    this.targets.add(target)
  }

  unobserve(target: Element) {
    this.targets.delete(target)
  }

  disconnect() {
    this.targets.clear()
  }

  trigger(entries: ResizeObserverEntry[] = []) {
    this.callback(entries, this as unknown as ResizeObserver)
  }
}

const OriginalResizeObserver = globalThis.ResizeObserver

function rect(width: number, height: number, top = 0): DOMRect {
  return {
    x: 0,
    y: top,
    width,
    height,
    top,
    right: width,
    bottom: top + height,
    left: 0,
    toJSON: () => ({}),
  }
}

function createPreviewHost(getWidth: () => number) {
  const host = document.createElement('div')
  Object.defineProperties(host, {
    clientHeight: { configurable: true, get: () => 800 },
    clientWidth: { configurable: true, get: getWidth },
    scrollTop: { configurable: true, value: 0, writable: true },
    scrollTo: {
      configurable: true,
      value: ({ top }: { top: number }) => { host.scrollTop = top },
    },
  })
  return host
}

beforeEach(() => {
  TestResizeObserver.instances = []
  globalThis.ResizeObserver = TestResizeObserver as unknown as typeof ResizeObserver
})

afterEach(() => {
  vi.restoreAllMocks()
  globalThis.ResizeObserver = OriginalResizeObserver
})

describe('MarkdownPreview Front Matter 布局', () => {
  it('实测高度暂不可用时仍为 Front Matter 保留非零估算空间', () => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(rect(600, 0))
    const host = createPreviewHost(() => 600)

    render(<MarkdownPreview content={MINIMAL_FRONT_MATTER_DOCUMENT} />, { container: host })

    const blocks = Array.from(host.querySelectorAll<HTMLElement>('[data-md-block-index]'))
    expect(blocks.map((block) => block.dataset.mdBlockType)).toEqual([
      'frontmatter',
      'heading',
      'blockquote',
      'thematicBreak',
    ])
    expect(blocks.map((block) => [block.dataset.mdLine, block.dataset.mdEndLine])).toEqual([
      ['1', '5'],
      ['6', '6'],
      ['8', '8'],
      ['10', '10'],
    ])
    expect(Number.parseFloat(blocks[1].style.top)).toBeGreaterThan(0)
  })

  it('切换主题时即使尺寸未变也保留折行段落实测高度', () => {
    const host = createPreviewHost(() => 706)
    const appearance = useSettingsStore.getState().appearance
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return rect(706, this.dataset.mdBlockIndex === '0' ? 132 : 33)
    })
    const content = ['`' + 'LongName'.repeat(16) + '`', '下一段'].join('\n\n')
    render(<MarkdownPreview content={content} />, { container: host })
    const nextTop = () => host.querySelector<HTMLElement>('[data-md-block-index="1"]')?.style.top
    expect(nextTop()).toBe('132px')
    try {
      const themeId = appearance.themeId === 'dark' ? 'light' : 'dark'
      act(() => { useSettingsStore.setState({ appearance: { ...appearance, themeId } }) })
      expect(nextTop()).toBe('132px')
    } finally {
      act(() => { useSettingsStore.setState({ appearance }) })
    }
    expect(nextTop()).toBe('132px')
  })

  it('长文滚动后往返切换主题保持顶部段落和段内偏移', async () => {
    const host = createPreviewHost(() => 600)
    const appearance = useSettingsStore.getState().appearance
    const content = Array.from({ length: 100 }, (_, i) => `匿名段落 ${i}`).join('\n\n')
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this === host) return rect(600, 800)
      if (this.dataset.mdBlockIndex === undefined) return rect(600, 0)
      return rect(600, 100, Number.parseFloat(this.style.top) - host.scrollTop)
    })
    render(<MarkdownPreview content={content} />, { container: host })
    await act(async () => {
      host.scrollTop = 1234
      host.dispatchEvent(new Event('scroll'))
    })
    const anchorTop = () => host.querySelector('[data-md-block-index="12"]')?.getBoundingClientRect().top
    expect(host.querySelector('[data-md-block-index="0"]')).toBeNull()
    expect(anchorTop()).toBe(-34)
    try {
      const themeId = appearance.themeId === 'dark' ? 'light' : 'dark'
      act(() => { useSettingsStore.setState({ appearance: { ...appearance, themeId } }) })
      expect(anchorTop()).toBe(-34)
    } finally {
      act(() => { useSettingsStore.setState({ appearance }) })
    }
    expect(anchorTop()).toBe(-34)
  })

  it('宽度连续变化时在布局阶段重新测量已挂载块', () => {
    let viewportWidth = 600
    const heightReads = new Map<string, number>()
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const blockType = this.dataset.mdBlockType
      if (!blockType) return rect(viewportWidth, 0)
      heightReads.set(blockType, (heightReads.get(blockType) ?? 0) + 1)
      const height = blockType === 'frontmatter'
        ? (viewportWidth >= 900 ? 96 : 128)
        : blockType === 'heading'
          ? 52
          : blockType === 'blockquote'
            ? 48
            : 32
      return rect(viewportWidth, height)
    })
    const host = createPreviewHost(() => viewportWidth)

    render(<MarkdownPreview content={MINIMAL_FRONT_MATTER_DOCUMENT} />, { container: host })

    const heading = host.querySelector<HTMLElement>('[data-md-block-type="heading"]')
    expect(heading?.style.top).toBe('128px')
    const readsAtInitialWidth = heightReads.get('frontmatter') ?? 0
    const containerObserver = TestResizeObserver.instances.find((observer) => observer.targets.has(host))
    expect(containerObserver).toBeDefined()

    viewportWidth = 1000
    containerObserver?.trigger()

    expect(heading?.style.top).toBe('96px')
    const readsAtFullWidth = heightReads.get('frontmatter') ?? 0
    expect(readsAtFullWidth).toBeGreaterThan(readsAtInitialWidth)

    viewportWidth = 520
    containerObserver?.trigger()

    expect(heading?.style.top).toBe('128px')
    expect(heightReads.get('frontmatter')).toBeGreaterThan(readsAtFullWidth)
  })

  it('普通单栏正文变宽而滚动容器宽度不变时重新测量并保持顶部块', () => {
    let contentWidth = 928
    const host = createPreviewHost(() => 1400)
    host.dataset.previewSingle = 'reading'
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (this: HTMLElement) {
      return this.classList.contains('gm-markdown-preview') ? contentWidth : 0
    })
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const height = this.dataset.mdBlockIndex === '0' ? (contentWidth === 928 ? 128 : 64) : 32
      return rect(contentWidth, height)
    })
    render(<MarkdownPreview content={'长段落\n\n下一段'} />, { container: host })
    const first = host.querySelector<HTMLElement>('[data-md-block-index="0"]')!
    const second = host.querySelector<HTMLElement>('[data-md-block-index="1"]')!
    expect(second.style.top).toBe('128px')
    host.scrollTop = 136

    host.dataset.previewSingle = 'fill'
    contentWidth = 1352
    TestResizeObserver.instances.find((observer) => observer.targets.has(first))!.trigger()

    expect(second.style.top).toBe('64px')
    expect(host.scrollTop).toBe(72)
  })

  it('宽度变化后保持原顶部块及其块内偏移', () => {
    let viewportWidth = 600
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const blockType = this.dataset.mdBlockType
      if (!blockType) return rect(viewportWidth, 0)
      const height = blockType === 'frontmatter'
        ? (viewportWidth >= 900 ? 96 : 128)
        : blockType === 'heading'
          ? 52
          : blockType === 'blockquote'
            ? 48
            : 32
      return rect(viewportWidth, height)
    })
    const host = createPreviewHost(() => viewportWidth)

    render(<MarkdownPreview content={MINIMAL_FRONT_MATTER_DOCUMENT} />, { container: host })

    const heading = host.querySelector<HTMLElement>('[data-md-block-type="heading"]')
    const containerObserver = TestResizeObserver.instances.find((observer) => observer.targets.has(host))
    host.scrollTop = 136

    viewportWidth = 1000
    containerObserver?.trigger()

    expect(heading?.style.top).toBe('96px')
    expect(host.scrollTop).toBe(104)
  })

  it('段落重新换行时保持顶部文字位置', async () => {
    let viewportWidth = 600
    const host = createPreviewHost(() => viewportWidth)
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this === host) return rect(viewportWidth, 800)
      if (this.dataset.mdBlockIndex !== undefined) return rect(viewportWidth, 600, -host.scrollTop)
      return rect(viewportWidth, 0)
    })
    const rangeRect = () => rect(10, 20, (viewportWidth === 600 ? 100 : viewportWidth === 400 ? 170 : 130) - host.scrollTop)
    Object.defineProperty(Range.prototype, 'getClientRects', { configurable: true, value: () => [rangeRect()] })
    render(<MarkdownPreview content={'测试文字'.repeat(150)} />, { container: host })
    const text = host.querySelector('[data-gm-src-from]')?.firstChild
    expect(text).toBeTruthy()
    const caret = vi.fn(() => ({ startContainer: text, startOffset: 10 }))
    Object.defineProperty(document, 'caretRangeFromPoint', { configurable: true, value: caret })
    try {
      act(() => { host.scrollTop = 100; host.dispatchEvent(new Event('scroll')) })
      expect(caret).toHaveBeenCalledTimes(1)
      act(() => {
        host.scrollTop = 110
        host.dispatchEvent(new Event('scroll'))
        host.scrollTop = 120
        host.dispatchEvent(new Event('scroll'))
      })
      expect(caret).toHaveBeenCalledTimes(1)
      const observer = TestResizeObserver.instances.find((instance) => instance.targets.has(host))!
      act(() => { viewportWidth = 400; observer.trigger() })
      expect(host.scrollTop).toBe(190)
      expect(caret).toHaveBeenCalledTimes(1)
      act(() => { viewportWidth = 500; observer.trigger() })
      expect(host.scrollTop).toBe(150)
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 250)) })
      act(() => { viewportWidth = 400; observer.trigger() })
      expect(host.scrollTop).toBe(190)
      expect(caret).toHaveBeenCalledTimes(1)
      act(() => {
        host.dispatchEvent(new WheelEvent('wheel', { deltaY: 100 }))
        host.scrollTop = 270
        host.dispatchEvent(new Event('scroll'))
      })
      act(() => { viewportWidth = 500; observer.trigger() })
      expect(host.scrollTop).toBe(230)
    } finally {
      delete (document as Document & { caretRangeFromPoint?: unknown }).caretRangeFromPoint
      delete (Range.prototype as Range & { getClientRects?: unknown }).getClientRects
    }
  })

  it('可视块范围不变时不因 scroll 事件提交 React 更新', async () => {
    const content = Array.from({ length: 80 }, (_, index) => `匿名段落 ${index}`).join('\n\n')
    const host = createPreviewHost(() => 600)
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this === host) return rect(600, 800, -host.scrollTop)
      if (this.dataset.mdBlockIndex !== undefined) {
        return rect(600, 100, Number.parseFloat(this.style.top || '0') - host.scrollTop)
      }
      return rect(600, 0)
    })
    let commits = 0
    const onRender = () => { commits += 1 }

    render(
      <Profiler id="markdown-preview" onRender={onRender}>
        <MarkdownPreview content={content} />
      </Profiler>,
      { container: host },
    )
    await act(async () => { await Promise.resolve() })
    await act(async () => { host.dispatchEvent(new Event('scroll')) })
    const initialCommits = commits

    await act(async () => {
      host.scrollTop = 1
      host.dispatchEvent(new Event('scroll'))
    })

    expect(commits).toBe(initialCommits)

    await act(async () => {
      host.scrollTop = 1200
      host.dispatchEvent(new Event('scroll'))
    })

    expect(commits).toBeGreaterThan(initialCommits)
  })

  it('虚拟范围重叠时复用已测块高度并实测新挂载块', async () => {
    const content = Array.from({ length: 80 }, (_, index) => `匿名段落 ${index}`).join('\n\n')
    const host = createPreviewHost(() => 600)
    const readsByIndex = new Map<number, number>()
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this === host) return rect(600, 800)
      const blockIndex = this.dataset.mdBlockIndex
      if (blockIndex !== undefined) {
        const index = Number(blockIndex)
        readsByIndex.set(index, (readsByIndex.get(index) ?? 0) + 1)
        return rect(600, 100, Number.parseFloat(this.style.top || '0') - host.scrollTop)
      }
      return rect(600, 0)
    })

    render(<MarkdownPreview content={content} />, { container: host })
    await act(async () => { await Promise.resolve() })
    await act(async () => { host.dispatchEvent(new Event('scroll')) })
    const readsBeforeScroll = new Map(readsByIndex)
    expect(readsBeforeScroll.has(15)).toBe(true)

    await act(async () => {
      host.scrollTop = 2000
      host.dispatchEvent(new Event('scroll'))
    })

    expect(readsByIndex.get(15)).toBe(readsBeforeScroll.get(15))
    expect([...readsByIndex.entries()].some(([index, reads]) => !readsBeforeScroll.has(index) && reads > 0)).toBe(true)
  })

  it('向上滚动挂载新块并完成实测后保持当前视口锚点', async () => {
    const content = Array.from({ length: 140 }, (_, index) => `第 ${index} 段内容`).join('\n\n')
    const hostTop = 100
    const actualBlockHeight = 100
    const host = createPreviewHost(() => 600)

    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this === host) return rect(600, 800, hostTop)
      const blockIndex = this.dataset.mdBlockIndex
      if (blockIndex !== undefined) {
        const top = hostTop + Number.parseFloat(this.style.top || '0') - host.scrollTop
        return rect(600, actualBlockHeight, top)
      }
      return rect(600, 0, hostTop)
    })

    render(<MarkdownPreview content={content} />, { container: host })

    await act(async () => {
      host.scrollTop = 4200
      host.dispatchEvent(new Event('scroll'))
    })

    await act(async () => {
      host.dispatchEvent(new WheelEvent('wheel', { deltaY: -40, bubbles: true }))
      host.scrollTop = 3000
      host.dispatchEvent(new Event('scroll'))
    })

    // 新挂载块的实测高度大于估算值时，锚点补偿应把 scrollTop 向后校正，
    // 而不是停在用户刚设置的目标位置并让视口内容额外跳动。
    expect(host.scrollTop).toBeGreaterThan(3000)
  })

  it('向上滚动时布局测量与 ResizeObserver 不重复校正同一高度', async () => {
    const content = Array.from({ length: 140 }, (_, index) => `第 ${index} 段内容`).join('\n\n')
    const hostTop = 100
    const host = createPreviewHost(() => 600)

    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this === host) return rect(600, 800, hostTop)
      const blockIndex = this.dataset.mdBlockIndex
      if (blockIndex !== undefined) {
        const top = hostTop + Number.parseFloat(this.style.top || '0') - host.scrollTop
        return rect(600, 100, top)
      }
      return rect(600, 0, hostTop)
    })

    render(<MarkdownPreview content={content} />, { container: host })
    await act(async () => {
      host.scrollTop = 4200
      host.dispatchEvent(new Event('scroll'))
    })
    await act(async () => {
      host.dispatchEvent(new WheelEvent('wheel', { deltaY: -80, bubbles: true }))
      host.scrollTop = 3000
      host.dispatchEvent(new Event('scroll'))
    })

    const correctedTop = host.scrollTop
    const blockObserver = TestResizeObserver.instances.find((observer) => (
      Array.from(observer.targets).some((target) => target instanceof HTMLElement && target.dataset.mdBlockIndex !== undefined)
    ))
    const target = Array.from(blockObserver?.targets ?? [])
      .filter((element): element is HTMLElement => element instanceof HTMLElement && element.dataset.mdBlockIndex !== undefined)
      .sort((left, right) => Number(left.dataset.mdBlockIndex) - Number(right.dataset.mdBlockIndex))[0]
    expect(blockObserver).toBeDefined()
    expect(target).toBeDefined()
    if (!target) throw new Error('未找到已挂载的虚拟块')

    await act(async () => {
      blockObserver?.trigger([{
        target,
        borderBoxSize: [{ blockSize: 100.2 }],
      } as unknown as ResizeObserverEntry])
      await Promise.resolve()
    })

    expect(host.scrollTop).toBe(correctedTop)
  })

  it('向下滚动时不让高度校正抵消用户滚动', async () => {
    const content = Array.from({ length: 80 }, (_, index) => `第 ${index} 段内容`).join('\n\n')
    const actualHeights = new Map<number, number>()
    const host = createPreviewHost(() => 600)

    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this === host) return rect(600, 800, 100)
      const blockIndex = this.dataset.mdBlockIndex
      if (blockIndex !== undefined) {
        const index = Number(blockIndex)
        const top = 100 + Number.parseFloat(this.style.top || '0') - host.scrollTop
        return rect(600, actualHeights.get(index) ?? 100, top)
      }
      return rect(600, 0, 100)
    })

    render(<MarkdownPreview content={content} />, { container: host })
    actualHeights.set(0, 120)

    await act(async () => {
      host.dispatchEvent(new WheelEvent('wheel', { deltaY: 40, bubbles: true }))
      host.scrollTop = 150
      host.dispatchEvent(new Event('scroll'))
    })

    // 用户向下滚动期间，高度实测仍更新缓存，但不能把本次滚动抵消回原位置。
    expect(host.scrollTop).toBe(150)
  })

  it.each([0, 24])('布局补偿保持屏幕锚点且不计入容器的 %ipx 顶部内边距', async (paddingTop) => {
    const content = Array.from({ length: 80 }, (_, index) => `匿名段落 ${index}`).join('\n\n')
    const host = createPreviewHost(() => 600)
    host.style.paddingTop = `${paddingTop}px`
    let firstBlockHeight = 100
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this === host) return rect(600, 800, 100)
      const blockIndex = this.dataset.mdBlockIndex
      if (blockIndex !== undefined) {
        const top = 100 + paddingTop + Number.parseFloat(this.style.top || '0') - host.scrollTop
        return rect(600, Number(blockIndex) === 0 ? firstBlockHeight : 100, top)
      }
      return rect(600, 0, 100 + paddingTop)
    })
    render(<MarkdownPreview content={content} />, { container: host })
    await act(async () => {
      host.scrollTop = 150
      host.dispatchEvent(new Event('scroll'))
    })
    const anchor = host.querySelector<HTMLElement>('[data-md-block-index="1"]')!
    const anchorTop = anchor.getBoundingClientRect().top
    const target = host.querySelector<HTMLElement>('[data-md-block-index="0"]')!
    const observer = TestResizeObserver.instances.find((instance) => instance.targets.has(target))!
    firstBlockHeight = 120
    await act(async () => {
      observer.trigger([{
        target,
        borderBoxSize: [{ blockSize: firstBlockHeight }],
      } as unknown as ResizeObserverEntry])
      await Promise.resolve()
    })
    expect(host.scrollTop).toBe(170)
    expect(anchor.getBoundingClientRect().top).toBe(anchorTop)
  })

  it('向下滚动时 ResizeObserver 高度变化不回写滚动位置', async () => {
    const content = Array.from({ length: 80 }, (_, index) => `第 ${index} 段内容`).join('\n\n')
    const actualHeights = new Map<number, number>()
    const host = createPreviewHost(() => 600)

    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this === host) return rect(600, 800, 100)
      const blockIndex = this.dataset.mdBlockIndex
      if (blockIndex !== undefined) {
        const index = Number(blockIndex)
        const top = 100 + Number.parseFloat(this.style.top || '0') - host.scrollTop
        return rect(600, actualHeights.get(index) ?? 100, top)
      }
      return rect(600, 0, 100)
    })

    render(<MarkdownPreview content={content} />, { container: host })
    const blockObserver = TestResizeObserver.instances.find((observer) => (
      Array.from(observer.targets).some((target) => target instanceof HTMLElement && target.dataset.mdBlockIndex !== undefined)
    ))
    const target = host.querySelector<HTMLElement>('[data-md-block-index="0"]')
    expect(blockObserver).toBeDefined()
    expect(target).not.toBeNull()

    await act(async () => {
      host.dispatchEvent(new WheelEvent('wheel', { deltaY: 40, bubbles: true }))
      host.scrollTop = 150
      host.dispatchEvent(new Event('scroll'))
    })

    actualHeights.set(0, 120)
    await act(async () => {
      blockObserver?.trigger([{
        target: target as HTMLElement,
        borderBoxSize: [{ blockSize: 120 }],
      } as unknown as ResizeObserverEntry])
    })

    expect(host.scrollTop).toBe(150)
  })

  function mountLongPreview() {
    const target = 'UNIQUE-END'
    const content = '# Start\n\n' + ('普通段落，测试连续阅读和换行。'.repeat(9) + '\n\n').repeat(120) + '\n\n# Last stop\n\n' + target + '\n'
    const previewRef = createRef<MarkdownPreviewHandle>()
    const host = createPreviewHost(() => 600)
    document.body.appendChild(host)
    let top = 0
    const totalHeight = () => Number.parseFloat(host.querySelector<HTMLElement>('[data-md-block-index]')?.parentElement?.style.height ?? '0')
    Object.defineProperty(host, 'scrollTop', {
      configurable: true,
      get: () => top,
      set: (y: number) => { top = Math.max(0, Math.min(y, totalHeight() - host.clientHeight)) },
    })
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this === host) return rect(600, 800)
      if (this.dataset.mdBlockIndex !== undefined) {
        const height = this.textContent?.includes(target) ? 32 : 100
        return rect(600, height, Number.parseFloat(this.style.top || '0') - host.scrollTop)
      }
      return rect(600, 0)
    })
    const view = render(<MarkdownPreview ref={previewRef} documentKey="A" content={content} />, { container: host })
    const offset = content.indexOf(target)
    const initialHeight = totalHeight()
    const scrollTo = vi.spyOn(host, 'scrollTo')
    expect(host.textContent).not.toContain(target)
    act(() => {
      previewRef.current?.setSearchState({ query: target, activeOffset: offset })
      previewRef.current?.scrollToOffset(offset)
    })
    expect(scrollTo).toHaveBeenCalledWith({ top: expect.any(Number) })
    expect((scrollTo.mock.calls.at(-1)?.[0] as ScrollToOptions).top).toBeGreaterThan(host.scrollTop)
    expect(host.scrollTop).toBe(initialHeight - host.clientHeight)
    return { host, target, initialHeight, totalHeight, previewRef, view, content }
  }

  it('末尾搜索被旧滚动上限夹紧后，段落测高撑开仍能挂载并高亮目标', async () => {
    const sync = vi.spyOn(previewHighlightRegistry, 'syncBlock')
    const { host, target, totalHeight, initialHeight } = mountLongPreview()
    // 文本控件、组合键和已被消费的按键不能中断搜索。
    const input = document.createElement('input')
    host.appendChild(input)
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'PageUp', bubbles: true }))
    host.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', ctrlKey: true }))
    const consumed = new KeyboardEvent('keydown', { key: 'End', cancelable: true })
    consumed.preventDefault()
    host.dispatchEvent(consumed)
    let lastTop = 0
    // 浏览器仅在位置变化时派发 scroll，不能依赖重复派发相同值来重试。
    for (let i = 0; i < 6 && host.scrollTop !== lastTop; i++) {
      lastTop = host.scrollTop
      await act(async () => { host.dispatchEvent(new Event('scroll')) })
    }
    expect(totalHeight()).toBeGreaterThan(initialHeight)
    expect(host.scrollTop).toBe(lastTop)
    const block = Array.from(host.querySelectorAll<HTMLElement>('[data-md-block-index]'))
      .find((element) => element.textContent?.includes(target))
    expect(block).toBeDefined()
    expect(block!.getBoundingClientRect().top).toBeGreaterThanOrEqual(0)
    expect(block!.getBoundingClientRect().bottom).toBeLessThanOrEqual(host.clientHeight)
    const ranges = sync.mock.calls.flatMap(([, , values]) => values.searchActive ?? [])
    expect(ranges.some((range) => block!.contains(range.startContainer) && range.toString() === target)).toBe(true)
  })

  it.each(['wheel', 'pointerdown', 'touchstart', 'PageUp', 'query', 'close', 'document'])('等待补挂时 %s 使旧定位失效，不回拉', async (action) => {
    const { host, previewRef, view, content } = mountLongPreview()
    await act(async () => {
      if (action === 'document') view.rerender(<MarkdownPreview ref={previewRef} documentKey="B" content={content} />)
      else if (action === 'PageUp') {
        const event = new KeyboardEvent('keydown', { key: 'PageUp', bubbles: true, cancelable: true })
        host.dispatchEvent(event)
        expect(event.defaultPrevented).toBe(false)
      } else if (action === 'query') previewRef.current?.setSearchState({ query: 'Start' })
      else if (action === 'close') previewRef.current?.setSearchState(null)
      else host.dispatchEvent(action === 'wheel' ? new WheelEvent('wheel', { deltaY: -40 }) : new Event(action))
    })
    await act(async () => {
      // 与初始位置不同，确保旧 pending 如果仍有效就会获得补挂机会。
      host.scrollTop = 120
      host.dispatchEvent(new Event('scroll'))
    })
    expect(host.scrollTop).toBe(120)
  })

  it('搜索跳转到未挂载块后按真实关键词 Range 单次校正', async () => {
    const targetText = '搜索目标'
    const content = Array.from({ length: 60 }, (_, index) => (
      index === 45 ? `第 ${index} 段 ${targetText}` : `第 ${index} 段普通内容`
    )).join('\n\n')
    const previewRef = createRef<MarkdownPreviewHandle>()
    const host = createPreviewHost(() => 600)
    const hostTop = 100
    const targetRangeOffset = 80

    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this === host) return rect(600, 800, hostTop)
      const blockIndex = this.dataset.mdBlockIndex
      if (blockIndex !== undefined) {
        const top = hostTop + Number.parseFloat(this.style.top || '0') - host.scrollTop
        return rect(600, 100, top)
      }
      return rect(600, 0, hostTop)
    })

    const originalRangeRects = Range.prototype.getClientRects
    Object.defineProperty(Range.prototype, 'getClientRects', {
      configurable: true,
      value(this: Range) {
        const block = (this.startContainer.parentElement ?? undefined)?.closest<HTMLElement>('[data-md-block-index]')
        const blockRect = block?.getBoundingClientRect()
        return blockRect
          ? [rect(120, 20, blockRect.top + targetRangeOffset)] as unknown as DOMRectList
          : []
      },
    })

    try {
      render(<MarkdownPreview ref={previewRef} content={content} />, { container: host })
      const offset = content.indexOf(targetText)

      await act(async () => {
        previewRef.current?.setSearchState({ query: targetText, activeOffset: offset })
        previewRef.current?.scrollToOffset(offset)
        host.dispatchEvent(new Event('scroll'))
      })

      const targetBlock = Array.from(host.querySelectorAll<HTMLElement>('[data-md-block-index]'))
        .find((element) => element.textContent?.includes(targetText))
      expect(targetBlock).toBeDefined()
      expect(host.scrollTop).toBeCloseTo(Number.parseFloat(targetBlock?.style.top ?? '0') + targetRangeOffset - 24)
    } finally {
      if (originalRangeRects) Object.defineProperty(Range.prototype, 'getClientRects', { configurable: true, value: originalRangeRects })
      else delete (Range.prototype as Range & { getClientRects?: () => DOMRectList }).getClientRects
    }
  })
})
