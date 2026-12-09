// Archived A arm. Never import these inference rules in current application code.
/**
 * 意图检测器 - 基于打分机制的智能意图识别
 *
 * 设计原则：
 * 1. 不再通过正则直接进入 Agent
 * 2. 使用关键词 + 组合规则 + AppContext + 打分机制
 * 3. 读类工具宽松命中
 * 4. 强依赖问题进入 required
 * 5. 写类工具严格命中
 */

import { classifyMemoryRetrievalIntent } from '@/services/memory/memoryService'
import { isExplicitMemoryWriteIntent } from '@/services/memory/memoryPolicy'

// 能力类型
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

// 意图分数
export interface IntentScore {
  capability: Capability
  score: number
  signals: string[]
  isRequired: boolean
}

// 意图检测结果
export interface IntentDetectionResult {
  candidates: Capability[]
  required: Capability[]
  scores: IntentScore[]
}

// 应用上下文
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

// 关键词配置
const KEYWORD_CONFIG: Record<Capability, { weak: string[]; strong: string[] }> = {
  memory: {
    weak: ['记忆', '城市', '偏好', '习惯', '地址', '喜欢', '记得', '之前说过', '告诉过你'],
    strong: ['查询记忆', '搜索记忆', '我的记忆', '记住', '保存记忆', '添加记忆', 'remember'],
  },
  knowledge: {
    weak: ['知识', '文档', '笔记', '资料', '索引', 'rag', '文件内容', '文章', '这篇', '提到', '总结', '解释', '分析', '概述', '归纳'],
    strong: ['知识库', '本地知识', '本地文档', '文档库', '资料库', '笔记库', 'search_knowledge', '查找文档', '搜索文档'],
  },
  artifact_read: {
    weak: ['回顾成果', '以前的成果', '最近成果', '阅读成果', '高亮', '批注', '摘要', '问题集'],
    strong: ['搜索阅读成果', '查找阅读成果', '查看阅读成果', '阅读成果库', 'search_reading_artifacts', 'get_reading_artifact'],
  },
  selection_context: {
    weak: [],
    strong: [],
  },
  file_read: {
    weak: ['文件', '文档', '内容', '看看', '查看', '读取', '打开'],
    strong: ['读取文件', '查看文件', '打开文件', '文件内容', 'read_context_file'],
  },
  file_write: {
    weak: ['修改', '改写', '润色', '优化', '重写', '调整', '更新'],
    strong: ['修改文件', '改写文档', '替换内容', 'replace_current_tab_text', '编辑文件'],
  },
  action: {
    weak: ['阅读成果', '提醒'],
    strong: [
      '保存为阅读成果', '保存阅读成果',
      '创建阅读提醒', '设置阅读提醒', '创建提醒', '设置提醒', '添加提醒', '提醒我',
    ],
  },
  web: {
    weak: ['搜索', '查找', '网上', '联网', '最新', '新闻', '查一下', '搜一下'],
    strong: ['网络搜索', '联网搜索', '网上搜索', 'web_search', '搜索信息', '查找信息'],
  },
  time: {
    weak: ['时间', '日期', '几点', '今天', '现在', '当前', '星期', '周几'],
    strong: ['当前时间', '今天日期', '现在几点', 'get_current_time', '今天星期几'],
  },
}

