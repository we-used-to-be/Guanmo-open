import { buildSemanticDocumentStructure } from '@/services/rag/semanticChunker'
import type { ReadingSourceCoverage } from '@/services/ai/types'

const COVERAGE_RESERVE = 100

export function buildReadingEvidence(markdown: string, query: string, budget: number): {
  text: string
  coverage: ReadingSourceCoverage
} {
  const explicitWhole = /全文|整篇|整份|整本|完整(?:文章|文档)/.test(query)
  if (explicitWhole && markdown.length + COVERAGE_RESERVE <= budget) {
    return { text: `【全文原文覆盖】从第 1 行开始。\n${markdown}`, coverage: 'document_full' }
  }
  const { headings, chunks } = buildSemanticDocumentStructure(markdown)
  const normalizedQuery = query.toLowerCase()
  const namedHeadings = headings.filter(({ text }) => text.length >= 2 && normalizedQuery.includes(text.toLowerCase()))
  const identifiers = Array.from(query.matchAll(/\b([a-z]+\d+)\b/gi), match => match[1].toLowerCase())
  const identifierHeadings = headings.filter(({ text }) => {
    const id = text.match(/^([a-z]+\d+)(?=$|[\s.、:：-])/i)?.[1].toLowerCase()
    return id && identifiers.includes(id)
  })
  if (!namedHeadings.length && identifierHeadings.length > 1) {
    return { text: `【指定标题不唯一】请确认：${identifierHeadings.map(heading => `${heading.text}（第 ${heading.startLine} 行）`).join('；')}`, coverage: 'none' }
  }
  const lastSection = /(?:最后一节|末节|最后一个标题)/.test(query)
  const lastChapter = /(?:最后一章|末章)/.test(query)
  const topDepth = headings.reduce((depth, heading) => Math.min(depth, heading.depth), 6)
  const topHeadings = headings.filter(heading => heading.depth === topDepth)
  const chapterDepth = topHeadings.length === 1
    ? headings.reduce((depth, heading) => heading.depth > topDepth ? Math.min(depth, heading.depth) : depth, Infinity)
    : topDepth
  const chapters = chapterDepth === Infinity ? topHeadings : headings.filter(heading => heading.depth === chapterDepth)
  const ordinal = query.match(/第\s*([1-9]\d*)\s*章/)
  const targets = explicitWhole ? []
    : identifierHeadings.length && !namedHeadings.length ? identifierHeadings
      : lastSection ? headings.slice(-1)
      : lastChapter ? chapters.slice(-1)
        : ordinal ? chapters.slice(Number(ordinal[1]) - 1, Number(ordinal[1])) : namedHeadings
  if (!explicitWhole && (ordinal || lastChapter || lastSection) && !targets.length) {
    return { text: '【指定章节未定位】请说明目前缺少可核对的章节证据。', coverage: 'none' }
  }
  const ranges = targets.map(target => ({
    from: target.start,
    to: headings.find(heading => heading.start > target.start && heading.depth <= target.depth)?.start ?? markdown.length,
  }))
  const inScope = (offset: number) => !ranges.length || ranges.some(({ from, to }) => offset >= from && offset < to)
  const scope = ranges.length ? '指定章节' : '全文'
  const raw = ranges.length === 1 ? markdown.slice(ranges[0].from, ranges[0].to) : markdown
  if (ranges.length <= 1 && raw.length + COVERAGE_RESERVE <= budget) {
    const line = ranges.length ? targets[0].startLine : 1
    return {
      text: `【${scope}原文覆盖】从第 ${line} 行开始。\n${raw}`,
      coverage: ranges.length ? 'section_chunks' : 'document_full',
    }
  }

  const sections = [{ start: 0, title: '正文', chunks: [] as typeof chunks }]
  let headingIndex = 0
  for (const chunk of chunks) {
    while (headingIndex < headings.length && headings[headingIndex].start <= chunk.start) {
      const heading = headings[headingIndex++]
      sections.push({ start: heading.start, title: heading.headingPath.join(' / '), chunks: [] })
    }
    if (inScope(chunk.start)) sections[sections.length - 1].chunks.push(chunk)
  }
  while (headingIndex < headings.length) {
    const heading = headings[headingIndex++]
    sections.push({ start: heading.start, title: heading.headingPath.join(' / '), chunks: [] })
  }
  const candidates = sections.filter(section => inScope(section.start) && (section.chunks.length || section !== sections[0]))
  const excerpts = candidates.map(() => [] as string[])
  let remaining = budget - COVERAGE_RESERVE
  const addExcerpt = (index: number, text: string) => {
    const header = excerpts[index].length ? '' : `### ${candidates[index].title}\n`
    if (header.length + text.length + 2 > remaining) return
    remaining -= header.length + text.length + 2
    excerpts[index].push(header + text)
  }
  let active = candidates.map((_, index) => index)
  for (let round = 0; active.length && remaining > 0; round++) {
    active = active.filter(index => {
      const section = candidates[index]
      const chunk = section.chunks[round]
      if (chunk) addExcerpt(index, `第 ${chunk.startLine}–${chunk.endLine} 行\n${chunk.content}`)
      else if (round === 0 && !section.chunks.length) addExcerpt(index, '（仅有标题）')
      return section.chunks.length > round + 1
    })
  }
  const covered = excerpts.filter(section => section.length > 0)
  return {
    text: [
      `【${scope}部分覆盖】已提供 ${covered.length}/${candidates.length} 个章节的摘录或标题。请仅依据下列材料作答，并说明覆盖限制。`,
      ...(ranges.length === 1 ? [`目标范围：第 ${targets[0].startLine}–${markdown.slice(0, ranges[0].to).split('\n').length - (ranges[0].to < markdown.length ? 1 : 0)} 行。`] : []),
      ...covered.flat(),
    ].join('\n\n'),
    coverage: covered.length ? 'document_partial' : 'none',
  }
}
