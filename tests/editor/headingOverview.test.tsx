import { act, fireEvent, render, screen } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { HeadingOverview } from '@/components/editor/HeadingOverview'

it('滚动或跨行短暂离开标题时保持展开，持续离开后收起', () => {
  vi.useFakeTimers()
  try {
    render(<>
      <HeadingOverview sections={[{
        key: 'example',
        title: '目录',
        toc: ['较长的示例标题', '短', '下一项'].map((text, line) => ({ id: `${line}`, text, line, level: 1 })),
        onHeadingClick: vi.fn(),
      }]} />
      <div data-testid="document">正文</div>
    </>)

    const directory = screen.getByRole('region', { name: '目录' })
    const label = screen.getByText('较长的示例标题', { selector: '.gm-heading-overview-label-text' })
    const documentBody = screen.getByTestId('document')
    const wheel = { deltaY: 120 }

    fireEvent.pointerOut(documentBody, { relatedTarget: label })
    expect(fireEvent.wheel(label, wheel)).toBe(false)
    const shortHeading = screen.getByRole('button', { name: 'H1 短' })
    expect(shortHeading).toHaveAttribute('data-centered', 'true')

    const headings = Array.from(directory.querySelectorAll<HTMLButtonElement>('[data-raised="true"]'))
    headings.forEach((heading, index) => {
      Object.defineProperty(heading, 'getBoundingClientRect', {
        configurable: true,
        value: () => new DOMRect(360, 96 + index * 24, 40, 8),
      })
      const headingLabel = heading.querySelector<HTMLElement>('.gm-heading-overview-label')
      if (!headingLabel) throw new Error('Expected each raised heading to have a label')
      Object.defineProperty(headingLabel, 'getBoundingClientRect', {
        configurable: true,
        value: () => new DOMRect([280, 350, 320][index] ?? 320, 84 + index * 24, [80, 10, 40][index] ?? 40, 16),
      })
    })
    expect(fireEvent.wheel(documentBody, { ...wheel, clientX: 375, clientY: 112 })).toBe(false)
    expect(screen.getByRole('button', { name: 'H1 下一项' })).toHaveAttribute('data-centered', 'true')

    fireEvent.pointerOut(label, { relatedTarget: documentBody })
    act(() => vi.advanceTimersByTime(120))
    expect(directory).toHaveAttribute('data-exploring', 'true')
    expect(fireEvent.wheel(documentBody, wheel)).toBe(true)

    fireEvent.pointerOut(documentBody, { relatedTarget: shortHeading })
    act(() => vi.advanceTimersByTime(200))
    expect(directory).toHaveAttribute('data-exploring', 'true')

    fireEvent.pointerOut(shortHeading, { relatedTarget: documentBody })
    act(() => vi.advanceTimersByTime(179))
    expect(directory).toHaveAttribute('data-exploring', 'true')
    act(() => vi.advanceTimersByTime(1))
    expect(directory).not.toHaveAttribute('data-exploring')

    fireEvent.pointerOut(documentBody, { relatedTarget: shortHeading })
    expect(directory).toHaveAttribute('data-exploring', 'true')
    fireEvent.pointerOut(shortHeading, { relatedTarget: documentBody })
    fireEvent.pointerDown(documentBody)
    expect(directory).not.toHaveAttribute('data-exploring')
  } finally {
    vi.useRealTimers()
  }
})
