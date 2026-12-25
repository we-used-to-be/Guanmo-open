import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useState } from 'react'
import { ContextMenu, ContextMenuItem, ContextMenuSubmenu } from '@/components/common/ContextMenu'

afterEach(cleanup)

describe('ContextMenu', () => {
  it('renders outside a clipped stacking context and removes the portal on unmount', () => {
    const { unmount } = render(
      <div data-testid="sidebar-section" style={{ opacity: 0.9, overflow: 'hidden' }}>
        <ContextMenu position={{ x: 100, y: 120 }} onClose={vi.fn()}>
          <ContextMenuItem onClick={vi.fn()}>重命名</ContextMenuItem>
        </ContextMenu>
      </div>,
    )
    const menu = screen.getByText('重命名').closest('[data-context-menu]')
    expect(menu?.parentElement).toBe(document.body)
    expect(screen.getByTestId('sidebar-section').contains(menu)).toBe(false)
    unmount()
    expect(document.querySelector('[data-context-menu]')).toBeNull()
  })

  it('keeps item clicks isolated and closes on outside clicks and ancestor scrolling', () => {
    const onClose = vi.fn()
    const onAction = vi.fn()
    render(
      <div data-testid="scroll-container" onClick={vi.fn()}>
        <ContextMenu position={{ x: 100, y: 120 }} onClose={onClose}>
          <ContextMenuItem onClick={onAction}>打开文件位置</ContextMenuItem>
        </ContextMenu>
      </div>,
    )
    fireEvent.click(screen.getByText('打开文件位置'))
    expect(onAction).toHaveBeenCalledOnce()
    expect(onClose).not.toHaveBeenCalled()
    fireEvent.click(document.body)
    expect(onClose).toHaveBeenCalledTimes(1)
    fireEvent.scroll(screen.getByTestId('scroll-container'))
    expect(onClose).toHaveBeenCalledTimes(2)
  })

  it('focuses the selected option and navigates past disabled items', () => {
    render(<ContextMenu position={{ x: 100, y: 120 }} onClose={vi.fn()}>
      <ContextMenuItem>第一项</ContextMenuItem>
      <ContextMenuItem disabled>禁用项</ContextMenuItem>
      <ContextMenuItem role="menuitemradio" selected>选中项</ContextMenuItem>
    </ContextMenu>)
    const selected = screen.getByRole('menuitemradio', { name: '选中项' })
    expect(selected).toHaveFocus()
    expect(selected).toHaveAttribute('aria-checked', 'true')
    fireEvent.keyDown(selected, { key: 'ArrowDown' })
    expect(screen.getByRole('menuitem', { name: '第一项' })).toHaveFocus()
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' })
    expect(selected).toHaveFocus()
    fireEvent.keyDown(selected, { key: 'Home' })
    expect(screen.getByRole('menuitem', { name: '第一项' })).toHaveFocus()
    fireEvent.keyDown(document.activeElement!, { key: 'End' })
    expect(selected).toHaveFocus()
  })

  it('restores the trigger on Escape and removes event listeners on unmount', () => {
    const onClose = vi.fn()
    function Harness() {
      const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null)
      return <><button onClick={(event) => setAnchor(event.currentTarget)}>打开菜单</button>
        {anchor && <ContextMenu anchor={anchor} onClose={() => { onClose(); setAnchor(null) }}><ContextMenuItem>操作</ContextMenuItem></ContextMenu>}
      </>
    }
    render(<Harness />)
    const trigger = screen.getByRole('button', { name: '打开菜单' })
    fireEvent.click(trigger)
    fireEvent.keyDown(screen.getByRole('menuitem'), { key: 'Escape' })
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    expect(trigger).toHaveFocus()
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledOnce()
  })

  it('allows internal scrolling and preserves custom input keyboard handling', () => {
    const onClose = vi.fn()
    render(<ContextMenu position={{ x: 100, y: 120 }} role="dialog" onClose={onClose}>
      <button>关闭</button>
      <input aria-label="分类名称" />
      <div data-testid="menu-scroll"><button>保存</button></div>
    </ContextMenu>)
    const input = screen.getByRole('textbox')
    expect(input).toHaveFocus()
    expect(fireEvent.keyDown(input, { key: 'ArrowDown' })).toBe(true)
    expect(input).toHaveFocus()
    fireEvent.scroll(screen.getByTestId('menu-scroll'))
    expect(onClose).not.toHaveBeenCalled()
    fireEvent.scroll(window)
    expect(onClose).toHaveBeenCalledOnce()
  })

  it('focuses custom form content when switching from menu to dialog', () => {
    const { rerender } = render(<ContextMenu position={{ x: 100, y: 120 }} onClose={vi.fn()}><ContextMenuItem>设置分类</ContextMenuItem></ContextMenu>)
    rerender(<ContextMenu position={{ x: 100, y: 120 }} role="dialog" onClose={vi.fn()}><input aria-label="搜索分类" /></ContextMenu>)
    expect(screen.getByRole('textbox', { name: '搜索分类' })).toHaveFocus()
  })

  it('does not restore focus over a control clicked outside the menu', () => {
    function Harness() {
      const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null)
      return <><button onClick={(event) => setAnchor(event.currentTarget)}>打开菜单</button><input aria-label="外部输入" />
        {anchor && <ContextMenu anchor={anchor} onClose={() => setAnchor(null)}><ContextMenuItem>操作</ContextMenuItem></ContextMenu>}
      </>
    }
    render(<Harness />)
    const trigger = screen.getByRole('button', { name: '打开菜单' })
    fireEvent.click(trigger)
    fireEvent.pointerDown(screen.getByRole('textbox'))
    expect(trigger).not.toHaveFocus()
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
  })
})

