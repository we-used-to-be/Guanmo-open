import { useCallback, useEffect, useRef, useState } from 'react'
import { isTauri, joinPath } from '@/hooks/useTauri'
import { listDirectory } from '@/services/fileSystem'
import { isWorkspaceDisplayFile, shouldSkipWorkspaceDirectory, sortNodes, type FileNode } from '@/services/fileTree'
import { recoverRememberedWorkspace } from '@/services/persistedFileAccess'
import { useAppStore, type WorkspaceRoot } from '@/stores/appStore'
import { normalizeWorkspacePath } from '@/services/workspaceIdentity'
import { forgetWorkspaceRenameSnapshot, readWorkspaceRenameSnapshot, rememberWorkspaceRenameSnapshot } from '@/services/workspaceRenameSnapshot'

export interface WorkspaceTreeState {
  nodes: FileNode[]
  hiddenCount: number
  loading: boolean
  error: string | null
  path?: string
}

const EMPTY_TREE: WorkspaceTreeState = {
  nodes: [],
  hiddenCount: 0,
  loading: false,
  error: null,
}

interface WorkspaceLoad {
  controller: AbortController
  path: string
  pendingRename?: { before: FileNode[] | undefined }
}

function reuseUnchangedNodes(next: FileNode[], previous?: FileNode[]): FileNode[] {
  if (!previous) return next
  const byPath = new Map(previous.map((node) => [node.path, node]))
  const result = next.map((node) => {
    const old = byPath.get(node.path)
    if (!old) return node
    const children = node.children ? reuseUnchangedNodes(node.children, old.children) : undefined
    if (node.name === old.name && node.type === old.type && node.extension === old.extension &&
        node.fileIdentity === old.fileIdentity && children === old.children) return old
    return node.children ? { ...node, children } : node
  })
  return result.length === previous.length && result.every((node, index) => node === previous[index]) ? previous : result
}

const checkedRestartRoots = new Set<string>()

async function waitForRelinkDatabase(signal: AbortSignal): Promise<boolean> {
  const { getDatabaseRuntimeState, subscribeDatabaseRuntimeState } = await import('@/services/database/db')
  if (signal.aborted) return false
  return new Promise((resolve) => {
    const finish = (ready: boolean) => {
      unsubscribe()
      signal.removeEventListener('abort', cancel)
      resolve(ready)
    }
    const cancel = () => finish(false)
    const handleStatus = ({ status }: ReturnType<typeof getDatabaseRuntimeState>) => {
      if (status === 'ready' || status === 'error') finish(status === 'ready')
    }
    const unsubscribe = subscribeDatabaseRuntimeState(handleStatus)
    signal.addEventListener('abort', cancel, { once: true })
    handleStatus(getDatabaseRuntimeState())
  })
}

