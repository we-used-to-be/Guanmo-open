import { webcrypto } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { captureDocumentAnchors, verifyDocumentAnchors } from '../../src/services/aiChatDocumentAnchors'
import { prepareCompressedChatHistory } from '../../src/services/aiChatSummary'

const { checkDocumentAccess } = vi.hoisted(() => ({ checkDocumentAccess: vi.fn(async () => '') }))
vi.mock('../../src/services/markdownFileOpenPolicy', () => ({ readMarkdownFileForOpen: checkDocumentAccess }))
import type { AiProvider, ChatMessage } from '../../src/services/ai/types'
import type { ChatMessageRow } from '../../src/services/database/persistence'

const correction = 'Use red, including the counterexample.'
const early = (id: string, role: string, content: string, parent_id: string | null = null): ChatMessageRow => ({
  id, role, content, parent_id, session_id: 'session', metadata: null, created_at: 1,
})

function setup(turns = 20) {
  const messages = Array.from({ length: turns }, (_, index): ChatMessage[] => [
    { id: `u${index}`, role: 'user', content: `Question ${index}` },
    { id: `a${index}`, parentId: `u${index}`, role: 'assistant', content: `Answer ${index} ${'x'.repeat(480)}` },
  ]).flat()
  const chat = vi.fn(async () => ({
    content: JSON.stringify({
      goals: [], constraints: [], corrections: [{ id: 'invented-by-model', quote: correction }],
      conclusions: [], pending: [], evidence: [],
    }),
  }))
  const controller = new AbortController()
  const loadEarly = vi.fn(async () => [
    early('early-u', 'user', correction),
    early('early-a', 'assistant', 'Acknowledged', 'early-u'),
    { ...early('foreign', 'user', 'secret'), session_id: 'other' },
  ])
  return {
    chat, controller, messages, loadEarly,
    options: {
      messages, loadEarly, sessionId: 'session',
      userMessage: { role: 'user', content: 'Use blue now.' } satisfies ChatMessage,
      client: { chat, contextWindow: 4000 } as unknown as AiProvider,
      getLiveHistoryVersion: () => messages,
      isCurrent: () => true,
      signal: controller.signal,
      cache: { current: null },
    },
  }
}

describe('conversation compression', () => {
  it('leaves short conversations on the original path', async () => {
    const { options, chat, loadEarly } = setup(4)
    expect(await prepareCompressedChatHistory(options)).toHaveLength(8)
    expect(chat).not.toHaveBeenCalled()
    expect(loadEarly).not.toHaveBeenCalled()
  })

  it('recalls an early correction, keeps recent turns, and reuses unchanged sources', async () => {
    const { options, chat, messages } = setup()
    const history = await prepareCompressedChatHistory(options)
    expect(history[0].content).toContain(correction)
    expect(history[0].content).toContain('early-u')
    expect(history[0].content).not.toContain('invented-by-model')
    expect(history[0].content).toContain('较新的用户纠正')
    expect(history.slice(1).map(message => message.content)).toEqual(messages.slice(-8).map(message => message.content))
    expect(JSON.stringify(chat.mock.calls)).not.toContain('secret')
    expect(chat).toHaveBeenCalledWith(expect.objectContaining({ reasoningMode: 'off' }))
    expect(JSON.stringify(chat.mock.calls)).not.toContain('early-u')
    expect(await prepareCompressedChatHistory(options)).toEqual(history)
    expect(chat).toHaveBeenCalledTimes(1)
  })

  it('binds string-array excerpts from the provider to the original message', async () => {
    const { options, chat } = setup()
    chat.mockResolvedValueOnce({
      content: JSON.stringify({
        goals: [], constraints: [correction], corrections: [],
        conclusions: [], pending: [], evidence: [],
      }),
    })
    const history = await prepareCompressedChatHistory(options)
    expect(history[0].content).toContain('"id":"early-u"')
    expect(history[0].content).toContain(correction)
  })

  it('validates a persisted Markdown selection again when reusing the summary', async () => {
    vi.stubGlobal('crypto', webcrypto)
    try {
      const { options, chat, loadEarly } = setup()
      const path = 'C:/fixture/note.md'
      const prefix = '# 匿名夹具\r\n'
      const quote = '原文示例 😀'
      let documents = [{ filePath: path, content: prefix + quote + '\r\n尾部' }]
      const readOpenDocuments = () => documents
      const tags = await captureDocumentAnchors([{
        type: 'selection', filePath: path, title: 'note.md', preview: quote, content: quote,
        selectionFrom: prefix.length, selectionTo: prefix.length + quote.length,
      }], readOpenDocuments)
      expect(tags?.[0].documentVersion).toMatch(/^[a-f0-9]{64}$/)
      const originalRows = await loadEarly()
      loadEarly.mockResolvedValue(originalRows.map(row => row.id === 'early-u'
        ? { ...row, metadata: JSON.stringify({ tags: tags?.map(tag => ({ ...tag, documentWorkspace: 'legacy-workspace' })) }) } : row))
      const request = { ...options, readOpenDocuments }
      const first = await prepareCompressedChatHistory(request)
      expect(first[0].content).toContain(quote)
      expect(first[0].content).toContain('"startLine":2')
      expect(first[0].content).toContain(tags![0].documentVersion)
      expect(JSON.stringify(chat.mock.calls)).not.toContain(path)

      documents = [{ filePath: path, content: prefix + quote + '\r\n尾部已变' }]
      const second = await prepareCompressedChatHistory(request)
      expect(second[0].content).toContain(correction)
      expect(second[0].content).not.toContain(quote)
      expect(chat).toHaveBeenCalledTimes(1)
      documents = [{ filePath: 'C:/other/note.md', content: prefix + quote + '\r\n尾部' }]
      expect(await verifyDocumentAnchors([{ id: 'early-u', tags }], readOpenDocuments)).toEqual([])
      documents = [{ filePath: path, content: prefix + quote + '\r\n尾部' }]
      checkDocumentAccess.mockRejectedValueOnce(new Error('access denied'))
      expect((await prepareCompressedChatHistory(request))[0].content).not.toContain(quote)
      documents = []
      expect((await prepareCompressedChatHistory(request))[0].content).not.toContain(quote)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it.each(['abort', 'scope', 'changed', 'invalid'] as const)('falls back on %s', async (failure) => {
    const { options, chat, messages, loadEarly, controller } = setup()
    if (failure === 'abort') chat.mockImplementationOnce(async () => {
      controller.abort()
      return { content: '{}' }
    })
    if (failure === 'scope') chat.mockImplementationOnce(async () => {
      options.isCurrent = () => false
      return { content: '{}' }
    })
    if (failure === 'changed') {
      loadEarly.mockImplementationOnce(async () => [early('early-u', 'user', correction), early('early-a', 'assistant', 'Old', 'early-u')])
    }
    if (failure === 'invalid') chat.mockResolvedValueOnce({
      content: JSON.stringify({
        goals: [], constraints: [], corrections: [{ id: 'early-u', quote: 'invented' }],
        conclusions: [], pending: [], evidence: [],
      }),
    })
    expect(await prepareCompressedChatHistory(options)).toHaveLength(messages.length)
    expect(options.cache.current).toBeNull()
  })
})
