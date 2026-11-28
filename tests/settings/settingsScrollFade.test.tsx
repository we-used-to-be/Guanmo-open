import { render, fireEvent } from '@testing-library/react'
import { expect, it } from 'vitest'
import { useSettingsScrollFade } from '@/features/settings/useSettingsScrollFade'

function Fixture({ active }: { active: string }) {
  const ref = useSettingsScrollFade(active)
  return <div ref={ref}><div className="gm-settings-tabs"><div /><div data-testid="edges"><div data-testid="viewport"><div>{active}</div></div></div></div></div>
}

it('updates edges for scroll position and content size, and cleans up', () => {
  let height = 300
  const { getByTestId, unmount } = render(<Fixture active="one" />)
  const viewport = getByTestId('viewport')
  const edges = getByTestId('edges')
  Object.defineProperties(viewport, {
    clientHeight: { configurable: true, value: 100 },
    scrollHeight: { configurable: true, get: () => height },
  })
  fireEvent(window, new Event('resize'))
  expect(edges).not.toHaveAttribute('data-fade-top')
  expect(edges).toHaveAttribute('data-fade-bottom')
  viewport.scrollTop = 50
  fireEvent.scroll(viewport)
  expect(edges).toHaveAttribute('data-fade-top')
  expect(edges).toHaveAttribute('data-fade-bottom')
  viewport.scrollTop = 200
  fireEvent.scroll(viewport)
  expect(edges).toHaveAttribute('data-fade-top')
  expect(edges).not.toHaveAttribute('data-fade-bottom')
  viewport.scrollTop = 0
  height = 100
  fireEvent(window, new Event('resize'))
  expect(edges).not.toHaveAttribute('data-fade-top')
  expect(edges).not.toHaveAttribute('data-fade-bottom')
  unmount()
  expect(edges).not.toHaveAttribute('data-fade-top')
  expect(edges).not.toHaveAttribute('data-fade-bottom')
})
