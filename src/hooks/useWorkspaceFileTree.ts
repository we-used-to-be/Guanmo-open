import { useCallback, useEffect, useRef, useState } from 'react'
import { isTauri, joinPath } from '@/hooks/useTauri'
import { listDirectory } from '@/services/fileSystem'
import { isWorkspaceDisplayFile, shouldSkipWorkspaceDirectory, type FileNode } from '@/services/fileTree'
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
  const activeLoads = useRef(new Map<string, AbortController>())
  const loadLifetime = useRef(0)
  const loads = activeLoads.current
  useEffect(() => () => {
    loadLifetime.current += 1
    for (const load of loads.values()) load.abort()
    loads.clear()
  }, [loads])

  const readDirRecursive = useCallback(async (dirPath: string, depth: number): Promise<{ nodes: FileNode[]; hidden: number }> => {
    if (depth > 5) return { nodes: [], hidden: 0 }
    const entries = await listDirectory(dirPath, isTauri())
    const nodes: FileNode[] = []
    let hidden = 0
    for (const entry of entries) {
      const fullPath = await joinPath(dirPath, entry.name)
      if (entry.isDirectory) {
        if (shouldSkipWorkspaceDirectory(entry.name)) {
          hidden++
          continue
        }
        const { nodes: children, hidden: childHidden } = await readDirRecursive(fullPath, depth + 1)
        nodes.push({ name: entry.name, path: fullPath, type: 'directory', children })
        hidden += childHidden
      } else if (isWorkspaceDisplayFile(entry.name)) {
        const ext = entry.name.includes('.') ? entry.name.split('.').pop()?.toLowerCase() : undefined
        nodes.push({ name: entry.name, path: fullPath, type: 'file', extension: ext, ...(entry.fileIdentity ? { fileIdentity: entry.fileIdentity } : {}) })
      } else {
        hidden++
      }
    }
    nodes.sort((a, b) => {
      if (a.type === 'directory' && b.type !== 'directory') return -1
      if (a.type !== 'directory' && b.type === 'directory') return 1
      return a.name.localeCompare(b.name)
    })
    return { nodes, hidden }
  }, [])

  const loadWorkspaceRoot = useCallback(async (root: WorkspaceRoot, recoverRenames = false, previousNodes?: FileNode[]) => {
    activeLoads.current.get(root.id)?.abort()
    const load = new AbortController()
    activeLoads.current.set(root.id, load)
    const isCurrent = () => !load.signal.aborted && useAppStore.getState().workspaceRoots.some((item) => item.id === root.id && normalizeWorkspacePath(item.path) === normalizeWorkspacePath(root.path))
    setWorkspaceTrees((current) => ({
      ...current,
      [root.id]: { ...(normalizeWorkspacePath(current[root.id]?.path) === normalizeWorkspacePath(root.path) ? current[root.id] : EMPTY_TREE), path: root.path, loading: true, error: null },
    }))
    try {
      const { nodes, hidden } = await recoverRememberedWorkspace(
        root.path,
        () => readDirRecursive(root.path, 0)
      )
      if (!isCurrent()) return
      setWorkspaceTrees((current) => ({
        ...current,
        [root.id]: { nodes, hiddenCount: hidden, loading: false, error: null, path: root.path },
      }))
      if (isTauri()) {
        const rememberAndRelink = async () => {
          const key = `${root.id}:${normalizeWorkspacePath(root.path)}`
          try {
            if (recoverRenames || !checkedRestartRoots.has(key)) {
              const before = readWorkspaceRenameSnapshot(root) ?? previousNodes
              if (before) {
                if (!await waitForRelinkDatabase(load.signal) || !isCurrent()) return
                const { relinkWorkspaceRenames } = await import('@/services/workspaceRenameRelink')
                if (!isCurrent()) return
                await relinkWorkspaceRenames(root.path, before, nodes, isCurrent)
              }
            }
            if (isCurrent()) {
              checkedRestartRoots.add(key)
              rememberWorkspaceRenameSnapshot(root, nodes)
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

  const refreshWorkspaceRoot = useCallback(async (id: string, recoverRenames = false) => {
    const root = useAppStore.getState().workspaceRoots.find((item) => item.id === id)
    if (!root) return
    const previous = workspaceTrees[id]
    const previousNodes = previous && !previous.error && normalizeWorkspacePath(previous.path) === normalizeWorkspacePath(root.path)
      ? previous.nodes : undefined
    await loadWorkspaceRoot(root, recoverRenames, previousNodes)
  }, [loadWorkspaceRoot, workspaceTrees])

  const loadWorkspaceRoots = useCallback(async (roots: WorkspaceRoot[]) => {
    const lifetime = loadLifetime.current
    for (const root of roots) {
      if (loadLifetime.current !== lifetime) return
      await loadWorkspaceRoot(root)
    }
  }, [loadWorkspaceRoot])

  const refreshAllWorkspaces = useCallback(async () => {
    const roots = useAppStore.getState().workspaceRoots
    await loadWorkspaceRoots(roots)
  }, [loadWorkspaceRoots])

  const removeWorkspace = useCallback((id: string) => {
    removeWorkspaceRoot(id)
    activeLoads.current.get(id)?.abort()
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
    setWorkspaceTrees((current) => Object.fromEntries(
      Object.entries(current).filter(([id]) => rootIds.has(id))
    ))
    void loadWorkspaceRoots(workspaceRoots)
  }, [loadWorkspaceRoots, workspaceRoots])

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
