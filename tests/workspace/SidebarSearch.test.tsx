import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { searchWorkspace, readWorkspaceSearchMatch, isTauri } = vi.hoisted(() => ({
  searchWorkspace: vi.fn(),
  readWorkspaceSearchMatch: vi.fn(),
  isTauri: vi.fn(() => true),
}))

vi.mock('@/hooks/useTauri', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/hooks/useTauri')>(),
  searchWorkspace,
  readWorkspaceSearchMatch,
  isTauri,
}))
vi.mock('@/services/rag/indexer', () => ({ scheduleMarkdownDocumentIndex: vi.fn() }))

import { SidebarSearch } from '@/components/file-tree/SidebarSearch'
import { useAppStore } from '@/stores/appStore'
import { useEditorStore } from '@/stores/editorStore'
import { useToastStore } from '@/stores/toastStore'

const root = { id: 'notes', name: '笔记', path: 'D:/notes' }
const hit = { line: 2, column: 2, before: '😀', matched: '中文', after: '' }
const results = {
  files: [{ relativePath: 'note.md', version: 'old', matches: [hit] }],
  tooLarge: 0, unreadable: 0, invalidUtf8: 0, scanLimited: false, resultsLimited: false,
}

function pickWorkspace() {
  fireEvent.click(screen.getByRole('button', { name: '搜索范围' }))
  fireEvent.click(screen.getByRole('menuitem', { name: '工作区 · 笔记' }))
}

