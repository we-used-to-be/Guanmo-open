import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TabBar } from '@/components/editor/TabBar'
import { CodeMirrorEditor } from '@/components/editor/CodeMirrorEditor'
import { useEditorStore, type Tab } from '@/stores/editorStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { useFileOperations } from '@/hooks/useFileOperations'
import { saveDocument } from '@/services/documentSave'
import { readBrowserFile, registerBrowserFile, registerBrowserFileHandle } from '@/services/browserFileSystem'

const mocks = vi.hoisted(() => ({ web: false, write: vi.fn() }))
vi.mock('@/services/runtimeCapabilities', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/services/runtimeCapabilities')>(),
  isWebRuntime: () => mocks.web,
}))
vi.mock('@/hooks/useTauri', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/hooks/useTauri')>(),
  isTauri: () => !mocks.web,
}))
vi.mock('@/services/fileSystem', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/services/fileSystem')>(),
  saveFile: mocks.write,
}))
vi.mock('@/services/markdownFileOpenPolicy', () => ({ readMarkdownFileForOpen: vi.fn() }))
import { readMarkdownFileForOpen } from '@/services/markdownFileOpenPolicy'

const tab: Tab = { id: 'refresh', title: '匿名.md', filePath: 'X:/anon.md', content: '草稿', savedContent: '旧内容', originalContent: '旧内容', modified: true }

function ActiveEditor() {
  const content = useEditorStore((state) => state.tabs[0].content)
  return <CodeMirrorEditor content={content} onChange={(value) => useEditorStore.getState().updateTabContent(tab.id, value)} />
}

function AutoSaveTabBar() {
  useFileOperations()
  return <TabBar />
}

function openRefreshMenu() {
  fireEvent.click(screen.getByRole('button', { name: '更多视图与导出操作' }))
  const item = screen.getByRole('menuitem', { name: '刷新文档' })
  fireEvent.click(item)
}

