import { act, render, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import rehypeKatex from 'rehype-katex'
import { AiReplyMarkdown } from '@/components/ai/AiReplyMarkdown'
import { StreamingReplyMarkdown } from '@/components/ai/StreamingReplyMarkdown'

afterEach(() => vi.useRealTimers())
const Markdown = ({ content }: { content: string }) => <AiReplyMarkdown>{content}</AiReplyMarkdown>

describe('观墨 AI 回复专用 Markdown', () => {
  it('保留 GFM、KaTeX 和调用方的 Markdown 组件', () => {
    const source = '## 标题\n\n$x+1$\n\n| A | B |\n| --- | --- |\n| 1 | 2 |'
    const { container } = render(
      <AiReplyMarkdown
        remarkPlugins={[remarkGfm, remarkMath]}
        rehypePlugins={[rehypeKatex]}
        components={{ h2: ({ children }) => <h2 className="custom-heading">{children}</h2> }}
      >{source}</AiReplyMarkdown>,
    )
    expect(container.querySelector('h2.custom-heading')).toHaveTextContent('标题')
    expect(container.querySelector('table td')).toHaveTextContent('1')
    expect(container.querySelector('.katex')).not.toBeNull()
  })

  it('只把受支持的 SVG 图示转换为元素，普通 HTML 保持文本', () => {
    const source = '<aside>普通说明</aside>\n\n> ```svg\n> <svg viewBox="0 0 10 10"><rect width="1"/><foreignObject><div>非图形内容</div></foreignObject></svg>\n> ```'
    const { container } = render(<AiReplyMarkdown>{source}</AiReplyMarkdown>)
    expect(container).toHaveTextContent('<aside>普通说明</aside>')
    expect(container.querySelector('aside')).toBeNull()
    expect(container.querySelector('blockquote svg rect')).not.toBeNull()
    expect(container.querySelector('svg foreignObject, svg div')).toBeNull()
  })
})

describe('流式预览和正式渲染联动', () => {
  it.each([
    ['引用', '> 图示如下\n>\n> ', '> ', 'blockquote'],
    ['列表', '1. 图示如下\n\n    ', '    ', 'ol li'],
  ])('%s内围栏可分块抵达，显示图示后正文继续', (_name, start, indent, selector) => {
    vi.useFakeTimers()
    const view = render(<StreamingReplyMarkdown content={start + '``'} Markdown={Markdown} />)
    function update(content: string) {
      view.rerender(<StreamingReplyMarkdown content={content} Markdown={Markdown} />)
      act(() => vi.advanceTimersByTime(100))
    }
    const open = start + '```svg\n' + indent + '<svg viewBox="0 0 2 2">\n' + indent + '<rect width="1"/>'
    update(open)
    expect(view.getByRole('status', { name: '正在绘制图示' })).toBeInTheDocument()
    expect(view.container).not.toHaveTextContent('<rect')
    update(open + '\n' + indent + '</svg>\n' + indent + '```\n\n**结束**')
    expect(view.container.querySelectorAll(selector + ' svg rect')).toHaveLength(1)
    expect(view.container.querySelector('strong')).toHaveTextContent('结束')
    expect(view.queryByRole('status', { name: '正在绘制图示' })).toBeNull()
  })

  it('HTML 注释中的围栏和 SVG 不会变成图或抢占后文', () => {
    const source = '开头\n\n<!-- 注释\n```svg\n<svg>\n-->\n\n**结束**'
    const { container } = render(<StreamingReplyMarkdown content={source} Markdown={Markdown} />)
    expect(container.querySelector('strong')).toHaveTextContent('结束')
    expect(container.querySelector('svg')).toBeNull()
    expect(container.querySelector('[role="status"]')).toBeNull()
  })
})

describe('容器中真实的 SVG 与全局引用定义', () => {
  it.each([
    ['引用', '> 图示\n>\n> ', '> ', 'blockquote'],
    ['列表', '1. 图示\n\n    ', '    ', 'ol li'],
  ])('%s内没有 Markdown 围栏的裸 SVG 也会按闭合状态占位', (_name, start, indent, selector) => {
    vi.useFakeTimers()
    const open = start + '<svg viewBox="0 0 2 2">\n' + (indent + '<rect width="1"/>\n').repeat(250)
    const view = render(<StreamingReplyMarkdown content={open} Markdown={Markdown} />)
    expect(view.getByRole('status', { name: '正在绘制图示' })).toBeInTheDocument()
    expect(view.container).not.toHaveTextContent('<rect')
    view.rerender(<StreamingReplyMarkdown content={open + indent + '</svg>\n\n**这里继续**'} Markdown={Markdown} />)
    act(() => vi.advanceTimersByTime(100))
    expect(view.container.querySelectorAll(selector + ' svg rect')).toHaveLength(250)
    expect(view.container.querySelector('strong')).toHaveTextContent('这里继续')
  })

  it.each(['> [guide]: /guide', '- [guide]: /guide', '1. 标题\n\n    [guide]: /guide'])('追加容器中的引用定义后，已完成 SVG 前方的链接继续解析（%s）', definition => {
    vi.useFakeTimers()
    const content = '[查看指南][guide]\n\n```svg\n<svg viewBox="0 0 1 1"><rect width="1"/></svg>\n```\n\n'
    const view = render(<StreamingReplyMarkdown content={content} Markdown={Markdown} />)
    expect(view.queryByRole('link', { name: '查看指南' })).toBeNull()
    view.rerender(<StreamingReplyMarkdown content={content + definition} Markdown={Markdown} />)
    act(() => vi.advanceTimersByTime(100))
    expect(view.getByRole('link', { name: '查看指南' })).toHaveAttribute('href', '/guide')
  })
})

const diagram = '<svg viewBox="0 0 100 60" onload="alert(1)">\n<title>流程</title>\n\n<rect width="50" height="20"/><script>alert(2)</script><image href="https://example.org/x"/></svg>'

it('renders fenced and standalone diagrams without enabling other HTML', async () => {
  const { container } = render(<AiReplyMarkdown>{[
    '说明', '```svg\n' + diagram + '\n```', diagram, '<button>按钮</button>',
    '```xml\n' + diagram + '\n```', '结尾',
  ].join('\n\n')}</AiReplyMarkdown>)
  await waitFor(() => expect(container.querySelectorAll('svg rect')).toHaveLength(2))
  expect(container.querySelector('svg')?.getAttribute('viewBox')).toBe('0 0 100 60')
  expect(container.querySelector('button, script, image, [onload]')).toBeNull()
  expect(container.querySelector('code')?.textContent).toContain(diagram)
  expect(container.textContent).toContain('结尾')
})
