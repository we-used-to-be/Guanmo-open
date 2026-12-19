import {describe,it,expect,vi} from 'vitest'
import {DEFAULT_AI_CONFIG,type ChatRequest} from '../../src/services/ai/types'
import {OpenAICompatibleProvider} from '../../src/services/ai/providers/openaiCompatible'
import {getDailyReviewError} from '../../src/services/dailyReview/runner'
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
  transport.mockResolvedValueOnce(new Response('bad parameter',{status:422})).mockResolvedValueOnce(new Response(JSON.stringify({choices:[{message:{content:'text'},finish_reason:'stop'}]})))
  expect((await provider.chat(req)).content).toBe('text')
  expect(req.onReasoningUnavailable).toHaveBeenCalledWith('fallback')
  expect(transport).toHaveBeenCalledTimes(2)
 })
 it('does not claim ordinary-mode success on failed fallback',async()=>{
  const {provider,transport}=setup(),req=request()
  transport.mockResolvedValueOnce(new Response('bad parameter',{status:400})).mockResolvedValueOnce(new Response('down',{status:503}))
  await expect(provider.chat(req)).rejects.toThrow()
  expect(req.onReasoningUnavailable).not.toHaveBeenCalled()
 })
 it('returns only safe diagnostic strings to UI (not server-controlled detail)',()=>{
  expect(getDailyReviewError(new Error('私密内容已被网关回显'))).not.toContain('私密')
 })
})