describe('刷新文档', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    mocks.web = false
    mocks.write.mockResolvedValue('written')
    useSettingsStore.setState(({ editor }) => ({ editor: { ...editor, autoSave: true, autoSaveDelay: 100 } }))
    useEditorStore.setState({ tabs: [{ ...tab }], activeTabId: tab.id, viewMode: 'edit' })
  })
  afterEach(() => vi.useRealTimers())

  it('等候确认和磁盘读取期间暂停自动保存，刷新后丢弃待写草稿', async () => {
    vi.useFakeTimers()
    let completeRead!: (content: string) => void
    vi.mocked(readMarkdownFileForOpen).mockReturnValue(new Promise((resolve) => { completeRead = resolve }))
    render(<AutoSaveTabBar />)
    openRefreshMenu()
    await act(() => vi.advanceTimersByTimeAsync(120))
    expect(mocks.write).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: '刷新并放弃修改' }))
    await act(async () => { await saveDocument(tab.id) })
    expect(mocks.write).not.toHaveBeenCalled()
    await act(async () => { completeRead('外部修改') })
    await act(() => vi.advanceTimersByTimeAsync(200))
    expect(useEditorStore.getState().tabs[0]).toMatchObject({ content: '外部修改', savedContent: '外部修改', modified: false })
    expect(mocks.write).not.toHaveBeenCalled()
  })

  it('取消确认后恢复自动保存', async () => {
    vi.useFakeTimers()
    render(<AutoSaveTabBar />)
    openRefreshMenu()
    await act(() => vi.advanceTimersByTimeAsync(120))
    expect(mocks.write).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    await act(() => vi.advanceTimersByTimeAsync(200))
    expect(mocks.write).toHaveBeenCalledExactlyOnceWith(tab.filePath, tab.content)
    expect(readMarkdownFileForOpen).not.toHaveBeenCalled()
  })

  it('确认前切换标签会关闭弹窗并释放原文档的保存队列', async () => {
    vi.useFakeTimers()
    const other = { ...tab, id: 'other-tab', title: '另一篇.md', filePath: 'X:/other.md', modified: false }
    useEditorStore.setState({ tabs: [tab, other] })
    render(<AutoSaveTabBar />)
    openRefreshMenu()
    await act(() => vi.advanceTimersByTimeAsync(120))
    expect(mocks.write).not.toHaveBeenCalled()

    act(() => useEditorStore.getState().setActiveTab(other.id))
    expect(screen.queryByRole('dialog', { name: '刷新文档？' })).not.toBeInTheDocument()
    await act(() => vi.advanceTimersByTimeAsync(100))
    expect(mocks.write).toHaveBeenCalledExactlyOnceWith(tab.filePath, tab.content)
    expect(readMarkdownFileForOpen).not.toHaveBeenCalled()
  })

  it('已有写入时不打开确认框或启动读取', async () => {
    let completeWrite!: (status: string) => void
    mocks.write.mockReturnValueOnce(new Promise((resolve) => { completeWrite = resolve }))
    render(<TabBar />)
    const saving = saveDocument(tab.id)
    openRefreshMenu()
    try {
      expect(screen.queryByRole('dialog', { name: '刷新文档？' })).not.toBeInTheDocument()
      expect(readMarkdownFileForOpen).not.toHaveBeenCalled()
    } finally {
      await act(async () => { completeWrite('written'); await saving })
    }
  })

  it('Web 单文件快照隐藏刷新，持有文件句柄时读取最新内容', async () => {
    mocks.web = true
    const makeFile = (content: string) => Object.assign(new File([content], tab.title), { text: async () => content })
    const snapshot = await registerBrowserFile(makeFile('打开时的内容'))
    useEditorStore.setState({ tabs: [{ ...tab, filePath: snapshot.path }] })
    const view = render(<TabBar />)
    fireEvent.click(screen.getByRole('button', { name: '更多视图与导出操作' }))
    expect(screen.queryByRole('menuitem', { name: '刷新文档' })).not.toBeInTheDocument()
    view.unmount()

    const getFile = vi.fn().mockResolvedValueOnce(makeFile('打开时的内容')).mockResolvedValueOnce(makeFile('外部修改'))
    const opened = await registerBrowserFileHandle({ kind: 'file', name: tab.title, getFile })
    useEditorStore.setState({ tabs: [{ ...tab, filePath: opened.path, content: opened.content, savedContent: opened.content, modified: false }] })
    vi.mocked(readMarkdownFileForOpen).mockImplementation(readBrowserFile)
    render(<TabBar />)
    openRefreshMenu()
    await waitFor(() => expect(useEditorStore.getState().tabs[0].content).toBe('外部修改'))
    expect(getFile).toHaveBeenCalledTimes(2)
  })

  it('确认前保留草稿，确认后读取磁盘内容', async () => {
    vi.mocked(readMarkdownFileForOpen).mockResolvedValue('磁盘内容')
    const { container } = render(<><TabBar /><ActiveEditor /></>)
    fireEvent.click(screen.getByRole('button', { name: '更多视图与导出操作' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '刷新文档' }))
    expect(readMarkdownFileForOpen).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: '刷新并放弃修改' }))
    await waitFor(() => expect(container.querySelector('.cm-content')).toHaveTextContent('磁盘内容'))
    act(() => { window.dispatchEvent(new Event('cm-flush')) })
    expect(useEditorStore.getState().tabs[0].modified).toBe(false)
  })

  it('读取期间产生新修改时保留新内容', async () => {
    let resolve!: (content: string) => void
    vi.mocked(readMarkdownFileForOpen).mockReturnValue(new Promise((done) => { resolve = done }))
    render(<TabBar />)
    fireEvent.click(screen.getByRole('button', { name: '更多视图与导出操作' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '刷新文档' }))
    fireEvent.click(screen.getByRole('button', { name: '刷新并放弃修改' }))
    await act(async () => {
      useEditorStore.getState().updateTabContent(tab.id, '新草稿')
      resolve('磁盘内容')
    })
    expect(useEditorStore.getState().tabs[0].content).toBe('新草稿')
  })
})
