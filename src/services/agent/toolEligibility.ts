import { isChatTool } from './chatCatalog'
import { getTool } from './toolRegistry'
import type { RoutingDecision } from './types'

export type ToolEligibility = 'available' | 'needs_input' | 'blocked'

export interface ToolEligibilityContext {
  userRequest?: string
  desktop: boolean
  databaseAvailable?: boolean
  readAllowed: boolean
  writeAllowed: boolean
  hasSelection: boolean
  hasReadableContext: boolean
  hasFileAttachment?: boolean
  hasEditTarget: boolean
  memoryWriteRequested: boolean
  webEnabled: boolean
  reminderEnabled: boolean
}

/** Integration boundary for MCP snapshots; no schemas, connection or global registration. */
export interface ExternalToolQualification {
  name: `mcp_${string}_${number}`
  enabled: boolean
  connectionState: 'connected' | 'disconnected' | 'unknown'
  catalogCurrent: boolean
  userSelected: boolean
}

export function qualifyExternalTool(tool: ExternalToolQualification): ToolEligibility {
  return /^mcp_[A-Za-z0-9_-]{1,40}_\d+$/.test(tool.name)
    && tool.enabled && tool.connectionState === 'connected'
    && tool.catalogCurrent && tool.userSelected ? 'available' : 'blocked'
}

/** Selection never grants permission. This check is synchronous and side-effect free. */
export function qualifyTool(name: string, context: ToolEligibilityContext): ToolEligibility {
  const tool = getTool(name)
  if (!isChatTool(name) || !tool || tool.enabled === false || !context.desktop) return 'blocked'
  if (context.databaseAvailable === false && [
    'search_memory', 'save_memory', 'search_knowledge',
    'read_reading_artifacts', 'propose_create_reading_reminder',
  ].includes(name)) return 'blocked'
  try {
    if (tool.isAvailable && !tool.isAvailable()) return 'blocked'
  } catch { return 'blocked' }
  if (tool.effect === 'read' && !context.readAllowed) return 'blocked'
  if (tool.effect !== 'read' && tool.effect !== 'external' && !context.writeAllowed) return 'blocked'
  if (tool.effect === 'external' && name !== 'web_search') return 'blocked'
  if (name === 'web_search' && !context.webEnabled) return 'blocked'
  if (name === 'propose_create_reading_reminder' && !context.reminderEnabled) return 'blocked'
  if (explicitlyDeniesTool(name, context.userRequest || '')) return 'blocked'
  if (name === 'read_selection_context' && !context.hasSelection) return 'needs_input'
  if (name === 'read_context_file' && !context.hasReadableContext) return 'needs_input'
  if (name === 'replace_current_tab_text' && !context.hasEditTarget) return 'needs_input'
  return 'available'
}

