import { act, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AiReplyMarkdown } from '@/components/ai/AiReplyMarkdown'
import { StreamingReplyMarkdown, streamPreview } from '@/components/ai/StreamingReplyMarkdown'

afterEach(() => vi.useRealTimers())
const Markdown = ({ content }: { content: string }) => <AiReplyMarkdown>{content}</AiReplyMarkdown>

describe('裸 SVG 后紧接正文', () => {
  it.each(['', '> ', '    '])('无须等待空行就能显示图与分批正文（前缀 %j）', indent => {
    vi.useFakeTimers()
    const lead = indent === '    ' ? '1. 开头\n\n' : ''
    const open = lead + indent + '<svg viewBox="0 0 2 2">\n' + indent + '<rect width="1"/>'
    const closed = open + '\n' + indent + '</svg>\n'
    const view = render(<StreamingReplyMarkdown content={open} Markdown={Markdown} />)
    expect(view.getByRole('status')).toBeInTheDocument()
    view.rerender(<StreamingReplyMarkdown content={closed} Markdown={Markdown} />)
    act(() => vi.advanceTimersByTime(100))
    expect(view.container.querySelector('svg rect')).toBeInTheDocument()
    let source = closed + indent
    for (const part of ['**第一段**', '第二段。', '第三段。']) {
      source += part
      view.rerender(<StreamingReplyMarkdown content={source} Markdown={Markdown} />)
      act(() => vi.advanceTimersByTime(180))
      expect(view.container.querySelector('svg rect')).toBeInTheDocument()
      expect(view.container).toHaveTextContent(part.replace(/\*/g, ''))
    }
    expect(view.container.querySelector('strong')).toHaveTextContent('第一段')
    view.rerender(<Markdown content={source} />)
    expect(view.container.querySelector('svg rect')).toBeInTheDocument()
    expect(view.container.querySelector('strong')).toHaveTextContent('第一段')
  })
})

it('粒子占位没有可见文字、图标或光标，仍为屏幕阅读器提供状态', () => {
  const source = '问题背景\n\n```svg\n<svg><text>图内文字</text>'
  const view = render(<StreamingReplyMarkdown content={source} Markdown={Markdown} />)
  const status = view.getByRole('status', { name: '正在绘制图示' })
  expect(status).toHaveClass('gm-streaming-svg-placeholder')
  expect(status).toHaveTextContent(/^$/)
  expect(status.querySelector('canvas[aria-hidden="true"]')).toBeInTheDocument()
  expect(status.querySelector('svg, img')).toBeNull()
  expect(view.container.querySelector('.gm-streaming-caret')).toBeNull()
  expect(view.container).not.toHaveTextContent('图内文字')
})

it('连续 token 不重启动效；两次绘图之间正文光标恢复，结束时不残留', () => {
  vi.useFakeTimers()
  const partial = '正文\n\n```svg\n<svg>'
  const closed = partial + '</svg>\n```\n正文续写'
  const view = render(<StreamingReplyMarkdown content={partial} Markdown={Markdown} />)
  const first = view.getByRole('status').querySelector('canvas')
  const caret = () => view.container.querySelector('.gm-streaming-caret')
  function stream(content: string) {
    view.rerender(<StreamingReplyMarkdown content={content} Markdown={Markdown} />)
    act(() => vi.advanceTimersByTime(100))
  }
  stream(partial + '<circle')
  expect(view.getByRole('status').querySelector('canvas')).toBe(first)
  expect(caret()).toBeNull()
  stream(closed)
  expect(view.queryByRole('status')).toBeNull()
  expect(caret()).toBeInTheDocument()
  stream(closed + '\n\n```svg\n<svg>')
  expect(view.getByRole('status')).toBeInTheDocument()
  expect(caret()).toBeNull()
  view.rerender(<Markdown content={closed} />)
  expect(view.queryByRole('status')).toBeNull()
  expect(caret()).toBeNull()
})

