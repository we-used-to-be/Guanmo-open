import {describe,it,expect,vi} from 'vitest'
import type {ChatRequest} from '../../src/services/ai/types'
import {estimateModelTokens} from '../../src/services/ai/contextBudget'
import {
  fitReviewSupplements,runDailyReview,type ReviewBudgetOptions,type ReviewMaterial,type ReviewRuntime,
} from '../../src/services/dailyReview/runner'

const options:ReviewBudgetOptions=Object.freeze({date:'2026-12-19',mode:'exam',length:'short',deep:true,extra:'保留公式和解释'})
const sample='## 回忆\nQ1. 为什么？\n\n## 核心知识\n根据 [S1]。\n\n## 参考答案\nQ1. 依据所选材料。'
const fixture = (id:string,text='补读：选中的完整节。'):ReviewMaterial=>Object.freeze({id,title:'已选节',kind:'document',text})
const originals = Object.freeze([
  Object.freeze({id:'original-user',sourceMessageId:'source-id-1',sessionId:'s',speaker:'user' as const,kind:'chat',title:'提问',text:'原始问题',createdAt:1}),
  Object.freeze({id:'original-answer',sourceMessageId:'source-id-2',sessionId:'s',speaker:'assistant' as const,kind:'chat',title:'解释',text:'原始答复',createdAt:2}),
])
function runtime(window=8192) {
  const chat=vi.fn(async(req:ChatRequest)=>{
    const message=JSON.parse(req.messages[1].content)
    const content=Array.isArray(message)
      ? JSON.stringify(message.map((m:{key:string})=>({key:m.key,text:'保留的证据'})))
      : sample
    return {id:'fixture',role:'assistant' as const,content}
  })
  const streamChat=vi.fn(async function*(){yield {content:sample,done:true}})
  const client:ReviewRuntime={client:{chat,streamChat},window,stream:false}
  return {client,chat,streamChat}
}
const execute=(materials:readonly ReviewMaterial[],rt:ReviewRuntime)=>runDailyReview({...options,materials,signal:new AbortController().signal,onUpdate:vi.fn()},rt)
const payload=(req:ChatRequest)=>JSON.parse(req.messages[1].content)
const size=(req:ChatRequest)=>req.messages.reduce((v,m)=>v+8+estimateModelTokens(m.content),128)
// Short deep-thinking reviews reserve 2,200 output tokens plus 3,000 for reasoning.
const limit=(window:number)=>window-Math.min(Math.floor(window*.4),5200)-Math.max(128,Math.ceil(window*.07))

