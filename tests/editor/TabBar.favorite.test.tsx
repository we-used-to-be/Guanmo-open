import { act, fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { TabBar } from '@/components/editor/TabBar'
import { useEditorStore, type Tab } from '@/stores/editorStore'

const tab: Tab = {
  id: 'favorite-tab', title: '匿名文档.md', filePath: 'X:/anon/document.md',
  content: '', savedContent: '', originalContent: '', modified: false,
}

describe('TabBar 收藏菜单', () => {
  beforeEach(() => {
    useEditorStore.setState({ tabs: [tab], activeTabId: tab.id, favorites: [], viewMode: 'edit' })
  })

  it('通过右键菜单切换收藏并显示状态标识', () => {
    const toggleFavorite = vi.fn()
    useEditorStore.setState({ toggleFavorite })
    render(<TabBar />)
    fireEvent.contextMenu(screen.getByRole('button', { name: tab.title }))
    fireEvent.click(screen.getByRole('menuitemcheckbox', { name: '收藏文档' }))
    expect(toggleFavorite).toHaveBeenCalledWith(tab.filePath)
    act(() => useEditorStore.setState({ favorites: [tab.filePath!] }))
    expect(screen.getByLabelText('已收藏')).toBeInTheDocument()
    fireEvent.contextMenu(screen.getByRole('button', { name: tab.title }))
    expect(screen.getByRole('menuitemcheckbox', { name: '取消收藏' })).toBeChecked()
  })
})
