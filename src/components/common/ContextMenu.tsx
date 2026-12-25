import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type ButtonHTMLAttributes, type HTMLAttributes, type MutableRefObject, type ReactNode, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { ChevronRight } from 'lucide-react'

const MENU_OPTION_FEEDBACK_CLASS = 'gm-menu-option'
type SubmenuScope = { menuRef: RefObject<HTMLDivElement>; submenuRef: RefObject<HTMLDivElement>; closeSubmenuRef: MutableRefObject<((restoreFocus?: boolean) => void) | null> }
const MenuScope = createContext<SubmenuScope | null>(null)

// Conditional callers unmount the menu immediately. Retain only a short-lived,
// inert visual copy, never a live React subtree that could intercept input.
function exitSnapshot(menu:HTMLDivElement,kind:'root'|'submenu'){
  if(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches||typeof menu.animate!=='function')return
  const copy=menu.cloneNode(true) as HTMLDivElement
  copy.removeAttribute('data-context-menu')
  copy.removeAttribute('data-context-submenu')
  copy.classList.remove('animate-context-menu-in','gm-context-submenu-enter')
  copy.setAttribute('data-menu-exit',kind)
  copy.setAttribute('aria-hidden','true')
  copy.inert=true
  copy.style.pointerEvents='none'
  for(const item of [copy,...Array.from(copy.querySelectorAll('[id]'))])item.removeAttribute('id')
  queueMicrotask(()=>{
    // StrictMode's simulated cleanup isn't a real close. A new surface wins.
    const selector=kind==='root'?'[data-context-menu]':'[data-context-submenu]'
    if(menu.isConnected||document.querySelector(selector))return
    document.body.append(copy)
    setTimeout(()=>copy.remove(),80)
    copy.animate([{opacity:1},{opacity:0}],{duration:80,easing:'ease-out',fill:'forwards'})
  })
}

export interface ContextMenuPosition {
  x: number
  y: number
}

interface ContextMenuProps extends Omit<HTMLAttributes<HTMLDivElement>, 'role' | 'style'> {
  position?: ContextMenuPosition
  anchor?: HTMLElement | null
  placement?: 'bottom-start' | 'bottom-end' | 'top-end'
  onClose: () => void
  minWidth?: number
  maxWidth?: number
  role?: 'menu' | 'listbox' | 'dialog'
}

