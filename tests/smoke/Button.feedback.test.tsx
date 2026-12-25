import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { Button } from '@/vendor/animal-island-ui/components/Button/Button'

describe('shared button feedback semantics', () => {
  it('blocks pointer, keyboard and native activation while pending', async () => {
    const user = userEvent.setup()
    const click = vi.fn()
    const { rerender } = render(<Button onClick={click}>Test connection</Button>)
    const button = screen.getByRole('button', { name: 'Test connection' })
    button.focus()
    rerender(<Button loading onClick={click}>Test connection</Button>)
    expect(button).toBeDisabled()
    expect(button).toHaveAttribute('aria-busy', 'true')
    await user.keyboard('{Enter} ')
    button.click()
    expect(click).not.toHaveBeenCalled()
    rerender(<Button onClick={click}>Test connection</Button>)
    expect(button).toBeEnabled()
    expect(button).not.toHaveAttribute('aria-busy', 'true')
    await user.click(button)
    expect(click).toHaveBeenCalledTimes(1)
  })

  it('keeps an icon-only pending action named and its original icon footprint', () => {
    const icon = <svg data-testid="original-icon" width="14" height="14" aria-hidden="true" />
    const { rerender } = render(<Button aria-label="refresh" icon={icon} />)
    const initialIcon = screen.getByTestId('original-icon')
    rerender(<Button loading aria-label="refresh" icon={icon} />)
    expect(screen.getByRole('button', { name: 'refresh' })).toBeDisabled()
    expect(screen.getByTestId('original-icon')).toBe(initialIcon)
  })

  it('preserves explicitly disabled actions after loading finishes', () => {
    const { rerender } = render(<Button loading disabled>Save</Button>)
    rerender(<Button disabled>Save</Button>)
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
  })
})