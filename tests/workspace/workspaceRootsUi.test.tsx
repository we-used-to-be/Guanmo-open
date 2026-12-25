import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  addWorkspaceRoot: vi.fn(),
  removeWorkspace: vi.fn(),
  refreshWorkspaceRoot: vi.fn(),
  pickDirectory: vi.fn(),
  indexWorkspaceDocuments: vi.fn(),
  prepareRelocation: vi.fn(),
  commitRelocation: vi.fn(),
  saveCheckpoint: vi.fn(),
  rootError: null as string | null,
}))

vi.mock('@/hooks/useWorkspaceFileTree', () => ({
  useWorkspaceFileTree: () => ({
    workspaceRoots: [
      { id: 'root-a', path: 'D:/Notes', name: 'Notes' },
      { id: 'root-b', path: 'E:/Study', name: 'Study' },
      { id: 'root-c', path: 'F:/Personal', name: 'Personal' },
    ],
    workspaceTrees: {
      'root-a': {
        path: 'D:/Notes',
        nodes: [
          { name: 'a.md', path: 'D:/Notes/a.md', type: 'file' },
          { name: 'Guides', path: 'D:/Notes/Guides', type: 'directory', children: [
            { name: 'archive.md', path: 'D:/Notes/Guides/archive.md', type: 'file' },
          ] },
        ],
        hiddenCount: 4,
        loading: false,
        error: mocks.rootError,
      },
      'root-b': { path: 'E:/Study', nodes: [{ name: 'b.md', path: 'E:/Study/b.md', type: 'file' }], hiddenCount: 0, loading: false, error: null },
      'root-c': { path: 'F:/Personal', nodes: [{ name: 'c.md', path: 'F:/Personal/c.md', type: 'file' }], hiddenCount: 0, loading: false, error: null },
    },
    addWorkspaceRoot: mocks.addWorkspaceRoot,
    removeWorkspace: mocks.removeWorkspace,
    refreshWorkspaceRoot: mocks.refreshWorkspaceRoot,
  }),
}))
vi.mock('@/hooks/useTauri', () => ({ isTauri: () => true }))
vi.mock('@/services/fileSystem', () => ({ pickDirectory: mocks.pickDirectory }))
vi.mock('@/services/workspaceIndex', () => ({ indexWorkspaceDocuments: mocks.indexWorkspaceDocuments }))
vi.mock('@/services/readingArtifactCenter', () => ({ prepareWorkspaceRelink: mocks.prepareRelocation, commitWorkspaceRelink: mocks.commitRelocation }))
vi.mock('@/services/workspaceRelinkCheckpoint', () => ({
  restoreWorkspaceRelinkCheckpoints: async () => undefined,
  saveWorkspaceRelinkCheckpoint: mocks.saveCheckpoint,
}))
vi.mock('@/services/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
vi.mock('@/components/file-tree/FileTree', () => ({
  FileTree: ({ workspacePath }: { workspacePath: string }) => <div data-testid={`tree-${workspacePath}`} />,
}))

import { WorkspaceRoots } from '@/components/file-tree/WorkspaceRoots'
import { useAppStore } from '@/stores/appStore'

describe('WorkspaceRoots', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.rootError = null
    useAppStore.setState({ workspaceRoots: [{ id: 'root-a', path: 'D:/Notes', name: 'Notes' }, { id: 'root-b', path: 'E:/Study', name: 'Study' }, { id: 'root-c', path: 'F:/Personal', name: 'Personal' }], workspaceRelinkRecovery: {} })
    mocks.addWorkspaceRoot.mockReturnValue(true)
    mocks.indexWorkspaceDocuments.mockResolvedValue({ indexed: 1, skipped: 0, failed: 0, errors: [] })
  })

  it('核对并确认后保留工作区 ID，用户勾选成果才提交', async () => {
    mocks.rootError = '文件夹不存在'
    mocks.pickDirectory.mockResolvedValue('G:/NewNotes')
    const file = { oldPath: 'D:/Notes/a.md', relativePath: 'a.md', groups: [{ locations: [{ anchor: {}, candidate: { displayPath: 'G:/NewNotes/a.md' } }] }] }
    mocks.prepareRelocation.mockResolvedValue([file, { oldPath: 'D:/Notes/missing.md', relativePath: 'missing.md', groups: [], error: 'not found' }])
    mocks.commitRelocation.mockResolvedValue([])
    render(<WorkspaceRoots onOpenFile={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: '选择新位置' }))
    await screen.findByText('a.md')
    expect(useAppStore.getState().workspaceRoots[0].path).toBe('D:/Notes')
    expect(screen.getByRole('checkbox', { name: /a\.md/ })).toBeChecked()
    fireEvent.click(screen.getByRole('button', { name: '确认迁移' }))
    await waitFor(() => expect(mocks.commitRelocation).toHaveBeenCalledWith('D:/Notes', 'G:/NewNotes', [file]), { timeout: 10000 })
    expect(useAppStore.getState().workspaceRoots[0]).toMatchObject({ id: 'root-a', path: 'G:/NewNotes' })
    const checkpoint = { oldPath: 'D:/Notes', newPath: 'G:/NewNotes' }
    expect(mocks.saveCheckpoint).toHaveBeenNthCalledWith(1, 'root-a', { ...checkpoint, pending: true })
    await waitFor(() => expect(mocks.saveCheckpoint).toHaveBeenNthCalledWith(2, 'root-a', { ...checkpoint, pending: false }))
    expect(mocks.saveCheckpoint.mock.invocationCallOrder[0]).toBeLessThan(mocks.commitRelocation.mock.invocationCallOrder[0])
    expect(mocks.saveCheckpoint.mock.invocationCallOrder[1]).toBeGreaterThan(mocks.commitRelocation.mock.invocationCallOrder[0])
    expect(useAppStore.getState().workspaceRelinkRecovery['root-a']).toBeUndefined()
  })

  it('继续恢复时没有可恢复文件则清除提示并禁用重试', async () => {
    const state = useAppStore.getState()
    state.replaceWorkspaceRoot('root-a', 'D:/Notes', 'G:/NewNotes')
    mocks.prepareRelocation.mockResolvedValue([{ oldPath: 'D:/Notes/missing.md', relativePath: 'missing.md', groups: [], error: 'not found' }])
    render(<WorkspaceRoots onOpenFile={vi.fn()} />)

    fireEvent.click(screen.getByRole('button', { name: '继续恢复' }))
    await screen.findByText(/missing\.md · 缺失或不可读取/)
    expect(screen.getByRole('button', { name: '重试关联' })).toBeDisabled()
    expect(screen.queryByRole('button', { name: '继续恢复' })).not.toBeInTheDocument()
    expect(mocks.saveCheckpoint).toHaveBeenCalledWith('root-a', { oldPath: 'D:/Notes', newPath: 'G:/NewNotes', pending: false })
    expect(mocks.commitRelocation).not.toHaveBeenCalled()
  })

  it('检查点写入失败时保留旧根且不提交成果事务', async () => {
    mocks.rootError = '文件夹不存在'
    mocks.pickDirectory.mockResolvedValue('G:/NewNotes')
    mocks.prepareRelocation.mockResolvedValue([])
    mocks.saveCheckpoint.mockRejectedValueOnce(new Error('无法保存恢复记录'))
    render(<WorkspaceRoots onOpenFile={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: '选择新位置' }))
    await screen.findByText(/可恢复 0 个文件/)
    fireEvent.click(screen.getByRole('button', { name: '确认迁移' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('无法保存恢复记录')
    expect(useAppStore.getState().workspaceRoots[0].path).toBe('D:/Notes')
    expect(mocks.commitRelocation).not.toHaveBeenCalled()
  })

  it('核对期间取消会忽略迟到结果且不修改工作区', async () => {
    mocks.rootError = '文件夹不存在'
    mocks.pickDirectory.mockResolvedValue('G:/NewNotes')
    let finish!: (value: unknown[]) => void
    mocks.prepareRelocation.mockImplementation(() => new Promise((resolve) => { finish = resolve }))
    render(<WorkspaceRoots onOpenFile={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: '选择新位置' }))
    const cancel = await screen.findByRole('button', { name: '取消' })
    await waitFor(() => expect(finish).toBeDefined())
    fireEvent.click(cancel)
    finish([])
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '重新定位工作区' })).not.toBeInTheDocument())
    expect(useAppStore.getState().workspaceRoots[0].path).toBe('D:/Notes')
    expect(mocks.commitRelocation).not.toHaveBeenCalled()
  })

  it('关联事务失败后保留恢复记录，重新打开可复核并完成重试', async () => {
    mocks.rootError = '文件夹不存在'
    mocks.pickDirectory.mockResolvedValue('G:/NewNotes')
    const file = { oldPath: 'D:/Notes/a.md', relativePath: 'a.md', groups: [{ locations: [{ anchor: {}, candidate: { displayPath: 'G:/NewNotes/a.md' } }] }] }
    mocks.prepareRelocation.mockResolvedValue([file])
    mocks.commitRelocation.mockRejectedValueOnce(new Error('临时事务失败')).mockResolvedValueOnce([])
    render(<WorkspaceRoots onOpenFile={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: '选择新位置' }))
    await screen.findByText('a.md')
    expect(screen.getByRole('checkbox', { name: /a\.md/ })).toBeChecked()
    fireEvent.click(screen.getByRole('button', { name: '确认迁移' }))
    await screen.findByRole('alert')
    expect(mocks.saveCheckpoint).toHaveBeenCalledExactlyOnceWith('root-a', { oldPath: 'D:/Notes', newPath: 'G:/NewNotes', pending: true })
    expect(useAppStore.getState().workspaceRoots[0]).toMatchObject({ id: 'root-a', path: 'G:/NewNotes' })
    expect(useAppStore.getState().workspaceRelinkRecovery['root-a']).toEqual({ oldPath: 'D:/Notes', newPath: 'G:/NewNotes' })

    const retiring = screen.getByRole('dialog')
    fireEvent.click(screen.getByRole('button', { name: '关闭工作区迁移' }))
    expect(retiring).toHaveAttribute('inert')
    expect(retiring).toHaveAttribute('aria-hidden', 'true')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(retiring).toBeInTheDocument()
    // The retained scrim blocks real pointer interaction until exit completes.
    await waitFor(() => expect(retiring).not.toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: '继续恢复' }))
    await screen.findByText('a.md')
    expect(screen.getByRole('checkbox', { name: /a\.md/ })).toBeChecked()
    fireEvent.click(screen.getByRole('button', { name: '重试关联' }))
    await waitFor(() => expect(useAppStore.getState().workspaceRelinkRecovery['root-a']).toBeUndefined())
    expect(mocks.prepareRelocation).toHaveBeenCalledTimes(2)
    expect(mocks.commitRelocation).toHaveBeenCalledTimes(2)
  })

  it('renders three roots and collapses them independently', async () => {
    render(<WorkspaceRoots onOpenFile={vi.fn()} />)

    expect(screen.getByText('3 个文件夹')).toBeInTheDocument()
    expect(screen.getByTestId('tree-D:/Notes')).toBeInTheDocument()
    expect(screen.getByTestId('tree-D:/Notes').parentElement).toHaveStyle({ overflow: 'visible' })
    expect(screen.getByTestId('tree-E:/Study')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '折叠 Study' }))
    expect(screen.getByTestId('tree-E:/Study').closest('[aria-hidden="true"]')).toHaveProperty('inert', true)
    await waitFor(() => expect(screen.queryByTestId('tree-E:/Study')).not.toBeInTheDocument())
    expect(screen.getByTestId('tree-D:/Notes')).toBeInTheDocument()
    expect(screen.queryByText(/已隐藏/)).not.toBeInTheDocument()
  })

  it('reopens a root during its exit without duplicating the tree', () => {
    render(<WorkspaceRoots onOpenFile={vi.fn()} />)

    fireEvent.click(screen.getByRole('button', { name: '折叠 Study' }))
    expect(screen.getByTestId('tree-E:/Study').closest('[aria-hidden="true"]')).toHaveProperty('inert', true)
    fireEvent.click(screen.getByRole('button', { name: '展开 Study' }))

    expect(screen.getAllByTestId('tree-E:/Study')).toHaveLength(1)
    expect(screen.getByTestId('tree-E:/Study').closest('[aria-hidden="true"]')).toBeNull()
  })

  it('removes only the selected root record', () => {
    render(<WorkspaceRoots onOpenFile={vi.fn()} />)

    fireEvent.click(screen.getAllByRole('button', { name: '移除' })[1])
    expect(mocks.removeWorkspace).toHaveBeenCalledWith('root-b')
    expect(mocks.removeWorkspace).toHaveBeenCalledTimes(1)
  })

  it('indexes the selected root and adds another folder', async () => {
    mocks.pickDirectory.mockResolvedValue('G:/Archive')
    render(<WorkspaceRoots onOpenFile={vi.fn()} />)

    fireEvent.click(screen.getAllByRole('button', { name: '索引' })[1])
    await waitFor(() => expect(mocks.indexWorkspaceDocuments).toHaveBeenCalledWith('E:/Study'))
    expect(screen.queryByRole('button', { name: '清理失效索引' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '重建索引' })).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '添加文件夹' }))
    await waitFor(() => expect(mocks.addWorkspaceRoot).toHaveBeenCalledWith('G:/Archive'))
  })

  it('searches loaded workspace filenames and opens a result', async () => {
    const onOpenFile = vi.fn()
    render(<WorkspaceRoots onOpenFile={onOpenFile} />)

    fireEvent.click(screen.getByRole('button', { name: '搜索工作区' }))
    const input = await screen.findByRole('searchbox', { name: '搜索工作区文件' })
    fireEvent.change(input, { target: { value: 'a' } })

    await waitFor(() => expect(screen.getByRole('button', { name: /a\.md/ })).toBeInTheDocument())
    expect(screen.getByText('Notes')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /a\.md/ }))
    expect(onOpenFile).toHaveBeenCalledWith('D:/Notes/a.md')

    fireEvent.change(input, { target: { value: 'archive' } })
    const nestedResult = await screen.findByRole('button', { name: /archive\.md/ })
    expect(screen.getByText('Notes / Guides')).toBeInTheDocument()
    fireEvent.click(nestedResult)
    expect(onOpenFile).toHaveBeenCalledWith('D:/Notes/Guides/archive.md')

    fireEvent.click(screen.getByRole('button', { name: '退出搜索' }))
    expect(await screen.findByText('3 个文件夹')).toBeInTheDocument()
  })
})
