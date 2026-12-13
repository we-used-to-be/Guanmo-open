import { describe, expect, it, vi } from 'vitest'
import { useChatStore } from '@/stores/chatStore'

const load = vi.hoisted(() => vi.fn())
vi.mock('@/services/agent/conversationCommands', async importOriginal => ({
  ...await importOriginal<typeof import('@/services/agent/conversationCommands')>(),
  loadRecentConversationTurns: load,
}))

const question = { id: 'question', session_id: 'session', role: 'user', content: '问题', created_at: 1 }
const answer = (id: string, created_at: number) => ({
  id, session_id: 'session', parent_id: question.id, role: 'assistant', content: id, created_at,
})

describe('history paging', () => {
  it('discards a delayed page after the conversation is cleared', async () => {
    let resolve!: (rows: unknown[]) => void
    load.mockReturnValueOnce(new Promise(done => { resolve = done }))
    useChatStore.setState({ messages: [], currentSessionId: 'old', historyOffset: 0, hasMoreHistory: true })
    const pending = useChatStore.getState().loadMoreHistory()
    useChatStore.getState().clearMessages()
    const session = useChatStore.getState().currentSessionId
    resolve([question, answer('answer', 2)])
    await pending
    expect(useChatStore.getState()).toMatchObject({ currentSessionId: session, messages: [], historyOffset: 0, hasMoreHistory: true })
  })

  it('shows a shared question once and advances by the number of answer turns', async () => {
    load.mockResolvedValueOnce([question, answer('first', 2), question, answer('second', 3)])
    useChatStore.setState({ messages: [], currentSessionId: 'new', historyOffset: 0, hasMoreHistory: true })
    await useChatStore.getState().loadMoreHistory()
    expect(useChatStore.getState().messages.map(message => message.id)).toEqual(['question', 'first', 'second'])
    expect(useChatStore.getState().historyOffset).toBe(2)
  })
})
