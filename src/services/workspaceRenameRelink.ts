import { fileExists, inspectWorkspaceRelinkCandidate } from '@/hooks/useTauri'
import { loadWorkspaceRelinkPaths } from '@/services/database/readingArtifactCenter'
import type { FileNode } from '@/services/fileTree'
import { isSameFilePath, normalizeFilePath } from '@/services/pathIdentity'
import { commitReadingRelinkBatch, prepareReadingRelinkBatchForCandidate } from '@/services/readingArtifactCenter'
import { workspaceRelativePath } from '@/services/workspaceIdentity'
import { useEditorStore } from '@/stores/editorStore'
import { useReadingArtifactsStore } from '@/stores/readingArtifactsStore'
import { useReadingMarksStore } from '@/stores/readingMarksStore'

function indexFiles(nodes: readonly FileNode[]) {
  const paths = new Set<string>()
  const byIdentity = new Map<string, string | null>()
  function visit(entries: readonly FileNode[]) {
    for (const entry of entries) {
      if (entry.type === 'directory') {
        visit(entry.children ?? [])
        continue
      }
      paths.add(normalizeFilePath(entry.path))
      if (entry.fileIdentity) byIdentity.set(entry.fileIdentity, byIdentity.has(entry.fileIdentity) ? null : entry.path)
    }
  }
  visit(nodes)
  return { paths, byIdentity }
}

export async function relinkWorkspaceRenames(root: string, before: readonly FileNode[], after: readonly FileNode[], isCurrent: () => boolean) {
  const previous = indexFiles(before)
  const current = indexFiles(after)
  const renames = [...previous.byIdentity].flatMap(([identity, oldPath]) => {
    const newPath = current.byIdentity.get(identity)
    if (!oldPath || !newPath || current.paths.has(normalizeFilePath(oldPath)) || previous.paths.has(normalizeFilePath(newPath))) return []
    const relativePath = workspaceRelativePath(root, newPath)
    return relativePath ? [{ identity, oldPath, newPath, relativePath }] : []
  })
  if (!renames.length || !isCurrent()) return
  const sources = new Set((await loadWorkspaceRelinkPaths(root)).map(normalizeFilePath))
  for (const { identity, oldPath, newPath, relativePath } of renames) {
    if (!isCurrent()) return
    if (!sources.has(normalizeFilePath(oldPath))) continue
    const hasDraft = () => useEditorStore.getState().tabs.some((tab) => tab.modified
      && (isSameFilePath(tab.filePath, oldPath) || isSameFilePath(tab.filePath, newPath)))
    try {
      if (hasDraft() || await fileExists(oldPath) || !isCurrent()) continue
      const candidate = await inspectWorkspaceRelinkCandidate(root, relativePath)
      if (!isCurrent() || !isSameFilePath(candidate.displayPath, newPath)) continue
      const groups = await prepareReadingRelinkBatchForCandidate(oldPath, newPath, candidate)
      if (!groups.some((group) => group.locations.some((entry) => entry.anchor))) continue
      if (await fileExists(oldPath) || !isCurrent() || hasDraft()) continue
      const updated = await commitReadingRelinkBatch(groups, identity)
      for (const result of updated) {
        if (result.kind === 'mark') useReadingMarksStore.getState().applyRelink(oldPath, result.mark)
        else useReadingArtifactsStore.getState().applyRelink(result.artifact)
      }
    } catch {
      // 文件或成果发生变化，保留原关联供手动核对。
    }
  }
}
