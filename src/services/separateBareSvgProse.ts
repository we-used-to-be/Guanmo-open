import { remark } from 'remark'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import type { Nodes } from 'mdast'
import { collectSvgSourceRanges } from './svgSourceRanges'

const parser = remark().use(remarkGfm).use(remarkMath)
const svgOpen = /^<svg[\s>]/i

// CommonMark keeps a bare SVG HTML block open until a blank line. Model
// output often starts the next paragraph directly on the next line. Add a
// display-only boundary for genuine SVG HTML nodes, never inside code/comments.
export function separateBareSvgProse(source: string | null | undefined): string | null | undefined {
  if (!source || !/<\/svg\s*>[ \t]*\r?\n(?![ \t]*(?:\r?\n|$|```|~~~))/i.test(source)) return source
  const markdown = source
  const insertions = new Map<number, string>()
  function visit(node: Nodes, containerEnd: number) {
    // Single-line SVGs may be represented as the first inline HTML tag of
    // a paragraph. Starting at that tag is safe; code never reaches here.
    const opening = node.type === 'html' ? node
      : node.type === 'paragraph' && node.children[0]?.type === 'html' ? node.children[0]
        : undefined
    if (opening && svgOpen.test(opening.value.trimStart())) {
      const start = opening.position?.start.offset
      if (start === undefined) return
      const block = markdown.slice(start, containerEnd)
      const firstLineStart = markdown.lastIndexOf('\n', start - 1) + 1
      const quoteDepth = (markdown.slice(firstLineStart, start).match(/>/g) ?? []).length
      let rootStart = block.length - block.trimStart().length
      while (svgOpen.test(block.slice(rootStart))) {
        const root = collectSvgSourceRanges(block, rootStart).find(range => range.start === rootStart)
        if (!root) break
        const rest = block.slice(root.end)
        const boundary = /^[ \t]*(\r?\n)((?:[ \t]*>)*)([ \t]*)(?=[^\s>])/.exec(rest)
        if (!boundary) break
        const quotes = boundary[2].match(/[ \t]*>/g) ?? []
        if (quotes.length < quoteDepth) break
        const nextStart = root.end + boundary[0].length
        if (/^(?:```|~~~)/.test(block.slice(nextStart))) break
        const offset = start + nextStart - boundary[2].length - boundary[3].length
        insertions.set(offset, quotes.slice(0, quoteDepth).join('').trimEnd() + boundary[1])
        if (quotes.length !== quoteDepth) break
        rootStart = nextStart
      }
      return
    }
    if ('children' in node) {
      const limit = node.position?.end.offset ?? containerEnd
      for (const child of node.children) visit(child, limit)
    }
  }
  visit(parser.parse(markdown), markdown.length)
  let separated = markdown
  for (const [offset, separator] of [...insertions].sort(([a], [b]) => b - a)) {
    separated = separated.slice(0, offset) + separator + separated.slice(offset)
  }
  return separated
}
