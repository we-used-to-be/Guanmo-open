import { renderHook, waitFor } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { useExternalFileOpen } from '@/hooks/useExternalFileOpen'
import { authorizeDroppedPaths } from '@/hooks/useTauri'
import { DROP_IMAGES_EVENT, openExternalFilePaths, type ImageDropDetail } from '@/services/externalFileOpen'
import { useEditorStore } from '@/stores/editorStore'

const native = vi.hoisted(() => ({
  subscribe: vi.fn< (handler: (event: { payload: { type: string; paths: string[] } }) => void) => Promise<() => void>>(),
}))

vi.mock('@tauri-apps/api/webviewWindow', () => ({
  getCurrentWebviewWindow: () => ({ onDragDropEvent: native.subscribe }),
}))
vi.mock('@tauri-apps/api/event', () => ({ listen: async () => () => {} }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: async () => [] }))
vi.mock('@/hooks/useTauri', () => ({ isTauri: () => true, authorizeDroppedPaths: vi.fn() }))
vi.mock('@/services/externalFileOpen', async importOriginal => ({
  ...await importOriginal<typeof import('@/services/externalFileOpen')>(),
  openExternalFilePaths: vi.fn(async () => ({ opened: [], failed: [], ignored: [] })),
}))

it('混合落放先授权，等待原标签完成图片处理后才打开 Markdown', async () => {
  native.subscribe.mockResolvedValue(() => {})
  useEditorStore.setState({ activeTabId: 'original' })
  let finish!: () => void
  const pending = new Promise<void>(resolve => { finish = resolve })
  const receive = vi.fn((event: Event) => {
    const detail = (event as CustomEvent<ImageDropDetail>).detail
    detail.completion = pending
  })
  window.addEventListener(DROP_IMAGES_EVENT, receive)
  const { unmount } = renderHook(() => useExternalFileOpen(true))
  try {
    await waitFor(() => expect(native.subscribe).toHaveBeenCalledOnce())
    const paths = ['a.png', 'other.MD', 'b.jpg']
    native.subscribe.mock.calls[0][0]({ payload: { type: 'drop', paths } })
    useEditorStore.setState({ activeTabId: 'another' })
    await waitFor(() => expect(receive).toHaveBeenCalledOnce())
    expect(authorizeDroppedPaths).toHaveBeenCalledWith(paths)
    expect((receive.mock.calls[0][0] as CustomEvent).detail).toMatchObject({
      targetTabId: 'original', paths: ['a.png', 'b.jpg'],
    })
    expect(openExternalFilePaths).not.toHaveBeenCalled()
    finish()
    await waitFor(() => expect(openExternalFilePaths).toHaveBeenCalledExactlyOnceWith(['other.MD'], 'drag-drop'))
  } finally {
    finish()
    unmount()
    window.removeEventListener(DROP_IMAGES_EVENT, receive)
    useEditorStore.setState({ activeTabId: null })
  }
})
