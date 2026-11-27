import { useState, useEffect, useCallback } from 'react'
import { useSettingsStore } from '@/stores/settingsStore'
import { resolveThemeDefinition } from '@/services/appearance/appearanceDom'
import { useFullscreen } from '@/hooks/useFullscreen'

import { isTauri } from '@/hooks/useTauri'

export function TitleBar() {
  const [maximized, setMaximized] = useState(false)
  const { isFullscreen, toggleFullscreen } = useFullscreen()

  useEffect(() => {
    if (!isTauri()) return

    let disposed = false
    let cleanup: (() => void) | undefined

    import('@tauri-apps/api/window').then(({ getCurrentWindow }) => {
      const win = getCurrentWindow()

      win.isMaximized().then(setMaximized)

      win.onResized(() => {
        win.isMaximized().then(setMaximized)
      }).then((unlisten) => {
        if (disposed) {
          unlisten()
        } else {
          cleanup = unlisten
        }
      })
    }).catch((err) => {
      console.error('TitleBar: failed to initialize Tauri window:', err)
    })

    return () => {
      disposed = true
      cleanup?.()
    }
  }, [])

  const handleMinimize = useCallback(() => {
    if (!isTauri()) return
    import('@tauri-apps/api/window')
      .then(({ getCurrentWindow }) => getCurrentWindow().minimize())
      .catch((err) => console.error('TitleBar: minimize failed:', err))
  }, [])

  const handleToggleMaximize = useCallback(() => {
    if (!isTauri()) return
    import('@tauri-apps/api/window')
      .then(({ getCurrentWindow }) => getCurrentWindow().toggleMaximize())
      .catch((err) => console.error('TitleBar: toggleMaximize failed:', err))
  }, [])

  const handleClose = useCallback(() => {
    if (!isTauri()) return
    import('@tauri-apps/api/window')
      .then(({ getCurrentWindow }) => getCurrentWindow().close())
      .catch((err) => console.error('TitleBar: close failed:', err))
  }, [])

  const themeId = useSettingsStore((s) => s.appearance.themeId)
  const lastLightThemeId = useSettingsStore((s) => s.appearance.lastLightThemeId)
  const toggleTheme = useCallback(() => {
    const next = resolveThemeDefinition(themeId).colorScheme === 'dark' ? lastLightThemeId : 'dark'
    useSettingsStore.getState().updateAppearanceSettings({ themeId: next })
  }, [lastLightThemeId, themeId])

  return (
    <div className="h-[38px] flex items-center bg-gm-window-frame border-b border-gm-border-subtle select-none flex-shrink-0">
      {/* App branding */}
      <div className="flex items-center gap-2 pl-3 pr-2 flex-shrink-0">
        <span className="text-caption font-bold text-gm-text tracking-wide">观墨</span>
        {!isTauri() && (
          <span className="text-micro text-gm-text-disabled bg-gm-surface-elevated px-1.5 py-0.5 rounded">
            Web 版
          </span>
        )}
      </div>

      {/* Drag region */}
      <div
        data-tauri-drag-region=""
        className="flex-1 h-full"
      />

      {/* Theme, fullscreen, and window controls */}
      <div className="flex items-center h-full flex-shrink-0">
        {/* Theme toggle */}
        <button
          onClick={toggleTheme}
          className="mx-0.5 flex h-8 w-8 items-center justify-center rounded-md text-gm-text-secondary transition-colors hover:bg-gm-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-gm-primary/40"
          title={resolveThemeDefinition(themeId).colorScheme === 'dark' ? '切换为上次浅色主题' : '切换为深色主题'}
        >
          {resolveThemeDefinition(themeId).colorScheme === 'dark' ? (
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <circle cx="12" cy="12" r="5" />
              <line x1="12" y1="1" x2="12" y2="3" />
              <line x1="12" y1="21" x2="12" y2="23" />
              <line x1="4.22" y1="4.22" x2="5.64" y2="5.64" />
              <line x1="18.36" y1="18.36" x2="19.78" y2="19.78" />
              <line x1="1" y1="12" x2="3" y2="12" />
              <line x1="21" y1="12" x2="23" y2="12" />
              <line x1="4.22" y1="19.78" x2="5.64" y2="18.36" />
              <line x1="18.36" y1="5.64" x2="19.78" y2="4.22" />
            </svg>
          ) : (
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z" />
            </svg>
          )}
        </button>
        {/* Divider */}
        <div className="w-px h-5 bg-gm-border-subtle mx-1" />
        <button
          onClick={() => void toggleFullscreen()}
          data-product-tour="fullscreen"
          className="mx-0.5 flex h-8 w-8 items-center justify-center rounded-md text-gm-text-secondary transition-colors hover:bg-gm-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-gm-primary/40"
          title={isFullscreen ? '退出全屏 F11' : '进入全屏 F11'}
        >
          {isFullscreen ? (
            <svg width="14" height="14" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M4.5 1.5H1.5v3M7.5 1.5h3v3M4.5 10.5H1.5v-3M7.5 10.5h3v-3" />
            </svg>
          ) : (
            <svg width="14" height="14" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M1.5 4.5v-3h3M10.5 4.5v-3h-3M1.5 7.5v3h3M10.5 7.5v3h-3" />
            </svg>
          )}
        </button>
        {/* Window controls */}
        <button
          onClick={handleMinimize}
          disabled={!isTauri()}
          className="h-full w-12 flex items-center justify-center text-gm-text-secondary hover:bg-gm-surface-hover transition-colors disabled:cursor-not-allowed disabled:opacity-35"
          title="最小化"
        >
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <path d="M5 12h14" />
          </svg>
        </button>
        <button
          onClick={handleToggleMaximize}
          disabled={!isTauri()}
          className="h-full w-12 flex items-center justify-center text-gm-text-secondary hover:bg-gm-surface-hover transition-colors disabled:cursor-not-allowed disabled:opacity-35"
          title={maximized ? '还原' : '最大化'}
        >
          {maximized ? (
            <svg width="12" height={12} viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.2">
              <path d="M4.2 2.2h5.1v5.1" />
              <rect x="2.2" y="4.2" width="5.6" height="5.6" />
            </svg>
          ) : (
            <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.2">
              <rect x="2.2" y="2.2" width="7.6" height="7.6" />
            </svg>
          )}
        </button>
        <button
          onClick={handleClose}
          disabled={!isTauri()}
          className="h-full w-12 flex items-center justify-center text-gm-text-secondary hover:bg-red-500 hover:text-white transition-colors disabled:cursor-not-allowed disabled:opacity-35"
          title="关闭"
        >
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <path d="M18 6L6 18M6 6l12 12" />
          </svg>
        </button>
      </div>
    </div>
  )
}
