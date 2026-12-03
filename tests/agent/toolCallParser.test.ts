import { describe, expect, it } from 'vitest'
import { hideLikelyToolJsonPrefix, normalizeActionMessage, parseInlineSelectionEditBlock } from '@/services/agent/toolCallParser'

describe('选区替换兼容格式', () => {
  const draft = '第一行「引号」\n```json\n{"key":"a\\b"}\n```'
  const payload = JSON.stringify({ tool: 'replace_current_tab_text', args: { targetId: 'target', newText: draft } })
  const block = `\`\`\`guanmo-edit\n${payload}\n\`\`\``

  it('只分离末尾独立调用块并保留原始稿件', () => {
    const result = parseInlineSelectionEditBlock(`${draft}\n\n${block}`)
    expect(result.answer).toBe(draft)
    expect(result.call?.args.newText).toBe(draft)
  })

  it('普通 JSON 示例、嵌套示例和引用均保留为正文', () => {
    for (const sample of [`\`\`\`json\n${payload}\n\`\`\``, `\`\`\`\`md\n${block}\n\`\`\`\``, block.replace(/^/gm, '> ')]) {
      expect(parseInlineSelectionEditBlock(sample)).toEqual({ answer: sample })
    }
  })

  it.each([`${block}\n${block}`, `${block}\n普通正文`, block.slice(0, -3), '```guanmo-edit\n{oops}\n```'])('拒绝冲突或不完整的调用', (invalid) => {
    const response = `保留这段\n${invalid}`
    expect(parseInlineSelectionEditBlock(response)).toEqual({ answer: response })
    expect(parseInlineSelectionEditBlock(response, true)).toEqual({ answer: '保留这段' })
  })
})

describe('流式工具调用展示过滤', () => {
  it('在工具 JSON 尚未完整时隐藏结构化前缀', () => {
    expect(hideLikelyToolJsonPrefix('{')).toBe('')
    expect(hideLikelyToolJsonPrefix('{tool')).toBe('')
    expect(hideLikelyToolJsonPrefix('{"tool"')).toBe('')
    expect(hideLikelyToolJsonPrefix('{n')).toBe('')
    expect(hideLikelyToolJsonPrefix('{"n')).toBe('')
    expect(hideLikelyToolJsonPrefix('{"needsEditConfirmation"')).toBe('')
    expect(hideLikelyToolJsonPrefix('{"actionMessage"')).toBe('')
  })

  it('完整工具 JSON 仍不会泄漏到聊天消息', () => {
    expect(hideLikelyToolJsonPrefix('{"tool":"replace_current_tab_text","args":{}}')).toBe('')
  })

  it('普通正文不因以大括号开头而被隐藏', () => {
    expect(hideLikelyToolJsonPrefix('{这是普通正文')).toBe('{这是普通正文')
    expect(hideLikelyToolJsonPrefix('普通回答')).toBe('普通回答')
  })

  it('只接受短的单行行动说明', () => {
    expect(normalizeActionMessage('我会先搜索相关资料')).toBe('我会先搜索相关资料')
    expect(normalizeActionMessage('我会先搜索相关资料\n再整理结果')).toBeUndefined()
    expect(normalizeActionMessage('{"tool":"web_search"}')).toBeUndefined()
    expect(normalizeActionMessage('我会读取 C:\\Users\\demo\\note.md')).toBeUndefined()
    expect(normalizeActionMessage('x'.repeat(121))).toBeUndefined()
  })
})
