import { afterEach, beforeEach, expect, it } from 'vitest'
import { useEditorStore } from '@/stores/editorStore'
import { createDailyReviewDraft } from '@/services/dailyReview/draft'
import { runDailyReview, type ReviewRuntime } from '@/services/dailyReview/runner'
import { DAILY_REVIEW_MARKER } from '@/services/dailyReview/marker'

const gate = () => {
  let release!: () => void
  const promise = new Promise<void>(resolve => { release = resolve })
  return { promise, release }
}
const tab = (id: string) => useEditorStore.getState().tabs.find(item => item.id === id)
const clear = () => useEditorStore.setState({ tabs: [], activeTabId: null, recentFiles: [] })
beforeEach(clear)
afterEach(clear)

it.each(['edit', 'save-as', 'close'] as const)(
  'isolates actual streamed draft and same-day retry after user %s',
  async action => {
    const entered = gate(), late = gate()
    const oldController = new AbortController(), nextController = new AbortController()
    let oldDraft: ReturnType<typeof createDailyReviewDraft> | undefined
    let nextDraft: ReturnType<typeof createDailyReviewDraft> | undefined
    const date = '2026-12-25'
    const options = { date, mode: 'exam' as const, length: 'short' as const, deep: false,
      materials: [{ id: 'D1', kind: 'paste', title: '匿名学习材料', text: '学习矩阵维度与点积。' }] }
    const runtime: ReviewRuntime = {
      window: 8192, stream: true,
      client: {
        chat: async () => { throw new Error('小选材不应触发提炼') },
        streamChat: async function* () {
          yield { content: '## 核心知识\n### 矩阵\n第一次部分正文。', done: false }
          entered.release()
          // Simulate a transport that delivers late even after cancellation.
          await late.promise
          yield { content: '\n过期且不能写入的文本。', done: true, finishReason: 'stop' }
        },
      },
    }
    const previous = runDailyReview({
      ...options, signal: oldController.signal,
      onUpdate: markdown => {
        oldDraft ??= createDailyReviewDraft(date, oldController)
        if (!oldDraft.update(markdown)) oldController.abort()
      },
    }, runtime)
    const stopped = expect(previous).rejects.toMatchObject({ name: 'AbortError' })
    try {
      await Promise.race([entered.promise, previous])
      expect(oldDraft).toBeDefined()
      const id = oldDraft!.tabId
      const initial = tab(id)!.content
      expect(initial).toContain('第一次部分正文')
      expect(tab(id)?.ephemeral).toBe(true)

      if (action === 'edit') useEditorStore.getState().updateTabContent(id, '用户修改保留')
      else if (action === 'save-as') useEditorStore.getState().saveTabAs(id, '/fixtures/retained-review.md', 'retained-review.md', initial)
      else useEditorStore.getState().closeTab(id)
      expect(oldController.signal.aborted).toBe(true)
      const snapshot = tab(id) ? { ...tab(id)! } : undefined
      if (snapshot) expect(snapshot.ephemeral).toBe(false)

      const nextText = await runDailyReview({
        ...options, signal: nextController.signal,
        onUpdate: markdown => {
          nextDraft ??= createDailyReviewDraft(date, nextController)
          if (!nextDraft.update(markdown)) nextController.abort()
        },
      }, { ...runtime, client: { ...runtime.client, streamChat: async function* () {
        yield { content: '## 核心知识\n### 新例题\n这次重新生成的有效回顾。', done: true, finishReason: 'stop' }
      } } })
      expect(nextDraft?.tabId).not.toBe(id)
      expect(nextText).toContain('这次重新生成的有效回顾')
      const retryId = nextDraft!.tabId
      nextDraft!.finish()
      const retryContent = tab(retryId)?.content
      expect(retryContent).toBe(DAILY_REVIEW_MARKER + nextText)

      late.release()
      await stopped
      expect(tab(id)).toEqual(snapshot)
      expect(tab(retryId)?.content).toBe(retryContent)
      expect(tab(retryId)?.ephemeral).toBe(false)
      expect(useEditorStore.getState().tabs.some(t => t.content.includes('过期且不能写入'))).toBe(false)
    } finally {
      oldController.abort()
      nextController.abort()
      late.release()
      await previous.catch(() => {})
      oldDraft?.finish()
      nextDraft?.finish()
    }
  },
)
