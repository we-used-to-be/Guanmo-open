import { describe,it,expect,vi } from 'vitest'
import { DEFAULT_AI_CONFIG,type ChatRequest } from '@/services/ai/types'
import { OpenAICompatibleProvider } from '@/services/ai/providers/openaiCompatible'
vi.mock('@/hooks/useTauri',async original=>({...await original<typeof import('@/hooks/useTauri')>(),isTauri:()=>true}))
const req:ChatRequest={messages:[{role:'user',content:'fixture'}],maxTokens:700,reasoningMode:'off'}
const success=()=>new Response(JSON.stringify({id:'fixture',choices:[{message:{content:'ok'},finish_reason:'stop'}]}))
const streamed=()=>new Response('data: '+JSON.stringify({choices:[{delta:{content:'ok'},finish_reason:'stop'}]})+'\n\n')
function fixture(baseUrl='https://api.openai.com/v1',chatModel='o3',independent=false){
  const client=new OpenAICompatibleProvider({...DEFAULT_AI_CONFIG,provider:'openai',baseUrl,chatModel},'chat',independent)
  const send=vi.spyOn(client as unknown as {fetch:(op:string,init:{body:string})=>Promise<Response>},'fetch')
  const body=(i=0)=>JSON.parse(send.mock.calls[i][1].body)
  return {client,send,body}
}
describe('model-specific output parameter contract',()=>{
  it.each([false,true])('official o3 uses exactly max_completion_tokens and no unsupported sampling in all paths (stream=%s)',async stream=>{
    for(const reasoningMode of [undefined,'off','on'] as const){
      const {client,send,body}=fixture()
      send.mockImplementation(async()=>stream?streamed():success())
      if(stream) for await (const _ of client.streamChat({...req,reasoningMode})){/* consume */}
      else await client.chat({...req,reasoningMode})
      expect(body()).toMatchObject({model:'o3',max_completion_tokens:700})
      expect(body()).not.toHaveProperty('max_tokens')
      expect(body()).not.toHaveProperty('temperature')
      expect(body()).not.toHaveProperty('top_p')
      if(reasoningMode==='on')expect(body().reasoning_effort).toBe('medium')
      expect(body().reasoning_effort).not.toBe('none')
    }
  })
  it('uses same parameter for validation fallback and strict review; does not infer official sampling from proxy ID',async()=>{
    const {client,send,body}=fixture()
    send.mockResolvedValueOnce(new Response('no model list',{status:404})).mockImplementation(async()=>success())
    expect(await client.validateConfig()).toEqual({ok:true})
    expect(body(1)).toMatchObject({max_completion_tokens:5})
    expect(body(1)).not.toHaveProperty('max_tokens')
    await client.chat({...req,strictReviewTransport:true})
    expect(body(2)).toMatchObject({max_completion_tokens:700})
    const proxy=fixture('https://relay.invalid/v1')
    proxy.send.mockImplementation(async()=>success())
    await proxy.client.chat(req)
    expect(proxy.body()).toMatchObject({max_tokens:700,temperature:DEFAULT_AI_CONFIG.temperature,top_p:DEFAULT_AI_CONFIG.topP})
    expect(proxy.body()).not.toHaveProperty('max_completion_tokens')
    const routing=fixture('https://api.openai.com/v1','o3',true)
    routing.send.mockImplementation(async()=>success())
    await routing.client.chat({...req,maxTokens:96})
    expect(routing.body()).toMatchObject({max_completion_tokens:96})
  })
  it.each([false,true])('explicit unsupported output parameter stops rather than probing a relay (stream=%s)',async stream=>{
    const {client,send,body}=fixture('https://relay.invalid/v1')
    send.mockResolvedValueOnce(new Response(JSON.stringify({error:{code:'unsupported_parameter',param:'max_tokens'}}),{status:400}))
      .mockImplementation(async()=>stream?streamed():success())
    await expect(stream?client.streamChat(req)[Symbol.asyncIterator]().next():client.chat(req)).rejects.toThrow()
    expect(send).toHaveBeenCalledTimes(1)
    expect(body()).toMatchObject({max_tokens:700})
    expect(body()).not.toHaveProperty('max_completion_tokens')
  })

  it('Luna native tools require none; final thinking preserves bound and removes sampling',async()=>{
    const {client,send,body}=fixture('https://api.openai.com/v1','gpt-6-luna')
    send.mockImplementation(async()=>success())
    const tools=[{type:'function' as const,function:{name:'fixture_read',description:'fixture',parameters:{type:'object',properties:{},required:[]}}}]
    await client.chat({...req,reasoningMode:'on',tools})
    expect(body()).toMatchObject({reasoning_effort:'none',max_completion_tokens:700,tools})
    await client.chat({...req,reasoningMode:'on'})
    expect(body(1)).toMatchObject({reasoning_effort:'medium',max_completion_tokens:700})
    expect(body(1)).not.toHaveProperty('temperature')
    expect(body(1)).not.toHaveProperty('top_p')
    await client.chat({...req,reasoningMode:'off'})
    expect(body(2)).toMatchObject({reasoning_effort:'none'})
  })
  it('existing reasoning compatibility only retries an explicit rejection, unless blocked by side-effect guard',async()=>{
    for(const allowed of [true,false]){
      const {client,send,body}=fixture()
      send.mockResolvedValueOnce(new Response(JSON.stringify({error:{code:'unsupported_parameter',param:'reasoning_effort'}}),{status:400})).mockImplementation(async()=>success())
      const pending=client.chat({...req,reasoningMode:'on',allowParameterRetry:allowed})
      if(allowed){
        await expect(pending).resolves.toMatchObject({content:'ok'})
        expect(body(1)).toMatchObject({max_completion_tokens:700})
        expect(body(1)).not.toHaveProperty('reasoning_effort')
      }else await expect(pending).rejects.toThrow()
      expect(send).toHaveBeenCalledTimes(allowed?2:1)
    }
  })
  it.each([400,401,429,500])('does not probe compatibility for unrelated errors (status=%s)',async status=>{
    const {client,send}=fixture('https://relay.invalid/v1')
    send.mockImplementation(async()=>new Response(JSON.stringify({error:{code:'unknown_error',param:'max_tokens'}}),{status}))
    await expect(client.chat({...req,reasoningMode:'on'})).rejects.toThrow()
    expect(send).toHaveBeenCalledTimes(1)
  })
  it('preserves embedding, batch order, usage and transport errors in the shared request helper',async()=>{
    const client=new OpenAICompatibleProvider({...DEFAULT_AI_CONFIG,baseUrl:'https://fixture.invalid/v1',embedding:{...DEFAULT_AI_CONFIG.embedding,embeddingModel:'fixture-embed'}},'embedding')
    const send=vi.spyOn(client as unknown as {fetch:(op:string,init:{body:string})=>Promise<Response>},'fetch')
    send.mockResolvedValueOnce(new Response(JSON.stringify({data:[{index:0,embedding:[1,2]}],usage:{total_tokens:9}})))
    await expect(client.embedding('fixture')).resolves.toEqual({embedding:[1,2],usage:{totalTokens:9}})
    expect(send.mock.calls[0][0]).toBe('embedding')
    expect(JSON.parse(send.mock.calls[0][1].body)).toEqual({model:'fixture-embed',input:'fixture'})
    send.mockResolvedValueOnce(new Response(JSON.stringify({data:[{index:1,embedding:[3]},{index:0,embedding:[2]}]})))
    await expect(client.batchEmbedding(['a','b'])).resolves.toEqual([[2],[3]])
    expect(JSON.parse(send.mock.calls[1][1].body)).toEqual({model:'fixture-embed',input:['a','b']})
    await expect(client.batchEmbedding([])).resolves.toEqual([])
    expect(send).toHaveBeenCalledTimes(2)
    send.mockResolvedValueOnce(new Response('',{status:401}))
    await expect(client.embedding('fixture')).rejects.toMatchObject({code:'AUTH_ERROR'})
    send.mockResolvedValueOnce(new Response('not json'))
    await expect(client.batchEmbedding(['fixture'])).rejects.toMatchObject({code:'NETWORK_ERROR'})
  })
})
