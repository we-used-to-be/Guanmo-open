import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChatRequest, StreamChunk } from '@/services/ai/types'
import { getAgentScopeContext, setAgentScopeContext } from '@/services/aiScope'
import { currentToolEligibilityContext } from '@/services/agent/toolEligibilityContext'
import { useSettingsStore } from '@/stores/settingsStore'
import { useEditorStore } from '@/stores/editorStore'
import * as executor from '@/services/agent/executor'
import { registerTool } from '@/services/agent/toolRegistry'
import { buildSelectionContextWindow, serializeSelectionContextWindow } from '@/services/agent/selectionContext'
import { createExactContentHash } from '@/services/rag/contentHash'
import { estimateSemanticTokens } from '@/services/rag/semanticChunker'

const stream = vi.fn<(request: ChatRequest) => AsyncIterable<StreamChunk>>()
const chat = vi.fn(async (_request: ChatRequest) => ({ id: 'anonymous', content: '请补充目标', role: 'assistant' as const }))
vi.mock('@/services/ai/aiClient', () => ({ getAiClient: () => ({ streamChat: stream, chat }), isAiReady: () => true }))
vi.mock('@/hooks/useTauri', async importOriginal => ({ ...await importOriginal<typeof import('@/hooks/useTauri')>(), isTauri: () => true }))
vi.mock('@/services/database/db', async importOriginal => ({ ...await importOriginal<typeof import('@/services/database/db')>(), isDatabaseReady: () => true }))

