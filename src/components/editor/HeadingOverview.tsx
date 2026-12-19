import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react'
import { useSettingsStore } from '@/stores/settingsStore'
import type { MarkdownTocSection } from './MarkdownToc'

const MIN_VISIBLE_ITEMS = 7
const MAX_VISIBLE_ITEMS = 23
const MAX_LABEL_CHARACTERS = 30
const WHEEL_STEP_DELTA = 90
const POINTER_LEAVE_DELAY_MS = 180
const COLLAPSE_DURATION_MS = 210

type InteractionPhase = 'idle' | 'exploring' | 'collapsing' | 'resetting'

function clampIndex(index: number, length: number): number {
  return Math.max(0, Math.min(Math.max(0, length - 1), index))
}

function getBaseBarWidth(level: number, compact: boolean): number {
  return (compact ? [9, 8, 7, 6, 5, 4] : [12, 11, 10, 9, 8, 7])[level - 1] ?? 8
}

function getDisplayHeadingText(text: string): string {
  return text
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\*\*(.*?)\*\*/g, '$1')
    .replace(/__(.*?)__/g, '$1')
    .replace(/~~(.*?)~~/g, '$1')
    .replace(/\*(.*?)\*/g, '$1')
    .replace(/_(.*?)_/g, '$1')
    .trim()
}

function getLabelText(displayText: string): string {
  const characters = Array.from(displayText)
  return characters.length > MAX_LABEL_CHARACTERS
    ? `${characters.slice(0, MAX_LABEL_CHARACTERS).join('')}…`
    : displayText
}

function getRaisedBarWidth(level: number, distance: number, compact: boolean, baseWidth: number): number {
  const ladder = compact ? [30, 25, 20, 15] : [43, 35, 27, 19]
  return Math.max(baseWidth, (ladder[distance] ?? baseWidth) + (level === 1 ? 2 : 0))
}

