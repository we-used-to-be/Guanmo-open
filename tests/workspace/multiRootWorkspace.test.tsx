import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { listDirectory, relinkWorkspaceRenames } = vi.hoisted(() => ({ listDirectory: vi.fn(), relinkWorkspaceRenames: vi.fn() }))
const database = vi.hoisted(() => ({
  status: 'ready',
  listeners: new Set<(state: { status: string }) => void>(),
}))

vi.mock('@/services/fileSystem', () => ({
  listDirectory,
}))

vi.mock('@/hooks/useTauri', () => ({
  isTauri: () => true,
  joinPath: async (...paths: string[]) => paths.join('/'),
}))

vi.mock('@/services/persistedFileAccess', () => ({
  recoverRememberedWorkspace: async <T,>(_path: string, operation: () => Promise<T>) => operation(),
}))
vi.mock('@/services/workspaceRenameRelink', () => ({ relinkWorkspaceRenames }))
vi.mock('@/services/database/db', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/services/database/db')>(),
  getDatabaseRuntimeState: () => ({ status: database.status }),
  subscribeDatabaseRuntimeState: (listener: (state: { status: string }) => void) => {
    database.listeners.add(listener)
    return () => database.listeners.delete(listener)
  },
}))

import {
  migratePersistedAppState,
  normalizeWorkspacePath,
  selectPrimaryWorkspacePath,
  useAppStore,
} from '@/stores/appStore'
import { useWorkspaceFileTree } from '@/hooks/useWorkspaceFileTree'
import { useEditorStore } from '@/stores/editorStore'
import { workspaceRelativePath } from '@/services/workspaceIdentity'
import { rememberWorkspaceRenameSnapshot } from '@/services/workspaceRenameSnapshot'

