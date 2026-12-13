import { motion } from 'motion/react'
import { useCallback, useLayoutEffect, useRef, useState, type CSSProperties, type FocusEvent, type ReactNode } from 'react'
import { createMorphingVisibilityMotion, useMorphingMotion, type MorphingContentMotion, type MorphingVisibilityMotion } from '@/components/common/useMorphingMotion'
import {
  getReadingMarkToolbarLayout,
  getReadingMarkToolbarPosition,
  type ReadingMarkToolbarAnchor,
  type ReadingMarkToolbarMode,
  type ReadingMarkToolbarVariant,
} from './ReadingMarkToolbarContent'

export const READING_MARK_TOOLBAR_CLOSE_DELAY = 320

export interface ReadingMarkToolbarContentMotion {
  textContentMotion: MorphingContentMotion
  colorContentMotion: MorphingContentMotion
  triggerMotion: MorphingVisibilityMotion
  actionsMotion: MorphingVisibilityMotion
}

interface ReadingMarkToolbarShellProps {
  anchor: ReadingMarkToolbarAnchor
  variant: ReadingMarkToolbarVariant
  mode: ReadingMarkToolbarMode
  expanded: boolean
  deleteConfirm?: boolean
  /** 用于保留冲突提示等非标准内容的布局宽度。 */
  layoutDeleteConfirm?: boolean
  className?: string
  annotationHoverOverlay?: boolean
  expandOnHover?: boolean
  expandOnFocus?: boolean
  onExpandedChange: (expanded: boolean) => void
  onHoverEnter?: () => void
  onHoverLeave?: () => void
  onFocusOutside?: () => void
  onReducedMotionChange?: (reducedMotion: boolean) => void
  renderContent: (motion: ReadingMarkToolbarContentMotion) => ReactNode
}