function HeadingSection({ section, activeHeading, compact = false, left = false }: {
  section: MarkdownTocSection
  activeHeading?: string | null
  compact?: boolean
  left?: boolean
}) {
  const documentFontSize = useSettingsStore((state) => state.editor.fontSize)
  const labelFontSize = Math.max(13, Math.min(16, 13 + (documentFontSize - 16) * 0.25))
  const itemHeight = 24 + (labelFontSize - 13) * 2
  const currentHeading = section.activeHeading !== undefined ? section.activeHeading : activeHeading
  const foundActiveIndex = section.toc.findIndex((item) => item.id === currentHeading)
  const activeIndex = Math.max(0, foundActiveIndex)
  const [focusIndex, setFocusIndex] = useState(activeIndex)
  const [interactionPhase, setInteractionPhase] = useState<InteractionPhase>('idle')
  const [hoveredIndex, setHoveredIndex] = useState<number | null>(null)
  const [visibleCount, setVisibleCount] = useState(15)
  const sectionRef = useRef<HTMLElement>(null)
  const trackRef = useRef<HTMLDivElement>(null)
  const wheelRemainderRef = useRef(0)
  const pointerInitiatedFocusRef = useRef(false)
  const pointerLeaveTimerRef = useRef<number | null>(null)
  const collapseTimerRef = useRef<number | null>(null)
  const resetFrameRef = useRef<number | null>(null)
  const pendingBlurResetRef = useRef(false)
  const previousActiveIndexRef = useRef(activeIndex)
  const centerIndex = clampIndex(focusIndex, section.toc.length)
  const half = Math.floor(visibleCount / 2)
  const navigationStateRef = useRef({ phase: interactionPhase, focusIndex, activeIndex, length: section.toc.length })

  useLayoutEffect(() => {
    const previousActiveIndex = previousActiveIndexRef.current
    previousActiveIndexRef.current = activeIndex
    navigationStateRef.current = { phase: interactionPhase, focusIndex, activeIndex, length: section.toc.length }

    if (previousActiveIndex === activeIndex) return
    if (interactionPhase === 'idle' || interactionPhase === 'resetting') {
      const nextIndex = clampIndex(activeIndex, section.toc.length)
      navigationStateRef.current = { ...navigationStateRef.current, focusIndex: nextIndex }
      setFocusIndex(nextIndex)
    } else if (interactionPhase === 'collapsing') {
      pendingBlurResetRef.current = true
    }
  }, [activeIndex, focusIndex, interactionPhase, section.toc.length])

  const cancelResetSequence = useCallback(() => {
    if (pointerLeaveTimerRef.current !== null) {
      window.clearTimeout(pointerLeaveTimerRef.current)
      pointerLeaveTimerRef.current = null
    }
    if (collapseTimerRef.current !== null) {
      window.clearTimeout(collapseTimerRef.current)
      collapseTimerRef.current = null
    }
    if (resetFrameRef.current !== null) {
      window.cancelAnimationFrame(resetFrameRef.current)
      resetFrameRef.current = null
    }
  }, [])

  const setExplorationFocus = useCallback((index: number) => {
    cancelResetSequence()
    pendingBlurResetRef.current = false
    const navigation = navigationStateRef.current
    const nextIndex = clampIndex(index, navigation.length)
    navigationStateRef.current = { ...navigation, phase: 'exploring', focusIndex: nextIndex }
    setInteractionPhase('exploring')
    setFocusIndex(nextIndex)
  }, [cancelResetSequence])

  const leaveExploration = useCallback(() => {
    const navigation = navigationStateRef.current
    if (navigation.phase !== 'exploring') return

    cancelResetSequence()
    wheelRemainderRef.current = 0
    navigationStateRef.current = { ...navigation, phase: 'collapsing' }
    setInteractionPhase('collapsing')

    const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false
    collapseTimerRef.current = window.setTimeout(() => {
      collapseTimerRef.current = null
      const current = navigationStateRef.current
      if (current.phase !== 'collapsing') return

      const shouldReset = pendingBlurResetRef.current && current.focusIndex !== current.activeIndex
      pendingBlurResetRef.current = false
      if (shouldReset) {
        const resetIndex = clampIndex(current.activeIndex, current.length)
        navigationStateRef.current = { ...current, phase: 'resetting', focusIndex: resetIndex }
        setFocusIndex(resetIndex)
        setInteractionPhase('resetting')
      } else {
        navigationStateRef.current = { ...current, phase: 'idle' }
        setInteractionPhase('idle')
        return
      }

      resetFrameRef.current = window.requestAnimationFrame(() => {
        resetFrameRef.current = null
        const latest = navigationStateRef.current
        if (latest.phase !== 'resetting') return

        navigationStateRef.current = { ...latest, phase: 'idle' }
        setInteractionPhase('idle')
      })
    }, reduceMotion ? 0 : COLLAPSE_DURATION_MS)
  }, [cancelResetSequence])

  useEffect(() => {
    const handleOutsidePointerDown = (event: PointerEvent) => {
      if (!sectionRef.current?.contains(event.target as Node)) leaveExploration()
    }
    window.addEventListener('pointerdown', handleOutsidePointerDown, true)
    window.addEventListener('blur', leaveExploration)
    return () => {
      window.removeEventListener('pointerdown', handleOutsidePointerDown, true)
      window.removeEventListener('blur', leaveExploration)
      cancelResetSequence()
    }
  }, [cancelResetSequence, leaveExploration])

  useEffect(() => {
    const host = sectionRef.current?.closest('.gm-markdown-toc--overview')?.parentElement
    if (!host) return

    const handleDocumentScroll = () => {
      const navigation = navigationStateRef.current
      if (navigation.phase === 'collapsing' || pointerLeaveTimerRef.current !== null) {
        pendingBlurResetRef.current = true
        return
      }
      if (navigation.phase !== 'idle' || navigation.focusIndex === navigation.activeIndex || resetFrameRef.current !== null) return

      resetFrameRef.current = window.requestAnimationFrame(() => {
        resetFrameRef.current = null
        const latest = navigationStateRef.current
        if (latest.phase !== 'idle' || latest.focusIndex === latest.activeIndex) return

        const nextIndex = clampIndex(latest.activeIndex, latest.length)
        navigationStateRef.current = { ...latest, focusIndex: nextIndex }
        setFocusIndex(nextIndex)
      })
    }

    host.addEventListener('scroll', handleDocumentScroll, true)
    return () => {
      host.removeEventListener('scroll', handleDocumentScroll, true)
      if (resetFrameRef.current !== null) {
        window.cancelAnimationFrame(resetFrameRef.current)
        resetFrameRef.current = null
      }
    }
  }, [])

  useEffect(() => {
    const track = trackRef.current
    if (!track) return
    const update = () => {
      const height = track.clientHeight || 360
      let count = Math.floor(height / itemHeight)
      if (count % 2 === 0) count -= 1
      setVisibleCount(Math.max(MIN_VISIBLE_ITEMS, Math.min(MAX_VISIBLE_ITEMS, count)))
    }
    update()
    const observer = new ResizeObserver(update)
    observer.observe(track)
    return () => observer.disconnect()
  }, [itemHeight])

  const focusHeading = (index: number) => {
    const nextIndex = clampIndex(index, navigationStateRef.current.length)
    setExplorationFocus(nextIndex)
    requestAnimationFrame(() => {
      trackRef.current?.querySelector<HTMLButtonElement>(`[data-heading-index="${nextIndex}"]`)?.focus()
    })
  }

  useEffect(() => {
    const sectionElement = sectionRef.current
    if (!sectionElement) return
    const handleWheel = (event: globalThis.WheelEvent) => {
      event.preventDefault()
      event.stopPropagation()

      const scale = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 120 : 1
      const delta = event.deltaY * scale
      let steps = 0
      if (Math.abs(delta) >= WHEEL_STEP_DELTA) {
        steps = Math.sign(delta) * Math.max(1, Math.min(5, Math.round(Math.abs(delta) / 120)))
        wheelRemainderRef.current = 0
      } else {
        wheelRemainderRef.current += delta
        const rawSteps = Math.trunc(wheelRemainderRef.current / WHEEL_STEP_DELTA)
        if (rawSteps === 0) return
        steps = Math.max(-5, Math.min(5, rawSteps))
        wheelRemainderRef.current -= rawSteps * WHEEL_STEP_DELTA
      }

      const navigation = navigationStateRef.current
      setExplorationFocus(navigation.focusIndex + steps)
    }
    const handleHeadingGapWheel = (event: globalThis.WheelEvent) => {
      if (event.defaultPrevented || sectionElement.contains(event.target as Node)) return
      if (navigationStateRef.current.phase !== 'exploring') return

      const raisedItems = Array.from(sectionElement.querySelectorAll<HTMLButtonElement>('[data-raised="true"]'))
      for (let index = 0; index < raisedItems.length - 1; index += 1) {
        const current = raisedItems[index]
        const next = raisedItems[index + 1]
        const currentLabel = current.querySelector<HTMLElement>('.gm-heading-overview-label')
        const nextLabel = next.querySelector<HTMLElement>('.gm-heading-overview-label')
        if (!currentLabel || !nextLabel) continue

        const currentRect = current.getBoundingClientRect()
        const nextRect = next.getBoundingClientRect()
        const currentLabelRect = currentLabel.getBoundingClientRect()
        const nextLabelRect = nextLabel.getBoundingClientRect()
        const currentCenter = currentRect.top + currentRect.height / 2
        const nextCenter = nextRect.top + nextRect.height / 2
        const left = Math.max(Math.min(currentRect.left, currentLabelRect.left), Math.min(nextRect.left, nextLabelRect.left))
        const right = Math.min(Math.max(currentRect.right, currentLabelRect.right), Math.max(nextRect.right, nextLabelRect.right))

        if (
          event.clientY >= Math.min(currentCenter, nextCenter)
          && event.clientY <= Math.max(currentCenter, nextCenter)
          && event.clientX >= left
          && event.clientX <= right
        ) {
          handleWheel(event)
          return
        }
      }
    }
    sectionElement.addEventListener('wheel', handleWheel, { passive: false })
    window.addEventListener('wheel', handleHeadingGapWheel, { capture: true, passive: false })
    return () => {
      sectionElement.removeEventListener('wheel', handleWheel)
      window.removeEventListener('wheel', handleHeadingGapWheel, true)
    }
  }, [setExplorationFocus])

  const start = Math.max(0, centerIndex - half)
  const items = section.toc.slice(start, Math.min(section.toc.length, centerIndex + half + 1))
  const entries = items.map((item, itemOffset) => {
    const index = start + itemOffset
    const offset = index - centerIndex
    const distance = Math.abs(offset)
    const baseWidth = getBaseBarWidth(item.level, compact)
    return {
      item,
      index,
      offset,
      distance,
      baseWidth,
      raisedWidth: getRaisedBarWidth(item.level, distance, compact, baseWidth),
    }
  })
  const collapsedHitWidth = entries.reduce((width, entry) => Math.max(width, entry.baseWidth), 0)
  const expandedHitWidth = entries.reduce(
    (width, entry) => Math.max(width, entry.distance <= 3 ? entry.raisedWidth : entry.baseWidth),
    0,
  )
  return (
    <section
      ref={sectionRef}
      className={`gm-heading-overview-section ${left ? 'gm-heading-overview-section--left' : ''}`}
      aria-label={section.title}
      data-exploring={interactionPhase === 'exploring' || undefined}
      data-resetting={interactionPhase === 'resetting' || undefined}
      onPointerDownCapture={() => {
        pointerInitiatedFocusRef.current = true
      }}
      onPointerUpCapture={() => {
        pointerInitiatedFocusRef.current = false
      }}
      onPointerCancelCapture={() => {
        pointerInitiatedFocusRef.current = false
      }}
      onPointerEnter={() => {
        const navigation = navigationStateRef.current
        setExplorationFocus(navigation.focusIndex)
      }}
      onPointerLeave={() => {
        wheelRemainderRef.current = 0
        pointerInitiatedFocusRef.current = false
        setHoveredIndex(null)
        if (navigationStateRef.current.phase === 'exploring' && pointerLeaveTimerRef.current === null) {
          pointerLeaveTimerRef.current = window.setTimeout(leaveExploration, POINTER_LEAVE_DELAY_MS)
        }
      }}
      onFocusCapture={() => {
        if (pointerInitiatedFocusRef.current) return
        const navigation = navigationStateRef.current
        setExplorationFocus(navigation.focusIndex)
      }}
      onBlurCapture={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) leaveExploration()
      }}
      onKeyDown={(event) => {
        if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
        event.preventDefault()
        event.stopPropagation()
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? section.toc.length - 1
          : centerIndex + (event.key === 'ArrowDown' ? 1 : -1)
        focusHeading(next)
      }}
    >
      <div
        aria-hidden="true"
        className="gm-heading-overview-hover-area"
        style={{
          top: 0,
          width: `${interactionPhase === 'exploring' ? expandedHitWidth : collapsedHitWidth}px`,
          height: '100%',
        }}
      />
      <div ref={trackRef} className="gm-heading-overview-track" aria-label={section.title}>
        {entries.map(({ item, index, offset, distance, baseWidth, raisedWidth }) => {
          const raised = interactionPhase === 'exploring' && distance <= 3
          const isCurrent = item.id === currentHeading
          const isCentered = index === centerIndex
          const headingText = getDisplayHeadingText(item.text)

          return (
            <button
              key={`${item.id}-${item.line}`}
              type="button"
              data-heading-index={index}
              data-heading-level={item.level}
              data-current={isCurrent || undefined}
              data-raised={raised || undefined}
              data-centered={interactionPhase === 'exploring' && isCentered || undefined}
              data-pointer-focused={raised && hoveredIndex === index || undefined}
              tabIndex={index === centerIndex ? 0 : -1}
              aria-label={`H${item.level} ${headingText}`}
              aria-current={isCurrent ? 'location' : undefined}
              className="gm-heading-overview-item"
              style={{
                '--gm-heading-base-width': `${baseWidth}px`,
                '--gm-heading-raised-width': `${raisedWidth}px`,
                '--gm-heading-hit-width': `${raised ? raisedWidth : baseWidth}px`,
                '--gm-heading-tint': `${Math.max(28, 48 - distance * 7)}%`,
                '--gm-heading-font-size': `${labelFontSize}px`,
                transform: `translateY(calc(${offset * itemHeight}px - 50%))`,
              } as CSSProperties}
              onFocus={() => {
                if (!pointerInitiatedFocusRef.current) setExplorationFocus(index)
              }}
              onPointerEnter={() => {
                if (raised) setHoveredIndex(index)
              }}
              onPointerLeave={() => {
                setHoveredIndex((current) => current === index ? null : current)
              }}
              onClick={(event) => {
                if (!raised) return
                event.preventDefault()
                event.stopPropagation()
                setExplorationFocus(index)
                section.onHeadingClick(item)
              }}
            >
              <span className="gm-heading-overview-label"><span className="gm-heading-overview-label-text">{getLabelText(headingText)}</span></span>
              <span className="gm-heading-overview-mark" aria-hidden="true" />
            </button>
          )
        })}
        <span className="sr-only" aria-live="polite">
          {getDisplayHeadingText(section.toc[centerIndex]?.text ?? '')}
        </span>
      </div>
    </section>
  )
}

export function HeadingOverview({ sections, activeHeading, dualPreview = false }: {
  sections: MarkdownTocSection[]
  activeHeading?: string | null
  dualPreview?: boolean
}) {
  const compact = sections.length > 1
  return (
    <nav aria-label="文档标题导航" className={`gm-heading-overview ${dualPreview ? 'gm-heading-overview--dual' : ''}`}>
      {sections.map((section) => <HeadingSection key={section.key} section={section} activeHeading={activeHeading} compact={compact} left={dualPreview && section.key.startsWith('left-')} />)}
    </nav>
  )
}