describe('multi-root workspace state', () => {
  beforeEach(() => {
    useAppStore.setState({ workspaceRoots: [], workspaceRelinkRecovery: {} })
    useEditorStore.setState({ tabs: [], activeTabId: null, recentFiles: [], favorites: [] })
    listDirectory.mockReset()
  })

  it('normalizes Windows path case, separators and trailing separators', () => {
    expect(normalizeWorkspacePath('D:\\Notes')).toBe('d:/notes')
    expect(normalizeWorkspacePath('d:/Notes/')).toBe('d:/notes')
    expect(normalizeWorkspacePath('\\\\?\\D:\\Notes\\')).toBe('d:/notes')
  })

  it('替换根路径保留身份，拒绝重叠和过期请求', () => {
    useAppStore.getState().addWorkspaceRoot('D:/old')
    useAppStore.getState().addWorkspaceRoot('E:/other')
    const [root, other] = useAppStore.getState().workspaceRoots
    expect(useAppStore.getState().replaceWorkspaceRoot(root.id, 'D:/old', 'E:/other/nested')).toBe(false)
    expect(useAppStore.getState().replaceWorkspaceRoot(root.id, 'D:/old', 'F:/new')).toBe(true)
    expect(useAppStore.getState().workspaceRoots).toEqual([expect.objectContaining({ id: root.id, path: 'F:/new' }), other])
    expect(useAppStore.getState().workspaceRelinkRecovery[root.id]).toEqual({ oldPath: 'D:/old', newPath: 'F:/new' })
    expect(useAppStore.getState().replaceWorkspaceRoot(root.id, 'D:/old', 'G:/stale')).toBe(false)
  })

  it('未完成迁移的重试信息随工作区持久化', async () => {
    useAppStore.getState().addWorkspaceRoot('D:/old')
    const root = useAppStore.getState().workspaceRoots[0]
    useAppStore.getState().replaceWorkspaceRoot(root.id, root.path, 'D:/new')
    const saved = localStorage.getItem('guanmo-app')!
    useAppStore.setState({ workspaceRoots: [], workspaceRelinkRecovery: {} })
    localStorage.setItem('guanmo-app', saved)
    await useAppStore.persist.rehydrate()
    expect(useAppStore.getState().workspaceRelinkRecovery[root.id]).toEqual({ oldPath: 'D:/old', newPath: 'D:/new' })
    useAppStore.getState().removeWorkspaceRoot(root.id)
    expect(useAppStore.getState().workspaceRelinkRecovery[root.id]).toBeUndefined()
  })

  it('根内相对路径按路径段识别并拒绝穿越、同名前缀和不同磁盘', () => {
    expect(workspaceRelativePath('D:\\Notes', 'd:\\notes\\子目录\\A.md')).toBe('子目录/A.md')
    expect(workspaceRelativePath('D:\\Notes', 'D:\\Notes2\\A.md')).toBeNull()
    expect(workspaceRelativePath('D:\\Notes', 'D:\\Notes\\..\\A.md')).toBeNull()
    expect(workspaceRelativePath('D:\\', 'D:\\A.md')).toBe('A.md')
    expect(workspaceRelativePath('\\\\server\\share', '\\\\?\\UNC\\server\\share\\a.md')).toBe('a.md')
    expect(workspaceRelativePath('D:\\Notes', 'E:\\Notes\\A.md')).toBeNull()
  })

  it('根目录替换后忽略旧路径迟到的目录结果', async () => {
    let finishOld!: (value: Array<{ name: string; isDirectory: boolean }>) => void
    listDirectory.mockImplementation((path: string) => path === 'D:/old' ? new Promise((resolve) => { finishOld = resolve }) : Promise.resolve([{ name: 'new.md', isDirectory: false }]))
    useAppStore.getState().addWorkspaceRoot('D:/old')
    const root = useAppStore.getState().workspaceRoots[0]
    const { result } = renderHook(() => useWorkspaceFileTree())
    await waitFor(() => expect(finishOld).toBeDefined())
    act(() => { expect(useAppStore.getState().replaceWorkspaceRoot(root.id, root.path, 'D:/new')).toBe(true) })
    await waitFor(() => expect(result.current.workspaceTrees[root.id]?.nodes[0]?.name).toBe('new.md'))
    await act(async () => { finishOld([{ name: 'old.md', isDirectory: false }]); await Promise.resolve() })
    expect(result.current.workspaceTrees[root.id]?.nodes[0]?.name).toBe('new.md')
  })

  it('migrates the legacy workspacePath into the first root', () => {
    const migrated = migratePersistedAppState({ workspacePath: 'D:\\Legacy Notes\\' })

    expect(migrated.workspaceRoots).toHaveLength(1)
    expect(migrated.workspaceRoots?.[0]).toMatchObject({
      path: 'D:\\Legacy Notes',
      name: 'Legacy Notes',
    })
    expect(selectPrimaryWorkspacePath(migrated as ReturnType<typeof useAppStore.getState>)).toBe('D:\\Legacy Notes')
    expect(migrated).not.toHaveProperty('workspacePath')
  })

  it('adds three roots, rejects duplicate identities and removes only the selected root', () => {
    const store = useAppStore.getState()

    expect(store.addWorkspaceRoot('D:\\Notes')).toBe(true)
    expect(store.addWorkspaceRoot('E:\\Study')).toBe(true)
    expect(store.addWorkspaceRoot('F:\\Personal')).toBe(true)
    expect(store.addWorkspaceRoot('d:/notes/')).toBe(false)

    const roots = useAppStore.getState().workspaceRoots
    expect(roots.map((root) => root.path)).toEqual(['D:\\Notes', 'E:\\Study', 'F:\\Personal'])
    expect(selectPrimaryWorkspacePath(useAppStore.getState())).toBe('D:\\Notes')

    useAppStore.getState().removeWorkspaceRoot(roots[1].id)
    expect(useAppStore.getState().workspaceRoots.map((root) => root.path)).toEqual(['D:\\Notes', 'F:\\Personal'])
    expect(selectPrimaryWorkspacePath(useAppStore.getState())).toBe('D:\\Notes')

    useAppStore.getState().removeWorkspaceRoot(roots[0].id)
    expect(selectPrimaryWorkspacePath(useAppStore.getState())).toBe('F:\\Personal')
  })

  it('persists and rehydrates workspace roots in desktop storage', async () => {
    localStorage.removeItem('guanmo-app')
    act(() => {
      expect(useAppStore.getState().addWorkspaceRoot('D:\\Notes')).toBe(true)
    })

    const saved = localStorage.getItem('guanmo-app')
    expect(saved).toBeTruthy()
    expect(JSON.parse(saved!).state.workspaceRoots).toEqual(
      expect.arrayContaining([expect.objectContaining({ path: 'D:\\Notes' })])
    )

    act(() => {
      useAppStore.setState({ workspaceRoots: [] })
    })
    localStorage.setItem('guanmo-app', saved!)
    await act(async () => {
      await useAppStore.persist.rehydrate()
    })

    expect(useAppStore.getState().workspaceRoots.map((root) => root.path)).toEqual(['D:\\Notes'])
  })

  it('persists and rehydrates the fullscreen AI position and size in desktop storage', async () => {
    localStorage.removeItem('guanmo-app')
    act(() => {
      useAppStore.getState().setFullscreenAiPosition({ x: 128, y: 224 })
      useAppStore.getState().setFullscreenAiSize({ width: 388, height: 560 })
    })

    const saved = localStorage.getItem('guanmo-app')
    expect(JSON.parse(saved!).state.fullscreenAiPosition).toEqual({ x: 128, y: 224 })
    expect(JSON.parse(saved!).state.fullscreenAiSize).toEqual({ width: 388, height: 560 })

    act(() => {
      useAppStore.setState({ fullscreenAiPosition: null })
      useAppStore.setState({ fullscreenAiSize: null })
    })
    localStorage.setItem('guanmo-app', saved!)
    await act(async () => {
      await useAppStore.persist.rehydrate()
    })

    expect(useAppStore.getState().fullscreenAiPosition).toEqual({ x: 128, y: 224 })
    expect(useAppStore.getState().fullscreenAiSize).toEqual({ width: 388, height: 560 })
  })

  it('persists and rehydrates sidebar section expansion state in desktop storage', async () => {
    localStorage.removeItem('guanmo-app')
    act(() => {
      useAppStore.getState().setSidebarSectionExpanded('recentFiles', false)
      useAppStore.getState().setSidebarSectionExpanded('favorites', true)
      useAppStore.getState().setSidebarSectionExpanded('workspace', false)
    })

    const saved = localStorage.getItem('guanmo-app')
    expect(JSON.parse(saved!).state.sidebarSectionExpanded).toEqual({
      recentFiles: false,
      favorites: true,
      workspace: false,
    })

    act(() => {
      useAppStore.setState({
        sidebarSectionExpanded: { recentFiles: true, favorites: false, workspace: true },
      })
    })
    localStorage.setItem('guanmo-app', saved!)
    await act(async () => {
      await useAppStore.persist.rehydrate()
    })

    expect(useAppStore.getState().sidebarSectionExpanded).toEqual({
      recentFiles: false,
      favorites: true,
      workspace: false,
    })
  })

  it('does not close tabs or clear global recent files and favorites when removing a root', () => {
    useAppStore.getState().addWorkspaceRoot('D:\\Notes')
    const [root] = useAppStore.getState().workspaceRoots
    const tab = {
      id: 'tab-a',
      title: 'a.md',
      filePath: 'D:\\Notes\\a.md',
      content: '# A',
      savedContent: '# A',
      originalContent: '# A',
      modified: false,
    }
    useEditorStore.setState({
      tabs: [tab],
      activeTabId: tab.id,
      recentFiles: [{ path: tab.filePath, name: tab.title, lastOpened: 1 }],
      favorites: [tab.filePath],
    })

    useAppStore.getState().removeWorkspaceRoot(root.id)

    expect(useEditorStore.getState().tabs).toEqual([tab])
    expect(useEditorStore.getState().recentFiles).toHaveLength(1)
    expect(useEditorStore.getState().favorites).toEqual([tab.filePath])
  })
})

