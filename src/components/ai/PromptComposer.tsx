import { useRef, useEffect } from 'react'
import { useChatStore } from '@/stores/chatStore'
import { Button } from 'animal-island-ui'
import { ContextTagChip } from '@/components/common/ContextTagChip'
import { aiDropTarget } from '@/services/internalDrag'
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

export function PromptComposer({ onSend, streaming, onCancel, onReasoningModeChange, resetManualToggle, subtleBorder = false, focusRequest = 0 }: PromptComposerProps) {
  const draftInput = useChatStore((s) => s.draftInput)
  const setDraftInput = useChatStore((s) => s.setDraftInput)
  const contextTags = useChatStore((s) => s.contextTags)
  const removeContextTag = useChatStore((s) => s.removeContextTag)
  const clearContextTags = useChatStore((s) => s.clearContextTags)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const composerRef = useRef<HTMLDivElement>(null)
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

  // 内容被外部清空（如发送消息）时重置内联高度，避免高度残留
  useEffect(() => {
    if (!draftInput && textareaRef.current) {
      textareaRef.current.style.height = ''
    }
  }, [draftInput])

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      onSend(composerRef.current?.querySelector<HTMLElement>('[aria-label="发送"]') ?? undefined)
    }
  }

  const handleTextareaInput = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    setDraftInput(e.target.value)
    const el = e.target
    el.style.height = 'auto'
    el.style.height = Math.min(el.scrollHeight, 120) + 'px'
  }

  useEffect(() => {
    const panel = composerRef.current && aiDropTarget(composerRef.current)
    if (!panel) return
    return bindAiDropTarget(panel, text => {
      const input = textareaRef.current
      if (!input || input.disabled || !text) return
      input.focus({ preventScroll: true })
      input.setRangeText(text, input.selectionStart, input.selectionEnd, 'end')
      setDraftInput(input.value)
    })
  }, [setDraftInput])

  return (
    <div
      ref={composerRef}
      data-ai-prompt-composer=""
      className="absolute bottom-0 left-0 right-0 z-20 p-3"
    >
      <div className={`gm-instant-color rounded-2xl border-2 bg-gm-surface-elevated/90 backdrop-blur-xl focus-within:border-gm-primary ${subtleBorder ? 'border-gm-border-subtle' : 'border-gm-border'}`}>
        {/* Context Tags */}
        {contextTags.length > 0 && (
          <div className="flex flex-wrap items-center gap-1 px-3 pt-2 pb-1 max-h-[80px] overflow-y-auto">
            {contextTags.map((tag) => (
              <ContextTagChip key={tag.id} tag={tag} onRemove={removeContextTag} />
            ))}
            {contextTags.length > 1 && (
              <button
                onClick={clearContextTags}
                className="text-micro text-gm-text-tertiary hover:text-gm-text-secondary px-1"
                title="清除全部"
              >
                全部清除
              </button>
            )}
          </div>
        )}

        {/* Text Input */}
        <div className="px-2 pt-2">
          <textarea
            ref={textareaRef}
            value={draftInput}
            onChange={handleTextareaInput}
            onKeyDown={handleKeyDown}
            placeholder="输入消息... (Enter 发送)"
            className={`w-full bg-transparent resize-none text-body text-gm-text placeholder-gm-text-disabled focus:outline-none min-h-[20px] max-h-[120px] ${streaming ? 'opacity-60' : ''}`}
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
              onClick={onCancel}
              className="flex-shrink-0 w-8 h-8 rounded-xl bg-gm-error/10 flex items-center justify-center hover:bg-gm-error/20"
              title="停止生成"
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="var(--gm-error)" stroke="none">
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
