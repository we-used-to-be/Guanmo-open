import { webcrypto } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { estimateModelTokens } from '../../src/services/ai/contextBudget'
import { DEFAULT_AI_CONFIG, type ChatRequest, type ChatResponse } from '../../src/services/ai/types'
import { origins, type Evidence } from '../../src/services/dailyReview/context'
import { bindReviewDocument } from '../../src/services/dailyReview/documentLinks'
import { bindReviewMarkProof } from '../../src/services/dailyReview/collector'
import { ReviewSummaryCache, reviewBatchDigest, reviewCacheRecipient, reviewSelectionDigest } from '../../src/services/dailyReview/summaryCache'
import { runDailyReview, type ReviewRun, type ReviewRuntime } from '../../src/services/dailyReview/runner'

const success=(content:string):ChatResponse=>({id:'fixture',role:'assistant',content,finishReason:'stop'})
const final='## 核心知识\n### 光路\n先确定材料，再验证结论。'
const options=():ReviewRun=>({date:'2026-12-25',mode:'exam',length:'standard',deep:true,
  materials:[{id:'D1:1',kind:'document',title:'第一章',text:Array.from({length:1200},(_,i)=>'核对第'+i+'次光路、记录。').join('')}],
  signal:new AbortController().signal,onUpdate:vi.fn()})
