import { useRef, useState } from 'react'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { Select } from 'animal-island-ui'
import { Modal } from '@/vendor/animal-island-ui/components/Modal'
import { useModalFocus } from '@/hooks/useModalFocus'
import { AiShortcutSettings } from '@/features/settings/AiShortcutSettings'
import { useSettingsStore } from '@/stores/settingsStore'
import { createDefaultAiShortcutActions } from '@/services/aiShortcutActions'

afterEach(() => vi.useRealTimers())

function Fixture() {
  const [open, setOpen] = useState(false)
  return <>
    <button onClick={() => setOpen(true)}>打开设置</button>
    <Modal open={open} title="设置" onClose={() => setOpen(false)} footer={null} cursor={false} typewriter={false}>
      <AiShortcutSettings />
    </Modal>
  </>
}

it('嵌套弹窗 Escape 只关闭最上层，退场屏蔽下层并归还焦点', () => {
  vi.useFakeTimers()
  useSettingsStore.setState({ aiShortcutActions: createDefaultAiShortcutActions() })
  render(<Fixture />)
  const trigger = screen.getByRole('button', { name: '打开设置' })
  trigger.focus()
  fireEvent.click(trigger)
  const childTrigger = screen.getByRole('button', { name: '新增操作' })
  childTrigger.focus()
  fireEvent.click(childTrigger)
  const child = screen.getByRole('dialog', { name: '新增快捷操作' })
  expect(child.contains(document.activeElement)).toBe(true)
  fireEvent.keyDown(document, { key: 'Escape' })
  expect(child.closest('.gm-ai-shortcut-dialog-mask')).not.toHaveClass('pointer-events-none')
  expect(child).toHaveAttribute('inert')
  expect(child).toHaveAttribute('aria-hidden', 'true')
  act(() => vi.advanceTimersByTime(199))
  expect(child).toBeInTheDocument()
  act(() => vi.advanceTimersByTime(1))
  expect(child).not.toBeInTheDocument()
  expect(childTrigger).toHaveFocus()
  fireEvent.keyDown(document, { key: 'Escape' })
  act(() => vi.advanceTimersByTime(200))
  expect(trigger).toHaveFocus()
})

it('系统减弱动态时不等待设置关闭动画', () => {
  vi.useFakeTimers()
  vi.spyOn(window, 'matchMedia').mockImplementation(query => ({
    matches: query.includes('reduce'), media: query, onchange: null,
    addListener: vi.fn(), removeListener: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn(),
  }))
  render(<Fixture />)
  fireEvent.click(screen.getByRole('button', { name: '打开设置' }))
  fireEvent.keyDown(document, { key: 'Escape' })
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
})


it('同次挂载的子弹窗优先接管 Escape 与焦点', () => {
  function Layer({ name, onClose, children }: { name: string; onClose: () => void; children?: React.ReactNode }) {
    const ref = useRef<HTMLDivElement>(null)
    useModalFocus(true, ref, onClose)
    return <div ref={ref} role="dialog" aria-modal="true" aria-label={name} tabIndex={-1}>
      <button>{name}操作</button>{children}
    </div>
  }
  function Both() {
    const [parent, setParent] = useState(false), [child, setChild] = useState(true)
    return <><button onClick={() => setParent(true)}>启动</button>
      {parent && <Layer name="父" onClose={() => setParent(false)}>
        {child && <Layer name="子" onClose={() => setChild(false)} />}
      </Layer>}
    </>
  }
  render(<Both />)
  const trigger = screen.getByText('启动')
  trigger.focus()
  fireEvent.click(trigger)
  expect(screen.getByText('子操作')).toHaveFocus()
  expect(fireEvent.keyDown(document, { key: 'Tab' })).toBe(false)
  expect(screen.getByText('子操作')).toHaveFocus()
  fireEvent.keyDown(document, { key: 'Escape' })
  expect(screen.queryByRole('dialog', { name: '子' })).not.toBeInTheDocument()
  expect(screen.getByText('父操作')).toHaveFocus()
  fireEvent.keyDown(document, { key: 'Escape' })
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  expect(trigger).toHaveFocus()
})


it('实际设置下拉的第一次 Escape 关闭列表而不是父弹窗', () => {
  const close = vi.fn()
  render(<Modal open title="设置" onClose={close} cursor={false} footer={null} typewriter={false}>
    <Select options={[{ key: 'a', label: '甲' }, { key: 'b', label: '乙' }]} value="a" onChange={vi.fn()} />
  </Modal>)
  fireEvent.click(screen.getByRole('button', { name: '甲' }))
  expect(screen.getByRole('listbox')).toBeInTheDocument()
  fireEvent.keyDown(document, { key: 'Escape' })
  expect(screen.queryByRole('listbox')).not.toBeInTheDocument()
  expect(screen.getByRole('dialog', { name: '设置' })).toBeInTheDocument()
  expect(close).not.toHaveBeenCalled()
})
