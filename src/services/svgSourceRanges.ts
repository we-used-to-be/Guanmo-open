export interface SourceRange {
  start: number
  end: number
}

export function collectSvgSourceRanges(source: string, rootStart?: number): SourceRange[] {
  const ranges: SourceRange[] = []
  const openTags: number[] = []
  let index = rootStart ?? 0

  while (index < source.length) {
    const start = source.indexOf('<', index)
    if (start < 0) break
    if (source.startsWith('<!--', start)) {
      const commentEnd = source.indexOf('-->', start + 4)
      index = commentEnd < 0 ? source.length : commentEnd + 3
      continue
    }

    let cursor = start + 1
    let quote: string | null = null
    while (cursor < source.length) {
      const char = source[cursor]
      if (quote) {
        if (char === quote) quote = null
      } else if (char === '"' || char === "'") {
        quote = char
      } else if (char === '>') {
        break
      }
      cursor += 1
    }
    if (cursor >= source.length) break

    const tag = source.slice(start, cursor + 1)
    if (/^<svg(?:\s|>)/i.test(tag) && !/\/\s*>$/.test(tag)) {
      openTags.push(start)
    } else if (/^<\/svg(?:\s|>)/i.test(tag)) {
      const svgStart = openTags.pop()
      if (svgStart !== undefined) {
        ranges.push({ start: svgStart, end: cursor + 1 })
        if (svgStart === rootStart) break
      }
    }
    index = cursor + 1
  }

  return ranges
}
