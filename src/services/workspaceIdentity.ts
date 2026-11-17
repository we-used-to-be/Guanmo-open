export interface WorkspaceRoot {
  id: string
  path: string
  name: string
}

function createWorkspaceRootId(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID()
  }
  return `workspace-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`
}

export function normalizeWorkspacePath(path: string | null | undefined): string {
  if (!path) return ''
  let normalized = path.trim().replace(/\\/g, '/')
  const lowerPath = normalized.toLowerCase()
  if (lowerPath.startsWith('//?/unc/')) normalized = `//${normalized.slice(8)}`
  else if (lowerPath.startsWith('//?/')) normalized = normalized.slice(4)
  const unc = normalized.startsWith('//')
  normalized = `${unc ? '//' : ''}${normalized.slice(unc ? 2 : 0).replace(/\/+/g, '/')}`.toLowerCase()
  if (normalized.length > 1 && !/^[a-z]:\/$/.test(normalized)) {
    normalized = normalized.replace(/\/+$/, '')
  }
  return normalized
}

export function workspacePathsOverlap(left: string, right: string): boolean {
  const a = normalizeWorkspacePath(left)
  const b = normalizeWorkspacePath(right)
  if (!a || !b) return false
  const inside = (path: string, root: string) => path === root || path.startsWith(root.endsWith('/') ? root : `${root}/`)
  return inside(a, b) || inside(b, a)
}

/** 只按路径段映射旧根内的文档，拒绝相对路径和穿越。 */
export function workspaceRelativePath(root: string, path: string): string | null {
  const rootIdentity = normalizeWorkspacePath(root)
  const pathIdentity = normalizeWorkspacePath(path)
  if (!rootIdentity || !pathIdentity.startsWith(rootIdentity.endsWith('/') ? rootIdentity : `${rootIdentity}/`)) return null
  const stripPrefix = (value: string) => {
    let result = value.trim().replace(/\\/g, '/')
    if (/^\/\/\?\/unc\//i.test(result)) result = `//${result.slice(8)}`
    else if (result.startsWith('//?/')) result = result.slice(4)
    return result.replace(/\/+/g, '/')
  }
  const base = stripPrefix(root).replace(/\/+$/, '')
  const file = stripPrefix(path)
  if (!/^(?:[a-z]:\/|\/)/i.test(rootIdentity) || !/^(?:[a-z]:\/|\/)/i.test(pathIdentity)) return null
  const rootParts = base.split('/').filter(Boolean)
  const fileParts = file.split('/').filter(Boolean)
  if (rootParts.some((part) => part === '.' || part === '..') || fileParts.some((part) => part === '.' || part === '..')) return null
  if (rootParts.length >= fileParts.length || rootParts.some((part, index) => part.toLowerCase() !== fileParts[index]?.toLowerCase())) return null
  return fileParts.slice(rootParts.length).join('/')
}

function cleanWorkspacePath(path: string): string {
  const trimmed = path.trim()
  if (/^[a-zA-Z]:[\\/]$/.test(trimmed)) return trimmed
  return trimmed.replace(/[\\/]+$/, '')
}

export function createWorkspaceRoot(path: string, id = createWorkspaceRootId()): WorkspaceRoot | null {
  const cleanedPath = cleanWorkspacePath(path)
  if (!normalizeWorkspacePath(cleanedPath)) return null
  return {
    id,
    path: cleanedPath,
    name: cleanedPath.split(/[\\/]/).filter(Boolean).pop() || cleanedPath,
  }
}
