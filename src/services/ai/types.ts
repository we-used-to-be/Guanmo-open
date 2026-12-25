import { DEFAULT_REQUEST_TIMEOUT_MS } from '@/services/requestTimeout'
import type { SourceReferenceId } from './sourceReferences'
import type { RouterConfig } from '@/services/agent/routerConfig'

/** 对话协议类型 */
export type ChatProtocol = 'openai-chat' | 'anthropic-messages' | 'openai-responses'

/** Embedding 协议类型 */
export type EmbeddingProtocol = 'openai-embedding'

/** 供应商标识 */
export type ProviderId = 'openai' | 'deepseek' | 'mimo' | 'siliconflow' | 'zhipu' | 'ollama' | 'coding-plan' | 'anthropic' | 'groq' | 'openrouter' | 'moonshot' | 'custom'

export interface EmbeddingConfig {
  protocol: EmbeddingProtocol
  provider: ProviderId
  baseUrl: string
  apiKey: string
  apiKeyConfigured?: boolean
  credentialVersion?: number
  embeddingModel: string
  timeout: number
}

export interface AiConfig {
  routing?: Partial<RouterConfig>
  protocol: ChatProtocol
  provider: ProviderId
  baseUrl: string
  apiKey: string
  apiKeyConfigured?: boolean
  credentialVersion?: number
  chatModel: string
  streamEnabled: boolean
  webSearchEnabled: boolean
  proactiveSvg?: boolean
  customPreferencePrompt: string
  timeout: number
  maxContextLength: number
  temperature: number
  topP: number
  embedding: EmbeddingConfig
}

export interface ChatMessageTag {
  type: 'file' | 'selection' | 'folder' | 'memory' | 'web'
  title: string
  filePath: string | null
  folderPath?: string
  content?: string | null
  preview: string
  startLine?: number
  endLine?: number
  selectionFrom?: number
  selectionTo?: number
  selectionDocumentVersion?: string
  documentVersion?: string
  documentWorkspace?: string | null
}

export interface ChatMessageContextMeta {
  tagCount: number
  ragSourceCount: number
  webSearchUsed: boolean
  readingScope?: ReadingScope
  sourceCoverage?: ReadingSourceCoverage
}

export type ReadingScope = 'selection' | 'section' | 'document' | 'workspace'

export type ReadingSourceCoverage =
  | 'selected_range'
  | 'section_chunks'
  | 'document_full'
  | 'document_partial'
  | 'workspace_topk'
  | 'none'

export interface LocalChatMessageSource {
  kind?: 'local'
  filePath: string
  fileName: string
  titlePath?: string[]
  heading?: string
  startLine: number
  endLine: number
  contentHash?: string
}

export interface WebChatMessageSource {
  kind: 'web'
  title: string
  url: string
  siteName?: string
  publishedAt?: string
  snippet?: string
}

export interface MemoryChatMessageSource {
  kind: 'memory'
  memoryId: string
  content: string
}

export type ChatMessageSource = LocalChatMessageSource | WebChatMessageSource | MemoryChatMessageSource

export interface ReadingArtifactMessageReference {
  key: `mark:${string}` | `ai:${string}`
  backing: 'reading_mark' | 'reading_artifact'
  type: 'highlight' | 'annotation' | 'summary' | 'question_set' | 'reading_note' | 'ai_explanation'
  title: string
  preview: string
  documentRefs: Array<{
    documentId: string
    filePath?: string
    fileName: string
    locations: Array<{
      startLine?: number
      endLine?: number
      startOffset?: number
      endOffset?: number
    }>
  }>
}

export interface EditConfirmation {
  id: string
  messageId?: string
  oldText: string
  newText: string
  tabId: string
  tabTitle: string
  replaceFrom?: number
  replaceTo?: number
  replaceWholeDocument?: boolean
  changeSummary?: string
  selectionFrom?: number
  selectionTo?: number
  undoOf?: string
  appliedInline?: true
  status: 'pending' | 'applied' | 'rejected'
}