describe('SVG 收尾与后文的独立刷新', () => {
  it('围栏闭合时立即交付画面，后文分批到达不等待其他批次', () => {
    vi.useFakeTimers()
    const Markdown = ({ content }: { content: string }) => <p>{content}</p>
    const open = '开头\n\n```svg\n<svg><rect width="1"/>'
    const closed = open + '</svg>\n```\n'
    const view = render(<StreamingReplyMarkdown content={open} Markdown={Markdown} />)
    expect(view.getByRole('status')).toBeInTheDocument()
    view.rerender(<StreamingReplyMarkdown content={closed} Markdown={Markdown} />)
    expect(view.queryByRole('status')).toBeNull()
    expect(view.container).toHaveTextContent('</svg>')
    act(() => vi.advanceTimersByTime(40))
    let source = closed
    for (const part of ['第一批。', '第二批。', '第三批。']) {
      source += part
      view.rerender(<StreamingReplyMarkdown content={source} Markdown={Markdown} />)
      act(() => vi.advanceTimersByTime(80))
      expect(view.container).toHaveTextContent(part)
      act(() => vi.advanceTimersByTime(100))
    }
  })

  it('已闭合的顶层 SVG 围栏后只有一处换行时，也复用已解析的图', () => {
    const diagram = '```svg\n<svg></svg>\n```'
    expect(streamPreview(diagram + '\n首句')).toEqual({ pending: false, stable: diagram, markdown: '\n首句' })
    expect(streamPreview(diagram + '\n首句继续', diagram)).toEqual({ pending: false, stable: diagram, markdown: '\n首句继续' })
    const withDefinition = diagram + '\n[指南]: /local'
    expect(streamPreview(withDefinition, diagram)).toEqual({ pending: false, stable: '', markdown: withDefinition })
  })
})

it('保留未转义的普通 HTML 为文字，并解析跨图的引用定义', () => {
  const content = '[指南][ref]\n\n<svg viewBox="0 0 2 2"><rect width="1"/></svg>\n[ref]: /guide\n\n<aside>文字</aside>'
  const view = render(<Markdown content={content} />)
  expect(view.getByRole('link', { name: '指南' })).toHaveAttribute('href', '/guide')
  expect(view.container.querySelector('svg rect')).toBeInTheDocument()
  expect(view.container.querySelector('aside')).toBeNull()
  expect(view.container).toHaveTextContent('<aside>文字</aside>')
})

it('示例代码中的 SVG 不会被误识别为需要补空行的图片', () => {
  const content = '```xml\n<svg><rect/></svg>\n这行仍在代码围栏中\n```'
  const view = render(<Markdown content={content} />)
  expect(view.container.querySelector('svg')).toBeNull()
  expect(view.container.querySelector('pre code')?.textContent).toBe('<svg><rect/></svg>\n这行仍在代码围栏中\n')
})


it('结束围栏没有换行时就绘图，收到换行和后文也不重挂图形', () => {
  vi.useFakeTimers()
  const open = '```svg\n<svg><rect width="1" />'
  const closed = open + '</svg>\n```'
  const view = render(<StreamingReplyMarkdown content={open} Markdown={Markdown} />)
  view.rerender(<StreamingReplyMarkdown content={closed} Markdown={Markdown} />)
  const diagram = view.container.querySelector('svg')
  expect(diagram).toBeInTheDocument()
  view.rerender(<StreamingReplyMarkdown content={closed + '\n第一批'} Markdown={Markdown} />)
  act(() => vi.advanceTimersByTime(100))
  expect(view.container.querySelector('svg')).toBe(diagram)
  expect(view.container).toHaveTextContent('第一批')
})

it('裸 SVG 内部含空行也不会把后续正文吞入 HTML', () => {
  const source = '<svg viewBox="0 0 3 3">\n<rect width="1"/>\n\n<circle r="1"/>\n</svg>\n**图后正常**'
  const view = render(<Markdown content={source} />)
  expect(view.container.querySelector('svg circle')).toBeInTheDocument()
  expect(view.container.querySelector('strong')).toHaveTextContent('图后正常')
})

it('相邻裸图与下一层引用都保留原有结构', () => {
  const svg = '<svg viewBox="0 0 2 2">\n<rect width="1"/>\n</svg>'
  const source = [svg, svg, '**两图后正文**'].join('\n')
  const view = render(<Markdown content={source} />)
  expect(view.container.querySelectorAll('svg')).toHaveLength(2)
  expect(view.container.querySelector('strong')).toHaveTextContent('两图后正文')
  const quote = svg.split('\n').map(line => '> ' + line).join('\n')
  view.rerender(<Markdown content={quote + '\n> > **嵌套正文**'} />)
  expect(view.container.querySelector('blockquote > svg')).toBeInTheDocument()
  expect(view.container.querySelector('blockquote blockquote strong')).toHaveTextContent('嵌套正文')
})
