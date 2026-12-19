import type { ReviewMaterial } from './collector'

export interface ReviewChatGroup {
  id: string
  question?: ReviewMaterial
  answers: ReviewMaterial[]
  messages: ReviewMaterial[]
}

/** Associate only rows already admitted by the selected-day collector. */
export function groupReviewChats(materials: readonly ReviewMaterial[]): ReviewChatGroup[] {
  const questions = new Map<string, ReviewChatGroup>()
  const groups: ReviewChatGroup[] = []
  for (const item of materials) {
    if (item.kind !== 'chat' || item.speaker !== 'user') continue
    const group = { id: item.id, question: item, answers: [], messages: [item] } satisfies ReviewChatGroup
    groups.push(group)
    if (item.sessionId && item.sourceMessageId) questions.set(JSON.stringify([item.sessionId, item.sourceMessageId]), group)
  }
  for (const item of materials) {
    if (item.kind !== 'chat' || item.speaker === 'user') continue
    const group = item.sessionId && item.parentMessageId
      ? questions.get(JSON.stringify([item.sessionId, item.parentMessageId])) : undefined
    if (group) {
      group.answers.push(item)
      group.messages.push(item)
    } else groups.push({ id: item.id, answers: [item], messages: [item] })
  }
  return groups.sort((a, b) => (a.messages[0].createdAt ?? 0) - (b.messages[0].createdAt ?? 0)
    || a.id.localeCompare(b.id))
}
