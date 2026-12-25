import type { ChatResponse } from './types'
const count = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0
/** Preserve unknown as unknown. Only numeric accounting fields may enter strict review diagnostics. */
export function readReviewUsage(value: unknown): ChatResponse['usage'] {
  if (!value || typeof value !== 'object') return
  const u = value as Record<string, unknown>
  const {prompt_tokens: input, completion_tokens: output, total_tokens: total} = u
  if (!count(input) || !count(output) || !count(total)) return
  const cached = u.prompt_cache_hit_tokens ?? (u.prompt_tokens_details as {cached_tokens?:unknown} | undefined)?.cached_tokens
  return {promptTokens: input, completionTokens: output, totalTokens: total,
    ...(count(cached) && cached <= input ? {promptCacheHitTokens: cached} : {})}
}
