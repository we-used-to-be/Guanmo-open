import { useRef, useCallback, useEffect, useLayoutEffect } from 'react'
import { aiDropTarget } from '@/services/internalDrag'
import { useChatStore } from '@/stores/chatStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { Button } from 'animal-island-ui'
import { AnimatePresence, motion, useReducedMotion, useIsPresent } from 'motion/react'
import { ContextTagChip } from '@/components/common/ContextTagChip'
import { bindAiDropTarget } from './aiDropTarget'
import { ManualToolToggle } from './ManualToolToggle'

interface PromptComposerProps {
  focusRequest?: number
  subtleBorder?: boolean
  onSend: (source?: HTMLElement) => void
  streaming: boolean
  onCancel: () => void
  onReasoningModeChange?: (mode: 'off' | 'on') => void
  resetManualToggle?: number
}

function ContextTagList({ children, reducedMotion }: { children: React.ReactNode; reducedMotion: boolean }) {
  const isPresent = useIsPresent()
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (ref.current) ref.current.inert = !isPresent
  }, [isPresent])
  return <motion.div ref={ref} aria-hidden={!isPresent}
    className="relative flex flex-wrap items-center gap-1 px-3 pt-2 pb-1 max-h-[80px] overflow-y-auto"
    exit={{ opacity: 0, height: 0, paddingTop: 0, paddingBottom: 0 }}
    transition={{ duration: reducedMotion ? 0 : 0.18, ease: [0.23, 1, 0.32, 1] }}
    style={{ pointerEvents: isPresent ? undefined : 'none', overflow: isPresent ? undefined : 'hidden' }}>
    {children}
  </motion.div>
}