export interface InlineSelectionEdit extends Omit<EditConfirmation, 'id' | 'messageId' | 'status'> {
  documentVersion: string
  filePath: string
}

export type ActionProposalKind =
  | 'save_memory'
  | 'save_reading_artifact'
  | 'create_markdown_note'
  | 'create_reading_reminder'

export type ActionProposalStatus =
  | 'pending'
  | 'executing'
  | 'completed'
  | 'rejected'
  | 'expired'
  | 'failed'

export interface ActionProposal {
  id: string
  messageId?: string
  version: 1
  kind: ActionProposalKind
  effect: 'write_local' | 'schedule'
  capability: 'memory' | 'reading_artifact' | 'markdown_file' | 'reading_reminder'
  title: string
  target: string
  preview: string
  reversible: boolean
  reversibleDescription: string
  riskDescription: string
  payload: Record<string, unknown>
  /** Host-captured workspace for memory confirmation; never supplied by the model. */
  memoryScopeKey?: string | null
  createdAt: number
  expiresAt: number
  updatedAt: number
  status: ActionProposalStatus
  errorCategory?: 'invalid' | 'expired' | 'target_changed' | 'cancelled' | 'execution_failed' | 'unsupported'
}

export interface ChatMessage {
  id?: string
  parentId?: string
  selectionContextAttempted?: boolean
  role: 'system' | 'user' | 'assistant'
  content: string
  timestamp?: number
  tags?: ChatMessageTag[]
  displayContent?: string
  contextMeta?: ChatMessageContextMeta
  sources?: ChatMessageSource[]
  /** 本轮正文中实际确认引用的来源 ID；缺失时兼容旧消息并按未确认来源展示。 */
  referencedSourceIds?: SourceReferenceId[]
  artifactReferences?: ReadingArtifactMessageReference[]
  editConfirmation?: EditConfirmation
  inlineSelectionEdit?: InlineSelectionEdit
  actionProposal?: ActionProposal
  hidden?: boolean
  sessionId?: string
  sessionTitle?: string
}

export interface ChatToolCall {
  id?: string
  name: string
  args: Record<string, unknown>
}

export interface ChatTool {
  type: 'function'
  function: {
    name: string
    description: string
    parameters: {
      type: 'object'
      properties: Record<string, { type: string; description: string }>
      required: string[]
    }
  }
}

/** Request-only protocol messages; never persisted as chat history. */
export type ModelMessage = ChatMessage | {
  role: 'assistant'
  content: string
  tool_calls: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }>
} | {
  role: 'tool'
  content: string
  tool_call_id: string
}

export interface ChatRequest {
  /** Workflow-only transport policy; local flag, never sent in the model payload. */
  strictReviewTransport?: boolean
  messages: ModelMessage[]
  stream?: boolean
  temperature?: number
  maxTokens?: number
  /** Request-local overflow budget and replay guard; never serialized. */
  contextRecoveryWindow?: number
  allowParameterRetry?: boolean
  /** Optional host for consent for this request only; never serialized to the API. */
  authorizationHost?: HTMLDialogElement
  signal?: AbortSignal
  /** Optional surface notification; never includes provider response content. */
  onReasoningUnavailable?: (reason: 'unsupported' | 'fallback') => void
  /** Strict review only: do not discard explicit reasoning parameters and resend. */
  reviewReasoningRetry?: boolean
  /** Numeric accounting hook, never serialized to the provider. */
  onReviewCompatibilityRetry?: () => void
  tools?: ChatTool[]
  toolChoice?: 'auto' | 'none'
  /** 深度思考模式：'off' 关闭 | 'on' 开启 */
  reasoningMode?: 'off' | 'on'
}

