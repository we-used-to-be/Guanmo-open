import type { SourceSearchMatch } from '@/hooks/useTauri'

export const MAX_SOURCE_SEARCH_HITS = 500
export const MAX_SOURCE_QUERY_LENGTH = 200

function foldCase(text: string) {
  return text.replace(/[A-Z]/g, (char) => char.toLowerCase())
}

export function findSourceMatches(
  content: string,
  query: string,
  limit = MAX_SOURCE_SEARCH_HITS + 1,
): SourceSearchMatch[] {
  if (!query) return []
  const needle = foldCase(query)
  const matches: SourceSearchMatch[] = []
  let line = 0
  for (const text of content.split(/\r\n|\r|\n/)) {
    line += 1
    const folded = foldCase(text)
    for (let column = folded.indexOf(needle); column !== -1; column = folded.indexOf(needle, column + needle.length)) {
      const end = column + needle.length
      // A 64-code-point window needs at most 128 UTF-16 code units.
      const before = Array.from(text.slice(Math.max(0, column - 128), column)).slice(-64).join('')
      const after = Array.from(text.slice(end, end + 128)).slice(0, 64).join('')
      matches.push({ line, column, before, matched: text.slice(column, end), after })
      if (matches.length === limit) return matches
    }
  }
  return matches
}

export function relocateSourceMatch(
  content: string,
  original: SourceSearchMatch,
  originalMatches: readonly SourceSearchMatch[] | undefined,
): SourceSearchMatch | undefined {
  const sameContext = (match: SourceSearchMatch) => match.before === original.before && match.after === original.after
  if (!originalMatches || originalMatches.length > MAX_SOURCE_SEARCH_HITS || originalMatches.filter(sameContext).length !== 1) return
  const matches = findSourceMatches(content, original.matched)
  if (matches.length > MAX_SOURCE_SEARCH_HITS) return
  const contextual = matches.filter(sameContext)
  if (contextual.length === 1) return contextual[0]
}
