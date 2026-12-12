import { useEditorStore, type Tab } from '@/stores/editorStore'
import { fileExistsEntry, renameFileEntryInFileSystem } from '@/services/fileSystem'
import { saveDocumentAs, saveDocumentCopy } from '@/services/documentSave'
import { basenamePath, dirnamePath, joinPath } from '@/hooks/useTauri'
import { isSameFilePath } from '@/services/pathIdentity'
import { describeFileOperationError } from '@/services/fileOperationErrors'
import { readRememberedFile } from '@/services/persistedFileAccess'
import { isWorkspaceDisplayFile } from '@/services/fileTree'

export function validateFileName(fileName: string): string | null {
  const value = fileName.trim()
  if (!value) return '名称不能为空'
  if (/[<>:"/\\|?*]/.test(value)) return '名称不能包含 < > : " / \\ | ? *'
  if (/[. ]$/.test(value)) return '名称不能以句点或空格结尾'
  return null
}

export async function renameFileEntry(path: string, nextName: string): Promise<string> {
  const name = nextName.trim()
  const validationError = validateFileName(name)
  if (validationError) throw new Error(validationError)
  if (!isWorkspaceDisplayFile(name)) throw new Error('仅支持使用 .md 文件名')
  if (await basenamePath(path) === name) return path

  const nextPath = await joinPath(await dirnamePath(path), name)
  if (await fileExistsEntry(nextPath)) {
    throw new Error('同一文件夹下已存在同名文件或文件夹')
  }
  try {
    await renameFileEntryInFileSystem(path, name)
  } catch (err) {
    throw new Error(describeFileOperationError(err, '重命名失败'))
  }
  useEditorStore.getState().renameFilePath(path, nextPath, name)
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('guanmo:file-renamed', { detail: { from: path, to: nextPath } }))
    window.dispatchEvent(new Event('guanmo:workspace-refresh'))
  }
  try {
    const [{ prepareReadingRelinkBatch, commitReadingRelinkBatch }, { useReadingMarksStore }, { useReadingArtifactsStore }, { toast }] = await Promise.all([
      import('@/services/readingArtifactCenter'), import('@/stores/readingMarksStore'), import('@/stores/readingArtifactsStore'), import('@/services/toast'),
    ])
    if (useEditorStore.getState().tabs.some((tab) => tab.modified && isSameFilePath(tab.filePath, nextPath))) {
      throw new Error('文件有未保存草稿')
    }
    const groups = await prepareReadingRelinkBatch(path, nextPath)
    if (useEditorStore.getState().tabs.some((tab) => tab.modified && isSameFilePath(tab.filePath, nextPath))) throw new Error('文件有未保存草稿')
    const available = groups.filter((group) => group.locations.some((entry) => entry.anchor))
    if (available.length) {
      const updated = await commitReadingRelinkBatch(available)
      for (const result of updated) {
        if (result.kind === 'mark') useReadingMarksStore.getState().applyRelink(path, result.mark)
        else useReadingArtifactsStore.getState().applyRelink(result.artifact)
      }
    }
    if (groups.some((group) => group.locations.some((entry) => !entry.anchor))) {
      toast.warning(`部分来源无法定位，请在阅读成果中重新关联：${path} → ${nextPath}`)
    }
  } catch (error) {
    const { toast } = await import('@/services/toast')
    toast.warning(`文件已重命名，来源同步未完成，请在阅读成果中重试：${path} → ${nextPath}（${error instanceof Error ? error.message : String(error)}）`)
  }
  return nextPath
}

export async function saveTabAsFile(tab: Tab): Promise<void> {
  await saveDocumentAs(tab.id)
}

export async function saveExistingFileAs(path: string): Promise<void> {
  const state = useEditorStore.getState()
  const opened = state.tabs.find((tab) => isSameFilePath(tab.filePath, path))
  const content = opened?.content ?? await readRememberedFile(path)
  const result = await saveDocumentCopy(content, opened?.id)
  if (!result || result.status !== 'written') return
  state.addTab(result.path, result.path.split(/[/\\]/).pop() || 'untitled.md', result.content)
}
