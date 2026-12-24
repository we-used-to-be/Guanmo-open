import { EditorState } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { history, undo } from '@codemirror/commands'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { tabDestination } from '@/components/editor/tabDrag'
import { editorSelectionForAi } from '@/components/editor/editorSelection'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PromptComposer } from '@/components/ai/PromptComposer'
import { TabBar } from '@/components/editor/TabBar'
import { moveEditorSelection, startEditorDrag } from '@/components/editor/editorDrag'
import { useChatStore } from '@/stores/chatStore'
import { useEditorStore } from '@/stores/editorStore'
import { dropIntoComposer } from '@/services/internalDrag'

afterEach(() => {
  vi.unstubAllGlobals()
  useChatStore.setState({ draftInput: '', contextTags: [] })
})

describe('编辑器选区拖动', () => {
  const state = EditorState.create({
    doc: '12中文34', selection: { anchor: 2, head: 4 }, extensions: history(),
  })

  it('前移、后移、复制都按照原文坐标定位，移动可一次撤销', () => {
    expect(moveEditorSelection(state, 0, false)?.state.doc.toString()).toBe('中文1234')
    expect(moveEditorSelection(state, 6, true)?.state.doc.toString()).toBe('12中文34中文')
    const moved = moveEditorSelection(state, 6, false)!.state
    expect(moved.doc.toString()).toBe('1234中文')
    expect(moved.selection.main.from).toBe(4)
    expect(undo({ state: moved, dispatch: tr => expect(tr.state.doc.eq(state.doc)).toBe(true) })).toBe(true)
  })

  it('从输入框返回移动已有选区后，键盘焦点回到目标编辑器', () => {
    vi.stubGlobal('__TAURI_INTERNALS__', {})
    const view = new EditorView({ state, parent: document.body })
    const input = document.createElement('textarea')
    document.body.append(input)
    const hit = document.elementFromPoint
    try {
      input.focus()
      view.contentDOM.setPointerCapture = vi.fn()
      view.contentDOM.hasPointerCapture = () => false
      document.elementFromPoint = () => view.contentDOM
      vi.spyOn(view, 'posAtCoords').mockReturnValueOnce(3).mockReturnValue(6)
      vi.spyOn(view, 'coordsAtPos').mockReturnValue(null)
      expect(startEditorDrag(new MouseEvent('mousedown', { detail: 1 }), view)).toBe(true)
      for (const type of ['pointermove', 'pointerup']) {
        fireEvent(window, Object.assign(new MouseEvent(type, { clientX: 40, buttons: type === 'pointermove' ? 1 : 0 }),
          { pointerType: 'mouse', isPrimary: true, pointerId: 1 }))
      }
      expect(view.state.doc.toString()).toBe('1234中文')
      expect(view.hasFocus).toBe(true)
    } finally {
      document.elementFromPoint = hit
      view.destroy()
      input.remove()
    }
  })

  it('落在原选区及其边界、只读状态均不改写文档', () => {
    for (const pos of [2, 3, 4]) expect(moveEditorSelection(state, pos, false)).toBeNull()
    const locked = EditorState.create({
      doc: 'abc', selection: { anchor: 0, head: 1 }, extensions: EditorState.readOnly.of(true),
    })
    expect(moveEditorSelection(locked, 3, false)).toBeNull()
  })
})

