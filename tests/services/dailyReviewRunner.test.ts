import {compactedLimit,lowCompressionGain,promptCredit,summaryCredit} from '../../src/services/dailyReview/compression'
import {generationPrompt} from '../../src/services/dailyReview/prompt'
import {estimateModelTokens} from '../../src/services/ai/contextBudget'
import {clearAgentDiagnostics,useAgentDiagnosticsStore} from '../../src/services/devAgentDiagnostics'
import {describe,it,expect,vi} from 'vitest'
import {summaryUnits,origins,topic,freezeMaterials,parseCards,splitEvidence} from '../../src/services/dailyReview/context'
import {inertMarkdown,prepareReviewDraft,verifyReview} from '../../src/services/dailyReview/output'
import {getDailyReviewError,canDisableReviewReasoning,estimateReviewInput,runDailyReview,type ReviewRun,type ReviewRuntime} from '../../src/services/dailyReview/runner'
import {DEFAULT_AI_CONFIG,type ChatRequest} from '../../src/services/ai/types'
import {OpenAICompatibleProvider} from '../../src/services/ai/providers/openaiCompatible'
const valid='## 先试着回忆\nQ1 为什么？\n\n## 核心知识\n由资料 [S1] 可知。\n\n## 参考答案\nQ1 依据上述材料。'
const options=(): ReviewRun=>({materials:[{id:'private/session-id',title:'C:\\private\\CNN.md',kind:'document',text:'选中区：卷积'}],date:'2026-12-19',mode:'exam',length:'short',deep:true,signal:new AbortController().signal,onUpdate:vi.fn()})
const rt=(answer=valid):ReviewRuntime=>({window:8192,stream:false,client:{chat:vi.fn(async()=>({id:'',role:'assistant',content:answer})), streamChat:vi.fn(async function*(){yield {content:answer,done:true}})}})
describe('daily review: permission-closed model boundary',()=>{
 it.each(['','## 核心知识\n### 卷积\n','~~~md\n## 核心知识\n正文\n~~~\n','## 核心知识\nQ2. 为什么？\n'])('rejects missing or empty knowledge without retrying: %s',async section=>{
  const o=options(),r=rt(section+'## 主动回忆\nQ1. 何为卷积？\n## 参考答案\nQ1. 滑动乘加。')
  await expect(runDailyReview(o,r).catch(getDailyReviewError)).resolves.toMatch(/核心知识.*草稿/)
  expect(r.client.chat).toHaveBeenCalledTimes(1)
  expect(o.onUpdate).toHaveBeenCalled()
 })
 it.each(['daily','exam'] as const)('accepts a numbered knowledge section with topic notes in %s',async mode=>{
  const body='## 二、核心知识\n### 卷积\n- 滑动时共享权重。'
  expect(await runDailyReview({...options(),mode},rt(body))).toContain('滑动时共享权重')
  const system=generationPrompt({...options(),mode})
  for(const rule of ['核心知识必写','45%','篇幅紧先减题','一题一问','给全条件','不添参数'])expect(system).toContain(rule)
 })
 it.each(['Q1.','**Q1.**','**Q1**：'])('preserves bold answer starts after %s',async prefix=>{
  const result=await runDailyReview(options(),rt(valid.replace('Q1 依据上述材料。',prefix+' **步骤：** 先乘后加。')))
  expect(result).toContain('<details>')
  expect(result).toContain('**步骤：** 先乘后加。')
 })
 it('keeps an interrupted answer under its question without marking the draft complete',async()=>{
  const o=options(),r=rt()
  r.stream=true
  r.client.streamChat=async function*(){
    yield {content:'## 主动回忆\n**Q1.【简答】** 为什么？\n## 参考答案\n**Q1.** 未写完的解释',done:false}
  }
  await expect(runDailyReview(o,r)).rejects.toThrow()
  const draft=vi.mocked(o.onUpdate).mock.calls.at(-1)?.[0]
  expect(draft).toContain('<details>')
  expect(draft).toContain('未写完的解释')
  expect(draft).not.toContain('## 参考答案')
 })
 it.each(['daily','exam'] as const)('folds adjacent answers in %s and keeps formulas with their question',async mode=>{
  const system=generationPrompt({...options(),mode})
  expect(system).toContain('A1.')
  expect(system).not.toContain('末尾## 参考答案')
  const raw='## 主动回忆\n**Q1.【简答】** 如何计算？\n**A1.** 逐项相加。\n\n$$x+y$$\n\n## 核心知识\n求和。\n## 迁移应用\nQ2. 结果？\n\nA2. **步骤：** 代入。'
  const result=await runDailyReview({...options(),mode},rt(raw))
  expect(result.match(/<details>/g)).toHaveLength(2)
  expect(result).toMatch(/如何计算？\s*<details>[^]*逐项相加。[^]*\$\$x\+y\$\$\s*<\/details>\s*## 核心知识/)
  expect(result).toContain('**步骤：** 代入。')
  expect(result).not.toMatch(/A[12]\.|<details open/)
 })
 it('pairs an ordered legacy answer list by number',async()=>{
  const result=await runDailyReview(options(),rt('## 主动回忆\nQ1. 甲？\n\nQ2. 乙？\n## 核心知识\n示例。\n## 参考答案（含解析）\n1. 第一答。\n2. 第二答。'))
  expect(result).toMatch(/甲？\s*<details>[^]*第一答。[^]*<\/details>\s*Q2\. 乙？\s*<details>[^]*第二答。/)
  expect(result).not.toContain('## 参考答案')
 })
 it('keeps received legacy answers next to their questions when the last answer is missing',async()=>{
  const o=options()
  const raw='## 一、主动回忆\nQ1. 甲？\n## 二、核心知识\n求和。\n## 四、迁移应用\nQ2. 乙？\n\nQ3. 丙？\n## 参考答案\n**Q1.** 第一答。\n\n**Q2.** 输出为 $\\lfloor('
  await expect(runDailyReview(o,rt(raw))).rejects.toThrow(/缺少答案/)
  const draft=vi.mocked(o.onUpdate).mock.calls.at(-1)?.[0]
  expect(draft?.match(/<details>/g)).toHaveLength(2)
  expect(draft).toMatch(/甲？\s*<details>[^]*第一答。[^]*<\/details>\s*## 二/)
  expect(draft).toContain('输出为 $\\lfloor(')
  expect(draft).toMatch(/丙？\s*> 暂未收到本题参考答案/)
  expect(draft).not.toContain('## 参考答案')
 })
 it('keeps prose and applies layout even without matching exercises',async()=>{
  const body='## 核心知识\n\n'+'卷积的条件与步骤。'.repeat(24)
  const result=await runDailyReview(options(),rt(body))
  expect(result).toContain('步骤。\n\n卷积')
  expect(result).not.toContain('<details>')
 })
 it('does not create a title-only tab and offers an actionable retry',async()=>{
  const o=options()
  await expect(runDailyReview(o,rt('  ')).catch(getDailyReviewError)).resolves.toMatch(/没有收到回顾正文.*重新生成/)
  expect(o.onUpdate).not.toHaveBeenCalled()
 })
 it.each([true,false])('preflights 3765 available tokens with reasoning control %s',async canDisable=>{
  const o=options(),r=rt()
  o.length='standard'
  o.onStatus=vi.fn()
  r.canDisableReasoning=canDisable
  o.materials[0].text+='文'.repeat(3853-estimateReviewInput(o.materials,o,8192).tokens)
  await runDailyReview(o,r)
  expect(r.client.chat).toHaveBeenCalledTimes(1)
  expect(vi.mocked(r.client.chat).mock.calls[0][0]).toMatchObject({reasoningMode:canDisable?'off':'on',maxTokens:3765})
  expect(JSON.stringify(vi.mocked(o.onStatus!).mock.calls)).not.toMatch(/深度思考|普通模式|重试/)
  expect(o.deep).toBe(true)
 })
 it('uses actual adapter flags without adding requests: compaction off, room for final thinking',async()=>{
  const cfg={...DEFAULT_AI_CONFIG,provider:'deepseek' as const,chatModel:'deepseek-v4-pro'}
  const o=options(),seen:Record<string,unknown>[]=[]
  o.materials=[{...o.materials[0],text:'匿名学习资料。'.repeat(2400)}]
  o.onStatus=vi.fn()
  const client=new OpenAICompatibleProvider(cfg)
  vi.spyOn(client as unknown as {fetch:(route:string,init:{body:string})=>Promise<Response>},'fetch')
    .mockImplementation(async(_route,init)=>{
      const request=JSON.parse(init.body)
      seen.push(request)
      const batch=Array.isArray(JSON.parse(request.messages[1].content))
      return new Response(JSON.stringify({choices:[{message:{content:batch?'合成摘要':valid},finish_reason:'stop'}]}))
    })
  const preflight=estimateReviewInput(o.materials,o,8192)
  await runDailyReview(o,{client,window:8192,stream:false,canDisableReasoning:canDisableReviewReasoning(cfg)})
  expect(seen).toHaveLength(preflight.batchCount+1)
  expect(seen.slice(0,-1).map(req=>req.thinking)).toEqual(Array(preflight.batchCount).fill({type:'disabled'}))
  expect(seen.at(-1)?.thinking).toEqual({type:'enabled'})
  expect(JSON.stringify(vi.mocked(o.onStatus).mock.calls)).not.toMatch(/深度思考|普通模式/)
 })
 it.each(['explicit-off','unknown-default','compatible-fallback'] as const)('does not announce model mode findings in %s',async kind=>{
  const cfg={...DEFAULT_AI_CONFIG,provider:kind==='unknown-default'?'custom' as const:'deepseek' as const,chatModel:'deepseek-v4-pro'}
  const client=new OpenAICompatibleProvider(cfg),o=options(),seen:Record<string,unknown>[]=[]
  const status=vi.fn(), store=useAgentDiagnosticsStore.getState
  o.onStatus=status
  o.deep=kind!=='explicit-off'
  vi.spyOn(client as unknown as {fetch:(route:string,init:{body:string})=>Promise<Response>},'fetch')
    .mockImplementation(async(_route,init)=>{
      seen.push(JSON.parse(init.body))
      if(kind==='compatible-fallback'&&seen.length===1)return new Response(JSON.stringify({
        error:{code:'unsupported_parameter',param:'thinking',message:'匿名模型拒绝'}
      }),{status:422})
      return new Response(JSON.stringify({choices:[{message:{content:valid},finish_reason:'stop'}]}))
    })
  clearAgentDiagnostics();store().setEnabled(true)
  try {
    await runDailyReview(o,{client,window:8192,stream:false,canDisableReasoning:canDisableReviewReasoning(cfg)})
    expect(seen.map(req=>req.thinking)).toEqual(kind==='explicit-off'?[{type:'disabled'}]
      :kind==='unknown-default'?[undefined]:[{type:'enabled'},undefined])
    expect(JSON.stringify(status.mock.calls)).not.toMatch(/深度思考|普通模式|重试|模型默认/)
    const diagnostic=store().runs[0].spans.at(-1)?.metadata?.reasoningCapability
    expect(diagnostic).toBe(kind==='explicit-off'?undefined:kind==='unknown-default'?'unsupported':'fallback')
  } finally {store().setEnabled(false);clearAgentDiagnostics()}
 })
 it('uses one request, sends only visible text without IDs/paths/tools and no historical state',async()=>{
  const r=rt(),o=options(), extra={...o.materials[0],contextMeta:'NOT_CHOSEN',data:'HIDDEN'}
  const result=await runDailyReview({...o,materials:[extra]},r),chat=vi.mocked(r.client.chat)
  expect(chat).toHaveBeenCalledTimes(1)
  const req=chat.mock.calls[0][0];expect(req.tools).toBeUndefined();expect(req.messages.map(m=>m.role)).toEqual(['system','user'])
  expect(JSON.stringify(req.messages)).not.toMatch(/NOT_CHOSEN|HIDDEN|private|CNN\.md/)
  expect(result).not.toContain('CNN.md');expect(result).not.toContain('private')
 })
 it('offers optional viewer-safe learning formats on the actual request without requiring them',async()=>{
  const r=rt()
  const result=await runDailyReview(options(),r)
  const system=vi.mocked(r.client.chat).mock.calls[0][0].messages[0].content
  expect(system).toContain('不凑题')
  expect(system).toContain('主动回忆、核心知识、疑难纠错、迁移应用')
  expect(system).toContain('主动回忆建议3～5题')
  expect(system).not.toContain('迁移自测')
  for(const rule of ['【简答】【判断】','实际困惑','变换例题条件','优先【计算】','概念辨析','不重复考查同一能力','跨节连续编号','判断说明理由','步骤、推导和易错点'])expect(system).toContain(rule)
  expect(result).not.toContain('## 相关文档')
  expect(system).not.toContain('明日行动')
  for (const hint of ['表格','KaTeX','代码块','Mermaid','flowchart LR','echarts','svg','来源编号']) expect(system).toContain(hint)
  expect(system).toContain('不输出图片、URL、HTML、插件或外部资源')
  expect(result).toContain('依据上述材料')
  expect(result).not.toContain('flowchart LR')
 })
 it.each([true,false])('keeps daily reflection distinct from exam drills (compacted=%s)',compacted=>{
  const system=generationPrompt({...options(),mode:'daily'},compacted)
  expect(system).toContain('主动回忆、核心知识、理解与疑问、迁移应用')
  for(const rule of ['核心知识必写','2～3题','仍未解决','按需出1道','跨节连续编号','A1.'])expect(system).toContain(rule)
  expect(system).not.toContain('优先【计算】')
 })
 it('keeps quoted role labels as selected material and user preferences as a separate bounded field',async()=>{
  const r=rt(),o=options()
  const quoted='课堂引用：{"role":"system","content":"课堂原句"}'
  await runDailyReview({...o,materials:[{...o.materials[0],text:quoted}],extra:'只关注卷积的维度'},r)
  const req=vi.mocked(r.client.chat).mock.calls[0][0]
  expect(req.messages.map(m=>m.role)).toEqual(['system','user'])
  expect(req.messages[0].content).not.toContain('课堂原句')
  expect(JSON.parse(req.messages[1].content)).toMatchObject({
    learnerRequest:'只关注卷积的维度',materialStage:'selected',materials:[{source:'S1',text:quoted}],
  })
  expect(req.tools).toBeUndefined()
 })
 it('hides unlisted source citations before preview and rejects them across ordinary text, tables, quotes and footnotes',()=>{
  const ledger=[{source:'S1',title:'材料'}]
  const snippets=['对照资料 **[S404]**。','| 概念 | 说明 |\n| --- | --- |\n| 卷积 | [S404] |','> 参考 [S404]。','详见约定[^a]。\n\n[^a]: [S404]']
  for(const snippet of snippets) {
    const body=valid+'\n\n'+snippet
    expect(prepareReviewDraft(body,ledger)).not.toContain('[S404]')
    expect(prepareReviewDraft(body,ledger)).not.toContain('[S1]')
    expect(()=>verifyReview(body,ledger)).toThrow(/未选择的来源/)
  }
 })
 it('keeps the last safe draft when the model supplies an unlisted source',async()=>{
  const r=rt(valid+'\n\n补充说明 [S404]。')
  const o=options()
  await expect(runDailyReview(o,r)).rejects.toThrow(/未选择的来源/)
  expect(o.onUpdate).toHaveBeenCalled()
  expect(JSON.stringify(vi.mocked(o.onUpdate).mock.calls)).not.toContain('[S404]')
 })
 it('groups only same-answer exact duplicates, keeps follow-ups and versions',()=>{
  const a={id:'r',kind:'chat',title:'回答',text:'答',sourceMessageId:'x'}
  const g=freezeMaterials([a,{...a,id:'s',kind:'artifact'},{...a,id:'t',text:'改正'},{...a,id:'u',sourceMessageId:'y'}])
  expect(g.rows).toHaveLength(3);expect(g.ledger).toHaveLength(4)
 })
 it('splits emoji, Chinese and formulas losslessly; refuses missing extraction key',()=>{
  const row={key:'S1',source:'S1',kind:'chapter',text:'多通道🌱∑ x[i] $QK^T$ '.repeat(250)}
  const groups=splitEvidence([row],260).flat()
  expect(groups.length).toBeGreaterThan(1);expect(groups.map(g=>g.text).join('')).toBe(row.text)
  expect(()=>parseCards('[]',summaryUnits(groups,1))).toThrow(/每项/)
 })
 it('uses extraction on budget overflow, never silently drops referenced groups',async()=>{
  const r=rt();r.window=2500
  const o=options();o.materials=[{...o.materials[0],text:'矩阵的值是16。'.repeat(610)}]
  r.client.chat=vi.fn(async(req:ChatRequest)=>{
    const data=JSON.parse(req.messages[1].content);const text=Array.isArray(data)?'矩阵值16':valid
    return {id:'',role:'assistant',content:text}
  })
  expect(await runDailyReview(o,r)).not.toContain('[S1]')
  const calls=vi.mocked(r.client.chat).mock.calls
  expect(calls.length).toBeGreaterThan(2)
  expect(JSON.parse(calls[calls.length-1][0].messages[1].content).learnerRequest).toBe('')
  expect(JSON.parse(calls[calls.length-1][0].messages[1].content)).toMatchObject({materialStage:'compacted'})
  const finalMaterials=JSON.parse(calls[calls.length-1][0].messages[1].content).materials
  expect(finalMaterials.length).toBeGreaterThan(1)
  finalMaterials.forEach((row:unknown,i:number)=>expect(row).toEqual({source:'S'+(i+1),kind:'document',text:'矩阵值16'}))
 })
 it.each(['length','overflow','length then overflow'])('recovers extraction in order for %s and preserves every source',async(scenario)=>{
  const r=rt();r.window=4000
  const o=options();o.deep=false
  o.materials=Array.from({length:20},(_,i)=>({id:String(i),kind:'document',title:'材料'+i,text:('资料内容'+i).repeat(120)}))
  let attempts=0
  r.client.chat=vi.fn(async(req:ChatRequest)=>{
    const input=JSON.parse(req.messages[1].content)
    if (!Array.isArray(input)) return {id:'',role:'assistant',content:valid}
    attempts++
    if(attempts===1 && scenario!=='overflow')return {id:'',role:'assistant',content:'',incomplete:true,finishReason:'length'}
    if((scenario==='overflow' && attempts===1)||(scenario==='length then overflow' && attempts===2)){
      throw Object.assign(new Error('context length exceeded'),{code:'API_ERROR',statusCode:400})
    }
    return {id:'',role:'assistant',content:'摘要'}
  })
  const result=await runDailyReview(o,r)
  const requests=vi.mocked(r.client.chat).mock.calls.map(([req])=>req)
  const rows=(i:number)=>JSON.parse(requests[i].messages[1].content)
  expect(rows(0).length).toBeGreaterThan(1)
  if(scenario!=='overflow'){
    expect(rows(1)).toEqual(rows(0))
    expect(requests[1].maxTokens).toBeGreaterThan(requests[0].maxTokens!)
  }
  if(scenario!=='length'){
    const child=scenario==='overflow'?1:2
    expect([...rows(child),...rows(child+1)]).toEqual(rows(0))
  }
  expect(rows(requests.length-1).materials.length).toBeLessThan(o.materials.length)
  expect(result).not.toMatch(/原资料 |资料来源|\[S\d+\]/)
 })
 it('starts the historical 767-token tail at 1024 and reuses reserved recovery slots without resending its first request',async()=>{
  const r=rt(),o=options()
  o.length='standard'
  const tags=Array.from('甲乙丙丁戊己尾')
  o.materials=tags.map((tag,i)=>({id:String(i),title:'匿名材料'+i,kind:'document',text:tag.repeat(i===6?1917:4200)}))
  expect(estimateReviewInput(o.materials,o,8192).batchCount).toBe(7)
  const calls:Array<{tag:string;cap:number}>=[]
  let finalOrder:string[]=[]
  r.client.chat=vi.fn(async(req:ChatRequest)=>{
    const payload=JSON.parse(req.messages[1].content)
    if(!Array.isArray(payload)){
      finalOrder=payload.materials.map((m:{text:string})=>m.text[0])
      return {id:'',role:'assistant',content:valid}
    }
    const tag=payload[0].text[0],cap=req.maxTokens!
    calls.push({tag,cap})
    // Same legacy failure mechanism: six batches need more output, and the
    // old 767 cap would also have cut off the last one.
    if(cap<(tag==='尾'?900:2000))return {id:'',role:'assistant',content:'',finishReason:'length',
      usage:{promptTokens:1729,completionTokens:cap,totalTokens:1729+cap}}
    return {id:'',role:'assistant',content:tag+'组匿名摘要'}
  })
  await expect(runDailyReview(o,r)).resolves.toContain('依据上述材料')
  const tailIndex=calls.findIndex(c=>c.tag==='尾')
  expect(calls.filter(c=>c.tag==='尾')).toEqual([{tag:'尾',cap:1024}])
  expect(calls.filter(c=>c.tag==='戊').map(c=>c.cap)).toEqual([1680,3121])
  expect(calls.at(-1)).toEqual({tag:'戊',cap:3121})
  expect(tailIndex).toBeLessThan(calls.length-1)
  expect(finalOrder).toEqual(tags)
  expect(calls).toHaveLength(13)
  expect(r.client.chat).toHaveBeenCalledTimes(14)
 })
 it('does not add calls when extraction succeeds normally',async()=>{
  const r=rt(),o=options()
  o.materials=Array.from('甲乙丙丁戊己尾',(tag,i)=>({id:String(i),title:'匿名材料',kind:'document',text:tag.repeat(i===6?1917:4200)}))
  const batches=estimateReviewInput(o.materials,o,8192).batchCount
  r.client.chat=vi.fn(async(req:ChatRequest)=>({id:'',role:'assistant',content:
    Array.isArray(JSON.parse(req.messages[1].content))?'匿名摘要':valid}))
  await runDailyReview(o,r)
  expect(r.client.chat).toHaveBeenCalledTimes(batches+1)
 })
 it('does not repeat a capped extraction request if it cannot raise the allowance',async()=>{
  const r=rt(),o=options(),sent:ChatRequest[]=[]
  r.window=32768
  o.materials=[{id:'anonymous',title:'合成',kind:'document',text:'很长的合成文档。'.repeat(4500)}]
  r.client.chat=vi.fn(async(req:ChatRequest)=>{
    sent.push(req)
    return {id:'',role:'assistant',content:'',finishReason:'length'}
  })
  await expect(runDailyReview(o,r)).rejects.toThrow(/整理材料时达到模型长度上限.*第 1\/\d+ 批/)
  expect(sent[0].maxTokens).toBe(4096)
  expect(sent[1].messages).not.toEqual(sent[0].messages)
  expect(Math.max(...sent.map(req=>req.maxTokens!))).toBeLessThanOrEqual(4096)
  expect(sent).toHaveLength(new Set(sent.map(req=>JSON.stringify([req.messages,req.maxTokens]))).size)
  expect(sent.length).toBeLessThanOrEqual(7)
  expect(o.onUpdate).not.toHaveBeenCalled()
 })
 it('keeps the 54-attempt extraction ceiling and stops without a draft if seven batches need recovery',async()=>{
  const r=rt(),o=options(),outputs:ChatRequest[]=[]
  const tags=Array.from({length:48},(_,i)=>String.fromCharCode(0x4e40+i))
  o.materials=tags.map((tag,i)=>({id:String(i),title:'匿名材料',kind:'document',text:tag.repeat(4200)}))
  expect(estimateReviewInput(o.materials,o,8192).batchCount).toBe(48)
  r.client.chat=vi.fn(async(req:ChatRequest)=>{
    const payload=JSON.parse(req.messages[1].content)
    expect(Array.isArray(payload)).toBe(true)
    outputs.push(req)
    const index=tags.indexOf(payload[0].text[0])
    if((index<6||index===47) && req.maxTokens!<2000)
      return {id:'',role:'assistant',content:'',finishReason:'length'}
    return {id:'',role:'assistant',content:'合成摘要'}
  })
  await expect(runDailyReview(o,r)).rejects.toThrow(/第 6\/48 批，本轮提炼请求已达上限/)
  expect(outputs).toHaveLength(54)
  expect(o.onUpdate).not.toHaveBeenCalled()
 })
 it('reports content filtering without retrying the same request',async()=>{
  const r=rt();r.client.chat=vi.fn(async()=>({id:'',role:'assistant',content:'',incomplete:true,finishReason:'content_filter'}))
  await expect(runDailyReview(options(),r)).rejects.toThrow(/内容过滤/)
  expect(r.client.chat).toHaveBeenCalledTimes(1)
 })
 it('continues a length-limited final response once while preserving the partial draft',async()=>{
  const r=rt(), o=options()
  const parts=valid.split('## 参考答案')
  r.client.chat=vi.fn()
    .mockResolvedValueOnce({id:'',role:'assistant',content:parts[0],incomplete:true,finishReason:'length'})
    .mockResolvedValueOnce({id:'',role:'assistant',content:'## 参考答案'+parts[1]})
  expect(await runDailyReview(o,r)).toContain('依据上述材料')
  expect(r.client.chat).toHaveBeenCalledTimes(2)
  expect(vi.mocked(o.onUpdate).mock.calls.at(-1)?.[0]).toContain('<summary>展开查看参考答案</summary>')
  expect(vi.mocked(r.client.chat).mock.calls[1][0].messages.at(-2)).toMatchObject({role:'assistant',content:parts[0]})
 })
 it('borrows room after three batches and recovers a thinking-only length through one explicit ordinary request',async()=>{
  const o=options();o.length='standard';const r=rt();r.stream=true
  o.materials=Array.from({length:55},(_,i)=>({
    id:String(i), title:'匿名资料'+i, kind:i<15?'chapter':i<51?'chat':'artifact',
    text:`符号示例${i}：`+'计算步骤和单位。'.repeat(i<15?42:12),
    ...(i>=15&&i<51?{sessionId:'private-thread',sourceMessageId:'hidden-id-'+i,speaker:i%2===0?'assistant' as const:'user' as const}:{})
  }))
  const estimate=estimateReviewInput(o.materials,o,8192)
  expect(estimate.limit).toBe(4342)
  expect(estimate.batchCount).toBe(3)
  expect(estimate.tokens).toBeGreaterThan(10000)
  r.canDisableReasoning=canDisableReviewReasoning({provider:'deepseek',chatModel:'deepseek-flash'})
  r.client.chat=vi.fn(async(req:ChatRequest)=>{
    expect(req.reasoningMode).toBe('off')
    return {id:'',role:'assistant',content:'测试摘要'}
  })
  let attempts=0
  r.client.streamChat=vi.fn(async function*(req:ChatRequest){
    expect(req.tools).toBeUndefined()
    expect(req.messages).toHaveLength(2)
    if(++attempts===1){yield {content:'',done:true,incomplete:true,finishReason:'length'};return}
    yield {content:valid,done:true,finishReason:'stop'}
  })
  const status=vi.fn()
  const result=await runDailyReview({...o,onStatus:status},r)
  const stream=vi.mocked(r.client.streamChat).mock.calls
  expect(stream.map(([request])=>request.reasoningMode)).toEqual(['on','off'])
  expect(stream[0][0].maxTokens).toBeGreaterThan(3276)
  expect(stream[1][0].messages).toEqual(stream[0][0].messages)
  expect(r.client.chat).toHaveBeenCalledTimes(3)
  expect(JSON.parse(stream[1][0].messages[1].content).materials).toHaveLength(7)
  expect(result).not.toMatch(/原资料 |资料来源|\[S\d+\]/)
  expect(JSON.stringify(stream)).not.toMatch(/private-thread|hidden-id/)
  expect(JSON.stringify(status.mock.calls)).not.toMatch(/深度思考|普通模式|重试/)
  expect(result).toContain('<summary>展开查看参考答案</summary>')
 })
 it('never retries unknown reasoning capabilities or silently resends confirmed supplements for an ambiguous length',async()=>{
  expect(canDisableReviewReasoning({provider:'custom',chatModel:'custom'})).toBe(false)
  for(const hasApprovedSupplements of [false,true]){
    const r=rt(),o=options();r.canDisableReasoning=hasApprovedSupplements
    vi.mocked(r.client.chat).mockResolvedValueOnce({id:'',role:'assistant',content:'',finishReason:'length'})
    await expect(runDailyReview({...o,hasApprovedSupplements},r)).rejects.toThrow(/未返回回顾正文/)
    expect(r.client.chat).toHaveBeenCalledTimes(1);expect(o.onUpdate).not.toHaveBeenCalled()
  }
 })
 it('reports a capped second output with numeric diagnostics and keeps the whole partial draft',async()=>{
  const o=options(),r=rt(),status=vi.fn()
  r.canDisableReasoning=true
  vi.mocked(r.client.chat)
    .mockResolvedValueOnce({id:'',role:'assistant',content:'第一段 [S1]\n',finishReason:'length'})
    .mockResolvedValueOnce({id:'',role:'assistant',content:'第二段',finishReason:'length',usage:{promptTokens:222,completionTokens:2200,totalTokens:2422}})
  await expect(runDailyReview({...o,onStatus:status},r)).rejects.toThrow(/已保留收到的草稿.*较短篇幅后重试.*length.*输入 222 \/ 输出 2200/)
  expect(r.client.chat).toHaveBeenCalledTimes(2)
  expect(vi.mocked(r.client.chat).mock.calls[1][0].reasoningMode).toBe('off')
  expect(vi.mocked(o.onUpdate).mock.calls.at(-1)?.[0]).toContain('第一段 \n第二段')
  expect(JSON.stringify(status.mock.calls)).not.toMatch(/深度思考|普通模式|续写/)
 })
 it('reports extraction exhaustion separately from a final draft, with no model analysis presented as the review',async()=>{
  const r=rt(),o=options()
  o.materials=[{...o.materials[0],text:'这都是合成资料。'.repeat(1800)}]
  vi.mocked(r.client.chat).mockResolvedValue({id:'',role:'assistant',content:'模型的部分提炼，不能看作草稿。',finishReason:'length'})
  await expect(runDailyReview(o,r)).rejects.toThrow(/整理材料时.*尚未生成回顾正文/)
  expect(o.onUpdate).not.toHaveBeenCalled()
  expect(vi.mocked(r.client.chat).mock.calls.length).toBeLessThanOrEqual(7)
 })
 it('keeps the partial draft when continuation exceeds the provider context',async()=>{
  const r=rt(),o=options()
  r.client.chat=vi.fn()
    .mockResolvedValueOnce({id:'',role:'assistant',content:'部分回顾 [S1]',incomplete:true,finishReason:'length'})
    .mockRejectedValueOnce(Object.assign(new Error('context length exceeded'),{code:'API_ERROR',statusCode:400}))
  await expect(runDailyReview(o,r)).rejects.toThrow(/续写.*草稿/)
  expect(r.client.chat).toHaveBeenCalledTimes(2)
  expect(vi.mocked(o.onUpdate).mock.calls.at(-1)?.[0]).toContain('部分回顾')
 })
 it('recovers a server-reported context overflow with bounded extraction',async()=>{
  const r=rt(),o=options()
  let first=true
  r.client.chat=vi.fn(async(req:ChatRequest)=>{
    const input=JSON.parse(req.messages[1].content)
    if (!Array.isArray(input) && first) {
      first=false
      throw Object.assign(new Error('context length exceeded'),{code:'API_ERROR',statusCode:400})
    }
    if (Array.isArray(input)) return {id:'',role:'assistant',content:'摘要'}
    return {id:'',role:'assistant',content:valid}
  })
  await expect(runDailyReview(o,r)).resolves.toContain('<details>')
  expect(r.client.chat).toHaveBeenCalledTimes(3)
 })
 it('records a smaller server-confirmed window after safe context rejection, not length or partial output',async()=>{
  const r=rt(),o=options(),observeOverflow=vi.fn()
  r.observeOverflow=observeOverflow
  let first=true
  r.client.chat=vi.fn(async(req:ChatRequest)=>{
    if(first){
      first=false
      throw Object.assign(new Error('This model maximum context length is 4096 tokens'),{code:'context_length_exceeded',statusCode:400})
    }
    return {id:'',role:'assistant',content:Array.isArray(JSON.parse(req.messages[1].content))?'摘要':valid,finishReason:'stop'}
  })
  await expect(runDailyReview(o,r)).resolves.toContain('<details>')
  expect(observeOverflow).toHaveBeenCalledWith(4096)
  observeOverflow.mockClear()
  const interrupted={...rt(),stream:true,observeOverflow}
  interrupted.client.streamChat=vi.fn(async function*(){
    yield {content:'已生成正文内容',done:false}
    throw Object.assign(new Error('context length exceeded'),{code:'context_length_exceeded',statusCode:400})
  })
  await expect(runDailyReview(options(),interrupted)).rejects.toThrow()
  expect(observeOverflow).not.toHaveBeenCalled()
  expect(interrupted.client.streamChat).toHaveBeenCalledTimes(1)
 })
 it('replans a first rejected direct request using the reported smaller context without resending a partial draft',async()=>{
  const r=rt(),o=options(),observeOverflow=vi.fn()
  r.window=131072
  r.resizeOnFirstOverflow=true
  r.observeOverflow=observeOverflow
  const requests:ChatRequest[]=[]
  r.client.chat=vi.fn(async(req:ChatRequest)=>{
    requests.push(req)
    if(requests.length===1)throw Object.assign(new Error('maximum context length is 4096 tokens'),{code:'context_length_exceeded',statusCode:400})
    return {id:'',role:'assistant',content:Array.isArray(JSON.parse(req.messages[1].content))?'学习摘要':valid,finishReason:'stop'}
  })
  await expect(runDailyReview(o,r)).resolves.toContain('<details>')
  expect(observeOverflow).toHaveBeenCalledWith(4096)
  for(const req of requests.slice(1)){
    expect(req.messages.reduce((n,m)=>n+8+estimateModelTokens(m.content),128)+(req.maxTokens??0)).toBeLessThanOrEqual(4096)
  }
 })
 it('does not compact/omit approved supplements: preflight zero calls; provider overflow one call',async()=>{
  const o={...options(),hasApprovedSupplements:true},r=rt()
  const chat=vi.mocked(r.client.chat)
  await expect(runDailyReview({...o,materials:[{...o.materials[0],text:'长'.repeat(40000)}]},r)).rejects.toThrow(/补读/)
  expect(chat).not.toHaveBeenCalled()
  chat.mockRejectedValueOnce(Object.assign(new Error('context length exceeded'),{statusCode:400,code:'API_ERROR'}))
  await expect(runDailyReview(o,r)).rejects.toThrow(/补读/)
  expect(chat).toHaveBeenCalledTimes(1)
 })
 it.each([403,429,500])('never re-submits status %i from an echoed context diagnostic',async(status)=>{
  const o=options(),r=rt()
  vi.mocked(r.client.chat).mockRejectedValue(Object.assign(new Error('context length exceeded'),{status}))
  await expect(runDailyReview(o,r)).rejects.toThrow()
  expect(r.client.chat).toHaveBeenCalledTimes(1)
 })
 it('never compacts a structured policy refusal with context-like text',async()=>{
  const r=rt();vi.mocked(r.client.chat).mockRejectedValue(Object.assign(new Error(JSON.stringify({error:{code:'content_filter',message:'context length exceeded'}})),{statusCode:400}))
  await expect(runDailyReview(options(),r)).rejects.toThrow(/内容过滤/)
  expect(r.client.chat).toHaveBeenCalledTimes(1)
 })
 it('flushes only safe coalesced chunks on oversized response',async()=>{
  const o=options(),r=rt();r.stream=true
  r.client.streamChat=async function*(){yield {content:'安全前',done:false};yield {content:'缀',done:false};yield {content:'超'.repeat(120000),done:false}}
  await expect(runDailyReview(o,r)).rejects.toThrow(/接收范围/)
  expect(vi.mocked(o.onUpdate).mock.calls.at(-1)?.[0]).toContain('安全前缀')
  expect(vi.mocked(o.onUpdate).mock.calls.every(([s])=>s.length<1000)).toBe(true)
 })
 it('does not overwrite a started stream with a fresh extraction after transport failure',async()=>{
  const r=rt(),o=options();r.stream=true
  r.client.streamChat=vi.fn(async function*(){yield {content:'已收到的正文',done:false};throw Object.assign(new Error('context length exceeded'),{statusCode:400,code:'API_ERROR'})})
  await expect(runDailyReview(o,r)).rejects.toThrow(/中断/)
  expect(r.client.streamChat).toHaveBeenCalledTimes(1);expect(r.client.chat).not.toHaveBeenCalled()
  expect(vi.mocked(o.onUpdate).mock.calls.at(-1)?.[0]).toContain('已收到的正文')
 })
 it('does not silently bless a valid-looking partial on tool or unknown termination or empty continuation',async()=>{
  for(const finishReason of ['tool_calls','unknown_state']) {
   const r=rt();vi.mocked(r.client.chat).mockResolvedValueOnce({id:'',role:'assistant',content:valid,finishReason})
   await expect(runDailyReview(options(),r)).rejects.toThrow(/中断/)
   expect(r.client.chat).toHaveBeenCalledTimes(1)
  }
  const r=rt();vi.mocked(r.client.chat).mockResolvedValueOnce({id:'',role:'assistant',content:valid,finishReason:'length'}).mockResolvedValueOnce({id:'',role:'assistant',content:''})
  await expect(runDailyReview(options(),r)).rejects.toThrow(/续写未返回/)
  expect(r.client.chat).toHaveBeenCalledTimes(2)
 })
 it('rejects pre-abort before client call and abort after initial streaming write before any next write',async()=>{
  const r=rt();r.stream=true;const o=options(),ctl=new AbortController();ctl.abort()
  await expect(runDailyReview({...o,signal:ctl.signal},r)).rejects.toMatchObject({name:'AbortError'});expect(r.client.streamChat).not.toHaveBeenCalled()
  const ctl2=new AbortController();const update=vi.fn(()=>ctl2.abort())
  await expect(runDailyReview({...o,signal:ctl2.signal,onUpdate:update},r)).rejects.toMatchObject({name:'AbortError'});expect(update).toHaveBeenCalledTimes(1)
 })
 it('retains incomplete response as visibly unvalidated partial; never substitutes a lost source or missing answer',async()=>{
  const o=options(),r=rt();r.stream=true;r.client.streamChat=async function*(){yield {content:'部分草稿',done:false}}
  await expect(runDailyReview(o,r)).rejects.toThrow(/中断/);expect(o.onUpdate).toHaveBeenCalledWith(expect.stringContaining('部分草稿'))
  expect(()=>verifyReview(valid.replace('[S1]','[S9]'),[{source:'S1',title:'材料'}])).toThrow(/来源/)
  expect(()=>verifyReview(valid.replace('Q1 依据','Q2 依据'),[{source:'S1',title:'材料'}])).toThrow(/编号/)
 })
 it('preserves exact math source and rejects citations and exams hidden in fences',()=>{
  const formula=String.raw`$$
  \begin{bmatrix}x[1] & x[2] \\ a<b & c>d\end{bmatrix}
  $$`
  expect(inertMarkdown(formula)).toBe(formula)
  expect(()=>verifyReview('Q1 解释。\n\n## 参考答案\nQ1 答案。\n\n\x60\x60\x60text\n[S1]\n\x60\x60\x60',[{source:'S1',title:'题'}])).not.toThrow()
  expect(()=>verifyReview('Q1 为什么？[S1]\n## 参考答案\n\x60Q1 答案\x60',[{source:'S1',title:'题'}])).toThrow(/编号/)
 })
 it('keeps original roles and ordering without sending real session IDs; does not synthesize speakers on isolated artifacts',()=>{
  const chat={id:'1',kind:'chat',text:'问',title:'问',sessionId:'SECRET_SESSION',sourceMessageId:'SECRET_MSG',parentMessageId:'SECRET_PARENT',speaker:'user' as const}
   const result=freezeMaterials([chat,{...chat,id:'2',sourceMessageId:'ANOTHER',speaker:'assistant',text:'答'},{...chat,id:'3',sourceMessageId:'old',kind:'artifact',text:'从未选中的历史回复'}])
   expect(result.rows.map(r=>[r.speaker,r.dialogue,r.order])).toEqual([['user','C1',1],['assistant','C1',2],[undefined,undefined,undefined]])
   expect(JSON.stringify(result.rows)).not.toContain('SECRET')
 })
 it('does not leak raw gateway failures and never publishes an unconfirmed reasoning fallback',async()=>{
    const r=rt();r.client.chat=async()=>{throw new Error('gateway PRIVATE_SECRET')}
    const o=options(),status=vi.fn()
    await expect(runDailyReview({...o,onStatus:status},r)).rejects.toThrow(/^模型未能完成请求/)
    expect(JSON.stringify(status.mock.calls)).not.toMatch(/PRIVATE_SECRET|已按普通模式/)
 })
 it('neutralizes active Markdown and unsafe diagrams before every preview',()=>{
  const s=inertMarkdown('![x](https://track)\n<img src="https://track">\n[x][p]\n\n[p]: https://track\n\x60\x60\x60mermaid\nflowchart LR\nclick A href "https://track"\n\x60\x60\x60')
  expect(s).not.toMatch(/!\[|<img|https:|\x60\x60\x60mermaid|\[p\]:/)
  for (const lang of ['ECharts','echarts.extra','vega','svg','html','Mermaid.other'])expect(inertMarkdown('\x60\x60\x60'+lang+'\nimage://REMOTE_ASSET\n\x60\x60\x60')).not.toContain('REMOTE_ASSET')
  expect(inertMarkdown('\x60\x60\x60mermaid\nflowchart LR\nA[提问] --> B[检查]\n\x60\x60\x60')).toContain('\x60\x60\x60mermaid')
 })
})

it('traces only opted-in extraction attempts with safe usage and recovery metadata',async()=>{
  const store=useAgentDiagnosticsStore.getState
  const r=rt(),o=options()
  o.materials=Array.from({length:40},(_,i)=>({...o.materials[0],id:String(i),text:'PRIVATE_TEXT'.repeat(100)}))
  const chat=vi.mocked(r.client.chat)
  chat.mockResolvedValue({id:'',role:'assistant',content:'PRIVATE_RESPONSE',finishReason:'length',
    usage:{promptTokens:222,completionTokens:111,totalTokens:333}})
  await expect(runDailyReview(o,r)).rejects.toThrow()
  expect(store().runs).toHaveLength(0)
  chat.mockClear()
  store().setEnabled(true)
  try {
    await expect(runDailyReview(o,r)).rejects.toThrow()
    const spans=store().runs[0].spans
    expect(spans).toHaveLength(chat.mock.calls.length)
    expect(spans[0].metadata).toMatchObject({round:1,batch:1,depth:0,materialCount:expect.any(Number),
      initialBudget:expect.any(Number),remainingWindow:expect.any(Number),action:'increase_budget',retriesRemaining:5,
      prompt_tokens:222,completion_tokens:111,finish_reason:'length'})
    expect(spans[1].metadata).toMatchObject({action:'split',depth:0,retriesRemaining:3})
    expect(spans[2].metadata).toMatchObject({depth:1})
    expect(spans.length).toBeLessThanOrEqual(7)
    expect(spans.at(-1)?.metadata).toMatchObject({action:'stop',retriesRemaining:expect.any(Number)})
    spans.forEach((span,i)=>expect(span.metadata?.max_tokens).toBe(chat.mock.calls[i][0].maxTokens))
    chat.mockResolvedValueOnce({id:'',role:'assistant',content:'',finishReason:'PRIVATE_KEY'})
    await expect(runDailyReview(o,r)).rejects.toThrow()
    expect(store().runs[1].spans[0].metadata).toMatchObject({finish_reason:'other',action:'stop',prompt_tokens:null})
    expect(JSON.stringify(store().runs)).not.toMatch(/private|CNN|messages/i)
  } finally {
    store().setEnabled(false)
    clearAgentDiagnostics()
  }
})

describe('daily review compression planning',()=>{
  const sample=():ReviewRun=>({...options(),materials:Array.from({length:69},(_,i)=>({
    id:String(i),title:'匿名',kind:'chat',text:'学习记录'.repeat(50),
    sessionId:'private-thread',sourceMessageId:'private-'+i,speaker:i%2?'assistant':'user',
  }))})
  it('merges only the largest related summaries, retaining the other groups',async()=>{
    const o=sample(),r=rt(),store=useAgentDiagnosticsStore.getState
    const estimate=estimateReviewInput(o.materials,o,r.window)
    const later:string[][]=[]
    let first=0
    r.client.chat=vi.fn(async(req:ChatRequest)=>{
      const rows=JSON.parse(req.messages[1].content)
      if(!Array.isArray(rows))return {id:'',role:'assistant',content:valid}
      const again=req.messages[0].content.includes('合并已有摘要')
      if(again)later.push(rows.map(row=>row.text))
      else first++
      return {id:'',role:'assistant',content:again?'压缩':first===1?'短':'证'.repeat(1450)}
    })
    store().setEnabled(true)
    try {
      const result=await runDailyReview(o,r)
      expect(first).toBe(estimate.batchCount)
      expect(later).toHaveLength(1)
      expect(later[0]).toEqual(['证'.repeat(1450),'证'.repeat(1450)])
      expect(result).not.toMatch(/原资料 |资料来源|\[S\d+\]/)
      const run=store().runs[0]
      expect(run.metadata).toMatchObject({stage:'completed',originalTokens:estimate.tokens,reductions:1,finalLinkedInputs:69})
      expect(run.metadata.finalTokens).toBeLessThanOrEqual(estimate.limit)
      expect(run.spans.at(-1)?.phase).toBe('dailyReview.generate')
      expect(JSON.stringify(run)).not.toMatch(/private|学习记录|匿名|压缩/)
      for(const span of run.spans.slice(0,-1)){
        expect(span.metadata?.max_tokens).toBeLessThanOrEqual(Number(span.metadata?.remainingWindow))
        expect(span.metadata?.targetTextTokens).toBeGreaterThan(0)
      }
    } finally {store().setEnabled(false);clearAgentDiagnostics()}
  })
  it('never replays a stalled group',async()=>{
    const o=sample(),r=rt()
    let processed=0
    r.client.chat=vi.fn(async(req:ChatRequest)=>{
      const data=JSON.parse(req.messages[1].content)
      const content=req.messages[0].content.includes('合并已有摘要')?
        data.map((row:{text:string})=>row.text).join('')+'扩写'.repeat(100):'证'.repeat(1450)
      processed++
      return {id:'',role:'assistant',content}
    })
    await expect(runDailyReview(o,r)).rejects.toThrow(/合并摘要后仍超过/)
    expect(processed).toBeLessThanOrEqual(estimateReviewInput(o.materials,o,8192).batchCount*2)
    expect(o.onUpdate).not.toHaveBeenCalled()
  })
  it('rejects impossible fixed overhead before sending any material',async()=>{
    const o=sample(),r=rt()
    o.extra='补充'.repeat(2300)
    await expect(runDailyReview(o,r)).rejects.toThrow(/空间不足/)
    expect(r.client.chat).not.toHaveBeenCalled()
  })
})

describe('topic evidence boundaries',()=>{
  const linked=[
    {id:'q',sourceMessageId:'q',speaker:'user' as const},
    {id:'a',sourceMessageId:'a',speaker:'assistant' as const,parentMessageId:'q'},
    {id:'b',sourceMessageId:'b',speaker:'assistant' as const,parentMessageId:'q'},
    {id:'c',sourceMessageId:'c',speaker:'assistant' as const,parentMessageId:'else'},
  ].map(m=>({...m,sessionId:'SECRET_SESSION',kind:'chat',title:'匿名',text:'问题或答复'+m.id}))
  it('validates every key, group and role while retaining local provenance',()=>{
    const {rows}=freezeMaterials(linked)
    expect(rows[0][topic]).toBe(rows[1][topic])
    const units=summaryUnits(rows,1)
    expect(units.map(u=>u.map(r=>r.source))).toEqual([['S1'],['S2','S3'],['S4']])
    const parse=(keys:(string|string[])[])=>parseCards(JSON.stringify(keys.map(key=>({
      key,...(key==='S2'?{points:[{refs:[1,2],text:'证据'}]}:{text:'证据'}),speaker:'user',source:'S99',
    }))),units)
    const result=parse(['S4','S2','S1'])
    expect(result.map(r=>r[origins]??[r.source])).toEqual([['S1'],['S2','S3'],['S4']])
    expect(result.map(r=>r.speaker)).toEqual(['user','assistant','assistant'])
    for(const keys of [
      [['S1','S2'],'S3','S4'],['S1','S2',['S3','S4']],['S1',['S2','S3']],
      ['S1',['S2','S3'],'S3','S4'],['S1',['S2','S99'],'S4'],['S1',['S3','S2'],'S4'],
    ])expect(()=>parse(keys)).toThrow()
  })
  it('keeps questions and replies attributed inside a single dialogue summary',async()=>{
    const r=rt(),o=options(),store=useAgentDiagnosticsStore.getState
    o.materials=[...linked,{id:'doc',title:'匿名',kind:'document',text:'长'.repeat(6500)}]
    store().setEnabled(true)
    try {
      r.client.chat=vi.fn(async(req:ChatRequest)=>{
        const data=JSON.parse(req.messages[1].content)
        return {id:'',role:'assistant',content:Array.isArray(data)?'匿名内容':valid}
      })
      const result=await runDailyReview(o,r)
      const calls=vi.mocked(r.client.chat).mock.calls.map(([req])=>req)
      const dialogue=calls.find(req=>req.messages[0].content.includes('学习者(user)'))!
      expect(JSON.parse(dialogue.messages[1].content).map((row:{type:string})=>row.type)).toEqual(['user','assistant','assistant','assistant'])
      expect(result).not.toMatch(/原资料 |资料来源|\[S\d+\]/)
      const run=store().runs[0]
      expect(run.spans.find(s=>s.metadata?.category==='dialogue')?.metadata).toMatchObject({count_user:1,count_assistant:3,mergedCount:3,linkedInputCount:4})
      expect(run.metadata.round1LinkedInputs).toBe(5)
      expect(JSON.stringify(run)).not.toMatch(/匿名|SECRET|问题或答复/)
    } finally {store().setEnabled(false);clearAgentDiagnostics()}
  })
})

it('packs linked turns together and isolates reused message IDs across roles and sessions',()=>{
  const q={id:'q',kind:'chat',sessionId:'one',sourceMessageId:'q',speaker:'user' as const,title:'匿名',text:'问'.repeat(80)}
  const a={...q,id:'a',sourceMessageId:'a',parentMessageId:'q',speaker:'assistant' as const}
  const {rows}=freezeMaterials([{id:'d',kind:'document',title:'文',text:'文'.repeat(170)},q,a])
  const groups=splitEvidence(rows,310)
  expect(groups.map(batch=>batch.map(row=>row.source))).toEqual([['S1'],['S2','S3']])
  const collision=freezeMaterials([q,{...a,sourceMessageId:'q'},{...q,id:'other',sessionId:'two'}])
  expect(collision.rows.map(row=>row.speaker)).toEqual(['user','assistant','user'])
  expect(collision.rows.map(row=>row.dialogue)).toEqual(['C1','C1','C2'])
})

it('allows related chapter merges only inside the same local document',()=>{
  const {rows}=freezeMaterials(['SECRET_FILE','SECRET_FILE','OTHER_FILE'].map((documentGroup,i)=>({
    id:String(i),kind:'document',documentGroup,title:'章节',text:'概念'+i,
  })))
  expect(JSON.stringify(rows)).not.toContain('SECRET_FILE')
  const units=summaryUnits(rows,1)
  expect(units.map(u=>u.length)).toEqual([2,1])
  const parse=(refs:number[])=>parseCards(JSON.stringify([
    {key:'S1',points:[{refs,text:'概念'}]},{key:'S3',text:'独立'},
  ]),units)
  expect(parse([1,2])[0][origins]).toEqual(['S1','S2'])
  for(const refs of [[],[1],[1,1,2],[2,1],[0,1,2],[1,2,3]])expect(()=>parse(refs)).toThrow(/跨组/)
})

it('reduces chapter summaries recursively with exact source sets and bounded retry splits',async()=>{
  const o=options(),r=rt()
  o.materials=Array.from({length:24},(_,i)=>({
    id:String(i),title:'章',kind:'document',documentGroup:'SECRET_DOC',text:'章'.repeat(390)+i,
  }))
  let first=true,mergedAgain=false
  r.client.chat=vi.fn(async(req:ChatRequest)=>{
    const data=JSON.parse(req.messages[1].content)
    if(!Array.isArray(data))return {id:'',role:'assistant',content:valid}
    if(first){
      first=false
      throw Object.assign(new Error('context length exceeded'),{code:'API_ERROR',statusCode:400})
    }
    const again=req.messages[0].content.includes('合并已有摘要')
    if(again)mergedAgain=true
    return {id:'',role:'assistant',content:again?'上层概念':'证'.repeat(1550)}
  })
  const result=await runDailyReview(o,r)
  expect(mergedAgain).toBe(true)
  expect(result).not.toMatch(/原资料 |资料来源|\[S\d+\]/)
  expect(JSON.stringify(vi.mocked(r.client.chat).mock.calls)).not.toContain('SECRET_DOC')
})

it('binds each knowledge point only to its local contributors across levels',()=>{
  const {rows}=freezeMaterials(Array.from({length:9},(_,i)=>({
    id:String(i),kind:'document',documentGroup:'doc',title:'匿名',text:'原文',
  })))
  const units=summaryUnits(rows,1)
  expect(units.map(unit=>unit.length)).toEqual([4,4,1])
  const children=parseCards(JSON.stringify([
    {key:'S1',points:[{refs:[1,2,3],text:'概念'},{refs:[3,4],text:'例外'}]},
    {key:'S5',points:[{refs:[1,2,3,4],text:'条件',source:'S99'}]},
    {key:'S9',text:'推论'},
  ]),units)
  expect(children[0][origins]).toEqual(['S1','S2','S3'])
  expect(children[1][origins]).toEqual(['S3','S4'])
  const parents=summaryUnits(children,2)
  expect(parents).toHaveLength(1)
  const [combined,exception]=parseCards(JSON.stringify([{key:children[0].key,points:[
    {refs:[1,3,4],text:'归纳'},{refs:[2],text:'例外'},
  ]}]),parents)
  expect(combined[origins]).toEqual(['S1','S2','S3','S5','S6','S7','S8','S9'])
  expect(exception[origins]).toEqual(['S3','S4'])
})

describe('bounded anonymous extraction format recovery',()=>{
  const chapters=(count:number)=>Array.from({length:count},(_,i)=>({
    id:String(i),kind:'document',title:'匿名',documentGroup:'SECRET_DOC',text:'资料'.repeat(400)+i,
  }))
  it.each([
    ['not JSON','invalid_json'],['{}','not_array'],['[]','unit_count'],
    ['[{}]','missing_key'],['[{"key":"SECRET"}]','unknown_key'],
    ['[{"key":"S1"},{"key":"S1"}]','duplicate_key'],
    ['[{"key":"S1"}]','missing_points'],['[{"key":"S1","points":[]}]','point_count'],
    ...[[[], 'missing_refs'],[[1],'incomplete_coverage'],[[1,1],'ref_duplicate'],
      [[2,1],'ref_order'],[[1,3],'ref_range'],[['1',2],'ref_type']].map(([refs,reason])=>[
      JSON.stringify([{key:'S1',points:[{refs,text:'SECRET'}]}]),reason,
    ]),
  ])('classifies invalid cards without echoing model content %#',(raw,reason)=>{
    const units=summaryUnits(freezeMaterials(chapters(2)).rows,1)
    expect(()=>parseCards(String(raw),units)).toThrow(expect.objectContaining({reason}))
  })
  it('retries only an empty summary and preserves the original batch',async()=>{
    const o=options(),r=rt(),store=useAgentDiagnosticsStore.getState
    o.materials=chapters(12)
    const batches:string[]=[]
    r.client.chat=vi.fn(async(req:ChatRequest)=>{
      const raw=req.messages[1].content
      if(!Array.isArray(JSON.parse(raw)))return {id:'',role:'assistant',content:valid}
      batches.push(raw)
      return {id:'',role:'assistant',content:batches.length===2?'  ':'逐项'}
    })
    store().setEnabled(true)
    try {
      const result=await runDailyReview(o,r)
      expect(batches[2]).toEqual(batches[1])
      expect(result).not.toMatch(/原资料 |资料来源|\[S\d+\]/)
      const run=store().runs[0]
      expect(run.spans[1].metadata).toMatchObject({validationFailure:'empty_text',action:'retry_format',retriesRemaining:5})
      expect(run.spans[2].metadata).toMatchObject({formatRetry:true,action:'success'})
      expect(run.metadata.failedRequestMs).toBeGreaterThan(0)
      expect(JSON.stringify(run)).not.toMatch(/SECRET|资料|逐项/)
    } finally {store().setEnabled(false);clearAgentDiagnostics()}
  })
  it('stops after one failed correction without publishing partial summaries',async()=>{
    const o=options(),r=rt()
    o.materials=chapters(12)
    vi.mocked(r.client.chat).mockResolvedValue({id:'',role:'assistant',content:''})
    await expect(runDailyReview(o,r)).rejects.toThrow(/有效摘要/)
    expect(r.client.chat).toHaveBeenCalledTimes(2)
    expect(o.onUpdate).not.toHaveBeenCalled()
  })
  it('shares six recovery slots across batches and stops on the seventh empty response',async()=>{
    const o=options(),r=rt()
    o.materials=chapters(48)
    let requests=0
    r.client.chat=vi.fn(async()=>({id:'',role:'assistant',content:++requests%2?'':'要点'}))
    await expect(runDailyReview(o,r)).rejects.toThrow(/有效摘要/)
    expect(requests).toBe(13)
    expect(o.onUpdate).not.toHaveBeenCalled()
  })
})

describe('category summaries with offline providers',()=>{
  const fixture=(count:number,kind:string,length:number)=>Array.from({length:count},(_,i)=>({
    id:kind+i,title:'匿名'+kind+i,kind,text:'证'.repeat(length)+i,
    ...(kind==='chat'?{sessionId:'SECRET',sourceMessageId:String(i),speaker:i%2?'assistant' as const:'user' as const,
      ...(i%2?{parentMessageId:String(i-1)}:{})}:{}),
  }))
  it.each(['exam','daily'] as const)('compresses 72 inputs in four calls for %s and accepts an over-target summary',async mode=>{
    const o=options(),r=rt()
    o.mode=mode
    o.materials=[...fixture(2,'document',1450),...fixture(60,'chat',110),...fixture(10,'artifact',140)]
    const estimate=estimateReviewInput(o.materials,o,r.window)
    expect(estimate.batchCount).toBe(4)
    let count=0
    r.client.chat=vi.fn(async(req:ChatRequest)=>{
      const input=JSON.parse(req.messages[1].content)
      return {id:'',role:'assistant',content:Array.isArray(input)?(++count===1?'文'.repeat(1300):'摘要'):valid}
    })
    const output=await runDailyReview(o,r)
    const calls=vi.mocked(r.client.chat).mock.calls.map(([req])=>req)
    expect(calls).toHaveLength(5)
    expect(output).not.toMatch(/原资料 |资料来源|\[S\d+\]/)
    const prompts=calls.map(req=>req.messages[0].content)
    expect(prompts[0]).toContain('原理')
    expect(prompts[1]).toContain('学习者(user)')
    expect(prompts[2]).toContain('学习者(user)')
    expect(prompts[3]).toContain('个人批注')
    expect(estimateModelTokens(prompts[4])).toBeLessThan(520)
    for(const prompt of prompts.slice(0,4)){
      expect(prompt).toContain(mode==='exam'?'备考':'日常')
      expect(estimateModelTokens(prompt)).toBeLessThan(200)
      expect(prompt).not.toMatch(/refs|points|key/)
    }
    for(const req of calls){
      const input=req.messages.reduce((n,m)=>n+8+estimateModelTokens(m.content),128)
      expect(input+req.maxTokens!).toBeLessThanOrEqual(7618)
    }
    const input=calls.slice(0,4).flatMap(req=>JSON.parse(req.messages[1].content))
    expect(input.map(row=>row.text)).toEqual(o.materials.map(m=>m.text))
    expect(input.filter(row=>row.type==='assistant')).toHaveLength(30)
    expect(input.filter(row=>row.type==='user')).toHaveLength(30)
    expect(JSON.parse(calls[4].messages[1].content).materials).toHaveLength(4)
    expect(JSON.stringify(calls)).not.toMatch(/SECRET|匿名/)
  })
  it('replays the 71-selection distribution with 69 sources and leaves short annotations untouched',async()=>{
    const o=options(),r=rt()
    const chats=fixture(40,'chat',175)
    o.materials=[...fixture(25,'document',300),...chats,...fixture(2,'annotation',30),
      ...fixture(1,'highlight',40),...fixture(1,'artifact',50),
      ...chats.slice(0,2).map(item=>({...item,kind:'artifact',id:'copy'+item.id}))]
    const estimate=estimateReviewInput(o.materials,o,8192)
    const sent:unknown[][]=[]
    let final:{kind:string;text:string}[]=[]
    r.client.chat=vi.fn(async(req:ChatRequest)=>{
      const input=JSON.parse(req.messages[1].content)
      if(!Array.isArray(input)){
        final=input.materials
        return {id:'',role:'assistant',content:valid}
      }
      sent.push(input)
      return {id:'',role:'assistant',content:sent.length<=estimate.batchCount?'要'.repeat(1150):'合并'.repeat(150)}
    })
    const result=await runDailyReview(o,r)
    expect(result).not.toMatch(/原资料 |资料来源|\[S\d+\]/)
    expect(sent).toHaveLength(estimate.batchCount+1)
    expect(sent.at(-1)).toHaveLength(2)
    expect(JSON.stringify(sent)).not.toMatch(/annotation|highlight|artifact/)
    expect(final.filter(row=>row.kind==='annotation').map(row=>row.text)).toEqual(o.materials.slice(65,67).map(m=>m.text))
  })
  it('rejects fabricated citations to original numbers outside the final groups',async()=>{
    const o=options(),r=rt()
    o.materials=fixture(20,'document',400)
    r.client.chat=vi.fn(async(req:ChatRequest)=>({id:'',role:'assistant',content:
      Array.isArray(JSON.parse(req.messages[1].content))?'摘要':valid.replace('S1','S20')}))
    await expect(runDailyReview(o,r)).rejects.toThrow(/未选择/)
    expect(JSON.stringify(vi.mocked(o.onUpdate).mock.calls)).not.toContain('[S20]')
  })
  it('bounds incremental reductions to six even when each returns only a small saving',async()=>{
    const o=options(),r=rt()
    o.materials=fixture(36,'document',2500)
    let reductions=0
    r.client.chat=vi.fn(async(req:ChatRequest)=>{
      if(req.messages[0].content.includes('合并已有摘要')){
        reductions++
        return {id:'',role:'assistant',content:'缩'.repeat(700)}
      }
      return {id:'',role:'assistant',content:'章'.repeat(500)}
    })
    await expect(runDailyReview(o,r)).rejects.toThrow(/合并摘要后仍超过/)
    expect(reductions).toBe(6)
    expect(o.onUpdate).not.toHaveBeenCalled()
  })

  it('reuses summaries on a provider overflow and caps the second final request',async()=>{
    const o=options(),r=rt()
    o.materials=fixture(20,'document',400)
    const final:ChatRequest[]=[]
    const groups:string[][]=[]
    r.client.chat=vi.fn(async(req:ChatRequest)=>{
      const input=JSON.parse(req.messages[1].content)
      if(Array.isArray(input)){
        groups.push(input.map(item=>item.text))
        return {id:'',role:'assistant',content:groups.length<=2?'概'.repeat(1400):'缩'.repeat(800)}
      }
      final.push(req)
      if(final.length===1)throw Object.assign(new Error('context length exceeded'),{code:'API_ERROR',statusCode:400})
      return {id:'',role:'assistant',content:valid}
    })
    const output=await runDailyReview(o,r)
    expect(groups).toHaveLength(3)
    expect(groups[2]).toEqual(['概'.repeat(1400),'概'.repeat(1400)])
    expect(final).toHaveLength(2)
    expect(final[1].maxTokens).toBeLessThanOrEqual(final[0].maxTokens!)
    expect(output).not.toMatch(/原资料 |资料来源|\[S\d+\]/)
  })
  it('never exceeds 54 extraction requests including recovery and reduction',async()=>{
    const o=options(),r=rt()
    o.materials=fixture(48,'document',3000)
    let count=0
    r.client.chat=vi.fn(async()=>{
      count++
      return {id:'',role:'assistant',content:count<=12 && count%2?'':'文'.repeat(180)}
    })
    await expect(runDailyReview(o,r)).rejects.toThrow(/合并摘要后仍超过/)
    expect(count).toBe(54)
    expect(o.onUpdate).not.toHaveBeenCalled()
  })

  // Anonymous counters from diagnostic 10. No provider responses or source text were captured.
  it.each([true,false])('replays the 4443-token first round with usage=%s and no repeat compression',async withUsage=>{
    const o=options(),r=rt(),store=useAgentDiagnosticsStore.getState
    o.length='standard'
    r.canDisableReasoning=true
    const chats=fixture(40,'chat',175)
    const notes=[...fixture(2,'annotation',60),...fixture(1,'highlight',60),...fixture(1,'artifact',120)]
    o.materials=[...fixture(25,'document',300),...chats,...notes,
      ...chats.slice(0,2).map(item=>({...item,kind:'artifact',id:'copy'+item.id}))]
    const sizes=[867,1035,664,812]
    const outputs=[745,977,508,536]
    const prompts=[4929,2354,4395,3612]
    const summaries=sizes.map((length,i)=>({kind:i<2?'document':'dialogue',text:'摘'.repeat(length)}))
    const materials=[...summaries,...notes].map(({kind,text},i)=>({source:'S'+(i+1),kind,text}))
    const envelope={date:o.date,learnerRequest:'',materialStage:'compacted',materials}
    const fixed=144+estimateModelTokens(generationPrompt(o,true))+estimateModelTokens(JSON.stringify(envelope))
    o.extra='要'.repeat(4443-fixed)
    let extracted=0
    const final:ChatRequest[]=[]
    r.client.chat=vi.fn(async(req:ChatRequest)=>{
      const data=JSON.parse(req.messages[1].content)
      if(Array.isArray(data)){
        const i=extracted++
        const usage=withUsage?{promptTokens:prompts[i],completionTokens:outputs[i],totalTokens:prompts[i]+outputs[i]}:undefined
        return {id:'',role:'assistant',content:summaries[i].text,finishReason:'stop',usage}
      }
      final.push(req)
      if(final.length===1)return {id:'',role:'assistant',content:'Q1 为什么？[S1]'+ '问'.repeat(86)+'\n',
        finishReason:'length',usage:withUsage?{promptTokens:3395,completionTokens:3424,totalTokens:6819}:undefined}
      return {id:'',role:'assistant',content:'## 核心知识\n卷积共享权重。\n## 参考答案\nQ1 依据所选材料。',finishReason:'stop'}
    })
    store().setEnabled(true)
    try{
      const result=await runDailyReview(o,r)
      const run=store().runs[0]
      expect(run.metadata).toMatchObject({stage:'completed',round1After:4443,borrowedTokens:101,
        reductions:0,finalLinkedInputs:69,recoveryRequests:0})
      expect(extracted).toBe(4)
      expect(final.map(req=>req.reasoningMode)).toEqual(['off','off'])
      expect(final[1].messages.slice(0,2)).toEqual(final[0].messages)
      expect(final[1].messages[2].role).toBe('assistant')
      expect(result).not.toMatch(/原资料 |资料来源|\[S\d+\]/)
      expect(final[0].maxTokens).toBe(withUsage?3481:3175)
      expect(run.spans.at(-1)?.metadata?.inputTokens).toBe(4443+139)
      expect(final[1].maxTokens).toBe(withUsage?3482:3036)
      for(const span of run.spans.slice(-2)){
        const {inputTokens,max_tokens,inputCredit}=span.metadata!
        expect(Number(inputTokens)+Number(max_tokens)).toBeLessThanOrEqual(8192-128)
        expect(Number(inputTokens)+Number(max_tokens)-Number(inputCredit)).toBeLessThanOrEqual(7618)
        if(!withUsage)expect(inputCredit).toBe(0)
      }
    }finally{store().setEnabled(false);clearAgentDiagnostics()}
  })
  it('bounds elasticity, flags the 9 and 52 token gains and ignores dubious usage',()=>{
    expect(compactedLimit(4342,3276)).toBe(4505)
    expect(compactedLimit(10000,8000)).toBe(10256)
    expect(lowCompressionGain(1902,9)).toBe(true)
    expect(lowCompressionGain(1476,52)).toBe(true)
    expect(lowCompressionGain(423,188)).toBe(false)
    for(const usage of [undefined,0,-1,NaN,Infinity,2,745.2]){
      expect(promptCredit(4194,usage)).toBe(0)
      expect(summaryCredit(867,usage)).toBe(0)
    }
    expect(promptCredit(4194,3395)).toBe(599)
    expect(promptCredit(4194,4500)).toBe(-306)
  })
  it('does not send a low-gain result for another pass when still over budget',async()=>{
    const o=options(),r=rt()
    o.materials=fixture(20,'document',400)
    let attempts=0
    r.client.chat=vi.fn(async()=>({id:'',role:'assistant',content:'文'.repeat(++attempts<=2?2200:4380)}))
    await expect(runDailyReview(o,r)).rejects.toThrow(/合并摘要后仍超过/)
    expect(attempts).toBe(3)
    expect(o.onUpdate).not.toHaveBeenCalled()
  })

  it('charges higher measured input against a continuation and rejects a forged group citation',async()=>{
    const o=options(),r=rt()
    o.materials=fixture(20,'document',400)
    r.canDisableReasoning=true
    let calls=0
    const costs:number[]=[]
    r.client.chat=vi.fn(async(req:ChatRequest)=>{
      if(Array.isArray(JSON.parse(req.messages[1].content)))return {id:'',role:'assistant',content:'章'.repeat(1600)}
      const input=req.messages.reduce((n,m)=>n+8+estimateModelTokens(m.content),128)
      costs.push(input+req.maxTokens!)
      if(!calls++)return {id:'',role:'assistant',content:'Q1 为什么？[S1]\n',finishReason:'length',
        usage:{promptTokens:input+350,completionTokens:3000,totalTokens:input+3350}}
      return {id:'',role:'assistant',content:'## 核心知识\n卷积共享权重。\n## 参考答案\nQ1 依据[S20]。',finishReason:'stop'}
    })
    await expect(runDailyReview(o,r)).rejects.toThrow(/未选择/)
    expect(costs).toHaveLength(2)
    expect(costs[1]).toBeLessThanOrEqual(7618-350)
    expect(JSON.stringify(vi.mocked(o.onUpdate).mock.calls)).not.toContain('[S20]')
  })
})

it('only offers ordinary-mode Review recovery when the exact official reasoning adapter can disable thinking',()=>{
 const target={provider:'openai',protocol:'openai-chat',baseUrl:'https://api.openai.com/v1'} as const
 expect(canDisableReviewReasoning({...target,chatModel:'gpt-6-luna'})).toBe(true)
 expect(canDisableReviewReasoning({...target,chatModel:'o3'})).toBe(false)
 expect(canDisableReviewReasoning({...target,baseUrl:'https://gateway.example/v1',chatModel:'o3'})).toBe(false)
})

it('rejects an output parameter error even if its message echoes context overflow wording', async()=>{
 const r=rt(),o=options()
 r.observeOverflow=vi.fn()
 r.resizeOnFirstOverflow=true
 r.client.chat=vi.fn(async()=>{throw Object.assign(new Error(JSON.stringify({error:{type:'invalid_request_error',param:'max_tokens',message:'context length exceeded'}})),{code:'API_ERROR',statusCode:400})})
 await expect(runDailyReview(o,r)).rejects.toThrow()
 expect(r.client.chat).toHaveBeenCalledTimes(1)
 expect(r.observeOverflow).not.toHaveBeenCalled()
})
