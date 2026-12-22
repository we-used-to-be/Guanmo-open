/// <reference lib="es2022.intl" />
import type { Element, Root, RootContent } from 'hast'

type Mark = { from: number; to: number; at: number }
export type ProseFadeSnapshot = { source: string; marks: Mark[] }

const FADE_MS = 180
const STAGGER_MS = 28
const MAX_START_DELAY = 140
const SKIP = new Set(['svg', 'math', 'pre', 'code', 'img', 'script', 'style', 'table', 'input'])
const segmenter = typeof Intl.Segmenter === 'function'
  ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null

function slices(value: string, size: number) {
  const parts = segmenter ? Array.from(segmenter.segment(value), s => s.segment) : Array.from(value)
  const chunks: string[] = []
  for (let i = 0; i < parts.length; i += size) chunks.push(parts.slice(i, i + size).join(''))
  return chunks
}

function fadeSpan(value: string, mark: Mark, now: number): Element {
  return {
    type: 'element',
    tagName: 'span',
    properties: {
      className: ['gm-streaming-prose'],
      // A reparse may remount a span. The absolute arrival timestamp keeps its
      // remaining animation short instead of restarting the whole effect.
      style: 'animation-delay:' + (mark.at - now) + 'ms',
    },
    children: [{ type: 'text', value }],
  }
}

// The canonical Markdown parser still receives the latest full source. Only
// exact source-mapped prose is decorated; syntax, math/code and SVG stay atomic.
// Marks are UI-only, expire naturally, and never enter saved message content.
export function decorateStreamingProse(
  tree: Root,
  source: string,
  previous: ProseFadeSnapshot | undefined,
  fadeInitial: boolean,
  now: number,
): ProseFadeSnapshot {
  const append = previous !== undefined && source.startsWith(previous.source)
  const boundary = append ? previous.source.length : !previous && fadeInitial ? 0 : source.length
  const retained = append ? previous.marks.filter(mark => now < mark.at + FADE_MS) : []
  const marks: Mark[] = []
  let ordinal = 0
  function walk(parent: Root | Element) {
    const children: RootContent[] = []
    for (const node of parent.children) {
      if (node.type === 'element') {
        const classes = node.properties.className
        const katex = Array.isArray(classes) && classes.some(c => String(c).startsWith('katex'))
        if (!SKIP.has(node.tagName) && !katex) walk(node)
        children.push(node)
        continue
      }
      if (node.type !== 'text') { children.push(node); continue }
      const start = node.position?.start.offset, end = node.position?.end.offset
      // Entities/escapes or synthetic parser nodes can have non-identity offsets.
      // Leave those atomic rather than risk animating the wrong existing text.
      if (start === undefined || end === undefined || !node.value.trim()
        || source.slice(start, end) !== node.value) {
        children.push(node)
        continue
      }
      const local = retained.filter(m => m.from >= start && m.to <= end)
      const newStart = Math.max(start, boundary)
      if (newStart < end) {
        let pos = newStart
        // Avoid splitting a newly completed UTF-16 surrogate on chunk boundaries.
        if (pos > start && /[\uDC00-\uDFFF]/.test(source[pos])) pos++
        for (const chunk of slices(source.slice(pos, end), Math.max(4, Math.ceil((end - pos) / 24)))) {
          if (ordinal >= 96) break
          if (chunk.trim()) local.push({ from: pos, to: pos + chunk.length, at: now + Math.min(MAX_START_DELAY, ordinal++ * STAGGER_MS) })
          pos += chunk.length
        }
      }
      if (!local.length) { children.push(node); continue }
      let cursor = start
      for (const mark of local.sort((a, b) => a.from - b.from)) {
        if (mark.from < cursor) continue
        if (mark.from > cursor) children.push({ type: 'text', value: source.slice(cursor, mark.from) })
        children.push(fadeSpan(source.slice(mark.from, mark.to), mark, now))
        marks.push(mark)
        cursor = mark.to
      }
      if (cursor < end) children.push({ type: 'text', value: source.slice(cursor, end) })
    }
    parent.children = children as typeof parent.children
  }
  walk(tree)
  // A reply with many individual nodes cannot build an unbounded history.
  return { source, marks: marks.slice(-96) }
}
