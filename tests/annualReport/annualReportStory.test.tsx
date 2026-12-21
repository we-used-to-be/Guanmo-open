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
    usage: null, chat: null, marks: 352, annotatedMarks: 42, annotations: 2, priorMarkNotes: 1, artifacts: null,
  }} />)
  const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }))
  click('下一步')
  expect(screen.getByText('本年创建的原文标记 · 按当前内容分类')).toBeVisible()
  expect(screen.getByText('高亮').nextElementSibling).toHaveTextContent('310处')
  expect(screen.getByText('批注').nextElementSibling).toHaveTextContent('42处')
  expect(screen.getByText(/另有 1 处往年标记/)).toBeVisible()
  click('下一步')
  expect(screen.getByText('2027')).toBeVisible()
  expect(screen.getByText('2026', { selector: 'figcaption' })).toBeVisible()
  click('上一步')
  click('下一步')
  expect(finish).not.toHaveBeenCalled()
  click('完成')
  expect(finish).toHaveBeenCalledOnce()
})
