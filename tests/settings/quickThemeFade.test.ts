import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setThemeWithFade, toggleQuickTheme } from '@/services/appearance/quickThemeFade'
import { useSettingsStore } from '@/stores/settingsStore'

const marker = 'gm-theme-fade'
const settings = () => useSettingsStore.getState()
function currentTransition() {
  return vi.mocked(document.startViewTransition).mock.results.at(-1)?.value as {
    update(): void
    finish(): void
    finished: Promise<void>
    skipTransition(): void
  }
}
beforeEach(() => {
  Object.defineProperty(document, 'startViewTransition', {
    configurable: true, value: vi.fn((update: () => void) => {
      let finish!: () => void
      const finished = new Promise<void>(resolve => { finish = resolve })
      return { update, ready: Promise.resolve(), finished, finish, skipTransition: vi.fn() }
    }),
  })
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
  vi.stubGlobal('matchMedia', vi.fn().mockReturnValue({ matches: false }))
  settings().updateAppearanceSettings({ themeId: 'paper', motionPreference: 'system' })
})
afterEach(() => {
  Reflect.deleteProperty(document, 'startViewTransition')
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  document.documentElement.classList.remove(marker)
})
describe('manual theme color fade', () => {
  it('applies the theme selected in settings and ignores an earlier pending selection', () => {
    setThemeWithFade('github-light')
    const first = currentTransition()
    setThemeWithFade('dark')
    const second = currentTransition()
    expect(first.skipTransition).toHaveBeenCalledOnce()
    first.update()
    expect(settings().appearance.themeId).toBe('paper')
    second.update()
    expect(settings().appearance.themeId).toBe('dark')
  })
  it('leaves regular setting changes and initial appearance unanimated', () => {
    settings().updateAppearanceSettings({ themeId: 'github-light' })
    expect(document.startViewTransition).not.toHaveBeenCalled()
  })
  it('captures one whole-window transition and cleans up when it finishes', async () => {
    toggleQuickTheme()
    const transition = currentTransition()
    expect(settings().appearance.themeId).toBe('paper')
    transition.update()
    expect(document.documentElement.dataset.themeId).toBe('dark')
    expect(document.documentElement).toHaveClass(marker)
    transition.finish()
    await transition.finished
    expect(document.documentElement).not.toHaveClass(marker)
  })
  it('ignores stale callbacks and cleanup when clicks precede capture', async () => {
    toggleQuickTheme()
    const first = currentTransition()
    toggleQuickTheme()
    const second = currentTransition()
    expect(first.skipTransition).toHaveBeenCalledOnce()
    first.update()
    expect(settings().appearance.themeId).toBe('paper')
    second.update()
    first.finish()
    await first.finished
    expect(document.documentElement).toHaveClass(marker)
    expect(settings().appearance.themeId).toBe('paper')
    second.finish()
    await second.finished
    expect(document.documentElement).not.toHaveClass(marker)
  })
  it('switches immediately without View Transitions support', () => {
    Reflect.deleteProperty(document, 'startViewTransition')
    toggleQuickTheme()
    expect(document.documentElement.dataset.themeId).toBe('dark')
    expect(document.documentElement).not.toHaveClass(marker)
  })
  it.each(['hidden', 'os', 'setting'])('uses no new transition for %s', reason => {
    if (reason === 'hidden') vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
    if (reason === 'os') vi.stubGlobal('matchMedia', () => ({ matches: true }))
    if (reason === 'setting') settings().updateAppearanceSettings({ motionPreference: 'reduced' })
    toggleQuickTheme()
    expect(document.documentElement.dataset.themeId).toBe('dark')
    expect(document.startViewTransition).not.toHaveBeenCalled()
  })
})
