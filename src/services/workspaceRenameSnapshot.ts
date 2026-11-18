import type { FileNode } from '@/services/fileTree'
import { normalizeWorkspacePath, type WorkspaceRoot } from '@/services/workspaceIdentity'

const keyFor = (id: string) => `guanmo-workspace-rename:v1:${id}`
const maxSnapshotCharacters = 1_000_000

/** 本机目录快照只作为改名线索；文件权限和成果状态仍以原生层和 SQLite 为准。 */
export function readWorkspaceRenameSnapshot(root: WorkspaceRoot): FileNode[] | undefined {
  try {
    const value = localStorage.getItem(keyFor(root.id))
    if (!value || value.length > maxSnapshotCharacters) return undefined
    const snapshot = JSON.parse(value) as { path?: unknown; files?: unknown }
    if (snapshot.path !== normalizeWorkspacePath(root.path) || !Array.isArray(snapshot.files)) return undefined
    const files: FileNode[] = []
    for (const entry of snapshot.files) {
      if (!Array.isArray(entry) || typeof entry[0] !== 'string'
        || (entry[1] !== null && typeof entry[1] !== 'string')) return undefined
      files.push({ type: 'file', name: '', path: entry[0], fileIdentity: entry[1] ?? undefined })
    }
    return files
  } catch {
    return undefined
  }
}

export function rememberWorkspaceRenameSnapshot(root: WorkspaceRoot, nodes: readonly FileNode[]): void {
  try {
    const files: [string, string | null][] = []
    const collect = (entries: readonly FileNode[]) => {
      for (const entry of entries) {
        if (entry.type === 'directory') collect(entry.children ?? [])
        else files.push([entry.path, entry.fileIdentity ?? null])
      }
    }
    collect(nodes)
    const key = keyFor(root.id)
    if (files.some(([, identity]) => identity)) {
      const value = JSON.stringify({ path: normalizeWorkspacePath(root.path), files })
      if (value.length <= maxSnapshotCharacters) {
        localStorage.setItem(key, value)
        return
      }
    }
    localStorage.removeItem(key)
  } catch {
    // 目录刷新不依赖本机缓存可写。
  }
}

export function forgetWorkspaceRenameSnapshot(id: string): void {
  try {
    localStorage.removeItem(keyFor(id))
  } catch {
    // 工作区仍可移除。
  }
}
