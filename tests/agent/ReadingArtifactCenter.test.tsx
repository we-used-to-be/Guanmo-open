import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { ReadingArtifact } from '@/services/database/readingArtifacts'
import type { ReadingMark } from '@/services/readingMarks'

const mocks = vi.hoisted(() => ({
  fileExists: vi.fn(),
  readRememberedFile: vi.fn(),
  navigateToReadingMark: vi.fn(),
  loadReadingMarksPage: vi.fn(),
  loadReadingArtifactsPage: vi.fn(),
  loadFocusedArtifact: vi.fn(),
  openFileDialog: vi.fn(),
  inspectWorkspaceRelinkCandidate: vi.fn(),
  searchRelinkCandidates: vi.fn(),
  prepareRelink: vi.fn(),
  commitRelink: vi.fn(),
  prepareBatch: vi.fn(),
  commitBatch: vi.fn(),
}))

vi.mock('@/hooks/useTauri', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/hooks/useTauri')>()),
  fileExists: mocks.fileExists,
  openFileDialog: mocks.openFileDialog,
  inspectWorkspaceRelinkCandidate: mocks.inspectWorkspaceRelinkCandidate,
  searchRelinkCandidates: mocks.searchRelinkCandidates,
}))

vi.mock('@/services/readingArtifactCenter', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/readingArtifactCenter')>()),
  prepareReadingRelink: mocks.prepareRelink,
  commitReadingRelink: mocks.commitRelink,
  prepareReadingRelinkBatch: mocks.prepareBatch,
  commitReadingRelinkBatch: mocks.commitBatch,
}))

vi.mock('@/services/persistedFileAccess', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/persistedFileAccess')>()),
  readRememberedFile: mocks.readRememberedFile,
}))

vi.mock('@/services/browserFileSystem', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/browserFileSystem')>()),
  readBrowserFile: mocks.readRememberedFile,
}))

vi.mock('@/services/readingMarkNavigation', () => ({
  navigateToReadingMark: mocks.navigateToReadingMark,
}))

vi.mock('@/services/readingMarks', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/readingMarks')>()),
  loadReadingMarksPage: mocks.loadReadingMarksPage,
}))

vi.mock('@/services/agent/artifactCommands', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/agent/artifactCommands')>()),
  loadReadingArtifactsPageCommand: mocks.loadReadingArtifactsPage,
  loadReadingArtifactItemByKeyCommand: mocks.loadFocusedArtifact,
}))

import { ReadingArtifactCenter } from '@/components/reading-artifacts/ReadingArtifactCenter'
import { useReadingArtifactsStore } from '@/stores/readingArtifactsStore'
import { useReadingMarksStore } from '@/stores/readingMarksStore'
import { useEditorStore } from '@/stores/editorStore'
import { useAppStore } from '@/stores/appStore'
import { adaptAiReadingArtifact, adaptReadingMark } from '@/services/readingArtifactCenter'

beforeEach(() => {
  vi.stubGlobal('IntersectionObserver', class {
    observe() {}
    disconnect() {}
  })
})
afterEach(() => { cleanup(); vi.unstubAllGlobals() })

const readingMark: ReadingMark = {
  id: 'mark-1',
  documentId: 'path:c:/anonymous/a.md',
  documentPath: 'C:/anonymous/A.md',
  type: 'annotation',
  anchor: {
    range: { startBlockId: 'pb-0', startOffset: 0, endBlockId: 'pb-0', endOffset: 4 },
    startOffset: 0,
    endOffset: 4,
    quote: '匿名原文',
    contextBefore: '',
    contextAfter: '',
  },
  color: 'yellow',
  note: '人工批注',
  createdAt: 10,
  updatedAt: 10,
}

const aiArtifact: ReadingArtifact = {
  id: 'artifact-1',
  type: 'annotation',
  title: '匿名解读',
  content: 'AI 解读正文',
  structuredContent: {
    question: '匿名问题',
    quote: '匿名原文',
    note: 'AI 解读正文',
    references: [
      { kind: 'local', filePath: 'C:/anonymous/A.md', fileName: 'A.md', startLine: 1, endLine: 1 },
      { kind: 'local', filePath: 'C:/anonymous/B.md', fileName: 'B.md', startLine: 1, endLine: 1 },
    ],
  },
  source: null,
  status: 'active',
  createdAt: 20,
  updatedAt: 20,
}

const independentArtifact: ReadingArtifact = {
  id: 'artifact-2',
  type: 'question_set',
  title: '独立问题集',
  content: '问题一',
  structuredContent: { references: [{ kind: 'web', title: '匿名网页', url: 'https://example.com' }] },
  source: null,
  status: 'active',
  createdAt: 30,
  updatedAt: 30,
}

