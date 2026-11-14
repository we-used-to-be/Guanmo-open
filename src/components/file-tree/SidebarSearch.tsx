import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useIsPresent } from 'motion/react'
import { FileText, Folder, SearchX } from 'lucide-react'
import { ContextMenu, ContextMenuItem } from '@/components/common/ContextMenu'
import { SidebarSearchSkeleton } from './SidebarSearchSkeleton'
import { isTauri, readWorkspaceSearchMatch, searchWorkspace, type SourceSearchMatch, type WorkspaceSearchResult } from '@/hooks/useTauri'
import { isSameFilePath } from '@/services/pathIdentity'
import { scheduleMarkdownDocumentIndex } from '@/services/rag/indexer'
import { findSourceMatches, MAX_SOURCE_QUERY_LENGTH, MAX_SOURCE_SEARCH_HITS, relocateSourceMatch } from '@/services/sourceSearch'
import { toast } from '@/services/toast'
import { useAppStore } from '@/stores/appStore'
import { useEditorStore } from '@/stores/editorStore'

const CURRENT_FILE = ''
const SEARCH_DELAY_MS = 250

export function SidebarSearch({ onClose }: { onClose?: () => void }) {
  const isPresent = useIsPresent()
  const panelRef = useRef<HTMLElement>(null)
  const roots = useAppStore((state) => state.workspaceRoots)
  const tab = useEditorStore((state) => state.tabs.find((item) => item.id === state.activeTabId))
  const [scope, setScope] = useState(CURRENT_FILE)
  const [query, setQuery] = useState('')
  const [composing, setComposing] = useState(false)
  const [refresh, setRefresh] = useState(0)
  const [menuAnchor, setMenuAnchor] = useState<HTMLButtonElement | null>(null)
  const [workspaceResult, setWorkspaceResult] = useState<{ key: string; result: WorkspaceSearchResult }>()
  const [failedKey, setFailedKey] = useState('')
  const [failedMatch, setFailedMatch] = useState<SourceSearchMatch>()
  const navigation = useRef(0)
  const inputRef = useRef<HTMLInputElement>(null)
  const root = roots.find((item) => item.id === scope)
  const currentFile = scope === CURRENT_FILE
  const needle = composing ? '' : query.trim()
  const key = root && needle ? JSON.stringify([root.id, root.path, needle, refresh]) : ''

  useLayoutEffect(() => {
    if (panelRef.current) panelRef.current.inert = !isPresent
    if (isPresent) inputRef.current?.focus()
  }, [isPresent])

  useLayoutEffect(() => () => { navigation.current += 1 }, [isPresent])

  useEffect(() => {
    if (!isPresent || !key || !root) return
    const controller = new AbortController()
    const timer = window.setTimeout(() => {
      const requestId = globalThis.crypto.randomUUID()
      void searchWorkspace(root.path, needle, requestId, controller.signal).then((result) => {
        if (!controller.signal.aborted) setWorkspaceResult({ key, result })
      }).catch(() => {
        if (!controller.signal.aborted) setFailedKey(key)
      })
    }, SEARCH_DELAY_MS)
    return () => {
      window.clearTimeout(timer)
      controller.abort()
    }
  }, [isPresent, key, needle, root])

  const content = currentFile ? tab?.content : undefined
  const currentMatches = useMemo(() => content === undefined ? [] : findSourceMatches(content, needle), [content, needle])
  const result = workspaceResult?.key === key ? workspaceResult.result : undefined
  const visibleMatches = currentMatches.slice(0, MAX_SOURCE_SEARCH_HITS)

  function reveal(tabId: string, match: SourceSearchMatch, content: string) {
    const state = useEditorStore.getState()
    const editing = state.viewMode === 'edit'
    const target = { column: match.column, text: match.matched, content }
    state.setActiveTab(tabId)
    if (editing) {
      state.requestReveal(tabId, match.line, undefined, 'editor', target)
    } else {
      if (state.viewMode !== 'preview') state.setViewMode('preview')
      state.requestReveal(tabId, match.line, undefined, 'preview', target)
    }
  }

  function selectCurrentMatch(match: SourceSearchMatch) {
    const state = useEditorStore.getState()
    const current = state.tabs.find((item) => item.id === state.activeTabId)
    if (!tab || !current || current.id !== tab.id) return
    const target = current.content === content ? match : relocateSourceMatch(current.content, match, currentMatches)
    if (target) {
      setFailedMatch(undefined)
      reveal(current.id, target, current.content)
    } else {
      setFailedMatch(match)
      toast.warning('正文已变化，请重新选择匹配结果。')
    }
  }

  async function selectWorkspaceMatch(fileResult: WorkspaceSearchResult['files'][number], match: SourceSearchMatch) {
    if (!root) return
    const { relativePath, version, matches } = fileResult
    const originalMatches = result?.resultsLimited ? undefined : matches
    const id = ++navigation.current
    const activeTabId = useEditorStore.getState().activeTabId
    const stopWatching = useEditorStore.subscribe((state) => {
      if (id === navigation.current && state.activeTabId !== activeTabId) navigation.current += 1
    })
    const isCurrent = () => id === navigation.current
      && useAppStore.getState().workspaceRoots.some((item) => item.id === root.id && item.path === root.path)
    setFailedMatch(undefined)
    try {
      const file = await readWorkspaceSearchMatch(root.path, relativePath)
      if (!isCurrent()) return
      const state = useEditorStore.getState()
      const existing = state.tabs.find((item) => isSameFilePath(item.filePath, file.path))
      const diskMatch = version === file.version ? match : relocateSourceMatch(file.content, match, originalMatches)
      const target = diskMatch && existing && existing.content !== file.content
        ? relocateSourceMatch(existing.content, diskMatch, originalMatches)
        : diskMatch
      if (!target) {
        setFailedMatch(match)
        toast.show({ type: 'warning', message: '正文已变化，请在搜索框按 Enter 重新搜索。', duration: 5000 })
        return
      }
      if (existing) {
        reveal(existing.id, target, existing.content)
        return
      }
      const title = relativePath.slice(relativePath.lastIndexOf('/') + 1)
      state.addTab(file.path, title, file.content)
      const opened = useEditorStore.getState().tabs.find((item) => isSameFilePath(item.filePath, file.path))
      if (opened) {
        reveal(opened.id, target, file.content)
        scheduleMarkdownDocumentIndex(file.path, title, file.content)
      }
    } catch {
      if (isCurrent()) {
        setFailedMatch(match)
        toast.show({ type: 'error', message: '无法打开目标文件，请在搜索框按 Enter 重新搜索。', duration: 5000 })
      }
    } finally {
      stopWatching()
    }
  }

  function changeScope(value: string) {
    navigation.current += 1
    setScope(value)
    setMenuAnchor(null)
    setFailedMatch(undefined)
    setRefresh((previous) => previous + 1)
    inputRef.current?.focus()
  }

  const failed = Boolean(key && failedKey === key && !result)
  const loading = Boolean(key && !result && !failed)
  const noResults = Boolean(needle && (currentFile ? tab && !currentMatches.length : result?.files.length === 0))

  return (
    <section
      ref={panelRef}
      aria-label="文件搜索"
      aria-hidden={!isPresent}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || event.nativeEvent.isComposing) return
        event.stopPropagation()
        onClose?.()
      }}
      className="flex min-h-0 flex-1 flex-col pb-12"
    >
      <div className="flex items-center gap-1 border-b border-gm-border-subtle px-2 py-2">
        <input
          ref={inputRef}
          aria-label="搜索关键词"
          placeholder="搜索关键词"
          value={query}
          maxLength={MAX_SOURCE_QUERY_LENGTH}
          onChange={(event) => {
            navigation.current += 1
            setQuery(event.target.value)
            setRefresh((previous) => previous + 1)
            setFailedMatch(undefined)
          }}
          onCompositionStart={() => { navigation.current += 1; setComposing(true); setFailedMatch(undefined) }}
          onCompositionEnd={() => setComposing(false)}
          onKeyDown={(event) => {
            if (event.key !== 'Enter' || event.nativeEvent.isComposing || !key) return
            navigation.current += 1
            setRefresh((previous) => previous + 1)
            setFailedMatch(undefined)
          }}
          className="h-8 min-w-0 flex-1 rounded-md border border-gm-border bg-gm-canvas px-2 text-caption text-gm-text outline-none focus:border-gm-primary"
        />
        <button
          type="button"
          aria-label="搜索范围"
          aria-haspopup="menu"
          aria-expanded={Boolean(menuAnchor)}
          title="搜索范围"
          onClick={(event) => setMenuAnchor(menuAnchor ? null : event.currentTarget)}
          className="grid size-8 shrink-0 place-items-center rounded-md border border-gm-border bg-gm-canvas text-gm-text-secondary hover:bg-gm-surface-hover"
        >
          {currentFile ? <FileText size={16} aria-hidden="true" /> : <Folder size={16} aria-hidden="true" />}
        </button>
        {isPresent && menuAnchor && (
          <ContextMenu anchor={menuAnchor} placement="bottom-end" onClose={() => setMenuAnchor(null)}>
            <ContextMenuItem selected={currentFile} onClick={() => changeScope(CURRENT_FILE)}>当前文件</ContextMenuItem>
            {isTauri() && roots.length === 0 && <ContextMenuItem disabled>工作区（尚未添加）</ContextMenuItem>}
            {isTauri() && roots.map((item) => (
              <ContextMenuItem key={item.id} selected={item.id === scope} title={item.path} onClick={() => changeScope(item.id)}>
                工作区 · {item.name}
              </ContextMenuItem>
            ))}
          </ContextMenu>
        )}
      </div>
      <div className={`min-h-0 flex-1 overflow-y-auto px-2 py-1 ${noResults ? 'flex flex-col' : ''}`} aria-busy={loading}>
        {loading && <SidebarSearchSkeleton />}
        <div role="status" className="space-y-1 text-caption text-gm-text-secondary">
          {currentFile && !tab && <p className="p-2">请先打开文件</p>}
          {!currentFile && !root && <p className="p-2">请选择工作区</p>}
          {failed && <p className="p-2">工作区搜索失败，确认目录可访问后按回车重试。</p>}
          {result?.scanLimited && <p className="p-2">已达到扫描上限，结果可能不完整。</p>}
          {(result?.resultsLimited || currentMatches.length > MAX_SOURCE_SEARCH_HITS) && <p className="p-2">仅显示前 {MAX_SOURCE_SEARCH_HITS} 条匹配，请缩小搜索范围。</p>}
          {Boolean(result?.tooLarge) && <p className="px-2">超过 1.5 MiB 的文件已跳过（{result?.tooLarge}）</p>}
          {Boolean(result?.invalidUtf8) && <p className="px-2">无效 UTF-8 文件已跳过（{result?.invalidUtf8}）</p>}
          {Boolean(result?.unreadable) && <p className="px-2">无法读取的文件或目录（{result?.unreadable}）</p>}
        </div>
        {noResults && (
          <div role="status" className="flex flex-1 flex-col items-center justify-center gap-2 p-4 text-center text-caption text-gm-text-secondary">
            <SearchX size={24} aria-hidden="true" className="text-gm-text-tertiary" />
            <p>{result?.scanLimited || result?.unreadable || result?.tooLarge || result?.invalidUtf8 ? '已扫描内容没有匹配' : '没有匹配的内容'}</p>
          </div>
        )}
        {currentFile && visibleMatches.map((match) => (
          <MatchRow key={`${match.line}:${match.column}`} match={match} failed={failedMatch === match} onSelect={() => selectCurrentMatch(match)} />
        ))}
        {result?.files.map((file) => (
          <div key={file.relativePath}>
            <div title={file.relativePath} className="truncate px-2 pb-1 pt-2 text-caption font-semibold text-gm-text">
              {file.relativePath}
            </div>
            {file.matches.map((match) => (
              <MatchRow
                key={`${match.line}:${match.column}`}
                match={match}
                failed={failedMatch === match}
                onSelect={() => { void selectWorkspaceMatch(file, match) }}
              />
            ))}
          </div>
        ))}
      </div>
    </section>
  )
}

function MatchRow({ match, failed, onSelect }: { match: SourceSearchMatch; failed: boolean; onSelect: () => void }) {
  return (
    <button
      type="button"
      onClick={onSelect}
      className={`flex w-full items-baseline gap-2 rounded-md px-2 py-1.5 text-left text-caption text-gm-text hover:bg-gm-surface-hover focus-visible:outline-gm-primary ${failed ? 'ring-1 ring-inset ring-gm-error' : ''}`}
    >
      <span className="shrink-0 tabular-nums text-gm-text-tertiary">{match.line}</span>
      <span className="min-w-0 whitespace-pre-wrap break-all">
        {match.before}<mark className="rounded-sm bg-gm-primary/20 text-gm-text">{match.matched}</mark>{match.after}
      </span>
    </button>
  )
}
