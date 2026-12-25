import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'

export const MODAL_EXIT_MS = 200
export const modalExitDelay = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : MODAL_EXIT_MS

const layers: { root: HTMLElement; previous: Element | null }[] = []
let bodyOverflow = ''
const dialogSelector = '[role="dialog"][aria-modal="true"]'
const focusables = (root: HTMLElement) => [...root.querySelectorAll<HTMLElement>(
  'button, input:not([type=hidden]), select, textarea, a[href], [tabindex]:not([tabindex="-1"])',
)].filter(node => !node.matches(':disabled') && !node.closest('[hidden], [inert], [aria-hidden="true"]') && node.tabIndex >= 0 && (!root.getClientRects().length || node.getClientRects().length > 0))

/** Software dialogs remain present and own keyboard/focus until exit finishes. Native
 * dialogs retain browser top-layer ownership; do not intercept their Escape. */
export function useModalFocus(open: boolean, ref: RefObject<HTMLElement>, onClose: () => void, closing = false) {
  const latest = useRef({ onClose, closing })
  latest.current = { onClose, closing }
  useLayoutEffect(() => {
    const root=ref.current
    root?.toggleAttribute('inert',closing)
    root?.closest(dialogSelector)?.setAttribute('aria-hidden',String(closing))
  }, [open, closing, ref])
  useEffect(() => {
    const root = ref.current
    if (!open || !root) return
    const child = layers.findIndex(layer => root.contains(layer.root))
    const previous = child < 0 ? document.activeElement : layers[child].previous
    const layer = { root, previous }
    if (!layers.length) {
      bodyOverflow = document.body.style.overflow
      document.body.style.overflow = 'hidden'
    }
    layers.splice(child < 0 ? layers.length : child, 0, layer)
    if (child < 0 && !root.contains(previous)) (focusables(root)[0] ?? root).focus({ preventScroll: true })
    const handler = (event: KeyboardEvent) => {
      if (layers[layers.length - 1] !== layer || document.querySelector('dialog[open]')) return
      if (event.defaultPrevented) return
      // Specialized existing dialogs (such as the usage receipt) own their own
      // keyboard lifecycle, even when rendered inside an ordinary dialog.
      const active = document.activeElement
      const activeDialog = active?.closest(dialogSelector)
      if (activeDialog && activeDialog !== root.closest(dialogSelector)) return
      if (latest.current.closing) { event.preventDefault(); event.stopImmediatePropagation(); return }
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopImmediatePropagation()
        latest.current.onClose()
      } else if (event.key === 'Tab') {
        const items = focusables(root), first = items[0], last = items[items.length - 1]
        if (!first || !root.contains(active) ||
          (event.shiftKey ? active === first : active === last)) {
          event.preventDefault()
          const target = event.shiftKey ? last ?? root : first ?? root
          target.focus({ preventScroll: true })
        }
      }
    }
    document.addEventListener('keydown', handler, true)
    return () => {
      document.removeEventListener('keydown', handler, true)
      const index = layers.indexOf(layer)
      const top = index === layers.length - 1
      if (index >= 0) {
        const next = layers[index + 1]
        if (next && root.contains(next.previous)) next.previous = layer.previous
        layers.splice(index, 1)
      }
      const parent = layers[layers.length - 1]?.root
      if (!parent) document.body.style.overflow = bodyOverflow
      const target = layer.previous
      if (top) {
        if (target instanceof HTMLElement && target.isConnected && (!parent || parent.contains(target))) target.focus({ preventScroll: true })
        else if (parent?.isConnected) (focusables(parent)[0] ?? parent).focus({ preventScroll: true })
      }
    }
  }, [open, ref])
}

/** Keep an ordinary conditional dialog's visual shell mounted during exit. */
export function useModalTransition<T extends HTMLElement = HTMLDivElement>(open: boolean, onClose: () => void) {
  const [retained, setRetained] = useState(open)
  const ref = useRef<T>(null)
  useEffect(() => {
    if (open) { setRetained(true); return }
    if (!retained) return
    const delay = modalExitDelay()
    if (!delay) { setRetained(false); return }
    const timer = window.setTimeout(() => setRetained(false), delay)
    return () => window.clearTimeout(timer)
  }, [open, retained])
  const visible = open || retained, closing = !open && retained
  useModalFocus(visible, ref, onClose, closing)
  return { ref, visible, closing }
}
