import { fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it } from 'vitest'
import { TabBar } from '@/components/editor/TabBar'
import { useEditorStore, type Tab } from '@/stores/editorStore'

const tab: Tab = {
  id: 'tab-existing',
  title: '已有文档.md',
  filePath: 'X:/anon/existing.md',
  content: '# 已有内容',
  savedContent: '# 已有内容',
  originalContent: '# 已有内容',
  modified: false,
}

describe('TabBar 新建文档按钮', () => {
  beforeEach(() => {
    useEditorStore.setState({
      tabs: [tab],
      activeTabId: tab.id,
      viewMode: 'preview',
      previewVisible: true,
      rightPaneTabId: null,
      rightPaneUserSelected: false,
      previewSwitchingTabId: null,
    })
  })

  it('在标签右侧显示按钮并复用统一新建文档 action', () => {
    render(<TabBar />)

    const button = screen.getByRole('button', { name: '新建文档 (Ctrl+N)' })
    const existingTab = screen.getByRole('button', { name: '已有文档.md' })
    expect(button).toHaveAttribute('title', '新建文档 (Ctrl+N)')
    expect(existingTab).toHaveAttribute('aria-pressed', 'true')
    expect(existingTab).toHaveClass('bg-gm-surface-hover')
    expect(existingTab.compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()

    fireEvent.click(button)

    const state = useEditorStore.getState()
    expect(state.viewMode).toBe('edit')
    expect(state.previewVisible).toBe(false)
    expect(state.tabs).toHaveLength(2)
    expect(state.tabs.find((item) => item.id === state.activeTabId)).toMatchObject({
      title: '未命名.md',
      content: '',
    })
  })

  it('从组合模式返回最近单栏模式，支持菜单与标签关闭的键盘操作', async () => {
    const user = userEvent.setup()
    render(<TabBar />)
    const more = screen.getByRole('button', { name: '更多视图与导出操作' })
    await user.click(more)
    await user.click(screen.getByRole('menuitem', { name: '对照阅读' }))
    expect(useEditorStore.getState().viewMode).toBe('dual-preview')
    await user.click(screen.getByRole('button', { name: '返回上次使用的预览模式' }))
    expect(useEditorStore.getState().viewMode).toBe('preview')
    await user.click(more)
    expect(screen.getByRole('menuitem', { name: /PDF/ })).toBeEnabled()
    expect(screen.getByRole('menuitem', { name: /HTML/ })).toBeEnabled()
    await user.keyboard('{Escape}')
    expect(more).toHaveFocus()

    const close = screen.getByRole('button', { name: `关闭 ${tab.title}` })
    close.focus()
    await user.keyboard('{Enter}')
    expect(useEditorStore.getState().tabs).toHaveLength(0)
    expect(screen.queryByRole('button', { name: '更多视图与导出操作' })).not.toBeInTheDocument()
  })
})
