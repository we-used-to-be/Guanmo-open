import { describe, expect, it } from 'vitest'
import { dropOldestCompleteTurns, estimateMessageTokens, estimateModelTokens, estimateRequestTokens, fitModelRequest, isModelContextOverflowError, markCompactableReadGroup, markCurrentTurnStart } from '@/services/ai/contextBudget'
import type { ChatMessage, ChatTool, ModelMessage } from '@/services/ai/types'

describe('contextBudget', () => {
  it('keeps short requests unchanged and trims only the oldest whole turn when the schema pushes it over budget', () => {
    const system: ModelMessage = { role: 'system', content: '固定指令' }
    const oldest: ModelMessage[] = [{ role: 'user', content: '旧问题' }, { role: 'assistant', content: '旧'.repeat(250) }]
    const recent: ModelMessage[] = [{ role: 'user', content: '近期问题' }, { role: 'assistant', content: '近期回答' }]
    const selection: ModelMessage = { role: 'user', content: '本轮选区原文' }
    const question: ModelMessage = { role: 'user', content: '解释选区' }
    markCurrentTurnStart(selection)
    const short = [system, ...recent, selection, question]
    const long = [system, ...oldest, ...recent, selection, question]
    const tools: ChatTool[] = [{
      type: 'function',
      function: { name: 'search', description: '检索'.repeat(50), parameters: { type: 'object', properties: {}, required: [] } },
    }]
    expect(fitModelRequest(short, { contextWindow: 640, tools })).toBe(short)
    expect(fitModelRequest(long, { contextWindow: 640 })).toBe(long)
    expect(fitModelRequest(long, { contextWindow: 640, tools })).toEqual(short)
    expect(estimateRequestTokens(short, tools)).toBeLessThanOrEqual(480)
  })

  it('deduplicates complete marked read groups before removing history and keeps the source ID', () => {
    const history: ModelMessage[] = [{ role: 'user', content: '旧问题' }, { role: 'assistant', content: '旧答案' }]
    const current: ModelMessage = { role: 'user', content: '本轮问题' }
    markCurrentTurnStart(current)
    const readGroup = (id: string): ModelMessage[] => {
      const call: ModelMessage = { role: 'assistant', content: '', tool_calls: [
        { id, type: 'function', function: { name: 'search_knowledge', arguments: '{}' } },
      ] }
      markCompactableReadGroup(call)
      return [call, { role: 'tool', tool_call_id: id, content: '[S1] ' + '证'.repeat(200) }]
    }
    const latest = readGroup('latest')
    const original = [...history, current, ...readGroup('old'), ...latest]
    expect(fitModelRequest(original, { contextWindow: 640 })).toEqual([...history, current, ...latest])
    expect(original).toHaveLength(7)
    expect(() => fitModelRequest([...history, current, ...latest], { contextWindow: 320 }))
      .toThrow('请缩小问题或引用资料范围')
  })

  describe('isModelContextOverflowError', () => {
    it.each([
      ['context length exceeded'],
      ['context window too large'],
      ['maximum context length reached'],
      ['too many tokens'],
      ['token limit exceeded'],
      ['上下文超限'],
      ['输入过长'],
      ['This model context window is too large'],
    ])('detects overflow phrase: %s', (message) => {
      expect(isModelContextOverflowError(new Error(message))).toBe(true)
    })

    it('does not flag unrelated errors', () => {
      expect(isModelContextOverflowError(new Error('network error'))).toBe(false)
      expect(isModelContextOverflowError(new Error('invalid api key'))).toBe(false)
    })
  })

  describe('dropOldestCompleteTurns', () => {
    const systemMessage: ChatMessage = { role: 'system', content: 'system prompt' }

    it('keeps system and current user when dropping oldest turn', () => {
      const messages: ChatMessage[] = [
        systemMessage,
        { role: 'user', content: 'question 1' },
        { role: 'assistant', content: 'answer 1' },
        { role: 'user', content: 'question 2' },
        { role: 'assistant', content: 'answer 2' },
        { role: 'user', content: 'current question' },
      ]
      const result = dropOldestCompleteTurns(messages)
      expect(result).toEqual([
        systemMessage,
        { role: 'user', content: 'question 2' },
        { role: 'assistant', content: 'answer 2' },
        { role: 'user', content: 'current question' },
      ])
    })

    it('does not drop when there is only one user message', () => {
      const messages: ChatMessage[] = [
        systemMessage,
        { role: 'user', content: 'current question' },
      ]
      const result = dropOldestCompleteTurns(messages)
      expect(result).toEqual(messages)
    })

    it('keeps messages matched by keepMessage predicate', () => {
      const keepMessage = (message: ChatMessage) => message.content.includes('selection')
      const messages: ChatMessage[] = [
        systemMessage,
        { role: 'user', content: 'question 1' },
        { role: 'assistant', content: 'answer 1 with selection context' },
        { role: 'user', content: 'current question' },
      ]
      const result = dropOldestCompleteTurns(messages, { keepMessage })
      expect(result).toEqual([
        systemMessage,
        { role: 'assistant', content: 'answer 1 with selection context' },
        { role: 'user', content: 'current question' },
      ])
    })

    it('returns a shallow copy even when nothing is dropped', () => {
      const messages: ChatMessage[] = [{ role: 'user', content: 'only' }]
      const result = dropOldestCompleteTurns(messages)
      expect(result).not.toBe(messages)
      expect(result).toEqual(messages)
    })
  })

  describe('token estimation', () => {
    it('counts non-ascii chars as one token each', () => {
      expect(estimateModelTokens('你好')).toBe(2)
    })

    it('estimates ascii tokens at roughly four chars per token', () => {
      expect(estimateModelTokens('hello world')).toBe(3)
    })

    it('adds message overhead', () => {
      expect(estimateMessageTokens({ role: 'user', content: 'hi' })).toBe(5)
    })
  })
})