export function explicitlyDeniesTool(name: string, text: string): boolean {
  const no = '(?:不要|不用|无需|不必|禁止|别)'
  const shortNo = '(?:^|[，。！？、：；,;!?\\n])\\s*(?:(?:全程|本轮|此次)\\s*)?不(?:再)?'
  const shortDenials: Record<string, RegExp> = {
    search_knowledge: new RegExp(shortNo + '(?:查(?:看|找|询|一下|查)?|读(?:取)?|用|检索|搜索)(?:本地)?(?:知识库|资料库)'),
    web_search: new RegExp(shortNo + '(?:联网|上网|网络搜索|外发)'),
    read_context_file: new RegExp(shortNo + '(?:读取|读|打开)(?:任何|我的|这个|该)?(?:附件|文件)'),
  }
  if (shortDenials[name]?.test(text.replace(/「[^」]*」|『[^』]*』|“[^”]*”|"(?:\\.|[^"\\])*"|\x60[^\x60]*\x60/g, ' '))) return true
  const denied: Record<string, RegExp> = {
    search_memory: new RegExp(no + '[^，。！？,;；!?]{0,10}(?:查|读|用|检索|回忆)[^，。！？,;；!?]{0,6}(?:记忆|历史)'),
    search_knowledge: new RegExp(no + '[^，。！？,;；!?]{0,10}(?:查|读|用|检索)[^，。！？,;；!?]{0,6}(?:知识库|资料库)'),
    web_search: new RegExp(no + '[^，。！？,;；!?]{0,8}(?:联网|上网|网络搜索|外发)'),
    read_selection_context: new RegExp(no + '[^，。！？,;；!?]{0,5}(?:读|看|结合)[^，。！？,;；!?]{0,4}(?:邻文|上下文)'),
    replace_current_tab_text: new RegExp(no + '[^，。！？,;；!?]{0,4}(?:改写|改动|修改|替换|写回)|只(?:解释|讨论)[，。 ]*(?:不改|别改)'),
    save_memory: new RegExp(no + '[^，。！？,;；!?]{0,8}(?:记住|记下|记忆|保存)'),
  }
  const englishDeny = /\b(?:do not|don't|never|without)\s+(?:using\s+)?(?:the\s+)?/i
  const negatives: Record<string, string> = {
    web_search: '(?:web|brows|external|search(?:ing)? online)', search_knowledge: '(?:search(?:ing)?|us(?:e|ing)|read(?:ing)?) (?:the )?knowledge',
    search_memory: '(?:recall|(?:search|read|use) (?:my |the )?memor)', save_memory:'(?:remember|sav(?:e|ing)|stor(?:e|ing))',
    read_reading_artifacts:'(?:read|search) (?:my )?(?:annotations|highlights)', read_selection_context:'read (?:the )?surrounding',
    read_context_file:'read (?:the |my )?(?:file|attachment)', replace_current_tab_text:'(?:edit|replace|rewrite|modify)',
    propose_create_reading_reminder:'(?:schedule|set (?:a )?reminder)',
  }
  return ((name === 'read_context_file' && /(?:不要|禁止|别)(?:再)?(?:读取|读|打开)(?:任何|我的|这个|该)?(?:附件|文件)/.test(text))
    || (name === 'read_reading_artifacts' && /(?:不要|禁止|别)[^，。！？,;；!?]{0,5}(?:读取|搜索|查看)[^，。！？,;；!?]{0,5}(?:成果|批注|高亮)/.test(text))
    || (name === 'propose_create_reading_reminder' && /(?:不要|禁止|别)[^，。！？,;；!?]{0,5}(?:提醒|排期)/.test(text))
    || (negatives[name] && new RegExp(englishDeny.source + negatives[name], 'i').test(text))
    || Boolean(denied[name]?.test(text)))
}

export function qualifyCandidates<T extends string>(names: readonly T[], context: ToolEligibilityContext) {
  const available: T[] = []
  const needsInput: T[] = []
  const blocked: T[] = []
  for (const name of new Set(names)) {
    const status = qualifyTool(name, context)
    if (status === 'available') available.push(name)
    else if (status === 'needs_input') needsInput.push(name)
    else blocked.push(name)
  }
  return { available, needsInput, blocked }
}

export const CORE_READ_TOOLS = ['search_memory', 'search_knowledge'] as const

/** Keep the route snapshot and execution fallback on the same qualified tool set. */
export function qualifyAgentCoreReadTools(decision: RoutingDecision | undefined, query: string, context: ToolEligibilityContext) {
  return decision?.mode === 'agent' && !decision.isDocumentRewrite && !decision.isFileSummary
    && !decision.requiresEditConfirmation && decision.selectionRequestKind !== 'fast'
    && decision.readingScope !== 'section' && !decision.candidates.includes('selection_context')
    ? qualifyCoreReadTools(query, context) : []
}

export function allowsCoreReadQuery(name: string, query: string, userIntent: string): boolean {
  const sensitive = /地址|住址|手机|电话|邮箱|证件|密码|密钥|过敏|诊断|敏感/
  return name !== 'search_memory' || !sensitive.test(query) || sensitive.test(userIntent)
}

/** Shared fallback selection does not grant access or force a lookup. */
export function qualifyCoreReadTools(query: string, context: ToolEligibilityContext) {
  return qualifyCandidates(CORE_READ_TOOLS, context).available.filter(name => {
    const tool = getTool(name)
    if (tool?.effect !== 'read' || tool.confirmationPolicy !== 'never') return false
    if (/(?:不要|不用|无需|不必|禁止|别).{0,6}(?:检索|搜索|查询|查找|调取|回忆)/.test(query)) return false
    const refused = name === 'search_memory'
      ? /(?:不要|不用|无需|不必|禁止|别).{0,12}(?:记忆|历史)|(?:不要|别).{0,4}按我的/
      : /(?:不要|不用|无需|不必|禁止|别).{0,12}(?:知识库|本地资料|本地文档|检索|搜索)/
    return !refused.test(query)
  })
}
