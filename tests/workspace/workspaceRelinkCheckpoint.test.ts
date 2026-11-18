import { expect, it, vi } from 'vitest'
import { restoreWorkspaceRelinkCheckpoints } from '@/services/workspaceRelinkCheckpoint'
import { useAppStore } from '@/stores/appStore'

const select = vi.hoisted(() => vi.fn())
vi.mock('@/services/database/db', () => ({ getDatabase: () => ({ select }) }))

it('restores checkpointed roots from a stale cache and keeps unrelated roots and legacy recovery', async () => {
  const original = useAppStore.getState()
  try {
    useAppStore.setState({
      workspaceRoots: [
        { id: 'failed', path: 'D:/old', name: 'old' },
        { id: 'completed', path: 'D:/old-completed', name: 'old-completed' },
        { id: 'legacy', path: 'D:/legacy', name: 'legacy' },
        { id: 'changed', path: 'D:/later', name: 'later' },
      ],
      workspaceRelinkRecovery: {
        legacy: { oldPath: 'C:/legacy', newPath: 'D:/legacy' },
      },
    })
    select.mockResolvedValue([
      { key: 'workspace-relink:failed', value: JSON.stringify({ oldPath: 'D:/old', newPath: 'E:/new', pending: true }) },
      { key: 'workspace-relink:completed', value: JSON.stringify({ oldPath: 'D:/old-completed', newPath: 'E:/done', pending: false }) },
      { key: 'workspace-relink:changed', value: JSON.stringify({ oldPath: 'D:/unrelated', newPath: 'E:/discard', pending: true }) },
      { key: 'workspace-relink:removed', value: JSON.stringify({ oldPath: 'D:/removed', newPath: 'E:/removed', pending: true }) },
    ])

    await restoreWorkspaceRelinkCheckpoints()

    const state = useAppStore.getState()
    expect(state.workspaceRoots.map(({ path }) => path)).toEqual(['E:/new', 'E:/done', 'D:/legacy', 'D:/later'])
    expect(state.workspaceRelinkRecovery).toEqual({
      failed: { oldPath: 'D:/old', newPath: 'E:/new' },
      legacy: { oldPath: 'C:/legacy', newPath: 'D:/legacy' },
    })
  } finally {
    useAppStore.setState(original)
  }
})
