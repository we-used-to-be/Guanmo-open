import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { listDirectory } from '@/services/fileSystem'
import { useWorkspaceFileTree } from '@/hooks/useWorkspaceFileTree'
import { useAppStore } from '@/stores/appStore'
import { readWorkspaceRenameSnapshot } from '@/services/workspaceRenameSnapshot'
import { browserFileExists, clearBrowserFileSession, registerBrowserDirectoryHandle } from '@/services/browserFileSystem'

const relink = vi.hoisted(() => vi.fn())
vi.mock('@/services/workspaceRenameRelink', () => ({ relinkWorkspaceRenames: relink }))
vi.mock('@/services/database/db', () => ({
  getDatabaseRuntimeState: () => ({ status: 'ready' }),
  subscribeDatabaseRuntimeState: () => () => undefined,
}))

// Exercise the real adapters up to the native bridge, including permission recovery.
const list = vi.fn()
const prefixOption = vi.fn()
const join = vi.fn()
const prompt = vi.fn()
const authorize = vi.fn()
const a = 'D:/Notes'
const b = 'E:/Other'
const file = (name: string) => ({ name, isDirectory: false, isFile: true })
const dir = (name: string) => ({ name, isDirectory: true, isFile: false })
const denied = new Error('outside the selected workspace')

function mount(...paths: string[]) {
  for (const path of paths) useAppStore.getState().addWorkspaceRoot(path)
  const roots = useAppStore.getState().workspaceRoots
  return { ...renderHook(() => useWorkspaceFileTree()), roots }
}

