import {describe,it,expect,vi} from 'vitest'
import {DEFAULT_AI_CONFIG,type ChatRequest} from '../../src/services/ai/types'
import {OpenAICompatibleProvider} from '../../src/services/ai/providers/openaiCompatible'
import {getDailyReviewError,runDailyReview} from '../../src/services/dailyReview/runner'
const request = ():ChatRequest=>({messages:[{role:'user',content:'合成材料'}],reasoningMode:'on',onReasoningUnavailable:vi.fn()})
function setup() {
 const provider=new OpenAICompatibleProvider({...DEFAULT_AI_CONFIG,provider:'deepseek',chatModel:'deepseek-v4-pro'})
 // Controlled synthetic transport: actual public provider method/builder, no external request.
 const transport=vi.spyOn(provider as unknown as {fetch:()=>Promise<Response>},'fetch')
 return {provider,transport}
}
describe('daily review provider capabilities',()=>{
 it('pre-aborted nonstream and stream never touch transport',async()=>{
  const {provider,transport}=setup(), s=new AbortController();s.abort();const req={...request(),signal:s.signal}
  await expect(provider.chat(req)).rejects.toMatchObject({name:'AbortError'})
  await expect(provider.streamChat(req)[Symbol.asyncIterator]().next()).rejects.toMatchObject({name:'AbortError'})
  expect(transport).not.toHaveBeenCalled()
 })
 it('reports actual reasoning fallback only on successful retry',async()=>{
  const {provider,transport}=setup(), req=request()
  transport.mockResolvedValueOnce(new Response(JSON.stringify({error:{code:'unsupported_parameter',param:'thinking'}}),{status:422})).mockResolvedValueOnce(new Response(JSON.stringify({choices:[{message:{content:'text'},finish_reason:'stop'}]})))
  expect((await provider.chat(req)).content).toBe('text')
  expect(req.onReasoningUnavailable).toHaveBeenCalledWith('fallback')
  expect(transport).toHaveBeenCalledTimes(2)
 })
 it('never drops strict explicit off or resends a strict request with recovery disabled',async()=>{
  for(const stream of [false,true]){
   for(const req of [
    {...request(),strictReviewTransport:true,reasoningMode:'off' as const},
    {...request(),strictReviewTransport:true,reviewReasoningRetry:false},
   ]){
    const {provider,transport}=setup()
    transport.mockResolvedValueOnce(new Response(JSON.stringify({error:{code:'unsupported_parameter',param:'thinking'}}),{status:422}))
    await expect(stream?provider.streamChat(req)[Symbol.asyncIterator]().next():provider.chat(req)).rejects.toThrow()
    expect(transport).toHaveBeenCalledTimes(1)
    expect(req.onReasoningUnavailable).not.toHaveBeenCalled()
   }
  }
 })
 it('reads only numeric strict-stream usage when reported before termination; bare DONE is not verified',async()=>{
  const {provider,transport}=setup()
  const sse=(frames:unknown[])=>new Response(frames.map(v=>'data: '+(v==='[DONE]'?v:JSON.stringify(v))+String.fromCharCode(10,10)).join(''))
  transport.mockResolvedValueOnce(sse([
   {usage:{prompt_tokens:310,completion_tokens:2200,total_tokens:2510,notes:'PRIVATE_FIXTURE'}},
   {choices:[{delta:{content:''},finish_reason:'length'}]},'[DONE]',
  ]))
  const req={...request(),strictReviewTransport:true}
  const o={materials:[{id:'x',kind:'document',title:'题目',text:'示例'}],mode:'exam' as const,
   length:'short' as const,date:'2026-12-19',deep:false,signal:new AbortController().signal,onUpdate:vi.fn()}
  await expect(runDailyReview(o,{client:provider,stream:true,window:8192})).rejects.toThrow(/输入 310 \/ 输出 2200/)
  transport.mockResolvedValueOnce(sse([{choices:[{delta:{content:'部分正文'},finish_reason:null}]},'[DONE]']))
  const chunks=[]
  for await(const part of provider.streamChat(req))chunks.push(part)
  expect(chunks.at(-1)).toMatchObject({done:true,incomplete:true})
 })
 it('collects bounded usage after finish from the same request; only official strict DeepSeek sends the usage option',async()=>{
  for(const [baseUrl,strict,include] of [
   ['https://api.deepseek.com/v1',true,true],
   ['http://localhost:9265/v1',true,false],
   ['https://api.deepseek.com/v1',false,false],
  ] as const){
   const provider=new OpenAICompatibleProvider({...DEFAULT_AI_CONFIG,provider:'deepseek',chatModel:'deepseek-flash',baseUrl})
   const optsSpy=vi.spyOn(provider as unknown as {fetch:()=>Promise<Response>},'fetch')
   const encode=(value:unknown)=>new TextEncoder().encode('data: '+JSON.stringify(value)+String.fromCharCode(13,10,13,10))
   optsSpy.mockResolvedValueOnce(new Response(new ReadableStream({
    start(c){
     c.enqueue(encode({choices:[{delta:{content:'最后一段'},finish_reason:'length'}]}))
     setTimeout(()=>{
      c.enqueue(encode({choices:[],usage:{prompt_tokens:1729,completion_tokens:767,total_tokens:2496,notes:'SYNTHETIC_PRIVATE'}}))
      c.close()
     },5)
    },
   })))
   const chunks=[]
   for await(const part of provider.streamChat({...request(),strictReviewTransport:strict})) chunks.push(part)
   expect(chunks).toHaveLength(1)
   expect(chunks[0]).toMatchObject({content:'最后一段',done:true,incomplete:true,finishReason:'length'})
   if(strict)expect(chunks[0].usage).toEqual({promptTokens:1729,completionTokens:767,totalTokens:2496})
   else expect(chunks[0].usage).toBeUndefined()
   expect(optsSpy).toHaveBeenCalledTimes(1)
   const calls=optsSpy.mock.calls as unknown as [string,{body:string}][]
   const wire=JSON.parse(calls[0][1].body)
   if(include)expect(wire.stream_options).toEqual({include_usage:true})
   else expect(wire).not.toHaveProperty('stream_options')
   expect(JSON.stringify(chunks)).not.toContain('SYNTHETIC_PRIVATE')
  }
 })
 it('bounds the optional tail when the remote connection stays open',async()=>{
  const {provider,transport}=setup(),cancel=vi.fn()
  const finish=new TextEncoder().encode('data: {"choices":[{"delta":{"content":"完整正文"},"finish_reason":"stop"}]}'+String.fromCharCode(10,10))
  transport.mockResolvedValueOnce(new Response(new ReadableStream({start(c){c.enqueue(finish)},cancel})))
  const before=performance.now()
  const chunks=[]
  for await(const part of provider.streamChat({...request(),strictReviewTransport:true})) chunks.push(part)
  expect(performance.now()-before).toBeLessThan(1500)
  expect(chunks).toMatchObject([{content:'完整正文',done:true,finishReason:'stop'}])
  expect(cancel).toHaveBeenCalledOnce()
  expect(transport).toHaveBeenCalledOnce()
 })
 it('does not claim ordinary-mode success on failed fallback',async()=>{
  const {provider,transport}=setup(),req=request()
  transport.mockResolvedValueOnce(new Response('bad parameter',{status:400})).mockResolvedValueOnce(new Response('down',{status:503}))
  await expect(provider.chat(req)).rejects.toThrow()
  expect(req.onReasoningUnavailable).not.toHaveBeenCalled()
 })
 it.each(['chat','streamChat'] as const)('strict %s retries only a structured rejection of the field actually sent',async(method)=>{
  const invoke=async(p:OpenAICompatibleProvider,q:ChatRequest)=>{
   if(method==='chat')return p.chat(q)
   for await(const _ of p.streamChat(q)){ /* drain */ }
  }
  for(const body of [{error:{code:'content_filter',message:'bad thinking parameter'}},{error:{code:'context_length_exceeded'}},{error:{code:'unknown_parameter',param:'other'}}]){
   const {provider,transport}=setup()
   transport.mockResolvedValueOnce(new Response(JSON.stringify(body),{status:400}))
   await expect(invoke(provider,{...request(),strictReviewTransport:true})).rejects.toMatchObject({statusCode:400})
   expect(transport).toHaveBeenCalledTimes(1)
  }
  const {provider,transport}=setup()
  transport.mockResolvedValueOnce(new Response(JSON.stringify({error:{code:'unsupported_parameter',param:'thinking'}}),{status:422})).mockResolvedValueOnce(new Response('retry failed',{status:429}))
  await expect(invoke(provider,{...request(),strictReviewTransport:true})).rejects.toMatchObject({statusCode:429})
  expect(transport).toHaveBeenCalledTimes(2)
 })
 it('strict non-stream detects missing terminal status; does not send the local policy flag',async()=>{
  const {provider,transport}=setup()
  transport.mockResolvedValueOnce(new Response(JSON.stringify({choices:[{message:{content:'partial'}}]})))
  expect((await provider.chat({...request(),strictReviewTransport:true})).incomplete).toBe(true)
  const calls=transport.mock.calls as unknown as Array<[string,{body:string}]>
  expect(JSON.parse(calls[0][1].body)).not.toHaveProperty('strictReviewTransport')
 })
 it('keeps UTF-8 and SSE record delimiters split across arbitrary network chunks',async()=>{
  const {provider,transport}=setup()
  const wire='data: {"choices":[{"delta":{"content":"首"}}]}\r\n\r\ndata: {"choices":[{"delta":{"content":"末"},"finish_reason":"length"}]}\r\n\r\ndata: [DONE]\r\n\r\n'
  const bytes=new TextEncoder().encode(wire)
  transport.mockResolvedValueOnce(new Response(new ReadableStream({start(c){for(const b of bytes)c.enqueue(Uint8Array.of(b));c.close()}})))
  const events=[]
  for await(const part of provider.streamChat({...request(),strictReviewTransport:true}))events.push(part)
  expect(events.map(e=>e.content).join('')).toBe('首末')
  expect(events.at(-1)).toMatchObject({done:true,incomplete:true,finishReason:'length'})
 })
 it('in-band stream filtering returns a safe terminal reason without echoing the server diagnostic',async()=>{
  const {provider,transport}=setup()
  transport.mockResolvedValueOnce(new Response('data: '+JSON.stringify({error:{code:'content_filter',message:'UNSELECTED_DIAGNOSTIC'}})+'\n\n'))
  const parts=[]
  for await(const part of provider.streamChat({...request(),strictReviewTransport:true}))parts.push(part)
  expect(parts).toEqual([{content:'',done:true,incomplete:true,finishReason:'content_filter'}])
 })
 it('in-band context errors are safe and typed before output; a started draft never restarts',async()=>{
  const {provider,transport}=setup()
  const bad='data: '+JSON.stringify({error:{code:'context_window_exceeded',message:'NOT_FOR_DISPLAY'}})+'\n\n'
  transport.mockResolvedValueOnce(new Response(bad))
  await expect(provider.streamChat({...request(),strictReviewTransport:true})[Symbol.asyncIterator]().next()).rejects.toMatchObject({code:'context_length_exceeded',message:'模型报告上下文超限'})
  transport.mockResolvedValueOnce(new Response('data: '+JSON.stringify({choices:[{delta:{content:'已收片段'}}]})+'\n\n'+bad))
  const onUpdate=vi.fn()
  await expect(runDailyReview({date:'2026-12-19',mode:'exam',length:'short',deep:false,materials:[{id:'a',kind:'paste',title:'合成',text:'仅本地夹具'}],onUpdate,signal:new AbortController().signal},{client:provider,window:8192,stream:true})).rejects.toThrow(/中断/)
  expect(transport).toHaveBeenCalledTimes(2)
  expect(onUpdate.mock.calls.at(-1)?.[0]).toContain('已收片段')
  expect(JSON.stringify(onUpdate.mock.calls)).not.toContain('NOT_FOR_DISPLAY')
 })
 it('Web review sanitizes errors to enum and parameter only, retains normal chat default, retries safe fallback',async()=>{
  vi.stubEnv('MODE','web')
  const {useSettingsStore}=await import('../../src/stores/settingsStore')
  const {requestWebChatResponse}=await import('../../src/web/webAiClient')
  const previous=useSettingsStore.getState().ai
  const baseUrl='http://localhost:9265/v1'
  const cfg={...DEFAULT_AI_CONFIG,protocol:'openai-chat' as const,provider:'deepseek' as const,baseUrl,chatModel:'deepseek-v4-pro',apiKey:''}
  useSettingsStore.setState({ai:cfg})
  const fetchMock=vi.fn();vi.stubGlobal('fetch',fetchMock)
  const reject=(extra:object)=>new Response(JSON.stringify({error:{message:'SYNTHETIC_PRIVATE',...extra}}),{status:422})
  try {
   for(const [raw,expected] of [
    [{code:'content_policy_violation'},{code:'content_filter'}],
    [{code:'unsupported_parameter',param:'thinking.private'},{code:'unsupported_parameter',param:'thinking'}],
    [{code:'unsupported_parameter',param:'SYNTHETIC_PRIVATE'},{message:'API 请求失败'}],
   ]) {
    fetchMock.mockResolvedValueOnce(reject(raw))
    expect(await (await requestWebChatResponse(baseUrl,{strictReviewTransport:true,body:'{}'})).json()).toEqual({error:expected})
   }
   fetchMock.mockResolvedValueOnce(reject({code:'content_filter'}))
   expect(await (await requestWebChatResponse(baseUrl,{body:'{}'})).json()).toEqual({error:{message:'API 请求失败'}})
   fetchMock.mockResolvedValueOnce(reject({code:'unsupported_parameter',param:'thinking'})).mockResolvedValueOnce(new Response(JSON.stringify({choices:[{message:{content:'ok'},finish_reason:'stop'}]})))
   const q={...request(),strictReviewTransport:true}
   expect((await new OpenAICompatibleProvider(cfg).chat(q)).content).toBe('ok')
   expect(q.onReasoningUnavailable).toHaveBeenCalledWith('fallback')
   const requests=fetchMock.mock.calls.slice(-2).map(r=>JSON.parse(r[1].body))
   expect(requests[0].thinking).toBeDefined();expect(requests[1].thinking).toBeUndefined()
   expect(JSON.stringify(requests)).not.toContain('SYNTHETIC_PRIVATE')
  } finally {useSettingsStore.setState({ai:previous});vi.unstubAllGlobals();vi.unstubAllEnvs()}
 })
 it('returns only safe diagnostic strings to UI (not server-controlled detail)',()=>{
  expect(getDailyReviewError(new Error('私密内容已被网关回显'))).not.toContain('私密')
 })
})