describe('Router V2 execution boundary', () => {
  beforeAll(() => executor.initAgent())

  it('retains prefetched memory sources even when Agent does not search again', async () => {
    const memory = { kind: 'memory' as const, memoryId: 'anonymous-memory', content: '偏好简洁回答' }
    const result = await executor.runAgent({ query: 'anonymous', candidateToolNames: [], streamEnabled: false,
      prefetchedMemory: { query: 'anonymous', result: memory.content, sources: [memory], topK: 10 } })
    expect(result.sources).toEqual([memory])
    expect(result.sourceRegistry?.entries).toEqual([{ id: 'S1', source: memory }])
  })

  it('returns memory sources retrieved within the Agent tool loop', async () => {
    const memory = { kind: 'memory' as const, memoryId: 'anonymous-memory', content: '偏好简洁回答' }
    registerTool({ name: 'search_memory', description: 'anonymous', parameters: [], execute: async () => JSON.stringify({ memories: [memory] }) })
    let calls = 0
    stream.mockImplementation(async function* () {
      if (++calls === 1) yield { content: '', done: true, toolCallDeltas: [{ index: 0, name: 'search_memory', arguments: '{}' }] }
      else yield { content: '按偏好回答 [S1]', done: true }
    })
    const result = await executor.runAgent({ query: '我的偏好', candidateToolNames: ['search_memory'], config: { maxSteps: 2 } })
    expect(result.sources).toEqual([memory])
    expect(result.referencedSourceIds).toEqual(['S1'])
  })
  beforeEach(() => {
    chat.mockClear()
    useSettingsStore.setState(state => ({ ai: { ...state.ai, webSearchEnabled: true }, webSearch: { ...state.webSearch, provider:'custom', customUrl:'https://search.example.invalid' } }))
  })
  afterEach(() => setAgentScopeContext(null))

  it('retries a capability rejection once, without tools, before any output', async () => {
    const err = Object.assign(new Error('tools not supported'),{statusCode:400})
    chat.mockRejectedValueOnce(err).mockResolvedValueOnce({id:'plain',role:'assistant',content:'普通回答'})
    const r=await executor.runAgent({query:'普通问题',streamEnabled:false})
    expect(r.answer).toBe('普通回答')
    expect(chat.mock.calls).toHaveLength(2)
    expect(chat.mock.calls[0][0].tools?.length).toBeGreaterThan(0)
    expect(chat.mock.calls[1][0].tools).toBeUndefined()
  })

  it('does not replay a visible stream or unconfirmed external call',async()=>{
    const shown:string[]=[]
    stream.mockClear().mockImplementationOnce(async function* () {
      yield {content:'已显示',done:false}
      throw Object.assign(new Error('tools not supported'),{statusCode:422})
    })
    const r=await executor.runAgent({query:'普通问题',onStreamContent:s=>shown.push(s)})
    expect(shown).toContain('已显示')
    expect(stream).toHaveBeenCalledTimes(1)
    expect(r.reason).not.toBe('completed')
  })

  it('preserves the edit protocol example when optional rewriting is unavailable', async () => {
    const payload = JSON.stringify({ tool: 'replace_current_tab_text', args: { targetId: 'example', newText: '示例稿' } })
    const example = `\`\`\`guanmo-edit\n${payload}\n\`\`\``
    chat.mockResolvedValueOnce({ id: 'anonymous', content: example, role: 'assistant' })
    const result = await executor.runAgent({ query: '给我一个改写协议的 JSON 示例', candidateToolNames: ['read_reading_artifacts'], streamEnabled: false })
    expect(result.answer).toBe(example)
    expect(result.inlineSelectionEdit).toBeUndefined()
  })

  it.each(['native', 'native with action', '改写', '替换', 'native incomplete', 'text', 'text with explanation', 'example', 'conflict', 'stale selection'] as const)(
    'applies the optional rewrite protocol to %s without editing the document', async (mode) => {
      const filePath = 'C:/Temp/anonymous-rewrite.md'
      const original = mode === 'stale selection' ? '新增前缀原文后缀' : '前缀原文后缀'
      const draft = '新「稿件」\n第二行'
      const tab = { id: 'rewrite-tab', title: 'anonymous', filePath, content: original, savedContent: original, originalContent: original, modified: false }
      useEditorStore.getState().openTab(tab)
      setAgentScopeContext({
        contextTags: [{ id: 's', type: 'selection', title: tab.title, filePath, content: '原文', preview: '原文',
          selectionFrom: 2, selectionTo: 4, selectionDocumentVersion: await createExactContentHash('前缀原文后缀') }],
        editTargets: [{ id: 'target', type: 'selection', title: tab.title, filePath, selectionFrom: 2, selectionTo: 4 }],
      })
      const args = { targetId: 'target', newText: draft }
      const json = JSON.stringify({ tool: 'replace_current_tab_text', args })
      const shortRequest = mode === '改写' || mode === '替换'
      const answer = shortRequest ? `${mode}如下：` : mode === 'text' || mode === 'text with explanation'
        ? `${mode === 'text' ? draft : `润色为「${draft}」，保留了原意。`}\n\n\`\`\`guanmo-edit\n${json}\n\`\`\``
        : mode === 'example' ? `\`\`\`json\n${json}\n\`\`\`` : mode === 'conflict' ? '另一份答案'
          : mode === 'native with action' ? '把选区润色成一句完整中文，生成替换确认卡片。' : ''
      chat.mockResolvedValueOnce({ id: 'anonymous', content: answer, role: 'assistant',
        ...(mode === 'native incomplete' ? { incomplete: true } : {}),
        ...(shortRequest || mode === 'native' || mode === 'native with action' || mode === 'conflict' || mode === 'native incomplete' || mode === 'stale selection'
          ? { toolCalls: [{ name: 'replace_current_tab_text', id: 'draft', args }] } : {}),
      })
      try {
        const result = await executor.runAgent({ query: shortRequest ? mode : '把选区总结成两行', candidateToolNames: ['replace_current_tab_text'],
          streamEnabled: false, hasCurrentEditTarget: true, currentEditTargetCount: 1 })
        // Even if the accompanying prose differs, only the tool draft is displayed and offered.
        if (shortRequest || mode === 'native' || mode === 'native with action' || mode === 'conflict' || mode === 'text' || mode === 'text with explanation') {
          expect(result.answer).toBe(draft)
          expect(result.inlineSelectionEdit).toMatchObject({ filePath, newText: draft, oldText: '原文', replaceFrom: 2, replaceTo: 4 })
        } else {
          if (answer) expect(result.answer).toBe(answer)
          expect(result.inlineSelectionEdit).toBeUndefined()
        }
        expect(useEditorStore.getState().tabs.find(item => item.id === tab.id)?.content).toBe(original)
      } finally {
        useEditorStore.getState().closeTab(tab.id)
      }
    },
  )

  it('only treats a precise current selection range bound to its target as readable', () => {
    const scope = {
      contextTags: [{ id: 's', type: 'selection' as const, title: 'anonymous', filePath: 'C:/Temp/anonymous.md',
        content: 'text', preview: 'text', selectionDocumentVersion: 'fixture-version', selectionFrom: 0.5, selectionTo: 4 }],
      editTargets: [{ id: 'target', type: 'selection' as const, title: 'anonymous', filePath: 'C:/Temp/anonymous.md',
        selectionFrom: 0.5, selectionTo: 4 }],
    }
    expect(currentToolEligibilityContext('anonymous', scope).hasSelection).toBe(false)

    const validScope = {
      contextTags: [{ ...scope.contextTags[0], selectionFrom: 0, selectionTo: 4 }],
      editTargets: [{ ...scope.editTargets[0], selectionFrom: 0, selectionTo: 4 }],
    }
    expect(currentToolEligibilityContext('anonymous', validScope).hasSelection).toBe(true)
  })

  it('keeps Direct reads isolated from the active Agent scope', async () => {
    const execute = vi.fn(async () => 'anonymous memory')
    registerTool({ name: 'search_memory', description: 'anonymous', parameters: [{ name: 'query', type: 'string', required: true, description: 'query' }], execute })
    setAgentScopeContext({ contextTags: [] })
    const scope = getAgentScopeContext()
    const result = await executor.executeTool('search_memory', { query: 'anonymous' }, 1000, 'anonymous', undefined, undefined, undefined,
      {})
    expect(result.status).toBe('success')
    expect(execute).toHaveBeenCalledWith({ query: 'anonymous' }, expect.not.objectContaining({ agentScope: expect.anything() }))
    expect(getAgentScopeContext()).toBe(scope)
  })

  it('keeps long structured memory results parseable and snapshots only retained content', async () => {
    const source = { kind: 'memory', memoryId: 'anonymous-memory', content: '"匿名事实"'.repeat(1000) }
    registerTool({ name: 'search_memory', description: 'anonymous', parameters: [], execute: async () => JSON.stringify({ memories: [source] }) })
    const result = await executor.executeTool('search_memory', {}, 1000, 'anonymous')
    const parsed = JSON.parse(result.result)
    expect(result.result.length).toBeLessThanOrEqual(3000)
    expect(parsed.memories[0].content.length).toBeLessThan(source.content.length)
    const registry = executor.prepareAgentToolResultForModel({ entries: [] }, 'search_memory', result.result).registry
    expect(registry.entries[0].source).toMatchObject({ content: parsed.memories[0].content })
  })

  it('enforces the Direct read whitelist inside the shared executor', async () => {
    const execute = vi.fn(async () => 'must not execute')
    registerTool({ name: 'read_reading_artifacts', description: 'anonymous', parameters: [], execute })
    const result = await executor.executeTool('read_reading_artifacts', {}, 1000, 'anonymous', undefined, undefined, undefined, {})
    expect(result.status).toBe('tool_error')
    expect(execute).not.toHaveBeenCalled()
  })

  it('rechecks tool availability after schema exposure and before execution', async () => {
    let available = true
    const execute = vi.fn(async () => 'anonymous')
    registerTool({ name: 'read_reading_artifacts', description: 'anonymous', parameters: [], isAvailable: () => available, execute })
    let calls = 0
    stream.mockImplementation(async function* (request) {
      if (++calls === 1) {
        expect(request.tools?.map(tool => tool.function.name)).toEqual(['read_reading_artifacts'])
        available = false
        yield { content: '', done: true, toolCallDeltas: [{ index: 0, name: 'read_reading_artifacts', arguments: '{}' }] }
      } else yield { content: '工具不可用', done: true }
    })
    const result = await executor.runAgent({ query: 'anonymous', candidateToolNames: ['read_reading_artifacts'], config: { maxSteps: 2 } })
    expect(execute).not.toHaveBeenCalled()
    expect(result.steps.some(step => step.content.includes('工具调用被拒绝'))).toBe(true)
  })

  it('rechecks current-turn selection authorization after model latency', async () => {
    const execute = vi.fn(async () => 'never read')
    registerTool({ name: 'read_selection_context', description: 'anonymous', parameters: [], execute })
    setAgentScopeContext({ contextTags: [{ id: 's', type: 'selection', title: 'anonymous', filePath: 'C:/Temp/anonymous.md',
      content: 'text', preview: 'text', selectionDocumentVersion: 'fixture-version', selectionFrom: 0, selectionTo: 4 }],
    editTargets: [{ id: 'target', type: 'selection', title: 'anonymous', filePath: 'C:/Temp/anonymous.md', selectionFrom: 0, selectionTo: 4 }] })
    let calls = 0
    stream.mockImplementation(async function* (request) {
      if (++calls === 1) {
        expect(request.tools?.map(tool => tool.function.name)).toEqual(['read_selection_context'])
        setAgentScopeContext(null)
        yield { content: '', done: true, toolCallDeltas: [{ index: 0, name: 'read_selection_context', arguments: '{}' }] }
      } else yield { content: '请添加选区', done: true }
    })
    await executor.runAgent({ query: 'anonymous', candidateToolNames: ['read_selection_context'], config: { maxSteps: 2 } })
    expect(execute).not.toHaveBeenCalled()
  })

  it('uses the successful Level 1 direction when Level 2 omits it', async () => {
    const execute = vi.fn(async (args: Record<string, unknown>) => JSON.stringify({ chunks: [{ role: args.level === 2 ? 'before' : 'current', content: 'anonymous', headingPath: [] }] }))
    registerTool({ name: 'read_selection_context', description: 'anonymous', parameters: [
      { name: 'level', type: 'number', description: 'level', required: false },
      { name: 'direction', type: 'string', description: 'direction', required: false },
    ], execute })
    setAgentScopeContext({ contextTags: [{ id: 's', type: 'selection', title: 'anonymous', filePath: 'C:/Temp/anonymous.md', content: 'text', preview: 'text', selectionDocumentVersion: 'fixture-version', selectionFrom: 0, selectionTo: 4 }],
      editTargets: [{ id: 'target', type: 'selection', title: 'anonymous', filePath: 'C:/Temp/anonymous.md', selectionFrom: 0, selectionTo: 4 }] })
    let calls = 0
    stream.mockImplementation(async function* () {
      calls++
      if (calls === 1) yield { content: '', done: true, toolCallDeltas: [{ index: 0, name: 'read_selection_context', arguments: '{"level":1,"direction":"before"}' }] }
      else if (calls === 2) yield { content: '', done: true, toolCallDeltas: [{ index: 0, name: 'read_selection_context', arguments: '{"level":2}' }] }
      else yield { content: '完成', done: true }
    })
    await executor.runAgent({ query: 'anonymous', candidateToolNames: ['read_selection_context'], config: { maxSteps: 3 } })
    expect(execute).toHaveBeenCalledTimes(2)
    expect(execute.mock.calls[1][0]).toMatchObject({ level: 2, direction: 'before' })
  })

  it('delivers both levels without duplicate chunks and within the cumulative budget', async () => {
    const paragraphs = Array.from({ length: 16 }, (_, i) => `苹果上下文${i}：${'苹果关系'.repeat(38)}`)
    const current = '苹果关系当前结论。'
    const content = ['# 标题', '', ...paragraphs.slice(0, 8).flatMap(p => [p, '']), current, '', ...paragraphs.slice(8).flatMap(p => [p, ''])].join('\n')
    const from = content.indexOf(current)
    registerTool({ name: 'read_selection_context', description: 'anonymous', parameters: [
      { name: 'level', type: 'number', description: 'level', required: false },
      { name: 'direction', type: 'string', description: 'direction', required: false },
    ], execute: async args => serializeSelectionContextWindow(buildSelectionContextWindow(content, { from, to: from + current.length }, true, args.level === 2 ? 2 : 1)!) })
    setAgentScopeContext({ contextTags: [{ id: 's', type: 'selection', title: 'anonymous', filePath: 'C:/Temp/anonymous.md', content: current, preview: current, selectionDocumentVersion: 'fixture-version', selectionFrom: 0, selectionTo: 4 }],
      editTargets: [{ id: 'target', type: 'selection', title: 'anonymous', filePath: 'C:/Temp/anonymous.md', selectionFrom: 0, selectionTo: 4 }] })
    const requests: ChatRequest[] = []
    stream.mockImplementation(async function* (request) {
      requests.push(request)
      if (requests.length === 1) yield { content: '', done: true, toolCallDeltas: [{ index: 0, name: 'read_selection_context', arguments: '{"level":1}' }] }
      else if (requests.length === 2) yield { content: '', done: true, toolCallDeltas: [{ index: 0, name: 'read_selection_context', arguments: '{"level":2}' }] }
      else yield { content: '完成', done: true }
    })
    await executor.runAgent({ query: 'anonymous', candidateToolNames: ['read_selection_context'], config: { maxSteps: 3 } })
    const chunks = requests[2].messages.flatMap(message => {
      try {
        const text = message.content as string
        const json = text.startsWith('工具返回结果：\n') ? text.slice('工具返回结果：\n'.length).split('\n\n请根据以上信息')[0] : text
        const parsed = JSON.parse(json)
        return Array.isArray(parsed.chunks) ? [parsed.chunks] : []
      } catch { return [] }
    })
    expect(chunks).toHaveLength(2)
    const first = new Set(chunks[0].map((chunk: { startLine: number; endLine: number }) => `${chunk.startLine}:${chunk.endLine}`))
    expect(chunks[1].every((chunk: { startLine: number; endLine: number }) => !first.has(`${chunk.startLine}:${chunk.endLine}`))).toBe(true)
    expect(chunks.flat().reduce((sum: number, chunk: { content: string }) => sum + estimateSemanticTokens(chunk.content), 0)).toBeLessThanOrEqual(1400)
  })

  it('rejects an Agent Level 2 direction change', async () => {
    const execute = vi.fn(async () => JSON.stringify({ chunks: [{ role: 'current', content: 'anonymous', headingPath: [] }] }))
    registerTool({ name: 'read_selection_context', description: 'anonymous', parameters: [
      { name: 'level', type: 'number', description: 'level', required: false },
      { name: 'direction', type: 'string', description: 'direction', required: false },
    ], execute })
    setAgentScopeContext({ contextTags: [{ id: 's', type: 'selection', title: 'anonymous', filePath: 'C:/Temp/anonymous.md', content: 'text', preview: 'text', selectionDocumentVersion: 'fixture-version', selectionFrom: 0, selectionTo: 4 }],
      editTargets: [{ id: 'target', type: 'selection', title: 'anonymous', filePath: 'C:/Temp/anonymous.md', selectionFrom: 0, selectionTo: 4 }] })
    let calls = 0
    stream.mockImplementation(async function* () {
      calls++
      if (calls === 1) yield { content: '', done: true, toolCallDeltas: [{ index: 0, name: 'read_selection_context', arguments: '{"level":1,"direction":"before"}' }] }
      else if (calls === 2) yield { content: '', done: true, toolCallDeltas: [{ index: 0, name: 'read_selection_context', arguments: '{"level":2,"direction":"after"}' }] }
      else yield { content: '完成', done: true }
    })
    const result = await executor.runAgent({ query: 'anonymous', candidateToolNames: ['read_selection_context'], config: { maxSteps: 3 } })
    expect(execute).toHaveBeenCalledTimes(1)
    expect(result.steps.some(step => step.content.includes('拒绝改变读取方向'))).toBe(true)
  })

  it('rechecks the Web search switch before dispatch', async () => {
    const execute = vi.fn(async () => 'never search')
    registerTool({ name: 'web_search', description: 'anonymous', parameters: [], execute })
    let calls = 0
    stream.mockImplementation(async function* () {
      if (++calls === 1) {
        useSettingsStore.setState(state => ({ ai: { ...state.ai, webSearchEnabled: false } }))
        yield { content: '', done: true, toolCallDeltas: [{ index: 0, name: 'web_search', arguments: '{}' }] }
      } else yield { content: '搜索已关闭', done: true }
    })
    await executor.runAgent({ query: 'anonymous', candidateToolNames: ['web_search'], config: { maxSteps: 2 } })
    expect(execute).not.toHaveBeenCalled()
  })

  it('never exposes unavailable tools or full-registry descriptions when candidates become empty', async () => {
    registerTool({ name: 'replace_current_tab_text', description: 'UNRELATED_SCHEMA_SENTINEL', parameters: [], execute: async () => '' })
    const result = await executor.runAgent({ query: 'anonymous', candidateToolNames: ['replace_current_tab_text'] })
    expect(chat).not.toHaveBeenCalled()
    expect(result.reason).toBe('completed') // ordinary questions never require an unavailable editor
    expect(stream.mock.calls.at(-1)?.[0].tools ?? []).toEqual([])
    expect(result.answer).not.toContain('UNRELATED_SCHEMA_SENTINEL')
  })

  it('reuses successful or empty prefetch inside one run without reexecuting the same memory query', async () => {
    const execute = vi.fn(async () => 'should not execute')
    registerTool({ name: 'search_memory', description: 'anonymous memory', parameters: [{ name: 'query', type: 'string', required: true, description: 'query' }], execute })
    let calls = 0
    stream.mockImplementation(async function* () {
      if (++calls === 1) yield { content: '', done: true, toolCallDeltas: [{ index: 0, name: 'search_memory', arguments: '{"query":"我的偏好"}' }] }
      else yield { content: '没有找到已保存偏好', done: true }
    })
    const result = await executor.runAgent({ query: '我的偏好', candidateToolNames: ['search_memory'], hasPrefetchedMemoryLookup: true,
      prefetchedMemory: { query: '我的偏好', result: '未找到相关记忆。', topK: 10 }, config: { maxSteps: 2 } })
    expect(execute).not.toHaveBeenCalled()
    expect(result.steps.some(step => step.content.includes('未找到相关记忆'))).toBe(true)
  })
})
