import { useSettingsStore } from '@/stores/settingsStore'
import type { AiConfig } from './types'
import { isTauri } from '@/hooks/useTauri'
import { AUTO_REVIEW_CAP, fallbackChatWindow, observedModelCapacity, officialModelCapacity, reviewTargetKey, runtimeModelWindow, validManualWindow, validTokenCount } from './modelCapabilities'
export { getReviewContextRevision, subscribeReviewContextChanges } from './modelCapabilities'

export interface ReviewModelContext {
  effectiveWindow: number
  modelWindow?: number
  maxOutputTokens?: number
  source: 'manual' | 'metadata' | 'official' | 'legacy' | 'fallback' | 'runtime'
  capabilitySource?: 'metadata' | 'official' | 'runtime'
}
function narrower(a: number | undefined,b: number | undefined) {
  return a === undefined ? b : b === undefined ? a : Math.min(a,b)
}
function resolve(config: AiConfig | null | undefined, review: boolean, old: Record<string,number> | undefined, shared: Record<string,number> | undefined): ReviewModelContext {
  if (!config) return { effectiveWindow: review ? 8192 : 32768, source: 'fallback' }
  const key = reviewTargetKey(config)
  const choice = key ? shared?.[key] : undefined
  const manual = choice ?? (review && key ? old?.[key] : undefined)
  const observed = observedModelCapacity(config), official = officialModelCapacity(config)
  const runtime = runtimeModelWindow(config)
  const modelWindow = narrower(narrower(observed?.modelWindow,official?.modelWindow),runtime)
  const capabilitySource = modelWindow === undefined ? undefined
    : runtime === modelWindow ? 'runtime' : observed?.modelWindow === modelWindow ? 'metadata' : 'official'
  const outputLimit = narrower(observed?.maxOutputTokens, official?.maxOutputTokens)
  const maxOutputTokens = outputLimit === undefined ? undefined : narrower(outputLimit, modelWindow)
  const legacy = config.maxContextLength
  const legacyManual = choice === undefined && validTokenCount(legacy) && legacy !== 8192 && (!review || !old || legacy < 8192)
  const source = validManualWindow(manual) ? 'manual' : legacyManual ? 'legacy' : capabilitySource ?? 'fallback'
  const fallback = fallbackChatWindow(config)
  const desired = source === 'manual' ? manual! : source === 'legacy' ? legacy! : Math.min(modelWindow ?? fallback, AUTO_REVIEW_CAP)
  return {effectiveWindow:Math.min(desired,modelWindow ?? desired),modelWindow,maxOutputTokens,source,capabilitySource}
}
export function resolveChatModelContext(config: AiConfig | null | undefined): ReviewModelContext {
  return resolve(config,false,undefined,useSettingsStore.getState().aiContextOverrides)
}
export function resolveReviewModelContext(config: AiConfig | null | undefined, overrides = useSettingsStore.getState().reviewContextOverrides): ReviewModelContext {
  return resolve(config,true,overrides,useSettingsStore.getState().aiContextOverrides)
}

export function reviewRuntimeContext(config: AiConfig | null | undefined): ReviewModelContext {
  if(isTauri()) return resolveReviewModelContext(config)
  const window=config?.maxContextLength
  return {effectiveWindow:validTokenCount(window)?window:8192,source:validTokenCount(window)&&window!==8192?'legacy':'fallback'}
}