describe('AI 只复制选文', () => {
  it('文档选区保留 CRLF 原文位置和行号，添加标签不覆盖草稿', () => {
    const tab = { id: 'doc', title: 'note.md', filePath: 'D:/tmp/note.md', content: 'a\r\nb\r\nc', savedContent: '', originalContent: '', modified: false }
    useEditorStore.setState({ tabs: [tab], activeTabId: tab.id })
    const state = EditorState.create({ doc: tab.content, selection: { anchor: 2, head: 5 } })
    const selection = editorSelectionForAi(state, tab)!
    useChatStore.setState({ draftInput: '草稿' })
    render(<PromptComposer streaming={false} onSend={vi.fn()} onCancel={vi.fn()} />)
    const input = screen.getByRole('textbox')
    act(() => dropIntoComposer(input, { kind: 'selection', selection }))
    expect(input).toHaveValue('草稿')
    expect(useChatStore.getState().contextTags).toMatchObject([{
      type: 'selection', filePath: tab.filePath, content: 'b\r\nc',
      selectionFrom: 3, selectionTo: 7, startLine: 2, endLine: 3,
    }])
  })

  it('内部拖放保留草稿和光标，Web 普通文本走复制，文件不转为文字', () => {
    useChatStore.setState({ draftInput: '前后' })
    render(<PromptComposer streaming={false} onSend={vi.fn()} onCancel={vi.fn()} />)
    const input = screen.getByRole('textbox') as HTMLTextAreaElement
    input.setSelectionRange(1, 1)
    fireEvent(input, new Event('focus'))
    dropIntoComposer(input, { kind: 'text', text: '选文' })
    expect(useChatStore.getState().draftInput).toBe('前选文后')
    expect(input.selectionStart).toBe(3)
    const dataTransfer = { types: ['text/plain'], getData: () => '补充', dropEffect: 'move' }
    fireEvent.dragOver(input, { dataTransfer })
    expect(dataTransfer.dropEffect).toBe('copy')
    fireEvent.drop(input, { dataTransfer })
    expect(input.value).toBe('前选文补充后')
    dataTransfer.types.push('Files')
    fireEvent.drop(input, { dataTransfer })
    expect(input.value).toBe('前选文补充后')
  })
})

describe('桌面标签拖动', () => {
  it('按相邻标签原位置的中点让位，支持长短标签跨越与拖回', () => {
    const slots = [{ left: 0, width: 80 }, { left: 84, width: 200 }, { left: 288, width: 90 }]
    expect([103, 105, 260, 110, 0].map(dx => tabDestination(slots, 0, dx))).toEqual([0, 1, 2, 1, 0])
    expect(tabDestination(slots, 2, -105)).toBe(1)
    expect(tabDestination(slots, 2, -250)).toBe(0)
  })

  it('取消后还原让位，跨越阈值才排序且不切换标签', () => {
    vi.stubGlobal('__TAURI_INTERNALS__', {})
    const tabs = ['a', 'b'].map(id => ({
      id, title: id + '.md', filePath: null, content: '', savedContent: '', originalContent: '', modified: false,
    }))
    useEditorStore.setState({ tabs, activeTabId: 'b', viewMode: 'edit' })
    render(<TabBar />)
    const source = screen.getByRole('button', { name: 'a.md' })
    const target = screen.getByRole('button', { name: 'b.md' })
    vi.spyOn(source, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 24, 24))
    vi.spyOn(target, 'getBoundingClientRect').mockReturnValue(new DOMRect(28, 0, 24, 24))
    source.setPointerCapture = vi.fn()
    source.hasPointerCapture = () => false
    const hit = Object.getOwnPropertyDescriptor(document, 'elementFromPoint')
    Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: () => target })
    const pointer = (name: string, x: number) => fireEvent(window, Object.assign(
      new MouseEvent(name, { clientX: x, buttons: name === 'pointermove' ? 1 : 0 }),
      { pointerType: 'mouse', isPrimary: true, pointerId: 1 },
    ))
    try {
      fireEvent.mouseDown(source)
      pointer('pointermove', 3)
      expect(target.style.translate).toBe('')
      pointer('pointermove', 20)
      expect(target.style.translate).toBe('-28px')
      expect(document.querySelector('.gm-drag-badge')).not.toBeInTheDocument()
      pointer('pointermove', 6)
      expect(target.style.translate).toBe('0px')
      pointer('pointermove', 20)
      expect(target.style.translate).toBe('-28px')
      expect(useEditorStore.getState().tabs[0].id).toBe('a')
      fireEvent.keyDown(window, { key: 'Escape' })
      expect(target.style.translate).toBe('')
      pointer('pointerup', 20)
      expect(useEditorStore.getState().tabs[0].id).toBe('a')
      fireEvent.mouseDown(source)
      pointer('pointermove', 20)
      pointer('pointerup', 20)
      fireEvent.click(source)
      expect(useEditorStore.getState().tabs[0].id).toBe('b')
      expect(useEditorStore.getState().activeTabId).toBe('b')
      act(() => useEditorStore.getState().togglePinTab('a'))
      fireEvent.mouseDown(source)
      pointer('pointermove', 40)
      expect(target.style.translate).toBe('')
      pointer('pointerup', 40)
      expect(useEditorStore.getState().tabs.map(tab => tab.id)).toEqual(['b', 'a'])
    } finally {
      if (hit) Object.defineProperty(document, 'elementFromPoint', hit)
      else Reflect.deleteProperty(document, 'elementFromPoint')
    }
  })
})
