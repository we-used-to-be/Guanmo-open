import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { TreeCollapse } from '@/components/file-tree/TreeCollapse'

describe('large workspace tree collapse', () => {
  it('preserves the tree while hiding it and removes it when its workspace unmounts', () => {
    const content = <input aria-label="tree input" defaultValue="original" />
    const view = render(<TreeCollapse open retainContent reducedMotion>{content}</TreeCollapse>)
    const input = screen.getByLabelText('tree input') as HTMLInputElement
    fireEvent.change(input, { target: { value: 'changed' } })
    view.rerender(<TreeCollapse open={false} retainContent reducedMotion>{content}</TreeCollapse>)
    expect(input.closest('[hidden]')).not.toBeNull()
    view.rerender(<TreeCollapse open retainContent reducedMotion>{content}</TreeCollapse>)
    expect(screen.getByLabelText('tree input')).toBe(input)
    expect(input.value).toBe('changed')
    view.unmount()
    expect(input.isConnected).toBe(false)
  })
})
