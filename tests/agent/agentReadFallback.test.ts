import { buildScopedAgentResultPresentation } from '@/services/agent/sourceMetadata'
import { currentToolEligibilityContext } from '@/services/agent/toolEligibilityContext'
import { buildChatTurn } from '@/services/agent/chatTurn'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChatRequest, ChatResponse } from '@/services/ai/types'
import { makeRoutingDecision } from '../fixtures/legacy-router/routingService'
import { resolveRouterConfig } from '@/services/agent/routerConfig'
import { semanticRoutingTriggers } from '../fixtures/legacy-router/semanticRouter'
import { setAgentScopeContext } from '@/services/aiScope'
import * as executor from '@/services/agent/executor'
import { getTool, registerTool } from '@/services/agent/toolRegistry'
import { registerBuiltinTools } from '@/services/agent/tools'
import { createExactContentHash } from '@/services/rag/contentHash'
import { useEditorStore } from '@/stores/editorStore'
import * as filePolicy from '@/services/markdownFileOpenPolicy'

const mocks = vi.hoisted(() => ({
  chat: vi.fn<(request: ChatRequest) => Promise<ChatResponse>>(), database: true,
  agentToolResultMode: undefined as 'text' | undefined,
}))
vi.mock('@/services/ai/aiClient', () => ({ getAiClient: () => ({ chat: mocks.chat, agentToolResultMode: mocks.agentToolResultMode }), isAiReady: () => true }))
vi.mock('@/hooks/useTauri', async original => ({ ...await original<typeof import('@/hooks/useTauri')>(), isTauri: () => true }))
vi.mock('@/services/database/db', async original => ({ ...await original<typeof import('@/services/database/db')>(), isDatabaseReady: () => mocks.database }))

const query = '看看库里面有没有回溯内容'
const response = (content: string): ChatResponse => ({ id: 'anonymous', role: 'assistant', content })

