import { useAppStore } from '@/stores/appStore'
import * as nativeFile from '@/hooks/useTauri'
import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChatRequest, ChatResponse, StreamChunk } from '@/services/ai/types'
import { DEFAULT_AI_CONFIG } from '@/services/ai/types'
import { useSettingsStore } from '@/stores/settingsStore'
import { useChatStore } from '@/stores/chatStore'
import { useAiChat } from '@/hooks/useAiChat'
import { getAgentScopeContext } from '@/services/aiScope'
import { getDirectChatMetrics } from '@/services/agent/directChat'
import type { Memory } from '@/services/database/persistence'
import type { AgentResult, AgentRunRequest } from '@/services/agent/types'
import { prepareConversationContext } from '@/services/agent/conversationRequest'
import { useEditorStore } from '@/stores/editorStore'
import * as contentHash from '@/services/rag/contentHash'

const mocks = vi.hoisted(() => ({
  foreground: vi.fn(),
  hydrate: vi.fn(async () => {}),
  aiReady: vi.fn(() => true),
  classify: vi.fn<(request: ChatRequest) => Promise<ChatResponse>>(),
  answer: vi.fn(),
  memory: vi.fn<() => Promise<Memory[]>>(async () => []),
  knowledge: vi.fn<typeof import('@/services/rag/pipeline').searchRelevant>(async () => []),
  agent: vi.fn<(request: AgentRunRequest) => Promise<AgentResult>>(async () => ({ answer: 'anonymous agent answer', steps: [], toolCalls: 0, reason: 'completed' })),
  chunks: [] as StreamChunk[][],
}))
const client = {
  chat: mocks.classify,
  streamChat: async function* (_request: ChatRequest) {
    mocks.answer({ ..._request, messages: _request.messages.map(m=>({...m})) }) // capture a wire-time snapshot; live loop appends messages after send
    for (const chunk of mocks.chunks.shift() || [{ content: 'anonymous direct answer', done: true }]) yield chunk
  },
}
vi.mock('@/services/ai/aiClient', () => ({
  getAiClient: () => client, getAiConfig: () => useSettingsStore.getState().ai,
  initAiClient: () => client, isAiReady: mocks.aiReady, isEmbeddingReady: () => false,
  getEmbeddingConfig: () => null, isLocalApi: () => true, resetAiClient: () => {},
  createChatProvider: () => client,
}))
vi.mock('@/services/settingsSecrets', () => ({ ensureSettingsSecretsHydrated: mocks.hydrate }))
vi.mock('@/services/memory/memoryIntake', () => ({ persistGlobalMemoryMessage: async () => true }))
vi.mock('@/services/memory/memoryWindowScheduler', () => ({
  setWindowSchedulerForegroundBusy: mocks.foreground, scheduleGlobalWindowExtraction: async () => {},
}))
vi.mock('@/services/agent/conversationRequest', async importOriginal => {
  const real = await importOriginal<typeof import('@/services/agent/conversationRequest')>()
  return { ...real, prepareConversationContext: vi.fn(real.prepareConversationContext) }
})
vi.mock('@/services/rag/pipeline', async importOriginal => ({
  ...await importOriginal<typeof import('@/services/rag/pipeline')>(), searchRelevant: mocks.knowledge, getKnowledgeDocumentStates: async () => [],
}))
vi.mock('@/services/database/db', async importOriginal => ({ ...await importOriginal<typeof import('@/services/database/db')>(), isDatabaseReady: () => true }))
vi.mock('@/hooks/useTauri', async importOriginal => ({ ...await importOriginal<typeof import('@/hooks/useTauri')>(), isTauri: () => true }))
vi.mock('@/services/agent', async importOriginal => ({ ...await importOriginal<typeof import('@/services/agent')>(), runAgent: mocks.agent }))
vi.mock('@/services/memory/memoryService', async importOriginal => ({
  ...await importOriginal<typeof import('@/services/memory/memoryService')>(), searchMemories: mocks.memory,
  processMemoryCandidateExtraction: async () => {},
}))

