import { act, fireEvent, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ChatBubble } from '@/components/ai/AiPanel'

const bubble = (content: string, streaming = true, animation = true) =>
  <ChatBubble role="assistant" content={content} isLast streaming={streaming}
    streamingAnimationEnabled={animation} paceStream={false} />
const partial = '## 现在\n\n**重点**：先看图。\n\n```svg\n<svg viewBox="0 0 10 10">\n' + '<rect width="1" height="1"/>\n'.repeat(200)
const finish = partial + '</svg>\n```'
const nextUpdate = () => act(() => vi.advanceTimersByTime(120))

afterEach(() => vi.useRealTimers())

describe('AI 回复的流式 Markdown', () => {
  it.each([true, false])('动画=%s 时先排版，图完成前不展开源码、完成后不用等 stop', animation => {
    vi.useFakeTimers()
    const view = render(bubble(partial, true, animation))
    const body = () => view.container.querySelector('.gm-ai-reply-body')!
    expect(body().querySelector('h2')).toHaveTextContent('现在')
    expect(body().querySelector('strong')).toHaveTextContent('重点')
    expect(body()).not.toHaveTextContent('<rect')
    expect(body().querySelector('svg rect')).toBeNull()
    expect(view.getByRole('status', { name: '正在绘制图示' })).toBeInTheDocument()
    expect(body().querySelector('.gm-streaming-caret')).toBeNull()
    view.rerender(bubble(finish + '\n\n| A | B |\n|---|---|\n| 1 | 2 |', true, animation))
    nextUpdate()
    expect(body().querySelectorAll('svg rect')).toHaveLength(200)
    expect(body().querySelector('table')).toHaveTextContent('12')
    expect(body().querySelector('.gm-streaming-caret')).toBeNull()
  })

  it.each([true, false])('动画=%s 时保留首字等待、正文不显示光标，来源不额外空出一行', animation => {
    const reply = (content: string, streaming: boolean) =>
      <ChatBubble role="assistant" content={content} isLast streaming={streaming}
        streamingAnimationEnabled={animation} paceStream={false}
        sources={[{ kind: 'memory', memoryId: 's', content: '演示来源' }]} />
    const view = render(reply('', true))
    expect(view.getByLabelText('正在生成')).toBeInTheDocument()
    view.rerender(reply('先看示例', true))
    expect(view.queryByLabelText('正在生成')).toBeNull()
    expect(view.container.querySelector('.gm-streaming-caret')).toBeNull()
    const toggle = view.getByRole('button', { name: '1 个来源' })
    const spacing = () => getComputedStyle(toggle.closest('.gm-ai-message-actions')!).paddingTop
    const activePadding = spacing()
    fireEvent.click(toggle)
    expect(view.getByText('演示来源')).toBeInTheDocument()
    view.rerender(reply('先看示例', false))
    expect(spacing()).toBe(activePadding)
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
  })

  it('停止时立即使用真实原文，不遗留等待占位或写回旧回答', () => {
    vi.useFakeTimers()
    const view = render(bubble(partial))
    view.rerender(bubble(partial + '尚未闭合'))
    view.rerender(bubble(partial + '尚未闭合', false))
    expect(view.container.querySelector('pre')).toHaveTextContent('尚未闭合')
    expect(view.queryByRole('status', { name: '正在绘制图示' })).toBeNull()
    nextUpdate()
    expect(view.container.querySelector('.gm-streaming-caret')).toBeNull()
  })

  it('代码示例不被误识别为图；语言要求 xml 时保留源码', () => {
    vi.useFakeTimers()
    const view = render(bubble('示例：\n\n````markdown\n```svg\n<svg>\n```\n````\n\n~~~xml\n<svg><text>保留源文</text></svg>'))
    const body = view.container.querySelector('.gm-ai-reply-body')!
    expect(body.querySelectorAll('pre').length).toBeGreaterThan(0)
    expect(body).toHaveTextContent('保留源文')
    expect(view.queryByRole('status', { name: '正在绘制图示' })).toBeNull()
  })

  it('裸 SVG 按相同规则显示，回复替换不显示旧图', () => {
    vi.useFakeTimers()
    const view = render(bubble('示意\n\n<svg viewBox="0 0 3 3">\n<rect width="1"/>'))
    expect(view.container).not.toHaveTextContent('<rect')
    view.rerender(bubble('示意\n\n<svg viewBox="0 0 3 3">\n<rect width="1"/></svg>'))
    nextUpdate()
    expect(view.container.querySelector('.gm-ai-reply-body svg rect')).not.toBeNull()
    view.rerender(bubble('## 全新回答'))
    expect(view.container.querySelector('.gm-ai-reply-body svg rect')).toBeNull()
    expect(view.container.querySelector('h2')).toHaveTextContent('全新回答')
  })
  it('流中公式、GFM、普通代码按最终规则排版，不激活普通原生 HTML', () => {
    const source = '### 原理\n\n$a+b$\n\n~~~js\nconst x = 2\n~~~\n\n<aside title="原文">说明</aside>'
    const view = render(bubble(source))
    const body = () => view.container.querySelector('.gm-ai-reply-body')!
    expect(body().querySelector('.katex')).not.toBeNull()
    expect(body().querySelector('pre code')).toHaveTextContent('const x = 2')
    expect(body().querySelector('aside')).toBeNull()
    const before = body().querySelector('.ai-message-content')!.innerHTML
    view.rerender(bubble(source, false))
    expect(body().querySelector('.ai-message-content')!.innerHTML).toBe(before)
  })
})
