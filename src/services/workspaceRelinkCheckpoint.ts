import { getDatabase } from '@/services/database/db'
import { normalizeWorkspacePath } from '@/services/workspaceIdentity'
import { useAppStore } from '@/stores/appStore'

const keyPrefix = 'workspace-relink:'

interface WorkspaceRelinkCheckpoint {
  oldPath: string
  newPath: string
  pending: boolean
}

let restoration: Promise<void> | undefined

export function restoreWorkspaceRelinkCheckpoints(): Promise<void> {
  restoration ??= restoreCheckpoints().catch((error: unknown) => {
    restoration = undefined
    throw error
  })
  return restoration
}

async function restoreCheckpoints(): Promise<void> {
  const rows = await getDatabase().select<{ key: string; value: string }>(
    'SELECT key, value FROM settings WHERE key LIKE $1',
    [`${keyPrefix}%`],
  )
  for (const { key, value } of rows) {
    const id = key.slice(keyPrefix.length)
    const state = useAppStore.getState()
    const root = state.workspaceRoots.find((entry) => entry.id === id)
    if (!root) continue
    let checkpoint: unknown
    try { checkpoint = JSON.parse(value) } catch { continue }
    if (!checkpoint || typeof checkpoint !== 'object') continue
    const { oldPath, newPath, pending } = checkpoint as Partial<WorkspaceRelinkCheckpoint>
    if (typeof oldPath !== 'string' || !normalizeWorkspacePath(oldPath)
      || typeof newPath !== 'string' || !normalizeWorkspacePath(newPath)
      || typeof pending !== 'boolean') continue
    const currentPath = normalizeWorkspacePath(root.path)
    if (currentPath !== normalizeWorkspacePath(newPath)
      && (currentPath !== normalizeWorkspacePath(oldPath) || !state.replaceWorkspaceRoot(id, oldPath, newPath))) continue
    state.setWorkspaceRelinkRecovery(id, pending ? { oldPath, newPath } : null)
  }
}

export async function saveWorkspaceRelinkCheckpoint(id: string, checkpoint: WorkspaceRelinkCheckpoint): Promise<void> {
  await getDatabase().execute(
    'INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ($1, $2, unixepoch())',
    [`${keyPrefix}${id}`, JSON.stringify(checkpoint)],
  )
}