// 正则模式配置
const REGEX_PATTERNS: Record<Capability, RegExp[]> = {
  memory: [
    /(查询|搜索|查看|找找).*(记忆|我的记忆|长期记忆)/i,
    /(记住|记下来|保存|添加).*(记忆|到记忆|进记忆)/i,
    /remember/i,
  ],
  knowledge: [
    /(查|查找|查询|搜索|检索|找找|看看).*(文档|文件|笔记|资料|知识库|索引|rag)/i,
    /(文档|文件|笔记|资料|知识库|索引|rag).*(有没有|是否有|哪些|哪里|提到|相关|包含)/i,
    /(根据|基于).*(知识库|本地文档|笔记|资料|rag|文件|文档).*(回答|总结|分析|归纳)/i,
    /(总结|解释|分析|概述|归纳).*(文件|文档|笔记|内容|这篇)/i,
    /(这个文件|这篇).*(什么|说|讲|内容)/i,
    /(什么|说|讲|内容).*(这个文件|这篇)/i,
    /(?:[\w\u4e00-\u9fff ._-]+\.(?:md|markdown|mdx|txt)).*(?:总结|解释|分析|概述|归纳|说了什么|讲了什么|提到|内容)/i,
    /(?:总结|解释|分析|概述|归纳|看看|查询|检索).*(?:[\w\u4e00-\u9fff ._-]+\.(?:md|markdown|mdx|txt))/i,
  ],
  artifact_read: [
    /(搜索|查找|查看|回顾|读取|整理|比较|总结).*(阅读成果|高亮|批注|摘要|问题集|阅读笔记|AI解读)/i,
    /(阅读成果|高亮|批注|摘要|问题集).*(有哪些|以前|最近|相关|对比|比较|搜索|查找|查看|回顾)/i,
  ],
  selection_context: [],
  file_read: [
    /(读取|查看|打开|看看).*(文件|文档)/i,
    /(文件|文档).*(内容|里面|说了什么)/i,
  ],
  file_write: [
    /^(修改|改写|润色|优化|重写|覆写|重构|调整|更新|扩写|缩写|续写|替换|改成|改为|加粗|斜体|删掉|删除|插入|补充|撤销|恢复|还原|改回|取消)/,
    /^(算了|不改了|还是不改了|别改了|不用改了|先不改了|先别改了)/,
    /(算了|不改了|别改了|不用改了|先不改了|先别改了)[\s\S]*(刚才|上次|前面|之前|修改|改动)/,
    /(修改|改写|润色|优化|重写|覆写|重构|调整|更新|替换|改成|改为|加粗|斜体|删掉|删除|插入|补充|撤销|恢复|还原|改回|取消)[\s\S]*(文本|内容|文件|文档|段落|句子|选中|选择|tag|标签|上下文|这段|上面|前面|刚才)/,
    /(文本|内容|文件|文档|段落|句子|选中|选择|tag|标签|上下文|这段|上面|前面|刚才)[\s\S]*(修改|改写|润色|优化|重写|覆写|重构|调整|更新|替换|改成|改为|加粗|斜体|删掉|删除|插入|补充|撤销|恢复|还原|改回|取消)/,
    /^(帮我|请|把|将).*(修改|改写|润色|优化|重写|覆写|重构|调整|更新|替换|改成|改为|加粗|斜体|删掉|删除|插入|补充|撤销|恢复|还原|改回|取消)/,
  ],
  action: [
    /(保存|存为|添加).*(阅读成果|摘要|问题集|批注)/i,
    /(?:创建|设置|添加)(?:一个|一条)?(?:阅读)?提醒|提醒我/i,
  ],
  web: [
    /^(搜索|查找|帮我搜|网上搜|联网搜)/,
    /(?:网上|联网|互联网|最新|新闻|实时|今天).*(?:搜索|查找|搜|查询|资料|信息)/,
    /(?:搜索|查找|查询|搜).*(?:网上|联网|互联网|最新|新闻|实时)/,
    /(帮我|请|能不能).*(查一下|搜一下|搜索|查找|查询)/,
    /(查一下|搜一下|搜索一下|查找一下).*(信息|资料|新闻|内容|话题)/,
    /(最新|最近|今日|今天).*(新闻|资讯|消息|动态)/,
  ],
  time: [
    /(现在|当前|此刻|今天).*(几点|时间|日期|几号|星期)/,
    /(几点了|当前时间|当前日期|今天几号|今天星期)/,
    /(今天|今日).*(是|几号|星期|周几)/,
    /(现在|当前).*(是|几点|时间)/,
    /(星期|周).*(几|几号)/,
    /(时间|日期|几点).*(现在|当前|今天)/,
  ],
}

