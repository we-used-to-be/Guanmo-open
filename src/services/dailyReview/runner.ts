export {getDailyReviewError} from './errors'
import {ReviewRunError} from './errors'
import {getAiClient,getAiConfig} from '../ai/aiClient'
import {estimateModelTokens} from '../ai/contextBudget'
import type {AiProvider,ChatRequest,ModelMessage} from '../ai/types'
import {freezeMaterials,parseCards,splitEvidence,size,type ReviewMaterial,type Evidence} from './context'
import {extractPrompt,generationPrompt,type ReviewOptions} from './prompt'
import {formatSources,inertMarkdown,prepareReviewDraft,verifyReview} from './output'

export type {ReviewMaterial} from './context'
export type ReviewBudgetOptions = ReviewOptions & {deep:boolean}
export interface ReviewRun extends ReviewBudgetOptions {
  materials: readonly ReviewMaterial[]
  signal: AbortSignal
  onStatus?: (status:string)=>void
  onUpdate:(markdown:string)=>void
}
export interface ReviewRuntime {client:Pick<AiProvider,'chat'|'streamChat'>;window:number;stream:boolean;authorizationHost?:HTMLDialogElement}
function check(signal:AbortSignal) {if (signal.aborted) throw new DOMException('生成已停止','AbortError')}
function messages(system:string, input:unknown):ModelMessage[] {
  return [{role:'system',content:system},{role:'user',content:JSON.stringify(input)}]
}
const reqSize=(m:ModelMessage[])=>m.reduce((v,x)=>v+8+estimateModelTokens(x.content),128)
const headline=(date:string)=>'# '+date+' · 今日回顾\n\n'
const validDate = (date:string) => /^\d{4}-\d{2}-\d{2}$/.test(date)
function generationBudget(options:ReviewBudgetOptions, configuredWindow:number) {
  const window=Number.isSafeInteger(configuredWindow)&&configuredWindow>0 ? configuredWindow : 8192
  const reserve=Math.min(Math.floor(window*0.4), {short:2200,standard:3500,detailed:6000}[options.length]+(options.deep?1000:0))
  const limit=window-reserve-Math.max(128,Math.ceil(window*.07))
  const prompt=generationPrompt(options)
  const date=options.date, learnerRequest=options.extra?.trim()||''
  // These fields are data, not extra system messages. Use the same request in
  // budget preflight and generation, including the complete JSON envelope.
  const generation=(material:Evidence[],stage:'selected'|'compacted')=>messages(prompt,{
    date, learnerRequest, materialStage:stage, materials:material,
  })
  return {reserve,limit,generation}
}

export type ReviewSupplementSkipReason = 'base-compaction' | 'base-invalid' | 'supplement-budget' | 'invalid-supplement'
const MAX_SUPPLEMENT_PARTS = 6
const MAX_SUPPLEMENT_TOKENS = 1500

/**
 * Choose whole, already authorized document sections, after the user's original
 * materials. Additions never trigger the runner's compaction path. No model,
 * configuration, file, state or UI access occurs in this preflight.
 */
export function fitReviewSupplements<T extends ReviewMaterial>(
  base:readonly ReviewMaterial[], proposed:readonly T[], options:ReviewBudgetOptions, window:number,
):{included:T[];omitted:number;reason?:ReviewSupplementSkipReason} {
  const none=(reason:ReviewSupplementSkipReason)=>({included:[],omitted:proposed.length,reason})
  let calculation:ReturnType<typeof generationBudget>
  let baseCost:number
  try {
    if(!validDate(options.date)||!['short','standard','detailed'].includes(options.length)||!['exam','daily'].includes(options.mode))return none('base-invalid')
    calculation=generationBudget(options,window)
    baseCost=reqSize(calculation.generation(freezeMaterials(base).rows,'selected'))
  } catch {
    // Do not replace an invalid base with supplements; the original runner will
    // report its ordinary typed error if the user proceeds with the base only.
    return none('base-invalid')
  }
  const {limit,generation}=calculation
  if(baseCost>limit)return none('base-compaction')
  const budget=Math.min(MAX_SUPPLEMENT_TOKENS,Math.floor(limit*.1),limit-baseCost)
  if(budget<=0)return none('supplement-budget')
  // Empty additions are a base-only preflight, so the caller can skip file I/O.
  if(!proposed.length)return {included:[],omitted:0}
  const included:T[]=[]
  const ids=new Set(base.map(material=>material.id))
  let reason:ReviewSupplementSkipReason|undefined
  for(const part of proposed.slice(0,MAX_SUPPLEMENT_PARTS)){
    // Reject chat identity here so an addition cannot relabel, reorder or
    // collapse a selected original via freezeMaterials' conversation grouping.
    if(!part||typeof part.id!=='string'||!part.id||ids.has(part.id)||typeof part.title!=='string'
      || !['document','chapter'].includes(part.kind)||typeof part.text!=='string'||!part.text.trim()
      || part.sourceMessageId!==undefined||part.sessionId!==undefined||part.speaker!==undefined
      || (part.sourceLabel!==undefined&&typeof part.sourceLabel!=='string')){
      reason??='invalid-supplement'
      continue
    }
    // JSON encoding can add overhead, but cannot make text larger than this
    // upper UTF-16 bound fit. This avoids large speculative candidate copies.
    if(part.text.trim().length>budget*4){reason??='supplement-budget';continue}
    const candidate={...part}
    try {
      const total=reqSize(generation(freezeMaterials([...base,...included,candidate]).rows,'selected'))
      if(total<=limit && total-baseCost<=budget){
        included.push(candidate)
        ids.add(part.id)
      } else reason??='supplement-budget'
    } catch {reason??='supplement-budget'}
  }
  if(proposed.length>MAX_SUPPLEMENT_PARTS)reason??='supplement-budget'
  return {included,omitted:proposed.length-included.length,...(reason?{reason}:{})}
}

