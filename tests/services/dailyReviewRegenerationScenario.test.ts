import { webcrypto } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { DEFAULT_AI_CONFIG, type ChatRequest } from '../../src/services/ai/types'
import { ReviewSummaryCache, reviewCacheRecipient } from '../../src/services/dailyReview/summaryCache'
import { estimateModelTokens } from '../../src/services/ai/contextBudget'
import { freezeMaterials, type ReviewMaterial } from '../../src/services/dailyReview/context'
import { runDailyReview, type ReviewRuntime } from '../../src/services/dailyReview/runner'
import { clearAgentDiagnostics, useAgentDiagnosticsStore } from '../../src/services/devAgentDiagnostics'

// Offline fixture. No network, customer data, secrets, or paid endpoints.
function materials(): ReviewMaterial[] {
  const items: ReviewMaterial[] = []
  const phrases = [
    '卷积核覆盖全部输入通道，每个卷积核产生一个输出通道。',
    '先确定矩阵的行列数，再逐项计算点积；不要混淆位置和特征维度。',
    '缓存未命中时必须等待下一层返回；命中时间与缺失代价不能相加两次。',
    '同一事务中的操作一起提交；回滚时应保留此前已经提交的记录。',
    '测量流水线的吞吐率时需要说明观察窗口，不能以首条指令的延迟替代。',
    '对照原题标出已知量、假设与单位，逐步代入，并检查结果的数量级。',
  ]
  function add(item: Omit<ReviewMaterial, 'text'>, repeat: number) {
    const n = items.length + 1
    const prefix = item.speaker === 'user' ? '我没弄清这里的条件：' : item.speaker === 'assistant' ? '分两步核对：' : item.kind === 'artifact' ? '我整理的要点：' : '章节例题：'
    const body = Array.from({ length: repeat }, (_, pos) => phrases[(n + pos) % phrases.length]).join('')
    items.push({ ...item, text: `${prefix}F${String(n).padStart(3, '0')}=${n * 7}；${body}` })
  }
  for (let doc = 1; doc <= 9; doc++) {
    const count = doc <= 3 ? 9 : 8
    for (let chapter = 1; chapter <= count; chapter++) {
      add({ id: `doc-${doc}-${chapter}`, kind: 'document', title: `第${doc}份，第${chapter}章`, documentGroup: `doc-${doc}` }, 11)
    }
  }
  for (let i = 0; i < 24; i++) {
    const chat = 'conversation-' + i
    add({ id: chat + '-q', kind: 'chat', sessionId: chat, sourceMessageId: 'q' + i, speaker: 'user', title: '提问' }, 3)
    add({ id: chat + '-a', kind: 'chat', sessionId: chat, sourceMessageId: 'a' + i, parentMessageId: 'q' + i, speaker: 'assistant', title: '答复' }, 4)
  }
  for (let i = 0; i < 3; i++) add({ id: 'artifact-' + i, kind: 'artifact', title: '学习成果' + i }, 2)
  return items
}

type Row = { text: string; source?: string; type?: string; chat?: string; order?: number }
const facts = (text: string) => text.match(/F\d{3}=\d+/g) ?? []
const count = () => ({ extract: 0, repeatedExtract: 0, final: 0, mockInput: 0, mockOutput: 0, estimatedInput: 0, estimatedOutput: 0, finalSourceCount: 0, linkedInputs: 0, hits: 0, misses: 0 })