export function ReadingMarkToolbarShell({
  anchor,
  variant,
  mode,
  expanded,
  deleteConfirm = false,
  layoutDeleteConfirm = deleteConfirm,
  className,
  annotationHoverOverlay = false,
  expandOnHover = true,
  expandOnFocus = true,
  onExpandedChange,
  onHoverEnter,
  onHoverLeave,
  onFocusOutside,
  onReducedMotionChange,
  renderContent,
}: ReadingMarkToolbarShellProps) {
  const toolbarRef = useRef<HTMLDivElement | null>(null)
  const [stableReady, setStableReady] = useState(true)
  const pointerLeaveHandledRef = useRef(false)
  const modeRef = useRef(mode)
  modeRef.current = mode
  const layout = getReadingMarkToolbarLayout(mode, expanded, layoutDeleteConfirm, variant)
  const position = getReadingMarkToolbarPosition(anchor, layout)
  const previousLayoutRef = useRef(layout)
  const previousLayout = previousLayoutRef.current
  const { borderRadius, height, padding, width } = layout
  useLayoutEffect(() => {
    previousLayoutRef.current = { borderRadius, height, padding, width }
  }, [borderRadius, height, padding, width])
  const morphingMotion = useMorphingMotion(
    { ...previousLayout, left: position.left, top: position.top },
    { ...layout, left: position.left, top: position.top },
  )
  const folded = getReadingMarkToolbarLayout('colors', false, false, variant)
  const open = getReadingMarkToolbarLayout('colors', true, false, variant)
  const foldedPosition = getReadingMarkToolbarPosition(anchor, folded)
  const openPosition = getReadingMarkToolbarPosition(anchor, open)
  const leftCut = foldedPosition.left - folded.width / 2 - (openPosition.left - open.width / 2)
  const topCut = foldedPosition.top - openPosition.top
  const rightCut = open.width - folded.width - leftCut
  const bottomCut = open.height - folded.height - topCut
  const canUseStableColors = mode === 'colors' && !deleteConfirm && !layoutDeleteConfirm
    && !className?.split(/\s+/).includes('is-conflict')
    && Math.min(leftCut, topCut, rightCut, bottomCut) >= -0.001
    && window.innerWidth >= open.width + 16
  const stableColors = canUseStableColors && stableReady
  useLayoutEffect(() => {
    if (!canUseStableColors) setStableReady(false)
  }, [canUseStableColors])
  const px = (value: number) => `${Math.max(0, value)}px`
  const cut = (visible: boolean) => ({
    '--rm-l': px(visible ? 0 : leftCut), '--rm-r': px(visible ? 0 : rightCut),
    '--rm-t': px(visible ? 0 : topCut), '--rm-b': px(visible ? 0 : bottomCut),
  })
  const frame = {
    width: open.width, height: open.height, padding: open.padding, borderRadius: open.borderRadius,
    left: foldedPosition.left, top: foldedPosition.top,
  }
  const surface = stableColors ? {
    initial: { ...frame, ...cut(expanded) },
    animate: { ...frame, ...cut(expanded) },
    transition: morphingMotion.surface.transition,
  } : morphingMotion.surface
  const stageStyle = stableColors ? {
    left: foldedPosition.left, top: foldedPosition.top,
    '--rm-dx': `${openPosition.left - foldedPosition.left}px`,
    '--rm-dy': `${openPosition.top - foldedPosition.top}px`,
    '--rm-trigger-x': `${foldedPosition.left - openPosition.left}px`,
    '--rm-trigger-y': `${foldedPosition.top + folded.height / 2 - openPosition.top - open.height / 2}px`,
  } as CSSProperties : { left: position.left, top: position.top }
  useLayoutEffect(() => {
    onReducedMotionChange?.(morphingMotion.reducedMotion)
  }, [morphingMotion.reducedMotion, onReducedMotionChange])

  const handleHoverEnter = useCallback(() => {
    pointerLeaveHandledRef.current = false
    onHoverEnter?.()
    if (modeRef.current === 'colors' && expandOnHover && !expanded) onExpandedChange(true)
  }, [expandOnHover, expanded, onExpandedChange, onHoverEnter])

  const handlePointerEnter = useCallback(() => {
    pointerLeaveHandledRef.current = false
    onHoverEnter?.()
  }, [onHoverEnter])

  const handleHoverLeave = useCallback(() => {
    if (modeRef.current === 'text') return
    if (toolbarRef.current?.contains(document.activeElement)) return
    onHoverLeave?.()
    onExpandedChange(false)
  }, [onExpandedChange, onHoverLeave])

  const handlePointerLeave = useCallback(() => {
    pointerLeaveHandledRef.current = true
    handleHoverLeave()
  }, [handleHoverLeave])

  const handleMouseLeave = useCallback(() => {
    if (pointerLeaveHandledRef.current) {
      pointerLeaveHandledRef.current = false
      return
    }
    handleHoverLeave()
  }, [handleHoverLeave])

  const handleFocusCapture = useCallback(() => {
    if (modeRef.current === 'colors' && expandOnFocus && !expanded) onExpandedChange(true)
  }, [expandOnFocus, expanded, onExpandedChange])

  const handleBlurCapture = useCallback((event: FocusEvent<HTMLDivElement>) => {
    if (modeRef.current !== 'colors' || event.currentTarget.contains(event.relatedTarget as Node | null)) return
    onFocusOutside?.()
    onExpandedChange(false)
  }, [onExpandedChange, onFocusOutside])

  const toolbarClassName = [
    'gm-reading-mark-toolbar',
    stableColors ? 'is-stable-colors' : '',
    annotationHoverOverlay ? 'gm-annotation-hover-overlay' : '',
    mode === 'text' ? 'is-text' : '',
    expanded ? 'is-expanded' : '',
    deleteConfirm ? 'is-delete-confirm' : '',
    className ?? '',
  ].filter(Boolean).join(' ')

  return (
    <motion.div
      ref={toolbarRef}
      className={toolbarClassName}
      data-annotation-hover-overlay={annotationHoverOverlay ? 'true' : undefined}
      style={stageStyle}
      {...surface}
      onAnimationComplete={() => {
        if (canUseStableColors && !stableReady) setStableReady(true)
      }}
      onPointerEnter={handlePointerEnter}
      onPointerLeave={handlePointerLeave}
      onMouseEnter={handleHoverEnter}
      onMouseLeave={handleMouseLeave}
      onPointerDown={(event) => event.stopPropagation()}
      onMouseDown={(event) => event.stopPropagation()}
      onFocusCapture={handleFocusCapture}
      onBlurCapture={handleBlurCapture}
    >
      {renderContent({
        textContentMotion: morphingMotion.content('delayed'),
        colorContentMotion: morphingMotion.content('standard'),
        triggerMotion: createMorphingVisibilityMotion(!expanded, morphingMotion.reducedMotion),
        actionsMotion: createMorphingVisibilityMotion(expanded, morphingMotion.reducedMotion),
      })}
    </motion.div>
  )
}