describe('multi-root workspace loading', () => {
  beforeEach(() => {
    useAppStore.setState({ workspaceRoots: [] })
    listDirectory.mockReset()
    relinkWorkspaceRenames.mockReset()
    database.status = 'ready'
    database.listeners.clear()
  })

  it('only compares the old and new tree when a user explicitly refreshes the root', async () => {
    const root = 'D:/workspace'
    useAppStore.getState().addWorkspaceRoot(root)
    listDirectory
      .mockResolvedValueOnce([{ name: 'old.md', isFile: true, fileIdentity: 'same' }])
      .mockResolvedValueOnce([{ name: 'moved.md', isFile: true, fileIdentity: 'same' }])
      .mockResolvedValueOnce([{ name: 'last.md', isFile: true, fileIdentity: 'same' }])
    const { result } = renderHook(() => useWorkspaceFileTree())
    const id = result.current.workspaceRoots[0].id
    await waitFor(() => expect(result.current.workspaceTrees[id]?.nodes[0]?.name).toBe('old.md'))
    await act(async () => { await result.current.refreshWorkspaceRoot(id) })
    expect(relinkWorkspaceRenames).not.toHaveBeenCalled()
    await act(async () => { await result.current.refreshWorkspaceRoot(id, true) })
    expect(relinkWorkspaceRenames).toHaveBeenCalledWith(root,
      [expect.objectContaining({ path: 'D:/workspace/moved.md', fileIdentity: 'same' })],
      [expect.objectContaining({ name: 'last.md', fileIdentity: 'same' })],
      expect.any(Function))
  })

  it('uses the saved pre-exit tree on first load and waits for SQLite before relinking', async () => {
    database.status = 'initializing'
    const path = 'D:/restart'
    useAppStore.getState().addWorkspaceRoot(path)
    const root = useAppStore.getState().workspaceRoots[0]
    const oldFile = { name: 'old.md', path: path + '/old.md', type: 'file' as const, fileIdentity: 'same' }
    rememberWorkspaceRenameSnapshot(root, [oldFile])
    listDirectory.mockResolvedValue([{ name: 'new.md', isFile: true, fileIdentity: 'same' }])

    const { result } = renderHook(() => useWorkspaceFileTree())
    await waitFor(() => expect(result.current.workspaceTrees[root.id]?.nodes[0]?.name).toBe('new.md'))
    expect(relinkWorkspaceRenames).not.toHaveBeenCalled()

    await act(async () => {
      database.status = 'ready'
      for (const listener of database.listeners) listener({ status: 'ready' })
    })
    await waitFor(() => expect(relinkWorkspaceRenames).toHaveBeenCalledWith(path,
      [expect.objectContaining({ path: oldFile.path, fileIdentity: 'same' })],
      [expect.objectContaining({ name: 'new.md', fileIdentity: 'same' })],
      expect.any(Function)))
    expect(database.listeners.size).toBe(0)
  })

  it('cancels a restart comparison waiting for SQLite when the tree unmounts', async () => {
    database.status = 'initializing'
    const path = 'D:/closing-workspace'
    useAppStore.getState().addWorkspaceRoot(path)
    const root = useAppStore.getState().workspaceRoots[0]
    rememberWorkspaceRenameSnapshot(root, [{ name: 'old.md', path: path + '/old.md', type: 'file', fileIdentity: 'same' }])
    listDirectory.mockResolvedValue([{ name: 'new.md', isFile: true, fileIdentity: 'same' }])
    const { unmount } = renderHook(() => useWorkspaceFileTree())
    await waitFor(() => expect(database.listeners.size).toBe(1))
    unmount()
    expect(database.listeners.size).toBe(0)
    expect(relinkWorkspaceRenames).not.toHaveBeenCalled()
  })

  it('keeps successful roots available when another root cannot be read', async () => {
    listDirectory.mockImplementation(async (path: string) => {
      if (path === 'D:\\Missing') throw new Error('目录不存在')
      if (path === 'E:\\Study') return [{ name: 'note.md', isDirectory: false, isFile: true }]
      return []
    })
    act(() => {
      useAppStore.getState().addWorkspaceRoot('D:\\Missing')
      useAppStore.getState().addWorkspaceRoot('E:\\Study')
    })

    const { result } = renderHook(() => useWorkspaceFileTree())

    await waitFor(() => {
      const missing = result.current.workspaceRoots.find((root) => root.path === 'D:\\Missing')
      const study = result.current.workspaceRoots.find((root) => root.path === 'E:\\Study')
      expect(result.current.workspaceTrees[missing!.id].error).toContain('目录不存在')
      expect(result.current.workspaceTrees[study!.id].nodes).toHaveLength(1)
    })
    expect(result.current.workspaceRoots).toHaveLength(2)
  })
})
