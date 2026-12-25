import { modalExitDelay, useModalFocus } from '@/hooks/useModalFocus'
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { AnimatePresence, motion, useReducedMotion } from 'motion/react'
import { createPortal } from 'react-dom'
import { ArrowRight, FolderX, Link2 } from 'lucide-react'
import { Button } from 'animal-island-ui'
import { FileTree } from '@/components/file-tree/FileTree'
import { isTauri } from '@/hooks/useTauri'
import { useWorkspaceFileTree } from '@/hooks/useWorkspaceFileTree'
import { pickDirectory } from '@/services/fileSystem'
import { getDatabaseRuntimeState, subscribeDatabaseRuntimeState } from '@/services/databaseRuntime'
import { indexWorkspaceDocuments } from '@/services/workspaceIndex'
import { toast } from '@/services/toast'
import { getRuntimeCapabilities } from '@/services/runtimeCapabilities'
import type { FileNode } from '@/services/fileTree'
import { normalizeWorkspacePath, workspacePathsOverlap } from '@/services/workspaceIdentity'
import type { WorkspaceRelinkFile } from '@/services/readingArtifactCenter'
import { useAppStore } from '@/stores/appStore'
import { isSameFilePath } from '@/services/pathIdentity'
import { TreeCollapse } from './TreeCollapse'

interface WorkspaceRootsProps {
  onOpenFile: (path: string) => void
}

function canRecoverFile(file: WorkspaceRelinkFile): boolean {
  return !file.error && file.groups.some((group) => group.locations.some((entry) => entry.anchor))
}

function recoverableFilePaths(files: WorkspaceRelinkFile[]): string[] {
  return files.filter(canRecoverFile).map((file) => file.relativePath)
}

async function reviewWorkspaceRelink(
  { id, oldPath, newPath, rootReplaced }: { id: string; oldPath: string; newPath: string; rootReplaced: boolean },
  cancelled: () => boolean,
): Promise<WorkspaceRelinkFile[]> {
  const { prepareWorkspaceRelink } = await import('@/services/readingArtifactCenter')
  const files = await prepareWorkspaceRelink(oldPath, newPath, cancelled)
  if (rootReplaced && !files.some(canRecoverFile)) {
    const { saveWorkspaceRelinkCheckpoint } = await import('@/services/workspaceRelinkCheckpoint')
    const recovery = useAppStore.getState().workspaceRelinkRecovery[id]
    if (!cancelled() && recovery?.oldPath === oldPath && recovery.newPath === newPath) {
      await saveWorkspaceRelinkCheckpoint(id, { oldPath, newPath, pending: false })
      if (useAppStore.getState().workspaceRelinkRecovery[id] === recovery) {
        useAppStore.getState().setWorkspaceRelinkRecovery(id, null)
      }
    }
  }
  return files
}

interface WorkspaceSearchResult {
  name: string
  path: string
  rootName: string
  directory: string
}

function collectWorkspaceFiles(
  nodes: FileNode[],
  rootName: string,
  directories: string[] = [],
): WorkspaceSearchResult[] {
  return nodes.flatMap((node) => {
    if (node.type === 'directory') {
      return collectWorkspaceFiles(node.children ?? [], rootName, [...directories, node.name])
    }
    return [{
      name: node.name,
      path: node.path,
      rootName,
      directory: directories.join(' / '),
    }]
  })
}

function SearchIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="11" cy="11" r="7" />
      <path d="m20 20-4-4" />
    </svg>
  )
}

function CloseIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
      <path d="m6 6 12 12M18 6 6 18" />
    </svg>
  )
}

function PlusIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
      <path d="M12 5v14M5 12h14" />
    </svg>
  )
}

