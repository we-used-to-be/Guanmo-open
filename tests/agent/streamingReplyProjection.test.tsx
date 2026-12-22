import { act, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { memo } from 'react'
import * as svgRanges from '@/services/svgSourceRanges'
import { StreamingReplyMarkdown, streamPreview } from '@/components/ai/StreamingReplyMarkdown'

const nextUpdate = () => act(() => vi.advanceTimersByTime(120))
afterEach(() => vi.useRealTimers())

describe('流式 Markdown 显示预算', () => {
  it('长 SVG 到达时不重复调用 Markdown 解析器；图后继续追加时复用已完成部分', () => {
    vi.useFakeTimers()
    const renderDocument = vi.fn(({ content }: { content: string }) => <p>{content.length}</p>)
    const Markdown = memo(renderDocument)
    const prefix = '# 图解\n\n'
    const fence = prefix + '~~~~svg\r\n<svg viewBox="0 0 10 10">\r\n'
    const rows = '<rect x="1" width="10"/>\r\n'.repeat(3000)
    const view = render(<StreamingReplyMarkdown content={fence} Markdown={Markdown} />)
    expect(renderDocument).toHaveBeenCalledTimes(1)
    view.rerender(<StreamingReplyMarkdown content={fence + rows} Markdown={Markdown} />)
    nextUpdate()
    expect(renderDocument).toHaveBeenCalledTimes(1)
    const diagram = fence + rows + '</svg>\r\n~~~~'
    view.rerender(<StreamingReplyMarkdown content={diagram + '\n\n后文'} Markdown={Markdown} />)
    nextUpdate()
    view.rerender(<StreamingReplyMarkdown content={diagram + '\n\n后文继续'} Markdown={Markdown} />)
    nextUpdate()
    expect(renderDocument.mock.calls.filter(([{ content }]) => content.includes('<rect'))).toHaveLength(1)
    expect(renderDocument.mock.calls.at(-1)?.[0].content.trim()).toBe('后文继续')
  })

  it('短围栏不关闭长围栏，来源定义跨图时保持整篇 Markdown 解析', () => {
    const open = '[详情][ref]\n\n````svg\n<svg></svg>\n```'
    expect(streamPreview(open)).toMatchObject({ pending: true })
    const complete = open + '\n````\n\n[ref]: /local'
    expect(streamPreview(complete)).toEqual({ pending: false, stable: '', markdown: complete })
  })

  it('裸 SVG 无闭标签时不做 XML 范围扫描，图后续写不重新遍历同一棵图', () => {
    vi.useFakeTimers()
    const scan = vi.spyOn(svgRanges, 'collectSvgSourceRanges')
    const Markdown = memo(({ content }: { content: string }) => <p>{content.length}</p>)
    const open = '<svg viewBox="0 0 1 1">\n' + '<rect width="1"/>\n'.repeat(3000)
    const view = render(<StreamingReplyMarkdown content={open} Markdown={Markdown} />)
    expect(scan).not.toHaveBeenCalled()
    const closed = open + '</svg>\n\n正文'
    view.rerender(<StreamingReplyMarkdown content={closed} Markdown={Markdown} />)
    nextUpdate()
    expect(scan).toHaveBeenCalledTimes(1)
    view.rerender(<StreamingReplyMarkdown content={closed + '继续输出'} Markdown={Markdown} />)
    nextUpdate()
    expect(scan).toHaveBeenCalledTimes(1)
  })

})

describe('容器与注释中的 SVG 边界', () => {
  it.each([
    ['引用', '> 图示如下\n>\n> ', '> ', '> ```'],
    ['列表', '1. 图示如下\n\n    ', '    ', '    ```'],
    ['嵌套列表', '- 图示如下\n  - ', '    ', '    ```'],
  ])('%s内的 SVG 源码暂不展开，闭合后回到同一容器', (_name, start, indent, end) => {
    const open = start + '```svg\n' + indent + '<svg>\n' + indent + '<rect width="1"/>'
    const progress = streamPreview(open)
    expect(progress.pending).toBe(true)
    expect(progress.markdown).toContain('图示如下')
    expect(progress.markdown).not.toContain('<rect')
    const complete = open + '\n' + indent + '</svg>\n' + end
    const result = streamPreview(complete)
    expect(result).toEqual({ pending: false, stable: '', markdown: complete })
  })

  it.each(['', '> '])('多行 HTML 注释中的伪 SVG 不触发占位，也不吞掉后文（%s）', quote => {
    const source = '开头\n\n' + ['<!-- 注释', '```svg', '<svg>', '-->'].map(line => quote + line).join('\n') + '\n\n后文继续'
    expect(streamPreview(source)).toEqual({ pending: false, stable: '', markdown: source })
  })

  it('匹配有容器结束的未闭围栏，不吞掉下一个独立段落', () => {
    const source = '> ```svg\n> <svg>\n\n离开引用之后的正文'
    expect(streamPreview(source)).toEqual({ pending: false, stable: '', markdown: source })
  })
})
