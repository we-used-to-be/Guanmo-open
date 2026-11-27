import { useState, useRef, useCallback, useEffect } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { useEditorStore, type Tab } from '@/stores/editorStore'
import { exportMarkdownAsHtml, exportMarkdownAsPdf } from '@/services/markdownExport'
import { isSameFilePath } from '@/services/pathIdentity'
import { addFileContextTag, summarizeFileWithAi } from '@/services/aiContext'
import { addKnowledgeDocument, isKnowledgeDocumentIndexed } from '@/services/rag/knowledgeBase'
import { isMarkdownPath } from '@/services/rag/indexer'
import { ContextMenu, ContextMenuGroupTitle, ContextMenuItem, ContextMenuSeparator } from '@/components/common/ContextMenu'
import { saveTabAsFile } from '@/services/fileEntryActions'
import { describeFileOperationError } from '@/services/fileOperationErrors'
import { toast } from '@/services/toast'
import { useFileRename } from '@/hooks/useFileRename'
import './tabBar.css'

interface TabBarProps {
  onOpenSettings?: () => void
}

type ViewMode = 'edit' | 'preview' | 'edit-preview' | 'dual-preview' | 'diff-preview'

export function TabBar({ onOpenSettings }: TabBarProps) {
  const tabs = useEditorStore((s) => s.tabs)
  const activeTabId = useEditorStore((s) => s.activeTabId)
  const createNewDocument = useEditorStore((s) => s.createNewDocument)
  const setActiveTab = useEditorStore((s) => s.setActiveTab)
  const closeTab = useEditorStore((s) => s.closeTab)
  const reorderTabs = useEditorStore((s) => s.reorderTabs)
  const viewMode = useEditorStore((s) => s.viewMode)
  const setViewMode = useEditorStore((s) => s.setViewMode)
  const rightPaneTabId = useEditorStore((s) => s.rightPaneTabId)
  const setRightPaneTabId = useEditorStore((s) => s.setRightPaneTabId)
  const favorites = useEditorStore((s) => s.favorites)
  const toggleFavorite = useEditorStore((s) => s.toggleFavorite)
  const togglePinTab = useEditorStore((s) => s.togglePinTab)
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; tabId: string } | null>(null)
  const [moreMenu, setMoreMenu] = useState<HTMLElement | null>(null)
  const [kbStatus, setKbStatus] = useState<'idle' | 'checking' | 'not-indexed' | 'indexed' | 'adding'>('idle')
  const [dragState, setDragState] = useState<{ tabId: string; startX: number } | null>(null)
  const [dragOverTabId, setDragOverTabId] = useState<string | null>(null)
  const rename = useFileRename()
  const tabListRef = useRef<HTMLDivElement>(null)
  const activeTabRef = useRef<HTMLDivElement>(null)
  const draggedTabIdRef = useRef<string | null>(null)
  const lastSingleViewModeRef = useRef<'edit' | 'preview' | null>(null)

  useEffect(() => {
    const list = tabListRef.current
    const active = activeTabRef.current
    if (!list || !active) return
    const listRect = list.getBoundingClientRect()
    const tabRect = active.getBoundingClientRect()
    if (tabRect.left < listRect.left) list.scrollLeft -= listRect.left - tabRect.left
    else if (tabRect.right > listRect.right) list.scrollLeft += tabRect.right - listRect.right
  }, [activeTabId, tabs.length])

  if (viewMode === 'edit' || viewMode === 'preview') {
    lastSingleViewModeRef.current = viewMode
  }

  const handleContextMenu = useCallback((e: React.MouseEvent, tabId: string) => {
    e.preventDefault()
    setContextMenu({ x: e.clientX, y: e.clientY, tabId })
    const tab = tabs.find((t) => t.id === tabId)
    if (tab?.filePath && isMarkdownPath(tab.filePath)) {
      setKbStatus('checking')
      isKnowledgeDocumentIndexed(tab.filePath).then((indexed) => {
        setKbStatus(indexed ? 'indexed' : 'not-indexed')
      }).catch(() => {
        setKbStatus('not-indexed')
      })
    } else {
      setKbStatus('idle')
    }
  }, [tabs])

  const handleDragStart = useCallback((e: React.DragEvent, tabId: string) => {
    e.dataTransfer.setData('text/plain', tabId)
    e.dataTransfer.effectAllowed = 'copyMove'
    const tab = tabs.find((t) => t.id === tabId)
    if (tab) {
      e.dataTransfer.setData('application/x-guanmo-tab', JSON.stringify({
        tabId: tab.id,
        filePath: tab.filePath,
        title: tab.title,
      }))
    }
    draggedTabIdRef.current = tabId
    setDragState({ tabId, startX: e.clientX })
  }, [tabs])

  const handleDragOver = useCallback((e: React.DragEvent, tabId: string) => {
    e.preventDefault()
    e.dataTransfer.dropEffect = 'move'
    setDragOverTabId(tabId)
  }, [])

  const handleDragLeave = useCallback(() => {
    setDragOverTabId(null)
  }, [])

  const handleDrop = useCallback((e: React.DragEvent, targetTabId: string) => {
    e.preventDefault()
    let transferredTabId: string | null = null
    const tabData = e.dataTransfer.getData('application/x-guanmo-tab')
    if (tabData) {
      try {
        transferredTabId = JSON.parse(tabData).tabId as string
      } catch {
        transferredTabId = null
      }
    }
    const sourceTabId = transferredTabId || e.dataTransfer.getData('text/plain') || draggedTabIdRef.current
    if (sourceTabId && sourceTabId !== targetTabId) {
      reorderTabs(sourceTabId, targetTabId)
    }
    draggedTabIdRef.current = null
    setDragOverTabId(null)
    setDragState(null)
  }, [reorderTabs])

  const handleDragEnd = useCallback(() => {
    draggedTabIdRef.current = null
    setDragState(null)
    setDragOverTabId(null)
  }, [])

  // Context menu actions
  const contextTab = contextMenu ? tabs.find((t) => t.id === contextMenu.tabId) : null

  const handleContextAction = useCallback(
    async (action: string) => {
      if (!contextMenu) return
      const tabId = contextMenu.tabId
      setContextMenu(null)

      switch (action) {
        case 'close':
          closeTab(tabId)
          break
        case 'closeOthers': {
          const otherTabs = tabs.filter((t) => t.id !== tabId && !t.pinned)
          otherTabs.forEach((t) => closeTab(t.id))
          break
        }
        case 'closeRight': {
          const idx = tabs.findIndex((t) => t.id === tabId)
          tabs.slice(idx + 1).filter((t) => !t.pinned).forEach((t) => closeTab(t.id))
          break
        }
        case 'closeAll':
          tabs.filter((t) => !t.pinned).forEach((t) => closeTab(t.id))
          break
        case 'copyPath':
          if (contextTab?.filePath) {
            navigator.clipboard.writeText(contextTab.filePath)
          }
          break
        case 'revealFile':
          if (contextTab?.filePath) {
            try {
              await invoke('reveal_file_in_folder', { path: contextTab.filePath })
            } catch (err) {
              toast.error(err instanceof Error ? err.message : String(err || '打开文件位置失败'))
            }
          }
          break
        case 'addToAi':
          if (contextTab) {
            addFileContextTag({
              title: contextTab.title,
              filePath: contextTab.filePath,
            })
          }
          break
        case 'openInRightPane':
          setRightPaneTabId(tabId)
          if (viewMode !== 'dual-preview') {
            setViewMode('dual-preview')
          }
          break
        case 'favorite':
          if (contextTab?.filePath) toggleFavorite(contextTab.filePath)
          break
        case 'pinTab':
          togglePinTab(tabId)
          break
        case 'aiSummarize':
          if (contextTab) {
            summarizeFileWithAi({
              title: contextTab.title,
              filePath: contextTab.filePath,
            })
          }
          break
        case 'addToKb':
        case 'updateKb': {
          if (!contextTab?.filePath) return
          setKbStatus('adding')
          try {
            const result = await addKnowledgeDocument({
              filePath: contextTab.filePath,
              title: contextTab.title,
              content: contextTab.content,
            })
            if (result.success) {
              setKbStatus('indexed')
              toast.success('已加入知识库')
            } else {
              setKbStatus('not-indexed')
              toast.error(result.error || '加入知识库失败')
            }
          } catch (err) {
            setKbStatus('not-indexed')
            toast.error(err instanceof Error ? err.message : '加入知识库失败')
          }
          break
        }
        case 'rename':
          if (contextTab?.filePath) {
            rename.startRename(contextTab.id, contextTab.title)
          }
          break
        case 'saveAs':
          if (contextTab) {
            try {
              await saveTabAsFile(contextTab)
              toast.success('已另存为')
            } catch (err) {
              toast.error(describeFileOperationError(err, '另存为失败'))
            }
          }
          break
      }
    },
    [contextMenu, contextTab, tabs, closeTab, rename, setRightPaneTabId, viewMode, setViewMode, togglePinTab, toggleFavorite]
  )

  const handleModeChange = useCallback((mode: ViewMode) => {
    setViewMode(mode)
  }, [setViewMode])

  const singleModeTarget = viewMode === 'edit'
    ? 'preview'
    : viewMode === 'preview'
      ? 'edit'
      : lastSingleViewModeRef.current ?? 'preview'
  const isSingleViewMode = viewMode === 'edit' || viewMode === 'preview'
  const singleModeLabel = `${isSingleViewMode ? '切换到' : '返回上次使用的'}${singleModeTarget === 'edit' ? '编辑' : '预览'}模式`
  const handleSingleModeToggle = useCallback(() => {
    setViewMode(singleModeTarget)
  }, [setViewMode, singleModeTarget])
  const handleMoreMenuModeChange = useCallback((mode: ViewMode) => {
    setMoreMenu(null)
    handleModeChange(mode)
  }, [handleModeChange])

  const handleExportHtml = useCallback(async () => {
    const tab = tabs.find((item) => item.id === activeTabId)
    if (!tab) return
    try {
      await exportMarkdownAsHtml(tab.content, tab.title.replace(/\.(md|markdown|mdx)$/i, ''), tab.filePath)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'HTML export failed')
    }
  }, [activeTabId, tabs])

  const handleExportPdf = useCallback(async () => {
    const tab = tabs.find((item) => item.id === activeTabId)
    if (!tab) return
    try {
      await exportMarkdownAsPdf(tab.content, tab.title.replace(/\.(md|markdown|mdx)$/i, ''), tab.filePath)
      toast.success('已打开 PDF 打印对话框')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'PDF export failed')
    }
  }, [activeTabId, tabs])

  const openMoreMenu = useCallback((event: React.MouseEvent<HTMLButtonElement>) => {
    const anchor = event.currentTarget
    setMoreMenu((current) => current ? null : anchor)
  }, [])

  const exportHtmlFromMenu = useCallback(() => {
    setMoreMenu(null)
    void handleExportHtml()
  }, [handleExportHtml])

  const exportPdfFromMenu = useCallback(() => {
    setMoreMenu(null)
    void handleExportPdf()
  }, [handleExportPdf])

  if (tabs.length === 0) return null

  return (
    <>
      <div className="gm-instant-color h-10 min-w-0 flex items-center bg-gm-navigation-toolbar border-b border-gm-border overflow-hidden">
        {/* Tabs */}
        <div ref={tabListRef} className="gm-document-tabs min-w-0 flex-1 flex items-center overflow-x-auto">
          {[...tabs].sort((a, b) => {
            if (a.pinned && !b.pinned) return -1
            if (!a.pinned && b.pinned) return 1
            return 0
          }).map((tab) => {
            const isFav = tab.filePath ? favorites.some((path) => isSameFilePath(path, tab.filePath)) : false
            return (
              <div
                key={tab.id}
                ref={activeTabId === tab.id ? activeTabRef : undefined}
                role="button"
                tabIndex={0}
                aria-label={tab.title}
                aria-pressed={activeTabId === tab.id}
                draggable={!rename.isRenaming(tab.id)}
                onClick={() => setActiveTab(tab.id)}
                onKeyDown={(e) => {
                  if (e.target !== e.currentTarget) return
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault()
                    setActiveTab(tab.id)
                  }
                }}
                onContextMenu={(e) => handleContextMenu(e, tab.id)}
                onDragStart={(e) => handleDragStart(e, tab.id)}
                onDragOver={(e) => handleDragOver(e, tab.id)}
                onDragLeave={handleDragLeave}
                onDrop={(e) => handleDrop(e, tab.id)}
                onDragEnd={handleDragEnd}
                className={`gm-document-tab group relative flex h-7 max-w-[220px] flex-shrink-0 items-center gap-1.5 rounded-md px-2.5 text-caption select-none cursor-pointer transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-gm-primary/40 ${activeTabId === tab.id
                    ? 'bg-gm-surface-hover text-gm-text font-semibold'
                    : 'bg-transparent text-gm-text-secondary font-normal hover:text-gm-text'
                } ${dragState?.tabId === tab.id ? 'opacity-50' : ''} ${
                  dragOverTabId === tab.id && dragState?.tabId !== tab.id ? 'gm-document-tab-drop' : ''
                }`}
              >
                {isFav && (
                  <svg aria-label="已收藏" className="flex-shrink-0 text-gm-primary" width="12" height="12" viewBox="0 0 24 24" fill="currentColor">
                    <path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z" />
                  </svg>
                )}
                {rename.isRenaming(tab.id) ? (
                  <input
                    autoFocus
                    value={rename.state.value}
                    disabled={rename.state.status === 'submitting'}
                    onClick={(e) => e.stopPropagation()}
                    onChange={(e) => rename.setRenameValue(e.target.value)}
                    onBlur={() => { if (tab.filePath) void rename.submitRename(tab.id, tab.filePath) }}
                    onKeyDown={(e) => {
                      e.stopPropagation()
                      if (e.key === 'Enter' && tab.filePath) void rename.submitRename(tab.id, tab.filePath)
                      if (e.key === 'Escape') {
                        rename.cancelRename(tab.id)
                      }
                    }}
                    className="w-32 rounded border border-gm-primary bg-gm-canvas px-1 py-0.5 text-caption text-gm-text outline-none"
                  />
                ) : (
                  <span className="gm-document-tab-title" data-title={tab.title} title={tab.title}><span className="truncate">{tab.title}</span></span>
                )}
                {tab.pinned && (
                  <svg width="10" height="10" viewBox="0 0 24 24" fill="currentColor" stroke="none" className="flex-shrink-0 text-gm-primary">
                    <path d="M16 12V4h1V2H7v2h1v8l-2 2v2h5.2v6h1.6v-6H18v-2l-2-2z" />
                  </svg>
                )}
                <span className="gm-document-tab-action relative flex h-4 w-4 flex-shrink-0 items-center justify-center">
                  {tab.modified && <span aria-label="未保存" className="gm-document-tab-modified absolute h-1.5 w-1.5 rounded-full bg-gm-primary" />}
                  <button
                    type="button"
                    aria-label={`关闭 ${tab.title}`}
                    onClick={(e) => {
                      e.stopPropagation()
                      closeTab(tab.id)
                    }}
                    className={`gm-document-tab-close flex h-4 w-4 items-center justify-center rounded-md hover:bg-gm-surface-overlay focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-gm-primary/40 ${activeTabId === tab.id ? 'is-active' : ''}`}
                    draggable={false}
                    onMouseDown={(e) => e.stopPropagation()}
                    onDragStart={(e) => e.preventDefault()}
                  >
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
                      <path d="M18 6L6 18M6 6l12 12" />
                    </svg>
                  </button>
                </span>
              </div>
            )
          })}
          <button
            type="button"
            aria-label="新建文档 (Ctrl+N)"
            title="新建文档 (Ctrl+N)"
            onClick={createNewDocument}
            className="gm-document-tab-new mx-1.5 flex h-6 w-6 flex-shrink-0 items-center justify-center rounded-md text-gm-text-tertiary opacity-60 transition-colors hover:bg-gm-surface-hover hover:text-gm-primary hover:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-gm-primary/40"
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
              <path d="M12 5v14M5 12h14" />
            </svg>
          </button>
        </div>

        {/* View mode switcher */}
        <div data-product-tour="mode-switcher" className="flex items-center gap-1 px-2 border-l border-gm-border-subtle flex-shrink-0">
          <ModeButton
            active={isSingleViewMode}
            onClick={handleSingleModeToggle}
            title={singleModeLabel}
            ariaLabel={singleModeLabel}
          >
            {singleModeTarget === 'edit' ? (
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
                <path d="M11 4H4a2 2 0 00-2 2v14a2 2 0 002 2h14a2 2 0 002-2v-7" />
                <path d="M18.5 2.5a2.121 2.121 0 013 3L12 15l-4 1 1-4 9.5-9.5z" />
              </svg>
            ) : (
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
                <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7z" />
                <circle cx="12" cy="12" r="3" />
              </svg>
            )}
          </ModeButton>
          <ModeButton
            active={!isSingleViewMode}
            onClick={openMoreMenu}
            title="更多视图与导出操作"
            ariaLabel="更多视图与导出操作"
            ariaHasPopup="menu"
            ariaExpanded={Boolean(moreMenu)}
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
              <circle cx="5" cy="12" r="1" />
              <circle cx="12" cy="12" r="1" />
              <circle cx="19" cy="12" r="1" />
            </svg>
          </ModeButton>
        </div>
      </div>

      {moreMenu && (
        <ContextMenu anchor={moreMenu} placement="bottom-end" onClose={() => setMoreMenu(null)} minWidth={190} className="!bg-gm-surface-elevated">
          <ContextMenuGroupTitle>视图模式</ContextMenuGroupTitle>
          <ContextMenuItem selected={viewMode === 'edit'} onClick={() => handleMoreMenuModeChange('edit')}>
            编辑模式
          </ContextMenuItem>
          <ContextMenuItem selected={viewMode === 'preview'} onClick={() => handleMoreMenuModeChange('preview')}>
            预览模式
          </ContextMenuItem>
          <ContextMenuItem selected={viewMode === 'edit-preview'} onClick={() => handleMoreMenuModeChange('edit-preview')}>
            编辑与预览
          </ContextMenuItem>
          <ContextMenuItem selected={viewMode === 'dual-preview'} onClick={() => handleMoreMenuModeChange('dual-preview')}>
            对照阅读
          </ContextMenuItem>
          <ContextMenuItem selected={viewMode === 'diff-preview'} onClick={() => handleMoreMenuModeChange('diff-preview')}>
            Diff 对比
          </ContextMenuItem>
          <ContextMenuSeparator />
          <ContextMenuGroupTitle>导出</ContextMenuGroupTitle>
          <ContextMenuItem onClick={exportPdfFromMenu} disabled={!activeTabId}>
            导出 PDF
          </ContextMenuItem>
          <ContextMenuItem onClick={exportHtmlFromMenu} disabled={!activeTabId}>
            导出 HTML
          </ContextMenuItem>
        </ContextMenu>
      )}

      {/* Context Menu */}
      {contextMenu && (
        <ContextMenu position={contextMenu} onClose={() => setContextMenu(null)} minWidth={176} maxWidth={176}>
          <ContextMenuGroupTitle>标签操作</ContextMenuGroupTitle>
          <ContextMenuItem onClick={() => handleContextAction('favorite')} disabled={!contextTab?.filePath}>
            {contextTab?.filePath && favorites.some((path) => isSameFilePath(path, contextTab.filePath)) ? '取消收藏' : '收藏文档'}
          </ContextMenuItem>
          <ContextMenuItem onClick={() => handleContextAction('pinTab')}>
            {contextTab?.pinned ? '取消固定' : '固定标签'}
          </ContextMenuItem>
          <ContextMenuItem onClick={() => handleContextAction('openInRightPane')}>
            在右栏打开
          </ContextMenuItem>
          <ContextMenuItem onClick={() => handleContextAction('rename')} disabled={!contextTab?.filePath}>
            重命名
          </ContextMenuItem>
          <ContextMenuItem onClick={() => handleContextAction('saveAs')}>
            另存为
          </ContextMenuItem>
          <ContextMenuSeparator />
          <ContextMenuGroupTitle>AI 助手</ContextMenuGroupTitle>
          <ContextMenuItem onClick={() => handleContextAction('aiSummarize')}>
            AI 总结该文件
          </ContextMenuItem>
          <ContextMenuItem onClick={() => handleContextAction('addToAi')}>
            添加文件到 AI 上下文
          </ContextMenuItem>
          <ContextMenuSeparator />
          <ContextMenuGroupTitle>文件与索引</ContextMenuGroupTitle>
          {contextTab?.filePath && (
            <ContextMenuItem onClick={() => handleContextAction('copyPath')}>
              复制路径
            </ContextMenuItem>
          )}
          {contextTab?.filePath && (
            <ContextMenuItem onClick={() => handleContextAction('revealFile')}>
              打开文件位置
            </ContextMenuItem>
          )}
          {contextTab?.filePath && isMarkdownPath(contextTab.filePath) && (
            <>
              <ContextMenuSeparator />
              <ContextMenuGroupTitle>知识库</ContextMenuGroupTitle>
              {kbStatus === 'checking' && (
                <ContextMenuItem onClick={() => {}} disabled>
                  正在读取知识库状态…
                </ContextMenuItem>
              )}
              {kbStatus === 'not-indexed' && (
                <ContextMenuItem onClick={() => handleContextAction('addToKb')}>
                  加入知识库
                </ContextMenuItem>
              )}
              {kbStatus === 'indexed' && (
                <ContextMenuItem onClick={() => handleContextAction('updateKb')}>
                  ✓ 已加入知识库（点击更新）
                </ContextMenuItem>
              )}
              {kbStatus === 'adding' && (
                <ContextMenuItem onClick={() => {}} disabled>
                  正在加入知识库…
                </ContextMenuItem>
              )}
            </>
          )}
          <ContextMenuSeparator />
          <ContextMenuGroupTitle>关闭标签</ContextMenuGroupTitle>
          <ContextMenuItem onClick={() => handleContextAction('close')}>
            关闭
          </ContextMenuItem>
          <ContextMenuItem onClick={() => handleContextAction('closeOthers')}>
            关闭其他
          </ContextMenuItem>
          <ContextMenuItem onClick={() => handleContextAction('closeRight')}>
            关闭右侧标签
          </ContextMenuItem>
          <ContextMenuItem onClick={() => handleContextAction('closeAll')}>
            全部关闭
          </ContextMenuItem>
        </ContextMenu>
      )}
    </>
  )
}

function ModeButton({ children, active, onClick, title, ariaLabel, ariaHasPopup, ariaExpanded }: {
  children: React.ReactNode
  active: boolean
  onClick: (event: React.MouseEvent<HTMLButtonElement>) => void
  title: string
  ariaLabel?: string
  ariaHasPopup?: 'menu'
  ariaExpanded?: boolean
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={title}
      aria-label={ariaLabel ?? title}
      aria-haspopup={ariaHasPopup}
      aria-expanded={ariaExpanded}
      aria-pressed={ariaHasPopup ? undefined : active}
      className={`flex h-7 w-7 items-center justify-center rounded-md transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-gm-primary/40 ${
        active
          ? 'bg-gm-primary-subtle/30 text-gm-primary'
          : 'text-gm-text-tertiary hover:text-gm-text hover:bg-gm-surface-hover'
      }`}
    >
      {children}
    </button>
  )
}
