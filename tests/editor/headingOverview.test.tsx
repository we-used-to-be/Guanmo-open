import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { HeadingOverview } from '@/components/editor/HeadingOverview'

const sample = Array.from({ length: 70 }, (_, line) => ({
  id: String(line), line, text: '标题 ' + line, level: line % 3 + 1,
}))
function setup(dual = false) {
  const jump = vi.fn()
  render(<div>
    <main data-reading-surface="left" data-testid="page" />
    <main data-reading-surface="right" data-testid="other" />
    <aside className="gm-markdown-toc--overview"><HeadingOverview dualPreview={dual} activeHeading="0" sections={[
      { key: 'left-doc', title: '目录', toc: sample, onHeadingClick: jump },
    ]} /></aside></div>)
  const toggle = screen.getByRole('button', { name: '展开目录' })
  const region = screen.getByRole('region', { name: '目录' })
  return { toggle, region, jump }
}
afterEach(() => { vi.useRealTimers() })
it('短暂路过不打开；停留后展开且可在离开宽限期取消关闭', () => {
  vi.useFakeTimers()
  const { toggle, region } = setup()
  fireEvent.pointerEnter(toggle)
  expect(region).toHaveAttribute('data-phase', 'capsule')
  act(() => vi.advanceTimersByTime(120))
  fireEvent.pointerLeave(region)
  act(() => vi.advanceTimersByTime(400))
  expect(region).toHaveAttribute('data-phase', 'rest')
  fireEvent.pointerEnter(toggle)
  act(() => vi.advanceTimersByTime(360))
  expect(toggle).toHaveAttribute('aria-expanded', 'true')
  fireEvent.pointerLeave(region)
  act(() => vi.advanceTimersByTime(80))
  fireEvent.pointerEnter(region)
  act(() => vi.advanceTimersByTime(150))
  expect(toggle).toHaveAttribute('aria-expanded', 'true')
})
it('选择目录只调用对应的导航；支持分级与当前项语义', () => {
  const { toggle, jump } = setup()
  fireEvent.click(toggle)
  expect(screen.getByRole('button', { name:'H1 标题 0' })).toHaveAttribute('aria-current', 'location')
  const row = screen.getByRole('button', { name:'H3 标题 2' })
  expect(row.style.paddingInlineStart).toBe('40px')
  expect(Array.from(row.querySelectorAll('i'), e => e.dataset.branch)).toEqual(['space','end'])
  fireEvent.click(row)
  expect(jump).toHaveBeenCalledExactlyOnceWith(sample[2])
  expect(toggle).toHaveAttribute('aria-expanded', 'true')
})

it('跳转将焦点移到正文时保持目录展开，随后仍可正常失焦关闭', () => {
  const target = document.createElement('button')
  document.body.appendChild(target)
  const jump = vi.fn(() => target.focus())
  const view = render(<div><aside className="gm-markdown-toc--overview">
    <HeadingOverview sections={[{ key: 'doc', title: '目录', toc: sample, onHeadingClick: jump }]} />
  </aside></div>)
  const toggle = screen.getByRole('button', { name: '展开目录' })
  fireEvent.click(toggle)
  const row = screen.getByRole('button', { name: 'H1 标题 0' })
  row.focus()
  fireEvent.click(row)
  expect(jump).toHaveBeenCalledOnce()
  expect(target).toHaveFocus()
  expect(toggle).toHaveAttribute('aria-expanded', 'true')
  fireEvent.pointerDown(target)
  expect(toggle).toHaveAttribute('aria-expanded', 'false')
  view.unmount()
  target.remove()
})

it('点击标题及正文滚动更新当前标题时保留展开目录的位置', () => {
  const jump = vi.fn()
  const renderPage = (active: string) => <div>
    <main data-reading-surface="left" data-testid="reading" />
    <aside className="gm-markdown-toc--overview"><HeadingOverview activeHeading={active} sections={[
      { key: 'doc', title: '目录', toc: sample, onHeadingClick: jump },
    ]} /></aside>
  </div>
  const view = render(renderPage('0'))
  fireEvent.click(screen.getByRole('button', { name: '展开目录' }))
  const list = view.container.querySelector<HTMLDivElement>('.gm-overview-list')!
  list.scrollTop = 420
  fireEvent.click(screen.getByRole('button', { name: 'H3 标题 20' }))
  expect(jump).toHaveBeenCalledExactlyOnceWith(sample[20])
  view.rerender(renderPage('20'))
  fireEvent.scroll(screen.getByTestId('reading'))
  view.rerender(renderPage('21'))
  expect(list.scrollTop).toBe(420)
  expect(screen.getByRole('button', { name: 'H1 标题 21' })).toHaveAttribute('aria-current', 'location')
})