export function ContextMenu({ position, anchor, placement = 'bottom-start', onClose, children, minWidth = 160, maxWidth, role = 'menu', className = '', ...props }: ContextMenuProps) {
  const menuRef = useRef<HTMLDivElement>(null)
  const submenuRef = useRef<HTMLDivElement>(null)
  const closeSubmenuRef = useRef<((restoreFocus?: boolean) => void) | null>(null)
  const closeRef = useRef(onClose)
  closeRef.current = onClose
  const originRef = useRef(anchor ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null))
  const restoreFocusRef = useRef(true)
  const [adjusted, setAdjusted] = useState(position ?? { x: 0, y: 0 })

  useLayoutEffect(()=>{
    const menu=menuRef.current
    document.querySelector('[data-menu-exit="root"]')?.remove()
    return ()=>{if(menu&&menu.getAttribute('role')!=='dialog')exitSnapshot(menu,'root')}
  },[])

  useLayoutEffect(() => {
    const menu = menuRef.current
    if (!menu) return
    const margin = 8
    const width = menu.offsetWidth
    const height = menu.offsetHeight
    const rect = anchor?.getBoundingClientRect()
    const preferAbove = placement === 'top-end'
    const sourceX = rect ? (placement === 'bottom-start' ? rect.left : rect.right - width) : position?.x ?? margin
    const below = rect ? rect.bottom + 4 : position?.y ?? margin
    const above = rect ? rect.top - height - 4 : below - height
    const preferredY = preferAbove && above >= margin ? above
      : below + height > window.innerHeight - margin && above >= margin ? above : below
    const x = Math.max(margin, Math.min(sourceX, window.innerWidth - width - margin))
    const y = Math.max(margin, Math.min(preferredY, window.innerHeight - height - margin))
    setAdjusted((current) => current.x === x && current.y === y ? current : { x, y })
  }, [anchor, placement, position?.x, position?.y, children, minWidth, maxWidth, role])

  useLayoutEffect(() => {
    const menu = menuRef.current
    if (!menu) return
    const selected = menu.querySelector<HTMLElement>('[data-menu-item]:not(:disabled)[data-selected="true"]')
    const first = role === 'dialog'
      ? menu.querySelector<HTMLElement>('input:not(:disabled), textarea:not(:disabled), select:not(:disabled), [contenteditable="true"]')
        ?? menu.querySelector<HTMLElement>('button:not(:disabled), [tabindex="0"]')
      : menu.querySelector<HTMLElement>('[data-menu-item]:not(:disabled)')
    const target = selected ?? first ?? menu
    target.focus({ preventScroll: true })
    target.scrollIntoView?.({ block: 'nearest' })
  }, [role])

  useEffect(() => {
    const menu = menuRef.current
    const outside = (event: Event) => {
      if (event.target instanceof Node && (menu?.contains(event.target) || submenuRef.current?.contains(event.target) || anchor?.contains(event.target))) return
      restoreFocusRef.current = false
      closeRef.current()
    }
    const scroll = (event: Event) => {
      if (event.target instanceof Node && submenuRef.current?.contains(event.target)) return
      if (event.target instanceof Node && menu?.contains(event.target)) {
        closeSubmenuRef.current?.()
        return
      }
      closeRef.current()
    }
    const resize = () => closeRef.current()
    const key = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopImmediatePropagation()
        if (closeSubmenuRef.current) closeSubmenuRef.current(true)
        else closeRef.current()
        return
      }
      const target = event.target instanceof HTMLElement ? event.target : null
      const inSubmenu = !!target && !!submenuRef.current?.contains(target)
      if (!target || (!menu?.contains(target) && !inSubmenu) || role === 'dialog') return
      if (inSubmenu && event.key === 'ArrowLeft') {
        event.preventDefault()
        event.stopImmediatePropagation()
        closeSubmenuRef.current?.(true)
        return
      }
      if (event.key === 'Tab') {
        originRef.current?.focus({ preventScroll: true })
        closeRef.current()
        return
      }
      if (target.closest('input, textarea, select, [contenteditable="true"], [role="slider"], [role="spinbutton"]')) return
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
      const items = Array.from((inSubmenu ? submenuRef.current : menu)?.querySelectorAll<HTMLButtonElement>('[data-menu-item]:not(:disabled)') ?? [])
      if (!items.length) return
      event.preventDefault()
      event.stopImmediatePropagation()
      const index = items.findIndex((item) => item === document.activeElement)
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
        : (index + (event.key === 'ArrowUp' ? -1 : 1) + items.length) % items.length
      items[next].focus({ preventScroll: true })
      items[next].scrollIntoView?.({ block: 'nearest' })
    }
    window.addEventListener('pointerdown', outside, true)
    window.addEventListener('click', outside)
    window.addEventListener('scroll', scroll, true)
    window.addEventListener('resize', resize)
    window.addEventListener('keydown', key, true)
    return () => {
      window.removeEventListener('pointerdown', outside, true)
      window.removeEventListener('click', outside)
      window.removeEventListener('scroll', scroll, true)
      window.removeEventListener('resize', resize)
      window.removeEventListener('keydown', key, true)
    }
  }, [anchor, role])

  useEffect(() => {
    const menu = menuRef.current
    const origin = originRef.current
    return () => {
      if (restoreFocusRef.current && origin?.isConnected && (menu?.contains(document.activeElement) || document.activeElement === document.body)) {
        origin.focus({ preventScroll: true })
      }
    }
  }, [])

  return createPortal(
    <div
      {...props}
      ref={menuRef}
      role={role}
      tabIndex={-1}
      data-context-menu="true"
      className={`gm-menu-surface fixed z-[1100] max-h-[70vh] overflow-y-auto rounded-[var(--gm-radius-floating)] border bg-gm-surface-elevated animate-context-menu-in ${role === 'dialog' ? 'p-2' : 'py-1.5'} ${className}`}
      style={{ left: adjusted.x, top: adjusted.y, minWidth: Math.min(minWidth, window.innerWidth - 16), maxWidth: Math.min(maxWidth ?? window.innerWidth - 16, window.innerWidth - 16) }}
      onClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => event.stopPropagation()}
    >
      <MenuScope.Provider value={{ menuRef, submenuRef, closeSubmenuRef }}>{children}</MenuScope.Provider>
    </div>,
    document.body,
  )
}

