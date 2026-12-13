import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MarkdownPreview } from '@/components/editor/MarkdownPreview'
import { createRef } from 'react'
import type { MarkdownPreviewHandle } from '@/components/editor/markdownPreviewTypes'
import { buildDocumentRangeInfo, previewHighlightRegistry } from '@/services/previewHighlight'
import { createMarkdownPreviewModel } from '@/services/markdownPreviewModel'
import { createReadingMarkAnchor, readingDocumentId, type ReadingMark } from '@/services/readingMarks'

const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard')

afterEach(() => {
  if (originalClipboard) Object.defineProperty(navigator, 'clipboard', originalClipboard)
  else delete (navigator as Navigator & { clipboard?: Clipboard }).clipboard
})

describe('MarkdownPreview 代码块复制', () => {
  it.each(['c++', 'c#', 'http', 'typescript'])('显示标准围栏 %s 的完整语言名并复制内容', (language) => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    const content = `\`\`\`${language}\nexample\n\`\`\``
    render(<MarkdownPreview content={content} />)
    expect(screen.getByText(language)).toBeInTheDocument()
    expect(screen.getByTitle(`复制 ${language} 代码`)).toHaveClass('opacity-0')
    fireEvent.click(screen.getByTitle(`复制 ${language} 代码`))
    expect(writeText).toHaveBeenCalledWith('example')
  })
  it.each(['text', 'plaintext', 'PlainText'])('%s 无标题栏，复制按钮在悬停或键盘聚焦时显示且独立于滚动区，保留源码及行内代码边界', async (language) => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    const content = ['行内 `value`', '', '```' + language, '  first', 'second', '```'].join('\n')
    const { container } = render(<MarkdownPreview content={content} />)
    expect(screen.queryByText(language)).toBeNull()
    expect(container.querySelector('p code')).toHaveTextContent('value')
    expect(container.querySelector('p code')).toHaveStyle({ borderRadius: 'var(--gm-radius-compact)' })
    expect(container.querySelector('pre code')).not.toHaveStyle({ borderRadius: 'var(--gm-radius-compact)' })
    const button = screen.getByRole('button', { name: `复制 ${language} 代码` })
    expect(button.tabIndex).toBe(0)
    expect(button).toHaveClass('opacity-0', 'group-hover:opacity-100', 'focus-visible:opacity-100')
    expect(button.parentElement).toHaveClass('group')
    expect(button.parentElement).toBe(container.querySelector('.gm-code-block'))
    expect(button.parentElement).toHaveStyle({ display: 'flex', flexDirection: 'row-reverse' })
    fireEvent.click(button)
    expect(writeText).toHaveBeenCalledWith('  first\nsecond')
    expect(await screen.findByText('已复制')).toBe(button)
  })
  it.each(['Patch', 'js', 'text', 'http'])('保留围栏外的 %s 正文和独立源码映射', (label) => {
    const fence = '```\nexample content\n```'
    const content = `${label}\n\n${fence}`
    render(<MarkdownPreview content={content} />)
    expect(screen.getByText(label).closest('p')).not.toBeNull()
    expect(screen.getByTitle('复制代码')).toHaveClass('opacity-0')
    const model = createMarkdownPreviewModel(content)
    expect(model.blocks.map((block) => block.rawSource)).toEqual([label, fence])
    expect(model.blocks.map((block) => block.textSegments.map((segment) => segment.text).join(''))).toEqual([label, 'example content'])
  })
  it('整篇 HTML 兼容渲染时保留围栏外正文', () => {
    const content = '<div>\n\njs\n\n```\nconst target = 1\n```\n\n</div>'
    const { container } = render(<MarkdownPreview content={content} />)
    expect(container.querySelector('[data-md-render-mode]')).toHaveAttribute('data-md-render-mode', 'whole')
    expect(screen.getByText('js').closest('p')).not.toBeNull()
    expect(screen.getByTitle('复制代码')).toBeInTheDocument()
  })
  it('被代码块分开的有序列表保留起始序号', () => {
    const content = '1. 第一项\n\njs\n\n```\nconst a = 1\n```\n\n2. 第二项\n\njs\n\n```\nconst b = 2\n```'
    const { container } = render(<MarkdownPreview content={content} />)
    expect(Array.from(container.querySelectorAll('ol')).map((list) => list.start)).toEqual([1, 2])
  })
  it('不将普通正文或已有语言标记覆盖为代码语言', () => {
    const content = '普通正文\n\n```\ntext\n```\n\njs\n\n```css\na {}\n```'
    render(<MarkdownPreview content={content} />)
    expect(screen.getByTitle('复制代码')).toBeInTheDocument()
    expect(screen.getByTitle('复制 css 代码')).toBeInTheDocument()
    expect(screen.getByText('普通正文')).toBeInTheDocument()
  })
  it.each(['', 'jsx'])('代码块语言 %s 保留源码高亮映射', (language) => {
    const content = `\`\`\`${language}\n// ❌ 每次渲染都会执行 computeExpensiveValue，即使值被忽略\nconst [data, setData] = useState(computeExpensiveValue());\n\n// ✅ 只在首次渲染时执行\nconst [data, setData] = useState(() => computeExpensiveValue());\n\`\`\``
    const { container } = render(<MarkdownPreview content={content} />)
    const spans = Array.from(container.querySelectorAll('code [data-gm-src-from]'))
    expect(spans.map((span) => span.textContent).join('')).toBe(content.slice(content.indexOf('\n') + 1, content.lastIndexOf('\n')))
  })
  it.each(['', 'jsx'])('代码块语言 %s 注册搜索高亮', (language) => {
    const content = `\`\`\`${language}\nconst target = 1\n\`\`\``
    const ref = createRef<MarkdownPreviewHandle>()
    const sync = vi.spyOn(previewHighlightRegistry, 'syncBlock')
    render(<MarkdownPreview content={content} ref={ref} />)
    ref.current?.setSearchState({ query: 'target', activeOffset: content.indexOf('target') })
    const ranges = sync.mock.calls.flatMap(([, , values]) => values.searchActive ?? [])
    expect(ranges.map((range) => range.toString()).join('')).toBe('target')
    expect(ranges.every((range) => range.startContainer.isConnected)).toBe(true)
    sync.mockRestore()
  })
  it.each(['', 'jsx'])('CRLF 文档中代码块语言 %s 注册搜索高亮', (language) => {
    const content = `\`\`\`${language}\r\nconst target = 1\r\nreturn target\r\n\`\`\``
    const ref = createRef<MarkdownPreviewHandle>()
    const sync = vi.spyOn(previewHighlightRegistry, 'syncBlock')
    render(<MarkdownPreview content={content} ref={ref} />)
    ref.current?.setSearchState({ query: 'target', activeOffset: content.indexOf('target') })
    const ranges = sync.mock.calls.flatMap(([, , values]) => values.searchActive ?? [])
    expect(ranges.map((range) => range.toString()).join('')).toBe('target')
    sync.mockClear()
    ref.current?.setSearchState({ query: 'target', activeOffset: content.lastIndexOf('target') })
    const secondRanges = sync.mock.calls.flatMap(([, , values]) => values.searchActive ?? [])
    expect(secondRanges.map((range) => range.toString()).join('')).toBe('target')
    sync.mockRestore()
  })
  it.each(['', 'jsx'])('CRLF 文档中代码块语言 %s 恢复批注高亮', (language) => {
    const content = `\`\`\`${language}\r\nconst target = 1\r\nreturn target\r\n\`\`\``
    const model = createMarkdownPreviewModel(content)
    const from = content.indexOf('target')
    const to = from + 'target'.length
    const path = 'C:/temp/anonymous.md'
    const mark: ReadingMark = {
      id: 'mark', documentId: readingDocumentId(path), documentPath: path, type: 'annotation', color: 'green', note: 'note',
      anchor: createReadingMarkAnchor(model, { range: buildDocumentRangeInfo(model, from, to)!.range, from, to, text: 'target', startLine: 2, endLine: 2 }),
      createdAt: 1, updatedAt: 1,
    }
    const sync = vi.spyOn(previewHighlightRegistry, 'syncBlock')
    const { container } = render(<MarkdownPreview content={content} filePath={path} readingMarks={[mark]} />)
    const ranges = sync.mock.calls.flatMap(([, , values]) => values.markGreen ?? [])
    expect(ranges.some((range) => range.toString() === 'target' && range.startContainer.isConnected)).toBe(true)
    expect(container.querySelector('[data-gm-reading-mark-id="mark"]')).toHaveTextContent('target')
    sync.mockRestore()
  })
  it.each([
    ['有语言标记的高亮代码', '```js\nconst answer = 42;\nconsole.log(answer);\n```', '复制 js 代码', 'const answer = 42;\nconsole.log(answer);'],
    ['无语言标记的代码', '```\nplain text\nsecond line\n```', '复制代码', 'plain text\nsecond line'],
  ])('%s 复制原始代码文本', async (_name, content, buttonTitle, expected) => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })

    render(<MarkdownPreview content={content} />)
    fireEvent.click(screen.getByTitle(buttonTitle))

    expect(writeText).toHaveBeenCalledWith(expected)
  })
})
