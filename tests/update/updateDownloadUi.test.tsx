import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render, screen, waitFor, fireEvent } from '@testing-library/react'
import { UpdateDetailsModal } from '@/components/update/UpdateDetailsModal'
import { useUpdateStore } from '@/stores/updateStore'
import type { ReleaseDetails } from '@/services/updateService'
const api = vi.hoisted(() => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: api.invoke, Channel: class { onmessage?: unknown } }))
vi.mock('@/components/editor/MarkdownPreview', () => ({ MarkdownPreview: () => <div>说明</div> }))
vi.mock('@/hooks/useTauri', async imp => ({ ...await imp<typeof import('@/hooks/useTauri')>(), isTauri: () => true }))
const release = (mode: 'current'|'update', version: string): ReleaseDetails => ({
  mode,currentVersion:'1.14.0',releaseVersion:version,
  release:{ name:version, tag_name:'v'+version,body:'说明',published_at:'2026-12-20', html_url:'https://github.com/we-used-to-be/Guanmo-open/releases', draft:false, prerelease:false },
})
describe('更新详情', () => {
  beforeEach(() => { api.invoke.mockReset(); useUpdateStore.getState().closeDetails() })
  it('查看当前版本不是下载入口', () => {
    useUpdateStore.getState().showDetails(release('current','1.14.0'))
    render(<UpdateDetailsModal/>)
    expect(screen.getByText('版本速览')).toBeInTheDocument()
    expect(screen.queryByRole('button',{name:/下载/})).not.toBeInTheDocument()
    expect(api.invoke).not.toHaveBeenCalled()
  })
  it('退场中切换版本不被旧计时器关闭或锁死', () => {
    vi.useFakeTimers()
    try {
      const first=release('current','1.14.0'), next=release('current','1.14.1')
      useUpdateStore.getState().showDetails(first)
      render(<UpdateDetailsModal/>)
      const retiring = screen.getByRole('dialog')
      fireEvent.click(screen.getByRole('button',{name:'关闭更新详情'}))
      expect(retiring.parentElement).toHaveAttribute('data-closing','true')
      expect(retiring).toHaveAttribute('inert')
      expect(retiring).toHaveAttribute('aria-hidden','true')
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
      expect(retiring).toBeInTheDocument()
      // A store update may replace the release while the visual shell is retiring.
      act(() => useUpdateStore.getState().showDetails(next))
      expect(screen.getByRole('dialog').parentElement).not.toHaveAttribute('data-closing')
      act(() => vi.advanceTimersByTime(200))
      expect(useUpdateStore.getState().selectedRelease).toBe(next)
      fireEvent.click(screen.getByRole('button',{name:'关闭更新详情'}))
      act(() => vi.advanceTimersByTime(200))
      expect(useUpdateStore.getState().selectedRelease).toBeNull()
    } finally { vi.useRealTimers() }
  })
  it('一次下载在关闭与重新展开后保留，完成不自动安装', async () => {
    let resolve: () => void = () => {}
    const target = release('update','1.14.1')
    api.invoke.mockImplementation((command:string) => command === 'get_update_channel' ? Promise.resolve('nsis') : new Promise<void>(r => { resolve=r }))
    useUpdateStore.getState().showDetails(target)
    render(<UpdateDetailsModal/>)
    fireEvent.click(await screen.findByRole('button',{name:'下载更新'}))
    await waitFor(() => expect(api.invoke).toHaveBeenCalledWith('download_app_update',expect.objectContaining({version:'1.14.1'})))
    act(() => useUpdateStore.getState().closeDetails())
    act(() => useUpdateStore.getState().showDetails(target))
    expect(screen.getByRole('button',{name:/下载中/})).toBeDisabled()
    await act(async () => resolve())
    expect(await screen.findByRole('button',{name:'重启安装'})).toBeInTheDocument()
    expect(api.invoke.mock.calls.filter(([c])=>c==='download_app_update')).toHaveLength(1)
    expect(api.invoke.mock.calls.some(([c])=>c==='install_app_update')).toBe(false)
  })
})
