import type { ChatResponse } from '../ai/types'

/** No selected content, titles, credentials or URLs. Missing provider usage is not zero. */
export class ReviewRequestMetrics {
  extraction = 0
  generation = 0
  continuations = 0
  compatibleRetries = 0
  private count = 0
  private input = 0
  private output = 0
  private total = 0
  private hitReports = 0
  private hit = 0
  record(u: ChatResponse['usage']) {
    const n = (x: unknown): x is number => typeof x === 'number' && Number.isSafeInteger(x) && x >= 0
    if (!u || !n(u.promptTokens) || !n(u.completionTokens) || !n(u.totalTokens)) return
    this.count++
    this.input += u.promptTokens
    this.output += u.completionTokens
    this.total += u.totalTokens
    if (n(u.promptCacheHitTokens) && u.promptCacheHitTokens <= u.promptTokens) {
      this.hitReports++
      this.hit += u.promptCacheHitTokens
    }
  }
  describe() {
    return {
      extractionCalls:this.extraction, finalGenerationCalls:this.generation, continuationCalls:this.continuations,
      adapterCompatibilityRetries:this.compatibleRetries, callsWithReportedUsage:this.count,
      callsWithoutReportedUsage:this.extraction+this.generation+this.compatibleRetries-this.count,
      reportedInputTokenSubtotal:this.count ? this.input : null, reportedOutputTokenSubtotal:this.count ? this.output : null,
      reportedTotalTokenSubtotal:this.count ? this.total : null,
      providerCacheReports:this.hitReports, providerCachedInputTokenSubtotal:this.hitReports ? this.hit : null,
    }
  }
}
