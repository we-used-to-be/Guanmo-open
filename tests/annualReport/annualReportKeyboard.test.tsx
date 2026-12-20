// @vitest-environment jsdom
import { fireEvent, render, screen } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { useKeyboardShortcuts } from '@/hooks/useKeyboard'

it('does not run protected editor shortcuts behind an active report modal', () => {
  const newFile = vi.fn()
  function Harness() {
    useKeyboardShortcuts({ 'CTRL+N': newFile })
    return <dialog data-own-shortcuts="" open aria-label="年度报告"><button>关闭</button></dialog>
  }
  render(<Harness />)
  fireEvent.keyDown(screen.getByRole('button'), { key: 'n', code: 'KeyN', ctrlKey: true })
  expect(newFile).not.toHaveBeenCalled()
  screen.getByRole('dialog').removeAttribute('open')
  fireEvent.keyDown(window, { key: 'n', code: 'KeyN', ctrlKey: true })
  expect(newFile).toHaveBeenCalledTimes(1)
})
