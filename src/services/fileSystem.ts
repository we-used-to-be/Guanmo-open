/**
 * File system service.
 * Handles open/save/new file operations.
 * In Tauri: uses native FS + dialog plugins.
 * In web: uses in-memory storage with download fallback.
 */

import {
  isTauri,
  writeFile,
  openFileDialog,
  saveFileDialog,
  readDir,
  openDirectoryDialog,
  createTextFile,
  createDir,
  fileExists,
  type DirEntry,
} from '@/hooks/useTauri'
import { isWorkspaceDisplayFile } from '@/services/fileTree'
import { describeFileOperationError } from '@/services/fileOperationErrors'
import { eventMarker } from '@/services/eventMarker'
import { readMarkdownFileForOpen } from '@/services/markdownFileOpenPolicy'
import {
  browserFileExists,
  createBrowserFile,
  createBrowserFolder,
  listBrowserDirectory,
  openBrowserFile,
  pickBrowserDirectory,
  removeBrowserEntry,
  renameBrowserFile,
  requestBrowserFileWritePermission,
  selectBrowserSaveTarget,
  supportsBrowserFileSystem,
  supportsBrowserFileWrite,
  writeBrowserFile,
} from '@/services/browserFileSystem'

export interface FileHandle {
  path: string
  name: string
  content: string
}

export async function openFile(): Promise<FileHandle | null> {
  eventMarker.mark('open-file-start')
  if (isTauri()) {
    const result = await openFileDialog()
    if (!result) {
      eventMarker.mark('open-file-complete', { cancelled: true })
      return null
    }
    const path = Array.isArray(result) ? result[0] : result
    if (!isWorkspaceDisplayFile(path)) {
      eventMarker.mark('open-file-complete', { rejected: true })
      return null
    }
    const content = await readMarkdownFileForOpen(path)
    const name = path.split(/[/\\]/).pop() || 'untitled.md'
    eventMarker.mark('open-file-read-complete', { fileKind: 'disk', charCount: content.length })
    eventMarker.mark('open-file-complete', { fileKind: 'disk' })
    return { path, name, content }
  }

  const result = await openBrowserFile()
  if (!result) return null
  eventMarker.mark('open-file-read-complete', { fileKind: 'browser', charCount: result.content.length })
  eventMarker.mark('open-file-complete', { fileKind: 'browser' })
  return result
}

