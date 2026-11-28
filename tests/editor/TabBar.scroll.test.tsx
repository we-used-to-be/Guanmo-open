import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { TabBar } from '@/components/editor/TabBar'
import { useEditorStore, type Tab } from '@/stores/editorStore'

describe('标签栏滚动', () => {
  it('溢出时提供左右按钮和滚轮滚动，并随滚动位置更新按钮', () => {
    const tab: Tab = { id: 'scroll-tab', title: '匿名文档.md', filePath: null, content: '', savedContent: '', originalContent: '', modified: false }
    useEditorStore.setState({ tabs: [tab], activeTabId: tab.id, viewMode: 'edit' })
    const { container } = render(<TabBar />)
    const list = container.querySelector<HTMLElement>('.gm-document-tabs')!
    Object.defineProperties(list, { clientWidth: { configurable: true, value: 200 }, scrollWidth: { configurable: true, value: 500 } })
    list.scrollBy = vi.fn()
    fireEvent(window, new Event('resize'))
    expect(screen.getByRole('button', { name: '向左滚动标签' })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: '向右滚动标签' }))
    expect(list.scrollBy).toHaveBeenCalledWith({ left: 160 })
    fireEvent.wheel(list, { deltaY: 80 })
    expect(list.scrollLeft).toBe(80)
    fireEvent.scroll(list)
    expect(screen.getByRole('button', { name: '向左滚动标签' })).toBeEnabled()
    list.scrollLeft = 300
    fireEvent.scroll(list)
    expect(screen.getByRole('button', { name: '向右滚动标签' })).toBeDisabled()
    Object.defineProperty(list, 'scrollWidth', { configurable: true, value: 200 })
    fireEvent(window, new Event('resize'))
    expect(screen.queryByRole('button', { name: '向右滚动标签' })).not.toBeInTheDocument()
  })
})
