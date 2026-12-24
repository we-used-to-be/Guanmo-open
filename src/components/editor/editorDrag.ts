import { EditorSelection, type EditorState } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { editorSelectionForAi } from './editorSelection'
import { useEditorStore } from '@/stores/editorStore'
import { isTauri } from '@/hooks/useTauri'
import { aiDropTarget, dropIntoComposer, trackInternalDrag } from '@/services/internalDrag'

export function moveEditorSelection(state: EditorState, pos: number, copy: boolean) {
  const { from, to } = state.selection.main
  if (state.readOnly || state.selection.ranges.length !== 1 || from === to || (pos >= from && pos <= to)) return null
  const insert = state.sliceDoc(from, to)
  const start = pos > to && !copy ? pos - (to - from) : pos
  return state.update({
    changes: copy ? { from: pos, insert } : [{ from, to }, { from: pos, insert }],
    selection: EditorSelection.single(start, start + to - from),
    userEvent: copy ? 'input.drop' : 'move.drop',
    scrollIntoView: true,
  })
}

export function startEditorDrag(event: MouseEvent, view: EditorView, tabId?: string | null) {
  const { doc, selection } = view.state
  if (selection.main.empty || selection.ranges.length !== 1 || event.detail !== 1 || !isTauri() || view.composing) return false
  const { from, to } = selection.main
  const pos = view.posAtCoords({ x: event.clientX, y: event.clientY })
  if (pos === null || pos < from || pos > to) return false
  const valid = () => view.dom.isConnected && view.state.doc === doc && view.state.selection.eq(selection)
  let caret: HTMLElement | undefined
  return trackInternalDrag(event, view.contentDOM, {
    kind: 'selection',
    click() {
      if (!valid()) return
      view.focus()
      view.dispatch({ selection: { anchor: pos }, userEvent: 'select.pointer' })
    },
    move(target, pointer) {
      const dest = target && view.contentDOM.contains(target)
        ? view.posAtCoords({ x: pointer.clientX, y: pointer.clientY }) : null
      const rect = dest !== null && (dest < from || dest > to) ? view.coordsAtPos(dest) : null
      if (!rect) {
        caret?.remove()
        return
      }
      if (!caret) {
        caret = document.createElement('div')
        caret.style.cssText = 'position:fixed;pointer-events:none;width:2px;background:var(--gm-primary);z-index:100'
      }
      if (!caret.isConnected) document.body.append(caret)
      caret.style.left = rect.left + 'px'
      caret.style.top = rect.top + 'px'
      caret.style.height = (rect.bottom - rect.top) + 'px'
    },
    finish: () => caret?.remove(),
    drop(target, pointer) {
      if (!valid()) return
      if (!view.contentDOM.contains(target)) {
        if (!aiDropTarget(target)) return
        const tab = useEditorStore.getState().tabs.find(item => item.id === tabId)
        const selected = tab && editorSelectionForAi(view.state, tab)
        if (selected) dropIntoComposer(target, { kind: 'selection', selection: selected })
        return
      }
      const dest = view.posAtCoords({ x: pointer.clientX, y: pointer.clientY })
      if (dest === null || !view.state.facet(EditorView.editable)) return
      const transaction = moveEditorSelection(view.state, dest, pointer.ctrlKey)
      if (transaction) {
        view.dispatch(transaction)
        // 从 AI 草稿返回时，下一次撤销应作用于刚移动选区的编辑器。
        view.focus()
      }
    },
  })
}
