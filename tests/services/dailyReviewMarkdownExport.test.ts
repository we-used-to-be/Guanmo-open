import { expect, it, vi } from 'vitest'
import { DAILY_REVIEW_MARKER } from '@/services/dailyReview/marker'
import { buildMarkdownHtml, exportMarkdownAsHtml } from '@/services/markdownExport'
import { dirnamePath, readBinaryFile, saveFileDialog, writeFile } from '@/hooks/useTauri'

vi.mock('@/hooks/useTauri', () => ({
  dirnamePath: vi.fn(),
  isTauri: () => true,
  joinPath: vi.fn(),
  readBinaryFile: vi.fn(),
  saveFileDialog: vi.fn(),
  writeFile: vi.fn(),
}))

const markdown = DAILY_REVIEW_MARKER + [
  '# 今日回顾',
  '',
  '公式：$q = 2$。',
  '',
  '| 要点 | 解释 |',
  '| --- | --- |',
  '| 查询 | 向量 |',
  '',
  '```mermaid',
  'flowchart LR',
  '  A --> B',
  '```',
  '',
  '[扩展资料](https://example.test/notes)',
  '',
  '![我的示意图](diagram.png)',
].join('\n')
const parse = (html: string) => new DOMParser().parseFromString(html, 'text/html')

it('renders a complete offline review, with native MathML and Mermaid source', () => {
  const doc = parse(buildMarkdownHtml(markdown, '今日回顾'))
  expect(doc.querySelector("meta[http-equiv='Content-Security-Policy']")?.getAttribute('content')).toContain("default-src 'none'")
  expect(doc.querySelector('main math')).not.toBeNull()
  expect(doc.querySelector('main table')).not.toBeNull()
  expect(doc.querySelector('pre code.language-mermaid')?.textContent).toContain('A --> B')
  expect(doc.querySelector('script,link,img,main a[href]')).toBeNull()
  expect(doc.head.innerHTML).not.toContain('cdn.jsdelivr.net')
  expect(doc.querySelector('h1')?.textContent).toBe('今日回顾')
})

it('skips local image resolution when exporting a saved review as HTML', async () => {
  vi.mocked(saveFileDialog).mockResolvedValue('C:/sample/export.html')
  await expect(exportMarkdownAsHtml(markdown, '回顾.md', 'C:/sample/回顾.md')).resolves.toBe('C:/sample/export.html')
  expect(dirnamePath).not.toHaveBeenCalled()
  expect(readBinaryFile).not.toHaveBeenCalled()
  expect(writeFile).toHaveBeenCalledWith('C:/sample/export.html', expect.stringContaining("default-src 'none'"))
})

it('leaves the pre-existing ordinary Markdown export path unchanged', () => {
  const doc = parse(buildMarkdownHtml('![普通图片](diagram.png)', '普通文档'))
  expect(doc.querySelector('head link')?.getAttribute('href')).toContain('cdn.jsdelivr.net')
  expect(doc.querySelector('script')?.textContent).toContain('mermaid@11')
  expect(doc.querySelector('img')?.getAttribute('src')).toBe('diagram.png')
  expect(doc.querySelector("meta[http-equiv='Content-Security-Policy']")).toBeNull()
})
