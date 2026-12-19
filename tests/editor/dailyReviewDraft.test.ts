import { beforeEach, expect, it } from 'vitest'
import { useEditorStore } from '@/stores/editorStore'
import { createDailyReviewDraft } from '@/services/dailyReview/draft'
import { DAILY_REVIEW_MARKER, isDailyReviewDocument } from '@/services/dailyReview/marker'
import { scheduleMarkdownDocumentIndex, getPendingIndexTimerPaths } from '@/services/rag/indexer'

beforeEach(() => { useEditorStore.setState({ tabs: [], activeTabId: null }) })
const text = (id:string) => useEditorStore.getState().tabs.find(t=>t.id===id)?.content

it('pre-cancelled runs cannot open or mutate a document', () => {
  const c = new AbortController(); c.abort()
  expect(() => createDailyReviewDraft('2026-12-20',c)).toThrow()
  expect(useEditorStore.getState().tabs).toHaveLength(0)
})
it('cancel preserves partials; retry and late terminal callbacks cannot overwrite either tab', () => {
  const c = new AbortController(), a = createDailyReviewDraft('2026-12-20', c)
  expect(a.update('先回忆')).toBe(true)
  expect(useEditorStore.getState().tabs[0]).toMatchObject({ filePath:null, title:'2026-12-20-今日回顾.md', ephemeral:true })
  c.abort(); expect(useEditorStore.getState().tabs[0].ephemeral).toBe(false)
  const b = createDailyReviewDraft('2026-12-20', new AbortController())
  expect(b.tabId).not.toBe(a.tabId); expect(b.update('答案')).toBe(true)
  expect(a.update('迟到')).toBe(false); a.finish(); b.finish()
  expect(text(b.tabId)).toBe(DAILY_REVIEW_MARKER+'答案')
  expect(text(a.tabId)).toBe(DAILY_REVIEW_MARKER+'先回忆')
})
it('close aborts output; editing one tab prevents any further writes to it', () => {
  const c = new AbortController(), a = createDailyReviewDraft('2026-12-20', c)
  useEditorStore.getState().updateTabContent(a.tabId,'我的版本')
  expect(c.signal.aborted).toBe(true); expect(a.update('替换')).toBe(false); expect(text(a.tabId)).toBe('我的版本')
  const d = new AbortController(), b = createDailyReviewDraft('2026-12-20',d)
  useEditorStore.getState().closeTab(b.tabId); expect(d.signal.aborted).toBe(true)
  expect(b.update('迟到')).toBe(false); expect(text(b.tabId)).toBeUndefined()
})
it('namespaced frontmatter survives rename and Windows newlines but cannot match examples in prose', () => {
  expect(isDailyReviewDocument('\uFEFF'+DAILY_REVIEW_MARKER.replace(/\n/g,'\r\n')+'# 复习')).toBe(true)
  expect(isDailyReviewDocument('# 举例\n'+DAILY_REVIEW_MARKER)).toBe(false)
  expect(isDailyReviewDocument('---\nguanmo_workflow: daily-review\n---\n')).toBe(false)
  expect(scheduleMarkdownDocumentIndex('/fixtures/renamed.md','重命名',DAILY_REVIEW_MARKER+'正文')).toBe(false)
  expect(getPendingIndexTimerPaths()).toEqual([])
})
