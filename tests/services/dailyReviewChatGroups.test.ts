import { describe, expect, it } from 'vitest'
import { groupReviewChats } from '@/services/dailyReview/chatGroups'
import type { ReviewMaterial } from '@/services/dailyReview/collector'

function row(id: string, sessionId: string, speaker: 'user' | 'assistant', createdAt: number, parentMessageId?: string): ReviewMaterial {
  return { id: 'chat:' + id, kind: 'chat', title: id, text: id, sessionId, sourceMessageId: id, speaker, createdAt, parentMessageId }
}

describe('review chat groups', () => {
  it('groups replies with their question within a session and keeps unmatched rows', () => {
    const groups = groupReviewChats([
      row('answer', 'one', 'assistant', 1, 'question'),
      row('other', 'two', 'assistant', 2, 'question'),
      row('question', 'one', 'user', 3),
      row('second', 'one', 'assistant', 4, 'question'),
      row('orphan', 'one', 'assistant', 5, 'missing'),
    ])
    expect(groups.find(group => group.question)?.messages.map(item => item.sourceMessageId)).toEqual(['question', 'answer', 'second'])
    expect(groups.filter(group => !group.question).map(group => group.answers[0].sourceMessageId)).toEqual(['other', 'orphan'])
  })
  it('maps forty same-timestamp messages from interleaved sessions to twenty complete groups', () => {
    const rows: ReviewMaterial[] = []
    for (let i = 0; i < 20; i++) {
      const session = i % 2 ? 'one' : 'two'
      rows.push(row('answer' + i, session, 'assistant', 1, 'question' + i))
      rows.push(row('question' + i, session, 'user', 1))
    }
    const groups = groupReviewChats(rows)
    expect(groups).toHaveLength(20)
    for (const group of groups) {
      expect(group.messages).toHaveLength(2)
      expect(group.messages.map(message => message.speaker)).toEqual(['user', 'assistant'])
      expect(group.answers[0].parentMessageId).toBe(group.question?.sourceMessageId)
    }
  })
})