const NOTE_CREATION_COMMAND = /(?:^|[，,；;。！？!?\n])\s*(?:(?:请问|请|可以|可否|能(?:不能|否)?|[你您]|帮(?:我|忙)|麻烦|再|然后|提议|先|直接)\s*)*(?:在(?:观墨|当前工作区)(?:中|里)?\s*)?(?:(?:把|将)[^，,；;。！？!?\n]{1,40}?)?(?:新建|创建|建|保存(?:为|成)?|另存为|存成)\s*/g
const NOTE_CREATION_TARGET = /^(?:(?:一[份篇条个]\s*)?(?:(?:名为|叫(?:作)?)\s*[「『“"][^」』”"\r\n]{1,60}[」』”"]\s*的\s*)?(?:Markdown\s*)?(?:阅读|读书)?|[^，,；;。！？!?\n]*?\bMarkdown\b[^，,；;。！？!?\n]*?)笔记(?!本|软件|应用|网站)/i
const NOTE_CREATION_EXPLANATION = /^\s*(?:的|(?:[，,]\s*)?(?:怎么|怎样|如何|为什么|是否|会不会|是什么|有什么|有哪些|(?:步骤|方法|流程)(?:是|有|怎么|如何)))/

function isNoteCreationIntent(query: string): boolean {
  for (const command of query.matchAll(NOTE_CREATION_COMMAND)) {
    const object = query.slice(command.index + command[0].length)
    const target = NOTE_CREATION_TARGET.exec(object)
    if (target && !NOTE_CREATION_EXPLANATION.test(object.slice(target[0].length))) return true
  }
  return false
}

const REMINDER_CREATION_PATTERN = /(?:创建|设置|添加)(?:一个|一条)?(?:阅读)?提醒|提醒我/i

export function isReminderCreationIntent(query: string): boolean {
  return REMINDER_CREATION_PATTERN.test(query.trim())
}

export type SelectionRequestKind = 'none' | 'fast' | 'context' | 'explicit_lookup'

const SELECTION_EXPLICIT_LOOKUP_PATTERN = /(搜索|检索|查询|知识库|本地文档|读取文件|查看文件|打开文件|查看全文|阅读全文|全文内容|上下文|前后文|附近内容|周围内容)/i
const SELECTION_CONTEXT_LOOKUP_PATTERN = /(上下文|前后文|上文|下文|附近内容|周围内容)/i
const SELECTION_QUESTION_PATTERN = /(为什么|为何|怎么|如何|原因|理由|推导|证明|怎么算|哪里错|错在哪|是否正确|对不对|区别|对比|不同|联系|关系)/i
const SELECTION_FAST_PATTERN = /(总结|翻译|润色|改写|解释|说明|分析|整理|提炼|格式化|概述|归纳|含义|意思)/i
const DOCUMENT_REWRITE_PATTERN = /(改写|润色|优化|重写|覆写|替换|写回|调整(?:结构|层级|语气|措辞|格式)?|扩写|缩写|精简|压缩|续写|格式化|优化\s*Markdown|Markdown\s*格式|标题层级|保留原意|语气|措辞|更(?:正式|自然|简洁|清晰|学术|口语|严谨|流畅)|改成|改为)/i
const LOCAL_RESEARCH_PATTERN = /(研究|调研|综述|梳理|归纳|综合|对比|比较|分析).*(知识库|本地(?:知识|文档|资料)|文档库|资料库|笔记库|我的(?:文档|笔记|资料)|资料里|笔记里|文档里|已有资料|本地资料|本地知识库)|(?:知识库|本地(?:知识|文档|资料)|文档库|资料库|笔记库|我的(?:文档|笔记|资料)|资料里|笔记里|文档里|已有资料|本地资料|本地知识库).*(研究|调研|综述|梳理|归纳|综合|对比|比较|分析|有没有|是否|哪些|如何|为什么|结论|观点|证据)|(?:根据|基于|结合).*(知识库|本地(?:知识|文档|资料)|文档库|资料库|笔记库|我的(?:文档|笔记|资料)|已有资料|本地资料|本地知识库).*(回答|分析|归纳|综合|对比|比较|判断|说明)|资料里有没有|笔记里有没有|文档里有没有|根据知识库|结合我的笔记|结合我的资料/i
const TOPIC_RESEARCH_PATTERN = /^(?:(?:请|帮我|麻烦)(?:先)?\s*)?(?:研究一下|调研一下|做个研究|做一份研究|做个调研|做一份调研|综述一下|梳理一下|归纳一下|综合分析一下|研究|调研|综述|梳理|归纳|综合分析)[\s：:，,]*(.+)$/i
const SCOPED_TEXT_TARGET_PATTERN = /^(?:这个|这份|这篇|这段|当前|本轮|选中|上述|上面|以下|该(?:文件|文档|笔记|文章|内容|文本|选区))/i
const SECTION_SCOPE = /本节|这一节|该节|当前章节|这个章节|该章节|章节内容|标题下|本小节|这一小节|当前小节/.source
const TITLE_SCOPE = /这个标题|该标题/.source
const SECTION_READING_PATTERN = new RegExp(`${SECTION_SCOPE}|${TITLE_SCOPE}`)
const READ_ACTION = /读取|阅读|查看|看看|读一下|看一下|结合|根据|参考|对比|比较|分析|总结|概括|归纳|梳理/.source
const READ_ACTION_PREFIX = /(?<!(?:不要|不用|无需|不必|禁止|别)\s*(?:先\s*)?)/.source
const READ_ACTION_SUFFIX = /\s*(?:一下|下)?\s*/.source
const DEFINITION_SUFFIX = /(?:的)?(?:怎样理解|是什么意思|什么意思|指什么|指的是|含义)/.source
const EXPLICIT_SELECTION_READ_PATTERN = new RegExp(
  `${READ_ACTION_PREFIX}(?:${READ_ACTION})${READ_ACTION_SUFFIX}(?:前后文|上文|下文|附近内容|周围内容|上下文)(?!${DEFINITION_SUFFIX}|对象|变量|参数)`,
)
const EXPLICIT_SECTION_READ_PATTERN = new RegExp(
  `${READ_ACTION_PREFIX}(?:${READ_ACTION}|解释|讲解)${READ_ACTION_SUFFIX}(?:(?:${SECTION_SCOPE})|(?:${TITLE_SCOPE})(?:下|的(?:正文|内容|章节)|对应的?(?:正文|内容|章节)))(?!${DEFINITION_SUFFIX})`,
)

export function isSectionReadingIntent(query: string, context: AppContext = {}): boolean {
  return Boolean(context.hasSelection) && EXPLICIT_SECTION_READ_PATTERN.test(query)
}

function isTopicResearchIntent(query: string): boolean {
  const match = query.trim().match(TOPIC_RESEARCH_PATTERN)
  if (!match) return false
  const target = match[1].trim()
  return target.length > 0 && !SCOPED_TEXT_TARGET_PATTERN.test(target)
}

export function isLocalResearchIntent(query: string): boolean {
  const normalized = query.trim()
  return LOCAL_RESEARCH_PATTERN.test(normalized) || isTopicResearchIntent(normalized)
}

/** Product-library shorthand plus a lookup action; a bare “库” is not sufficient. */
export function isKnowledgeLookupIntent(query: string): boolean {
  const text = query.trim()
  if (isLocalAttachmentComparison(text)) return true
  return /^(?:(?:请|帮我|麻烦)(?:先)?\s*)?(?:看看|查看|查查|查找|查询|搜索|检索|找找)(?:一下)?\s*(?:在|从)?(?:库里(?:面)?|库中).+/.test(text)
    || /^(?:(?:请|帮我|麻烦)(?:先)?\s*)?(?:在|从)?(?:库里(?:面)?|库中).*(?:有没有|是否有|有无|查询|搜索|检索|查找|找找).+/.test(text)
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

export function isSelectionRewriteCandidate(query: string): boolean {
  if (/(?:只|仅)(?:需|要)?(?:在聊天|输出|给我)|(?:不要|不用|无需|不必|别)(?:直接)?(?:写回|替换|修改|改动|覆盖)/.test(query)) return false
  return query.split(/[。！？!?\n]/).some(part => {
    const clause = part.trim()
    if (isDocumentEditQuestion(clause)
      || /^(?:为什么|为何|怎么|如何|解释|说明|这里的|这是指|这个是指)|(?:是什么意思|指什么|怎么做|如何操作)$/.test(clause)) return false
    if (/(?:两|二|三|四|五|多|几个|[2-9]\d*)\s*(?:个|种|份|版)?\s*(?:不同的?)?(?:版本|稿件|改写方案)|对照(?:几个|多个|不同)版本/.test(clause)) return false
    return /^(?:请|帮我|请帮我|麻烦|能否|能不能|可以|请你|替我|再|把|将|对|给|基于|结合|这段|选区|这句话|这部分|原文|当前选区|稍微|先|直接|\s){0,8}(?:改写|润色|优化|重写|调整|扩写|缩写|精简|压缩|续写|格式化|总结|概括|提炼|整理|改成|改为|更简洁|更自然)/.test(clause)
      || /^(?:把|将|对)(?:这段|选区|这句话|这部分|这段话|原文|当前选区|选中的.{0,10})(?:内容|文字|文本)?(?:进行|做一下|稍微)?(?:改写|润色|优化|重写|调整|扩写|缩写|精简|压缩|续写|格式化|总结|概括|提炼|整理|改成|改为)/.test(clause)
  })
}

function isExplanatoryWhyQuestion(query: string): boolean {
  return /^(为什么|为何)/.test(query) && !/(?:请|帮我|替我|麻烦)(?:把|将)?[^。！？!?]*(?:改写|修改|替换|改成|改为|写回|润色)/.test(query)
}

const FILE_SUMMARY_PATTERN = /(?:总结|概述|归纳|梳理|提炼|结构化总结).*(?:文件|文档|笔记|文章|这篇|这个文件|内容)|(?:文件|文档|笔记|文章|这篇|这个文件).*(?:总结|概述|归纳|梳理|提炼|结构化总结)|AI\s*总结该文件/i

export function isFileSummaryIntent(query: string, context: AppContext = {}): boolean {
  const selectionOnly = Boolean(context.hasSelection)
    && !context.hasFileAttachment
    && !context.hasFolderAttachment
  return Boolean(context.hasContextTags)
    && (!selectionOnly || isExplicitFullFileReadIntent(query))
    && FILE_SUMMARY_PATTERN.test(query.trim())
}

export function isExplicitFullFileReadIntent(query: string): boolean {
  return /(?:全文|全文档|整篇|整份(?:文件|文档)|整个(?:文件|文档)|通篇|全部内容|完整(?:文件|文档|文章|内容))/.test(query.trim())
}

const WEB_COMPARISON_PATTERN = /(联网|上网|网上|互联网|web|Web|外部资料|网上资料|官网|官方|最新|最近|现在|当前|实时|新闻|资料更新|是否过时|过时|验证|核对|对照|对比).*(知识库|本地|笔记|资料|文档|已有资料|我的资料|网上|外部|官网|官方|最新|现在|当前)|(?:知识库|本地|笔记|资料|文档|已有资料|我的资料).*(联网|上网|网上|互联网|web|Web|外部资料|网上资料|官网|官方|最新|最近|现在|当前|实时|资料更新|是否过时|过时|验证|核对|对照|对比)|和网上.*(对比|对照|验证|核对)|跟网上.*(对比|对照|验证|核对)|联网验证|网上验证|外部验证|官网验证|查官网|看官网|最新资料|网上资料|外部资料|是否过时/i

function isLocalAttachmentComparison(query: string): boolean {
  return /附件/.test(query) && /知识库/.test(query) && /比较|对比|对照|核对/.test(query)
    && !/联网|上网|网上|互联网|\bweb\b|外部|官网|官方|新闻|实时/i.test(query)
}

export function isWebComparisonIntent(query: string): boolean {
  return !isLocalAttachmentComparison(query) && WEB_COMPARISON_PATTERN.test(query.trim())
}

/**
 * 选区请求优先按当前动作分类，避免“这个/这里/那个”等指代词单独触发工具。
 */
export function classifySelectionRequest(query: string, context: AppContext = {}): SelectionRequestKind {
  if (!context.hasSelection) return 'none'
  if (SECTION_READING_PATTERN.test(query)) return 'context'
  if (SELECTION_CONTEXT_LOOKUP_PATTERN.test(query)) return 'context'
  if (SELECTION_EXPLICIT_LOOKUP_PATTERN.test(query) || isKnowledgeLookupIntent(query)) return 'explicit_lookup'
  if (SELECTION_QUESTION_PATTERN.test(query) && !isDocumentRewriteIntent(query)) return 'fast'
  if (SELECTION_FAST_PATTERN.test(query)) return 'fast'
  return 'none'
}

/**
 * 计算单个能力的意图分数
 */
function scoreCapability(
  capability: Capability,
  query: string,
  context: AppContext
): IntentScore {
  const text = query.trim().toLowerCase()
  const config = KEYWORD_CONFIG[capability]
  const patterns = REGEX_PATTERNS[capability]
  const signals: string[] = []
  let score = 0
  if (capability === 'memory' && classifyMemoryRetrievalIntent(query) === 'none' && !shouldAllowMemoryWrite(query)) {
    return { capability, score: 0, isRequired: false, signals }
  }

  // 弱信号匹配（宽松）
  for (const keyword of config.weak) {
    if (text.includes(keyword.toLowerCase())) {
      score += 1
      signals.push(`weak:${keyword}`)
    }
  }

  // 强信号匹配（严格）
  for (const keyword of config.strong) {
    if (text.includes(keyword.toLowerCase())) {
      score += 3
      signals.push(`strong:${keyword}`)
    }
  }

  // 正则模式匹配
  for (const pattern of patterns) {
    if (pattern.test(text)) {
      score += 2
      signals.push(`regex:${pattern.source.slice(0, 30)}`)
    }
  }

  if (capability === 'action' && isNoteCreationIntent(query)) {
    score = Math.max(score, 4)
    signals.push('classifier:note_creation')
  }
  if (capability === 'action' && isReminderCreationIntent(query)) {
    score = Math.max(score, 4)
    signals.push('classifier:reminder_creation')
  }

  if (capability === 'artifact_read' && /(保存|存为|添加|生成).*(阅读成果|摘要|问题集|批注)/i.test(query)) {
    score = 0
    signals.push('action:save_not_artifact_read')
  }
  if (capability === 'artifact_read' && /(搜索|查找|查看|回顾|读取|整理|比较|总结).*(阅读成果|成果库)/i.test(query)) {
    score = Math.max(score, 4)
    signals.push('classifier:artifact_read')
  }
  if (capability === 'artifact_read' && /(阅读成果|高亮|批注|摘要|问题集).*(有哪些|有什么|最近|以前|相关)/i.test(query)) {
    score = Math.max(score, 4)
    signals.push('classifier:artifact_inventory')
  }

  if (capability === 'knowledge' && isLocalResearchIntent(query)) {
    score += 4
    signals.push('classifier:local_research')
  }
  if (capability === 'knowledge' && isKnowledgeLookupIntent(query)) {
    score = Math.max(score, 4)
    signals.push('classifier:knowledge_lookup')
  }
  if (capability === 'file_read' && isKnowledgeLookupIntent(query) && !context.hasOpenFile
    && !signals.some(signal => signal.startsWith('strong:'))) {
    score = 0
    signals.push('classifier:library_lookup_not_file')
  }
  if ((capability === 'knowledge' || capability === 'web') && isWebComparisonIntent(query)) {
    score += 4
    signals.push('classifier:web_comparison')
  }

  // 上下文加成
  if (capability === 'file_write' && context.hasRecentEdit && isImplicitEditContinuation(query)) {
    score += 2
    signals.push('context:implicit_edit_continuation')
  }
  if (capability === 'file_read' && context.hasOpenFile && score > 0) {
    score += 1
    signals.push('context:open_file')
  }
  if (capability === 'file_read' && isFileSummaryIntent(query, context)) {
    score += 4
    signals.push('classifier:file_summary')
  }
  if (capability === 'file_write' && isDocumentRewriteIntent(query)) {
    score += context.hasContextTags ? 5 : 3
    signals.push('classifier:document_rewrite')
  }
  if (capability === 'file_write' && isTopicResearchIntent(query)) {
    score = 0
    signals.push('classifier:topic_research_not_write')
  }
  if (capability === 'file_write' && isExplanatoryWhyQuestion(query.trim())) {
    score = 0
    signals.push('classifier:explanatory_question_not_write')
  }
  if (capability === 'memory' && context.hasContextTags && score > 0) {
    score += 1
    signals.push('context:context_tags')
  }

  // 特殊处理：记忆意图使用统一分类器
  if (capability === 'memory') {
    const memoryIntent = classifyMemoryRetrievalIntent(query)
    if (memoryIntent === 'strong') {
      score += 4
      signals.push('classifier:strong')
    } else if (memoryIntent === 'weak') {
      score += 2
      signals.push('classifier:weak')
    }
  }

  const selectionRequestKind = classifySelectionRequest(query, context)
  const isSelectionRewrite = selectionRequestKind === 'fast' && isDocumentRewriteIntent(query)
  if (selectionRequestKind === 'fast' && !isSelectionRewrite) {
    score = 0
    signals.push('context:selection_fast_path')
  }
  if (isSelectionRewrite && capability !== 'file_write' && capability !== 'selection_context') {
    score = 0
    signals.push('context:selection_rewrite_write_only')
  }
  if (
    selectionRequestKind === 'context'
    && capability === 'file_write'
    && SELECTION_QUESTION_PATTERN.test(query)
  ) {
    score = 0
    signals.push('context:selection_question_not_write')
  }
  if (
    capability === 'selection_context'
    && (
      selectionRequestKind === 'context'
      || (context.hasSelection && isDocumentRewriteIntent(query) && /(上下文|前后文|附近|周围|结合|结构|标题层级|逻辑|衔接)/i.test(query))
    )
  ) {
    score = isSectionReadingIntent(query, context) || EXPLICIT_SELECTION_READ_PATTERN.test(query) ? 4 : 2
    signals.push(`context:selection_${selectionRequestKind}`)
  }

  if (capability === 'file_write') {
    if (isExplicitDocumentWriteIntent(query)) {
      score = Math.max(4, score)
      signals.push('classifier:explicit_document_write')
    } else if ((context.hasEditableSelection ?? context.hasSelection) && isSelectionRewriteCandidate(query)) {
      score = 3
      signals.push('classifier:selection_rewrite_candidate')
    } else if (!(context.hasRecentEdit && isImplicitEditContinuation(query))) {
      score = 0
      signals.length = 0
    }
  }

  // 判断是否为强依赖
  const isRequired = score >= 4 || (capability === 'memory' && classifyMemoryRetrievalIntent(query) === 'strong')

  return {
    capability,
    score,
    signals,
    isRequired,
  }
}

/**
 * 检测用户意图
 *
 * @param query 用户查询
 * @param context 应用上下文
 * @returns 意图检测结果
 */
export function detectIntentScores(
  query: string,
  context: AppContext = {}
): IntentDetectionResult {
  const capabilities: Capability[] = ['memory', 'knowledge', 'artifact_read', 'selection_context', 'file_read', 'file_write', 'action', 'web', 'time']

  const scores = capabilities.map(cap => scoreCapability(cap, query, context))

  // 候选能力：分数 > 0
  const candidates = scores
    .filter(s => s.score > 0)
    .sort((a, b) => b.score - a.score)
    .map(s => s.capability)

  // 强依赖能力：isRequired = true
  const required = scores
    .filter(s => s.isRequired)
    .map(s => s.capability)

  return {
    candidates,
    required,
    scores,
  }
}

/**
 * 判断是否应该使用 Agent 模式（收紧弱信号）。
 *
 * 规则：
 * - 无候选能力 → direct
 * - 有强信号（strong keyword / regex / classifier / context）→ agent
 * - 多个不同能力的弱信号（≥2 个不同 capability）→ agent
 * - 单一弱关键词 → direct（这是收紧的核心）
 */
export function shouldUseAgentMode(
  query: string,
  context: AppContext = {}
): boolean {
  const result = detectIntentScores(query, context)
  if (result.candidates.length === 0) return false

  // 有强依赖能力（score >= 4）→ agent
  if (result.required.length > 0) return true

  // 单一弱词（不含空格）不应被 regex 视为强信号
  const isSingleWeakWord = !query.trim().includes(' ')

  // 有非弱信号（strong / classifier / context，以及非单一弱词的 regex）→ agent
  const hasStrongSignal = result.scores.some((s) =>
    s.signals.some(
      (sig) => {
        if (sig.startsWith('strong:') || sig.startsWith('classifier:') || sig.startsWith('context:')) {
          return true
        }
        // regex 信号：单一弱词不视为强信号
        if (sig.startsWith('regex:') && !isSingleWeakWord) {
          return true
        }
        return false
      },
    ),
  )
  if (hasStrongSignal) return true

  // 多个不同弱关键词（≥2 个不同的弱关键词）→ agent
  const weakKeywords = new Set<string>()
  for (const s of result.scores) {
    if (s.score > 0 && !s.isRequired) {
      for (const sig of s.signals) {
        if (sig.startsWith('weak:')) {
          weakKeywords.add(sig.slice(5))
        }
      }
    }
  }
  if (weakKeywords.size >= 2) return true

  // 单一弱关键词 → direct
  return false
}

/**
 * 判断是否允许记忆写入
 */
export function shouldAllowMemoryWrite(query: string): boolean {
  return isExplicitMemoryWriteIntent(query)
}

/**
 * 判断是否为隐式编辑继续
 */
export function isImplicitEditContinuation(query: string): boolean {
  const text = query.trim()
  return [
    /^(再|继续|接着|然后|请再|帮我再).*(简洁|精简|改|修改|优化|润色|重写|调整|更新|扩写|缩写|补充|删|删除|翻译|格式|详细|正式|口语|柔和|自然|生动)/,
    /^(更|稍微|语气|措辞|风格|表达|把它|将它|这个|这段|刚才的).*(简洁|精简|详细|正式|口语|柔和|自然|生动|清晰|学术|轻松|严谨|优化|润色|调整|改)/,
    /^(更|稍微).+(些|一点|一些)$/,
  ].some((pattern) => pattern.test(text))
}

/**
 * 判断是否需要全文件上下文
 */
export function shouldIncludeFullDocumentContext(query: string): boolean {
  return isDocumentRewriteIntent(query) && /(整篇|整份|整个|全文|全文档|全部内容|全部文章|完整文章|完整文档|整体(?:改写|重写|润色|修改|优化))/.test(query)
}