it('目录仅在对应方向有更多内容时显示渐隐，并响应尺寸变化', () => {
  let resize: ResizeObserverCallback | undefined
  const original = globalThis.ResizeObserver
  globalThis.ResizeObserver = class {
    constructor(callback: ResizeObserverCallback) { resize = callback }
    observe() {} unobserve() {} disconnect() {}
  }
  try {
    const { toggle, region } = setup()
    fireEvent.click(toggle)
    const list = region.querySelector<HTMLDivElement>('.gm-overview-list')!
    let height = 300
    Object.defineProperties(list, {
      clientHeight: { get: () => height },
      scrollHeight: { value: 1000 },
    })
    act(() => resize?.([], {} as ResizeObserver))
    expect(list).not.toHaveAttribute('data-fade-top')
    expect(list).toHaveAttribute('data-fade-bottom')
    list.scrollTop = 200
    fireEvent.scroll(list)
    expect(list).toHaveAttribute('data-fade-top')
    expect(list).toHaveAttribute('data-fade-bottom')
    list.scrollTop = 700
    fireEvent.scroll(list)
    expect(list).toHaveAttribute('data-fade-top')
    expect(list).not.toHaveAttribute('data-fade-bottom')
    height = 1000
    list.scrollTop = 0
    act(() => resize?.([], {} as ResizeObserver))
    expect(list).not.toHaveAttribute('data-fade-top')
    expect(list).not.toHaveAttribute('data-fade-bottom')
  } finally {
    globalThis.ResizeObserver = original
  }
})
it('收起动画不会覆盖手动滚动；同一正文滚动才重置记忆', () => {
  vi.useFakeTimers()
  const { toggle, region } = setup(true)
  const getList = () => region.querySelector<HTMLDivElement>('.gm-overview-list')!
  const close = () => {
    fireEvent.keyDown(toggle, { key: 'Escape' })
    act(() => vi.advanceTimersByTime(400))
  }
  fireEvent.click(toggle)
  fireEvent.wheel(getList(), { deltaY: 320 })
  getList().scrollTop = 320
  fireEvent.scroll(getList())
  close()
  fireEvent.scroll(screen.getByTestId('other'))
  fireEvent.click(toggle)
  expect(getList().scrollTop).toBe(320)
  close()
  fireEvent.scroll(screen.getByTestId('page'))
  fireEvent.click(toggle)
  expect(getList().scrollTop).toBe(0)
})

it('手动浏览后以实际可见标题折回，正文滚动才重新居中', () => {
  vi.useFakeTimers()
  const { toggle, region } = setup(true)
  fireEvent.click(toggle)
  const el = region.querySelector<HTMLDivElement>('.gm-overview-list')!
  Object.defineProperty(el, 'clientHeight', { value: 180 })
  Array.from(el.children).forEach((row, i) => {
    Object.defineProperties(row, { offsetTop: {value:i*30}, offsetHeight:{value:30} })
  })
  fireEvent.wheel(el); el.scrollTop = 600; fireEvent.scroll(el)
  fireEvent.keyDown(toggle, {key:'Escape'})
  act(() => vi.advanceTimersByTime(400))
  expect(toggle.querySelector('[data-marker="23"]')).toHaveStyle({top:'calc(50% + 0px)'})
  expect(toggle.querySelector('[data-marker="0"]')).toBeNull()
  fireEvent.scroll(screen.getByTestId('other'))
  expect(toggle.querySelector('[data-marker="0"]')).toBeNull()
  fireEvent.scroll(screen.getByTestId('page'))
  expect(toggle.querySelector('[data-marker="0"]')).toHaveStyle({top:'calc(50% + 0px)'})
})

const headings = [
  [1, '第一篇'], [2, '同名'], [4, '甲'], [3, '乙'],
  [1, '第二篇'], [3, '同名'], [6, '丙'],
] as const
const exampleToc = headings.map(([level, text], line) => ({ level, text, line, id: String(line) }))
function fixture(active = '2') {
  const onHeadingClick = vi.fn()
  const view = render(<HeadingOverview sections={[{
    key: 'example', title: '目录', toc: exampleToc, onHeadingClick, activeHeading: active,
  }]} />)
  const toggle = screen.getByRole('button', { name: '展开目录' })
  const row = (i: number) => view.container.querySelector<HTMLButtonElement>(`[data-index="${i}"]`)!
  return { view, row, toggle, onHeadingClick }
}

it('不同标题级别的收起标记宽度一致', () => {
  const { toggle } = fixture()
  expect((toggle.querySelector('[data-marker="0"]') as HTMLElement).style.width)
    .toBe((toggle.querySelector('[data-marker="2"]') as HTMLElement).style.width)
})

it('悬停和键盘聚焦不显示提示，点击仍可导航', () => {
  const { view, row, toggle, onHeadingClick } = fixture()
  fireEvent.click(toggle)
  fireEvent.pointerEnter(row(2))
  expect(view.container.querySelector('[role=tooltip]')).toBeNull()
  expect(row(2)).toHaveAttribute('aria-current', 'location')
  fireEvent.click(row(3))
  expect(onHeadingClick).toHaveBeenCalledWith(exampleToc[3])
  fireEvent.focus(row(3))
  expect(view.container.querySelector('[role=tooltip]')).toBeNull()
})

it('双预览只展开交互所在的目录', () => {
  vi.useFakeTimers()
  render(<HeadingOverview dualPreview sections={[
    { key: 'left-a', title: '左栏', toc: exampleToc, onHeadingClick: vi.fn(), activeHeading: '2' },
    { key: 'right-b', title: '右栏', toc: exampleToc, onHeadingClick: vi.fn(), activeHeading: '2' },
  ]} />)
  const right = screen.getByRole('region', { name: '右栏' })
  fireEvent.pointerEnter(right)
  act(() => vi.advanceTimersByTime(360))
  expect(right).toHaveAttribute('data-phase', 'open')
  expect(screen.getByRole('region', { name: '左栏' })).toHaveAttribute('data-phase', 'rest')
})
