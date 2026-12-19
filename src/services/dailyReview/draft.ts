import { useEditorStore } from '@/stores/editorStore'
import { DAILY_REVIEW_MARKER } from './marker'

/** One owner per run. The runner supplies complete, display-safe Markdown snapshots. */
export function createDailyReviewDraft(date: string, controller: AbortController) {
  controller.signal.throwIfAborted()
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('学习日期无效')
  const tabId = 'review-' + crypto.randomUUID()
  const title = date + '-今日回顾.md'
  let last = DAILY_REVIEW_MARKER
  let active = true
  let unsubscribe = () => {}
  const find = () => useEditorStore.getState().tabs.find(tab => tab.id === tabId)
  function finish() {
    if (!active) return
    active = false
    unsubscribe()
    controller.signal.removeEventListener('abort', finish)
    // Avoid serialising partial data every frame; once stopped keep it as a normal editable draft.
    const tab = find()
    if (tab?.ephemeral) useEditorStore.getState().retainEphemeralTab(tabId)
  }
  function stillOwnsTab() {
    const tab = find()
    return active && !controller.signal.aborted && !!tab && tab.filePath === null && tab.content === last
  }
  useEditorStore.getState().openTab({ id: tabId, filePath: null, title, content: last, originalContent: '', savedContent: '', modified: true, ephemeral: true })
  unsubscribe = useEditorStore.subscribe(() => {
    if (active && !stillOwnsTab()) controller.abort('回顾标签已关闭、保存或手动编辑')
  })
  controller.signal.addEventListener('abort', finish, { once: true })
  if (!stillOwnsTab()) { finish(); controller.abort() }
  return {
    tabId, finish,
    update(safeMarkdown: string): boolean {
      if (!stillOwnsTab()) return false
      const next = DAILY_REVIEW_MARKER + safeMarkdown
      if (last !== next) {
        last = next // subscribers run synchronously
        useEditorStore.getState().updateTabContent(tabId, next)
      }
      return stillOwnsTab()
    },
  }
}
