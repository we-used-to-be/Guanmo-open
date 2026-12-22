import { useLayoutEffect, useRef, useState, type ComponentType } from 'react'
import { remark } from 'remark'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import type { Blockquote, Code, FootnoteDefinition, List, ListItem, Root } from 'mdast'
import { SvgParticlePlaceholder } from './SvgParticlePlaceholder'
import { collectSvgSourceRanges } from '@/services/svgSourceRanges'

// Normal replies stay on the cheap scanner. An SVG fence with possible
// container prefixes, or an HTML comment outside a known fence/SVG, needs
// real Markdown block positions to disambiguate.
const CONTAINER_PREFIX = String.raw`[ \t]*(?:>[ \t]*|(?:[-+*]|\d{1,9}[.)])[ \t]+)+`
const BLOCK_START = new RegExp(
  String.raw`(^(?:[ \t]+|${CONTAINER_PREFIX})(?:(?:\x60{3,}|~{3,})[ \t]*svg(?=\s|$)|<svg(?=[\s/>]|$))|<!--)`
  + String.raw`|^ {0,3}(?:(\x60{3,}|~{3,})([^\r\n]*)|(<svg(?=[\s/>]|$)))`,
  'gim',
)
// Mark a possible definition before parsing/splitting. The conservative
// indentation/marker check keeps legal container definitions global.
// A fence is already a block boundary after one newline; bare HTML
// needs its blank line unless the chat renderer explicitly normalizes it.
const LINE_BREAK = /^\r?\n/
const BLANK_LINE = /^\r?\n[ \t]*\r?\n/
const LINK_DEFINITION = new RegExp(String.raw`^(?:${CONTAINER_PREFIX}|[ \t]*)\[[^\r\n]+?\]:`, 'm')
const structuredParser = remark().use(remarkGfm).use(remarkMath)

function svgRootEnd(source: string, start: number) {
  const close = /<\/svg(?=[\s>])/ig
  close.lastIndex = start
  return close.test(source)
    ? collectSvgSourceRanges(source, start).find(range => range.start === start)?.end
    : undefined
}

const isSelfClosingSvg = (source: string, start: number) =>
  /^<svg\b[^<>]*\/\s*>/i.test(source.slice(start))

function isClosedCodeFence(source: string, node: Code) {
  const position = node.position
  if (!position || position.start.offset === undefined || position.end.offset === undefined) return false
  const start = position.start.offset
  const end = position.end.offset
  const opening = /^(?:`{3,}|~{3,})/.exec(source.slice(start))?.[0]
  if (!opening || position.start.line === position.end.line) return false
  const lastLine = source.slice(source.lastIndexOf('\n', end - 1) + 1, end)
  const closing = /^[> \t]*(`{3,}|~{3,})[ \t]*$/.exec(lastLine)?.[1]
  if (!closing || closing[0] !== opening[0] || closing.length < opening.length) return false
  // A fence-looking indented line can still be code content. A real closing
  // line is not part of the AST code value.
  const linesAfterOpening = position.end.line - position.start.line
  return (linesAfterOpening === 1 && node.value === '')
    || linesAfterOpening > node.value.split('\n').length
}

type MarkdownContainer = Root | Blockquote | List | ListItem | FootnoteDefinition

function isContainer(node: MarkdownContainer['children'][number]): node is Exclude<MarkdownContainer, Root> {
  return node.type === 'blockquote' || node.type === 'list' || node.type === 'listItem' || node.type === 'footnoteDefinition'
}

function structuredPendingStart(source: string) {
  const tree = structuredParser.parse(source)
  function pendingRaw(container: MarkdownContainer): number | undefined {
    const boundary = container.type === 'root' ? source.length : container.position?.end.offset ?? source.length
    for (const child of container.children) {
      if (isContainer(child)) {
        const pending = pendingRaw(child)
        if (pending !== undefined) return pending
      }
      const offset = child.position?.start.offset
      if (child.type !== 'html' || offset === undefined || !/^<svg(?=[\s/>]|$)/i.test(child.value.trimStart())) continue
      const start = source.indexOf('<', offset)
      const containerSource = source.slice(0, boundary)
      // A nested SVG cannot be completed by a closing tag outside its
      // Markdown container. Don't hide following top-level prose.
      if (svgRootEnd(containerSource, start) === undefined
        && !isSelfClosingSvg(containerSource, start)
        && !source.slice(boundary).trim()) return start
    }
  }
  const pendingSvg = pendingRaw(tree)
  if (pendingSvg !== undefined) return pendingSvg

  let last: MarkdownContainer['children'][number] | undefined = tree.children[tree.children.length - 1]
  while (last && isContainer(last)) last = last.children[last.children.length - 1]
  if (last?.type !== 'code' || !/^svg$/i.test(last.lang ?? '') || isClosedCodeFence(source, last)) return
  return last.position?.start.offset
}