it('opens a submenu to the left near the screen edge, while transferring keyboard focus immediately', () => {
  const close = vi.fn()
  const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const left = this.hasAttribute('data-context-menu') ? window.innerWidth - 120 : 10
    return { left, x: left, top: 20, right: left + 110, bottom: 60, y: 20, width: 110, height: 40, toJSON: () => ({}) }
  })
  const width = vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(168)
  try {
    render(<ContextMenu position={{x: 1,y: 1}} onClose={close}><ContextMenuSubmenu label="更多"><ContextMenuItem>子项目</ContextMenuItem></ContextMenuSubmenu></ContextMenu>)
    fireEvent.keyDown(screen.getByRole('menuitem', { name: '更多' }), { key: 'ArrowRight' })
    const submenu = screen.getByRole('menu', { name: '更多' })
    expect(submenu).toHaveAttribute('data-open-direction','left')
    expect(submenu).toHaveAttribute('data-keyboard-open','true')
    expect(screen.getByRole('menuitem', { name: '子项目' })).toHaveFocus()
  } finally {
    rect.mockRestore()
    width.mockRestore()
  }
})

it('only retains an inert visual snapshot while the menu closes',async()=>{
  vi.useFakeTimers()
  const original=HTMLElement.prototype.animate
  HTMLElement.prototype.animate=vi.fn(()=>({cancel:vi.fn()} as unknown as Animation))
  const reduced=vi.spyOn(window,'matchMedia').mockReturnValue({matches:false} as MediaQueryList)
  try {
    function Harness() {
      const [open,setOpen]=useState(false)
      return <><button onClick={()=>setOpen(true)}>open fixture</button>{open&&<ContextMenu position={{x:40,y:30}} onClose={()=>setOpen(false)}><ContextMenuItem>fixture item</ContextMenuItem></ContextMenu>}</>
    }
    render(<Harness />)
    fireEvent.click(screen.getByRole('button',{name:'open fixture'}))
    fireEvent.keyDown(screen.getByRole('menuitem'),{key:'Escape'})
    expect(screen.queryByRole('menu')).toBeNull()
    await act(async()=>{})
    const ghost=document.querySelector<HTMLElement>('[data-menu-exit]')
    expect(ghost).not.toBeNull()
    expect(ghost).toHaveAttribute('aria-hidden','true')
    expect(ghost).toHaveProperty('inert',true)
    expect(ghost?.style.pointerEvents).toBe('none')
    fireEvent.click(screen.getByRole('button',{name:'open fixture'}))
    expect(document.querySelector('[data-menu-exit]')).toBeNull()
    expect(screen.getByRole('menuitem')).toHaveFocus()
    fireEvent.keyDown(screen.getByRole('menuitem'),{key:'Escape'})
    await act(async()=>{})
    expect(document.querySelector('[data-menu-exit]')).not.toBeNull()
    act(()=>vi.advanceTimersByTime(100))
    expect(document.querySelector('[data-menu-exit]')).toBeNull()
    reduced.mockReturnValue({matches:true} as MediaQueryList)
    fireEvent.click(screen.getByRole('button',{name:'open fixture'}))
    fireEvent.keyDown(screen.getByRole('menuitem'),{key:'Escape'})
    await act(async()=>{})
    expect(document.querySelector('[data-menu-exit]')).toBeNull()
  } finally {HTMLElement.prototype.animate=original;reduced.mockRestore();vi.useRealTimers()}
})
