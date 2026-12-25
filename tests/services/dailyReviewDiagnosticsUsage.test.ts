import { describe, expect, it } from 'vitest'
import { readReviewUsage } from '@/services/ai/reviewUsage'
import { ReviewRequestMetrics } from '@/services/dailyReview/requestMetrics'
describe('review numeric-only diagnostics', () => {
  it('separates provider cache dialects, unknown and zero, without retaining raw fields', () => {
    const raw={prompt_tokens:55,completion_tokens:8,total_tokens:63,content:'not reported'}
    const normal={promptTokens:55,completionTokens:8,totalTokens:63}
    expect(readReviewUsage(raw)).toEqual(normal)
    expect(readReviewUsage({...raw,prompt_cache_hit_tokens:12})).toEqual({...normal,promptCacheHitTokens:12})
    expect(readReviewUsage({...raw,prompt_tokens_details:{cached_tokens:0}})).toEqual({...normal,promptCacheHitTokens:0})
    expect(readReviewUsage({...raw,prompt_cache_hit_tokens:56})).toEqual(normal)
    for(const u of [null,{}, {...raw,prompt_tokens:'55'},{...raw,completion_tokens:Infinity},{...raw,total_tokens:-1}])expect(readReviewUsage(u)).toBeUndefined()
  })
  it('does not invent totals when requests do not report usage', () => {
    const m=new ReviewRequestMetrics()
    m.extraction++;m.generation+=2;m.continuations++;m.compatibleRetries++
    expect(m.describe()).toMatchObject({reportedTotalTokenSubtotal:null,providerCachedInputTokenSubtotal:null,callsWithoutReportedUsage:4})
    m.record({promptTokens:8,completionTokens:2,totalTokens:10,promptCacheHitTokens:0})
    m.record({promptTokens:11,completionTokens:4,totalTokens:15})
    expect(m.describe()).toMatchObject({extractionCalls:1,finalGenerationCalls:2,continuationCalls:1,adapterCompatibilityRetries:1,callsWithReportedUsage:2,callsWithoutReportedUsage:2,reportedTotalTokenSubtotal:25,providerCacheReports:1,providerCachedInputTokenSubtotal:0})
  })
})
