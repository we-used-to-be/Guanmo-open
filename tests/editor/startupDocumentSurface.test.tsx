import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/components/layout/Sidebar', () => ({ Sidebar: () => null }))
vi.mock('@/components/layout/StatusBar', () => ({ StatusBar: () => null }))
vi.mock('@/components/layout/TitleBar', () => ({ TitleBar: () => null }))
vi.mock('@/components/editor/EditorArea', () => ({ EditorArea: () => <article>文档就绪</article> }))
vi.mock('@/hooks/useKeyboard', () => ({ useKeyboardShortcuts: () => {} }))
vi.mock('@/hooks/useFileOperations', () => ({ useFileOperations: () => ({}) }))
vi.mock('@/services/bootSnapshot', async (orig) => ({
  ...await orig<typeof import('@/services/bootSnapshot')>(),
  hasBootSnapshotContent: () => true,
  readBootSnapshot: () => ({ readingPosition: { topLine: 1 } }),
}))

import { DocumentLoadingSurface, DocumentSurfaceBoundary } from '@/components/editor/DocumentLoadingSurface'
import { AppLayout } from '@/components/layout/AppLayout'
import { useEditorStore } from '@/stores/editorStore'

const text = '## 私人标题\n**粗体**\n| a | b |'
let frames: FrameRequestCallback[]
beforeEach(() => {
  frames = []
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => frames.push(cb))
  vi.stubGlobal('cancelAnimationFrame', () => {})
})
afterEach(() => { cleanup(); vi.unstubAllGlobals() })

describe('恢复文档时的首帧', () => {
  it.each(['edit', 'preview'] as const)('%s 不用原始文档充当占位', async (viewMode) => {
    useEditorStore.setState({ activeTabId: 'a', viewMode, tabs: [{
      id: 'a', title: 'note.md', filePath: 'D:/note.md', content: text,
      savedContent: text, originalContent: text, modified: false,
    }] })
    const { container } = render(<AppLayout databaseReady />)
    expect(container.querySelector('pre')).toBeNull()
    expect(container.textContent).not.toContain('私人标题')
    expect(screen.getByRole('status', { name: '正在加载文档' })).toBeTruthy()
    act(() => frames.splice(0).forEach(cb => cb(0)))
    expect(await screen.findByText('文档就绪')).toBeTruthy()
    expect(screen.queryByRole('status', { name: '正在加载文档' })).toBeNull()
  })
})

it('慢恢复仍能手动查看当前视图，不会自动重载或计算假就绪', () => {
  vi.useFakeTimers()
  try {
    const dismiss = vi.fn()
    const view = render(<DocumentLoadingSurface onDismiss={dismiss} />)
    expect(screen.queryByRole('button')).toBeNull()
    act(() => vi.advanceTimersByTime(6000))
    expect(dismiss).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: '显示当前视图' }))
    expect(dismiss).toHaveBeenCalledTimes(1)
    view.unmount()
    expect(vi.getTimerCount()).toBe(0)
  } finally { vi.useRealTimers() }
})

it('渲染失败时只显示局部错误，切换文档后能恢复', () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  const Broken = (): never => { throw new Error('simulated rejected chunk') }
  try {
    const view = render(<DocumentSurfaceBoundary documentId="a"><Broken /></DocumentSurfaceBoundary>)
    expect(screen.getByRole('alert').textContent).toContain('文档视图加载失败')
    view.rerender(<DocumentSurfaceBoundary documentId="b"><p>正常文档</p></DocumentSurfaceBoundary>)
    expect(screen.getByText('正常文档')).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
  } finally { log.mockRestore() }
})