export function ContextMenuSubmenu({ label, children }: { label: string; children: ReactNode }) {
  const scope = useContext(MenuScope)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const entranceRef = useRef<Animation | null>(null)
  const [open, setOpen] = useState(false)
  const [keyboardOpen, setKeyboardOpen] = useState(false)
  const [position, setPosition] = useState({ x: 0, y: 0, direction: 'right' as 'left' | 'right' })
  const cancelClose = () => { if (timerRef.current) clearTimeout(timerRef.current); timerRef.current = null }
  const scheduleClose = () => { cancelClose(); timerRef.current = setTimeout(() => setOpen(false), 200) }
  const show = (keyboard: boolean) => {
    cancelClose()
    scope?.closeSubmenuRef.current?.()
    setKeyboardOpen(keyboard)
    setOpen(true)
  }

  useLayoutEffect(()=>{
    if(!open)return
    const menu=scope?.submenuRef.current
    document.querySelector('[data-menu-exit="submenu"]')?.remove()
    return ()=>{if(menu)exitSnapshot(menu,'submenu')}
  },[open,scope?.submenuRef])
  useEffect(() => () => cancelClose(), [])
  useLayoutEffect(() => {
    if (!open) { entranceRef.current?.cancel(); entranceRef.current = null }
  }, [open])
  useEffect(() => () => entranceRef.current?.cancel(), [])
  useLayoutEffect(() => {
    if (!open || !scope?.submenuRef.current || !triggerRef.current || !scope.menuRef.current) return
    const menu = scope.submenuRef.current
    const parent = scope.menuRef.current.getBoundingClientRect()
    const trigger = triggerRef.current.getBoundingClientRect()
    const margin = 8
    const width = menu.offsetWidth
    const height = menu.offsetHeight
    const fitsRight = parent.right + width <= window.innerWidth - margin
    const x = fitsRight ? parent.right - 1 : Math.max(margin, parent.left - width + 1)
    const y = Math.max(margin, Math.min(trigger.top, window.innerHeight - height - margin))
    setPosition(current => current.x === x && current.y === y && current.direction === (fitsRight ? 'right' : 'left') ? current : { x, y, direction: fitsRight ? 'right' : 'left' })
    if (!entranceRef.current && !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches && typeof menu.animate === 'function') {
      entranceRef.current = menu.animate(keyboardOpen
        ? [{ opacity: .8 }, { opacity: 1 }]
        : [{ opacity: .8, translate: fitsRight ? '-3px 0' : '3px 0' }, { opacity: 1, translate: '0 0' }],
        { duration: 90, easing: 'ease-out' })
    }
    const close = (restoreFocus?: boolean) => { setOpen(false); if (restoreFocus) triggerRef.current?.focus({ preventScroll: true }) }
    scope.closeSubmenuRef.current = close
    if (keyboardOpen) menu.querySelector<HTMLButtonElement>('[data-menu-item]:not(:disabled)')?.focus({ preventScroll: true })
    return () => { if (scope.closeSubmenuRef.current === close) scope.closeSubmenuRef.current = null }
  }, [open, keyboardOpen, scope])

  return <>
    <ContextMenuItem aria-haspopup="menu" aria-expanded={open} onPointerEnter={() => show(false)} onPointerLeave={scheduleClose} onClick={() => show(true)} onKeyDown={(event) => { if (event.key === 'ArrowRight') { event.preventDefault(); show(true) } }}>
      <span ref={(node) => { triggerRef.current = node?.closest('button') ?? null }} className="flex items-center justify-between">{label}<ChevronRight size={14} /></span>
    </ContextMenuItem>
    {open && scope && createPortal(
      <div ref={scope.submenuRef} role="menu" aria-label={label} data-context-submenu="true" data-open-direction={position.direction} data-keyboard-open={keyboardOpen} onPointerEnter={cancelClose} onPointerLeave={scheduleClose} className="gm-menu-surface gm-context-submenu-enter fixed z-[1101] max-h-[70vh] min-w-[168px] overflow-y-auto rounded-[var(--gm-radius-floating)] border bg-gm-surface-elevated py-1.5" style={{ left: position.x, top: position.y }}>
        {children}
      </div>, document.body,
    )}
  </>
}

export function ContextMenuItem({
  children,
  onClick,
  disabled = false,
  selected = false,
  danger = false,
  role = 'menuitem',
  className = '',
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & { selected?: boolean; danger?: boolean }) {
  if (!children) return null

  return (
    <button
      {...props}
      type="button"
      role={role}
      data-menu-item="true"
      data-selected={selected || undefined}
      data-danger={danger || undefined}
      aria-checked={role === 'menuitemradio' || role === 'menuitemcheckbox' ? selected : undefined}
      aria-selected={role === 'option' ? selected : undefined}
      onClick={onClick}
      disabled={disabled}
      className={`${MENU_OPTION_FEEDBACK_CLASS} mx-1.5 flex w-[calc(100%-0.75rem)] items-center gap-2 rounded-[var(--gm-radius-control)] px-2 py-1.5 text-left text-[15px] font-normal leading-normal text-gm-text disabled:cursor-not-allowed ${className}`}
    >
      <span className="min-w-0 flex-1">{children}</span>
      {selected && <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="shrink-0"><path d="m5 12 4 4L19 6" /></svg>}
    </button>
  )
}

export function ContextMenuGroupTitle({
  children,
}: {
  children: React.ReactNode
  variant?: 'default' | 'strong'
}) {
  return (
    <div className="gm-menu-group-title mx-1.5 mt-1 flex items-center gap-2 px-2 py-1 text-micro font-semibold text-gm-text-secondary">
      {children}
    </div>
  )
}

export function ContextMenuSeparator() {
  return <div role="separator" className="h-2" />
}