export function streamPreview(source: string, previousStable = '') {
  const blocks = new RegExp(BLOCK_START)
  // Link references and footnotes may cross a diagram; keep a single parse in
  // that case. Otherwise memoize the prefix through the last top-level diagram.
  const hasDefinitions = LINK_DEFINITION.test(source)
  let stableEnd = !hasDefinitions && previousStable && source.startsWith(previousStable)
    && LINE_BREAK.test(source.slice(previousStable.length, previousStable.length + 2))
    ? previousStable.length : 0
  blocks.lastIndex = stableEnd
  const checkpoint = (start: number, end: number, boundary: RegExp) => {
    if (!hasDefinitions && source[start] !== ' '
      && (boundary.test(source.slice(end, end + 32)) || (boundary === LINE_BREAK && end === source.length))) stableEnd = end
  }
  const result = (end: number, pending: boolean) => ({
    stable: source.slice(0, stableEnd),
    markdown: source.slice(stableEnd, end),
    pending,
  })
  let fence: { delimiter: string; svg: boolean; start: number } | null = null
  for (let match = blocks.exec(source); match; match = blocks.exec(source)) {
    const [, structured, delimiter, info, rawSvg] = match
    if (fence) {
      if (delimiter?.[0] === fence.delimiter[0] && delimiter.length >= fence.delimiter.length && !info.trim()) {
        if (fence.svg) checkpoint(fence.start, blocks.lastIndex, LINE_BREAK)
        fence = null
      }
    } else if (structured) {
      const pendingStart = structuredPendingStart(source.slice(stableEnd))
      return pendingStart === undefined
        ? result(source.length, false)
        : result(stableEnd + pendingStart, true)
    } else if (delimiter) {
      if (delimiter[0] === '`' && info.includes('`')) continue
      fence = { delimiter, svg: /^svg(?:\s|$)/i.test(info.trim()), start: match.index }
    } else if (rawSvg) {
      const start = blocks.lastIndex - rawSvg.length
      // Search for a candidate closing tag in native code before inspecting
      // attributes, comments and nested SVG. An unfinished large raw diagram
      // otherwise needs a full tag walk on every display tick.
      const end = svgRootEnd(source, start)
      if (end === undefined) {
        // A self-closing root is not an open diagram.
        if (isSelfClosingSvg(source, start)) continue
        return result(match.index, true)
      }
      blocks.lastIndex = end
      checkpoint(match.index, end, BLANK_LINE)
    }
  }
  return fence?.svg
    ? result(fence.start, true)
    : result(source.length, false)
}

// Plain prose can keep its existing word animation without running a Markdown
// parser per animation frame. Rich text uses the canonical parser instead.
export const hasMarkdownSyntax = (value: string) =>
  /[\n\r`*_~$<>#|[\\]|(?:https?:\/\/|www\.|\w@\w)|^ {0,3}(?:[-+]\s|\d+[.)]\s|-{3,}\s*$)|^ {4}\S/i.test(value)

const UPDATE_MS = 80

export function StreamingReplyMarkdown({ content, Markdown, animateText = false }: {
  content: string
  Markdown: ComponentType<{ content: string; animateText?: boolean; fadeInitial?: boolean }>
  animateText?: boolean
}) {
  const [snapshot, setSnapshot] = useState(() => ({ source: content, ...streamPreview(content) }))
  const latest = useRef(content)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  useLayoutEffect(() => {
    const previous = latest.current
    const replaced = !content.startsWith(previous)
    latest.current = content
    if (replaced) {
      clearTimeout(timer.current)
      timer.current = undefined
      setSnapshot({ source: content, ...streamPreview(content) })
      return
    }
    // Do not queue the image behind the normal prose cadence. A short
    // look-behind catches closing tokens split across adjacent chunks.
    if (snapshot.pending && content.length > previous.length
      && /<\/svg[\s>]|(?:```|~~~)/i.test(content.slice(Math.max(0, previous.length - 8)))) {
      const preview = streamPreview(content, snapshot.stable)
      if (!preview.pending) {
        clearTimeout(timer.current)
        timer.current = undefined
        setSnapshot({ source: content, ...preview })
        return
      }
    }
    if (snapshot.source !== content && timer.current === undefined) {
      // Sample the latest text, never a queue of historical snapshots. Unlike
      // debouncing, continuous token arrival cannot starve the display.
      timer.current = setTimeout(() => {
        timer.current = undefined
        const source = latest.current
        setSnapshot(prev => ({ source, ...streamPreview(source, prev.stable) }))
      }, UPDATE_MS)
    }
  }, [content, snapshot.pending, snapshot.source, snapshot.stable])
  useLayoutEffect(() => () => clearTimeout(timer.current), [])

  const { stable, markdown, pending } = snapshot
  return <>
    {stable && <Markdown content={stable} />}
    {markdown.trim() && <Markdown key={stable.length} content={markdown} animateText={animateText} fadeInitial={Boolean(stable)} />}
    {pending
      ? <SvgParticlePlaceholder />
      : <span className="gm-streaming-caret" aria-hidden="true" />}
  </>
}
