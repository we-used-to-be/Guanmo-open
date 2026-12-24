import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react'
import { useSettingsStore } from '@/stores/settingsStore'
import type { MarkdownTocSection } from './MarkdownToc'

type Phase = 'rest' | 'capsule' | 'open' | 'closing'
const DWELL = 350
const EXIT_GRACE = 120
const MORPH = 320
const reduced = () => !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches

function headingText(text: string) {
  return text.replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]*)`/g, '$1').replace(/(\*\*|__|~~)(.*?)\1/g, '$2')
    .replace(/\*(.*?)\*/g, '$1').replace(/_(.*?)_/g, '$1').trim()
}

// Build branches from *actual* parents: an H2 followed by an H5 is a single edge.
function treeBranches(items: MarkdownTocSection['toc']) {
  const parents: number[] = [], more: boolean[] = [], stack: number[] = []
  const tail = new Map<number, number>()
  items.forEach((item, i) => {
    while (stack.length && items[stack[stack.length - 1]].level >= item.level) stack.pop()
    const parent = stack.length ? stack[stack.length - 1] : -1
    parents.push(parent)
    const previous = tail.get(parent)
    if (previous !== undefined) more[previous] = true
    tail.set(parent, i)
    stack.push(i)
  })
  return parents.map((p, i) => {
    const bits: string[] = []
    if (p >= 0) bits.push(more[i] ? 'fork' : 'end')
    while (p >= 0 && parents[p] >= 0) {
      bits.unshift(more[p] ? 'stem' : 'space')
      p = parents[p]
    }
    return bits
  })
}

// Wrapped rows have variable heights; find the real row crossing the viewport midpoint.
function middleRow(el: HTMLElement) {
  if (!el.clientHeight || !el.children.length) return null
  const y = el.scrollTop + el.clientHeight / 2
  let lo = 0, hi = el.children.length - 1
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    const row = el.children[mid] as HTMLElement
    if (row.offsetTop + row.offsetHeight <= y) lo = mid + 1
    else hi = mid
  }
  return lo
}

function HeadingSection({ section, activeHeading, compact, side }: {
  section: MarkdownTocSection
  activeHeading?: string | null
  compact: boolean
  side?: 'left' | 'right'
}) {
  const fontSize = useSettingsStore(s => s.editor.fontSize)
  const labelSize = Math.max(13, Math.min(16, 13 + (fontSize - 16) * .25))
  const branches = useMemo(() => treeBranches(section.toc), [section.toc])
  const active = section.activeHeading === undefined ? activeHeading : section.activeHeading
  const index = section.toc.findIndex(item => item.id === active)
  const center = Math.max(index, 0)
  const [phase, setPhase] = useState<Phase>('rest')
  const [browseCenter, setBrowseCenter] = useState<number | null>(null)
  const [fade, setFade] = useState({ top: false, bottom: false })
  const railCenter = Math.min(browseCenter ?? center, Math.max(0, section.toc.length - 1))
  const root = useRef<HTMLElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const timer = useRef<number>()
  const restore = useRef<number | null>(null)
  const engaged = useRef(false)
  const navigating = useRef(false)
  const manualScroll = useRef(false)
  const id = useId()
  const clear = useCallback(() => window.clearTimeout(timer.current), [])
  const open = useCallback(() => { clear(); setPhase('open') }, [clear])
  const close = useCallback(() => {
    clear()
    if (list.current?.contains(document.activeElement)) trigger.current?.focus({ preventScroll: true })
    const el = list.current
    if (el && manualScroll.current) {
      restore.current = el.scrollTop
      setBrowseCenter(middleRow(el))
    }
    engaged.current = false
    manualScroll.current = false
    setPhase(value => value === 'open' || value === 'closing' ? 'closing' : 'rest')
  }, [clear])
  const activeOffset = useCallback(() => {
    const el = list.current
    const row = el?.children[center] as HTMLElement | undefined
    return el && row ? Math.max(0, Math.min(el.scrollHeight - el.clientHeight,
      row.offsetTop + (row.offsetHeight - el.clientHeight) / 2)) : 0
  }, [center])
  const updateFade = useCallback(() => {
    const el = list.current
    if (!el) return
    const top = el.scrollTop > 1
    const bottom = el.scrollHeight - el.clientHeight - el.scrollTop > 1
    setFade(previous => previous.top === top && previous.bottom === bottom ? previous : { top, bottom })
  }, [])

  // Never scroll the card as it closes: its real viewport determines the folded markers.
  useLayoutEffect(() => {
    if (phase === 'open' && list.current) {
      list.current.scrollTop = restore.current ?? activeOffset()
      updateFade()
    }
    if (phase === 'closing') {
      const t = window.setTimeout(() => setPhase('rest'), reduced() ? 0 : MORPH)
      return () => window.clearTimeout(t)
    }
  }, [phase, activeOffset, updateFade])

  useLayoutEffect(() => {
    const el = list.current
    if (!el || phase !== 'open') return
    updateFade()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(updateFade)
    observer.observe(el)
    Array.from(el.children).forEach(child => observer.observe(child))
    return () => observer.disconnect()
  }, [phase, section.toc, updateFade])

  useEffect(() => {
    const node = root.current
    const host = node?.closest('.gm-markdown-toc--overview')?.parentElement
    if (!node || !host) return
    const onScroll = (event: Event) => {
      const target = event.target
      if (!(target instanceof HTMLElement)) return
      const surface = target.closest<HTMLElement>('[data-reading-surface]')
      if (!surface || (side && surface.dataset.readingSurface !== side)) return
      // Ignore nested code blocks, menus and the other preview pane.
      if (target !== surface && !target.matches('.cm-scroller')) return
      if (phase === 'open' && list.current) {
        restore.current = list.current.scrollTop
        manualScroll.current = true
        return
      }
      manualScroll.current = false
      restore.current = null
      setBrowseCenter(null)
    }
    const outside = (event: PointerEvent) => { if (!node.contains(event.target as Node)) close() }
    host.addEventListener('scroll', onScroll, true)
    window.addEventListener('pointerdown', outside, true)
    window.addEventListener('blur', close)
    return () => {
      host.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('pointerdown', outside, true)
      window.removeEventListener('blur', close)
    }
  }, [side, phase, activeOffset, close])

  useEffect(() => clear, [clear])
  const start = Math.max(0, railCenter - 8)
  const end = Math.min(section.toc.length, railCenter + 9)
  const showList = phase === 'open' || phase === 'closing'
  const focusRow = (n: number) => {
    const el = list.current
    const row = el?.children[Math.max(0, Math.min(section.toc.length - 1, n))] as HTMLButtonElement | undefined
    if (el && row) {
      row.focus({ preventScroll: true })
      if (row.offsetTop < el.scrollTop) el.scrollTop = row.offsetTop
      else if (row.offsetTop + row.offsetHeight > el.scrollTop + el.clientHeight)
        el.scrollTop = row.offsetTop + row.offsetHeight - el.clientHeight
      restore.current = el.scrollTop
      manualScroll.current = true
    }
  }
  const keys = (e: KeyboardEvent<HTMLElement>) => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); return }
    if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(e.key)) return
    e.preventDefault()
    const i = Number((e.target as HTMLElement).dataset.index ?? center)
    const next = e.key === 'Home' ? 0 : e.key === 'End' ? section.toc.length - 1
      : e.target === trigger.current ? center : i + (e.key === 'ArrowDown' ? 1 : -1)
    open()
    requestAnimationFrame(() => focusRow(next))
  }

  return <section ref={root} aria-label={section.title} data-phase={phase}
    className={'gm-heading-overview-section' + (side === 'left' ? ' gm-heading-overview-section--left' : '')}
    style={{ '--overview-font': labelSize + 'px' } as CSSProperties}
    onPointerEnter={e => {
      if (e.pointerType === 'touch') return
      clear()
      if (phase === 'closing') { open(); return }
      if (phase === 'rest' || phase === 'capsule') { setPhase('capsule'); timer.current = window.setTimeout(open, DWELL) }
    }}
    onPointerLeave={() => {
      clear()
      if (phase === 'capsule') { setPhase('rest'); return }
      if (phase === 'open' && !(engaged.current && root.current?.contains(document.activeElement)))
        timer.current = window.setTimeout(close, EXIT_GRACE)
    }}
    onPointerDownCapture={() => { engaged.current = false }}
    onKeyDownCapture={() => { engaged.current = true }}
    onBlur={e => { if (!navigating.current && !e.currentTarget.contains(e.relatedTarget as Node | null)) close() }}
    onKeyDown={keys}>
    <div className="gm-overview-shell">
      <button type="button" className="gm-overview-trigger" ref={trigger}
        aria-label={`展开${section.title}`} aria-expanded={phase === 'open'} aria-controls={id}
        onClick={() => { open(); if (engaged.current) requestAnimationFrame(() => focusRow(center)) }}>
        {section.toc.slice(start, end).map((item, offset) =>
          <span aria-hidden="true" data-marker={item.id} key={item.id} data-current={item.id === active || undefined}
            style={{ top: `calc(50% + ${(start + offset - railCenter) * 12}px)`,
              width: compact ? 9 : 11 }} />)}
      </button>
      {showList && <div className="gm-overview-panel" aria-hidden={phase !== 'open'}>
        <div id={id} className="gm-overview-list" ref={list}
          data-fade-top={fade.top || undefined} data-fade-bottom={fade.bottom || undefined}
          onWheel={() => { manualScroll.current = true }} onPointerDown={() => { manualScroll.current = true }}
          onScroll={e => {
            if (phase === 'open' && manualScroll.current) restore.current = e.currentTarget.scrollTop
            updateFade()
          }}>
          {section.toc.length === 0 && <p>{section.emptyText ?? '无目录'}</p>}
          {section.toc.map((item, i) => <button type="button" key={item.id}
            data-index={i} aria-label={`H${item.level} ${headingText(item.text)}`}
            aria-current={item.id === active ? 'location' : undefined}
            tabIndex={phase === 'open' && i === center ? 0 : -1}
            style={{ paddingInlineStart: 12 + branches[i].length * 14 }}
            onClick={() => {
              if (list.current) {
                restore.current = list.current.scrollTop
                manualScroll.current = true
              }
              navigating.current = true
              try { section.onHeadingClick(item) } finally { navigating.current = false }
            }}>
            {branches[i].length > 0 && <span className="gm-toc-branches" aria-hidden="true">
              {branches[i].map((kind, k) => <i key={k} data-branch={kind} />)}
            </span>}
            {headingText(item.text)}</button>)}
        </div>
      </div>}
    </div>
  </section>
}

export function HeadingOverview({ sections, activeHeading, dualPreview = false }: {
  sections: MarkdownTocSection[]
  activeHeading?: string | null
  dualPreview?: boolean
}) {
  return <nav aria-label="文档标题导航" className={'gm-heading-overview' + (dualPreview ? ' gm-heading-overview--dual' : '')}>
    {sections.map(section => <HeadingSection key={section.key} section={section} activeHeading={activeHeading}
      compact={sections.length > 1} side={dualPreview ? (section.key.startsWith('left-') ? 'left' : 'right') : undefined} />)}
  </nav>
}