export async function runDailyReview(o:ReviewRun, runtime?:ReviewRuntime):Promise<string> {
  check(o.signal)
  if (!validDate(o.date)) throw new ReviewRunError('日期格式错误。')
  const {rows,ledger}=freezeMaterials(o.materials)
  const cfg=getAiConfig()
  if (!runtime && (!cfg || cfg.protocol!=='openai-chat')) throw new ReviewRunError('请先在 AI 设置中配置能对话的模型。')
  const rt=runtime ?? {client:getAiClient(),window:cfg!.maxContextLength,stream:cfg!.streamEnabled,authorizationHost:undefined}
  const {reserve,limit,generation}=generationBudget(o,rt.window)
  const write=(s:string)=>{check(o.signal);o.onUpdate(headline(o.date)+prepareReviewDraft(s,ledger))}
  const status=(s:string)=>{check(o.signal);o.onStatus?.(s)}
  const sendLocal=async (m:ModelMessage[],extract:boolean,maxTokens:number) => {
    check(o.signal)
    if(reqSize(m)>limit) throw new ReviewRunError('实际请求超出当前预算，请缩小材料范围；未静默截断。')
    const req:ChatRequest={messages:m,maxTokens,temperature:extract ? 0.15 : 0.35,reasoningMode:!extract&&o.deep?'on':'off',signal:o.signal,authorizationHost:rt.authorizationHost,
      onReasoningUnavailable:why=>status(why==='fallback'?'深度思考参数被拒，已按普通模式重试成功':'该模型无法明确启用深度思考，使用普通模式')}
    let content=''
    const bound=()=>{if(content.length>maxTokens*16+4096)throw new ReviewRunError('模型输出超出安全上限，已停止接收。')}
    if (!extract && rt.stream) {
      let done=false,last=-Infinity
      for await (const part of rt.client.streamChat(req)) {
        check(o.signal)
        if(part.toolCallDeltas?.length)throw new ReviewRunError('回顾不执行工具调用。')
        content+=part.content;bound()
        if(content && performance.now()-last>90){write(content);last=performance.now()}
        if(part.done){done=!part.incomplete;break}
      }
      check(o.signal);if(content)write(content)
      if(!done)throw new ReviewRunError('模型输出中断，已保留收到的草稿。')
    } else {
      const response=await rt.client.chat(req);check(o.signal)
      if(response.toolCalls?.length)throw new ReviewRunError('回顾不执行工具调用。')
      content=response.content;bound()
      if (!extract && content) write(content)
      if(response.incomplete)throw new ReviewRunError('本次输出未完整结束，请减少材料或重试。')
    }
    return content
  }
  // Raw gateway errors may echo the request. Expose only our own diagnostic or an
  // error class/status; never forward provider bodies or log learning material.
  const send=async(m:ModelMessage[],extract:boolean,maxTokens:number) => {
    try {return await sendLocal(m,extract,maxTokens)} catch(error) {
      check(o.signal)
      const e=error as {message?:string; status?:number; statusCode?:number;name?:string}
      if(error instanceof ReviewRunError)throw error
      if(e?.name==='AbortError')throw new ReviewRunError('模型请求已超时或停止，草稿已保留。')
      const code=e?.status??e?.statusCode
      if(code===401||code===403||e?.name==='AiAuthError')throw new ReviewRunError('当前模型鉴权失败，请检查现有模型配置。')
      if(code===429)throw new ReviewRunError('模型当前限流，请稍后重试；已保留草稿。')
      throw new ReviewRunError('模型未能完成请求，请检查连接和模型窗口后重试；已保留草稿。')
    }
  }
  let evidence=rows
  if (reqSize(generation(rows,'selected'))>limit) {
    const budget=limit-reqSize(messages(extractPrompt,[]))-64
    const batches=splitEvidence(rows,budget)
    const cards:typeof rows=[]
    for(let i=0;i<batches.length;i++) {
      const batch=batches[i]
      status('正在提炼所选材料 '+(i+1)+'/'+batches.length)
      const expected=Math.min(reserve,Math.max(256,Math.ceil(size(batch)*.45)))
      const result=await send(messages(extractPrompt,batch),true,expected)
      cards.push(...parseCards(result,batch))
    }
    evidence=cards
    if(reqSize(generation(evidence,'compacted'))>limit)throw new ReviewRunError('所有证据均已提炼，但合并仍超过上下文；请减少材料或提高当前模型窗口。')
  }
  status(rt.stream?'正在生成回顾':'正在生成回顾（当前配置整篇返回）')
  const body=await send(generation(evidence,evidence===rows?'selected':'compacted'),false,reserve)
  check(o.signal);verifyReview(body,ledger)
  const result=headline(o.date)+inertMarkdown(body)+formatSources(ledger)
  o.onUpdate(result)
  return result
}
