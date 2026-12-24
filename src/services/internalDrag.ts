import type { addSelectionContextTag } from './aiContext'
import './internalDrag.css'

export type PromptDrop =
  | { kind: 'selection'; selection: Parameters<typeof addSelectionContextTag>[0] }
  | { kind: 'text'; text: string }
  | { kind: 'file'; name: string; path: string }
  | { kind: 'folder'; name: string; path: string }

const composers = new WeakMap<Element, (item: PromptDrop) => void>()

export function aiDropTarget(target: Element) {
  return target.closest<HTMLElement>('[data-ai-drop-zone]') ?? target.closest<HTMLElement>('[data-ai-prompt-composer]')
}

export function registerComposer(element: Element, accept: (item: PromptDrop) => void) {
  composers.set(element, accept)
  return () => { composers.delete(element) }
}

export function dropIntoComposer(target: Element, item: PromptDrop) {
  const composer = aiDropTarget(target)
  if (composer) composers.get(composer)?.(item)
}

interface DragActions {
  kind: 'tab' | 'file' | 'folder' | 'selection'
  click?: () => void
  move?: (target: Element | null, event: PointerEvent) => void
  finish?: () => void
  drop: (target: Element, event: PointerEvent) => void
}

const dragIcons = {
  tab: 'M3 5h7l2 3h9v11H3z M3 10h18',
  file: 'M6 3h8l5 5v13H6z M14 3v6h5 M9 13h7 M9 17h5',
  folder: 'M2 6h8l2 2h10v11H2z M2 10h20',
  selection: 'M3 12c0-4.5 2.4-7.2 7-8v3c-2.3.7-3.5 2-3.6 4H10v8H3z M14 12c0-4.5 2.4-7.2 7-8v3c-2.3.7-3.5 2-3.6 4H21v8h-7z',
  move: 'M12 3v18 M3 12h18 M9 6l3-3 3 3 M9 18l3 3 3-3 M6 9l-3 3 3 3 M18 9l3 3-3 3',
  copy: 'M9 9h12v12H9z M5 15H3V3h12v2',
  add: 'M12 5v14 M5 12h14',
  split: 'M3 4h18v16H3z M12 4v16 M15 12h4 M17 10l2 2-2 2',
}

function createDragBadge() {
  const badge = document.createElement('div')
  badge.className = 'gm-drag-badge'
  badge.setAttribute('aria-hidden', 'true')
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  const path = document.createElementNS(svg.namespaceURI, 'path')
  svg.append(path)
  const label = document.createElement('span')
  badge.append(svg, label)
  document.body.append(badge)
  return {
    remove: () => badge.remove(),
    show(event: PointerEvent, icon: keyof typeof dragIcons, text: string) {
      if (label.textContent !== text) {
        path.setAttribute('d', dragIcons[icon])
        svg.classList.toggle('is-quote', icon === 'selection')
        label.textContent = text
      }
      const x = event.clientX + (event.clientX > innerWidth - 130 ? -120 : 14)
      const y = event.clientY + (event.clientY > innerHeight - 52 ? -42 : 16)
      badge.style.translate = x + 'px ' + y + 'px'
    },
  }
}

// WebView2 的系统拖放由 Tauri 接管。仅追踪本窗口内从主键开始的手势。
export function trackInternalDrag(start: MouseEvent, source: HTMLElement, actions: DragActions) {
  if (start.button !== 0 || start.shiftKey || start.altKey || start.metaKey || start.ctrlKey) return false
  const controller = new AbortController()
  const options = { capture: true, signal: controller.signal }
  let dragging = false
  let highlight: Element | null = null
  let pointerId: number | undefined
  let badge: ReturnType<typeof createDragBadge> | undefined

  function finish() {
    controller.abort()
    if (pointerId !== undefined && source.hasPointerCapture(pointerId)) source.releasePointerCapture(pointerId)
    highlight?.removeAttribute('data-gm-drop')
    badge?.remove()
    source.removeAttribute('data-gm-dragging')
    actions.finish?.()
  }

  function move(event: PointerEvent) {
    if (!event.isPrimary || event.pointerType !== 'mouse') return
    if (!(event.buttons & 1) || !source.isConnected) return finish()
    if (!dragging) {
      if (Math.hypot(event.clientX - start.clientX, event.clientY - start.clientY) < 5) return
      dragging = true
      pointerId = event.pointerId
      source.setPointerCapture(pointerId)
      source.setAttribute('data-gm-dragging', '')
    }
    const target = document.elementFromPoint(event.clientX, event.clientY)
    const panel = target && aiDropTarget(target)
    const next = panel ?? (actions.kind === 'tab' ? target?.closest('[data-reading-surface="right"]') : null) ?? null
    if (next !== highlight) {
      highlight?.removeAttribute('data-gm-drop')
      highlight = next
      highlight?.setAttribute('data-gm-drop', '')
    }
    if (actions.kind === 'tab' && target?.closest('.gm-document-tabs')) {
      badge?.remove()
      badge = undefined
    } else {
      badge ??= createDragBadge()
      if (panel) {
        if (actions.kind === 'selection') badge.show(event, 'selection', '引用选区')
        else badge.show(event, 'add', '添加到 AI')
      } else if (next) {
        badge.show(event, 'split', '右栏打开')
      } else if (actions.kind === 'selection' && source.matches('.cm-content') && target && source.contains(target)) {
        badge.show(event, event.ctrlKey ? 'copy' : 'move', event.ctrlKey ? '复制选文' : '移动选文')
      } else {
        badge.show(event, actions.kind, { tab: '标签页', file: '文件', folder: '文件夹', selection: '选区' }[actions.kind])
      }
    }
    actions.move?.(target, event)
  }

  function up(event: PointerEvent) {
    if (event.button !== 0 || event.pointerType !== 'mouse') return
    finish()
    if (!source.isConnected) return
    if (!dragging) return actions.click?.()
    // 指针捕获使浏览器在释放后仍向源按钮发送 click，不能误开文件或切换标签。
    const suppress = (click: MouseEvent) => {
      click.preventDefault()
      click.stopImmediatePropagation()
    }
    window.addEventListener('click', suppress, { capture: true, once: true })
    setTimeout(() => window.removeEventListener('click', suppress, true), 0)
    const target = document.elementFromPoint(event.clientX, event.clientY)
    if (target) actions.drop(target, event)
  }

  window.addEventListener('pointermove', move, options)
  window.addEventListener('pointerup', up, options)
  window.addEventListener('pointercancel', finish, options)
  window.addEventListener('pointerdown', finish, options)
  window.addEventListener('blur', finish, { signal: controller.signal })
  window.addEventListener('keydown', event => {
    if (event.key === 'Escape') finish()
  }, options)
  window.addEventListener('dragstart', event => event.preventDefault(), options)
  return true
}
