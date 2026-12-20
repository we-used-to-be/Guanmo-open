import { fireEvent, render, screen } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { AnnualReportStory } from '@/features/annualReport/AnnualReportDialog'

vi.mock('motion/react', async importOriginal => ({
  ...await importOriginal<typeof import('motion/react')>(),
  useReducedMotion: () => true,
}))

it('skips missing chapters and separates the next year wish from the report totals', () => {
  const finish = vi.fn()
  render(<AnnualReportStory onFinish={finish} data={{
    year: 2026, closedYear: true, throughDate: '2026-12-31',
    usage: null, chat: null, marks: 3, annotations: null, artifacts: null,
  }} />)
  const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }))
  click('下一步')
  expect(screen.getByText('这一年留下的原文标记')).toBeVisible()
  click('下一步')
  expect(screen.getByText('2027')).toBeVisible()
  expect(screen.getByText('2026', { selector: 'figcaption' })).toBeVisible()
  click('上一步')
  click('下一步')
  expect(finish).not.toHaveBeenCalled()
  click('完成')
  expect(finish).toHaveBeenCalledOnce()
})