describe('daily review regeneration, 9 documents / 75 chapters, 24 QA pairs, 3 artifacts', () => {
  it.each([
    { window: 8192, reportUsage: false },
    { window: 131072, reportUsage: false },
    { window: 8192, reportUsage: true },
  ])('retains every source across four fresh finals (window $window, simulated usage $reportUsage)', async ({ window, reportUsage }) => {
    vi.stubGlobal('crypto', webcrypto)
    const selected = materials()
    const cache = new ReviewSummaryCache()
    const expectedFacts = selected.flatMap(row => facts(row.text))
    expect(expectedFacts).toHaveLength(126)
    const firstRoundTexts: string[] = []
    const seenExtracts = new Set<string>()
    let coldFinalRows = ''
    const runs = Array.from({ length: 4 }, count)
    let index = 0
    const rt: ReviewRuntime = {
      window, modelWindow: window, stream: false, canDisableReasoning: true,
      summaryReuse: { cache, recipient: reviewCacheRecipient({ ...DEFAULT_AI_CONFIG, baseUrl: 'https://fixture.invalid/v1', chatModel: 'offline-fixture', apiKeyConfigured: true }) },
      client: {
        chat: async (req: ChatRequest) => {
          const current = runs[index]
          const payload = JSON.parse(req.messages[1].content) as Row[] | { materials: Row[] }
          const rows = Array.isArray(payload) ? payload : payload.materials
          const matched = rows.flatMap(row => facts(row.text))
          let content: string
          if (Array.isArray(payload)) {
            current.extract++
            const signature = JSON.stringify([req.messages, req.maxTokens, req.reasoningMode, req.temperature])
            if (seenExtracts.has(signature)) current.repeatedExtract++
            seenExtracts.add(signature)
            if (index === 0) firstRoundTexts.push(...rows.map(x => x.text))
            content = matched.join('；')
            expect(content.length).toBeGreaterThan(0)
          } else {
            current.final++
            current.finalSourceCount = matched.length
            expect(matched.slice().sort()).toEqual(expectedFacts.slice().sort())
            expect(new Set(rows.map(x => x.source)).size).toBe(rows.length)
            if (index === 0) coldFinalRows = JSON.stringify(rows)
            else expect(JSON.stringify(rows)).toBe(coldFinalRows)
            if (index === 0 && current.extract) firstRoundTexts.push(...rows.filter(row => selected.some(item => item.text === row.text)).map(x => x.text))
            if (!current.extract && window === 131072) expect(rows.map(x => x.text)).toEqual(selected.map(x => x.text))
            content = `## 核心知识\n第${index + 1}次合成回顾，选定资料中的首项事实为 ${matched[0]}。`
          }
          const estimateIn = req.messages.reduce((sum, msg) => sum + 8 + estimateModelTokens(msg.content), 128)
          const estimateOut = estimateModelTokens(content)
          // Validate the actual dispatched envelope, not just planner estimates.
          // Provider-reported input can adjust conservative estimates but never
          // spend the final 128 tokens of the model window.
          expect(req.maxTokens).toBeGreaterThan(0)
          expect(estimateIn + req.maxTokens!).toBeLessThanOrEqual(window - 128)
          if (Array.isArray(payload)) expect(req.reasoningMode).toBe('off')
          current.estimatedInput += estimateIn
          current.estimatedOutput += estimateOut
          // The third trial tests the accounting of explicit *simulated* usage.
          const usage = reportUsage
            ? { promptTokens: Math.ceil(estimateIn * 0.9), completionTokens: estimateOut, totalTokens: Math.ceil(estimateIn * 0.9) + estimateOut }
            : undefined
          if (usage) { current.mockInput += usage.promptTokens; current.mockOutput += usage.completionTokens }
          return { id: '', role: 'assistant', content, finishReason: 'stop', usage }
        },
        streamChat: () => { throw new Error('non-streaming benchmark only') },
      },
    }
    const options = { materials: selected, date: '2026-12-25', mode: 'exam' as const, length: 'standard' as const, deep: true, onUpdate: () => {} }
    clearAgentDiagnostics()
    useAgentDiagnosticsStore.getState().setEnabled(true)
    try {
      for (; index < runs.length; index++) {
        const result = await runDailyReview({ ...options, signal: new AbortController().signal }, rt)
        expect(result).toContain(`第${index + 1}次合成回顾`)
        expect(runs[index].final).toBe(1)
        const trace = useAgentDiagnosticsStore.getState().runs.at(-1)!
        runs[index].linkedInputs = Number(trace.metadata.finalLinkedInputs ?? trace.metadata.sourceCount)
        expect(runs[index].linkedInputs).toBe(freezeMaterials(selected).rows.length)
        runs[index].hits = Number(trace.metadata.localSummaryCacheHits ?? 0)
        runs[index].misses = Number(trace.metadata.localSummaryCacheMisses ?? 0)
        expect(trace.metadata.callsWithReportedUsage).toBe(reportUsage ? runs[index].final + runs[index].extract : 0)
        expect(trace.metadata.reportedTotalTokenSubtotal).toBe(reportUsage ? runs[index].mockInput + runs[index].mockOutput : null)
      }
      if (window === 8192) {
        expect(runs[0].extract).toBeGreaterThan(0)
        expect(firstRoundTexts.sort()).toEqual(selected.map(x => x.text).sort())
        expect(runs.slice(1).map(r => r.extract)).toEqual([0, 0, 0])
        expect(runs[0].hits).toBe(0)
        expect(runs[0].misses).toBeGreaterThan(0)
        expect(runs.slice(1).every(r => r.hits > 0)).toBe(true)
      } else {
        expect(runs.map(r => r.extract)).toEqual([0, 0, 0, 0])
      }
      console.info('SYNTHETIC_REVIEW_SCENARIO', JSON.stringify({ window, usageMode: reportUsage ? 'synthetic-reported' : 'not-reported', runs }))
    } finally {
      useAgentDiagnosticsStore.getState().setEnabled(false)
      clearAgentDiagnostics()
      cache.clear()
      vi.unstubAllGlobals()
    }
  })
})