describe('ReadingArtifactCenter', () => {
  it('shows saved memory content without a navigation control', async () => {
    const memoryArtifact = { ...independentArtifact, structuredContent: {
      references: [{ kind: 'memory', memoryId: 'anonymous-memory', content: '默认使用中文简洁回答' }],
    } }
    mocks.loadReadingArtifactsPage.mockResolvedValue({ artifacts: [memoryArtifact], total: 1 })
    const open = vi.fn()
    render(<ReadingArtifactCenter onOpenAiSource={open} />)
    fireEvent.click(await screen.findByRole('button', { name: /AI · 问题集.*独立问题集/ }))
    const content = await screen.findByText('默认使用中文简洁回答')
    expect(content.closest('button, a')).toBeNull()
    expect(screen.queryByText('暂无可跳转来源')).toBeNull()
    expect(open).not.toHaveBeenCalled()
  })
  beforeEach(() => {
    mocks.openFileDialog.mockReset()
    mocks.inspectWorkspaceRelinkCandidate.mockReset()
    mocks.searchRelinkCandidates.mockReset()
    mocks.prepareRelink.mockReset()
    mocks.commitRelink.mockReset()
    mocks.prepareBatch.mockReset()
    mocks.commitBatch.mockReset()
    mocks.fileExists.mockReset().mockImplementation(async (path: string) => path.endsWith('A.md'))
    mocks.readRememberedFile.mockReset().mockResolvedValue('匿名原文\n\n第二段')
    mocks.navigateToReadingMark.mockReset().mockResolvedValue(true)
    mocks.loadReadingMarksPage.mockReset().mockResolvedValueOnce([readingMark]).mockResolvedValueOnce([])
    mocks.loadReadingArtifactsPage.mockReset().mockResolvedValue({
      artifacts: [independentArtifact, aiArtifact],
      total: 2,
    })
    useReadingMarksStore.setState({
      byDocumentId: {},
      allMarks: [],
      allLoaded: false,
      allLoading: false,
      loading: {},
      error: null,
      pendingNavigation: null,
    })
    useReadingArtifactsStore.setState({
      artifacts: [],
      allArtifacts: [],
      allLoaded: false,
      allLoading: false,
      filter: 'all',
      query: '',
      page: 1,
      pageSize: 20,
      total: 0,
      loading: false,
      selectedId: null,
      anchorStatuses: {},
    })
  })

  it('失效批注需要选择文件并确认，取消不会写入', async () => {
    mocks.fileExists.mockResolvedValue(false)
    mocks.openFileDialog.mockResolvedValue('C:/anonymous/new.md')
    const prepared = { kind: 'mark', id: readingMark.id, oldPath: readingMark.documentPath, expectedSnapshot: 'snapshot', candidatePath: 'C:/anonymous/new.md', candidate: { canonicalPath: 'canonical', displayPath: 'C:/anonymous/new.md', contentHash: 'hash', content: '匿名原文' }, quote: '匿名原文', anchor: readingMark.anchor }
    mocks.prepareRelink.mockResolvedValue(prepared)
    render(<ReadingArtifactCenter onOpenAiSource={vi.fn()} />)
    const button = await screen.findByRole('button', { name: /A\.md · 来源文档不可用 · 重新关联/ })
    fireEvent.click(button)
    const dialog = screen.getByRole('dialog', { name: '重新关联来源' })
    expect(within(dialog).getByRole('button', { name: '确认关联' })).toBeDisabled()
    fireEvent.click(within(dialog).getByRole('button', { name: '选择 Markdown 文件' }))
    await waitFor(() => expect(within(dialog).getByText(/原文位置已核验/)).toBeInTheDocument())
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }))
    expect(mocks.commitRelink).not.toHaveBeenCalled()
    fireEvent.click(button)
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '选择 Markdown 文件' }))
    await waitFor(() => expect(within(screen.getByRole('dialog')).getByRole('button', { name: '确认关联' })).toBeEnabled())
    mocks.commitRelink.mockResolvedValue({ kind: 'mark', mark: { ...readingMark, documentPath: 'C:/anonymous/new.md', documentId: 'path:c:/anonymous/new.md' } })
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '确认关联' }))
    await waitFor(() => expect(mocks.commitRelink).toHaveBeenCalledWith(prepared))
    expect(useReadingMarksStore.getState().byDocumentId['path:c:/anonymous/new.md'][0].id).toBe(readingMark.id)
  })

  it('批量核对需要明确勾选成果才提交', async () => {
    mocks.fileExists.mockResolvedValue(false)
    mocks.openFileDialog.mockResolvedValue('C:/anonymous/new.md')
    const prepared = { kind: 'mark', id: readingMark.id, oldPath: readingMark.documentPath, expectedSnapshot: 'snapshot', candidatePath: 'C:/anonymous/new.md', candidate: { canonicalPath: 'canonical', displayPath: 'C:/anonymous/new.md', contentHash: 'hash', content: '匿名原文' }, quote: '匿名原文', anchor: readingMark.anchor }
    const group = { item: adaptReadingMark(readingMark), locations: [prepared] }
    mocks.prepareRelink.mockResolvedValue(prepared)
    mocks.prepareBatch.mockResolvedValue([group, {
      item: { ...group.item, key: 'mark:unrecoverable', title: '无法匹配的批注' },
      locations: [{ ...prepared, quote: '原引文仍然可见', anchor: null }],
    }])
    mocks.commitBatch.mockResolvedValue([{ kind: 'mark', mark: { ...readingMark, documentPath: 'C:/anonymous/new.md', documentId: 'path:c:/anonymous/new.md' } }])
    render(<ReadingArtifactCenter onOpenAiSource={vi.fn()} />)
    fireEvent.click(await screen.findByRole('button', { name: /A\.md · 来源文档不可用 · 重新关联/ }))
    const dialog = screen.getByRole('dialog')
    fireEvent.click(within(dialog).getByRole('button', { name: '选择 Markdown 文件' }))
    fireEvent.click(await within(dialog).findByRole('button', { name: '检查此旧文件的其他成果' }))
    const checkbox = await within(dialog).findByRole('checkbox')
    expect(within(dialog).getByRole('button', { name: '恢复选中成果' })).toBeDisabled()
    expect(within(dialog).getByText('无法匹配的批注')).toBeInTheDocument()
    expect(within(dialog).getByText('原引文仍然可见')).toBeInTheDocument()
    expect(within(dialog).getAllByRole('checkbox')).toHaveLength(1)
    fireEvent.click(within(dialog).getByRole('button', { name: '全选可恢复项' }))
    expect(checkbox).toBeChecked()
    fireEvent.click(within(dialog).getByRole('button', { name: '恢复选中成果' }))
    await waitFor(() => expect(mocks.commitBatch).toHaveBeenCalledWith([group]))
  })

  it('目标存在未保存草稿时拒绝核对，并保留草稿', async () => {
    mocks.fileExists.mockResolvedValue(false)
    mocks.openFileDialog.mockResolvedValue('C:/anonymous/new.md')
    const previousTabs = useEditorStore.getState().tabs
    const draft = { id: 'draft', title: 'new.md', filePath: 'C:/anonymous/new.md', content: '未保存草稿', savedContent: '磁盘内容', originalContent: '磁盘内容', modified: true, pinned: false }
    useEditorStore.setState({ tabs: [draft] })
    try {
      render(<ReadingArtifactCenter onOpenAiSource={vi.fn()} />)
      fireEvent.click(await screen.findByRole('button', { name: /A\.md · 来源文档不可用 · 重新关联/ }))
      fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '选择 Markdown 文件' }))
      expect(await screen.findByRole('alert')).toHaveTextContent('未保存的草稿')
      expect(mocks.prepareRelink).not.toHaveBeenCalled()
      expect(mocks.commitRelink).not.toHaveBeenCalled()
      expect(useEditorStore.getState().tabs[0].content).toBe('未保存草稿')
    } finally {
      useEditorStore.setState({ tabs: previousTabs })
    }
  })

  it('切离成果中心后忽略迟到的候选核对结果', async () => {
    mocks.fileExists.mockResolvedValue(false)
    mocks.openFileDialog.mockResolvedValue('C:/anonymous/new.md')
    let finish!: (value: unknown) => void
    mocks.prepareRelink.mockImplementation(() => new Promise((resolve) => { finish = resolve }))
    const view = render(<ReadingArtifactCenter active onOpenAiSource={vi.fn()} />)
    fireEvent.click(await screen.findByRole('button', { name: /A\.md · 来源文档不可用 · 重新关联/ }))
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '选择 Markdown 文件' }))
    await waitFor(() => expect(mocks.prepareRelink).toHaveBeenCalled())
    view.rerender(<ReadingArtifactCenter active={false} onOpenAiSource={vi.fn()} />)
    await act(async () => { finish({ anchor: readingMark.anchor }); await Promise.resolve() })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(mocks.commitRelink).not.toHaveBeenCalled()
  })

  it('取消文件选择或读取失败后可以重新选择，未确认时不写入', async () => {
    mocks.fileExists.mockResolvedValue(false)
    mocks.openFileDialog.mockResolvedValueOnce(null).mockResolvedValueOnce('C:/anonymous/wrong.md').mockResolvedValueOnce('C:/anonymous/new.md')
    mocks.prepareRelink.mockRejectedValueOnce(new Error('读取失败')).mockResolvedValueOnce({
      kind: 'mark', id: readingMark.id, oldPath: readingMark.documentPath, expectedSnapshot: 'snapshot', candidatePath: 'C:/anonymous/new.md',
      candidate: { canonicalPath: 'canonical', displayPath: 'C:/anonymous/new.md', contentHash: 'hash', content: '匿名原文' }, quote: '匿名原文', anchor: readingMark.anchor,
    })
    render(<ReadingArtifactCenter onOpenAiSource={vi.fn()} />)
    fireEvent.click(await screen.findByRole('button', { name: /A\.md · 来源文档不可用 · 重新关联/ }))
    const dialog = screen.getByRole('dialog')
    fireEvent.click(within(dialog).getByRole('button', { name: '选择 Markdown 文件' }))
    await waitFor(() => expect(within(dialog).getByRole('button', { name: '选择 Markdown 文件' })).toBeEnabled())
    expect(mocks.prepareRelink).not.toHaveBeenCalled()
    fireEvent.click(within(dialog).getByRole('button', { name: '选择 Markdown 文件' }))
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('读取失败')
    fireEvent.click(within(dialog).getByRole('button', { name: '选择 Markdown 文件' }))
    await waitFor(() => expect(within(dialog).getByRole('button', { name: '确认关联' })).toBeEnabled())
    expect(mocks.prepareRelink).toHaveBeenLastCalledWith(expect.objectContaining({ id: readingMark.id }), readingMark.documentPath, undefined, 'C:/anonymous/new.md')
    expect(mocks.commitRelink).not.toHaveBeenCalled()
  })

  it('选择原路径仅恢复授权，不改写成果', async () => {
    mocks.fileExists.mockResolvedValue(false)
    mocks.openFileDialog.mockResolvedValue(readingMark.documentPath)
    render(<ReadingArtifactCenter onOpenAiSource={vi.fn()} />)
    fireEvent.click(await screen.findByRole('button', { name: /A\.md · 来源文档不可用 · 重新关联/ }))
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '选择 Markdown 文件' }))
    await waitFor(() => expect(screen.getByRole('button', { name: /A\.md · 查看原文/ })).toBeEnabled())
    expect(mocks.prepareRelink).not.toHaveBeenCalled()
    expect(mocks.commitRelink).not.toHaveBeenCalled()
  })

  it('仅为带可信完整哈希的 AI 来源搜索授权工作区，并把选择交给现有核验流程', async () => {
    const originalRoots = useAppStore.getState().workspaceRoots
    const root = { id: 'workspace-anonymous', path: 'C:/anonymous', name: 'anonymous' }
    useAppStore.setState({ workspaceRoots: [root] })
    const contentHash = 'a'.repeat(64)
    const sourceArtifact: ReadingArtifact = {
      ...aiArtifact,
      structuredContent: { ...aiArtifact.structuredContent as Record<string, unknown>, references: [{ kind: 'local', filePath: 'C:/anonymous/B.md', fileName: 'B.md', startLine: 1, endLine: 1 }] },
      source: { filePath: 'C:/anonymous/B.md', fileName: 'B.md', contentHash, quote: '匿名原文', startLine: 1, endLine: 1 },
    }
    const results = {
      files: [{ relativePath: 'moved/new.md', version: contentHash, matches: [] }],
      tooLarge: 0, unreadable: 0, invalidUtf8: 0, scanLimited: false, resultsLimited: false, timedOut: false,
    }
    mocks.fileExists.mockResolvedValue(false)
    mocks.loadReadingArtifactsPage.mockResolvedValue({ artifacts: [sourceArtifact], total: 1 })
    mocks.searchRelinkCandidates.mockResolvedValue(results)
    mocks.inspectWorkspaceRelinkCandidate
      .mockResolvedValueOnce({ canonicalPath: 'C:/anonymous/moved/new.md', displayPath: 'C:/anonymous/moved/new.md', content: '已变化', contentHash: 'c'.repeat(64) })
      .mockResolvedValue({ canonicalPath: 'C:/anonymous/moved/new.md', displayPath: 'C:/anonymous/moved/new.md', content: '匿名原文', contentHash })
    mocks.prepareRelink.mockResolvedValue({ kind: 'ai', id: sourceArtifact.id, oldPath: 'C:/anonymous/A.md', candidatePath: 'C:/anonymous/moved/new.md', candidate: { canonicalPath: 'C:/anonymous/moved/new.md', displayPath: 'C:/anonymous/moved/new.md', content: '匿名原文', contentHash }, quote: '匿名原文', anchor: readingMark.anchor })
    try {
      render(<ReadingArtifactCenter onOpenAiSource={vi.fn()} />)
      fireEvent.click(await screen.findByRole('button', { name: /AI · AI 解读/ }))
      fireEvent.click(await screen.findByRole('button', { name: /B\.md · 来源文档不可用 · 重新关联/ }))
      const dialog = screen.getByRole('dialog', { name: '重新关联来源' })
      fireEvent.change(within(dialog).getByRole('combobox', { name: '选择搜索范围' }), { target: { value: root.id } })
      fireEvent.click(within(dialog).getByRole('button', { name: '搜索相同版本' }))
      await waitFor(() => expect(mocks.searchRelinkCandidates).toHaveBeenCalledWith(root.path, contentHash, expect.any(String), expect.any(AbortSignal)))
      fireEvent.click(await within(dialog).findByRole('button', { name: 'moved/new.md · 选择并核对' }))
      expect(await within(dialog).findByRole('alert')).toHaveTextContent('候选文件在搜索后已变化')
      expect(mocks.prepareRelink).not.toHaveBeenCalled()
      fireEvent.click(within(dialog).getByRole('button', { name: 'moved/new.md · 选择并核对' }))
      await waitFor(() => expect(mocks.inspectWorkspaceRelinkCandidate).toHaveBeenCalledWith(root.path, 'moved/new.md'))
      await waitFor(() => expect(mocks.prepareRelink).toHaveBeenCalledWith(expect.objectContaining({ id: sourceArtifact.id }), 'C:/anonymous/B.md', expect.objectContaining({ startLine: 1, endLine: 1 }), 'C:/anonymous/moved/new.md'))
      expect(within(dialog).getByRole('button', { name: '确认关联' })).toBeEnabled()
      expect(mocks.commitRelink).not.toHaveBeenCalled()
    } finally {
      useAppStore.setState({ workspaceRoots: originalRoots })
    }
  })

  it('取消候选搜索后丢弃迟到结果并保持手动重关联入口', async () => {
    const originalRoots = useAppStore.getState().workspaceRoots
    const root = { id: 'workspace-anonymous', path: 'C:/anonymous', name: 'anonymous' }
    useAppStore.setState({ workspaceRoots: [root] })
    const contentHash = 'b'.repeat(64)
    const sourceArtifact: ReadingArtifact = {
      ...aiArtifact,
      structuredContent: { ...aiArtifact.structuredContent as Record<string, unknown>, references: [{ kind: 'local', filePath: 'C:/anonymous/B.md', fileName: 'B.md', startLine: 1, endLine: 1 }] },
      source: { filePath: 'C:/anonymous/B.md', fileName: 'B.md', contentHash, quote: '匿名原文', startLine: 1, endLine: 1 },
    }
    const results = {
      files: [{ relativePath: 'late.md', version: contentHash, matches: [] }],
      tooLarge: 0, unreadable: 0, invalidUtf8: 0, scanLimited: false, resultsLimited: false, timedOut: false,
    }
    let finish!: (value: typeof results) => void
    mocks.fileExists.mockResolvedValue(false)
    mocks.loadReadingArtifactsPage.mockResolvedValue({ artifacts: [sourceArtifact], total: 1 })
    mocks.searchRelinkCandidates.mockImplementation(() => new Promise((resolve) => { finish = resolve }))
    try {
      render(<ReadingArtifactCenter onOpenAiSource={vi.fn()} />)
      fireEvent.click(await screen.findByRole('button', { name: /AI · AI 解读/ }))
      fireEvent.click(await screen.findByRole('button', { name: /B\.md · 来源文档不可用 · 重新关联/ }))
      const dialog = screen.getByRole('dialog', { name: '重新关联来源' })
      fireEvent.click(within(dialog).getByRole('button', { name: '搜索相同版本' }))
      await waitFor(() => expect(mocks.searchRelinkCandidates).toHaveBeenCalled())
      fireEvent.click(within(dialog).getByRole('button', { name: '取消搜索' }))
      await act(async () => { finish(results); await Promise.resolve() })
      expect(within(dialog).queryByRole('button', { name: 'late.md · 选择并核对' })).toBeNull()
      expect(within(dialog).getByRole('button', { name: '搜索相同版本' })).toBeEnabled()
      expect(within(dialog).getByRole('button', { name: '选择 Markdown 文件' })).toBeEnabled()
      expect(mocks.commitRelink).not.toHaveBeenCalled()
    } finally {
      useAppStore.setState({ workspaceRoots: originalRoots })
    }
  })

  it('旧 AI 来源缺少完整哈希时保留手动选择且不启动推荐搜索', async () => {
    mocks.fileExists.mockResolvedValue(false)
    mocks.loadReadingMarksPage.mockReset().mockResolvedValueOnce([]).mockResolvedValueOnce([])
    mocks.loadReadingArtifactsPage.mockResolvedValue({ artifacts: [aiArtifact], total: 1 })
    render(<ReadingArtifactCenter onOpenAiSource={vi.fn()} />)
    fireEvent.click(await screen.findByRole('button', { name: /AI · AI 解读/ }))
    fireEvent.click(await screen.findByRole('button', { name: /A\.md · 来源文档不可用 · 重新关联/ }))
    const dialog = screen.getByRole('dialog', { name: '重新关联来源' })
    expect(within(dialog).getByText('此来源没有可信的完整文件版本，仍可手动选择文件核对。')).toBeInTheDocument()
    expect(within(dialog).queryByRole('button', { name: '搜索相同版本' })).toBeNull()
    expect(within(dialog).getByRole('button', { name: '选择 Markdown 文件' })).toBeEnabled()
    expect(mocks.searchRelinkCandidates).not.toHaveBeenCalled()
  })

  it('serializes note saves and color changes while a write is pending', async () => {
    let resolve!: (mark: ReadingMark) => void
    const original = useReadingMarksStore.getState().update
    const update = vi.fn(() => new Promise<ReadingMark>((done) => { resolve = done }))
    useReadingMarksStore.setState({ update })
    try {
      render(<ReadingArtifactCenter onOpenAiSource={vi.fn()} />)
      const card = (await screen.findByText('人工批注')).closest('article')!
      fireEvent.click(within(card).getByRole('button', { name: '编辑批注' }))
      fireEvent.change(within(card).getByRole('textbox'), { target: { value: '新批注' } })
      const save = within(card).getByRole('button', { name: '保存' })
      fireEvent.click(save)
      fireEvent.click(save)
      fireEvent.click(within(card).getByRole('button', { name: '改为blue' }))
      expect(update).toHaveBeenCalledTimes(1)
      expect(save).toBeDisabled()
      await act(async () => resolve({ ...readingMark, note: '新批注' }))
      expect(within(card).queryByRole('textbox')).toBeNull()
    } finally {
      useReadingMarksStore.setState({ update: original })
    }
  })

  it('refreshes a focused mark after its persisted revision changes', async () => {
    mocks.loadFocusedArtifact.mockResolvedValue({ item: adaptReadingMark(readingMark) })
    render(<ReadingArtifactCenter onOpenAiSource={vi.fn()} focusKey="mark:mark-1" />)
    await screen.findByText('人工批注')
    mocks.loadFocusedArtifact.mockResolvedValue({ item: adaptReadingMark({ ...readingMark, note: '已保存的新批注' }) })
    act(() => useReadingMarksStore.setState((state) => ({ dataRevision: state.dataRevision + 1 })))
    expect(await screen.findByText('已保存的新批注')).toBeInTheDocument()
    expect(screen.queryByText('人工批注')).toBeNull()
  })

  it('keeps a failed note draft editable and allows a later retry', async () => {
    const original = useReadingMarksStore.getState().update
    const update = vi.fn().mockRejectedValueOnce(new Error('匿名写入失败')).mockResolvedValueOnce(readingMark)
    useReadingMarksStore.setState({ update })
    try {
      render(<ReadingArtifactCenter onOpenAiSource={vi.fn()} />)
      const card = (await screen.findByText('人工批注')).closest('article')!
      fireEvent.click(within(card).getByRole('button', { name: '编辑批注' }))
      fireEvent.change(within(card).getByRole('textbox'), { target: { value: '保留的草稿' } })
      fireEvent.click(within(card).getByRole('button', { name: '保存' }))
      await waitFor(() => expect(within(card).getByRole('button', { name: '保存' })).toBeEnabled())
      expect(within(card).getByRole('textbox')).toHaveValue('保留的草稿')
      fireEvent.click(within(card).getByRole('button', { name: '保存' }))
      await waitFor(() => expect(within(card).queryByRole('textbox')).toBeNull())
      expect(update).toHaveBeenCalledTimes(2)
      expect(update).toHaveBeenLastCalledWith('mark-1', 'C:/anonymous/A.md', { note: '保留的草稿' })
    } finally {
      useReadingMarksStore.setState({ update: original })
    }
  })

  it('keeps card measurement stable while ancestor motion changes its visual bounds', async () => {
    let measurements = 0
    let layoutMeasurements = 0
    const bounds = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function () {
      const height = this.textContent === '“匿名原文”' ? 63 + (++measurements % 2 ? 0.5 : 1.5) : 0
      return { x: 0, y: 0, width: 320, height, top: 0, right: 320, bottom: height, left: 0, toJSON: () => ({}) }
    })
    const scrollHeight = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function () {
      return this.textContent === '“匿名原文”' ? (++layoutMeasurements % 2 ? 65 : 63) : 120
    })
    try {
      render(<ReadingArtifactCenter onOpenAiSource={vi.fn()} />)
      expect(await screen.findByText('人工批注')).toBeInTheDocument()
      expect(layoutMeasurements).toBeLessThanOrEqual(2)
      fireEvent.click(screen.getByRole('tab', { name: '按文档' }))
      expect(await screen.findByText('A.md')).toBeInTheDocument()
    } finally {
      bounds.mockRestore()
      scrollHeight.mockRestore()
    }
  })
  it('shows recent results once and builds document plus independent entries', async () => {
    render(<ReadingArtifactCenter onOpenAiSource={vi.fn()} />)

    expect(await screen.findByText('独立问题集')).toBeInTheDocument()
    expect(screen.getByText('AI · AI 解读')).toBeInTheDocument()
    const cards = screen.getAllByRole('article')
    expect(cards.findIndex((card) => card.textContent?.includes('AI · AI 解读')))
      .toBeLessThan(cards.findIndex((card) => card.textContent?.includes('人工批注')))
    fireEvent.click(screen.getByRole('tab', { name: '按文档' }))

    expect(await screen.findByText('A.md')).toBeInTheDocument()
    expect(await screen.findByRole('button', { name: /B\.md/ })).toBeInTheDocument()
    expect(screen.getByText('独立成果')).toBeInTheDocument()
    await waitFor(() => expect(screen.getByText('来源文档不可用')).toBeInTheDocument())
  })

  it('keeps page controls outside the inner result scroller and restores its position', async () => {
    render(<ReadingArtifactCenter onOpenAiSource={vi.fn()} />)

    const contentRegion = screen.getByRole('region', { name: '阅读成果内容' })
    expect(contentRegion).toHaveClass('overflow-y-auto')
    expect(screen.getByRole('tablist', { name: '阅读成果视图' })).not.toContainElement(contentRegion)

    contentRegion.scrollTop = 120
    fireEvent.click(screen.getByRole('tab', { name: '按文档' }))
    await screen.findByRole('button', { name: /A\.md/ })
    fireEvent.click(screen.getByRole('tab', { name: '最近' }))

    await waitFor(() => expect(contentRegion.scrollTop).toBe(120))

    fireEvent.click(screen.getByRole('tab', { name: '按文档' }))
    fireEvent.click(await screen.findByRole('button', { name: /A\.md/ }))
    expect(screen.getByRole('tablist', { name: '成果分类' })).not.toContainElement(contentRegion)
    await waitFor(() => expect(contentRegion.scrollTop).toBe(0))
  })

  it('opens document detail with four filters and routes manual source navigation', async () => {
    mocks.fileExists.mockResolvedValue(true)
    render(<ReadingArtifactCenter onOpenAiSource={vi.fn()} />)
    await screen.findByText('人工批注')
    fireEvent.click(await screen.findByRole('tab', { name: '按文档' }))
    fireEvent.click(await screen.findByRole('button', { name: /A\.md/ }))

    expect(await screen.findByRole('tablist', { name: '成果分类' })).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: '全部' })).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: '高亮' })).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: '批注' })).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: 'AI 成果' })).toBeInTheDocument()
    const sortButton = screen.getByRole('button', { name: '排序：原文顺序' })
    fireEvent.click(sortButton)
    expect(screen.getByRole('menu', { name: '排序方式' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('menuitemradio', { name: '时间顺序' }))
    expect(sortButton).toHaveAccessibleName('排序：时间顺序')
    expect(sortButton).toHaveFocus()
    expect(screen.queryByRole('menu', { name: '排序方式' })).not.toBeInTheDocument()

    fireEvent.click(sortButton)
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(sortButton).toHaveFocus()
    expect(screen.queryByRole('menu', { name: '排序方式' })).not.toBeInTheDocument()

    fireEvent.click(sortButton)
    fireEvent.pointerDown(document.body)
    expect(screen.queryByRole('menu', { name: '排序方式' })).not.toBeInTheDocument()
    const manualCard = (await screen.findAllByText('人工批注'))[0].closest('article')
    fireEvent.click(within(manualCard!).getByRole('button', { name: 'A.md · 查看原文' }))
    expect(mocks.navigateToReadingMark).toHaveBeenCalledWith('mark-1')
  })

  it('routes every manual card in the recent view to its own mark', async () => {
    const secondMark: ReadingMark = {
      ...readingMark,
      id: 'mark-2',
      note: '第二条人工批注',
      createdAt: 11,
      updatedAt: 11,
    }
    mocks.loadReadingMarksPage.mockReset().mockResolvedValueOnce([readingMark, secondMark])
    mocks.loadReadingArtifactsPage.mockReset().mockResolvedValue({ artifacts: [], total: 0 })

    render(<ReadingArtifactCenter onOpenAiSource={vi.fn()} />)

    const buttons = await screen.findAllByRole('button', { name: 'A.md · 查看原文' })
    expect(buttons).toHaveLength(2)
    fireEvent.click(buttons[0])
    expect(mocks.navigateToReadingMark).toHaveBeenCalledWith('mark-2')
    fireEvent.click(buttons[1])
    expect(mocks.navigateToReadingMark).toHaveBeenCalledWith('mark-1')
  })

  it('keeps short manual content directly readable without an expand control', async () => {
    mocks.loadReadingArtifactsPage.mockReset().mockResolvedValue({ artifacts: [], total: 0 })
    render(<ReadingArtifactCenter onOpenAiSource={vi.fn()} />)

    const card = (await screen.findByText('人工批注')).closest('article')
    expect(card).toBeInTheDocument()
    expect(card).toHaveTextContent('“匿名原文”')
    expect(within(card!).getByText('人工批注')).toBeInTheDocument()
    expect(within(card!).queryByRole('button', { name: '展开全文' })).not.toBeInTheDocument()
  })

  it('uses theme-safe annotation surfaces in dark mode', async () => {
    const root = document.documentElement
    root.dataset.theme = 'dark'
    try {
      mocks.loadReadingArtifactsPage.mockReset().mockResolvedValue({ artifacts: [], total: 0 })
      render(<ReadingArtifactCenter onOpenAiSource={vi.fn()} />)

      const card = (await screen.findByText('人工批注')).closest('article')
      const noteSection = within(card!).getByText('我的批注').closest('section')
      expect(noteSection).toBeInTheDocument()
      expect(noteSection).toHaveAttribute('style', expect.stringContaining('background-color: color-mix'))
      expect(noteSection).not.toHaveClass('bg-pink-50/65')
    } finally {
      delete root.dataset.theme
    }
  })

  it('clamps long highlight and annotation content while keeping source and actions visible', async () => {
    const longHighlight: ReadingMark = {
      ...readingMark,
      id: 'mark-long-highlight',
      type: 'highlight',
      note: undefined,
      anchor: { ...readingMark.anchor, quote: Array.from({ length: 8 }, (_, index) => `高亮原文第${index + 1}行`).join('\n') },
    }
    const longAnnotation: ReadingMark = {
      ...readingMark,
      id: 'mark-long-annotation',
      anchor: { ...readingMark.anchor, quote: Array.from({ length: 5 }, (_, index) => `批注原文第${index + 1}行`).join('\n') },
      note: Array.from({ length: 7 }, (_, index) => `我的批注第${index + 1}行`).join('\n'),
    }
    mocks.loadReadingMarksPage.mockReset().mockResolvedValueOnce([longHighlight, longAnnotation])
    mocks.loadReadingArtifactsPage.mockReset().mockResolvedValue({ artifacts: [], total: 0 })
    render(<ReadingArtifactCenter onOpenAiSource={vi.fn()} />)

    await screen.findAllByRole('button', { name: '展开全文' })
    const cards = screen.getAllByRole('article')
    const highlightCard = cards.find((card) => card.textContent?.includes('高亮原文第1行'))
    const annotationCard = cards.find((card) => card.textContent?.includes('批注原文第1行'))
    expect(highlightCard).toBeDefined()
    expect(annotationCard).toBeDefined()
    const annotationExpand = within(annotationCard!).getByRole('button', { name: '展开全文' })
    expect(highlightCard).toHaveTextContent('高亮原文第8行')
    expect(within(highlightCard!).getByRole('button', { name: 'A.md · 查看原文' })).toBeInTheDocument()
    fireEvent.click(within(highlightCard!).getByRole('button', { name: /成果操作/ }))
    expect(screen.getByRole('menuitem', { name: '删除成果' })).toBeInTheDocument()
    fireEvent.keyDown(document, { key: 'Escape' })

    fireEvent.click(annotationExpand)
    expect(screen.getAllByRole('button', { name: '收起' })).toHaveLength(1)
    expect(annotationCard).toHaveTextContent('我的批注第7行')
    expect(within(annotationCard!).getByText('我的批注')).toBeInTheDocument()
    expect(within(annotationCard!).getByRole('button', { name: '编辑批注' })).toBeInTheDocument()
  })

  it('cleans up content resize observers when a manual card unmounts', async () => {
    const originalResizeObserver = globalThis.ResizeObserver
    const disconnect = vi.fn()
    class TrackingResizeObserver {
      constructor(_callback: ResizeObserverCallback) {}
      observe = vi.fn()
      unobserve = vi.fn()
      disconnect = disconnect
    }
    globalThis.ResizeObserver = TrackingResizeObserver as unknown as typeof ResizeObserver
    try {
      mocks.loadReadingArtifactsPage.mockReset().mockResolvedValue({ artifacts: [], total: 0 })
      const view = render(<ReadingArtifactCenter onOpenAiSource={vi.fn()} />)
      await screen.findByText('人工批注')
      view.unmount()
      expect(disconnect).toHaveBeenCalled()
    } finally {
      globalThis.ResizeObserver = originalResizeObserver
    }
  })

  it('preserves collapsed card measurements while the retained page is hidden', async () => {
    const originalResizeObserver = globalThis.ResizeObserver
    const callbacks: (() => void)[] = []
    class TrackingResizeObserver {
      constructor(callback: ResizeObserverCallback) {
        callbacks.push(() => callback([], this as unknown as ResizeObserver))
      }
      observe = vi.fn()
      unobserve = vi.fn()
      disconnect = vi.fn()
    }
    globalThis.ResizeObserver = TrackingResizeObserver as unknown as typeof ResizeObserver
    const scrollHeight = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function () {
      return this.closest('[hidden]') ? 0 : 300
    })
    try {
      mocks.loadReadingArtifactsPage.mockReset().mockResolvedValue({ artifacts: [], total: 0 })
      const view = render(<div><ReadingArtifactCenter onOpenAiSource={vi.fn()} /></div>)
      const expand = await screen.findByRole('button', { name: '展开全文' })
      const card = expand.closest('article')!
      const region = screen.getByRole('region', { name: '阅读成果内容' })
      region.scrollTop = 420
      const heights = Array.from(card.querySelectorAll<HTMLElement>('[style]')).map((element) => element.style.height)
      view.rerender(<div hidden><ReadingArtifactCenter onOpenAiSource={vi.fn()} /></div>)
      act(() => callbacks.forEach((callback) => callback()))
      // Hidden resize callbacks must not remove the expand control or change its height target.
      expect(expand).toBeInTheDocument()
      expect(Array.from(card.querySelectorAll<HTMLElement>('[style]')).map((element) => element.style.height)).toEqual(heights)
      view.rerender(<div><ReadingArtifactCenter onOpenAiSource={vi.fn()} /></div>)
      act(() => callbacks.forEach((callback) => callback()))
      expect(screen.getByRole('button', { name: '展开全文' })).toBe(expand)
      expect(region.scrollTop).toBe(420)
    } finally {
      globalThis.ResizeObserver = originalResizeObserver
      scrollHeight.mockRestore()
    }
  })

  it('keeps each multi-document AI source as an independent source action', async () => {
    const onOpenAiSource = vi.fn()
    mocks.fileExists.mockResolvedValue(true)
    render(<ReadingArtifactCenter onOpenAiSource={onOpenAiSource} />)
    fireEvent.click(await screen.findByRole('button', { name: /AI · AI 解读.*匿名问题/ }))
    fireEvent.click(await screen.findByRole('button', { name: 'B.md · 查看原文' }))
    expect(onOpenAiSource).toHaveBeenCalledWith(
      aiArtifact,
      expect.objectContaining({ documentId: 'path:c:/anonymous/b.md', fileName: 'B.md' }),
      expect.objectContaining({ startLine: 1, endLine: 1 }),
    )
  })

  it.each(['recent', 'documents', 'focus'] as const)('keeps all files and selectable blocks in %s', async (entry) => {
    const artifact: ReadingArtifact = {
      ...aiArtifact,
      structuredContent: { question: '多区块问题', references: [
        { kind: 'local', filePath: 'C:/anonymous/A.md', fileName: 'A.md', titlePath: ['第一节'], startLine: 1, endLine: 2 },
        { kind: 'local', filePath: 'C:/anonymous/A.md', fileName: 'A.md', titlePath: ['第二节'], startLine: 5, endLine: 6 },
        { kind: 'local', filePath: 'C:/anonymous/B.md', fileName: 'B.md', startLine: 3, endLine: 4 },
      ] },
    }
    mocks.loadReadingArtifactsPage.mockResolvedValue({ artifacts: [artifact], total: 1 })
    mocks.fileExists.mockResolvedValue(true)
    useReadingArtifactsStore.setState({ artifacts: [artifact], allArtifacts: [artifact] })
    mocks.loadFocusedArtifact.mockResolvedValue({ item: adaptAiReadingArtifact(artifact), artifact })
    const onOpen = vi.fn()
    render(<ReadingArtifactCenter onOpenAiSource={onOpen} focusKey={entry === 'focus' ? 'ai:artifact-1' : undefined} />)
    if (entry === 'documents') {
      await screen.findByRole('button', { name: /AI · AI 解读.*多区块问题/ })
      fireEvent.click(screen.getByRole('tab', { name: '按文档' }))
      fireEvent.click(await screen.findByRole('button', { name: /A\.md/ }))
      fireEvent.click(screen.getByRole('button', { name: '排序：原文顺序' }))
      fireEvent.click(screen.getByRole('menuitemradio', { name: '时间顺序' }))
    }
    const toggle = await screen.findByRole('button', { name: /AI · AI 解读.*多区块问题/ })
    if (toggle.getAttribute('aria-expanded') !== 'true') fireEvent.click(toggle)
    await screen.findByRole('button', { name: /A\.md.*第二节.*L5-6/ })
    const card = screen.getByRole('button', { name: /AI · AI 解读.*多区块问题/ }).closest('article')!
    expect(within(card).getByRole('button', { name: 'B.md · 查看原文' })).toBeInTheDocument()
    fireEvent.click(within(card).getByRole('button', { name: /A\.md.*第二节.*L5-6/ }))
    expect(onOpen).toHaveBeenCalledWith(artifact,
      expect.objectContaining({ fileName: 'A.md', locations: expect.any(Array) }),
      { headingPath: ['第二节'], startLine: 5, endLine: 6 })
    expect(within(card).getAllByRole('button', { name: /A\.md.*L/ })).toHaveLength(2)
  })

  it('keeps AI results collapsed and shows the three reading layers one at a time', async () => {
    render(<ReadingArtifactCenter onOpenAiSource={vi.fn()} />)

    const explanation = await screen.findByRole('button', { name: /AI · AI 解读.*匿名问题/ })
    expect(explanation).toHaveAttribute('aria-expanded', 'false')
    expect(explanation).toHaveTextContent('匿名问题')
    expect(explanation).not.toHaveTextContent('匿名解读')
    fireEvent.click(explanation)
    expect(explanation).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByText('原问题')).toBeInTheDocument()
    expect(screen.getAllByText('匿名问题').length).toBeGreaterThan(1)
    expect(screen.getByText('AI 回复')).toBeInTheDocument()
    expect(screen.getAllByText('AI 解读正文').length).toBeGreaterThan(1)
    expect(screen.getByText('参考资料')).toBeInTheDocument()
    expect(screen.getByLabelText('AI 回复正文')).toHaveClass('max-h-80', 'overflow-y-auto')
    expect(screen.queryByText('引用原文')).not.toBeInTheDocument()

    const questionSet = screen.getByRole('button', { name: /AI · 问题集.*独立问题集/ })
    fireEvent.click(questionSet)
    expect(questionSet).toHaveAttribute('aria-expanded', 'true')
    expect(explanation).toHaveAttribute('aria-expanded', 'false')
    expect(screen.getByText('未记录原问题')).toBeInTheDocument()
  })

  it('shows pathless truncated original selections separately from reference candidates and confirmed IDs', async () => {
    mocks.loadReadingArtifactsPage.mockResolvedValue({ artifacts: [{ ...aiArtifact, structuredContent: {
      ...aiArtifact.structuredContent,
      originalSelections: [{ title: '历史片段', text: '独立的历史选区文本', filePath: null, truncated: true, previewOnly: false }],
      referencedSourceIds: ['S2'],
    } }], total: 1 })
    render(<ReadingArtifactCenter onOpenAiSource={vi.fn()} />)
    fireEvent.click(await screen.findByRole('button', { name: /AI · AI 解读.*匿名问题/ }))
    expect(screen.getByText('独立的历史选区文本')).toBeInTheDocument()
    expect(screen.getByText(/历史片段.*未绑定文件.*内容已截断/)).toBeInTheDocument()
    expect(screen.getByText('已确认引用：[S2]；其余为候选资料')).toBeInTheDocument()
    expect(screen.getByText('参考资料')).toBeInTheDocument()
  })

  it('allows selecting card content without toggling the AI card on selection release', async () => {
    render(<ReadingArtifactCenter onOpenAiSource={vi.fn()} />)
    const toggle = await screen.findByRole('button', { name: /AI · AI 解读.*匿名问题/ })
    const title = within(toggle).getByText('匿名问题')
    expect(title.closest('.select-text')).toBeInTheDocument()
    expect(screen.getByText('人工批注').closest('.select-text')).toBeInTheDocument()
    const selection = window.getSelection()!
    const range = document.createRange()
    range.selectNodeContents(title)
    selection.removeAllRanges()
    selection.addRange(range)
    fireEvent.click(toggle, { detail: 1 })
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    selection.removeAllRanges()
    fireEvent.click(toggle)
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByLabelText('AI 回复正文').closest('.select-text')).toBeInTheDocument()
    expect(screen.getAllByText('匿名问题').at(-1)?.closest('.select-text')).toBeInTheDocument()
    const copyShortcut = new KeyboardEvent('keydown', { key: 'c', ctrlKey: true, bubbles: true, cancelable: true })
    screen.getByLabelText('AI 回复正文').dispatchEvent(copyShortcut)
    expect(copyShortcut.defaultPrevented).toBe(false)
  })

  it('expands long original questions independently and resets them when the AI card closes', async () => {
    const question = Array.from({ length: 9 }, (_, index) => `匿名代码问题第${index + 1}行`).join('\n')
    mocks.loadReadingArtifactsPage.mockResolvedValue({
      artifacts: [{ ...aiArtifact, structuredContent: { ...aiArtifact.structuredContent, question } }],
      total: 1,
    })
    render(<ReadingArtifactCenter onOpenAiSource={vi.fn()} />)

    const cardToggle = await screen.findByRole('button', { name: /AI · AI 解读/ })
    expect(screen.queryByRole('button', { name: '展开原问题' })).not.toBeInTheDocument()
    fireEvent.click(cardToggle)
    const questionToggle = await screen.findByRole('button', { name: '展开原问题' })
    expect(questionToggle).toHaveAttribute('aria-expanded', 'false')
    expect(screen.getByLabelText('AI 回复正文')).toHaveTextContent(aiArtifact.content)
    fireEvent.click(questionToggle)
    expect(screen.getByRole('button', { name: '收起原问题' })).toHaveAttribute('aria-expanded', 'true')
    expect(cardToggle).toHaveAttribute('aria-expanded', 'true')
    fireEvent.click(cardToggle)
    fireEvent.click(cardToggle)
    expect(await screen.findByRole('button', { name: '展开原问题' })).toHaveAttribute('aria-expanded', 'false')
  })

  it('does not present the recent 40-item window as document totals when aggregation fails and can retry', async () => {
    mocks.loadReadingArtifactsPage
      .mockReset()
      .mockResolvedValueOnce({ artifacts: [independentArtifact, aiArtifact], total: 2 })
      .mockRejectedValueOnce(new Error('ambiguous column name: id'))
      .mockResolvedValueOnce({ artifacts: [independentArtifact, aiArtifact], total: 2 })

    render(<ReadingArtifactCenter onOpenAiSource={vi.fn()} />)
    expect(await screen.findByText('独立问题集')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('tab', { name: '按文档' }))

    expect(await screen.findByText(/加载失败：ambiguous column name: id/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /A\.md/ })).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    expect(await screen.findByRole('button', { name: /A\.md/ })).toBeInTheDocument()
  })
})
