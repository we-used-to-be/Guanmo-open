import { memo, useState, useCallback, useRef } from 'react'
import { useReducedMotion } from 'motion/react'
import { useEditorStore } from '@/stores/editorStore'
import { createFile, createFolder, openFile } from '@/services/fileSystem'
import type { FileNode } from '@/services/fileTree'
import { isSameFilePath } from '@/services/pathIdentity'
import { addFileContextTag, summarizeFileWithAi } from '@/services/aiContext'
import {
  addWorkspaceKnowledgeDocument,
  isWorkspaceKnowledgeDocumentIndexed,
  isWorkspaceMarkdownPath,
} from '@/services/workspaceIndex'
import { ContextMenu, ContextMenuGroupTitle, ContextMenuItem, ContextMenuSeparator } from '@/components/common/ContextMenu'
import { saveExistingFileAs, validateFileName } from '@/services/fileEntryActions'
import { describeFileOperationError } from '@/services/fileOperationErrors'
import { readRememberedMarkdownFileForOpen } from '@/services/markdownFileOpenPolicy'
import { toast } from '@/services/toast'
import { Tooltip, TruncatedText } from '@/components/common/Tooltip'
import { useFileRename } from '@/hooks/useFileRename'
import { dropIntoComposer, trackInternalDrag } from '@/services/internalDrag'
import { isTauri, revealFileInFolder } from '@/hooks/useTauri'
import { getRuntimeCapabilities } from '@/services/runtimeCapabilities'
import { TreeCollapse } from './TreeCollapse'

interface FileTreeProps {
  nodes: FileNode[]
  onOpenFile?: (path: string) => void
  workspacePath?: string | null
  onRefreshWorkspace?: (recoverRenames?: boolean) => void
  onCloseWorkspace?: () => void
}

function FileTreeView({ nodes, onOpenFile, workspacePath, onRefreshWorkspace, onCloseWorkspace }: FileTreeProps) {
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number } | null>(null)
  const [creating, setCreating] = useState<'file' | 'folder' | null>(null)
  const [newName, setNewName] = useState('')
  const createCancelledRef = useRef(false)
  const createSubmittingRef = useRef(false)
  const reducedMotion = useReducedMotion() ?? false

  const handleBlankContextMenu = useCallback((e: React.MouseEvent) => {
    if (!workspacePath) return
    const target = e.target as HTMLElement
    if (target.closest('[data-file-tree-node="true"]')) return
    e.preventDefault()
    setContextMenu({ x: e.clientX, y: e.clientY })
  }, [workspacePath])

  const startCreate = useCallback((type: 'file' | 'folder') => {
    createCancelledRef.current = false
    setCreating(type)
    setNewName(type === 'file' ? 'untitled.md' : '新建文件夹')
    setContextMenu(null)
  }, [])

  const commitCreate = useCallback(async () => {
    if (!workspacePath || !creating) return
    if (createCancelledRef.current) {
      createCancelledRef.current = false
      return
    }
    if (createSubmittingRef.current) return
    const name = newName.trim()
    const validationError = validateFileName(name)
    if (validationError) {
      toast.error(validationError)
      return
    }
    createSubmittingRef.current = true
    try {
      if (creating === 'file') {
        const path = await createFile(workspacePath, name)
        useEditorStore.getState().addTab(path, name, '')
      } else {
        await createFolder(workspacePath, name)
      }
      onRefreshWorkspace?.()
      createCancelledRef.current = true
      setCreating(null)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '创建失败')
    } finally {
      createSubmittingRef.current = false
    }
  }, [workspacePath, creating, newName, onRefreshWorkspace])

  return (
    <div className="py-1 min-h-[160px]" onContextMenu={handleBlankContextMenu}>
      {nodes.length === 0 ? (
        <EmptyState />
      ) : (
        nodes.map((node) => (
          <MemoizedFileTreeNode key={node.path} node={node} depth={0} onOpenFile={onOpenFile} onRefreshWorkspace={onRefreshWorkspace} reducedMotion={reducedMotion} />
        ))
      )}
      {creating && (
        <div className="flex items-center gap-1.5 px-2 py-1 text-caption text-gm-text">
          <span className="w-3" />
          <input
            autoFocus
            value={newName}
            onFocus={(e) => e.currentTarget.select()}
            onChange={(e) => setNewName(e.target.value)}
            onBlur={() => { if (!createSubmittingRef.current) void commitCreate() }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') { e.preventDefault(); void commitCreate() }
              if (e.key === 'Escape') {
                createCancelledRef.current = true
                setCreating(null)
              }
            }}
            className="min-w-0 flex-1 rounded border border-gm-primary bg-gm-canvas px-1 py-0.5 text-caption outline-none"
          />
        </div>
      )}
      {contextMenu && (
        <ContextMenu position={contextMenu} onClose={() => setContextMenu(null)} minWidth={176} maxWidth={176}>
          <ContextMenuGroupTitle>新建</ContextMenuGroupTitle>
          <ContextMenuItem onClick={() => startCreate('file')}>新建文件</ContextMenuItem>
          <ContextMenuItem onClick={() => startCreate('folder')}>新建文件夹</ContextMenuItem>
          <ContextMenuSeparator />
          <ContextMenuGroupTitle>工作区</ContextMenuGroupTitle>
          <ContextMenuItem onClick={() => { onRefreshWorkspace?.(true); setContextMenu(null) }}>刷新工作区</ContextMenuItem>
          {onCloseWorkspace && (
            <ContextMenuItem onClick={() => { onCloseWorkspace(); setContextMenu(null) }}>关闭工作区</ContextMenuItem>
          )}
        </ContextMenu>
      )}
    </div>
  )
}