export async function saveFile(path: string, content: string, autoSaveGuard?: () => boolean): Promise<'written' | 'downloaded' | 'cancelled'> {
  if (isTauri()) {
    await writeFile(path, content)
    return 'written'
  }

  if (autoSaveGuard) {
    return await writeBrowserFile(path, content, autoSaveGuard) ? 'written' : 'cancelled'
  }

  if (supportsBrowserFileWrite()) {
    try {
      await writeBrowserFile(path, content)
      return 'written'
    } catch {
      // Permission may have been revoked; use the safe download fallback.
    }
  }

  // Web fallback: trigger download
  const blob = new Blob([content], { type: 'text/markdown' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  const fallbackName = decodeURIComponent(path.split('/').pop() || '')
  a.download = fallbackName || 'untitled.md'
  a.click()
  URL.revokeObjectURL(url)
  return 'downloaded'
}

export function requestFileWritePermission(path: string): Promise<PermissionState> | null {
  if (isTauri()) return null
  return requestBrowserFileWritePermission(path)
}

export async function selectSaveTarget(suggestedName?: string): Promise<Omit<FileHandle, 'content'> | null> {
  if (isTauri()) {
    const path = await saveFileDialog(suggestedName)
    if (!path) return null
    if (!isWorkspaceDisplayFile(path)) {
      throw new Error('仅支持保存为 .md 文件')
    }
    const name = path.split(/[/\\]/).pop() || 'untitled.md'
    return { path, name }
  }

  const picked = await selectBrowserSaveTarget(suggestedName || 'untitled.md')
  if (picked) {
    if (!isWorkspaceDisplayFile(picked.name)) throw new Error('仅支持保存为 .md 文件')
    return picked
  }

  // Web fallback
  const name = prompt('文件名:', suggestedName || 'untitled.md')
  if (!name) return null
  if (!isWorkspaceDisplayFile(name)) {
    throw new Error('仅支持保存为 .md 文件')
  }
  return { path: name, name }
}

// 非文档导出保留此适配；文档保存必须经过 documentSave。
export async function saveFileAs(content: string): Promise<FileHandle | null> {
  const target = await selectSaveTarget()
  if (!target) return null
  await saveFile(target.path, content)
  return { ...target, content }
}

export async function listDirectory(dirPath: string, includeFileIdentity = false, includeChildPrefix = false): Promise<DirEntry[]> {
  if (isTauri()) {
    return readDir(dirPath, includeFileIdentity, includeChildPrefix)
  }
  if (!supportsBrowserFileSystem()) throw new Error('当前浏览器不支持目录浏览')
  return listBrowserDirectory(dirPath)
}

export async function pickDirectory(): Promise<string | null> {
  if (isTauri()) {
    return openDirectoryDialog()
  }
  if (!supportsBrowserFileSystem()) return null
  return (await pickBrowserDirectory())?.path ?? null
}

/**
 * 在指定目录下创建新文件
 */
export async function createFile(dirPath: string, fileName: string): Promise<string> {
  if (!isWorkspaceDisplayFile(fileName)) {
    throw new Error('仅支持创建 .md 文件')
  }
  if (!isTauri()) {
    if (!supportsBrowserFileSystem()) throw new Error('当前浏览器不支持创建文件')
    if (await browserFileExists(`${dirPath}/${fileName}`)) throw new Error('同一文件夹下已存在同名文件或文件夹')
    return createBrowserFile(dirPath, fileName)
  }
  const { join } = await import('@tauri-apps/api/path')
  const fullPath = await join(dirPath, fileName)
  if (await fileExists(fullPath)) {
    throw new Error('同一文件夹下已存在同名文件或文件夹')
  }
  try {
    await createTextFile(fullPath)
  } catch (err) {
    throw new Error(describeFileOperationError(err, '创建文件失败'))
  }
  return fullPath
}

/**
 * 在指定目录下创建新文件夹
 */
export async function createFolder(dirPath: string, folderName: string): Promise<string> {
  if (!isTauri()) {
    if (!supportsBrowserFileSystem()) throw new Error('当前浏览器不支持创建文件夹')
    if (await browserFileExists(`${dirPath}/${folderName}`)) throw new Error('同一文件夹下已存在同名文件或文件夹')
    return createBrowserFolder(dirPath, folderName)
  }
  const { join } = await import('@tauri-apps/api/path')
  const fullPath = await join(dirPath, folderName)
  if (await fileExists(fullPath)) {
    throw new Error('同一文件夹下已存在同名文件或文件夹')
  }
  try {
    await createDir(fullPath)
  } catch (err) {
    throw new Error(describeFileOperationError(err, '创建文件夹失败'))
  }
  return fullPath
}

export async function fileExistsEntry(path: string): Promise<boolean> {
  if (isTauri()) return fileExists(path)
  return supportsBrowserFileSystem() ? browserFileExists(path) : false
}

export async function removeFileEntry(path: string): Promise<void> {
  if (isTauri()) {
    const { removeFile } = await import('@/hooks/useTauri')
    await removeFile(path)
    return
  }
  if (!supportsBrowserFileSystem()) throw new Error('当前浏览器不支持删除文件')
  await removeBrowserEntry(path)
}

export async function renameFileEntryInFileSystem(path: string, nextName: string): Promise<string> {
  if (isTauri()) {
    const { basenamePath, dirnamePath, joinPath, renameFile } = await import('@/hooks/useTauri')
    if (await basenamePath(path) === nextName) return path
    const nextPath = await joinPath(await dirnamePath(path), nextName)
    await renameFile(path, nextPath)
    return nextPath
  }
  return renameBrowserFile(path, nextName)
}