beforeEach(() => {
  mocks.foreground.mockClear()
  mocks.hydrate.mockReset().mockResolvedValue(undefined)
  mocks.aiReady.mockReset().mockReturnValue(true)
  vi.mocked(prepareConversationContext).mockClear()
  mocks.classify.mockReset()
  mocks.answer.mockClear()
  mocks.agent.mockReset().mockImplementation(async request => (await import('@/services/agent/executor')).runAgent(request))
  mocks.memory.mockReset().mockResolvedValue([])
  mocks.knowledge.mockReset().mockResolvedValue([])
  mocks.chunks.length = 0
  useSettingsStore.setState({ ai: { ...DEFAULT_AI_CONFIG, baseUrl: 'http://127.0.0.1:1234', chatModel: 'anonymous', routing: { enabled: true } } })
  useChatStore.setState({ messages: [], streaming: false, error: null, agentTaskContext: null, agentMode: false,
    saveCurrentSession: vi.fn(async () => {}) })
})

describe('Router V2 real chat orchestration', () => {
  it('does not prepare a cancelled request when its document hash completes late', async () => {
    const content = '匿名正文'
    const { tabs, activeTabId } = useEditorStore.getState()
    useEditorStore.setState({ tabs: [{ id: 'tab-a', title: '匿名.md', filePath: 'C:/Temp/anonymous.md', content, savedContent: content, modified: false }], activeTabId: 'tab-a' })
    let release!: (value: string) => void
    const hash = vi.spyOn(contentHash, 'createExactContentHash').mockImplementationOnce(() => new Promise(resolve => { release = resolve }))
    const { result, unmount } = renderHook(() => useAiChat())
    let task!: Promise<void>
    act(() => { task = result.current.sendMessage('解释', false, [{ id: 's', type: 'selection', title: '匿名.md', filePath: 'C:/Temp/anonymous.md', content, preview: content, selectionFrom: 0, selectionTo: content.length }]) })
    await waitFor(() => expect(release).toBeTypeOf('function'))
    unmount()
    const remounted = renderHook(() => useAiChat())
    await act(async () => { await remounted.result.current.sendMessage('不应重复发送') })
    act(() => remounted.result.current.cancelStream())
    await act(async () => { release('hash'); await task })
    expect(prepareConversationContext).not.toHaveBeenCalled()
    expect(mocks.answer).not.toHaveBeenCalled()
    expect(useChatStore.getState().timeline.at(-1)?.type).toBe('cancelled')
    expect(useChatStore.getState().timeline.some(item => item.label === '正在准备附件上下文')).toBe(false)
    hash.mockRestore()
    useEditorStore.setState({ tabs, activeTabId })
  })
  it('reports unavailable model configuration as a failed timeline stage', async () => {
    mocks.aiReady.mockReturnValue(false)
    useSettingsStore.setState({ ai: { ...DEFAULT_AI_CONFIG } })
    const { result } = renderHook(() => useAiChat())
    await act(async () => { await result.current.sendMessage('匿名请求') })
    expect(mocks.answer).not.toHaveBeenCalled()
    expect(useChatStore.getState().streaming).toBe(false)
    expect(useChatStore.getState().timeline.at(-1)).toMatchObject({ type: 'error', label: 'AI 客户端配置未就绪' })
  })

  it.each(['context', 'client-ready', 'client-unconfigured'] as const)('keeps the new foreground request busy when the cancelled request returns late from %s', async stage => {
    const prepared = await prepareConversationContext({ content: '匿名上下文', readFile: async () => '' })
    vi.mocked(prepareConversationContext).mockClear()
    let releaseA!: () => void
    let releaseB!: () => void
    if (stage === 'context') {
      vi.mocked(prepareConversationContext).mockImplementationOnce(() => new Promise(resolve => { releaseA = () => resolve(prepared) }))
    } else {
      mocks.hydrate.mockImplementationOnce(() => new Promise(resolve => { releaseA = () => resolve() }))
    }
    const { result } = renderHook(() => useAiChat())
    let taskA!: Promise<void>, taskB!: Promise<void>
    act(() => { taskA = result.current.sendMessage('匿名请求 A') })
    await waitFor(() => expect(releaseA).toBeTypeOf('function'))
    act(() => result.current.cancelStream())
    vi.mocked(prepareConversationContext).mockImplementationOnce(() => new Promise(resolve => { releaseB = () => resolve(prepared) }))
    act(() => { taskB = result.current.sendMessage('匿名请求 B') })
    await waitFor(() => expect(releaseB).toBeTypeOf('function'))
    if (stage === 'client-unconfigured') {
      mocks.aiReady.mockReturnValue(false)
      act(() => useSettingsStore.setState({ ai: { ...DEFAULT_AI_CONFIG } }))
    }
    await act(async () => { releaseA(); await taskA })
    expect(useChatStore.getState().streaming).toBe(true)
    expect(mocks.foreground).toHaveBeenLastCalledWith(true)
    expect(useChatStore.getState().error).toBeNull()
    act(() => result.current.cancelStream())
    await act(async () => { releaseB(); await taskB })
    expect(mocks.foreground).toHaveBeenLastCalledWith(false)
    expect(mocks.answer).not.toHaveBeenCalled()
  })
  it('marks a real single-chunk stream without delaying completion, never an atomic answer', async () => {
    const { result } = renderHook(() => useAiChat())
    const burst = '夏日海风'.repeat(120)
    mocks.chunks.push([{ content: burst, done: true }])
    await act(async () => { await result.current.sendMessage('你好') })
    const reply = useChatStore.getState().messages.at(-1)!
    expect(reply.content).toBe(burst)
    expect(result.current.streaming).toBe(false)
    expect(result.current.streamedMessageId).toBe(reply.id)
    act(() => { useSettingsStore.setState({ ai: { ...useSettingsStore.getState().ai, streamEnabled: false } }) })
    mocks.classify.mockResolvedValue({ role: 'assistant', id: 'test', content: burst })
    await act(async () => { await result.current.sendMessage('继续') })
    expect(result.current.streamedMessageId).toBeNull()
    expect(useChatStore.getState().messages.at(-1)?.content).toBe(burst)
  })

  it.each(['你好', '这个说法靠谱吗？', '给个建议'])('one main stream, no classifier, no unsolicited retrieval: %s', async query => {
    const { result } = renderHook(() => useAiChat())
    await act(async () => { await result.current.sendMessage(query) })
    expect(mocks.answer).toHaveBeenCalledTimes(1)
    expect(mocks.classify).not.toHaveBeenCalled()
    expect(mocks.memory).not.toHaveBeenCalled()
    expect(mocks.knowledge).not.toHaveBeenCalled()
    const sent = mocks.answer.mock.calls[0][0] as ChatRequest
    expect(sent.tools?.map(t => t.function.name)).toEqual(['search_knowledge','search_memory','read_reading_artifacts','save_memory','propose_create_reading_reminder'])
    expect(sent.messages.some(m => m.content.includes('【本轮可用工具】'))).toBe(false)
    expect(useChatStore.getState().messages.at(-1)?.content).toBe('anonymous direct answer')
  })

  it.each(['请阅读全文并总结', '请替换原文为简短版本'])('missing inputs reach the model: %s', async query => {
    mocks.chunks.push([{content:'请先提供所需的文件或选区。',done:true}])
    const {result}=renderHook(()=>useAiChat())
    await act(async()=>{await result.current.sendMessage(query)})
    expect(mocks.answer).toHaveBeenCalledTimes(1)
    expect(useChatStore.getState().messages.at(-1)?.content).toContain('请先提供')
  })

  it.each(['不查知识库', '不查看知识库'])('does not repair a knowledge read explicitly declined in a JSON explanation: %s', async denial => {
    const example = '{"tool":"search_knowledge","args":{"query":"匿名示例"}}'
    mocks.chunks.push([{ content: example, done: true }])
    const { result } = renderHook(() => useAiChat())
    await act(async () => {
      await result.current.sendMessage(`只解释这个 JSON，不执行、不联网、${denial}；请把 JSON 原样放在正文，然后一句话解释。${example}`)
    })
    expect(mocks.knowledge).not.toHaveBeenCalled()
    expect(mocks.answer).toHaveBeenCalledTimes(1)
    expect(useChatStore.getState().messages.at(-1)?.content).toBe(example)
  })

  it.each([true,false])('checks direct attachment A and precisely named folder member B independently (B readable=%s)',async ok=>{
    const tab={id:'mixed-file-a',title:'A.md',filePath:'D:/mix/A.md',content:'A_MEASURE_114',savedContent:'A_MEASURE_114',modified:false}
    const priorRoots=useAppStore.getState().workspaceRoots
    const disk=vi.spyOn(nativeFile,'readWorkspaceSearchMatch')
    if(ok) disk.mockResolvedValue({path:'D:/mix/Docs/B.md',content:'B_MEASURE_927'} as never)
    else disk.mockRejectedValue(new Error('fixture unreadable'))
    useAppStore.setState({workspaceRoots:[{id:'mix-root',name:'mix',path:'D:/mix'}]})
    useEditorStore.getState().openTab(tab)
    mocks.chunks.push([{content:'',done:true,toolCallDeltas:[{index:0,id:'read-b',name:'read_context_file',arguments:JSON.stringify({path:'D:/mix/Docs/B.md',mode:'full'})}]}],[{content:ok?'A 和 B 的结果已核对。':'B 无法读取。',done:true}])
    try{
      const {result}=renderHook(()=>useAiChat())
      await act(async()=>{await result.current.sendMessage('请总结附件全文，并包括目录中的「B.md」',false,[
        {id:'a',type:'file',filePath:tab.filePath,title:'A.md',content:null,preview:''},
        {id:'folder',type:'folder',title:'Docs',folderPath:'D:/mix/Docs',content:null,preview:''}])})
      const prompts=mocks.answer.mock.calls.map(([r])=>r.messages.map((m:{content:string})=>m.content).join(' '))
      expect(prompts[0]).toContain(tab.content)
      expect(prompts[0]).not.toContain('B_MEASURE_927')
      expect(disk).toHaveBeenCalledTimes(1)
      expect(disk.mock.calls[0][1].toLowerCase()).toBe('docs/b.md')
      const answer=useChatStore.getState().messages.at(-1)?.content
      expect(answer).not.toContain('未经核实')
      if(ok){expect(prompts[1]).toContain('B_MEASURE_927');expect(answer).toContain('结果已核对')}
      else{expect(answer).not.toContain('结果已核对');expect(answer).toMatch(/无法|未能|尚未/)}
    }finally{disk.mockRestore();useEditorStore.getState().closeTab(tab.id);useAppStore.setState({workspaceRoots:priorRoots})}
  })
  it.each(['save_memory','propose_create_reading_reminder'] as const)('does not offer an early %s card before required retrieval',async name=>{
    const args=(payload:string)=>name==='save_memory'?{content:payload,category:'preference'}:{title:payload,afterMinutes:10}
    mocks.knowledge.mockResolvedValue([{chunk:{id:'c',documentId:'d',content:'匿名证据',index:0,startLine:1,endLine:1},score:1,document:{id:'d',filePath:'D:/fixture/test.md',title:'测试',content:'匿名证据',lastModified:1,chunks:[]},retrievalMode:'keyword'}])
    const event=(id:string,payload:string)=>[{content:'',done:true,toolCallDeltas:[...(id==='premature'?[{index:0,id:'read',name:'search_knowledge',arguments:'{\"query\":\"资料\"}'}]:[]),{index:id==='premature'?1:0,id,name,arguments:JSON.stringify(args(payload))}]}]
    mocks.chunks.push(event('premature','未经检索的错误稿'),event('post-evidence','检索后重新生成的提案'))
    const {result}=renderHook(()=>useAiChat())
    await act(async()=>{await result.current.sendMessage(name==='save_memory'?'先查知识库，再记住查到的结果':'先查知识库，再根据结果创建提醒')})
    const proposals=useChatStore.getState().messages.map(m=>m.actionProposal).filter(Boolean)
    expect(mocks.knowledge).toHaveBeenCalled()
    expect(mocks.answer.mock.calls[1][0].messages.some((m:{content:string})=>m.content.includes('工具返回结果') || m.role === 'tool')).toBe(true)
    expect(proposals).toHaveLength(1)
    expect(JSON.stringify(proposals)).toContain('检索后重新生成的提案')
    expect(JSON.stringify(proposals)).not.toContain('未经检索的错误稿')
  })
  it('does not emit a pending proposal if required retrieval fails',async()=>{
    mocks.knowledge.mockRejectedValue(new Error('fixture retrieval unavailable'))
    mocks.chunks.push([{content:'',done:true,toolCallDeltas:[{index:0,id:'read',name:'search_knowledge',arguments:'{"query":"资料"}'},{index:1,id:'premature',name:'save_memory',arguments:'{"content":"未经检索"}'}]}],
      [{content:'',done:true,toolCallDeltas:[{index:0,id:'again',name:'save_memory',arguments:'{"content":"未核验"}'}]}],[{content:'读取失败。',done:true}])
    const {result}=renderHook(()=>useAiChat())
    await act(async()=>{await result.current.sendMessage('先查知识库，再记住查到的结果')})
    expect(mocks.knowledge).toHaveBeenCalled()
    expect(useChatStore.getState().messages.some(m=>m.actionProposal)).toBe(false)
    expect(useChatStore.getState().messages.at(-1)?.content).not.toContain('已保存')
  })
  it('does not offer a proposal after a same-batch empty read', async () => {
    mocks.knowledge.mockResolvedValue([])
    mocks.chunks.push(
      [{content:'',done:true,toolCallDeltas:[{index:0,id:'read',name:'search_knowledge',arguments:'{"query":"资料"}'},{index:1,id:'early',name:'save_memory',arguments:'{"content":"猜测"}'}]}],
      [{content:'',done:true,toolCallDeltas:[{index:0,id:'again',name:'save_memory',arguments:'{"content":"猜测"}'}]}],
      [{content:'没有找到资料。',done:true}],
    )
    const {result}=renderHook(()=>useAiChat())
    await act(async()=>{await result.current.sendMessage('先查知识库，再记住结果')})
    expect(mocks.knowledge).toHaveBeenCalled()
    expect(useChatStore.getState().messages.some(m=>m.actionProposal)).toBe(false)
  })
  it('discards a write generated in the same batch as required retrieval', async () => {
    const evidence = 'FIXTURE-824'
    const chunk = { id: 'fixture-chunk', documentId: 'fixture-doc', content: evidence, index: 0, startLine: 1, endLine: 1 }
    mocks.knowledge.mockResolvedValue([{
      chunk,
      score: 1,
      document: { id: chunk.documentId, filePath: 'D:/fixture/record.md', title: '匿名记录', content: evidence, lastModified: 1, chunks: [chunk] },
      retrievalMode: 'keyword',
    }])
    mocks.chunks.push(
      [{ content: '', done: true, toolCallDeltas: [
        { index: 0, id: 'read', name: 'search_knowledge', arguments: '{"query":"代号"}' },
        { index: 1, id: 'early', name: 'save_memory', arguments: '{"content":"错误草案","category":"preference"}' },
      ] }],
      [{ content: '', done: true, toolCallDeltas: [
        { index: 0, id: 'grounded', name: 'save_memory', arguments: JSON.stringify({ content: evidence, category: 'preference' }) },
      ] }],
    )
    const { result } = renderHook(() => useAiChat())
    await act(async () => { await result.current.sendMessage('先查知识库，再记住查到的代号') })
    expect(mocks.knowledge).toHaveBeenCalledTimes(1)
    expect(mocks.answer.mock.calls[1][0].messages.some((message: { content: string }) => message.content.includes(evidence))).toBe(true)
    const proposals = useChatStore.getState().messages.flatMap(message => message.actionProposal ? [message.actionProposal] : [])
    expect(proposals.map(proposal => proposal.payload.content)).toEqual([evidence])
  })
  it('emits proper native tool/result pair and grounds actual memory lookup in UI sources', async () => {
    mocks.chunks.push([{content:'',done:true,toolCallDeltas:[{index:0,id:'anon-m', name:'search_memory',arguments:'{"query":"风格"}'}]}],
      [{content:'已查询。',done:true}])
    const {result} = renderHook(() => useAiChat())
    await act(async () => {await result.current.sendMessage('查询我的记忆')})
    expect(mocks.answer).toHaveBeenCalledTimes(2)
    expect(mocks.memory).toHaveBeenCalledTimes(1)
    expect(mocks.memory.mock.calls[0][1]).toMatchObject({scopeType:'global'})
    expect(mocks.answer.mock.calls[1][0].messages).toContainEqual(expect.objectContaining({role:'tool',tool_call_id:'anon-m'}))
    expect(mocks.classify).not.toHaveBeenCalled()
  })

  it('no stale target or forced route on followup with old force flag', async () => {
    const {result} = renderHook(() => useAiChat())
    await act(async () => {await result.current.sendMessage('先聊聊天',true)})
    await act(async () => {await result.current.sendMessage('继续',false)})
    expect(mocks.answer).toHaveBeenCalledTimes(2)
    for (const [req] of mocks.answer.mock.calls) expect(req.tools.some((t: {function:{name:string}}) => t.function.name === 'replace_current_tab_text')).toBe(false)
    expect(mocks.classify).not.toHaveBeenCalled()
  })

  it('sends the built-in selection context request and reads the authorized surroundings', async () => {
    const content='匿名上文。选区内容。匿名下文。'
    const tab={id:'context-selection',filePath:'C:/temp/context.md',title:'context',content,savedContent:content,modified:false}
    useEditorStore.getState().openTab(tab)
    mocks.chunks.push([{content:'',done:true,toolCallDeltas:[{index:0,id:'context-read',name:'read_selection_context',arguments:'{"level":1,"direction":"both"}'}]}],[{content:'根据邻文解释。',done:true}])
    try {
      const {result}=renderHook(()=>useAiChat())
      await act(async()=>{await result.current.sendMessage('请结合上下文解释这段内容，优先读取选区附近内容，不要默认阅读全文',false,[{id:'s',type:'selection',filePath:tab.filePath,title:'context',preview:'选区内容',content:'选区内容',selectionFrom:5,selectionTo:9}])})
      expect(mocks.answer).toHaveBeenCalledTimes(2)
      expect(mocks.answer.mock.calls[1][0].messages.some((m:{content:string})=>m.content.includes('匿名上文') || m.content.includes('匿名下文'))).toBe(true)
      expect(useChatStore.getState().messages.at(-1)?.content).toContain('根据邻文解释')
    } finally { useEditorStore.getState().closeTab(tab.id) }
  })
  it('current editor selection exposes read and replace without implying either action', async () => {
    const tab={id:'anon-s',filePath:'C:/temp/s.md',title:'s',content:'Hello.',savedContent:'Hello.',modified:false}
    useEditorStore.getState().openTab(tab)
    try {
      const { result }=renderHook(() => useAiChat())
      await act(async () => {await result.current.sendMessage('翻译这段',false,[{id:'s',type:'selection',filePath:tab.filePath,title:'s',preview:'Hello.',content:'Hello.',selectionFrom:0,selectionTo:6}])})
      expect(mocks.answer.mock.calls[0][0].tools.map((t:{function:{name:string}})=>t.function.name).slice(-2)).toEqual(['read_selection_context','replace_current_tab_text'])
      expect(useEditorStore.getState().tabs.find(t=>t.id===tab.id)?.content).toBe('Hello.')
    } finally {useEditorStore.getState().closeTab(tab.id)}
  })
  it('old Agent cleanup cannot clear a newer request scope', async () => {
    type Result = Awaited<ReturnType<typeof mocks.agent>>
    let finishOld!: (value: Result) => void
    let finishNew!: (value: Result) => void
    mocks.agent.mockImplementationOnce(() => new Promise(resolve => { finishOld = resolve }))
      .mockImplementationOnce(() => new Promise(resolve => { finishNew = resolve }))
    const { result } = renderHook(() => useAiChat())
    let oldRequest!: Promise<void>
    let newRequest!: Promise<void>
    act(() => { oldRequest = result.current.sendMessage('搜索知识库里的算法资料') })
    await waitFor(() => expect(mocks.agent).toHaveBeenCalledTimes(1))
    act(() => result.current.cancelStream())
    act(() => { newRequest = result.current.sendMessage('搜索知识库里的另一份资料') })
    await waitFor(() => expect(mocks.agent).toHaveBeenCalledTimes(2))
    const newerScope = getAgentScopeContext()
    expect(newerScope).not.toBeNull()
    await act(async () => { finishOld({ answer: 'old', steps: [], toolCalls: 0, reason: 'completed' }); await oldRequest })
    expect(getAgentScopeContext()).toBe(newerScope)
    await act(async () => { finishNew({ answer: 'new', steps: [], toolCalls: 0, reason: 'completed' }); await newRequest })
    expect(getAgentScopeContext()).toBeNull()
  })
})

