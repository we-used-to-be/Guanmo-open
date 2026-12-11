import type { ContextTag } from '@/types/contextTag'
import type { AgentToolName } from './toolSelector'
import { normalizeFilePath } from '@/services/pathIdentity'

/** Wire order is deliberate: stable per configuration first, then per-turn scopes. */
export const CHAT_CATALOG = ['search_knowledge', 'search_memory', 'read_reading_artifacts', 'save_memory',
  'propose_create_reading_reminder', 'web_search', 'read_selection_context', 'read_context_file',
  'replace_current_tab_text'] as const satisfies readonly AgentToolName[]
const CHAT_NAMES: ReadonlySet<string> = new Set(CHAT_CATALOG)
export const isChatTool = (name: string) => CHAT_NAMES.has(name)

/** Resolve a user-specified relative Markdown path without probing or enumerating the filesystem.
 * Multiple roots require an explicit absolute path. Names with spaces should be quoted. */
export function resolveNamedFolderFiles(query: string, tags: readonly ContextTag[]): string[] {
  const roots = [...new Set(tags.filter(t => t.type === 'folder' && t.folderPath)
    .map(t => normalizeFilePath(t.folderPath!).replace(/\/$/, '')))]
  if (!roots.length) return []
  const tokens = [...query.matchAll(/[\`"“「《]([^\`"”」》\r\n]+?\.md)[\`"”」》]|(?:^|[\s：:（(，,])([^\s，。！？、：；\`“”「」《》]+?\.md)(?=$|[\s，。！？、；,.)）])/gi)]
  const paths = tokens.flatMap(match => {
    const raw = (match[1] || match[2]).trim().replace(/\\/g, '/')
    if (!raw || raw.split('/').some(s => s === '.' || s === '..') || /[*?]/.test(raw)) return []
    for (let i = 0; i < raw.length; i++) {
      if (raw.charCodeAt(i) < 0x20) return []
    }
    const absolute = raw.startsWith('/') || /^[a-z]:\//i.test(raw)
    const candidate = absolute ? normalizeFilePath(raw) : roots.length === 1 ? normalizeFilePath(roots[0] + '/' + raw) : ''
    return roots.some(root => candidate.startsWith(root + '/')) ? [candidate] : []
  })
  return [...new Set(paths)]
}
