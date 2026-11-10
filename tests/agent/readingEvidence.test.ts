import { describe, expect, it, vi } from 'vitest'
import { prepareConversationContext } from '@/services/agent/conversationRequest'
import type { ContextTag } from '@/types/contextTag'

const file: ContextTag = {
  id: 'file-1',
  type: 'file',
  title: '匿名文档',
  filePath: 'C:/Temp/anonymous.md',
  content: null,
  preview: '',
}
const markdown = [
  '# 匿名文档',
  '## 准备工作',
  ...Array.from({ length: 60 }, (_, index) => `前段匿名材料 ${index} ${'准备材料。'.repeat(70)}`),
  '## 部署步骤',
  '末章证据：开启测试开关。',
  '### 回滚',
  '恢复默认设置。',
].join('\n\n')

describe('reading evidence in the conversation request', () => {
  it.each([
    '总结最后一章',
    '请总结最后一章，写出校验码和回滚步骤，并给出依据行号。',
    '解释部署步骤',
    '总结第 2 章的回滚步骤',
  ])('includes the requested chapter for %s', async (content) => {
    const readFile = vi.fn(async () => markdown)
    const result = await prepareConversationContext({ content, contextTags: [file], readFile })
    expect(readFile).toHaveBeenCalledExactlyOnceWith(file.filePath)
    expect(result.userMessage.content).toContain('指定章节原文覆盖')
    expect(result.tagContext).toContain('末章证据')
    expect(result.tagContext).toContain('恢复默认设置')
    expect(result.tagContext).not.toContain('前段匿名材料')
    expect(result.fileCoverage).toBe('section_chunks')
  })

  it('keeps a named subheading scoped to its own section', async () => {
    const result = await prepareConversationContext({
      content: '解释回滚',
      contextTags: [file],
      readFile: async () => markdown,
    })
    expect(result.tagContext).toContain('恢复默认设置')
    expect(result.tagContext).not.toContain('末章证据')
  })

  it('includes early and late excerpts while reporting partial coverage', async () => {
    const result = await prepareConversationContext({
      content: '总结整篇',
      contextTags: [file],
      readFile: async () => markdown,
    })
    expect(result.tagContext).toContain('全文部分覆盖')
    expect(result.tagContext).toContain('前段匿名材料 0')
    expect(result.tagContext).toContain('末章证据')
    expect(result.tagContext.length).toBeLessThanOrEqual(8000)
    expect(result.fileCoverage).toBe('document_partial')
  })

  it('reports missing chapter evidence instead of claiming full coverage', async () => {
    const result = await prepareConversationContext({
      content: '总结第 9 章',
      contextTags: [file],
      readFile: async () => markdown,
    })
    expect(result.tagContext).toContain('指定章节未定位')
    expect(result.tagContext).not.toContain('原文覆盖')
    expect(result.fileCoverage).toBe('none')
  })

  it('does not read a selection as a file or broaden its scope', async () => {
    const readFile = vi.fn(async () => markdown)
    const result = await prepareConversationContext({
      content: '解释选区',
      contextTags: [{ ...file, type: 'selection', content: '选中的匿名内容' }],
      readFile,
    })
    expect(readFile).not.toHaveBeenCalled()
    expect(result.tagContext).toContain('选中的匿名内容')
    expect(result.tagContext).not.toContain('原文覆盖')
  })
})