export interface ChatResponse {
  id: string
  content: string
  role: 'assistant'
  incomplete?: boolean
  finishReason?: string
  toolCalls?: ChatToolCall[]
  usage?: {
    promptTokens: number
    completionTokens: number
    totalTokens: number
    promptCacheHitTokens?: number
  }
}

export interface StreamChunk {
  content: string
  done: boolean
  incomplete?: boolean
  finishReason?: string
  usage?: ChatResponse['usage']
  toolCallDeltas?: Array<{
    index: number
    id?: string
    name?: string
    arguments?: string
  }>
}

export interface EmbeddingResponse {
  embedding: number[]
  usage?: {
    totalTokens: number
  }
}

/** 连通性校验结果 */
export interface ValidateResult {
  ok: boolean
  /** 错误类型：auth_failed | network_error | not_found | timeout | unknown */
  error?: string
  /** 人类可读的中文错误提示 */
  message?: string
  /** 校验成功时返回可用模型列表 */
  models?: string[]
}

export interface AiProvider {
  readonly agentToolResultMode?: 'text'
  readonly contextWindow?: number
  readonly maxOutputTokens?: number
  observeContextOverflow?(error: unknown, attemptedWindow?: number): number | undefined
  chat(request: ChatRequest): Promise<ChatResponse>
  streamChat(request: ChatRequest): AsyncIterable<StreamChunk>
  embedding(text: string, signal?: AbortSignal): Promise<EmbeddingResponse>
  batchEmbedding(texts: string[], signal?: AbortSignal): Promise<number[][]>
  validateConfig(): Promise<ValidateResult>
  listModels(): Promise<string[]>
}

export const DEFAULT_AI_CONFIG: AiConfig = {
  protocol: 'openai-chat',
  provider: 'custom',
  baseUrl: '',
  apiKey: '',
  chatModel: '',
  streamEnabled: true,
  proactiveSvg: true,
  webSearchEnabled: false,
  customPreferencePrompt: '',
  timeout: DEFAULT_REQUEST_TIMEOUT_MS,
  maxContextLength: 8192,
  temperature: 0.7,
  topP: 1,
  embedding: {
    protocol: 'openai-embedding',
    provider: 'custom',
    baseUrl: '',
    apiKey: '',
    embeddingModel: '',
    timeout: DEFAULT_REQUEST_TIMEOUT_MS,
  },
}

/** 系统流程固定温度（不读取用户设置） */
export const SYSTEM_TEMPERATURE = {
  routing: 0,
  agentPlanning: 0.1,
  agentAnswer: 0.3,
  ragRewrite: 0.1,
  memoryExtract: 0.1,
  editConfirm: 0.1,
} as const

/** 用户可调温度（仅影响普通聊天类输出） */
export function userChatTemperature(userTemp: number): number {
  return userTemp
}

export interface AiPreset {
  key: string
  label: string
  protocol: ChatProtocol | EmbeddingProtocol
  provider: ProviderId
  baseUrl: string
  chatModel?: string
  embeddingModel?: string
}