function EmptyState() {
  const handleOpenFile = useCallback(async () => {
    try {
      const file = await openFile()
      if (file) {
        const state = useEditorStore.getState()
        const existing = state.tabs.find((t) => isSameFilePath(t.filePath, file.path))
        if (existing) {
          state.setActiveTab(existing.id)
        } else {
          state.addTab(file.path, file.name, file.content)
        }
      }
    } catch (err) {
      console.error('Open file failed:', err)
      toast.error(describeFileOperationError(err, '打开文件失败'))
    }
  }, [])

  return (
    <div className="flex flex-col items-center justify-center py-6 px-4 text-center">
      <svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="var(--gm-text-tertiary)" strokeWidth="1" className="mb-2 opacity-60">
        <path d="M22 19a2 2 0 01-2 2H4a2 2 0 01-2-2V5a2 2 0 012-2h5l2 3h9a2 2 0 012 2z" />
      </svg>
      <p className="text-caption text-gm-text-tertiary">暂无文件</p>
      <button
        onClick={handleOpenFile}
        className="mt-2 text-micro text-gm-primary hover:underline"
      >
        打开文件
      </button>
    </div>
  )
}

function FileTreeNode({
  node,
  depth,
  onOpenFile,
  onRefreshWorkspace,
  reducedMotion,
}: {
  node: FileNode
  depth: number
  onOpenFile?: (path: string) => void
  onRefreshWorkspace?: () => void
  reducedMotion: boolean
}) {
  const [expanded, setExpanded] = useState(depth === 0)
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number } | null>(null)
  const rename = useFileRename()
  const isActive = useEditorStore((s) => isSameFilePath(s.tabs.find((tab) => tab.id === s.activeTabId)?.filePath, node.path))
  const isFile = node.type !== 'directory'
  const capabilities = getRuntimeCapabilities()
  const databaseEnabled = capabilities.database
  const [kbStatus, setKbStatus] = useState<'idle' | 'checking' | 'not-indexed' | 'indexed' | 'adding'>('idle')

  const handleClick = useCallback(() => {
    if (node.type === 'directory') {
      setExpanded((prev) => !prev)
    } else {
      onOpenFile?.(node.path)
    }
  }, [node, onOpenFile])

  const handleContextMenu = useCallback((e: React.MouseEvent) => {
    e.preventDefault()
    setContextMenu({ x: e.clientX, y: e.clientY })
    if (databaseEnabled && isWorkspaceMarkdownPath(node.path)) {
      setKbStatus('checking')
      isWorkspaceKnowledgeDocumentIndexed(node.path).then((indexed) => {
        setKbStatus(indexed ? 'indexed' : 'not-indexed')
      }).catch(() => {
        setKbStatus('not-indexed')
      })
    } else {
      setKbStatus('idle')
    }
  }, [databaseEnabled, isFile, node.path])

  const handleAddToAi = useCallback(() => {
    addFileContextTag({ title: node.name, filePath: node.path })
    setContextMenu(null)
  }, [node])

  const handleSummarize = useCallback(() => {
    summarizeFileWithAi({ title: node.name, filePath: node.path })
    setContextMenu(null)
  }, [node])

  const handleSaveAs = useCallback(async () => {
    setContextMenu(null)
    try {
      await saveExistingFileAs(node.path)
      toast.success('已另存为')
    } catch (err) {
      toast.error(describeFileOperationError(err, '另存为失败'))
    }
  }, [node])

  const handleRevealFile = useCallback(async () => {
    setContextMenu(null)
    try {
      await revealFileInFolder(node.path)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '打开文件位置失败')
    }
  }, [node.path])

  const handleDragStart = useCallback((e: React.DragEvent) => {
    const mime = isFile ? 'application/x-guanmo-file' : 'application/x-guanmo-folder'
    e.dataTransfer.setData(mime, JSON.stringify({ name: node.name, path: node.path }))
    e.dataTransfer.setData('text/plain', node.path)
    e.dataTransfer.effectAllowed = 'copy'
  }, [node, isFile])

  return (
    <div style={isFile ? { contentVisibility: 'auto', containIntrinsicSize: 'auto 25px' } : undefined}>
      <button
        data-file-tree-node="true"
        draggable={!isTauri()}
        onMouseDown={(event) => {
          if (!isTauri()) return
          trackInternalDrag(event.nativeEvent, event.currentTarget, {
            kind: isFile ? 'file' : 'folder',
            drop: target => dropIntoComposer(target, {
              kind: isFile ? 'file' : 'folder', name: node.name, path: node.path,
            }),
          })
        }}
        aria-expanded={node.type === 'directory' ? expanded : undefined}
        onClick={handleClick}
        onContextMenu={handleContextMenu}
        onDragStart={handleDragStart}
        className={`w-full flex items-center gap-1.5 px-2 py-1 rounded-lg text-caption text-left truncate ${
          isActive
            ? 'bg-gm-primary-subtle text-gm-text font-bold'
            : 'text-gm-text-secondary hover:text-gm-text hover:bg-gm-surface-hover'
        }`}
        style={{ paddingLeft: `${8 + depth * 12}px` }}
      >
        {/* Expand/Collapse Arrow */}
        {node.type === 'directory' && (
          <svg
            width="12"
            height="12"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            className={`flex-shrink-0 ${reducedMotion ? '' : 'transition-transform duration-200'} ${expanded ? 'rotate-90' : ''}`}
          >
            <path d="M9 18l6-6-6-6" />
          </svg>
        )}

        {/* Name */}
        {rename.isRenaming(node.path) ? (
          <input
            autoFocus
            value={rename.state.value}
            disabled={rename.state.status === 'submitting'}
            onClick={(e) => e.stopPropagation()}
            onFocus={(e) => e.currentTarget.select()}
            onChange={(e) => rename.setRenameValue(e.target.value)}
            onBlur={() => void rename.submitRename(node.path, node.path, onRefreshWorkspace)}
            onKeyDown={(e) => {
              e.stopPropagation()
              if (e.key === 'Enter') { e.preventDefault(); void rename.submitRename(node.path, node.path, onRefreshWorkspace) }
              if (e.key === 'Escape') {
                rename.cancelRename(node.path)
              }
            }}
            className="min-w-0 flex-1 rounded border border-gm-primary bg-gm-canvas px-1 py-0.5 text-caption outline-none"
          />
        ) : (
          <TruncatedText text={node.name} className="flex-1" />
        )}
      </button>

      {/* Context Menu */}
      {contextMenu && (
        <ContextMenu position={contextMenu} onClose={() => setContextMenu(null)} minWidth={176} maxWidth={176}>
          <ContextMenuGroupTitle variant="strong">文件操作</ContextMenuGroupTitle>
          <ContextMenuItem onClick={() => { rename.startRename(node.path, node.name); setContextMenu(null) }}>重命名</ContextMenuItem>
          {isFile && (
            <ContextMenuItem onClick={() => void handleRevealFile()}>打开文件位置</ContextMenuItem>
          )}
          <ContextMenuItem onClick={handleSaveAs}>另存为</ContextMenuItem>
          <ContextMenuSeparator />
          <ContextMenuGroupTitle variant="strong">AI 助手</ContextMenuGroupTitle>
          <ContextMenuItem onClick={handleSummarize}>AI 总结该文件</ContextMenuItem>
          <ContextMenuItem onClick={handleAddToAi}>添加文件到 AI 上下文</ContextMenuItem>
          {isWorkspaceMarkdownPath(node.path) && (
            <>
              <ContextMenuSeparator />
              <ContextMenuGroupTitle>知识库</ContextMenuGroupTitle>
              {!databaseEnabled && (
                <ContextMenuItem onClick={() => {}} disabled>
                  知识库仅桌面版可用
                </ContextMenuItem>
              )}
              {kbStatus === 'checking' && (
                <ContextMenuItem onClick={() => {}} disabled>
                  正在读取知识库状态…
                </ContextMenuItem>
              )}
              {databaseEnabled && kbStatus === 'not-indexed' && (
                <ContextMenuItem onClick={async () => {
                  setContextMenu(null)
                  setKbStatus('adding')
                  try {
                    const result = await addWorkspaceKnowledgeDocument({
                      filePath: node.path,
                      title: node.name,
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
                }}>加入知识库</ContextMenuItem>
              )}
              {databaseEnabled && kbStatus === 'indexed' && (
                <ContextMenuItem onClick={async () => {
                  setContextMenu(null)
                  setKbStatus('adding')
                  try {
                    const result = await addWorkspaceKnowledgeDocument({
                      filePath: node.path,
                      title: node.name,
                    })
                    if (result.success) {
                      setKbStatus('indexed')
                      toast.success('已更新知识库')
                    } else {
                      setKbStatus('not-indexed')
                      toast.error(result.error || '更新知识库失败')
                    }
                  } catch (err) {
                    setKbStatus('not-indexed')
                    toast.error(err instanceof Error ? err.message : '更新知识库失败')
                  }
                }}>✓ 已加入知识库（点击更新）</ContextMenuItem>
              )}
              {databaseEnabled && kbStatus === 'adding' && (
                <ContextMenuItem onClick={() => {}} disabled>
                  正在加入知识库…
                </ContextMenuItem>
              )}
            </>
          )}
        </ContextMenu>
      )}

      {/* Children */}
      {node.type === 'directory' && node.children && (
        <TreeCollapse open={expanded} reducedMotion={reducedMotion}>
          {node.children.map((child) => (
            <MemoizedFileTreeNode key={child.path} node={child} depth={depth + 1} onOpenFile={onOpenFile} onRefreshWorkspace={onRefreshWorkspace} reducedMotion={reducedMotion} />
          ))}
        </TreeCollapse>
      )}
    </div>
  )
}

const MemoizedFileTreeNode = memo(FileTreeNode)
export const FileTree = memo(FileTreeView)

export function RecentFiles({ files, onOpen, onRefreshWorkspace }: {
  files: { name: string; path: string }[]
  onOpen?: (file: { name: string; path: string }) => void
  onRefreshWorkspace?: () => void
}) {
  const tabs = useEditorStore((s) => s.tabs)
  const activeTabId = useEditorStore((s) => s.activeTabId)
  const setActiveTab = useEditorStore((s) => s.setActiveTab)
  const addTab = useEditorStore((s) => s.addTab)
  const removeRecentFile = useEditorStore((s) => s.removeRecentFile)
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; file: { name: string; path: string } } | null>(null)
  const rename = useFileRename()
  const [kbStatus, setKbStatus] = useState<'idle' | 'checking' | 'not-indexed' | 'indexed' | 'adding'>('idle')

  const handleOpen = useCallback(
    async (file: { name: string; path: string }) => {
      if (onOpen) {
        onOpen(file)
        return
      }
      try {
        const existing = tabs.find((t) => isSameFilePath(t.filePath, file.path))
        if (existing) {
          setActiveTab(existing.id)
        } else {
          const content = await readRememberedMarkdownFileForOpen(file.path)
          addTab(file.path, file.name, content)
        }
      } catch (err) {
        toast.error(describeFileOperationError(err, '打开最近文件失败'))
      }
    },
    [addTab, onOpen, setActiveTab, tabs]
  )

  const startRename = useCallback((file: { name: string; path: string }) => {
    rename.startRename(file.path, file.name)
    setContextMenu(null)
  }, [rename])

  if (files.length === 0) {
    return (
      <div className="text-caption text-gm-text-tertiary text-center py-4">
        暂无最近文件
      </div>
    )
  }

  return (
    <div className="space-y-0.5 py-1">
      {files.map((file) => {
        const isActive = isSameFilePath(tabs.find((t) => t.id === activeTabId)?.filePath, file.path)
        return (
          <button
            key={file.path}
            onClick={() => handleOpen(file)}
            onContextMenu={(e) => {
              e.preventDefault()
              setContextMenu({ x: e.clientX, y: e.clientY, file })
              if (isWorkspaceMarkdownPath(file.path)) {
                setKbStatus('checking')
                isWorkspaceKnowledgeDocumentIndexed(file.path).then((indexed) => {
                  setKbStatus(indexed ? 'indexed' : 'not-indexed')
                }).catch(() => {
                  setKbStatus('not-indexed')
                })
              } else {
                setKbStatus('idle')
              }
            }}
            className={`group w-full flex items-center gap-1.5 px-2 py-1 rounded-lg text-caption text-left truncate ${
              isActive
                ? 'bg-gm-primary-subtle text-gm-text font-bold'
                : 'text-gm-text-secondary hover:text-gm-text hover:bg-gm-surface-hover'
            }`}
          >
            {rename.isRenaming(file.path) ? (
              <input
                autoFocus
                value={rename.state.value}
                disabled={rename.state.status === 'submitting'}
                onClick={(e) => e.stopPropagation()}
                onFocus={(e) => e.currentTarget.select()}
                onChange={(e) => rename.setRenameValue(e.target.value)}
                onBlur={() => void rename.submitRename(file.path, file.path, onRefreshWorkspace)}
                onKeyDown={(e) => {
                  e.stopPropagation()
                  if (e.key === 'Enter') { e.preventDefault(); void rename.submitRename(file.path, file.path, onRefreshWorkspace) }
                  if (e.key === 'Escape') {
                    rename.cancelRename(file.path)
                  }
                }}
                className="min-w-0 flex-1 rounded border border-gm-primary bg-gm-canvas px-1 py-0.5 outline-none"
              />
            ) : (
              <TruncatedText text={file.name} className="flex-1" />
            )}
            <Tooltip content="删除最近记录" className="ml-auto flex-shrink-0">
              <span
                onClick={(e) => {
                  e.stopPropagation()
                  removeRecentFile(file.path)
                }}
                className="block rounded-full p-0.5 opacity-0 transition-opacity hover:bg-gm-surface-overlay group-hover:opacity-100"
              >
                <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                  <path d="M18 6L6 18M6 6l12 12" />
                </svg>
              </span>
            </Tooltip>
          </button>
        )
      })}
      {contextMenu && (
        <ContextMenu position={contextMenu} onClose={() => setContextMenu(null)} minWidth={176} maxWidth={176}>
          <ContextMenuGroupTitle variant="strong">文件操作</ContextMenuGroupTitle>
          <ContextMenuItem onClick={() => startRename(contextMenu.file)}>重命名</ContextMenuItem>
          <ContextMenuItem onClick={async () => {
            setContextMenu(null)
            try {
              await saveExistingFileAs(contextMenu.file.path)
              toast.success('已另存为')
            } catch (err) {
              toast.error(describeFileOperationError(err, '另存为失败'))
            }
          }}>另存为</ContextMenuItem>
          <ContextMenuSeparator />
          <ContextMenuGroupTitle variant="strong">AI 助手</ContextMenuGroupTitle>
          <ContextMenuItem onClick={() => { addFileContextTag({ title: contextMenu.file.name, filePath: contextMenu.file.path }); setContextMenu(null) }}>添加文件到 AI 上下文</ContextMenuItem>
          {isWorkspaceMarkdownPath(contextMenu.file.path) && (
            <>
              <ContextMenuSeparator />
              <ContextMenuGroupTitle>知识库</ContextMenuGroupTitle>
              {kbStatus === 'checking' && (
                <ContextMenuItem onClick={() => {}} disabled>
                  正在读取知识库状态…
                </ContextMenuItem>
              )}
              {kbStatus === 'not-indexed' && (
                <ContextMenuItem onClick={async () => {
                  setContextMenu(null)
                  setKbStatus('adding')
                  try {
                    const result = await addWorkspaceKnowledgeDocument({
                      filePath: contextMenu.file.path,
                      title: contextMenu.file.name,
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
                }}>加入知识库</ContextMenuItem>
              )}
              {kbStatus === 'indexed' && (
                <ContextMenuItem onClick={async () => {
                  setContextMenu(null)
                  setKbStatus('adding')
                  try {
                    const result = await addWorkspaceKnowledgeDocument({
                      filePath: contextMenu.file.path,
                      title: contextMenu.file.name,
                    })
                    if (result.success) {
                      setKbStatus('indexed')
                      toast.success('已更新知识库')
                    } else {
                      setKbStatus('not-indexed')
                      toast.error(result.error || '更新知识库失败')
                    }
                  } catch (err) {
                    setKbStatus('not-indexed')
                    toast.error(err instanceof Error ? err.message : '更新知识库失败')
                  }
                }}>✓ 已加入知识库（点击更新）</ContextMenuItem>
              )}
              {kbStatus === 'adding' && (
                <ContextMenuItem onClick={() => {}} disabled>
                  正在加入知识库…
                </ContextMenuItem>
              )}
            </>
          )}
          <ContextMenuSeparator />
          <ContextMenuGroupTitle variant="strong">复制与索引</ContextMenuGroupTitle>
          <ContextMenuItem onClick={() => { navigator.clipboard.writeText(contextMenu.file.path); setContextMenu(null) }}>复制路径</ContextMenuItem>
          <ContextMenuSeparator />
          <ContextMenuGroupTitle variant="strong">列表管理</ContextMenuGroupTitle>
          <ContextMenuItem onClick={() => { removeRecentFile(contextMenu.file.path); setContextMenu(null) }}>从最近文件移除</ContextMenuItem>
        </ContextMenu>
      )}
    </div>
  )
}
