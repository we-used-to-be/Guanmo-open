import { useSettingsStore } from '@/stores/settingsStore'
import { resolveThemeDefinition } from './appearanceDom'
import type { ThemeId } from './appearanceSchema'

const marker = 'gm-theme-fade'
let active: ViewTransition | undefined
let pendingTheme: string | undefined

export function toggleQuickTheme() {
  const { appearance } = useSettingsStore.getState()
  // A second click can arrive before the browser captures the first frame.
  const themeId = resolveThemeDefinition(pendingTheme ?? appearance.themeId).colorScheme === 'dark'
    ? appearance.lastLightThemeId : 'dark'
  setThemeWithFade(themeId)
}

export function setThemeWithFade(themeId: ThemeId) {
  const { appearance, updateAppearanceSettings } = useSettingsStore.getState()
  const root = document.documentElement
  active?.skipTransition()
  active = undefined
  pendingTheme = undefined
  root.classList.remove(marker)

  if (!document.startViewTransition || document.hidden || appearance.motionPreference === 'reduced'
      || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
    updateAppearanceSettings({ themeId })
    return
  }

  pendingTheme = themeId
  const transition = document.startViewTransition(() => {
    if (active !== transition) return
    pendingTheme = undefined
    root.classList.add(marker)
    updateAppearanceSettings({ themeId })
  })
  active = transition
  // Skipping a transition rejects ready, but still runs the update callback.
  void transition.ready.catch(() => {})
  const cleanup = () => {
    if (active !== transition) return
    active = undefined
    pendingTheme = undefined
    root.classList.remove(marker)
  }
  void transition.finished.then(cleanup, cleanup)
}
