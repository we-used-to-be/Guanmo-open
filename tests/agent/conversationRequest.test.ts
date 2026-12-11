import { describe, expect, it, vi } from 'vitest'
import type { ContextTag } from '@/types/contextTag'
import { prepareConversationContext } from '@/services/agent/conversationRequest'

const selectionTag: ContextTag = {
  type: 'selection',
  title: '当前选区',
  filePath: 'D:/Anonymous/note.md',
  content: '需要解释的上下文',
  selectionFrom: 10,
  selectionTo: 20,
}

describe('conversation request preparation', () => {
  it('builds tagged context and preserves user message metadata', async () => {
    const readFile = vi.fn(async () => 'unused')
    const prepared = await prepareConversationContext({
      content: '请解释',
      contextTags: [selectionTag],
      readFile,
    })

    expect(readFile).not.toHaveBeenCalled()
    expect(prepared.tagContext).toContain('需要解释的上下文')
    expect(prepared.tagMetadata).toEqual([
      expect.objectContaining({
        type: 'selection',
        title: '当前选区',
        filePath: 'D:/Anonymous/note.md',
        selectionFrom: 10,
        selectionTo: 20,
      }),
    ])
    expect(prepared.userMessage).toEqual(expect.objectContaining({
      role: 'user',
      content: expect.stringContaining('请解释'),
      displayContent: '请解释',
    }))
  })

  it('delegates file context reads and keeps no-tag requests side-effect free', async () => {
    const readFile = vi.fn(async () => '文件内容')
    const prepared = await prepareConversationContext({
      content: '总结文件',
      contextTags: [{ type: 'file', title: '文档', filePath: 'D:/Anonymous/note.md' }],
      readFile,
    })
    expect(readFile).toHaveBeenCalledWith('D:/Anonymous/note.md')
    expect(prepared.tagContext).toContain('文件内容')

    const noTags = await prepareConversationContext({ content: '你好', readFile })
    expect(noTags.tagContext).toBe('')
    expect(noTags.tagMetadata).toEqual([])
  })

  it.each(['不要读取附件', '本轮不读取附件，只回答你好', '不读文件'])('honors a current-turn file refusal before loading an attached file: %s', async content => {
    const readFile = vi.fn().mockResolvedValue('private sentinel')
    const r = await prepareConversationContext({ content, contextTags:[{id:'f',type:'file',title:'test',filePath:'x.md',content:null,preview:''}], readFile })
    expect(readFile).not.toHaveBeenCalled()
    expect(r.tagContext).not.toContain('private sentinel')
  })

  it('does not treat a quoted file refusal as the current user instruction', async () => {
    const readFile = vi.fn().mockResolvedValue('anonymous content')
    const prepared = await prepareConversationContext({
      content: '解释「不读取附件」这句话，然后阅读附件',
      contextTags: [{ id: 'f', type: 'file', title: 'test', filePath: 'x.md', content: null, preview: '' }],
      readFile,
    })
    expect(readFile).toHaveBeenCalledOnce()
    expect(prepared.tagContext).toContain('anonymous content')
  })
})