beforeEach(() => {
  useAppStore.setState({ workspaceRoots: [] })
  list.mockReset().mockResolvedValue([])
  prefixOption.mockClear()
  join.mockReset().mockImplementation((paths: string[]) => paths.join('/'))
  prompt.mockReset().mockResolvedValue(null)
  authorize.mockReset()
  relink.mockReset()
  vi.stubGlobal('__TAURI_INTERNALS__', {
    invoke: async (command: string, args: { path: string; paths: string[]; includeFileIdentity?: boolean; includeChildPrefix?: boolean }) => {
      switch (command) {
        case 'wait_for_file_access_restore': return { restoreSucceeded: true }
        case 'read_dir_by_path':
          prefixOption(args.includeChildPrefix)
          return list(args.path, args.includeFileIdentity)
        case 'plugin:path|join': return join(args.paths)
        case 'plugin:dialog|open': return prompt()
        case 'authorize_workspace_path': return authorize(args.path)
        default: throw new Error('Unexpected native command: ' + command)
      }
    },
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
  clearBrowserFileSession()
})

describe('workspace sidebar scan', () => {
  it('opts into a single display prefix per directory only for sidebar scans', async () => {
    const parent = 'D:\\Notes'
    const entries = [
      ...Array.from({ length: 50 }, (_, i) => dir('folder' + i)),
      ...Array.from({ length: 300 }, (_, i) => ({ ...file('书' + i + '.md'), fileIdentity: 'id' + i })),
      ...Array.from({ length: 150 }, (_, i) => file('skip' + i + '.txt')),
    ]
    await listDirectory(a, true)
    expect(prefixOption).toHaveBeenCalledWith(undefined)
    list.mockClear()
    prefixOption.mockClear()
    list.mockImplementation(async (path: string) => ({
      childPrefix: path + '\\', entries: path === parent ? entries : [],
    }))
    const { result, roots: [root] } = mount(a)
    await waitFor(() => expect(result.current.workspaceTrees[root.id]?.loading).toBe(false))
    const tree = result.current.workspaceTrees[root.id]
    expect(tree.error).toBeNull()
    expect(tree.nodes).toHaveLength(350)
    expect(tree.hiddenCount).toBe(150)
    expect(tree.nodes.find(n => n.name === '书1.md')).toMatchObject({ path: parent + '\\书1.md', fileIdentity: 'id1' })
    expect(list).toHaveBeenCalledTimes(51)
    expect(prefixOption.mock.calls.every(([enabled]) => enabled === true)).toBe(true)
    expect(join).not.toHaveBeenCalled()
  })

  it('falls back to native join for unusual names, long paths or a mismatched prefix', async () => {
    const long = 'x'.repeat(250) + '.md'
    list.mockResolvedValueOnce({ childPrefix: 'D:\\Notes\\', entries: [file('a:b.md'), file(long), file('ok.md')] })
    const { result, roots: [root] } = mount(a)
    await waitFor(() => expect(result.current.workspaceTrees[root.id]?.loading).toBe(false))
    expect(join).toHaveBeenCalledTimes(2)
    list.mockResolvedValueOnce({ childPrefix: 'D:\\Other\\', entries: [file('safe.md')] })
    await act(async () => { await result.current.refreshWorkspaceRoot(root.id) })
    expect(result.current.workspaceTrees[root.id].nodes[0].path).toBe(a + '/safe.md')
    expect(join).toHaveBeenCalledTimes(3)
  })

  it.each([20, 500, 2000])('joins visible paths only (%i entries, nine in ten hidden)', async (size) => {
    list.mockResolvedValue(Array.from({ length: size }, (_, i) => file(i % 10 ? i + '.txt' : i + '.MD')))
    const { result, roots: [root] } = mount(a)
    await waitFor(() => expect(result.current.workspaceTrees[root.id]?.loading).toBe(false))
    const tree = result.current.workspaceTrees[root.id]
    expect(tree.error).toBeNull()
    expect(tree.hiddenCount).toBe(size * 0.9)
    expect(tree.nodes).toHaveLength(size / 10)
    expect(join).toHaveBeenCalledTimes(size / 10)
  })

  it.each([20, 500, 2000])('does not truncate a fully visible directory (%i entries)', async (size) => {
    list.mockResolvedValue(Array.from({ length: size }, (_, i) => file(i + '.md')))
    const { result, roots: [root] } = mount(a)
    await waitFor(() => expect(result.current.workspaceTrees[root.id]?.loading).toBe(false))
    expect(result.current.workspaceTrees[root.id].nodes).toHaveLength(size)
    expect(join).toHaveBeenCalledTimes(size)
  })

  it('preserves the depth boundary, ordering, metadata and hidden totals', async () => {
    list.mockResolvedValueOnce([file('b.md'), dir('.GIT'), file('.md'), dir('资料'), { ...file('a.MD'), fileIdentity: '1' }])
    for (let depth = 1; depth <= 5; depth++) list.mockResolvedValueOnce([dir('sub'), file('skip.js')])
    const { result, roots: [root] } = mount(a)
    await waitFor(() => expect(result.current.workspaceTrees[root.id]?.loading).toBe(false))
    const { nodes, hiddenCount } = result.current.workspaceTrees[root.id]
    expect(hiddenCount).toBe(7)
    expect(nodes.map(n => n.name)).toEqual(['资料', 'a.MD', 'b.md'])
    expect(nodes[1]).toMatchObject({ extension: 'md', fileIdentity: '1', path: a + '/a.MD' })
    expect(list).toHaveBeenCalledTimes(6)
    expect(list).toHaveBeenCalledWith('D:\\Notes', true)
    expect(join).toHaveBeenCalledTimes(8)
    let last = nodes[0]
    for (let depth = 1; depth <= 5; depth++) last = last.children![0]
    expect(last.children).toEqual([])
    list.mockResolvedValueOnce([dir('build'), file('a.txt')])
    await act(async () => { await result.current.refreshWorkspaceRoot(root.id) })
    expect(result.current.workspaceTrees[root.id]).toMatchObject({ nodes: [], hiddenCount: 2 })
    expect(join).toHaveBeenCalledTimes(8)
  })

  it('does not let an older batch supersede a newer single-root refresh', async () => {
    const first = Promise.withResolvers<ReturnType<typeof file>[]>()
    list.mockReturnValueOnce(first.promise).mockResolvedValueOnce([file('latest.md')])
    const { result, roots: [, second] } = mount(a, b)
    await waitFor(() => expect(list).toHaveBeenCalledTimes(1))
    await act(async () => { await result.current.refreshWorkspaceRoot(second.id) })
    await act(async () => { first.resolve([file('one.md')]) })
    expect(list).toHaveBeenCalledTimes(2)
    expect(result.current.workspaceTrees[second.id].nodes[0].name).toBe('latest.md')
  })

  it('keeps a pending explicit rename check when a new batch starts on a slower root', async () => {
    const oldFile = { ...file('old.md'), fileIdentity: 'same' }
    const newFile = { ...file('new.md'), fileIdentity: 'same' }
    const slowB = Promise.withResolvers<typeof newFile[]>()
    const slowA = Promise.withResolvers<never[]>()
    list.mockResolvedValueOnce([]).mockResolvedValueOnce([oldFile])
      .mockReturnValueOnce(slowB.promise).mockReturnValueOnce(slowA.promise)
      .mockResolvedValueOnce([newFile])
    const { result, roots: [, second] } = mount(a, b)
    await waitFor(() => expect(result.current.workspaceTrees[second.id]?.nodes[0]?.name).toBe('old.md'))
    let manual!: Promise<void>
    act(() => { manual = result.current.refreshWorkspaceRoot(second.id, true) })
    await waitFor(() => expect(list).toHaveBeenCalledTimes(3))
    let batch!: Promise<void>
    act(() => { batch = result.current.refreshAllWorkspaces() })
    await waitFor(() => expect(list).toHaveBeenCalledTimes(4))
    await act(async () => { slowB.resolve([newFile]); await manual })
    expect(readWorkspaceRenameSnapshot(second)?.[0].path).toBe(b + '/old.md')
    await act(async () => { slowA.resolve([]); await batch })
    await waitFor(() => expect(readWorkspaceRenameSnapshot(second)?.[0].path).toBe(b + '/new.md'))
    expect(relink).toHaveBeenCalledWith(b,
      [expect.objectContaining({ path: b + '/old.md', fileIdentity: 'same' })],
      [expect.objectContaining({ path: b + '/new.md', fileIdentity: 'same' })], expect.any(Function))
    await act(async () => { await result.current.refreshAllWorkspaces() })
    expect(relink).toHaveBeenCalledTimes(1)
  })

  it('retains the original in-memory tree until the explicit check succeeds', async () => {
    list.mockResolvedValueOnce([file('old.md')]).mockResolvedValue([{ ...file('new.md'), fileIdentity: 'same' }])
    relink.mockRejectedValueOnce(new Error('relink unavailable'))
    const { result, roots: [root] } = mount(a)
    await waitFor(() => expect(result.current.workspaceTrees[root.id]?.nodes[0]?.name).toBe('old.md'))
    expect(readWorkspaceRenameSnapshot(root)).toBeUndefined()
    await act(async () => { await result.current.refreshWorkspaceRoot(root.id, true) })
    expect(readWorkspaceRenameSnapshot(root)).toBeUndefined()
    await act(async () => { await result.current.refreshWorkspaceRoot(root.id) })
    await waitFor(() => expect(readWorkspaceRenameSnapshot(root)?.[0].path).toBe(a + '/new.md'))
    expect(relink).toHaveBeenNthCalledWith(2, a,
      [expect.objectContaining({ path: a + '/old.md' })],
      [expect.objectContaining({ path: a + '/new.md' })], expect.any(Function))
  })

  it.each(['replace', 'remove', 'unmount'])('does not transfer rename intent across %s', async (action) => {
    const slow = Promise.withResolvers<never[]>()
    list.mockResolvedValueOnce([{ ...file('old.md'), fileIdentity: 'same' }])
      .mockReturnValueOnce(slow.promise).mockResolvedValue([{ ...file('new.md'), fileIdentity: 'same' }])
    const { result, roots: [root], unmount } = mount(a)
    await waitFor(() => expect(result.current.workspaceTrees[root.id]?.nodes[0]?.name).toBe('old.md'))
    let manual!: Promise<void>
    act(() => { manual = result.current.refreshWorkspaceRoot(root.id, true) })
    await waitFor(() => expect(list).toHaveBeenCalledTimes(2))
    if (action === 'replace') act(() => { useAppStore.getState().replaceWorkspaceRoot(root.id, a, b) })
    else if (action === 'remove') act(() => result.current.removeWorkspace(root.id))
    else unmount()
    await act(async () => { slow.resolve([]); await manual })
    if (action === 'replace') {
      const replacement = useAppStore.getState().workspaceRoots[0]
      await waitFor(() => expect(readWorkspaceRenameSnapshot(replacement)?.[0].path).toBe(b + '/new.md'))
    } else if (action === 'remove') expect(readWorkspaceRenameSnapshot(root)).toBeUndefined()
    else expect(readWorkspaceRenameSnapshot(root)?.[0].path).toBe(a + '/old.md')
    expect(relink).not.toHaveBeenCalled()
  })

  it('stops an obsolete traversal after a pending directory join without saving a partial tree', async () => {
    const path = Promise.withResolvers<string>()
    list.mockResolvedValueOnce([dir('slow'), file('stale.md')])
      .mockResolvedValueOnce([{ ...file('latest.md'), fileIdentity: '2' }])
    join.mockReturnValueOnce(path.promise)
    const { result, roots: [root] } = mount(a)
    await waitFor(() => expect(join).toHaveBeenCalledTimes(1))
    await act(async () => { await result.current.refreshAllWorkspaces() })
    await act(async () => { path.resolve(a + '/slow') })
    expect(list).toHaveBeenCalledTimes(2)
    expect(join).toHaveBeenCalledTimes(2)
    expect(readWorkspaceRenameSnapshot(root)).toMatchObject([{ path: a + '/latest.md', fileIdentity: '2' }])
    expect(result.current.workspaceTrees[root.id].error).toBeNull()
  })

  it.each(['remove', 'unmount', 'replace'])('ignores late authorization failures after %s', async (action) => {
    const { result, roots: [root], unmount } = mount(a)
    await waitFor(() => expect(result.current.workspaceTrees[root.id]?.loading).toBe(false))
    const first = Promise.withResolvers<never>()
    list.mockReturnValueOnce(first.promise)
    let pending!: Promise<void>
    act(() => { pending = result.current.refreshWorkspaceRoot(root.id) })
    await waitFor(() => expect(list).toHaveBeenCalledTimes(2))
    if (action === 'remove') act(() => result.current.removeWorkspace(root.id))
    else if (action === 'unmount') unmount()
    else act(() => { useAppStore.getState().replaceWorkspaceRoot(root.id, a, b) })
    await act(async () => { first.reject(denied); await pending })
    expect(prompt).not.toHaveBeenCalled()
    expect(authorize).not.toHaveBeenCalled()
    if (action === 'remove') expect(result.current.workspaceTrees[root.id]).toBeUndefined()
    if (action === 'replace') expect(result.current.workspaceTrees[root.id]).toMatchObject({ path: b, error: null })
  })

  it('ignores callbacks retained by a consumer after unmount', async () => {
    const { result, roots: [root], unmount } = mount(a)
    await waitFor(() => expect(result.current.workspaceTrees[root.id]?.loading).toBe(false))
    const { refreshWorkspaceRoot, refreshAllWorkspaces } = result.current
    unmount()
    await refreshWorkspaceRoot(root.id)
    await refreshAllWorkspaces()
    expect(list).toHaveBeenCalledTimes(1)
  })

  it('does not enumerate a removed queued root or resume a stale load after reauthorization', async () => {
    const response = Promise.withResolvers<string>()
    prompt.mockReturnValueOnce(response.promise)
    list.mockRejectedValueOnce(denied).mockResolvedValueOnce([file('new.md')])
    const { result, roots: [first, second] } = mount(a, b)
    await waitFor(() => expect(prompt).toHaveBeenCalledTimes(1))
    act(() => result.current.removeWorkspace(second.id))
    await waitFor(() => expect(result.current.workspaceTrees[first.id]?.nodes[0]?.name).toBe('new.md'))
    await act(async () => { response.resolve(a) })
    expect(list).toHaveBeenCalledTimes(2)
    expect(result.current.workspaceTrees[second.id]).toBeUndefined()
  })

  it('does not publish partial nodes when joining a visible path fails', async () => {
    list.mockResolvedValueOnce([file('a.md'), file('b.md')])
    join.mockResolvedValueOnce(a + '/a.md').mockRejectedValueOnce(new Error('join failed'))
    const { result, roots: [root] } = mount(a)
    await waitFor(() => expect(result.current.workspaceTrees[root.id]?.loading).toBe(false))
    expect(result.current.workspaceTrees[root.id]).toMatchObject({ nodes: [], error: 'join failed' })
    expect(prompt).not.toHaveBeenCalled()
  })

  it('preserves current permission recovery and rejects cancellation without another retry', async () => {
    list.mockRejectedValueOnce(denied).mockResolvedValueOnce([file('ok.md')]).mockRejectedValueOnce(denied)
    prompt.mockResolvedValueOnce('D:\\Notes')
    const { result, roots: [root] } = mount(a)
    await waitFor(() => expect(result.current.workspaceTrees[root.id]?.nodes[0]?.name).toBe('ok.md'))
    await act(async () => { await result.current.refreshWorkspaceRoot(root.id) })
    expect(result.current.workspaceTrees[root.id].error).toContain('重新授权已取消')
    expect(prompt).toHaveBeenCalledTimes(2)
    expect(authorize).toHaveBeenCalledTimes(1)
    expect(list).toHaveBeenCalledTimes(3)
  })

  it('uses browser handles without native calls and keeps filtered handles registered', async () => {
    vi.unstubAllGlobals()
    vi.stubGlobal('showDirectoryPicker', vi.fn())
    const handle = (name: string) => ({ kind: 'file' as const, name, getFile: async () => new File([], name) })
    const folder = registerBrowserDirectoryHandle({
      kind: 'directory', name: 'Notes', getFileHandle: vi.fn(), getDirectoryHandle: vi.fn(), removeEntry: vi.fn(),
      async *entries() {
        for (const name of ['笔记.MD', 'hidden.txt']) yield [name, handle(name)] as [string, ReturnType<typeof handle>]
      },
    })
    const { result, roots: [root] } = mount(folder.path)
    await waitFor(() => expect(result.current.workspaceTrees[root.id]?.loading).toBe(false))
    expect(result.current.workspaceTrees[root.id]).toMatchObject({ nodes: [{ path: root.path + '/笔记.MD' }], hiddenCount: 1 })
    expect(await browserFileExists(root.path + '/hidden.txt')).toBe(true)
    expect(join).not.toHaveBeenCalled()
    expect(list).not.toHaveBeenCalled()
  })
})