export function WorkspaceRoots({ onOpenFile }: WorkspaceRootsProps) {
  const { status: databaseStatus } = useSyncExternalStore(subscribeDatabaseRuntimeState, getDatabaseRuntimeState)
  const workspaceRelinkRecovery = useAppStore((state) => state.workspaceRelinkRecovery)
  const {
    workspaceRoots,
    workspaceTrees,
    addWorkspaceRoot,
    removeWorkspace,
    refreshWorkspaceRoot,
  } = useWorkspaceFileTree()
  const [collapsedRootIds, setCollapsedRootIds] = useState<Set<string>>(() => new Set())
  const [workingRootId, setWorkingRootId] = useState<string | null>(null)
  const [rootSummaries, setRootSummaries] = useState<Record<string, string>>({})
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [debouncedQuery, setDebouncedQuery] = useState('')
  const [searchPanelHeight, setSearchPanelHeight] = useState<number | null>(null)
  const [relocation, setRelocation] = useState<{ id: string; oldPath: string; newPath: string; files: WorkspaceRelinkFile[]; selected: string[]; busy: boolean; committing?: boolean; rootReplaced: boolean; error?: string } | null>(null)
  const relocationSequence = useRef(0)
  const relocationDialogRef = useRef<HTMLDivElement>(null)
  const relocationTimer = useRef<number>()
  const [relocationClosing, setRelocationClosing] = useState(false)
  const closeRelocation = useCallback((force = false) => {
    if ((!force && relocation?.committing) || relocationTimer.current !== undefined) return
    relocationSequence.current += 1
    const finish = () => {
      relocationTimer.current = undefined
      setRelocation(null)
      setRelocationClosing(false)
    }
    const delay = modalExitDelay()
    if (!delay) { finish(); return }
    setRelocationClosing(true)
    relocationTimer.current = window.setTimeout(finish, delay)
  }, [relocation?.committing])
  useModalFocus(Boolean(relocation), relocationDialogRef, () => closeRelocation(), relocationClosing)
  const confirmingRelocation = useRef(false)
  const panelRef = useRef<HTMLDivElement>(null)
  const reducedMotion = useReducedMotion() ?? false
  const browserFileSystem = getRuntimeCapabilities().browserFileSystem

  useEffect(() => () => { relocationSequence.current += 1; window.clearTimeout(relocationTimer.current) }, [])
  useEffect(() => {
    if (!isTauri() || databaseStatus !== 'ready') return
    void import('@/services/workspaceRelinkCheckpoint').then(({ restoreWorkspaceRelinkCheckpoints }) =>
      restoreWorkspaceRelinkCheckpoints(),
    ).catch((error: unknown) => console.warn('[Workspace] Could not restore relocation:', error))
  }, [databaseStatus])
  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedQuery(searchQuery), 250)
    return () => window.clearTimeout(timer)
  }, [searchQuery])

  const workspaceFiles = useMemo(() => (
    workspaceRoots.flatMap((root) => collectWorkspaceFiles(normalizeWorkspacePath(workspaceTrees[root.id]?.path) === normalizeWorkspacePath(root.path) ? workspaceTrees[root.id]?.nodes ?? [] : [], root.name))
  ), [workspaceRoots, workspaceTrees])

  const searchResults = useMemo(() => {
    const query = debouncedQuery.trim().toLocaleLowerCase()
    if (!query) return []
    return workspaceFiles.filter((file) => file.name.toLocaleLowerCase().includes(query))
  }, [debouncedQuery, workspaceFiles])

  const workspaceLoading = workspaceRoots.some((root) => {
    const tree = workspaceTrees[root.id]
    return !tree || (tree.loading && !tree.nodes.length)
  })
  const workspaceHasError = workspaceRoots.some((root) => Boolean(workspaceTrees[root.id]?.error))

  const openSearch = useCallback(() => {
    if (searchOpen) return
    const measuredHeight = panelRef.current?.getBoundingClientRect().height ?? 0
    setSearchPanelHeight(measuredHeight > 0 ? measuredHeight : null)
    setSearchOpen(true)
  }, [searchOpen])

  const closeSearch = useCallback(() => {
    setSearchOpen(false)
    setSearchQuery('')
    setDebouncedQuery('')
  }, [])

  const handleAddWorkspace = useCallback(async () => {
    if (!isTauri() && !getRuntimeCapabilities().browserFileSystem) {
      toast.error('当前浏览器不支持目录工作区，请使用 Chrome 或 Edge')
      return
    }
    try {
      const path = await pickDirectory()
      if (!path) return
      if (!addWorkspaceRoot(path)) {
        toast.error('该文件夹已在工作区中')
        return
      }
      toast.success('已添加工作区')
    } catch (error) {
      console.error('Add workspace failed:', error)
      toast.error('添加工作区失败')
    }
  }, [addWorkspaceRoot])

  const setSummary = useCallback((rootId: string, summary: string | null) => {
    setRootSummaries((current) => {
      if (summary === null) {
        const next = { ...current }
        delete next[rootId]
        return next
      }
      return { ...current, [rootId]: summary }
    })
  }, [])

  const handleIndex = useCallback(async (rootId: string, rootPath: string) => {
    if (!getRuntimeCapabilities().database) {
      toast.error('网页版不提供知识库索引')
      return
    }
    if (workingRootId) return
    setWorkingRootId(rootId)
    setSummary(rootId, null)
    try {
      const result = await indexWorkspaceDocuments(rootPath)
      let summary = `已索引 ${result.indexed}`
      if (result.failed > 0) summary += `，失败 ${result.failed}`
      if (result.errors.length > 0) summary += `\n${result.errors.join('\n')}`
      setSummary(rootId, summary)
    } catch (error) {
      setSummary(rootId, error instanceof Error ? error.message : '索引失败')
    } finally {
      setWorkingRootId(null)
    }
  }, [setSummary, workingRootId])

  const handleRemove = useCallback((rootId: string) => {
    removeWorkspace(rootId)
    setSummary(rootId, null)
    toast.success('已移除工作区，本地文件未删除')
  }, [removeWorkspace, setSummary])

  const refreshWorkspaceRootRef = useRef(refreshWorkspaceRoot)
  refreshWorkspaceRootRef.current = refreshWorkspaceRoot
  const workspaceActions = useMemo(() => new Map(workspaceRoots.map((root) => [root.id, {
    refresh: (recoverRenames?: boolean) => { void refreshWorkspaceRootRef.current(root.id, recoverRenames) },
    close: () => handleRemove(root.id),
  }])), [workspaceRoots, handleRemove])

  const beginRelocation = useCallback(async (id: string, oldPath: string) => {
    const sequence = ++relocationSequence.current
    try {
      const newPath = await pickDirectory()
      if (!newPath || sequence !== relocationSequence.current) return
      setRelocation({ id, oldPath, newPath, files: [], selected: [], busy: true, rootReplaced: false })
      const { prepareWorkspaceRelink } = await import('@/services/readingArtifactCenter')
      const files = await prepareWorkspaceRelink(oldPath, newPath, () => sequence !== relocationSequence.current)
      if (sequence === relocationSequence.current) setRelocation((current) => current ? { ...current, files, selected: recoverableFilePaths(files), busy: false } : current)
    } catch (error) {
      if (sequence === relocationSequence.current) setRelocation((current) => current ? { ...current, busy: false, error: error instanceof Error ? error.message : String(error) } : current)
    }
  }, [])

  const confirmRelocation = useCallback(async () => {
    if (!relocation || relocation.busy || relocation.error || confirmingRelocation.current) return
    const files = relocation.files.filter((file) => canRecoverFile(file) && relocation.selected.includes(file.relativePath))
    if (relocation.rootReplaced && files.length === 0) return
    confirmingRelocation.current = true
    setRelocation((current) => current ? { ...current, busy: true, committing: true, error: undefined } : current)
    const { id, oldPath, newPath } = relocation
    let rootReplaced = relocation.rootReplaced
    let committed = false
    try {
      const [{ commitWorkspaceRelink }, { useReadingMarksStore }, { useReadingArtifactsStore }, { useEditorStore }, checkpoint] = await Promise.all([
        import('@/services/readingArtifactCenter'), import('@/stores/readingMarksStore'), import('@/stores/readingArtifactsStore'),
        import('@/stores/editorStore'), import('@/services/workspaceRelinkCheckpoint'),
      ])
      await checkpoint.restoreWorkspaceRelinkCheckpoints()
      const { workspaceRoots, replaceWorkspaceRoot } = useAppStore.getState()
      const currentRoot = workspaceRoots.find((root) => root.id === id)
      if (!currentRoot || normalizeWorkspacePath(currentRoot.path) !== normalizeWorkspacePath(rootReplaced ? newPath : oldPath)) {
        throw new Error('工作区已变化，请重新选择')
      }
      if (!rootReplaced && workspaceRoots.some((root) => root.id !== id && workspacePathsOverlap(root.path, newPath))) {
        throw new Error('新位置与其他工作区重叠')
      }
      const checkDraft = () => {
        const dirty = useEditorStore.getState().tabs.some((tab) => tab.modified && files.some((file) => file.groups.some((group) => group.locations.some((entry) => isSameFilePath(tab.filePath, entry.candidate.displayPath)))))
        if (dirty) throw new Error('候选文件有未保存草稿，请先处理草稿')
      }
      checkDraft()
      await checkpoint.saveWorkspaceRelinkCheckpoint(id, { oldPath, newPath, pending: true })
      if (!rootReplaced && !replaceWorkspaceRoot(id, oldPath, newPath)) throw new Error('工作区已变化，请重新选择')
      rootReplaced = true
      setRelocation((current) => current ? { ...current, rootReplaced: true } : current)
      checkDraft()
      const updated = await commitWorkspaceRelink(oldPath, newPath, files)
      committed = true
      for (const entry of updated) {
        if (entry.result.kind === 'mark') useReadingMarksStore.getState().applyRelink(entry.oldPath, entry.result.mark)
        else useReadingArtifactsStore.getState().applyRelink(entry.result.artifact)
      }
      const complete = relocation.files.every((file) => !canRecoverFile(file) || relocation.selected.includes(file.relativePath))
      if (complete) {
        await checkpoint.saveWorkspaceRelinkCheckpoint(id, { oldPath, newPath, pending: false })
        useAppStore.getState().setWorkspaceRelinkRecovery(id, null)
      }
      closeRelocation(true)
      toast.success(complete ? '工作区位置已更新' : '工作区已更新，未恢复的成果可继续核对')
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const prefix = committed ? '成果已更新，恢复记录未清除：' : rootReplaced ? '工作区已切换，成果未更新：' : ''
      setRelocation((current) => current ? { ...current, busy: false, committing: false, error: `${prefix}${message}。可重新核对后重试。` } : current)
    } finally {
      confirmingRelocation.current = false
    }
  }, [relocation, closeRelocation])

  const recheckRelocation = useCallback(async () => {
    if (!relocation || relocation.busy) return
    const sequence = ++relocationSequence.current
    setRelocation((current) => current ? { ...current, busy: true, error: undefined, selected: [] } : current)
    try {
      const files = await reviewWorkspaceRelink(relocation, () => sequence !== relocationSequence.current)
      const selected = recoverableFilePaths(files).filter((path) => relocation.selected.includes(path))
      if (sequence === relocationSequence.current) setRelocation((current) => current ? { ...current, files, selected, busy: false } : current)
    } catch (error) {
      if (sequence === relocationSequence.current) setRelocation((current) => current ? { ...current, busy: false, error: error instanceof Error ? error.message : String(error) } : current)
    }
  }, [relocation])

  const resumeRelocation = useCallback(async (id: string, oldPath: string, newPath: string) => {
    const sequence = ++relocationSequence.current
    setRelocation({ id, oldPath, newPath, files: [], selected: [], busy: true, rootReplaced: true })
    try {
      const files = await reviewWorkspaceRelink({ id, oldPath, newPath, rootReplaced: true }, () => sequence !== relocationSequence.current)
      if (sequence === relocationSequence.current) setRelocation((current) => current ? { ...current, files, selected: recoverableFilePaths(files), busy: false } : current)
    } catch (error) {
      if (sequence === relocationSequence.current) setRelocation((current) => current ? { ...current, busy: false, error: error instanceof Error ? error.message : String(error) } : current)
    }
  }, [])

  return (
    <div
      ref={panelRef}
      className="relative overflow-hidden"
      style={searchPanelHeight !== null ? { height: searchPanelHeight } : undefined}
    >
      <AnimatePresence
        initial={false}
        mode="sync"
        onExitComplete={() => {
          if (!searchOpen) setSearchPanelHeight(null)
        }}
      >
        {searchOpen ? (
          <motion.div
            key="workspace-search"
            className="absolute inset-0 flex min-h-0 flex-col bg-gm-surface"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={reducedMotion ? { duration: 0 } : { duration: 0.18, ease: 'easeOut' }}
          >
            <div className="flex h-6 items-center gap-0.5 px-1">
              <div className="flex h-6 min-w-0 flex-1 items-center rounded-md border border-gm-border bg-gm-canvas px-2">
                <input
                  autoFocus
                  type="text"
                  role="searchbox"
                  value={searchQuery}
                  onChange={(event) => setSearchQuery(event.target.value)}
                  placeholder="搜索工作区文件"
                  aria-label="搜索工作区文件"
                  className="h-full min-w-0 flex-1 bg-transparent py-0 text-caption text-gm-text !outline-none placeholder:text-gm-text-disabled"
                />
              </div>
              <span
                aria-hidden="true"
                className="flex h-6 w-6 shrink-0 items-center justify-center text-gm-text-tertiary"
              >
                <SearchIcon />
              </span>
              <button
                type="button"
                aria-label="退出搜索"
                title="退出搜索"
                onClick={closeSearch}
                className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-gm-text-tertiary transition-colors hover:bg-gm-surface-hover/70 hover:text-gm-text focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-gm-primary/40"
              >
                <CloseIcon />
              </button>
            </div>
            <div className="mt-2 min-h-0 flex-1 overflow-y-auto px-1">
              {!debouncedQuery.trim() ? (
                <div className="py-6 text-center text-caption text-gm-text-tertiary">输入文件名以搜索工作区</div>
              ) : workspaceLoading ? (
                <div className="py-6 text-center text-caption text-gm-text-tertiary">正在读取工作区…</div>
              ) : searchResults.length === 0 && workspaceHasError ? (
                <div className="py-6 text-center text-caption text-gm-text-tertiary">部分工作区读取失败，结果可能不完整</div>
              ) : searchResults.length === 0 ? (
                <div className="py-6 text-center text-caption text-gm-text-tertiary">未找到匹配文件</div>
              ) : (
                <div className="space-y-0.5">
                  {searchResults.map((result) => (
                    <button
                      key={result.path}
                      type="button"
                      onClick={() => onOpenFile(result.path)}
                      className="flex w-full min-w-0 flex-col rounded-md px-2 py-1.5 text-left hover:bg-gm-surface-hover"
                    >
                      <span className="truncate text-caption text-gm-text">{result.name}</span>
                      <span className="truncate text-micro text-gm-text-tertiary">
                        {result.rootName}{result.directory ? ` / ${result.directory}` : ''}
                      </span>
                    </button>
                  ))}
                </div>
              )}
              {workspaceHasError && (searchResults.length > 0 || !debouncedQuery.trim()) && (
                <p className="px-2 py-2 text-center text-micro text-gm-text-disabled">部分工作区读取失败，结果可能不完整</p>
              )}
            </div>
          </motion.div>
        ) : (
          <motion.div
            key="workspace-content"
            className="space-y-2"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={reducedMotion ? { duration: 0 } : { duration: 0.18, ease: 'easeOut' }}
          >
            <div className="flex h-6 items-center justify-between gap-2 px-1">
              <div className="flex min-w-0 items-center gap-0.5">
                <span className="text-micro text-gm-text-tertiary">{workspaceRoots.length} 个文件夹</span>
              </div>
              <div className="flex items-center gap-0.5">
                <button
                  type="button"
                  aria-label="搜索工作区"
                  title="搜索工作区"
                  onClick={openSearch}
                  className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-gm-text-tertiary transition-colors hover:bg-gm-surface-hover/70 hover:text-gm-text focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-gm-primary/40"
                >
                  <SearchIcon />
                </button>
                <button
                  type="button"
                  aria-label="添加文件夹"
                  title={!isTauri() && !browserFileSystem ? '当前浏览器不支持目录工作区' : '添加文件夹'}
                  onClick={handleAddWorkspace}
                  disabled={!isTauri() && !browserFileSystem}
                  className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-gm-text-tertiary transition-colors hover:bg-gm-surface-hover/70 hover:text-gm-text focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-gm-primary/40 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <PlusIcon />
                </button>
              </div>
            </div>
            {workspaceRoots.length === 0 ? (
              <div className="text-caption text-gm-text-tertiary text-center py-4">
                <p>尚未添加工作区</p>
                <p className="mt-1 text-gm-text-disabled">仍可正常打开单个 Markdown 文件</p>
              </div>
            ) : workspaceRoots.map((root, index) => {
              const existingTree = workspaceTrees[root.id]
              const tree = normalizeWorkspacePath(existingTree?.path) === normalizeWorkspacePath(root.path) ? existingTree : undefined
              const expanded = !collapsedRootIds.has(root.id)
              const working = workingRootId === root.id
              const recovery = workspaceRelinkRecovery[root.id]
              return (
                <section
                  key={root.id}
                  className={`px-1.5 py-2 ${index > 0 ? 'border-t border-gm-border-subtle' : ''}`}
                >
                  <div className="flex min-w-0 items-center gap-1">
                    <button
                      type="button"
                      aria-expanded={expanded}
                      aria-label={`${expanded ? '折叠' : '展开'} ${root.name}`}
                      onClick={() => setCollapsedRootIds((current) => {
                        const next = new Set(current)
                        if (next.has(root.id)) next.delete(root.id)
                        else next.add(root.id)
                        return next
                      })}
                      className="flex min-w-0 flex-1 items-center gap-1.5 rounded-md px-1 py-1 text-left text-gm-text-secondary hover:bg-gm-surface-hover hover:text-gm-text"
                      title={root.path}
                    >
                      <svg
                        width="12"
                        height="12"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2"
                        className={`shrink-0 ${reducedMotion ? '' : 'transition-transform duration-200'} ${expanded ? 'rotate-90' : ''}`}
                      >
                        <path d="M9 18l6-6-6-6" />
                      </svg>
                      <span className="min-w-0 flex-1 truncate text-caption font-bold">
                        {root.name}
                      </span>
                    </button>
                    <button
                      type="button"
                      disabled={!getRuntimeCapabilities().database || Boolean(workingRootId)}
                      title={!getRuntimeCapabilities().database ? '知识库索引仅桌面版可用' : undefined}
                      onClick={() => void handleIndex(root.id, root.path)}
                      className="text-micro text-gm-text-tertiary hover:text-gm-text disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {working ? '索引中…' : '索引'}
                    </button>
                    <button
                      type="button"
                      onClick={() => void refreshWorkspaceRoot(root.id, true)}
                      className="text-micro text-gm-text-tertiary hover:text-gm-text"
                    >
                      刷新
                    </button>
                    <button
                      type="button"
                      onClick={() => handleRemove(root.id)}
                      className="text-micro text-gm-text-tertiary hover:text-gm-error"
                      title="仅移除工作区记录，不删除本地文件"
                    >
                      移除
                    </button>
                  </div>
                  {tree?.error && (
                    <div className="mt-1.5 rounded-lg border border-gm-border-subtle bg-gm-surface-elevated p-2">
                      <div className="flex items-start gap-2">
                        <FolderX size={14} className="mt-0.5 shrink-0 text-gm-warning" aria-hidden="true" />
                        <div className="min-w-0">
                          <p className="text-caption font-medium text-gm-text">工作区暂不可用</p>
                          <p className="mt-0.5 text-micro text-gm-text-tertiary">检查文件夹是否已移动或仍可访问。</p>
                        </div>
                      </div>
                      <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 pl-[22px] text-micro">
                        {isTauri() && <button type="button" className="rounded-md bg-gm-primary/10 px-2 py-1 font-medium text-gm-primary hover:bg-gm-primary/15 focus-visible:outline focus-visible:outline-1 focus-visible:outline-gm-primary" onClick={() => void beginRelocation(root.id, root.path)}>选择新位置</button>}
                        <button type="button" className="rounded-md px-1.5 py-1 text-gm-text-secondary hover:bg-gm-surface-hover hover:text-gm-text focus-visible:outline focus-visible:outline-1 focus-visible:outline-gm-primary" onClick={() => void refreshWorkspaceRoot(root.id)}>重试</button>
                      </div>
                    </div>
                  )}
                  {recovery && (
                    <button type="button" aria-label="继续恢复" onClick={() => void resumeRelocation(root.id, recovery.oldPath, recovery.newPath)} className="mt-1.5 flex w-full items-center gap-2 rounded-lg border border-gm-border-subtle bg-gm-surface-elevated px-2 py-1.5 text-left hover:border-gm-primary/30 hover:bg-gm-surface-hover focus-visible:outline focus-visible:outline-1 focus-visible:outline-gm-primary">
                      <Link2 size={14} className="shrink-0 text-gm-primary" aria-hidden="true" />
                      <span className="min-w-0 flex-1">
                        <span className="block text-caption font-medium text-gm-text">阅读成果待恢复</span>
                        <span className="block text-micro text-gm-primary">继续恢复</span>
                      </span>
                      <ArrowRight size={13} className="shrink-0 text-gm-text-tertiary" aria-hidden="true" />
                    </button>
                  )}
                  <TreeCollapse open={expanded} reducedMotion={reducedMotion} retainContent={(tree?.nodes.length ?? 0) >= 500} className="pt-1">
                      {rootSummaries[root.id] && (
                        <div className="mb-1 rounded-lg border border-gm-border bg-gm-surface-elevated px-2 py-1.5 text-micro text-gm-text-tertiary break-words whitespace-pre-line">
                          {rootSummaries[root.id]}
                        </div>
                      )}
                      {tree?.error ? null : tree?.loading && !tree.nodes.length ? (
                        <div className="py-3 text-center text-micro text-gm-text-disabled">正在读取…</div>
                      ) : (
                        <FileTree
                          nodes={tree?.nodes ?? []}
                          onOpenFile={onOpenFile}
                          workspacePath={root.path}
                          onRefreshWorkspace={workspaceActions.get(root.id)?.refresh}
                          onCloseWorkspace={workspaceActions.get(root.id)?.close}
                        />
                      )}
                  </TreeCollapse>
                </section>
              )
            })}
          </motion.div>
        )}
      </AnimatePresence>
      {relocation && createPortal(<div data-closing={relocationClosing || undefined} className="gm-settings-mask gm-ai-shortcut-dialog-mask gm-modal-scrim fixed inset-0 z-[1100] flex items-center justify-center p-4" onMouseDown={(event) => { if (event.target === event.currentTarget) closeRelocation() }}>
        <div className="gm-settings-modal gm-ai-shortcut-dialog-panel gm-modal-panel w-full max-w-[560px]">
          <div ref={relocationDialogRef} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby="workspace-relocation-title" className="flex max-h-[calc(100dvh-32px)] flex-col overflow-hidden">
            <header className="flex shrink-0 items-center justify-between border-b border-gm-border-subtle pb-3">
              <h3 id="workspace-relocation-title" className="text-heading font-bold text-gm-text">重新定位工作区</h3>
              <button type="button" aria-label="关闭工作区迁移" className="rounded-lg px-2 py-1 text-caption text-gm-text-secondary hover:bg-gm-surface-hover disabled:opacity-50" disabled={relocation.committing} onClick={() => closeRelocation()}>关闭</button>
            </header>
            <div className="-mx-4 min-h-0 space-y-3 overflow-y-auto px-4 py-4 text-caption">
              <div className="space-y-1 rounded-lg border border-gm-border-subtle bg-gm-canvas p-3 text-gm-text-secondary">
                <p className="break-all">原位置：{relocation.oldPath}</p>
                <p className="break-all">新位置：{relocation.newPath}</p>
              </div>
              <p className="text-gm-text-tertiary">历史会话、索引和项目记忆保留原作用域；未保存草稿不会被覆盖。</p>
              {relocation.busy ? <p>正在核对…</p> : (
                <>
                  <div>
                    <p className="font-medium text-gm-text">可恢复 {relocation.files.filter(canRecoverFile).length} 个文件 · 无法恢复 {relocation.files.filter((file) => !canRecoverFile(file)).length} 个文件</p>
                    {relocation.files.some(canRecoverFile) && <p className="mt-1 text-micro text-gm-text-tertiary">确认后会恢复所选文件中已核验的阅读成果。</p>}
                  </div>
                  {relocation.files.map((file) => (
                    <div key={file.relativePath} className="break-all rounded-lg border border-gm-border-subtle px-2.5 py-2">
                      {canRecoverFile(file) ? (
                        <label className="flex items-start gap-2">
                          <input type="checkbox" className="mt-0.5 shrink-0 accent-gm-primary" checked={relocation.selected.includes(file.relativePath)} onChange={(event) => setRelocation((current) => current ? { ...current, selected: event.target.checked ? [...current.selected, file.relativePath] : current.selected.filter((path) => path !== file.relativePath) } : current)} />
                          <span>{file.relativePath}</span>
                        </label>
                      ) : <span className="text-gm-text-tertiary">{file.relativePath} · {file.error ? '缺失或不可读取' : '没有可核验的原文位置'}</span>}
                    </div>
                  ))}
                </>
              )}
              {relocation.error && <p role="alert" className="text-gm-error">{relocation.error}</p>}
            </div>
            <footer className="flex shrink-0 justify-end gap-2 border-t border-gm-border-subtle pt-3">
              <Button type="default" size="small" disabled={relocation.committing} onClick={() => closeRelocation()}>取消</Button>
              {relocation.error && <Button type="default" size="small" disabled={relocation.busy} onClick={() => void recheckRelocation()}>重新核对</Button>}
              <Button type="primary" size="small" disabled={relocation.busy || Boolean(relocation.error) || (relocation.rootReplaced && !relocation.files.some((file) => canRecoverFile(file) && relocation.selected.includes(file.relativePath)))} onClick={() => void confirmRelocation()}>{relocation.rootReplaced ? '重试关联' : '确认迁移'}</Button>
            </footer>
          </div>
        </div></div>, document.body)}
    </div>
  )
}
