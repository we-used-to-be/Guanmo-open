import { readFileSync } from 'node:fs'
import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { WebSettingsPage } from '@/web/WebSettingsPage'

describe('settings semantic action variants', () => {
  it('distinguishes the combined restore-and-clear action from product navigation', async () => {
    render(<WebSettingsPage initialSection="general" />)
    const clear = await screen.findByRole('button', { name: '恢复快捷操作默认值并清空当前会话' })
    const tour = screen.getByRole('button', { name: '产品导览' })
    expect(clear.className).toMatch(/btn-danger/)
    expect(tour.className).not.toMatch(/btn-danger/)
  })
})
it('always gives shared primary actions their own themed background', () => {
  const styles = readFileSync('src/styles/global.css', 'utf8')
  expect(styles.match(/\.gm-primary-action\s*\{[^}]*\}/)?.[0]).toMatch(/background(?:-color)?:\s*var\(--gm-primary\)/)
})