export function useWorkspaceFileTree() {
  const workspaceRoots = useAppStore((state) => state.workspaceRoots)
  const addWorkspaceRoot = useAppStore((state) => state.addWorkspaceRoot)
  const removeWorkspaceRoot = useAppStore((state) => state.removeWorkspaceRoot)
  const [workspaceTrees, setWorkspaceTrees] = useState<Record<string, WorkspaceTreeState>>({})
  const activeLoads = useRef(new Map<string, WorkspaceLoad>())
  const loads = activeLoads.current
  const mounted = useRef(false)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      for (const load of loads.values()) load.controller.abort()
      loads.clear()
    }
  }, [loads])

  const readDirRecursive = useCallback(async (
    dirPath: string, depth: number, checkCurrent: () => void
  ): Promise<{ nodes: FileNode[]; hidden: number }> => {
    checkCurrent()
    if (depth > 5) return { nodes: [], hidden: 0 }
    const desktop = isTauri()
    const entries = await listDirectory(dirPath, desktop, desktop)
    checkCurrent()
    const nodes: FileNode[] = []
    let hidden = 0
    for (const entry of entries) {
      if (entry.isDirectory ? shouldSkipWorkspaceDirectory(entry.name) : !isWorkspaceDisplayFile(entry.name)) {
        hidden++
        continue
      }
      const fullPath = entry.childPrefix ? entry.childPrefix + entry.name : await joinPath(dirPath, entry.name)
      checkCurrent()
      if (entry.isDirectory) {
        const { nodes: children, hidden: childHidden } = await readDirRecursive(fullPath, depth + 1, checkCurrent)
        checkCurrent()
        nodes.push({ name: entry.name, path: fullPath, type: 'directory', children })
        hidden += childHidden
      } else {
        const ext = entry.name.includes('.') ? entry.name.split('.').pop()?.toLowerCase() : undefined
        nodes.push({ name: entry.name, path: fullPath, type: 'file', extension: ext, ...(entry.fileIdentity ? { fileIdentity: entry.fileIdentity } : {}) })
      }
    }
    return { nodes: sortNodes(nodes), hidden }
  }, [])

  // 批量刷新先为每个根预留位置，避免旧队列稍后反过来取消较新的单根刷新。
  const reserveLoad = useCallback((root: WorkspaceRoot, batch?: WorkspaceRoot[]) => {
    if (!mounted.current) return
    const path = normalizeWorkspacePath(root.path)
    const roots = useAppStore.getState().workspaceRoots
    const registered = (items: WorkspaceRoot[]) =>
      items.some((item) => item.id === root.id && normalizeWorkspacePath(item.path) === path)
    if (batch ? batch !== roots : !registered(roots)) return
    const previous = loads.get(root.id)
    previous?.controller.abort()
    // 可以替换扫描，但同一根尚未完成的显式改名核对必须跟随最新请求。
    const load: WorkspaceLoad = {
      controller: new AbortController(),
      path,
      pendingRename: previous?.path === path ? previous.pendingRename : undefined,
    }
    loads.set(root.id, load)
    const isCurrent = () => {
      if (load.controller.signal.aborted || loads.get(root.id) !== load) return false
      const current = useAppStore.getState().workspaceRoots
      return current === roots || registered(current)
    }
    return { root, load, isCurrent }
  }, [loads])

  const runLoad = useCallback(async (
    request: ReturnType<typeof reserveLoad>, recoverRenames = false, previousNodes?: FileNode[]
  ) => {
    if (!request?.isCurrent()) return
    const { root, load, isCurrent } = request
    if (recoverRenames && isTauri() && !load.pendingRename) {
      load.pendingRename = { before: readWorkspaceRenameSnapshot(root) ?? previousNodes }
    }
    const checkCurrent = () => {
      if (!isCurrent()) throw new DOMException('Workspace load cancelled', 'AbortError')
    }
    setWorkspaceTrees((current) => ({
      ...current,
      [root.id]: { ...(normalizeWorkspacePath(current[root.id]?.path) === normalizeWorkspacePath(root.path) ? current[root.id] : EMPTY_TREE), path: root.path, loading: true, error: null },
    }))
    try {
      const { nodes, hidden } = await recoverRememberedWorkspace(root.path, async () => {
        try {
          return await readDirRecursive(root.path, 0, checkCurrent)
        } catch (error) {
          // 旧任务迟到的授权错误不能再触发重新授权。
          checkCurrent()
          throw error
        }
      })
      if (!isCurrent()) return
      setWorkspaceTrees((current) => ({
        ...current,
        [root.id]: { nodes: reuseUnchangedNodes(nodes, current[root.id]?.nodes), hiddenCount: hidden, loading: false, error: null, path: root.path },
      }))
      if (isTauri()) {
        const rememberAndRelink = async () => {
          const key = `${root.id}:${normalizeWorkspacePath(root.path)}`
          try {
            if (load.pendingRename || !checkedRestartRoots.has(key)) {
              const before = load.pendingRename
                ? load.pendingRename.before
                : readWorkspaceRenameSnapshot(root) ?? previousNodes
              if (before) {
                if (!await waitForRelinkDatabase(load.controller.signal) || !isCurrent()) return
                const { relinkWorkspaceRenames } = await import('@/services/workspaceRenameRelink')
                if (!isCurrent()) return
                await relinkWorkspaceRenames(root.path, before, nodes, isCurrent)
              }
            }
            if (isCurrent()) {
              checkedRestartRoots.add(key)
              rememberWorkspaceRenameSnapshot(root, nodes)
              load.pendingRename = undefined
            }
          } catch {
            // 保留上次成功快照以便下次核对，目录载入结果仍可使用。
          }
        }
        if (recoverRenames) await rememberAndRelink()
        else void rememberAndRelink()
      }
    } catch (error) {
      if (!isCurrent()) return
      const message = error instanceof Error ? error.message : String(error)
      setWorkspaceTrees((current) => ({
        ...current,
        [root.id]: { ...(current[root.id] ?? EMPTY_TREE), loading: false, error: message || '工作区加载失败' },
      }))
    }
  }, [readDirRecursive])

  const loadWorkspaceRoot = useCallback((root: WorkspaceRoot, recoverRenames = false, previousNodes?: FileNode[]) =>
    runLoad(reserveLoad(root), recoverRenames, previousNodes), [reserveLoad, runLoad])

  const refreshWorkspaceRoot = useCallback(async (id: string, recoverRenames = false) => {
    const root = useAppStore.getState().workspaceRoots.find((item) => item.id === id)
    if (!root) return
    const previous = workspaceTrees[id]
    const previousNodes = previous && !previous.error && normalizeWorkspacePath(previous.path) === normalizeWorkspacePath(root.path)
      ? previous.nodes : undefined
    await loadWorkspaceRoot(root, recoverRenames, previousNodes)
  }, [loadWorkspaceRoot, workspaceTrees])

  const loadWorkspaceRoots = useCallback(async (roots: WorkspaceRoot[]) => {
    const queue = roots.map((root) => reserveLoad(root, roots))
    for (const request of queue) {
      if (request && !request.load.controller.signal.aborted) await runLoad(request)
    }
  }, [reserveLoad, runLoad])

  const refreshAllWorkspaces = useCallback(async () => {
    const roots = useAppStore.getState().workspaceRoots
    await loadWorkspaceRoots(roots)
  }, [loadWorkspaceRoots])

  const removeWorkspace = useCallback((id: string) => {
    removeWorkspaceRoot(id)
    activeLoads.current.get(id)?.controller.abort()
    activeLoads.current.delete(id)
    if (isTauri()) forgetWorkspaceRenameSnapshot(id)
    setWorkspaceTrees((current) => {
      const next = { ...current }
      delete next[id]
      return next
    })
  }, [removeWorkspaceRoot])

  useEffect(() => {
    const rootIds = new Set(workspaceRoots.map((root) => root.id))
    for (const [id, load] of loads) {
      if (rootIds.has(id)) continue
      load.controller.abort()
      loads.delete(id)
    }
    setWorkspaceTrees((current) => Object.fromEntries(
      Object.entries(current).filter(([id]) => rootIds.has(id))
    ))
    void loadWorkspaceRoots(workspaceRoots)
  }, [loadWorkspaceRoots, loads, workspaceRoots])

  useEffect(() => {
    const handler = () => { void refreshAllWorkspaces() }
    window.addEventListener('guanmo:workspace-refresh', handler)
    return () => window.removeEventListener('guanmo:workspace-refresh', handler)
  }, [refreshAllWorkspaces])

  return {
    workspaceRoots,
    workspaceTrees,
    addWorkspaceRoot,
    removeWorkspace,
    loadWorkspaceRoot,
    refreshWorkspaceRoot,
    refreshAllWorkspaces,
  }
}
