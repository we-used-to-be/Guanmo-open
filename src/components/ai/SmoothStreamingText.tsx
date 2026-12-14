/// <reference lib="es2022.intl" />
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { motion, useReducedMotion } from 'motion/react'
import { MORPHING_MOTION_TOKENS } from '@/components/common/useMorphingMotion'

const wordSegmenter = typeof Intl.Segmenter === 'function'
  ? new Intl.Segmenter('zh', { granularity: 'word' })
  : null

function splitWords(text: string, offset: number) {
  const words = wordSegmenter
    ? Array.from(wordSegmenter.segment(text), ({ segment }) => segment)
    : Array.from(text)
  return words.map((text) => {
    const word = { text, offset }
    offset += text.length
    return word
  })
}

// Measure natural content rather than scaling the text with a layout transform.
export function StreamingBubbleContent({ active, children }: { active: boolean; children: ReactNode }) {
  const contentRef = useRef<HTMLDivElement>(null)
  const [height, setHeight] = useState<number | null>(null)
  const reducedMotion = useReducedMotion() ?? false

  useLayoutEffect(() => {
    const content = contentRef.current
    if (!active || reducedMotion || !content || typeof ResizeObserver !== 'function') return
    const measure = () => setHeight(content.getBoundingClientRect().height)
    measure()
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setHeight(entry.contentRect.height)
    })
    observer.observe(content)
    return () => observer.disconnect()
  }, [active, reducedMotion])

  return (
    <motion.div
      initial={false}
      animate={{ height: active && !reducedMotion && height !== null ? height : 'auto' }}
      transition={reducedMotion ? { duration: 0 } : MORPHING_MOTION_TOKENS.surface}
    >
      <div ref={contentRef} className="flow-root">{children}</div>
    </motion.div>
  )
}

// Keep the store authoritative; only the visible prefix is paced. Never queue snapshots.
const BURST = 32
const MAX_WORDS = 64
const FINISH_MS = 240

function safeEnd(value: string, end: number) {
  return end < value.length && /[\uD800-\uDBFF]/.test(value[end - 1]) ? end + 1 : end
}

function firstText(value: string) {
  return value.length > BURST ? value.slice(0, safeEnd(value, 6)) : value
}

export function SmoothStreamingText({ content, pace = true, finalContent }: { content: string; pace?: boolean; finalContent?: ReactNode }) {
  const completed = finalContent !== undefined
  const [display, setDisplay] = useState(() => ({
    text: completed || !pace ? content : firstText(content),
    words: [] as ReturnType<typeof splitWords>,
  }))
  const visible = useRef(display.text)
  const target = useRef(content)
  const frame = useRef<number | null>(null)
  const schedule = useRef<(pace: boolean) => void>(() => {})

  useLayoutEffect(() => {
    const media = window.matchMedia('(prefers-reduced-motion: reduce)')
    let disposed = false
    let batchEnd = 0
    let deadline = 0
    const show = (text: string, animate: boolean) => {
      const start = visible.current.length
      visible.current = text
      // Only segment the animated tail, never an entire large packet or accumulated answer.
      const offset = safeEnd(text, Math.max(start, text.length - MAX_WORDS))
      const next = animate ? splitWords(text.slice(offset), offset) : []
      setDisplay(prev => ({
        text,
        words: animate && offset === start ? [...prev.words, ...next].slice(-MAX_WORDS) : next,
      }))
    }
    const cancel = () => {
      if (frame.current !== null) cancelAnimationFrame(frame.current)
      frame.current = null
      batchEnd = 0
    }
    const finish = () => {
      cancel()
      show(target.current, false)
    }
    const step = (time: number) => {
      frame.current = null
      if (disposed || visible.current === target.current) return
      const current = visible.current.length
      const value = target.current
      // Freeze this batch's end offset, not a snapshot of the string. A new
      // burst arriving on a small delta's last frame gets its own time budget.
      if (!batchEnd) {
        batchEnd = value.length
        const size = batchEnd - current
        // Keep short deltas at 1–3 nominal frames; grow smoothly beyond 32
        // rather than jumping from a 32 ms to a 128 ms catch-up window.
        const budget = size <= BURST
          ? Math.min(32, (Math.ceil(size / 4) - 1) * 16)
          : Math.min(completed ? 128 : 160, 32 + (size - BURST) / 2)
        deadline = time + budget
      } else if (value.length - batchEnd > BURST) {
        // A second burst is waiting: shorten this batch, but never spend
        // its last frame revealing the new burst too.
        deadline = Math.min(deadline, time + 96)
      }
      const remaining = Math.min(batchEnd, value.length) - current
      const frames = Math.max(1, Math.round((deadline - time) / 16) + 1)
      const end = safeEnd(value, current + Math.ceil(remaining / frames))
      show(value.slice(0, end), true)
      if (end >= batchEnd || end >= value.length) batchEnd = 0
      if (end < value.length) frame.current = requestAnimationFrame(step)
    }
    const skip = () => { if (document.hidden || media.matches) finish() }
    schedule.current = (animate) => {
      const value = target.current
      if (!animate || document.hidden || media.matches || value === visible.current) return finish()
      if (!value.startsWith(visible.current)) {
        cancel()
        show(firstText(value), false)
      }
      if (completed && value.length - visible.current.length <= BURST) return finish()
      if (frame.current === null && value !== visible.current) frame.current = requestAnimationFrame(step)
    }
    const fallback = completed ? setTimeout(() => { if (visible.current !== target.current) finish() }, FINISH_MS) : undefined
    document.addEventListener('visibilitychange', skip)
    media.addEventListener?.('change', skip)
    return () => {
      disposed = true
      cancel()
      clearTimeout(fallback)
      document.removeEventListener('visibilitychange', skip)
      media.removeEventListener?.('change', skip)
    }
  }, [completed])

  useLayoutEffect(() => {
    target.current = content
    schedule.current(pace)
  }, [content, completed, pace])

  if (completed && display.text === content) return finalContent
  return (
    <div className="whitespace-pre-wrap overflow-wrap-anywhere" style={{ wordBreak: 'normal' }}>
      <span>
        <span>{display.text.slice(0, display.words[0]?.offset ?? display.text.length)}</span>
        {display.words.map(({ text, offset }) => (
          <span key={offset} className={text.trim() ? 'gm-streaming-word' : undefined}>{text}</span>
        ))}
      </span>
      {!completed && <span className="gm-streaming-caret" aria-hidden="true" />}
    </div>
  )
}