export function PromptComposer({ onSend, streaming, onCancel, onReasoningModeChange, resetManualToggle, subtleBorder = false, focusRequest = 0 }: PromptComposerProps) {
  const draftInput = useChatStore((s) => s.draftInput)
  const assistantFontSize = useSettingsStore((s) => s.appearance.aiAssistantFontSize)
  const setDraftInput = useChatStore((s) => s.setDraftInput)
  const contextTags = useChatStore((s) => s.contextTags)
  const removeContextTag = useChatStore((s) => s.removeContextTag)
  const clearContextTags = useChatStore((s) => s.clearContextTags)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const composerRef = useRef<HTMLDivElement>(null)
  const heightAnimationRef = useRef<Animation | null>(null)
  const targetHeightRef = useRef<number | null>(null)
  const composingRef = useRef(false)
  const reducedMotion = useReducedMotion() ?? false
  const previousContextTagCountRef = useRef(contextTags.length)

  useEffect(() => {
    if (!streaming) {
      textareaRef.current?.focus()
    }
  }, [streaming, focusRequest])

  useEffect(() => {
    if (contextTags.length > previousContextTagCountRef.current && !streaming) {
      textareaRef.current?.focus()
    }
    previousContextTagCountRef.current = contextTags.length
  }, [contextTags.length, streaming])

  // Measure the natural size after every committed draft, including external
  // edits. The native textarea remains scrollable (and unscaled) during motion.
  const resizeTextarea = useCallback(() => {
    const el = textareaRef.current
    if (!el) return
    const current = el.getBoundingClientRect().height
    const scrollTop = el.scrollTop
    const previousTarget = targetHeightRef.current
    const previousAnimation = heightAnimationRef.current
    const previousTime = previousAnimation?.currentTime
    const previousDuration = previousAnimation?.effect?.getTiming().duration
    const remaining = typeof previousTime === 'number' && typeof previousDuration === 'number'
      ? Math.max(0, previousDuration - previousTime)
      : 120
    previousAnimation?.cancel()
    heightAnimationRef.current = null
    const overflowY = el.style.overflowY
    el.style.overflowY = 'hidden'
    el.style.height = '0px'
    const target = Math.min(120, Math.max(20, el.scrollHeight))
    el.style.overflowY = overflowY
    el.style.height = `${target}px`
    targetHeightRef.current = target
    // Large pastes and IME composition keep their immediate layout.
    // Keep the original deadline when the target height hasn't changed.
    const duration = previousAnimation && previousTarget === target ? remaining : 120
    if (duration > 0 && !reducedMotion && !composingRef.current && previousTarget !== null &&
        current > 0 && Math.abs(current - target) > 1 && Math.abs(current - target) <= 60 &&
        typeof el.animate === 'function') {
      heightAnimationRef.current = el.animate(
        [{ height: `${current}px` }, { height: `${target}px` }],
        { duration, easing: 'cubic-bezier(0.23, 1, 0.32, 1)' },
      )
    }
    // Keep the native caret visible; don't scroll an interior selection to the
    // end. Browsers clamp scrollTop as the viewport grows/shrinks.
    el.scrollTop = document.activeElement === el && el.selectionEnd === el.value.length
      ? el.scrollHeight
      : scrollTop
  }, [reducedMotion])

  useLayoutEffect(() => {
    resizeTextarea()
  }, [draftInput, assistantFontSize, resizeTextarea])

  useEffect(() => {
    const el = textareaRef.current
    if (!el || typeof ResizeObserver === 'undefined') return
    let width = el.getBoundingClientRect().width
    const observer = new ResizeObserver(() => {
      const nextWidth = el.getBoundingClientRect().width
      if (nextWidth === width) return
      width = nextWidth
      resizeTextarea()
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [resizeTextarea])

  useEffect(() => () => heightAnimationRef.current?.cancel(), [])

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing || composingRef.current || e.keyCode === 229) return
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      onSend(composerRef.current?.querySelector<HTMLElement>('[aria-label="发送"]') ?? undefined)
    }
  }

  const handleTextareaInput = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    updateDraft(e.target)
  }

  const focusAfterTagRemoval = () => {
    if (!streaming && composerRef.current?.contains(document.activeElement)) {
      textareaRef.current?.focus({ preventScroll: true })
    }
  }

  const updateDraft = useCallback((el: HTMLTextAreaElement) => {
    setDraftInput(el.value)
  }, [setDraftInput])

  useEffect(() => {
    const panel = composerRef.current && aiDropTarget(composerRef.current)
    if (!panel) return
    return bindAiDropTarget(panel, text => {
      const input = textareaRef.current
      if (!input || input.disabled || !text) return
      input.focus({ preventScroll: true })
      input.setRangeText(text, input.selectionStart, input.selectionEnd, 'end')
      updateDraft(input)
    })
  }, [updateDraft])

  return (
    <div
      ref={composerRef}
      data-ai-prompt-composer=""
      className="absolute bottom-0 left-0 right-0 z-20 p-3"
    >
      <div className={`gm-instant-color rounded-2xl border-2 bg-gm-surface-elevated/90 backdrop-blur-xl focus-within:border-gm-primary ${subtleBorder ? 'border-gm-border-subtle' : 'border-gm-border'}`}>
        {/* Context Tags */}
        <AnimatePresence initial={false}>
        {contextTags.length > 0 && (
          <ContextTagList key="context-tags" reducedMotion={reducedMotion}>
            <AnimatePresence initial={false} mode="popLayout">
              {contextTags.map((tag) => (
                <ContextTagChip key={tag.id} tag={tag} onRemove={(id) => { focusAfterTagRemoval(); removeContextTag(id) }} />
              ))}
            </AnimatePresence>
            {contextTags.length > 1 && (
              <motion.button layout={reducedMotion ? false : 'position'}
                transition={{ duration: reducedMotion ? 0 : 0.18, ease: [0.23, 1, 0.32, 1] }}
                onClick={() => { focusAfterTagRemoval(); clearContextTags() }}
                className="text-micro text-gm-text-tertiary hover:text-gm-text-secondary px-1"
                title="清除全部"
              >
                清除
              </motion.button>
            )}
          </ContextTagList>
        )}
        </AnimatePresence>

        {/* Text Input */}
        <div className="px-2 pt-2">
          <textarea
            ref={textareaRef}
            value={draftInput}
            onChange={handleTextareaInput}
            onKeyDown={handleKeyDown}
            onCompositionStart={() => {
              composingRef.current = true
              heightAnimationRef.current?.cancel()
            }}
            onCompositionEnd={() => { composingRef.current = false }}
            placeholder="输入消息... (Enter 发送)"
            className={`w-full bg-transparent resize-none text-body text-gm-text placeholder-gm-text-disabled focus:outline-none min-h-[20px] max-h-[120px] overflow-y-auto ${streaming ? 'opacity-60' : ''}`}
            style={{ fontSize: 'var(--gm-ai-chat-font-size)' }}
            rows={1}
            disabled={streaming}
          />
        </div>

        {/* Composer Actions */}
        <div className="flex items-center justify-between px-2 pb-1">
          <ManualToolToggle
            onChange={() => {}}
            onReasoningModeChange={onReasoningModeChange}
            disabled={streaming}
            resetKey={resetManualToggle}
          />
          {streaming ? (
            <button
              type="button"
              onClick={onCancel}
              className="gm-icon-action gm-icon-action--danger w-10 h-7 !rounded-xl bg-gm-error/10"
              aria-label="停止生成"
              title="停止生成"
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="var(--gm-error)" stroke="none" aria-hidden="true">
                <rect x="6" y="6" width="12" height="12" rx="2" />
              </svg>
            </button>
          ) : (
            <Button
              type="primary"
              size="small"
              onClick={(event) => onSend(event.currentTarget)}
              disabled={!draftInput.trim() && contextTags.length === 0}
              aria-label="发送"
              title="发送"
              className="!min-w-0 !w-10 !h-7 !rounded-xl !p-0 !shadow-none"
              icon={
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M22 2L11 13M22 2l-7 20-4-9-9-4 20-7z" />
                </svg>
              }
            />
          )}
        </div>
      </div>
    </div>
  )
}
