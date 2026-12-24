import type { EditorState } from '@codemirror/state'
import { useEditorStore, type Tab } from '@/stores/editorStore'
import { flushEditorInput } from '@/services/editorInputBuffer'

export function editorSelectionForAi(state: EditorState, activeTab: Tab) {
  const sel = state.selection.main
  let text = state.sliceDoc(sel.from, sel.to)
  if (!text.trim()) return
  flushEditorInput(activeTab.id)
  const source = useEditorStore.getState().tabs.find(tab => tab.id === activeTab.id)?.content
  let selectionFrom: number | undefined = sel.from
  let selectionTo: number | undefined = sel.to
  if (source?.includes('\r')) {
    if (source.replace(/\r\n?/g, '\n') === state.doc.toString()) {
      // CodeMirror counts each line break as one position. The tag uses source offsets.
      for (const match of source.matchAll(/\r\n/g)) {
        if (match.index >= selectionTo) break
        if (match.index < selectionFrom) selectionFrom++
        selectionTo++
      }
      text = source.slice(selectionFrom, selectionTo)
    } else {
      selectionFrom = undefined
      selectionTo = undefined
    }
  }
  return {
    title: activeTab.title,
    filePath: activeTab.filePath,
    text,
    startLine: state.doc.lineAt(sel.from).number,
    endLine: state.doc.lineAt(sel.to).number,
    selectionFrom,
    selectionTo,
  }
}