describe('file sidebar search', () => {
  beforeEach(() => {
    const toastStore = useToastStore.getState()
    toastStore.toasts.forEach(({ id }) => toastStore.removeToast(id))
    useAppStore.setState({ workspaceRoots: [root] })
    useEditorStore.setState({ tabs: [], activeTabId: null, pendingReveal: null, viewMode: 'preview' })
    searchWorkspace.mockReset()
    readWorkspaceSearchMatch.mockReset()
    isTauri.mockReturnValue(true)
  })

  it('defaults to the live document and reveals the exact unsaved match', () => {
    useEditorStore.getState().setViewMode('edit')
    const editor = useEditorStore.getState()
    editor.addTab('D:/notes/current.md', 'current.md', '标题')
    const id = useEditorStore.getState().activeTabId!
    editor.updateTabContent(id, '标题\r\n😀中文')
    render(<SidebarSearch />)
    expect(screen.getByRole('button', { name: '搜索范围' }).textContent).toBe('')
    fireEvent.change(screen.getByRole('textbox', { name: '搜索关键词' }), { target: { value: '中文' } })
    fireEvent.click(screen.getByRole('button', { name: /2.*中文/ }))
    expect(useEditorStore.getState().viewMode).toBe('edit')
    expect(useEditorStore.getState().pendingReveal).toMatchObject({
      tabId: id, startLine: 2, surface: 'editor', match: { column: 2, text: '中文' },
    })
    expect(searchWorkspace).not.toHaveBeenCalled()
    expect(useEditorStore.getState().tabs[0].modified).toBe(true)
  })

  it('keeps the query when switching scope and relocates a disk hit in an existing draft', async () => {
    useEditorStore.getState().addTab('D:/notes/note.md', 'note.md', '标题\n😀中文')
    const id = useEditorStore.getState().activeTabId!
    useEditorStore.getState().updateTabContent(id, '标题\n草稿\n😀中文')
    searchWorkspace.mockResolvedValue(results)
    readWorkspaceSearchMatch.mockResolvedValue({ path: 'D:/notes/note.md', content: '标题\n😀中文', version: 'old' })
    render(<SidebarSearch />)
    fireEvent.change(screen.getByRole('textbox', { name: '搜索关键词' }), { target: { value: '中文' } })
    pickWorkspace()
    await screen.findByText('note.md')
    expect(searchWorkspace).toHaveBeenCalledWith(root.path, '中文', expect.any(String), expect.any(AbortSignal))
    fireEvent.click(screen.getByRole('button', { name: /2.*中文/ }))
    await waitFor(() => expect(useEditorStore.getState().pendingReveal).toMatchObject({ tabId: id, startLine: 3, surface: 'preview' }))
    expect(useEditorStore.getState().viewMode).toBe('preview')
    expect(useEditorStore.getState().tabs[0].content).toContain('草稿')
  })

  it('cancels a query when its workspace is removed and ignores its late result', async () => {
    let finish!: (result: typeof results) => void
    searchWorkspace.mockImplementation(() => new Promise((resolve) => { finish = resolve }))
    render(<SidebarSearch />)
    pickWorkspace()
    fireEvent.change(screen.getByRole('textbox', { name: '搜索关键词' }), { target: { value: '中文' } })
    await waitFor(() => expect(searchWorkspace).toHaveBeenCalled())
    const signal = searchWorkspace.mock.calls[0][3] as AbortSignal
    expect(document.querySelector('[aria-busy="true"] [aria-hidden="true"]')).toBeInTheDocument()
    expect(screen.queryByText('正在搜索…')).not.toBeInTheDocument()
    act(() => useAppStore.getState().removeWorkspaceRoot(root.id))
    expect(signal.aborted).toBe(true)
    await act(async () => finish(results))
    expect(screen.queryByText('note.md')).not.toBeInTheDocument()
  })

  it.each([
    ['disk', 'different'], ['draft', 'different'], ['disk', 'identical'], ['draft', 'identical'], ['disk', 'truncated'],
  ])('rejects a deleted %s hit when a %s hit remains', async (changed, context) => {
    const identical = context !== 'different'
    const remaining = identical ? 'alpha 中文 tail' : 'beta 中文 tail'
    const original = `alpha 中文 tail\n${remaining}`
    const updated = remaining
    const first = { line: 1, column: 6, before: 'alpha ', matched: '中文', after: ' tail' }
    const second = { ...first, line: 2, before: identical ? 'alpha ' : 'beta ', column: identical ? 6 : 5 }
    searchWorkspace.mockResolvedValue({
      ...results,
      resultsLimited: context === 'truncated',
      files: [{ ...results.files[0], matches: context === 'truncated' ? [first] : [first, second] }],
    })
    if (changed === 'draft') {
      const editor = useEditorStore.getState()
      editor.addTab('D:/notes/note.md', 'note.md', original)
      editor.updateTabContent(useEditorStore.getState().activeTabId!, updated)
    }
    readWorkspaceSearchMatch.mockResolvedValue({
      path: 'D:/notes/note.md', content: changed === 'disk' ? updated : original,
      version: changed === 'disk' ? 'new' : 'old',
    })
    render(<SidebarSearch />)
    pickWorkspace()
    fireEvent.change(screen.getByRole('textbox', { name: '搜索关键词' }), { target: { value: '中文' } })
    const staleRow = await screen.findByRole('button', { name: /1.*alpha.*中文/ })
    fireEvent.click(staleRow)
    await waitFor(() => expect(useToastStore.getState().toasts).toMatchObject([
      { type: 'warning', message: '正文已变化，请在搜索框按 Enter 重新搜索。' },
    ]))
    expect(staleRow).toHaveClass('ring-gm-error')
    if (context !== 'truncated') expect(screen.getByRole('button', { name: /2.*中文/ })).not.toHaveClass('ring-gm-error')
    expect(useEditorStore.getState().pendingReveal).toBeNull()
    expect(useEditorStore.getState().tabs).toHaveLength(changed === 'draft' ? 1 : 0)

    if (changed === 'draft') return
    searchWorkspace.mockResolvedValue({ ...results, files: [{ ...results.files[0], version: 'new', matches: [{ ...second, line: 1 }] }] })
    fireEvent.keyDown(screen.getByRole('textbox', { name: '搜索关键词' }), { key: 'Enter' })
    const refreshedRow = await screen.findByRole('button', { name: /1.*中文/ })
    expect(refreshedRow).not.toHaveClass('ring-gm-error')
    fireEvent.click(refreshedRow)
    await waitFor(() => expect(useEditorStore.getState().pendingReveal).toMatchObject({ startLine: 1 }))
    expect(searchWorkspace).toHaveBeenCalledTimes(2)
  })

  it('marks only the failed row without scrolling back to the top', async () => {
    const matches = Array.from({ length: 80 }, (_, index) => ({ ...hit, line: index + 1 }))
    searchWorkspace.mockResolvedValue({ ...results, files: [{ ...results.files[0], matches }] })
    readWorkspaceSearchMatch.mockRejectedValueOnce(new Error('file removed'))
    render(<SidebarSearch />)
    pickWorkspace()
    fireEvent.change(screen.getByRole('textbox', { name: '搜索关键词' }), { target: { value: '中文' } })
    const row = await screen.findByRole('button', { name: /^80.*中文/ })
    const scrollPane = row.closest<HTMLElement>('[aria-busy]')!
    scrollPane.scrollTop = 2000
    fireEvent.click(row)
    await waitFor(() => expect(useToastStore.getState().toasts).toMatchObject([
      { type: 'error', message: '无法打开目标文件，请在搜索框按 Enter 重新搜索。' },
    ]))
    expect(scrollPane.scrollTop).toBe(2000)
    expect(scrollPane.querySelectorAll('.ring-gm-error')).toHaveLength(1)
    expect(row).toHaveClass('ring-gm-error')
  })

  it.each(['preview', 'edit-preview', 'dual-preview', 'diff-preview'] as const)(
    'reveals the matching line in preview from %s',
    (mode) => {
      const editor = useEditorStore.getState()
      editor.addTab(undefined, 'current.md', '标题\n中文')
      const id = useEditorStore.getState().activeTabId
      editor.setViewMode(mode)
      render(<SidebarSearch />)
      fireEvent.change(screen.getByRole('textbox', { name: '搜索关键词' }), { target: { value: '中文' } })
      fireEvent.click(screen.getByRole('button', { name: /2.*中文/ }))
      expect(useEditorStore.getState().viewMode).toBe('preview')
      expect(useEditorStore.getState().pendingReveal).toMatchObject({ tabId: id, startLine: 2, surface: 'preview' })
    },
  )

  it('offers only current document search on the web', () => {
    isTauri.mockReturnValue(false)
    render(<SidebarSearch />)
    fireEvent.click(screen.getByRole('button', { name: '搜索范围' }))
    expect(screen.getAllByRole('menuitem')).toHaveLength(1)
  })

  it('ignores a pending result click after the user switches tabs and back', async () => {
    const editor = useEditorStore.getState()
    editor.addTab('D:/current.md', 'current.md', '当前')
    const current = useEditorStore.getState().activeTabId!
    editor.addTab('D:/other.md', 'other.md', '其他')
    const other = useEditorStore.getState().activeTabId!
    editor.setActiveTab(current)
    searchWorkspace.mockResolvedValue(results)
    let finish!: (file: { path: string; content: string; version: string }) => void
    readWorkspaceSearchMatch.mockImplementation(() => new Promise((resolve) => { finish = resolve }))
    render(<SidebarSearch />)
    pickWorkspace()
    fireEvent.change(screen.getByRole('textbox', { name: '搜索关键词' }), { target: { value: '中文' } })
    await screen.findByText('note.md')
    fireEvent.click(screen.getByRole('button', { name: /2.*中文/ }))
    act(() => {
      editor.setActiveTab(other)
      editor.setActiveTab(current)
    })
    await act(async () => finish({ path: 'D:/notes/note.md', content: '标题\n😀中文', version: 'old' }))
    expect(useEditorStore.getState().activeTabId).toBe(current)
    expect(useEditorStore.getState().tabs).toHaveLength(2)
  })
})
