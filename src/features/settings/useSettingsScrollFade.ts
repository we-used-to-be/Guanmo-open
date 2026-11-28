import { useEffect, useRef } from 'react'

export function useSettingsScrollFade(active: string) {
  const rootRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const viewport = rootRef.current?.querySelector<HTMLElement>('.gm-settings-tabs > div:nth-child(2) > div')
    const container = viewport?.parentElement
    if (!viewport || !container) return

    const update = () => {
      const remaining = viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop
      container.toggleAttribute('data-fade-top', viewport.scrollTop > 1)
      container.toggleAttribute('data-fade-bottom', remaining > 1)
    }
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(update)
    observer?.observe(viewport)
    if (viewport.firstElementChild) observer?.observe(viewport.firstElementChild)
    window.addEventListener('resize', update)
    viewport.addEventListener('scroll', update, { passive: true })
    update()
    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', update)
      viewport.removeEventListener('scroll', update)
      container.removeAttribute('data-fade-top')
      container.removeAttribute('data-fade-bottom')
    }
  }, [active])

  return rootRef
}