describe('read routing and bounded Agent fallback', () => {
  const search = vi.fn(async () => JSON.stringify({ status: 'empty', results: [] }))
  beforeAll(() => executor.initAgent())
  beforeEach(() => {
    mocks.database = true
    mocks.agentToolResultMode = undefined
    mocks.chat.mockReset()
    search.mockReset().mockResolvedValue(JSON.stringify({ status: 'empty', results: [] }))
    setAgentScopeContext({ contextTags: [] })
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    for (const name of ['search_knowledge', 'search_memory']) registerTool({ name, description: 'anonymous',
      parameters: [{ name: 'query', type: 'string', required: true, description: 'query' },
        { name: 'topK', type: 'number', required: false, description: 'limit' }], execute: search })
  })
  afterEach(() => vi.restoreAllMocks())

  it('accepts an empty full file read without inventing a source', async () => {
    const path = 'C:/Temp/empty.md'
    setAgentScopeContext({ contextTags: [{ id: 'file', type: 'file', title: 'empty.md', filePath: path, content: null, preview: '' }] })
    registerTool({ name: 'read_context_file', description: 'anonymous', parameters: [
      { name: 'path', type: 'string', required: true, description: 'path' },
      { name: 'mode', type: 'string', required: true, description: 'mode' },
    ], execute: async () => JSON.stringify({
      mode: 'full', version: 'v', totalLength: 0, startOffset: 0, endOffset: 0, nextOffset: null, content: '',
      source: { mode: 'full', filePath: path, version: 'v', startOffset: 0, endOffset: 0, totalLength: 0 },
    }) })
    mocks.chat.mockResolvedValueOnce({ ...response('读取文件'), toolCalls: [{ id: 'empty', name: 'read_context_file', args: { path, mode: 'full' } }] })
      .mockResolvedValueOnce(response('文件为空。'))
    const decision = { ...makeRoutingDecision('总结文件全文', {}), mode: 'agent' as const,
      candidateTools: ['read_context_file' as const], required: ['file_read' as const] }
    const result = await executor.runAgent({ query: '总结文件全文', routingDecision: decision, streamEnabled: false })
    expect(result.answer).toBe('文件为空。')
    expect(result.sources).toHaveLength(0)
  })

  it('routes the reported library lookup to mandatory knowledge search without a file tag or classifier', () => {
    const decision = makeRoutingDecision(query, {})
    expect(decision.mode).toBe('agent')
    expect(decision.required).toContain('knowledge')
    expect(decision.candidateTools).toContain('search_knowledge')
    expect(decision.candidateTools).not.toContain('read_context_file')
    expect(semanticRoutingTriggers(query, decision, {}, resolveRouterConfig())).toEqual([])
  })

  it('continues from a file outline to a cited section through the unified tool', async () => {
    const path = 'C:/Temp/anonymous.md'
    setAgentScopeContext({ contextTags: [{ id: 'file', type: 'file', title: '匿名', filePath: path, content: null, preview: '' }] })
    registerTool({ name: 'read_context_file', description: 'anonymous', parameters: [
      { name: 'path', type: 'string', description: 'path', required: true },
      { name: 'mode', type: 'string', description: 'mode', required: true },
      { name: 'headingLine', type: 'number', description: 'heading', required: false },
      { name: 'version', type: 'string', description: 'version', required: false },
    ], execute: async args => args.mode === 'outline'
      ? JSON.stringify({ version: 'v', headings: [{ title: '目标', line: 20 }], nextCursor: null })
      : JSON.stringify({ mode: 'section', version: 'v', totalLength: 6, startOffset: 0, endOffset: 6, source: { mode: 'section', filePath: path, fileName: 'anonymous.md', startLine: 20, endLine: 21, startOffset: 0, endOffset: 6, totalLength: 6, version: 'v', contentHash: 'v' }, content: '目标正文内容' }) })
    mocks.chat.mockResolvedValueOnce({ ...response('查看目录'), toolCalls: [{ id: 'a', name: 'read_context_file', args: { path, mode: 'outline' } }] })
      .mockResolvedValueOnce({ ...response('读取章节'), toolCalls: [{ id: 'b', name: 'read_context_file', args: { path, mode: 'section', headingLine: 20, version: 'v' } }] })
      .mockResolvedValueOnce(response('依据目标正文回答 [S1]'))
    const decision = { ...makeRoutingDecision('解释附件', { hasOpenFile: true, hasFileAttachment: true }), mode: 'agent' as const,
      candidateTools: ['read_context_file' as const], required: [] }
    const result = await executor.runAgent({ query: '解释附件', routingDecision: decision, streamEnabled: false })
    expect(result.steps.filter(step => step.type === 'observation' && step.toolName === 'read_context_file')).toHaveLength(2)
    expect(result.answer).toContain('目标正文')
    expect(result.sources?.some(source => source.startLine === 20)).toBe(true)
  })

  it('executes the unified file tool, reuses a versioned result, and rejects it after an edit', async () => {
    registerBuiltinTools()
    const path = 'C:/Temp/anonymous.md', content = '## 目标\n匿名正文\n## 其他\n无关内容'
    vi.spyOn(filePolicy, 'readRememberedMarkdownFileForOpen').mockResolvedValue('已授权磁盘内容')
    const version = await createExactContentHash(content)
    const state = useEditorStore.getState()
    const tab = { filePath: path, title: '匿名', content } as typeof state.tabs[number]
    const getState = vi.spyOn(useEditorStore, 'getState').mockReturnValue({ ...state, tabs: [tab] })
    setAgentScopeContext({ contextTags: [{ id: 'file', type: 'file', title: '匿名', filePath: path, content: null, preview: '' }] })
    const registered = getTool('read_context_file')!
    const execute = vi.fn(registered.execute)
    registerTool({ ...registered, execute })
    const section = { path, mode: 'section', headingLine: 1, version }
    mocks.chat.mockResolvedValueOnce({ ...response('目录'), toolCalls: [{ id: 'a', name: 'read_context_file', args: { path, mode: 'outline' } }] })
      .mockResolvedValueOnce({ ...response('章节'), toolCalls: [{ id: 'b', name: 'read_context_file', args: section }] })
      .mockImplementationOnce(async () => ({ ...response('复用'), toolCalls: [{ id: 'c', name: 'read_context_file', args: section }] }))
      .mockImplementationOnce(async () => {
        getState.mockReturnValue({ ...state, tabs: [{ ...tab, content: `${content}已修改` }] })
        return { ...response('文件已变'), toolCalls: [{ id: 'd', name: 'read_context_file', args: section }] }
      }).mockResolvedValueOnce(response('仅依据已读取的原文回答 [S1]'))
    const decision = { ...makeRoutingDecision('解释附件', { hasOpenFile: true, hasFileAttachment: true }), mode: 'agent' as const,
      candidateTools: ['read_context_file' as const], required: [] }
    try {
      const result = await executor.runAgent({ query: '解释附件', routingDecision: decision, streamEnabled: false })
      const observations = result.steps.filter(step => step.type === 'observation' && step.toolName === 'read_context_file')
      expect(observations).toHaveLength(4)
      expect(observations[1].content).toContain('匿名正文')
      expect(observations[1].content).not.toContain('无关内容')
      expect(observations[2].reused).toBe(true)
      expect(observations[3].content).toContain('版本不匹配')
      expect(execute).toHaveBeenCalledTimes(3)
      expect(result.sources?.some(source => source.startLine === 1)).toBe(true)
    } finally { getState.mockRestore() }
  })

  it('does not execute a late file read after cancellation', async () => {
    registerBuiltinTools()
    const path = 'C:/Temp/anonymous.md', content = '## 目标\n匿名正文'
    vi.spyOn(filePolicy, 'readRememberedMarkdownFileForOpen').mockResolvedValue('已授权磁盘内容')
    const version = await createExactContentHash(content)
    const state = useEditorStore.getState()
    const getState = vi.spyOn(useEditorStore, 'getState').mockReturnValue({ ...state, tabs: [{ filePath: path, title: '匿名', content } as typeof state.tabs[number]] })
    setAgentScopeContext({ contextTags: [{ id: 'file', type: 'file', title: '匿名', filePath: path, content: null, preview: '' }] })
    const registered = getTool('read_context_file')!
    const execute = vi.fn(registered.execute)
    registerTool({ ...registered, execute })
    const controller = new AbortController()
    mocks.chat.mockResolvedValueOnce({ ...response('目录'), toolCalls: [{ id: 'a', name: 'read_context_file', args: { path, mode: 'outline' } }] })
      .mockImplementationOnce(async () => {
        controller.abort()
        return { ...response('迟到章节'), toolCalls: [{ id: 'b', name: 'read_context_file', args: { path, mode: 'section', headingLine: 1, version } }] }
      })
    const decision = { ...makeRoutingDecision('解释附件', { hasOpenFile: true, hasFileAttachment: true }), mode: 'agent' as const,
      candidateTools: ['read_context_file' as const], required: [] }
    try {
      const result = await executor.runAgent({ query: '解释附件', routingDecision: decision, streamEnabled: false, signal: controller.signal })
      expect(execute).toHaveBeenCalledTimes(1)
      const observations = result.steps.filter(step => step.type === 'observation' && step.toolName === 'read_context_file')
      expect(observations.slice(1).every(step => !step.content.includes('匿名正文'))).toBe(true)
    } finally { getState.mockRestore() }
  })

  it('repairs a missing file read only when the current scope identifies one exact file', async () => {
    const path = 'C:/Temp/anonymous.md'
    setAgentScopeContext({ contextTags: [{ id: 'file', type: 'file', title: '匿名', filePath: path, content: null, preview: '' }] })
    const execute = vi.fn(async () => JSON.stringify({ mode: 'full', version: 'v', totalLength: 2, startOffset: 0, endOffset: 2,
      source: { mode: 'full', filePath: path, version: 'v', startOffset: 0, endOffset: 2, totalLength: 2 }, content: '全文' }))
    registerTool({ name: 'read_context_file', description: 'anonymous', parameters: [
      { name: 'path', type: 'string', required: true, description: 'path' },
      { name: 'mode', type: 'string', required: true, description: 'mode' },
    ], execute })
    mocks.chat.mockResolvedValueOnce(response('我会先读取文件。')).mockResolvedValueOnce(response('基于全文回答'))
    const decision = { ...makeRoutingDecision('读取文件内容', {}), mode: 'agent' as const,
      candidateTools: ['read_context_file' as const], required: ['file_read' as const] }
    const result = await executor.runAgent({ query: '读取文件内容', routingDecision: decision, streamEnabled: false })
    expect(execute).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ path, mode: 'full' }), expect.any(Object))
    expect(result.answer).toBe('基于全文回答')
  })

  it.each([
    ['folder-only scope', [{ id: 'folder', type: 'folder' as const, title: 'docs', folderPath: 'C:/Workspace/docs', content: null, preview: '' }]],
    ['multiple file tags', ['a.md', 'b.md'].map((name, index) => ({ id: String(index), type: 'file' as const, title: name, filePath: `C:/Temp/${name}`, content: null, preview: '' }))],
  ])('does not guess a target for automatic file-read repair (%s)', async (_label, contextTags) => {
    setAgentScopeContext({ contextTags })
    const execute = vi.fn(async () => 'unexpected')
    registerTool({ name: 'read_context_file', description: 'anonymous', parameters: [], execute })
    mocks.chat.mockResolvedValue(response('我会先读取文件。'))
    const decision = { ...makeRoutingDecision('读取文件内容', {}), mode: 'agent' as const,
      candidateTools: ['read_context_file' as const], required: ['file_read' as const] }
    const result = await executor.runAgent({ query: '读取文件内容', routingDecision: decision, streamEnabled: false })
    expect(execute).not.toHaveBeenCalled()
    expect(result.reason).toBe('error')
  })

  it('does not mistake library lookup plus translation for selection-only translation', () => {
    const decision = makeRoutingDecision(`${query}并翻译成中文`, { hasSelection: true, hasContextTags: true })
    expect(decision.mode).toBe('agent')
    expect(decision.selectionRequestKind).toBe('explicit_lookup')
    expect(decision.required).toContain('knowledge')
  })

  it.each(['看看内容', '库是什么', '数据库里面有没有用户表'])('does not turn a vague phrase into a mandatory local library search: %s', text => {
    const decision = makeRoutingDecision(text, {})
    expect(decision.required).not.toContain('knowledge')
    if (text === '看看内容') expect(decision.mode).toBe('direct')
  })

  it('offers eligible core readers in stable order without a routing preflight', async () => {
    const decision = { ...makeRoutingDecision('看看内容', {}), mode: 'agent' as const,
      candidateTools: ['search_knowledge' as const, 'search_memory' as const], required: [] }
    mocks.chat.mockImplementationOnce(async request => {
      expect(request.tools?.map(tool => tool.function.name)).toEqual(['search_knowledge', 'search_memory'])
      return { ...response('我先检索'), toolCalls: [{ name: 'search_knowledge', args: { query: '回溯' } }] }
    }).mockResolvedValueOnce(response('未找到相关片段'))
    const result = await executor.runAgent({ query: '看看内容', routingDecision: decision, streamEnabled: false })
    expect(search).toHaveBeenCalledTimes(1)
    expect(result.answer).toBe('未找到相关片段')
  })

  it('keeps the system prompt stable across preferences while placing them in the current turn', async () => {
    const decision = { ...makeRoutingDecision('看看内容', {}), mode: 'agent' as const,
      candidateTools: ['search_knowledge' as const, 'search_memory' as const], required: [] }
    mocks.chat.mockResolvedValue(response('回答'))
    await executor.runAgent({ query: '看看内容', routingDecision: decision, streamEnabled: false, customPreferencePrompt: '简短回答' })
    await executor.runAgent({ query: '看看内容', routingDecision: decision, streamEnabled: false, customPreferencePrompt: '详细回答' })
    const first = mocks.chat.mock.calls[0][0].messages
    const second = mocks.chat.mock.calls[1][0].messages
    expect(first[0]).toEqual(second[0])
    expect(second.slice(1).some(message => message.content.includes('详细回答'))).toBe(true)
  })

  it.each([undefined, 'text'] as const)('uses the provider tool result mode (%s)', async mode => {
    mocks.agentToolResultMode = mode
    const decision = { ...makeRoutingDecision('看看内容', {}), mode: 'agent' as const,
      candidateTools: ['search_knowledge' as const, 'search_memory' as const], required: [] }
    mocks.chat.mockResolvedValueOnce({ ...response('检索中'), toolCalls: [{ id: 'call-1', name: 'search_knowledge', args: { query: '回溯' } }] })
      .mockResolvedValueOnce(response('没有相关片段'))
    await executor.runAgent({ query: '看看内容', routingDecision: decision, streamEnabled: false })
    const messages = mocks.chat.mock.calls[1][0].messages
    if (mode === 'text') {
      expect(messages.some(message => message.role === 'tool' || 'tool_calls' in message)).toBe(false)
      expect(messages.at(-1)).toMatchObject({ role: 'user', content: expect.stringContaining('工具返回结果') })
    } else {
      expect(messages.at(-2)).toMatchObject({ role: 'assistant', tool_calls: [{ id: 'call-1', function: { name: 'search_knowledge' } }] })
      expect(messages.at(-1)).toMatchObject({ role: 'tool', tool_call_id: 'call-1' })
    }
    expect(search).toHaveBeenCalledTimes(1)
  })

  it('falls back to text results when native tool IDs are duplicated', async () => {
    const decision = { ...makeRoutingDecision('看看内容', {}), mode: 'agent' as const,
      candidateTools: ['search_knowledge' as const, 'search_memory' as const], required: [] }
    mocks.chat.mockResolvedValueOnce({ ...response('检索中'), toolCalls: [
      { id: 'duplicate', name: 'search_memory', args: { query: '偏好' } },
      { id: 'duplicate', name: 'search_knowledge', args: { query: '回溯' } },
    ] }).mockResolvedValueOnce(response('没有相关片段'))
    await executor.runAgent({ query: '看看内容', routingDecision: decision, streamEnabled: false })
    expect(mocks.chat.mock.calls[1][0].messages.some(message => message.role === 'tool')).toBe(false)
    expect(search).toHaveBeenCalledTimes(2)
  })

  it('repairs a missing mandatory search once instead of accepting an action-only answer', async () => {
    mocks.chat.mockResolvedValueOnce(response('我先在知识库里检索与回溯相关的内容。'))
      .mockResolvedValueOnce(response('未找到相关片段'))
    const result = await executor.runAgent({ query, routingDecision: makeRoutingDecision(query, {}), streamEnabled: false })
    expect(search).toHaveBeenCalledTimes(1)
    expect(result.answer).toBe('未找到相关片段')
    expect(result.toolCalls).toBe(1)
  })

  it('accepts a new proposal only after all pages of the same file were read', async () => {
    const path='C:/Temp/anonymous.md'
    setAgentScopeContext({contextTags:[{id:'f',type:'file',title:'anonymous',filePath:path,content:null,preview:''}]})
    registerTool({name:'read_context_file',description:'fixture',parameters:[{name:'path',type:'string',required:true,description:'path'},{name:'mode',type:'string',required:true,description:'mode'},{name:'offset',type:'number',required:false,description:'offset'}],execute:async args=> {
      const start=args.offset===2?2:0, end=start+2
      return JSON.stringify({mode:'full',version:'v',startOffset:start,endOffset:end,totalLength:4,content:start?'CD':'AB',source:{mode:'full',filePath:path,version:'v',startOffset:start,endOffset:end,totalLength:4}})
    }})
    mocks.chat.mockResolvedValueOnce({...response(''),toolCalls:[{id:'r1',name:'read_context_file',args:{path,mode:'full'}},{id:'w1',name:'save_memory',args:{content:'提前',category:'preference'}}]})
      .mockResolvedValueOnce({...response(''),toolCalls:[{id:'r2',name:'read_context_file',args:{path,mode:'full',offset:2}}]})
      .mockResolvedValueOnce({...response(''),toolCalls:[{id:'w2',name:'save_memory',args:{content:'ABCD',category:'preference'}}]})
    const text='读取文件并记住内容'
    const decision=buildChatTurn(text,currentToolEligibilityContext(text))
    const result=await executor.runAgent({query:text,routingDecision:decision,streamEnabled:false})
    expect(result.steps.some(step=>step.toolName==='save_memory' && step.type==='observation' && step.content.includes('ABCD'))).toBe(true)
    expect(result.steps.some(step=>step.toolName==='save_memory' && step.type==='observation' && step.content.includes('提前'))).toBe(false)
  })

  const fixtureWrite = (id: string) => ({ id, name: 'save_memory', args: { content: '未经验证', category: 'preference' } })
  const assertNoProposal = (result: Awaited<ReturnType<typeof executor.runAgent>>) => {
    expect(result.steps.some(step => step.toolName === 'save_memory' && step.type === 'action')).toBe(false)
  }

  it.each(['failed', 'empty'])('Gate D: blocks a write after a separate %s search', async outcome => {
    if (outcome === 'failed') search.mockRejectedValue(new Error('fixture unavailable'))
    mocks.chat.mockResolvedValueOnce({ ...response(''), toolCalls: [{ id: 'read', name: 'search_knowledge', args: { query } }] })
      .mockResolvedValueOnce({ ...response(''), toolCalls: [fixtureWrite('write')] })
      .mockResolvedValue(response('没有取得可保存的证据。'))
    const text = '先查知识库，再记住查到的结果'
    const result = await executor.runAgent({ query: text, streamEnabled: false })
    expect(search).toHaveBeenCalledOnce()
    assertNoProposal(result)
  })

  it.each(['default', 'range'])('Gate D: partial full read stays pending (%s)', async scenario => {
    const path = 'C:/Temp/anonymous.md'
    setAgentScopeContext({ contextTags: [{ id: 'f', type: 'file', title: 'anonymous', filePath: path, content: null, preview: '' }] })
    const read = vi.fn(async (args: Record<string, unknown>) => {
      const mode = args.mode ?? 'full'
      const startOffset = mode === 'range' ? 2 : 0
      const endOffset = startOffset + 2
      const source = { mode, filePath: path, version: 'v', startOffset, endOffset, totalLength: 4 }
      return JSON.stringify({ ...source, source, content: startOffset ? 'CD' : 'AB', nextOffset: endOffset < 4 ? endOffset : null })
    })
    registerTool({ name: 'read_context_file', description: 'fixture', parameters: [
      { name: 'path', type: 'string', required: true, description: 'path' },
      { name: 'mode', type: 'string', required: false, description: 'mode' },
    ], execute: read })
    mocks.chat.mockResolvedValueOnce({ ...response(''), toolCalls: [
      { id: 'read', name: 'read_context_file', args: scenario === 'range' ? { path, mode: 'full' } : { path } },
      fixtureWrite('early'),
    ] })
    if (scenario === 'range') mocks.chat.mockResolvedValueOnce({ ...response(''), toolCalls: [
      { id: 'range', name: 'read_context_file', args: { path, mode: 'range' } },
    ] })
    mocks.chat.mockResolvedValueOnce({ ...response(''), toolCalls: [fixtureWrite('write')] })
      .mockResolvedValue(response('全文还没有读完。'))
    const result = await executor.runAgent({ query: '读完文件再记住结果', streamEnabled: false })
    expect(read).toHaveBeenCalledTimes(scenario === 'range' ? 2 : 1)
    assertNoProposal(result)
  })

  it('Gate D: a missing artifact detail does not authorize a new proposal', async () => {
    const read = vi.fn(async () => JSON.stringify({ kind: 'reading_artifact_detail', key: 'mark:fixture', result: null, notFound: true }))
    registerTool({ name: 'read_reading_artifacts', description: 'fixture', parameters: [
      { name: 'key', type: 'string', required: false, description: 'key' },
    ], execute: read })
    mocks.chat.mockResolvedValueOnce({ ...response(''), toolCalls: [
      { id: 'read', name: 'read_reading_artifacts', args: { key: 'mark:fixture' } }, fixtureWrite('early'),
    ] }).mockResolvedValueOnce({ ...response(''), toolCalls: [fixtureWrite('write')] })
      .mockResolvedValue(response('找不到该成果。'))
    const result = await executor.runAgent({ query: '读取阅读成果详情，再记住结果', streamEnabled: false })
    expect(read).toHaveBeenCalledOnce()
    assertNoProposal(result)
  })

  it.each([true, false])('blocks a proposal after an outline until its body is read (same batch: %s)', async sameBatch => {
    const path = 'C:/Temp/anonymous.md'
    setAgentScopeContext({ contextTags: [{ id: 'f', type: 'file', title: 'anonymous', filePath: path, content: null, preview: '' }] })
    registerTool({ name: 'read_context_file', description: 'fixture', parameters: [
      { name: 'path', type: 'string', required: true, description: 'path' },
      { name: 'mode', type: 'string', required: true, description: 'mode' },
    ], execute: async () => JSON.stringify({ mode: 'outline', version: 'v', headings: [{ line: 1, title: '章节' }] }) })
    mocks.chat.mockResolvedValueOnce({ ...response(''), toolCalls: [
      { id: 'outline', name: 'read_context_file', args: { path, mode: 'outline' } },
      ...(sameBatch ? [fixtureWrite('early')] : []),
    ] }).mockResolvedValueOnce({ ...response(''), toolCalls: [fixtureWrite('later')] })
      .mockResolvedValue(response('正文尚未读取。'))
    const result = await executor.runAgent({ query: '读取章节并记住', streamEnabled: false })
    assertNoProposal(result)
  })

  it.each(['new version', 'version conflict', 'completed full read'])('requires fresh evidence after %s', async scenario => {
    const path = 'C:/Temp/anonymous.md'
    setAgentScopeContext({ contextTags: [{ id: 'f', type: 'file', title: 'anonymous', filePath: path, content: null, preview: '' }] })
    registerTool({ name: 'read_context_file', description: 'fixture', parameters: [
      { name: 'path', type: 'string', required: true, description: 'path' },
      { name: 'mode', type: 'string', required: true, description: 'mode' },
      { name: 'version', type: 'string', required: false, description: 'version' },
    ], execute: async args => {
      const { mode, version } = args
      if (mode === 'outline') return JSON.stringify({ mode, version, headings: [] })
      if (version === 'stale') return '读取失败：文件版本不匹配，请按原模式重新定位。'
      const content = mode === 'full' ? 'ABCD' : 'AB'
      const source = { mode, filePath: path, version, startOffset: 0, endOffset: content.length, totalLength: 4 }
      return JSON.stringify({ ...source, source, content, rangeStartOffset: 0, rangeEndOffset: content.length })
    } })
    const read = (mode: string, version: string) => ({
      ...response(''), toolCalls: [{ id: `${mode}-${version}`, name: 'read_context_file', args: { path, mode, version } }],
    })
    const write = (content: string) => ({
      ...response(''), toolCalls: [{ ...fixtureWrite(content), args: { content, category: 'preference' } }],
    })
    mocks.chat.mockResolvedValueOnce(read('outline', 'v1'))
      .mockResolvedValueOnce(read(scenario === 'completed full read' ? 'full' : 'section', 'v1'))
      .mockResolvedValueOnce(read('range', scenario === 'version conflict' ? 'stale' : 'v2'))
      .mockResolvedValueOnce(write('旧稿'))
      .mockResolvedValueOnce(read('outline', 'v2'))
      .mockResolvedValueOnce(read('section', 'v2'))
      .mockResolvedValueOnce(write('新稿'))
    const result = await executor.runAgent({ query: '读取章节并记住', streamEnabled: false, config: { maxSteps: 8, maxToolCalls: 8 } })
    const writes = result.steps.filter(step => step.toolName === 'save_memory' && step.type === 'action')
    expect(writes).toHaveLength(1)
    expect(writes[0].toolArgs).toMatchObject({ content: '新稿' })
  })

  it.each(['mixed versions', 'default pagination'])('recovers from %s without discarding another file', async scenario => {
    const path = 'C:/Temp/anonymous.md'
    const otherPath = 'C:/Temp/other.md'
    setAgentScopeContext({ contextTags: [path, otherPath].map(filePath => ({
      id: filePath, type: 'file', title: 'anonymous', filePath, content: null, preview: '',
    })) })
    const readFile = vi.fn(async (args: Record<string, unknown>) => {
      const { path: filePath, version, mode, nextOffset } = args
      if (mode === 'outline') return JSON.stringify({ mode, version, headings: [] })
      if (version === 'stale') return '读取失败：文件版本不匹配，请按原模式重新定位。'
      const paged = scenario === 'default pagination' && filePath === path
      const startOffset = Number(nextOffset ?? 0)
      const endOffset = paged ? startOffset + 2 : 4
      const source = { mode, filePath, version, startOffset, endOffset, totalLength: 4 }
      return JSON.stringify({ ...source, source, content: 'ABCD'.slice(startOffset, endOffset),
        rangeStartOffset: 0, rangeEndOffset: 4, nextOffset: endOffset < 4 ? endOffset : null })
    })
    registerTool({ name: 'read_context_file', description: 'fixture', parameters: [
      { name: 'path', type: 'string', required: true, description: 'path' },
      { name: 'mode', type: 'string', required: true, description: 'mode' },
      { name: 'version', type: 'string', required: true, description: 'version' },
      { name: 'nextOffset', type: 'number', required: false, description: 'offset' },
    ], execute: readFile })
    const read = (filePath: string, mode: string, version: string, nextOffset?: number) => ({
      id: `${filePath}-${mode}-${version}-${nextOffset ?? 0}`,
      name: 'read_context_file', args: { path: filePath, mode, version, ...(nextOffset === undefined ? {} : { nextOffset }) },
    })
    const reply = (...toolCalls: Array<ReturnType<typeof read> | ReturnType<typeof fixtureWrite>>) => ({
      ...response(''), toolCalls,
    })
    if (scenario === 'mixed versions') {
      mocks.chat.mockResolvedValueOnce(reply(read(path, 'outline', 'v2'), read(path, 'outline', 'v1'),
        read(path, 'section', 'v1'), read(otherPath, 'outline', 'other'), read(otherPath, 'section', 'other')))
        .mockResolvedValueOnce(reply(fixtureWrite('old')))
    } else {
      mocks.chat.mockResolvedValueOnce(reply(read(path, 'outline', 'v1'), read(otherPath, 'outline', 'other')))
        .mockResolvedValueOnce(reply(read(path, 'section', 'v1'), read(otherPath, 'section', 'other')))
        .mockResolvedValueOnce(reply(read(path, 'section', 'stale', 2)))
    }
    mocks.chat.mockResolvedValueOnce(reply(read(path, 'outline', 'v2')))
      .mockResolvedValueOnce(reply(read(path, 'section', 'v2')))
    if (scenario === 'default pagination') {
      mocks.chat.mockResolvedValueOnce(reply(read(path, 'section', 'v2', 2)))
    }
    mocks.chat.mockResolvedValueOnce(reply({ ...fixtureWrite('fresh'), args: { content: '新稿', category: 'preference' } }))
    const result = await executor.runAgent({ query: '读取两个文件并记住结果', streamEnabled: false })
    const writes = result.steps.filter(step => step.toolName === 'save_memory' && step.type === 'action')
    expect(writes).toHaveLength(1)
    expect(writes[0].toolArgs).toMatchObject({ content: '新稿' })
    expect(readFile.mock.calls.filter(([args]) => args.path === otherPath)).toHaveLength(2)
    if (scenario === 'mixed versions') {
      const messagesAfterConflict = mocks.chat.mock.calls[1][0].messages
      expect(messagesAfterConflict.some(message => message.content.includes('结果已丢弃'))).toBe(true)
      expect(messagesAfterConflict.some(message => (message.role === 'tool' || message.content.startsWith('工具返回结果'))
        && /"version"\s*:\s*"v1"/.test(message.content))).toBe(false)
    }
  })

  it.each(['mixed versions', 'new version complete', 'unaffected attached excerpt'])('presents coverage from valid file evidence: %s', async scenario => {
    const path = 'C:/Temp/anonymous.md'
    const otherPath = 'C:/Temp/other.md'
    setAgentScopeContext({ contextTags: [path, otherPath].map(filePath => ({
      id: filePath, type: 'file', title: 'anonymous', filePath, content: null, preview: '',
    })) })
    registerTool({ name: 'read_context_file', description: 'fixture', parameters: [
      { name: 'path', type: 'string', required: true, description: 'path' },
      { name: 'mode', type: 'string', required: true, description: 'mode' },
      { name: 'version', type: 'string', required: true, description: 'version' },
      { name: 'nextOffset', type: 'number', required: false, description: 'offset' },
    ], execute: async ({ path: filePath, mode, version, nextOffset }) => {
      if (mode === 'outline') return JSON.stringify({ mode, version, headings: [] })
      const paged = scenario === 'new version complete' && filePath === path
      const startOffset = Number(nextOffset ?? 0)
      const endOffset = paged ? startOffset + 2 : 4
      const source = { mode, filePath, version, startOffset, endOffset, totalLength: 4, startLine: 1, endLine: 1 }
      return JSON.stringify({ ...source, source, content: 'ABCD'.slice(startOffset, endOffset),
        nextOffset: endOffset < 4 ? endOffset : null })
    } })
    const read = (filePath: string, mode: string, version: string, nextOffset?: number) => ({
      id: `${filePath}-${mode}-${version}-${nextOffset ?? 0}`, name: 'read_context_file',
      args: { path: filePath, mode, version, ...(nextOffset === undefined ? {} : { nextOffset }) },
    })
    const reply = (...toolCalls: Array<ReturnType<typeof read>>) => ({ ...response(''), toolCalls })
    if (scenario !== 'new version complete') {
      mocks.chat.mockResolvedValueOnce(reply(read(path, 'outline', 'v2'), read(path, 'full', 'v1'),
        ...(scenario === 'mixed versions' ? [read(otherPath, 'full', 'other')] : [])))
    } else {
      mocks.chat.mockResolvedValueOnce(reply(read(path, 'full', 'v1'), read(otherPath, 'full', 'other')))
        .mockResolvedValueOnce(reply(read(path, 'outline', 'v2')))
        .mockResolvedValueOnce(reply(read(path, 'full', 'v2')))
        .mockResolvedValueOnce(reply(read(path, 'full', 'v2', 2)))
    }
    mocks.chat.mockResolvedValue(response('读取结果'))
    const result = await executor.runAgent({ query: '读取两个文件', streamEnabled: false,
      partialFileReceipts: scenario === 'unaffected attached excerpt'
        ? [{ path: otherPath, version: 'b'.repeat(64), length: 10 }] : undefined,
    })
    const expected = scenario === 'new version complete' ? 'document_full' : 'document_partial'
    expect(buildScopedAgentResultPresentation(result, 2, 'document').contextMeta.sourceCoverage).toBe(expected)
    expect(buildScopedAgentResultPresentation(result, 2, 'document', 'document_partial').contextMeta.sourceCoverage).toBe(expected)
  })

  it.each(['outline', 'partial'])('pagination regression: %s', async scenario => {
    const path = 'C:/Temp/anonymous.md'
    setAgentScopeContext({contextTags:[{id:'f',type:'file',title:'anonymous',filePath:path,content:null,preview:''}]})
    registerTool({name:'read_context_file',description:'fixture',parameters:[
      {name:'path',type:'string',required:true,description:'path'},
      {name:'mode',type:'string',required:true,description:'mode'},
    ], execute:async args => {
      if(args.mode === 'outline') return JSON.stringify({mode:'outline',version:'v',headings:[{line:1,title:'章节'}],nextCursor:null})
      const source={mode:'section',filePath:path,version:'v',startOffset:0,endOffset:2,totalLength:4}
      return JSON.stringify({...source,source,content:'AB',rangeStartOffset:0,rangeEndOffset:scenario === 'partial' ? 4 : 2,nextOffset:scenario === 'partial' ? 2 : null})
    }})
    if(scenario === 'outline') mocks.chat.mockResolvedValueOnce({...response(''),toolCalls:[{id:'o',name:'read_context_file',args:{path,mode:'outline'}}]})
    mocks.chat.mockResolvedValueOnce({...response(''),toolCalls:[{id:'s',name:'read_context_file',args:{path,mode:'section'}}]})
      .mockResolvedValueOnce({...response(''),toolCalls:[fixtureWrite('w')]})
      .mockResolvedValue(response('未完成。'))
    const result=await executor.runAgent({query:'读取章节再记住',streamEnabled:false})
    expect(result.steps.some(step=>step.toolName==='save_memory' && step.type==='action')).toBe(scenario === 'outline')
  })

  it('enforces host-required evidence even when the model emits only a write', async () => {
    search.mockRejectedValue(new Error('fixture read failed'))
    mocks.chat.mockResolvedValueOnce({ ...response(''), toolCalls: [{ id:'early', name:'save_memory', args:{content:'未经验证',category:'preference'} }] })
    const text = '记住这个结果'
    const decision = buildChatTurn(text, currentToolEligibilityContext(text), ['knowledge'])
    const result = await executor.runAgent({query:text, routingDecision:decision, streamEnabled:false})
    expect(search).toHaveBeenCalledTimes(1)
    expect(result.steps.some(step => step.toolName === 'save_memory' && step.type === 'observation')).toBe(false)
    expect(result.reason).toBe('error')
  })

  it('reports an unavailable mandatory read without asking a tool-less model to promise a search', async () => {
    mocks.database = false
    mocks.chat.mockResolvedValue(response('我先在知识库里检索。'))
    const result = await executor.runAgent({ query, routingDecision: makeRoutingDecision(query, {}), streamEnabled: false })
    expect(mocks.chat).not.toHaveBeenCalled()
    expect(search).not.toHaveBeenCalled()
    expect(result.reason).toBe('error')
    expect(result.answer).toContain('检索')
    expect(result.answer).not.toContain('我先')
  })

  it('does not substitute library inventory when the requested content-search tool is disabled', async () => {
    registerTool({ name: 'search_knowledge', description: 'anonymous', parameters: [], enabled: false, execute: search })
    mocks.chat.mockResolvedValue(response('我先检索'))
    const result = await executor.runAgent({ query, routingDecision: makeRoutingDecision(query, {}), streamEnabled: false })
    expect(mocks.chat).not.toHaveBeenCalled()
    expect(search).not.toHaveBeenCalled()
    expect(result.reason).toBe('error')
    expect(result.answer).toContain('检索')
  })

  it('does not count a failed read as completed or keep retrying automatic repair', async () => {
    search.mockRejectedValue(new Error('anonymous retrieval failure'))
    mocks.chat.mockResolvedValue(response('我先在知识库里检索。'))
    const result = await executor.runAgent({ query, routingDecision: makeRoutingDecision(query, {}), streamEnabled: false })
    expect(search).toHaveBeenCalledTimes(1)
    expect(mocks.chat).toHaveBeenCalledTimes(2)
    expect(result.reason).toBe('error')
    expect(result.answer).not.toContain('我先')
  })

  it('repairs all missing required reads in the one allowed batch, including selection and knowledge', async () => {
    const readSelection = vi.fn(async () => JSON.stringify({ chunks: [
      { role: 'before', content: '匿名上文' }, { role: 'current', content: '匿名选区' }, { role: 'after', content: '匿名下文' },
    ] }))
    registerTool({ name: 'read_selection_context', description: 'anonymous',
      parameters: [
        { name: 'targetId', type: 'string', required: false, description: 'target' },
        { name: 'level', type: 'number', required: false, description: 'level' },
        { name: 'direction', type: 'string', required: false, description: 'direction' },
      ], execute: readSelection })
    setAgentScopeContext({ contextTags: [{ id: 'selection', type: 'selection', title: 'anonymous', filePath: 'C:/Temp/anonymous.md',
      content: '匿名选区', preview: '匿名', selectionDocumentVersion: 'test-version', selectionFrom: 0, selectionTo: 4 }],
    editTargets: [{ id: 'target', type: 'selection', title: 'anonymous', filePath: 'C:/Temp/anonymous.md', selectionFrom: 0, selectionTo: 4 }] })
    const decision = { ...makeRoutingDecision(query, {}), candidateTools: ['read_selection_context', 'search_knowledge'] as const,
      required: ['selection_context', 'knowledge'] as const }
    mocks.chat.mockResolvedValueOnce(response('我先读取并检索。')).mockResolvedValueOnce(response('根据上下文和检索结果回答。'))
    const result = await executor.runAgent({ query, routingDecision: { ...decision, candidateTools: [...decision.candidateTools], required: [...decision.required] }, streamEnabled: false })
    expect(readSelection).toHaveBeenCalledTimes(1)
    expect(search).toHaveBeenCalledTimes(1)
    expect(result.toolCalls).toBe(2)
    expect(result.answer).toBe('根据上下文和检索结果回答。')
  })

  it('keeps semantic suggestions discretionary rather than forcing an unrequested search', async () => {
    const decision = { ...makeRoutingDecision('这个说法靠谱吗', {}), mode: 'agent' as const,
      selectionSource: 'semantic' as const, candidateTools: ['search_knowledge' as const], required: [] }
    mocks.chat.mockResolvedValue(response('根据本轮已提供的信息可以判断。'))
    const result = await executor.runAgent({ query: '这个说法靠谱吗', routingDecision: decision, streamEnabled: false })
    expect(search).not.toHaveBeenCalled()
    expect(result.answer).toBe('根据本轮已提供的信息可以判断。')
  })

  it('does not force a candidate selection read when the selected text is sufficient', async () => {
    const readSelection = vi.fn(async () => JSON.stringify({ chunks: [] }))
    registerTool({ name: 'read_selection_context', description: 'anonymous', parameters: [], execute: readSelection })
    setAgentScopeContext({ contextTags: [{ id: 'selection', type: 'selection', title: 'anonymous',
      filePath: 'C:/Temp/anonymous.md', content: '匿名选区', preview: '匿名', selectionDocumentVersion: 'test-version', selectionFrom: 0, selectionTo: 4 }],
    editTargets: [{ id: 'target', type: 'selection', title: 'anonymous',
      filePath: 'C:/Temp/anonymous.md', selectionFrom: 0, selectionTo: 4 }] })
    const query = '这里的上下文是什么意思'
    const decision = buildChatTurn(query,currentToolEligibilityContext(query),[], 'selection')
    mocks.chat.mockResolvedValue(response('直接根据选区回答。'))
    const result = await executor.runAgent({ query, routingDecision: decision, streamEnabled: false })
    expect(mocks.chat.mock.calls[0][0].tools?.map(tool => tool.function.name)).toContain('read_selection_context')
    expect(readSelection).not.toHaveBeenCalled()
    expect(result.answer).toBe('直接根据选区回答。')
  })

  it('does not execute unrelated library-wide tools during section-scoped reading', async () => {
    const readSelection = vi.fn(async () => JSON.stringify({ chunks: [] }))
    registerTool({ name: 'read_selection_context', description: 'anonymous', parameters: [
      { name: 'targetId', type: 'string', required: false, description: 'target' },
      { name: 'direction', type: 'string', required: false, description: 'direction' },
    ], execute: readSelection })
    setAgentScopeContext({ contextTags: [{ id: 'selection', type: 'selection', title: 'anonymous',
      filePath: 'C:/Temp/anonymous.md', content: '# 标题', preview: '标题', selectionDocumentVersion: 'test-version', selectionFrom: 0, selectionTo: 4 }],
    editTargets: [{ id: 'target', type: 'selection', title: 'anonymous',
      filePath: 'C:/Temp/anonymous.md', selectionFrom: 0, selectionTo: 4 }] })
    const query = '总结这个标题对应的正文内容'
    const decision = buildChatTurn(query,currentToolEligibilityContext(query),['selection_context'], 'section')
    mocks.chat.mockResolvedValueOnce(response('我先读取章节。')).mockResolvedValueOnce(response('本节说明'))
    const result = await executor.runAgent({ query, routingDecision: decision, streamEnabled: false })
    expect(mocks.chat.mock.calls[0][0].tools?.map(tool => tool.function.name)).toContain('read_selection_context')
    expect(readSelection).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ targetId: 'target', direction: 'after' }), expect.anything())
    expect(result.answer).toBe('本节说明')
  })

  it('keeps user opt-outs and sensitive memory access checks in Agent fallback', async () => {
    const decision = { ...makeRoutingDecision('看看内容', {}), mode: 'agent' as const, candidateTools: [], required: [] }
    mocks.chat.mockImplementationOnce(async request => {
      expect(request.tools?.map(tool => tool.function.name)).toEqual(['search_knowledge'])
      return response('直接回答')
    })
    await executor.runAgent({ query: '不要使用记忆，看看内容', routingDecision: decision, streamEnabled: false })
    const result = await executor.executeTool('search_memory', { query: '我的住址' }, 1000, '给个建议')
    expect(result.status).toBe('tool_error')
    expect(search).not.toHaveBeenCalled()
  })

  it('does not treat a read tool returning an explicit failure string as successful evidence', async () => {
    registerTool({ name: 'read_context_file', description: 'anonymous', parameters: [], execute: async () => '读取文件失败: anonymous' })
    setAgentScopeContext({ contextTags: [{ id: 'file', type: 'file', title: 'anonymous', filePath: 'C:/Temp/anonymous.md', content: null, preview: '' }] })
    const result = await executor.executeTool('read_context_file', {}, 1000, '读取文件')
    expect(result.status).toBe('tool_error')
  })
})