const extract=(r:ChatRequest)=>Array.isArray(JSON.parse(r.messages[1].content))
const gate=<T,>()=>{let resolve!:(v:T)=>void;const promise=new Promise<T>(r=>{resolve=r});return {promise,resolve}}
function fixture(reply?:(req:ChatRequest,n:number)=>ChatResponse|Promise<ChatResponse>){
  const cache=new ReviewSummaryCache(),calls:ChatRequest[]=[]
  const rt:ReviewRuntime={window:8192,stream:false,canDisableReasoning:true,
    summaryReuse:{cache,recipient:reviewCacheRecipient({...DEFAULT_AI_CONFIG,credentialVersion:1})},
    client:{chat:async req=>{calls.push(req);return reply?reply(req,calls.length):success(extract(req)?'光路摘要':final+' 第'+calls.length+'次')},streamChat:vi.fn()}}
  return {rt,calls,cache}
}
beforeEach(()=>{vi.stubGlobal('crypto',webcrypto)})
afterEach(()=>{vi.useRealTimers();vi.unstubAllGlobals()})
describe('session-only extraction reuse',()=>{
  it('changes final writing instructions without invalidating the same summary',async()=>{
    const {rt,calls,cache}=fixture(),o=options()
    const first=await runDailyReview(o,rt),used=calls.length
    expect(used).toBeGreaterThan(1)
    const second=await runDailyReview({...o,extra:'请把例题写得更简洁。'},rt)
    expect(calls.slice(used)).toHaveLength(1)
    expect(calls[used].messages[1].content).toContain('请把例题写得更简洁。')
    expect(second).not.toBe(first)
    cache.clear()
  })
  it('retains complete batches on final failure but always regenerates the final',async()=>{
    let fail=true
    const {rt,calls,cache}=fixture(req=>{
      if(extract(req))return success('摘要')
      if(fail)throw new Error('network')
      return success(final)
    }),o=options()
    await expect(runDailyReview(o,rt)).rejects.toThrow()
    const used=calls.length;fail=false
    await expect(runDailyReview(o,rt)).resolves.toContain('验证结论')
    expect(calls.slice(used).map(extract)).toEqual([false])
    cache.clear()
  })
  it('does not reuse between exam and daily extraction prompts; if only final output length changes the actual batch plan controls reuse',async()=>{
    const {rt,calls,cache}=fixture(),o=options()
    await runDailyReview(o,rt)
    const before=calls.length
    await runDailyReview({...o,mode:'daily'},rt)
    expect(calls.slice(before).filter(extract).length).toBeGreaterThan(0)
    const capped={...rt,maxOutputTokens:1000}
    await runDailyReview({...o,length:'short'},capped)
    const n=calls.length
    await runDailyReview({...o,length:'standard'},capped)
    expect(calls.slice(n)).toHaveLength(1)
    expect(calls[n].messages[0].content).toContain('800～1500')
    cache.clear()
  })
  it('stores only the completed recovery after a provider length response',async()=>{
    let once=true
    const {rt,calls,cache}=fixture(req=>{
      if(!extract(req))return success(final)
      if(once){once=false;return {...success('截断，不可使用'),incomplete:true,finishReason:'length'}}
      return success('完整的恢复摘要')
    }),o=options()
    await runDailyReview(o,rt)
    const before=calls.length
    expect(before).toBeGreaterThan(2)
    await runDailyReview(o,rt)
    expect(calls.slice(before)).toHaveLength(1)
    expect(calls[before].messages[1].content).not.toContain('截断，不可使用')
    expect(calls[before].messages[1].content).toContain('完整的恢复摘要')
    cache.clear()
  })
  it('does not cache a summary without an explicit complete stop marker',async()=>{
    const {rt,calls,cache}=fixture(req=>extract(req)?{...success('结束状态未知'),finishReason:undefined}:success(final)),o=options()
    await runDailyReview(o,rt)
    const used=calls.filter(extract).length
    await runDailyReview(o,rt)
    expect(calls.filter(extract)).toHaveLength(2*used)
    cache.clear()
  })
  it('retains successful batches but not cancelled or rejected partial ones',async()=>{
    const paused=gate<ChatResponse>(),entered=gate<boolean>()
    let n=0
    const {rt,calls,cache}=fixture(req=>{
      if(!extract(req))return success(final)
      if(++n===2){entered.resolve(true);return paused.promise}
      return success('有效摘要'+n)
    })
    const o=options(),ctrl=new AbortController(),previous=runDailyReview({...o,signal:ctrl.signal},rt)
    await entered.promise;ctrl.abort()
    await runDailyReview({...o,onUpdate:vi.fn()},rt)
    paused.resolve({...success('过期摘要'),finishReason:'length'})
    await expect(previous).rejects.toMatchObject({name:'AbortError'})
    expect(o.onUpdate).not.toHaveBeenCalled()
    const used=calls.length
    await runDailyReview(o,rt)
    expect(calls.slice(used)).toHaveLength(1)
    expect(calls[used].messages[1].content).not.toContain('过期摘要')
    const extractions=calls.filter(extract)
    expect(extractions.filter(r=>r.messages[1].content===extractions[0].messages[1].content)).toHaveLength(1)
    expect(extractions.filter(r=>r.messages[1].content===extractions[1].messages[1].content)).toHaveLength(2)
    cache.clear()
  })
  it('fences late successful replies even when the old transport ignores abort',async()=>{
    const paused=gate<ChatResponse>(),entered=gate<boolean>()
    const {rt,calls,cache}=fixture((req,n)=>{
      if(n===1){entered.resolve(true);return paused.promise}
      return success(extract(req)?'新一轮摘要':final)
    })
    const old=options(),pending=runDailyReview(old,rt)
    await entered.promise
    await runDailyReview({...old,onUpdate:vi.fn()},rt)
    paused.resolve(success('不得写入的旧资料'))
    await expect(pending).rejects.toMatchObject({name:'AbortError'})
    expect(old.onUpdate).not.toHaveBeenCalled()
    const n=calls.length
    await runDailyReview(old,rt)
    expect(calls.slice(n)).toHaveLength(1)
    expect(calls[n].messages[1].content).not.toContain('不得写入的旧资料')
    cache.clear()
  })
  it('cannot restore deselected sources or bypass supplement and recipient checks',async()=>{
    const {rt,calls,cache}=fixture(),o=options()
    const x=bindReviewDocument({id:'X',kind:'document',title:'旧选',text:'旧资料密闭样本'},'C:/附件/旧资料.md')
    const y={id:'Y',kind:'document',title:'新选',text:'新资料样本'}
    await runDailyReview({...o,materials:[...o.materials,x]},rt)
    const n=calls.length
    const result=await runDailyReview({...o,materials:[...o.materials,y]},rt)
    expect(calls.slice(n).some(extract)).toBe(true)
    expect(JSON.stringify(calls.slice(n))).not.toContain(x.text)
    expect(result).not.toContain('旧资料')
    const used=calls.length
    await expect(runDailyReview({...o,hasApprovedSupplements:true},rt)).rejects.toThrow()
    expect(calls).toHaveLength(used)
    await runDailyReview({...o,materials:[...o.materials,y]}, {...rt,summaryReuse:{cache,recipient:reviewCacheRecipient({...DEFAULT_AI_CONFIG,credentialVersion:2})}})
    expect(calls.slice(used).some(extract)).toBe(true)
    cache.clear()
  })

  it.each(['endpoint', 'model', 'web-binding', 'window', 'output-cap'] as const)(
    'reextracts the exact same selection after %s changes and reuses only the new identity',
    async change => {
      let fresh = false
      const { rt, calls, cache } = fixture(req => success(extract(req)
        ? fresh ? '新接收范围摘要' : '旧接收范围摘要'
        : final))
      const config = { ...DEFAULT_AI_CONFIG, credentialVersion: 1 }
      const binding = change === 'web-binding' ? {} : undefined
      const base = { ...rt, summaryReuse: { cache, recipient: reviewCacheRecipient(config, binding) } }
      const next: ReviewRuntime = {
        ...base,
        window: change === 'window' ? 7168 : base.window,
        maxOutputTokens: change === 'output-cap' ? 900 : base.maxOutputTokens,
        summaryReuse: { cache, recipient: reviewCacheRecipient({
          ...config,
          baseUrl: change === 'endpoint' ? 'https://other-fixture.invalid/v1' : config.baseUrl,
          chatModel: change === 'model' ? 'new-fixture-model' : config.chatModel,
        }, change === 'web-binding' ? {} : binding) },
      }
      const selection = options()
      const run = () => ({ ...selection, signal: new AbortController().signal, onUpdate: vi.fn() })
      try {
        await runDailyReview(run(), base)
        expect(calls.filter(extract).length).toBeGreaterThan(0)
        const old = calls.length
        await runDailyReview(run(), base)
        expect(calls.slice(old).map(extract)).toEqual([false])
        expect(calls[old].messages[1].content).toContain('旧接收范围摘要')

        fresh = true
        const changed = calls.length
        await runDailyReview(run(), next)
        const requests = calls.slice(changed)
        expect(requests.some(extract)).toBe(true)
        expect(requests.at(-1)?.messages[1].content).toContain('新接收范围摘要')
        expect(JSON.stringify(requests)).not.toContain('旧接收范围摘要')
        for (const r of requests) {
          const input = r.messages.reduce((n, m) => n + 8 + estimateModelTokens(m.content), 128)
          expect(r.maxTokens).toBeGreaterThan(0)
          expect(input + r.maxTokens!).toBeLessThanOrEqual(next.window - 128)
          if (next.maxOutputTokens) expect(r.maxTokens!).toBeLessThanOrEqual(next.maxOutputTokens)
        }
        const warm = calls.length
        await runDailyReview(run(), next)
        expect(calls.slice(warm).map(extract)).toEqual([false])
        expect(calls[warm].messages[1].content).toBe(requests.at(-1)?.messages[1].content)
      } finally { cache.clear() }
    },
  )
  it('honors output caps during extraction, generation and continuation',async()=>{
    let finals=0
    const {rt,calls,cache}=fixture(req=>{
      if(extract(req))return success('保留资料')
      if(++finals%2===1)return {...success(final),finishReason:'length',incomplete:true}
      return success('\n补充说明。')
    })
    for(let i=0;i<2;i++)await runDailyReview(options(),{...rt,maxOutputTokens:900})
    expect(calls.some(extract)).toBe(true)
    expect(calls.every(req=>req.maxTokens!>0&&req.maxTokens!<=900)).toBe(true)
    expect(calls.filter(r=>!extract(r))).toHaveLength(4)
    cache.clear()
  })
  it('degrades safely without Web Crypto; directly fitting inputs never compress',async()=>{
    const {rt,calls,cache}=fixture(),o=options()
    vi.stubGlobal('crypto',{})
    await runDailyReview(o,rt)
    const n=calls.length
    await runDailyReview(o,rt)
    expect(calls.slice(n).some(extract)).toBe(true)
    const m=calls.length,small={...o,materials:[{...o.materials[0],text:'小样本'}]}
    await runDailyReview(small,rt);await runDailyReview(small,rt)
    expect(calls.slice(m).map(extract)).toEqual([false,false])
    cache.clear()
  })
})
describe('exact authorization, identity and bounds',()=>{
  it('hashes content, role, order, section, anchor, date, capacity, prompt and IDs',async()=>{
    const {rt,cache}=fixture(),reuse=rt.summaryReuse!
    const a={id:'q',kind:'chat',title:'提问',sessionId:'chat',sourceMessageId:'m',speaker:'user' as const,text:'A'}
    const b={id:'ch2',kind:'document',documentGroup:'chapter.1',title:'第二节',text:'B'}
    const params:[string,number,number,number]=['2026-12-25',8192,4096,32768]
    const original=await reviewSelectionDigest([a,b],reuse,...params)
    for(const rows of [[b,a],[a],[a,{...b,text:'b'}],[{...a,speaker:'assistant' as const},b],[{...a,parentMessageId:'new'},b],[a,{...b,id:'ch3'}],[a,bindReviewDocument({...b},'/other/file.md')],[a,{...b,kind:'artifact'}]]){
      expect(await reviewSelectionDigest(rows,reuse,...params)).not.toBe(original)
    }
    for(const variant of [['2026-12-24',8192,4096,32768],['2026-12-25',16384,4096,32768],['2026-12-25',8192,2048,32768],['2026-12-25',8192,4096,65536]] as typeof params[]){
      expect(await reviewSelectionDigest([a,b],reuse,...variant)).not.toBe(original)
    }
    const mark={id:'mk',kind:'highlight' as const,title:'标注',text:'原句'},proof=['doc','/a.md',0,4,'orig',4,'post',1,'note','snapshot',1]
    bindReviewMarkProof(mark,JSON.stringify(proof))
    const prior=await reviewSelectionDigest([mark],reuse,...params)
    bindReviewMarkProof(mark,JSON.stringify([...proof.slice(0,-1),2]))
    expect(await reviewSelectionDigest([mark],reuse,...params)).not.toBe(prior)
    const first=await reviewBatchDigest(original!,['v1'],['S1'],1024)
    expect(await reviewBatchDigest(original!,['v2'],['S1'],1024)).not.toBe(first)
    expect(await reviewBatchDigest(original!,['v1'],['S1'],2048)).not.toBe(first)
    expect(await reviewBatchDigest(original!,['v1'],['S2'],1024)).not.toBe(first)
    const config={...DEFAULT_AI_CONFIG,get apiKey(){throw new Error('must not access raw credentials')}}
    const aKey={},bKey={}
    expect(reviewCacheRecipient(config,aKey)).not.toEqual(reviewCacheRecipient(config,bKey))
    expect(reviewCacheRecipient(config,aKey)).toEqual(reviewCacheRecipient(config,aKey))
    cache.clear()
  })
  it('evicts on size/count/TTL, copies provenance and prevents late insertion after clear',()=>{
    vi.useFakeTimers()
    const cache=new ReviewSummaryCache(100,1500,1),lease=cache.begin()
    const rows:Evidence[]=[{key:'S1',source:'S1',kind:'document',text:'Note',[origins]:['S1','S2']}]
    const credits=new WeakMap([[rows[0],12]])
    cache.put(lease,'a',rows,credits);cache.get(lease,'a')![0].row[origins].pop()
    expect(cache.get(lease,'a')?.[0].row[origins]).toEqual(['S1','S2'])
    cache.put(lease,'b',rows,credits);expect(cache.get(lease,'a')).toBeUndefined()
    cache.put(lease,'huge',[{...rows[0],text:'x'.repeat(700)}],credits);expect(cache.get(lease,'huge')).toBeUndefined()
    vi.advanceTimersByTime(101);expect(cache.get(lease,'b')).toBeUndefined()
    cache.clear();cache.put(lease,'old',rows,credits)
    expect(cache.get(cache.begin(),'old')).toBeUndefined()
  })
})