it('keeps the actual Web send path below its hard input limit free of proactive extraction',async()=>{
  vi.spyOn(nativeFile,'isTauri').mockReturnValue(false)
  const { buildMessagesForModel }=await import('@/services/aiChatMessages')
  const { estimateRequestTokens, modelInputLimit }=await import('@/services/ai/contextBudget')
  const messages=Array.from({length:24},(_,i)=>[
    {role:'user' as const,id:'web-u'+i,content:i===0?'Keep the red result.':'Question '+i},
    {role:'assistant' as const,id:'web-a'+i,parentId:'web-u'+i,content:'Answer '+i+' '+ 'x'.repeat(3600)},
  ]).flat()
  const estimate=()=>estimateRequestTokens(buildMessagesForModel({history:messages,userMessage:{role:'user',content:'匿名问题'}}))
  messages.at(-1)!.content+='x'.repeat((26422-estimate())*4)
  expect(estimate()).toBe(26422)
  expect(modelInputLimit(undefined)).toBe(30720)
  useChatStore.setState({messages})
  mocks.classify.mockResolvedValue({content:JSON.stringify({goals:[],constraints:['Keep the red result.'],corrections:[],conclusions:[],pending:[],evidence:[]}),id:'extract-result',role:'assistant'})
  const {result,unmount}=renderHook(()=>useAiChat())
  await act(async()=>{await result.current.sendMessage('匿名问题')})
  expect(mocks.agent).toHaveBeenCalledOnce()
  expect(mocks.classify).not.toHaveBeenCalled()
  expect(mocks.agent.mock.calls[0][0].chatHistory?.map(m=>m.content)).toEqual(messages.map(m=>m.content))
  expect(useChatStore.getState().messages.at(-1)?.content).toContain('anonymous direct answer')
  unmount()
})
