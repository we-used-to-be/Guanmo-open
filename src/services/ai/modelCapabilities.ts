// Observe existing authorized chat model-list requests. No probing or credential persistence.
import type { AiConfig } from './types'
type Target = Pick<AiConfig, 'baseUrl' | 'protocol' | 'chatModel' | 'credentialVersion'>
export type ModelCapacity = { modelWindow?: number; maxOutputTokens?: number }
export const AUTO_REVIEW_CAP = 128 * 1024
export const MAX_MANUAL_REVIEW_WINDOW = 2 * 1024 * 1024
// Plausibility bound for untrusted catalog numbers, not a model or business limit.
const MAX_CATALOG = 64 * 1024 * 1024
const entries = new Map<string,{value?: ModelCapacity; ticket:number}>()
const listeners = new Set<() => void>()
const runtimeLimits = new Map<string, number>()
let revision = 0, sequence = 0
export function reviewContextChanged() {
  revision++
  listeners.forEach(notify => notify())
}
export const getReviewContextRevision = () => revision
export function subscribeReviewContextChanges(notify: () => void) {
  listeners.add(notify)
  return () => { listeners.delete(notify) }
}
function endpoint(baseUrl: string) {
  try {
    const url = new URL(baseUrl)
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) return null
    return url.origin + url.pathname.replace(/\/+$/, '')
  } catch { return null }
}
export function reviewTargetKey(config?: Target | null) {
  if (!config?.chatModel?.trim() || !config.protocol || config.chatModel.length > 512) return null
  const url = endpoint(config.baseUrl)
  return url && JSON.stringify([config.protocol, url, config.chatModel])
}
function runtimeKey(config: Target) {
  const key = reviewTargetKey(config)
  return key && JSON.stringify([key, config.credentialVersion ?? null])
}
export function validTokenCount(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) > 0
}
export function validManualWindow(value: unknown): value is number {
  return validTokenCount(value) && value >= 512 && value <= MAX_MANUAL_REVIEW_WINDOW
}
function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : {}
}
function minValid(...values: unknown[]) {
  const valid = values.filter((v): v is number => validTokenCount(v) && v <= MAX_CATALOG)
  return valid.length ? Math.min(...valid) : undefined
}
function readCatalog(data: unknown, model: string): ModelCapacity | undefined {
  if (!Array.isArray(data)) return
  let modelWindow: number | undefined, maxOutputTokens: number | undefined
  for (const item of data) {
    const row = record(item)
    if (row.id !== model) continue
    // DeepSeek, vLLM and OpenRouter declare total capacity via these names.
    // Input-only limits, max_tokens and architecture limits are not total capacity.
    const provider = record(row.top_provider)
    modelWindow = minValid(modelWindow, row.context_window, row.max_model_len, row.context_length, provider.context_length)
    maxOutputTokens = minValid(maxOutputTokens, row.max_output_tokens, provider.max_completion_tokens)
  }
  return modelWindow || maxOutputTokens ? { modelWindow, maxOutputTokens } : undefined
}
// Only retain the currently configured model. Late responses must not replace newer results.
export function beginChatModelCatalog(config: Target) {
  const key = runtimeKey(config)
  if (!key) return () => {}
  const seq = ++sequence, old = entries.get(key)
  entries.delete(key)
  if (entries.size >= 64) entries.delete(entries.keys().next().value!)
  entries.set(key, { value: old?.value, ticket: seq })
  return (data: unknown) => {
    const prior = entries.get(key)
    if (prior?.ticket !== seq) return
    const value = readCatalog(data, config.chatModel)
    entries.set(key, { value, ticket: seq })
    if (prior.value?.modelWindow !== value?.modelWindow || prior.value?.maxOutputTokens !== value?.maxOutputTokens) reviewContextChanged()
  }
}
export function observedModelCapacity(config: Target) {
  const key = runtimeKey(config)
  const entry = key ? entries.get(key) : undefined
  return entry?.value
}
// Called only after explicit, safely retryable context-overflow classification.
// Values are scoped to the destination and credential epoch, never persisted.
export function recordModelContextOverflow(config: Target, attemptedWindow: number, reportedWindow?: number) {
  const key = runtimeKey(config)
  if (!key || !validTokenCount(attemptedWindow) || attemptedWindow > MAX_CATALOG) return
  const prior = runtimeLimits.get(key)
  const hard = minValid(prior, observedModelCapacity(config)?.modelWindow, officialModelCapacity(config)?.modelWindow)
  // Only explicitly confirmed smaller total capacity can tighten shared state.
  // Unknown/same-window errors and manual allocation failures are NOT capacity evidence.
  if (validTokenCount(reportedWindow) && reportedWindow >= 128 && reportedWindow < (hard ?? attemptedWindow)) {
    runtimeLimits.delete(key)
    if (runtimeLimits.size >= 64) runtimeLimits.delete(runtimeLimits.keys().next().value!)
    runtimeLimits.set(key, reportedWindow)
    reviewContextChanged()
  }
  // The return value is a *request-local* recovery budget; no guessed limit is stored.
  const cap = minValid(hard,runtimeLimits.get(key),attemptedWindow)!
  if (cap < attemptedWindow) return cap
  return cap > 512 ? Math.max(512, Math.floor(cap / 2)) : undefined
}
export function runtimeModelWindow(config: Target) {
  const key = runtimeKey(config)
  return key ? runtimeLimits.get(key) : undefined
}
// Sources and review date are in the handoff. Never transfer these limits to look-alike gateways.
export function officialModelCapacity(config: Target): ModelCapacity | undefined {
  const url = endpoint(config.baseUrl)
  if (config.protocol !== 'openai-chat' && config.protocol !== 'openai-responses') return
  if (url === 'https://api.deepseek.com' || url === 'https://api.deepseek.com/v1') {
    if (['deepseek-flash','deepseek-v4-flash','deepseek-v4-flash-vision-exp','deepseek-v4-pro'].includes(config.chatModel))
      return { modelWindow: 1048576, maxOutputTokens: 393216 }
  }
  if (url === 'https://open.bigmodel.cn/api/paas/v4' && config.chatModel === 'glm-5.3-flash') return { modelWindow: 1000000, maxOutputTokens: 128000 }
  if (url === 'https://api.moonshot.cn/v1' && ['kimi-k3.1-pro','kimi-k3.1-pro-highspeed','kimi-k3'].includes(config.chatModel)) return { modelWindow: 1000000 }
  if (url === 'https://api.xiaomimimo.com/v1' && config.chatModel === 'mimo-v2.6-flash') return { modelWindow: 1000000, maxOutputTokens: 128000 }
  if (url === 'https://api.siliconflow.cn/v1' && config.chatModel === 'deepseek-ai/DeepSeek-V4.1-Flash') return { modelWindow: 1048576 }
  if (url === 'https://api.groq.com/openai/v1' && config.chatModel === 'qwen/qwen3.8-27b') return { modelWindow: 131072, maxOutputTokens: 16384 }
  if (url === 'https://ark.cn-beijing.volces.com/api/coding/v3' && config.chatModel === 'deepseek-v4.1-flash-economy') return { modelWindow: 1048576, maxOutputTokens: 393216 }
  if (url === 'https://api.openai.com/v1') {
    if (['o3','o3-2025-04-16','o4-mini','o4-mini-2025-04-16'].includes(config.chatModel)) return { modelWindow:200000,maxOutputTokens:100000 }
    if (config.chatModel === 'gpt-6-luna') return { modelWindow: 1050000, maxOutputTokens: 128000 }
    if (config.chatModel === 'gpt-4.1-mini') return { modelWindow: 1047576, maxOutputTokens: 32768 }
  }
}
export function updateReviewOverrides(old: Record<string,number>, target: Target, value: number | null) {
  const key = reviewTargetKey(target)
  if (!key || (value !== null && !validManualWindow(value))) return old
  const next = { ...old }
  if (value === null) delete next[key]
  else next[key] = value
  return next
}
export function normalizeReviewOverrides(raw: unknown, legacy?: AiConfig, auto = false) {
  if (raw === undefined && legacy && validManualWindow(legacy.maxContextLength) && legacy.maxContextLength !== 8192)
    return updateReviewOverrides({}, legacy, legacy.maxContextLength)
  const result: Record<string, number> = {}
  for (const [key,value] of Object.entries(record(raw))) {
    try {
      const [protocol,baseUrl,chatModel] = JSON.parse(key)
      if ((validManualWindow(value) || (auto && value === 0)) && reviewTargetKey({protocol,baseUrl,chatModel}) === key) result[key] = value as number
    } catch { /* discard malformed imported settings */ }
  }
  return result
}

/** 判断是否为本地 API（Ollama 等），本地 API 不需要 API Key */
export function isLocalApi(baseUrl: string): boolean {
  try {
    const { hostname } = new URL(baseUrl)
    return (
      hostname === 'localhost' ||
      hostname === '127.0.0.1' ||
      hostname === '::1' ||
      hostname === '[::1]' ||
      /^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname) ||
      /^172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}$/.test(hostname) ||
      /^192\.168\.\d{1,3}\.\d{1,3}$/.test(hostname)
    )
  } catch {
    return false
  }
}

// Fallback allocation, not a guessed model specification.
export function fallbackChatWindow(config: Target) {
  const url = endpoint(config.baseUrl) ?? ''
  if (isLocalApi(config.baseUrl)) return 8192
  if (['https://api.openai.com/v1','https://api.deepseek.com','https://api.deepseek.com/v1','https://open.bigmodel.cn/api/paas/v4',
    'https://api.moonshot.cn/v1','https://api.xiaomimimo.com/v1','https://api.groq.com/openai/v1'].includes(url)) return 32768
  return 16384
}