export const AI_CHAT_PRESETS: AiPreset[] = [
  // ── 通用 / 手动输入 ──
  { key: 'custom', label: '自定义', protocol: 'openai-chat', provider: 'custom', baseUrl: '' },

  // ── OpenAI Chat Completions ──
  { key: 'openai', label: 'OpenAI', protocol: 'openai-chat', provider: 'openai', baseUrl: 'https://api.openai.com/v1', chatModel: 'gpt-6-luna' },
  { key: 'deepseek', label: 'DeepSeek', protocol: 'openai-chat', provider: 'deepseek', baseUrl: 'https://api.deepseek.com', chatModel: 'deepseek-flash' },
  { key: 'zhipu', label: '智谱 GLM', protocol: 'openai-chat', provider: 'zhipu', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', chatModel: 'glm-5.3-flash' },
  { key: 'moonshot', label: '月之暗面 Moonshot', protocol: 'openai-chat', provider: 'moonshot', baseUrl: 'https://api.moonshot.cn/v1', chatModel: 'kimi-k3.1-pro' },
  { key: 'mimo', label: 'MiMo (小米)', protocol: 'openai-chat', provider: 'mimo', baseUrl: 'https://api.xiaomimimo.com/v1', chatModel: 'mimo-v2.6-flash' },
  { key: 'siliconflow', label: 'SiliconFlow', protocol: 'openai-chat', provider: 'siliconflow', baseUrl: 'https://api.siliconflow.cn/v1', chatModel: 'deepseek-ai/DeepSeek-V4.1-Flash' },
  { key: 'groq', label: 'Groq', protocol: 'openai-chat', provider: 'groq', baseUrl: 'https://api.groq.com/openai/v1', chatModel: 'qwen/qwen3.8-27b' },
  { key: 'openrouter', label: 'OpenRouter', protocol: 'openai-chat', provider: 'openrouter', baseUrl: 'https://openrouter.ai/api/v1', chatModel: 'openai/gpt-6-luna' },
  { key: 'ollama', label: 'Ollama 本地', protocol: 'openai-chat', provider: 'ollama', baseUrl: 'http://localhost:11434/v1', chatModel: 'qwen3.5:4b' },

  // ── Coding Plan 系列 (均为 openai-chat 协议) ──
  { key: 'coding-volcengine', label: 'Coding Plan · 火山方舟', protocol: 'openai-chat', provider: 'coding-plan', baseUrl: 'https://ark.cn-beijing.volces.com/api/coding/v3', chatModel: 'deepseek-v4.1-flash-economy' },
  { key: 'coding-ali', label: 'Coding Plan · 阿里百炼', protocol: 'openai-chat', provider: 'coding-plan', baseUrl: 'https://coding.dashscope.aliyuncs.com/v1', chatModel: 'qwen3.7-plus' },
  { key: 'coding-iflytek', label: 'Coding Plan · 讯飞星辰', protocol: 'openai-chat', provider: 'coding-plan', baseUrl: 'https://maas-coding-api.cn-huabei-1.xf-yun.com/v2', chatModel: 'xsparkx2flash' },
  { key: 'coding-tencent', label: 'Coding Plan · 腾讯云', protocol: 'openai-chat', provider: 'coding-plan', baseUrl: 'https://api.lkeap.cloud.tencent.com/coding/v3', chatModel: 'tc-code-latest' },

  // 原生 Anthropic Messages 与 OpenAI Responses 未实现前不提供系统预设。
]

/** 用户自定义预设（持久化到 localStorage，apiKey 除外） */
export interface CustomPreset {
  id: string
  label: string
  protocol: ChatProtocol | EmbeddingProtocol
  provider: ProviderId
  baseUrl: string
  chatModel?: string
  embeddingModel?: string
  /** 预留能力开关（如 stream/tools/vision 等） */
  capabilities?: Record<string, boolean>
}

export const AI_EMBEDDING_PRESETS: AiPreset[] = [
  { key: 'custom', label: '自定义', protocol: 'openai-embedding', provider: 'custom', baseUrl: '' },
  { key: 'openai', label: 'OpenAI', protocol: 'openai-embedding', provider: 'openai', baseUrl: 'https://api.openai.com/v1', embeddingModel: 'text-embedding-3-small' },
  { key: 'siliconflow', label: 'SiliconFlow', protocol: 'openai-embedding', provider: 'siliconflow', baseUrl: 'https://api.siliconflow.cn/v1', embeddingModel: 'BAAI/bge-large-zh-v1.5' },
  { key: 'zhipu', label: '智谱 GLM', protocol: 'openai-embedding', provider: 'zhipu', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', embeddingModel: 'embedding-3' },
  { key: 'ollama', label: 'Ollama 本地', protocol: 'openai-embedding', provider: 'ollama', baseUrl: 'http://localhost:11434/v1', embeddingModel: 'nomic-embed-text' },
]
