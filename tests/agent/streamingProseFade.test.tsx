import { act, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ChatBubble } from '@/components/ai/AiPanel'
import { StreamingReplyMarkdown } from '@/components/ai/StreamingReplyMarkdown'
import { AiReplyMarkdown } from '@/components/ai/AiReplyMarkdown'

const Markdown = ({content, animateText, fadeInitial}: {content: string; animateText?: boolean; fadeInitial?: boolean}) =>
  <AiReplyMarkdown animateText={animateText} fadeInitial={fadeInitial}>{content}</AiReplyMarkdown>
const fade = (el: HTMLElement) => Array.from(el.querySelectorAll('.gm-streaming-prose'), node => node.textContent).join('')
afterEach(() => vi.useRealTimers())

describe('流式正文淡入', () => {
  it('只淡入新追加的文本，已展示的内容不会重播', () => {
    vi.useFakeTimers()
    const view = render(<Markdown content="**已有文字**\n\n这是开头" animateText />)
    expect(fade(view.container)).toBe('')
    view.rerender(<Markdown content="**已有文字**\n\n这是开头新的一段话" animateText />)
    expect(fade(view.container)).toBe('新的一段话')
    expect(view.container.querySelector('strong')?.textContent).toBe('已有文字')
    act(() => vi.advanceTimersByTime(350))
    view.rerender(<Markdown content="**已有文字**\n\n这是开头新的一段话又来了" animateText />)
    expect(fade(view.container)).toBe('又来了')
  })
  it('同一批的淡入有短暂分组，且原文完整保留', () => {
    const view = render(<Markdown content="前文" animateText />)
    const added = '新的文字正在柔和出现🙂，内容不会漏掉。'
    view.rerender(<Markdown content={'前文'+added} animateText />)
    const groups = [...view.container.querySelectorAll<HTMLElement>('.gm-streaming-prose')]
    expect(groups.length).toBeGreaterThan(1)
    expect(groups.map(x=>x.textContent).join('')).toBe(added)
    expect(new Set(groups.map(x=>x.style.animationDelay)).size).toBeGreaterThan(1)
    expect(view.container.textContent).toBe('前文'+added)
  })
  it('关闭动效与完成时直接显示原文，无动画标记', () => {
    const view = render(<Markdown content="**前文**" animateText />)
    view.rerender(<Markdown content="**前文** 新字" animateText />)
    expect(fade(view.container)).toContain('新字')
    view.rerender(<Markdown content="**前文** 新字" />)
    expect(fade(view.container)).toBe('')
    expect(view.container.textContent).toBe('前文 新字')
  })
  it('图示闭合和后文同批到达时，不淡入图且后文确实分组', () => {
    vi.useFakeTimers()
    const open='**背景**\n\n```svg\n<svg><text>图中内容</text>'
    const done=open+'</svg>\n```\n\n这是图后的一批文字。'
    const view=render(<StreamingReplyMarkdown content={open} Markdown={Markdown} animateText />)
    view.rerender(<StreamingReplyMarkdown content={done} Markdown={Markdown} animateText />)
    const diagram=view.container.querySelector('svg')
    expect(diagram).not.toBeNull()
    expect(diagram?.querySelector('.gm-streaming-prose')).toBeNull()
    expect(fade(view.container)).toBe('这是图后的一批文字。')
    view.rerender(<StreamingReplyMarkdown content={done+'继续。'} Markdown={Markdown} animateText />)
    act(()=>vi.advanceTimersByTime(100))
    expect(view.container.querySelector('svg')).toBe(diagram)
    expect(fade(view.container)).toContain('继续。')
  })
  it('实际 ChatBubble 动效配置控制富文本动画，停止立即完成', () => {
    vi.useFakeTimers()
    const bubble=(content:string,streaming=true,animation=true)=><ChatBubble role="assistant" content={content} isLast streaming={streaming} streamingAnimationEnabled={animation} paceStream={false}/>
    const view=render(bubble('**开头**'))
    view.rerender(bubble('**开头** 新的一句话。'))
    act(()=>vi.advanceTimersByTime(100))
    expect(fade(view.container)).toContain('新的一句话。')
    view.rerender(bubble('**开头** 新的一句话。', true, false))
    expect(fade(view.container)).toBe('')
    view.rerender(bubble('**开头** 新的一句话。完', false))
    expect(view.container.textContent).toContain('新的一句话。完')
    expect(fade(view.container)).toBe('')
  })
})

it('代码、公式、表格和旧正文不被流式淡入拆分，替换输入不重播', async () => {
  vi.useFakeTimers()
  const view=render(<ChatBubble role="assistant" content="**已显示**" isLast streaming streamingAnimationEnabled/>)
  const output='**已显示**\n\n这是新正文\n\n$x+y$\n\n```js\nconst x=1\n```\n\n|a|b|\n|-|-|\n|1|2|'
  view.rerender(<ChatBubble role="assistant" content={output} isLast streaming streamingAnimationEnabled/>)
  act(()=>vi.advanceTimersByTime(100))
  expect(fade(view.container)).toContain('这是新正文')
  expect(view.container.querySelector('.katex .gm-streaming-prose, pre .gm-streaming-prose, table .gm-streaming-prose')).toBeNull()
  expect(view.container.querySelector('.katex')).not.toBeNull()
  view.rerender(<ChatBubble role="assistant" content="**另一条回答**" isLast streaming streamingAnimationEnabled/>)
  expect(fade(view.container)).toBe('')
})

it('系统减少动态效果时不添加淡入元素', () => {
  vi.spyOn(window,'matchMedia').mockReturnValue({matches:true} as MediaQueryList)
  const view=render(<Markdown content="旧字" animateText />)
  view.rerender(<Markdown content="旧字新字" animateText />)
  expect(fade(view.container)).toBe('')
  expect(view.container.textContent).toBe('旧字新字')
})