describe('Daily Review supplement request budget',()=>{
  it('preflight sends nothing, and the approved bounded additions preserve every original on the actual request',async()=>{
    const rt=runtime()
    const additions=Object.freeze([fixture('one',String.raw`卷积核 $K[x,y]$，双斜线 \\ 原样保留。`),fixture('two','同章多通道🌱')])
    const before=await execute(originals,rt.client)
    expect(before).toContain('参考答案')
    const baseline=payload(rt.chat.mock.calls[0][0])
    const approved=fitReviewSupplements(originals,additions,options,rt.client.window)
    expect(rt.chat).toHaveBeenCalledTimes(1)
    expect(rt.streamChat).not.toHaveBeenCalled()
    expect(approved).toEqual({included:additions,omitted:0})
    expect(approved.included[0]).not.toBe(additions[0])
    await execute([...originals,...approved.included],rt.client)
    expect(rt.chat).toHaveBeenCalledTimes(2)
    const req=rt.chat.mock.calls[1][0], data=payload(req)
    expect(data.materialStage).toBe('selected')
    expect(data.materials.slice(0,originals.length)).toEqual(baseline.materials)
    expect(data.materials.slice(originals.length).map((m:{text:string})=>m.text)).toEqual(additions.map(m=>m.text))
    expect(req.tools).toBeUndefined()
  })
  it('uses the output reserve and real JSON expansion including integer source keys, not raw text estimates',async()=>{
    const r=runtime()
    const base = Array.from({length:9},(_,i)=>fixture('base-'+i,'章节 '+i))
    const raw=Array.from({length:650},()=>String.fromCharCode(92)).join('')
    expect(estimateModelTokens(raw)).toBeLessThan(Math.floor(limit(r.client.window)*.1))
    const findEdge=(available: number) => {
      for(let n=available;n>0;n--){
        const part=fixture('edge','宽'.repeat(n))
        if(fitReviewSupplements(base,[part],options,r.client.window).included.length)return n
      }
      throw Error('No fitting fixture')
    }
    const maximum = findEdge(Math.floor(limit(r.client.window)*.1))
    expect(fitReviewSupplements(base,[fixture('edge','宽'.repeat(maximum+1))],options,r.client.window).included).toEqual([])
    const fit=fitReviewSupplements(base,[fixture('edge','宽'.repeat(maximum))],options,r.client.window)
    expect(fit.included[0].text.length).toBe(maximum)
    await execute(base,r.client)
    await execute([...base,...fit.included],r.client)
    const actual = r.chat.mock.calls[1][0]
    expect(payload(actual).materials[9]).toMatchObject({key:'S10',text:'宽'.repeat(maximum)})
    expect(size(actual)-size(r.chat.mock.calls[0][0])).toBe(Math.floor(limit(r.client.window)*.1))
    const over=fixture('escaped2',raw+raw.slice(0,300))
    expect(estimateModelTokens(over.text)).toBeLessThan(Math.floor(limit(r.client.window)*.1))
    expect(fitReviewSupplements(base,[over],options,r.client.window)).toEqual({included:[],omitted:1,reason:'supplement-budget'})
  })
  it('cannot trigger extra calls when the originals already need compaction or the local base is invalid',async()=>{
    const r=runtime(2800)
    const base=[fixture('long','教学参考资料。'.repeat(630))]
    const part=fixture('quiet')
    expect(fitReviewSupplements(base,[part],options,r.client.window))
      .toEqual({included:[],omitted:1,reason:'base-compaction'})
    expect(r.chat).not.toHaveBeenCalled()
    await execute(base,r.client)
    const requestChain=r.chat.mock.calls.map(([req])=>payload(req))
    expect(requestChain.length).toBeGreaterThan(1)
    expect(requestChain.at(-1).materialStage).toBe('compacted')
    expect(JSON.stringify(requestChain)).not.toContain(part.text)
    const broken=[fixture('same'),fixture('same','第二个相同ID')]
    expect(fitReviewSupplements(broken,[part],options,8192)).toEqual({included:[],omitted:1,reason:'base-invalid'})
    expect(fitReviewSupplements([fixture('huge','A'.repeat(4_000_001))],[part],options,8192).reason).toBe('base-invalid')
    await expect(execute(broken,r.client)).rejects.toThrow(/缺失或重复/)
  })
  it('obeys remaining single-request space and counts up to six whole parts without removing originals',async()=>{
    const r=runtime()
    await execute([fixture('one','甲')],r.client)
    const remaining=50
    const base=[fixture('one','甲'.repeat(1+limit(r.client.window)-size(r.chat.mock.calls[0][0])-remaining))]
    const huge=fixture('big','乙'.repeat(remaining+1)), small=fixture('small','丙')
    expect(fitReviewSupplements(base,[huge,small],options,r.client.window))
      .toMatchObject({included:[small],omitted:1,reason:'supplement-budget'})
    const many=Array.from({length:8},(_,i)=>fixture('p'+i,'补 '+(i+1)))
    expect(fitReviewSupplements(originals,many,options,64_000))
      .toMatchObject({included:many.slice(0,6),omitted:2,reason:'supplement-budget'})
    expect(fitReviewSupplements(originals,[fixture('huge','章'.repeat(1501))],options,64_000))
      .toEqual({included:[],omitted:1,reason:'supplement-budget'})
  })
  it('skips duplicate IDs and disguised chat associations without mutating originals or candidates',()=>{
    const duplicate=fixture('original-user','不得替换原始选择')
    const disguised={...fixture('alias'),sourceMessageId:'source-id-1'}
    const part=fixture('good')
    const fit=fitReviewSupplements(originals,Object.freeze([duplicate,disguised,part]),options,8192)
    expect(fit).toMatchObject({included:[part],omitted:2,reason:'invalid-supplement'})
    expect(originals[0].text).toBe('原始问题')
    expect(duplicate.text).toBe('不得替换原始选择')
  })
})
