import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_AI_CONFIG } from '@/services/ai/types'
import { OpenAICompatibleProvider } from '@/services/ai/providers/openaiCompatible'
import { beginChatModelCatalog } from '@/services/ai/modelCapabilities'
import { estimateRequestTokens, getModelContextOverflowWindow, isModelContextOverflowError } from '@/services/ai/contextBudget'
import { AiError } from '@/services/ai/errors'
import { streamChatResponse } from '@/services/aiChatFlow'
import type { ModelMessage } from '@/services/ai/types'

vi.mock('@/hooks/useTauri', async original=>({...await original<typeof import('@/hooks/useTauri')>(), isTauri:()=>true}))
const cfg=(name:string)=>({...DEFAULT_AI_CONFIG,baseUrl:'https://private-fixture.invalid/v1',chatModel:name,credentialVersion:1})
const success=()=>new Response(JSON.stringify({id:'fixture',choices:[{message:{content:'synthetic answer'},finish_reason:'stop'}]}))
const mock=(provider:OpenAICompatibleProvider)=>vi.spyOn(provider as unknown as {fetch:(op:string,p:{body:string})=>Promise<Response>},'fetch')
const messages:ModelMessage[]=[{role:'user',content:'当前问题'}]
describe('actual desktop model request budgets',()=>{
  afterEach(()=>vi.restoreAllMocks())
  it('honors known output cap for primary, preserves independent routing and review requests',async()=>{
    const c=cfg('primary-cap')
    beginChatModelCatalog(c)([{id:c.chatModel,context_window:4096,max_output_tokens:1024}])
    const provider=new OpenAICompatibleProvider(c),send=mock(provider).mockImplementation(async()=>success())
    expect(provider.contextWindow).toBe(4096)
    expect(provider.maxOutputTokens).toBe(1024)
    await provider.chat({messages,maxTokens:3000})
    await provider.chat({messages,maxTokens:3000,strictReviewTransport:true})
    expect(send.mock.calls.map(call=>JSON.parse(call[1].body).max_tokens)).toEqual([1024,3000])
    const router=new OpenAICompatibleProvider(c,'chat',true),routerSend=mock(router).mockImplementation(async()=>success())
    await router.chat({messages,maxTokens:60})
    expect(JSON.parse(routerSend.mock.calls[0][1].body).max_tokens).toBe(60)
    await expect(provider.chat({messages:[{role:'user',content:'过'.repeat(5000)}]})).rejects.toThrow()
    expect(send).toHaveBeenCalledTimes(2)
  })
  it('reserves sufficient output for normal and explicit reasoning requests, while clamping to provider and window limits',async()=>{
    const c=cfg('default-output')
    const observe=beginChatModelCatalog(c)
    observe([{id:c.chatModel,context_window:32768}])
    const provider=new OpenAICompatibleProvider(c),send=mock(provider).mockImplementation(async()=>success())
    await provider.chat({messages})
    await provider.chat({messages,reasoningMode:'on'})
    await provider.chat({messages,reasoningMode:'on',maxTokens:800})
    beginChatModelCatalog(c)([{id:c.chatModel,context_window:32768,max_output_tokens:6000}])
    await provider.chat({messages,reasoningMode:'on'})
    beginChatModelCatalog(c)([{id:c.chatModel,context_window:4096}])
    await provider.chat({messages,reasoningMode:'on'})
    const limits=send.mock.calls.map(call=>JSON.parse(call[1].body).max_tokens)
    expect(limits.slice(0,4)).toEqual([4096,8192,800,6000])
    expect(limits[4]+estimateRequestTokens(messages)).toBeLessThan(4096)
    expect(limits[4]).toBeGreaterThan(2048)
  })
  it('uses declared lower runtime context once and never crosses credential identity',async()=>{
    const c=cfg('reported-cap')
    beginChatModelCatalog(c)([{id:c.chatModel,context_window:32768}])
    const provider=new OpenAICompatibleProvider(c),send=mock(provider)
    send.mockResolvedValueOnce(new Response(JSON.stringify({error:{code:'context_length_exceeded',context_window:4096}}),{status:400}))
    send.mockImplementation(async()=>success())
    const history:ModelMessage[]=[{role:'user',content:'旧'.repeat(4500)},{role:'assistant',content:'旧回答'},...messages]
    const answer=await streamChatResponse({messages:history,client:provider,streamEnabled:false,isCancelled:()=>false,onUpdate:vi.fn()})
    expect(answer.content).toBe('synthetic answer')
    expect(send).toHaveBeenCalledTimes(2)
    const request=JSON.parse(send.mock.calls[1][1].body)
    expect(request.messages).toEqual(messages)
    expect(estimateRequestTokens(request.messages)+request.max_tokens).toBeLessThan(4096)
    expect(provider.contextWindow).toBe(4096)
    expect(new OpenAICompatibleProvider({...c,credentialVersion:2}).contextWindow).not.toBe(4096)
  })
  it('retries a changed reasoning allowance, but not an identical request',async()=>{
    const make=(id:string)=>{
      const c=cfg(id)
      beginChatModelCatalog(c)([{id:c.chatModel,context_window:16384}])
      const client=new OpenAICompatibleProvider(c),send=mock(client)
      send.mockResolvedValueOnce(new Response(JSON.stringify({error:{code:'context_length_exceeded',context_window:6000}}),{status:400}))
      send.mockImplementation(async()=>success())
      return {client,send}
    }
    const common={messages,streamEnabled:false,isCancelled:()=>false,onUpdate:vi.fn()}
    const deep=make('retry-deep')
    await streamChatResponse({...common,client:deep.client,reasoningMode:'on'})
    expect(deep.send).toHaveBeenCalledTimes(2)
    expect(JSON.parse(deep.send.mock.calls[1][1].body).max_tokens).toBeLessThan(6000)
    const ordinary=make('retry-ordinary')
    await expect(streamChatResponse({...common,client:ordinary.client,reasoningMode:'off'})).rejects.toThrow()
    expect(ordinary.send).toHaveBeenCalledTimes(1)
  })

  it('shrinks only the retry transport budget when the server confirms the same model window',async()=>{
    const c=cfg('temporary-wire-reduction')
    beginChatModelCatalog(c)([{id:c.chatModel,context_window:32768}])
    const client=new OpenAICompatibleProvider(c),send=mock(client)
    const material:ModelMessage[]=[{role:'user',content:'材'.repeat(10000)}]
    send.mockResolvedValueOnce(new Response(JSON.stringify({error:{code:'context_length_exceeded',context_window:32768}}),{status:400}))
    send.mockImplementation(async()=>success())
    await streamChatResponse({messages:material,client,reasoningMode:'on',streamEnabled:false,onUpdate:vi.fn(),isCancelled:()=>false})
    const sent=send.mock.calls.map(call=>JSON.parse(call[1].body))
    expect(sent[0].max_tokens).toBe(8192)
    expect(sent[1].max_tokens).toBeLessThan(8192)
    expect(sent[1].max_tokens+estimateRequestTokens(material)).toBeLessThan(16384)
    expect(client.contextWindow).toBe(32768)
    await client.chat({messages,reasoningMode:'on'})
    expect(JSON.parse(send.mock.calls[2][1].body).max_tokens).toBe(8192)
  })
  it('cannot replay a partially streamed response or downgrade for length',async()=>{
    const c=cfg('partial-output')
    beginChatModelCatalog(c)([{id:c.chatModel,context_window:16384}])
    const provider=new OpenAICompatibleProvider(c),send=mock(provider)
    const data=(value:unknown)=>'data: '+JSON.stringify(value)+'\n\n'
    send.mockImplementationOnce(async()=>new Response(data({choices:[{delta:{content:'partial'}}]})+data({error:{code:'context_length_exceeded'}})))
    const show=vi.fn()
    await expect(streamChatResponse({messages,client:provider,streamEnabled:true,isCancelled:()=>false,onUpdate:show})).rejects.toThrow()
    expect(show).toHaveBeenLastCalledWith('partial')
    expect(send).toHaveBeenCalledTimes(1)
    expect(provider.contextWindow).toBe(16384)
    send.mockImplementationOnce(async()=>new Response(data({choices:[{delta:{content:'truncated'},finish_reason:'length'}]})))
    const result=await streamChatResponse({messages,client:provider,streamEnabled:true,isCancelled:()=>false,onUpdate:show})
    expect(result.incomplete).toBe(true)
    expect(provider.contextWindow).toBe(16384)
  })
  it('validates structured context error fields and ignores unrelated or output-only limits',()=>{
    const error=(code:string,extra:object={},status=400)=>new AiError(JSON.stringify({error:{code,...extra}}),'API_ERROR',status)
    expect(getModelContextOverflowWindow(error('context_length_exceeded',{context_window:12345}))).toBe(12345)
    expect(getModelContextOverflowWindow(error('context_length_exceeded',{message:'maximum context length is 8192 tokens; requested 100000'}))).toBe(8192)
    expect(getModelContextOverflowWindow(error('context_length_exceeded',{max_tokens:2048}))).toBeUndefined()
    expect(isModelContextOverflowError(error('context_length_exceeded',{},429))).toBe(false)
    expect(isModelContextOverflowError(error('rate_limit',{message:'context length exceeded'}))).toBe(false)
    expect(isModelContextOverflowError(error('content_filter',{message:'context length exceeded'}))).toBe(false)
  })
})
