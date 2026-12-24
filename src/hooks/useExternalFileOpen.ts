import { useEffect, useRef } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { authorizeDroppedPaths, isTauri } from '@/hooks/useTauri'
import { insertDroppedImages, isImagePath, isMarkdownPath, openExternalFilePaths, type ExternalFileOpenSource } from '@/services/externalFileOpen'
import { useEditorStore } from '@/stores/editorStore'
import { describeFileOperationError } from '@/services/fileOperationErrors'
import { toast } from '@/services/toast'

const OPEN_FILES_EVENT = 'guanmo:open-files'

function logDuration(label: string, startedAt: number) {
  console.info(`[Perf] ${label}: ${Math.round(performance.now() - startedAt)}ms`)
}

function getFileName(path: string): string {
  return path.split(/[/\\]/).pop() || path
}

async function focusMainWindow() {
  try {
    const window = getCurrentWindow()
    await window.show()
    await window.unminimize()
    await window.setFocus()
  } catch (err) {
    console.warn('[ExternalFileOpen] Failed to focus window:', err)
  }
}

export function useExternalFileOpen(appReady: boolean) {
  const drainingRef = useRef(false)
  const drainRequestedRef = useRef(false)

  useEffect(() => {
    if (!appReady || !isTauri()) return

    let disposed = false
    let unlistenOpenFiles: (() => void) | undefined
    let unlistenDragDrop: (() => void) | undefined

    const openPaths = async (paths: string[], source: ExternalFileOpenSource) => {
      const startedAt = performance.now()
      const result = await openExternalFilePaths(paths, source)
      if (result.ignored.some((path) => !isMarkdownPath(path))) {
        toast.warning('仅支持拖入 .md 文件')
      }
      for (const failure of result.failed) {
        toast.error(`打开「${getFileName(failure.path)}」失败: ${failure.reason}`)
      }
      if (source === 'file-association' && result.opened.length > 0) {
        await focusMainWindow()
      }
      logDuration(`external file open (${source}, ${paths.length})`, startedAt)
    }

    const drainPendingFiles = async () => {
      const startedAt = performance.now()
      drainRequestedRef.current = true
      if (drainingRef.current) return
      drainingRef.current = true
      try {
        while (drainRequestedRef.current && !disposed) {
          drainRequestedRef.current = false
          const paths = await invoke<string[]>('take_pending_open_files')
          if (paths.length > 0) {
            await openPaths(paths, 'file-association')
          }
        }
      } catch (err) {
        console.error('[ExternalFileOpen] Failed to load pending files:', err)
      } finally {
        drainingRef.current = false
        logDuration('pending open files drain', startedAt)
      }
    }

    const handleDroppedPaths = async (paths: string[]) => {
      const targetTabId = useEditorStore.getState().activeTabId
      const supportedPaths = paths.filter((path) => isMarkdownPath(path) || isImagePath(path))
      if (supportedPaths.length > 0) {
        await authorizeDroppedPaths(supportedPaths)
      }
      if (disposed) return
      const images = paths.filter(isImagePath)
      if (images.length) await insertDroppedImages(images, targetTabId)
      if (!disposed) await openPaths(paths.filter(path => !isImagePath(path)), 'drag-drop')
    }

    const setup = async () => {
      unlistenOpenFiles = await listen(OPEN_FILES_EVENT, drainPendingFiles)
      if (disposed) {
        unlistenOpenFiles()
        return
      }
      unlistenDragDrop = await getCurrentWebviewWindow().onDragDropEvent((event) => {
        if (event.payload.type === 'drop') {
          void handleDroppedPaths(event.payload.paths).catch((err) => {
            console.error('[ExternalFileOpen] Failed to process dropped files:', err)
            toast.error(describeFileOperationError(err, '读取拖入文件失败'))
          })
        }
      })
      if (disposed) {
        unlistenDragDrop()
        return
      }
      await drainPendingFiles()
    }

    void setup().catch((err) => {
      console.error('[ExternalFileOpen] Failed to initialize:', err)
    })

    return () => {
      disposed = true
      unlistenOpenFiles?.()
      unlistenDragDrop?.()
    }
  }, [appReady])
}
