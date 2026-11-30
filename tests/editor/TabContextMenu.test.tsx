import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TabContextMenu } from '@/components/editor/TabContextMenu'

afterEach(() => vi.unstubAllGlobals())

describe('标签右键菜单', () => {
  it('在二级菜单中保留文件和 AI 操作', () => {
    const onAction = vi.fn()
    const onClose = vi.fn()
    render(<TabContextMenu position={{ x: 10, y: 10 }} onClose={onClose} onAction={onAction} hasPath favorite pinned kbStatus="indexed" />)
    expect(screen.getByRole('menuitemcheckbox', { name: '取消收藏' })).toBeChecked()
    expect(screen.getByRole('menuitemcheckbox', { name: '取消固定' })).toBeChecked()
    fireEvent.pointerEnter(screen.getByRole('menuitem', { name: /更多文件操作/ }))
    expect(screen.getByRole('menu', { name: '更多文件操作' })).toBeInTheDocument()
    fireEvent.pointerDown(screen.getByRole('menuitem', { name: '复制路径' }))
    expect(onClose).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('menuitem', { name: '复制路径' }))
    expect(onAction).toHaveBeenCalledWith('copyPath')
    fireEvent.pointerEnter(screen.getByRole('menuitem', { name: /AI 助手/ }))
    fireEvent.click(screen.getByRole('menuitem', { name: '总结此文件' }))
    expect(onAction).toHaveBeenCalledWith('aiSummarize')
  })

  it('支持方向键进入及返回子菜单', () => {
    vi.stubGlobal('__TAURI_INTERNALS__', {})
    render(<TabContextMenu position={{ x: 10, y: 10 }} onClose={vi.fn()} onAction={vi.fn()} hasPath favorite={false} pinned={false} kbStatus="idle" />)
    const trigger = screen.getByRole('menuitem', { name: /更多文件操作/ })
    trigger.focus()
    fireEvent.keyDown(trigger, { key: 'ArrowRight' })
    expect(screen.getByRole('menuitem', { name: '另存为' })).toHaveFocus()
    fireEvent.keyDown(screen.getByRole('menuitem', { name: '另存为' }), { key: 'ArrowLeft' })
    expect(trigger).toHaveFocus()
    expect(screen.queryByRole('menu', { name: '更多文件操作' })).not.toBeInTheDocument()
  })

  it('Web 端保留另存为和文件路径操作', () => {
    render(<TabContextMenu position={{ x: 10, y: 10 }} onClose={vi.fn()} onAction={vi.fn()} hasPath favorite={false} pinned={false} kbStatus="idle" />)
    fireEvent.pointerEnter(screen.getByRole('menuitem', { name: /更多文件操作/ }))
    expect(screen.getByRole('menuitem', { name: '另存为' })).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: '复制路径' })).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: '打开文件位置' })).toBeInTheDocument()
  })
})
