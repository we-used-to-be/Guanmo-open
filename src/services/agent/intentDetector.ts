/** Shared attachment evidence helpers and historical telemetry types. No scoring / classifier in the application. */
export type Capability =
  | 'memory'
  | 'knowledge'
  | 'artifact_read'
  | 'selection_context'
  | 'file_read'
  | 'file_write'
  | 'action'
  | 'web'
  | 'time'

export interface IntentScore {
  capability: Capability
  score: number
  signals: string[]
  isRequired: boolean
}

export interface AppContext {
  hasOpenFile?: boolean
  hasSelection?: boolean
  hasEditableSelection?: boolean
  hasContextTags?: boolean
  hasFileAttachment?: boolean
  hasFolderAttachment?: boolean
  fileEvidenceComplete?: boolean
  hasRecentEdit?: boolean
  currentFilePath?: string
}

export type SelectionRequestKind = 'none' | 'fast' | 'context' | 'explicit_lookup'

const DOCUMENT_REWRITE_PATTERN = /(改写|润色|优化|重写|覆写|替换|写回|调整(?:结构|层级|语气|措辞|格式)?|扩写|缩写|精简|压缩|续写|格式化|优化\s*Markdown|Markdown\s*格式|标题层级|保留原意|语气|措辞|更(?:正式|自然|简洁|清晰|学术|口语|严谨|流畅)|改成|改为)/i

const TOPIC_RESEARCH_PATTERN = /^(?:(?:请|帮我|麻烦)(?:先)?\s*)?(?:研究一下|调研一下|做个研究|做一份研究|做个调研|做一份调研|综述一下|梳理一下|归纳一下|综合分析一下|研究|调研|综述|梳理|归纳|综合分析)[\s：:，,]*(.+)$/i

const SCOPED_TEXT_TARGET_PATTERN = /^(?:这个|这份|这篇|这段|当前|本轮|选中|上述|上面|以下|该(?:文件|文档|笔记|文章|内容|文本|选区))/i

function isTopicResearchIntent(query: string): boolean {
  const match = query.trim().match(TOPIC_RESEARCH_PATTERN)
  if (!match) return false
  const target = match[1].trim()
  return target.length > 0 && !SCOPED_TEXT_TARGET_PATTERN.test(target)
}

export function isDocumentRewriteIntent(query: string): boolean {
  const normalized = query.trim()
  return !isTopicResearchIntent(normalized) && !isExplanatoryWhyQuestion(normalized) && DOCUMENT_REWRITE_PATTERN.test(normalized)
}

function isDocumentEditQuestion(clause: string): boolean {
  return /(?:改成|改为|换成|替换为)(?:什么|哪[个种些])(?:[^，,]*(?:好|合适|呢|吗))?$/.test(clause)
    || /(?:写回|替换|改成|改为|修改|覆盖)[^，,「『“"]*(?:会[^，,]*吗|会不会[^，,]*|是指[^，,]*吗)$/.test(clause)
}

export function isExplicitDocumentWriteIntent(query: string): boolean {
  if (/(?:不要|不用|无需|不必|别)(?:直接)?(?:写回|替换|修改|改动|覆盖)|(?:只|仅)(?:需|要)?(?:在聊天|输出|给我)/.test(query)) return false
  return query.split(/[。！？!?\n]/).some(part => {
    const clause = part.trim().replace(/[，,]\s*(?:谢谢|多谢|辛苦了)$/, '').trimEnd().replace(/吧$/, '')
    if (isExplanatoryWhyQuestion(clause)
      || isDocumentEditQuestion(clause)
      || /^(?:请问|我想知道|解释一下|怎么|怎样|如何|是否|什么是)|(?:是什么|什么意思|怎么做|如何操作|如何实现|有什么区别)$/.test(clause)) return false
    return /(?:写回|回填到|覆盖)(?:到|进)?(?:原文|选区|文档|文件|笔记|编辑器)|(?:并且?|再|直接)(?:写回|替换(?:掉)?(?:当前)?(?:原文|选区))|翻译[^，,]*后写回$/.test(clause)
      || /(?:然后|接着|之后|后)\s*(?:写回|替换(?:掉)?(?:当前)?(?:原文|选区))$/.test(clause)
      || /(?:把|将)(?:当前|这份|整份|这篇|该)?(?:原文|选区|文档|文件|笔记)(?:里|中|内|的)[^，,]{0,60}(?:换成|改成|改为|改掉|替换|删掉|删除)/.test(clause)
      || /(?:在|到)(?:原文|选区|文档|文件|笔记)(?:里|中|内)(?:直接)?(?:改|替换|更新|加|删)/.test(clause)
      || /^(?:请|帮我|请帮我|麻烦|替我|先|直接|\s){0,5}(?:替换|覆盖|修改|更新|编辑|删除)(?:掉|一下)?(?:当前|整个|整篇|整份|这篇|这份|这段|该)?(?:原文|选区|文档|文件|笔记)/.test(clause)
      || /^(?:请|帮我|请帮我|麻烦|替我|直接|\s){0,5}(?:整篇|全文|整体)(?:重写|改写|修改|润色)/.test(clause)
      || /^(?:请|帮我|请帮我|麻烦|替我|直接|\s){0,5}(?:把|将)(?:当前|这份|这篇|该)?(?:(?:文档|文件|笔记|原文)(?:改成|改为|替换为|覆盖为)|选区(?:改成|改为|替换|换成|覆盖))/.test(clause)
      || /^(?:请|帮我|请帮我|麻烦|替我|直接|\s){0,5}用[^，,]+替换(?:掉)?(?:当前)?(?:原文|选区)$/.test(clause)
      || /(?:把|将)(?:全文|整篇|整份|整个文档)[^，,]{0,40}(?:改写|重写|改成|改为|替换)|^(?:请|帮我|请帮我)?(?:直接)?(?:写回|替换|覆盖)$/.test(clause)
  })
}

function isExplanatoryWhyQuestion(query: string): boolean {
  return /^(为什么|为何)/.test(query) && !/(?:请|帮我|替我|麻烦)(?:把|将)?[^。！？!?]*(?:改写|修改|替换|改成|改为|写回|润色)/.test(query)
}

export function shouldIncludeFullDocumentContext(query: string): boolean {
  return isDocumentRewriteIntent(query) && /(整篇|整份|整个|全文|全文档|全部内容|全部文章|完整文章|完整文档|整体(?:改写|重写|润色|修改|优化))/.test(query)
}
