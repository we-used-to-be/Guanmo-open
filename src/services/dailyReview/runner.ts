import {ReviewRequestMetrics} from './requestMetrics'
import {reviewRuntimeContext} from '../ai/reviewModelContext'
import {reviewBatchDigest,reviewSelectionDigest,type ReviewSummaryReuse} from './summaryCache'
import { duringReview } from '../updateBusy'
export {getDailyReviewError} from './errors'
import {startAgentTrace,startAgentTraceSpan,finishAgentTrace,finishAgentTraceSpan,type AgentTraceMetadata} from '../devAgentDiagnostics'
import {ReviewRunError,reduceMaterials} from './errors'
import {getAiClient,getAiConfig} from '../ai/aiClient'
import {estimateModelTokens, isModelContextOverflowError, getModelContextOverflowWindow} from '../ai/contextBudget'
import type {AiConfig,AiProvider,ChatRequest,ChatResponse,ModelMessage} from '../ai/types'
import {applyReasoningMode,adaptOfficialOpenAIRequest} from '../ai/reasoningAdapter'
import {freezeMaterials,splitEvidence,size,origins,type ReviewMaterial,type Evidence} from './context'
import {compactedLimit,lowCompressionGain,promptCredit,summaryCredit,aggregate,categoryOf,groupLedger,nextReduction,planGroups,sourceIds,summaryInput,type SummaryNode} from './compression'
import {summaryPrompt,generationPrompt,type ReviewOptions} from './prompt'
import {copyReviewDocument,documentLinks} from './documentLinks'
import {prepareReviewDraft,layoutReviewDraft,formatReviewDocument,requireReviewKnowledge} from './output'

export type {ReviewMaterial} from './context'
export type ReviewBudgetOptions = ReviewOptions & {deep:boolean}
export interface ReviewRun extends ReviewBudgetOptions {
  materials: readonly ReviewMaterial[]
  signal: AbortSignal
  hasApprovedSupplements?: boolean
  onStatus?: (status:string)=>void
  onUpdate:(markdown:string)=>void
}
export interface ReviewRuntime {client:Pick<AiProvider,'chat'|'streamChat'>;window:number;modelWindow?:number;maxOutputTokens?:number;summaryReuse?:ReviewSummaryReuse;stream:boolean;canDisableReasoning?:boolean;authorizationHost?:HTMLDialogElement;observeOverflow?:(reported?:number)=>void;resizeOnFirstOverflow?:boolean}
/** Only offer an ordinary-mode retry if the frozen adapter sends an explicit off switch. */
export function canDisableReviewReasoning(config:Pick<AiConfig,'provider'|'chatModel'> & Partial<Pick<AiConfig,'protocol'|'baseUrl'>>):boolean {
  const body:Record<string,unknown>={}
  if(adaptOfficialOpenAIRequest(config,body,'off')!==undefined)return body.reasoning_effort==='none'
  applyReasoningMode(config.provider,config.chatModel,body,'off')
  return Object.keys(body).length>0
}
function check(signal:AbortSignal) {if (signal.aborted) throw new DOMException('生成已停止','AbortError')}
function messages(system:string, input:unknown):ModelMessage[] {
  return [{role:'system',content:system},{role:'user',content:JSON.stringify(input)}]
}
const reqSize=(m:ModelMessage[])=>m.reduce((v,x)=>v+8+estimateModelTokens(x.content),128)
const headline=(date:string)=>'# '+date+' · 今日回顾\n\n'
const validDate = (date:string) => /^\d{4}-\d{2}-\d{2}$/.test(date)
class ReviewOutputLimitError extends ReviewRunError {
  constructor(readonly partial:string, readonly maxTokens:number, readonly usage?:ChatResponse['usage']) { super('length') }
  diagnostic(window:number) {
    if(!import.meta.env.DEV)return ''
    const number=(value:unknown): value is number => typeof value==='number' && Number.isSafeInteger(value) && value>=0
    const usage=this.usage
    const actual=number(usage?.promptTokens)&&number(usage?.completionTokens)
      ? `，服务报告输入 ${usage.promptTokens} / 输出 ${usage.completionTokens} Token` : ''
    return `（length；窗口 ${window}，请求输出上限 ${this.maxTokens} Token${actual}）`
  }
}
const MAX_EXTRACTION_REQUESTS=54
const MAX_EXTRACTION_RECOVERIES=6
class DeferredExtraction {
  constructor(readonly resume:()=>Promise<Evidence[]>) {}
}
class EmptySummaryError extends ReviewRunError {
  constructor(){super(import.meta.env.DEV?'提炼未返回有效摘要，未生成缺漏的回顾。':'','未能整理出回顾内容。请选取重点章节后重试。')}
}
class ReviewContextOverflowError extends ReviewRunError {
  constructor() { super(import.meta.env.DEV?'模型报告上下文超限，请减少材料或检查模型窗口设置。':'','服务商报告上下文超限。请核对当前模型的窗口设置，或减少选材后重试。') }
}
class ReviewResize extends ReviewRunError {
  constructor(readonly window:number){super('', '模型实际窗口较小，请缩小选材后重试。')}
}
function incompleteError(reason?:string, partial='', maxTokens=0, usage?:ChatResponse['usage']):ReviewRunError {
  if (reason==='length') return new ReviewOutputLimitError(partial,maxTokens,usage)
  if (reason === 'content_filter') return new ReviewRunError(import.meta.env.DEV?'模型因内容过滤停止，已保留收到的草稿。':'','AI 服务未能处理这次选材。请调整学习材料后重试。')
  return new ReviewRunError(import.meta.env.DEV?'模型输出中断或未完整结束，已保留收到的草稿。':'','生成过程中连接中断。请检查网络后重试。')
}
function generationBudget(options:ReviewBudgetOptions, configuredWindow:number,maxOutput?:number) {
  const window=Number.isSafeInteger(configuredWindow)&&configuredWindow>0 ? configuredWindow : 8192
  // Reasoning tokens can consume the provider's output allowance as well.
  // Context space and the provider's single-response ceiling are independent.
  const responseLimit=maxOutput !== undefined && Number.isSafeInteger(maxOutput) && maxOutput>0 ? maxOutput : Infinity
  const preferredOutput=(deep:boolean)=>Math.min(responseLimit,8192,{short:2200,standard:3500,detailed:6000}[options.length]+(deep?3000:0))
  const reserve=Math.min(Math.floor(window*.4),preferredOutput(options.deep))
  const capacity=window-Math.max(128,Math.ceil(window*.07))
  const limit=capacity-reserve
  const prompt=generationPrompt(options),compactPrompt=generationPrompt(options,true)
  const date=options.date, learnerRequest=options.extra?.trim()||''
  // These fields are data, not extra system messages. Use the same request in
  // budget preflight and generation, including the complete JSON envelope.
  const generation=(material:Evidence[],stage:'selected'|'compacted',instruction=learnerRequest)=>messages(stage==='selected'?prompt:compactPrompt,{
    date, learnerRequest:instruction, materialStage:stage, materials:stage==='selected'?material:material.map((row,i)=>({
      source:'S'+(i+1),kind:row.kind,text:row.text,
    })),
  })
  const inputCost=(rows:Evidence[],stage:'selected'|'compacted')=>reqSize(generation(rows,stage))
  const fixedCost=(rows:Evidence[])=>inputCost(rows.map(row=>({...row,text:''})),'compacted')
  const extraction=(rows:Evidence[],target:number,merge:boolean)=>
    messages(summaryPrompt(categoryOf(rows[0]),options.mode,target,merge),summaryInput(rows))
  const overhead=Math.max(...(['document','dialogue','reading'] as const).map(category=>
    reqSize(messages(summaryPrompt(category,options.mode,99999999,true),[]))))
  // Reserve response space independently from the final review's reasoning budget.
  const partition=(rows:Evidence[],forced=false)=>planGroups(rows,
    Math.floor((capacity-Math.min(responseLimit,4096,Math.ceil(capacity*.28))-overhead-64)*(forced ? .65 : 1)),limit,forced)
  return {window,reserve,capacity,limit,responseLimit,preferredOutput,generation,inputCost,fixedCost,partition,extraction}
}

const textCost=(rows:Evidence[])=>rows.reduce((sum,row)=>sum+estimateModelTokens(JSON.stringify(row.text).slice(1,-1)),0)

export function estimateReviewInput(materials: readonly ReviewMaterial[], options: ReviewBudgetOptions, window: number, maxOutput?:number) {
  const budget = generationBudget(options, window, maxOutput)
  const rows = freezeMaterials(materials).rows
  const tokens = budget.inputCost(rows, 'selected')
  const requiresCompaction = tokens > budget.limit
  const batchCount = requiresCompaction ? budget.partition(rows).batches.length : 0
  return { tokens, limit: budget.limit, requiresCompaction, batchCount }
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
  base:readonly ReviewMaterial[], proposed:readonly T[], options:ReviewBudgetOptions, window:number, maxOutput?:number,
):{included:T[];omitted:number;reason?:ReviewSupplementSkipReason} {
  const none=(reason:ReviewSupplementSkipReason)=>({included:[],omitted:proposed.length,reason})
  let calculation:ReturnType<typeof generationBudget>
  let baseCost:number
  try {
    if(!validDate(options.date)||!['short','standard','detailed'].includes(options.length)||!['exam','daily'].includes(options.mode))return none('base-invalid')
    calculation=generationBudget(options,window,maxOutput)
    baseCost=calculation.inputCost(freezeMaterials(base).rows,'selected')
  } catch {
    // Do not replace an invalid base with supplements; the original runner will
    // report its ordinary typed error if the user proceeds with the base only.
    return none('base-invalid')
  }
  const {limit,inputCost}=calculation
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
    const candidate=copyReviewDocument(part,{...part})
    try {
      const total=inputCost(freezeMaterials([...base,...included,candidate]).rows,'selected')
      if(total<=limit && total-baseCost<=budget){
        included.push(candidate)
        ids.add(part.id)
      } else reason??='supplement-budget'
    } catch {reason??='supplement-budget'}
  }
  if(proposed.length>MAX_SUPPLEMENT_PARTS)reason??='supplement-budget'
  return {included,omitted:proposed.length-included.length,...(reason?{reason}:{})}
}

export function runDailyReview(o:ReviewRun, runtime?:ReviewRuntime):Promise<string> {
  return duringReview(async()=>{
    try {return await executeDailyReview(o,runtime)}
    catch(error) {
      if(!(error instanceof ReviewResize) || !runtime || o.signal.aborted)throw error
      o.onStatus?.('正在缩小本轮请求预算')
      return executeDailyReview(o,{...runtime,window:error.window,resizeOnFirstOverflow:false})
    }
  })
}

async function executeDailyReview(o:ReviewRun, runtime?:ReviewRuntime):Promise<string> {
  check(o.signal)
  if (!validDate(o.date)) throw new ReviewRunError(import.meta.env.DEV?'日期格式错误。':'','请重新选择回顾日期。')
  const {rows,ledger:originalLedger}=freezeMaterials(o.materials)
  let ledger=originalLedger
  const cfg=getAiConfig()
  if (!runtime && (!cfg || cfg.protocol!=='openai-chat')) throw new ReviewRunError(import.meta.env.DEV?'请先在 AI 设置中配置能对话的模型。':'','无法连接当前模型。请在 AI 设置中检查服务地址和密钥后重试。')
  const rt:ReviewRuntime=runtime ?? (() => {
    const capability=reviewRuntimeContext(cfg!)
    return {client:getAiClient(),window:capability.effectiveWindow,modelWindow:capability.modelWindow,maxOutputTokens:capability.maxOutputTokens,
      stream:cfg!.streamEnabled,canDisableReasoning:canDisableReviewReasoning(cfg!)}
  })()
  const reuse=rt.summaryReuse
  const lease=reuse?.cache.begin()
  const isCurrent=()=>lease===undefined || reuse!.cache.isCurrent(lease)
  const checkActive=()=>{
    check(o.signal)
    if(!isCurrent())throw new DOMException('生成已被替换','AbortError')
  }
  const plan=generationBudget(o,rt.window,rt.maxOutputTokens)
  const {window,reserve,capacity,limit,preferredOutput,generation,inputCost,fixedCost,partition}=plan
  const elasticLimit=compactedLimit(limit,reserve)
  const originalTokens=inputCost(rows,'selected')
  const runId=import.meta.env.DEV ? startAgentTrace({metadata:{
    source:originalTokens>limit?'dailyReview.extract':'dailyReview.generate',
    modelWindow:rt.modelWindow??null,effectiveWindow:window,window,capacity,reserve,limit,elasticLimit,originalTokens,selectedCount:o.materials.length,sourceCount:rows.length,
    generationFixedCost:fixedCost(rows),forced:false,
  }}) : undefined
  const metrics=runId ? new ReviewRequestMetrics() : undefined
  const summary:AgentTraceMetadata={localSummaryCacheHits:0,localSummaryCacheMisses:0}
  let stage='preflight'
  let success=false
  let successfulRequestMs=0,failedRequestMs=0
  let visibleOutputStarted=false, attempts=0
  const write=(s:string)=>{
    checkActive()
    const text=prepareReviewDraft(s,ledger)
    if(text.trim()){
      visibleOutputStarted=true
      o.onUpdate(headline(o.date)+layoutReviewDraft(text,ledger))
    }
  }
  const status=(s:string)=>{checkActive();o.onStatus?.(s)}
  const credits=new WeakMap<Evidence,number>()
  const requestCredits=new WeakMap<ModelMessage[],number>()
  // Never exhaust the configured window even under the unadjusted estimate.
  const setCredit=(m:ModelMessage[],amount:number)=>{
    requestCredits.set(m,Math.min(amount,window-128-capacity))
  }
  const outputBudget=(m:ModelMessage[],wanted:number)=>
    Math.min(plan.responseLimit,wanted,capacity-reqSize(m)+(requestCredits.get(m)??0))
  const confirmedRequests=new WeakSet<ModelMessage[]>()
  const confirmedRows=new WeakSet<Evidence>()
  const responseTokens=new WeakMap<ModelMessage[],number>()
  // Sequential attempts share only numeric counters and allowlisted response fields.
  let generationTrace:AgentTraceMetadata|undefined
  let extractionTrace:AgentTraceMetadata|undefined
  const recordUsage=(trace:AgentTraceMetadata|undefined,usage:ChatResponse['usage'],reason?:string)=>{
    if(!runId)return
    metrics?.record(usage)
    if(trace){
      const count=(n?:number)=>typeof n==='number' && Number.isSafeInteger(n) && n>=0 ? n : null
      trace.prompt_tokens=count(usage?.promptTokens)
      trace.completion_tokens=count(usage?.completionTokens)
      trace.finish_reason=reason==null ? null :
        ['stop','length','content_filter','tool_calls','function_call','insufficient_system_resource'].includes(reason) ? reason : 'other'
    }
  }
  const sendLocal=async (m:ModelMessage[],extract:boolean,maxTokens:number,prefix:string,deep:boolean,recovery:boolean) => {
    checkActive()
    if(maxTokens<1 || outputBudget(m,maxTokens)<maxTokens) throw new ReviewRunError(import.meta.env.DEV?'实际请求超出当前预算，请缩小材料范围；未静默截断。':'',reduceMaterials)
    if(metrics){
      if(extract) metrics.extraction++
      else {metrics.generation++; if(prefix)metrics.continuations++}
    }
    const req:ChatRequest={strictReviewTransport:true,onReviewCompatibilityRetry:metrics?()=>{metrics.compatibleRetries++}:undefined,messages:m,maxTokens,temperature:extract ? 0.15 : 0.35,reasoningMode:!extract&&deep?'on':'off',reviewReasoningRetry:!o.hasApprovedSupplements&&!recovery,signal:o.signal,authorizationHost:rt.authorizationHost,
      onReasoningUnavailable:runId ? why=>{
        if(generationTrace && !o.signal.aborted)generationTrace.reasoningCapability=why
      } : undefined}
    let content=''
    const bound=()=>{if(content.length>maxTokens*16+4096)throw new ReviewRunError(import.meta.env.DEV?'模型输出超出安全上限，已停止接收。':'')}
    if (!extract && rt.stream) {
      let done=false,last=-Infinity,finishReason:string|undefined,usage:ChatResponse['usage']
      try {
        for await (const part of rt.client.streamChat(req)) {
          checkActive()
          if(part.toolCallDeltas?.length)throw new ReviewRunError(import.meta.env.DEV?'回顾不执行工具调用。':'')
          if(typeof part.content!=='string' || part.content.length+content.length>maxTokens*16+4096)throw new ReviewRunError(import.meta.env.DEV?'模型输出超出接收范围，已停止接收。':'')
          content+=part.content
          usage=part.usage??usage
          if(content && performance.now()-last>90){write(prefix+content);last=performance.now()}
          if(part.done){finishReason=part.finishReason;done=!part.incomplete && (!finishReason || finishReason==='stop');break}
        }
      } catch(error) {
        // Flush coalesced text on a failed stream, but never write after cancellation.
        if(content && !o.signal.aborted){
          write(prefix+content)
          // The provider already delivered part of the final draft. Restarting
          // as extraction could overwrite it and misrepresent completion.
          if(!(error instanceof ReviewRunError))throw new ReviewRunError(import.meta.env.DEV?'模型输出中断，已保留收到的草稿。':'','生成过程中连接中断。请检查网络后重试。')
        }
        throw error
      }
      checkActive();if(content)write(prefix+content)
      recordUsage(generationTrace,usage,finishReason)
      if(!done)throw incompleteError(finishReason,content,maxTokens,usage)
    } else {
      const trace=extract ? extractionTrace : generationTrace
      if(runId && trace)trace.max_tokens=req.maxTokens
      if(extract){confirmedRequests.delete(m);responseTokens.delete(m)}
      const response=await rt.client.chat(req)
      if(extract && response.usage)responseTokens.set(m,response.usage.completionTokens)
      recordUsage(trace,response.usage,response.finishReason)
      checkActive()
      if(response.toolCalls?.length)throw new ReviewRunError(import.meta.env.DEV?'回顾不执行工具调用。':'')
      if(typeof response.content!=='string')throw new ReviewRunError(import.meta.env.DEV?'模型返回了不支持的内容格式。':'')
      content=response.content;bound()
      if (!extract && content) write(prefix+content)
      if(response.incomplete || (response.finishReason && response.finishReason!=='stop'))throw incompleteError(response.finishReason,content,maxTokens,response.usage)
      if(extract && response.finishReason==='stop')confirmedRequests.add(m)
    }
    return content
  }
  // Raw gateway errors may echo the request. Expose only our own diagnostic or an
  // error class/status; never forward provider bodies or log learning material.
  const send=async(m:ModelMessage[],extract:boolean,maxTokens:number,prefix='',deep=o.deep,recovery=false) => {
    const started=runId?performance.now():0
    if(runId && !extract)generationTrace={inputTokens:reqSize(m),inputCredit:requestCredits.get(m)??0,max_tokens:maxTokens,deep,recovery}
    const span=runId && generationTrace?startAgentTraceSpan(runId,'dailyReview.generate',generationTrace):undefined
    try {
      attempts++
      const result=await sendLocal(m,extract,maxTokens,prefix,deep,recovery)
      if(runId && !extract)successfulRequestMs+=performance.now()-started
      if(span)finishAgentTraceSpan(runId,span,'success')
      return result
    } catch(error) {
      if(runId && !extract)failedRequestMs+=performance.now()-started
      if(span)finishAgentTraceSpan(runId,span,o.signal.aborted?'cancelled':'error')
      checkActive()
      const e=error as {message?:string; status?:number; statusCode?:number;name?:string}
      if(error instanceof ReviewRunError)throw error
      if(e?.name==='AbortError'||e?.name==='TimeoutError')throw new ReviewRunError(import.meta.env.DEV?'模型请求已超时或停止，草稿已保留。':'','生成过程中连接中断。请检查网络后重试。')
      const code=e?.status??e?.statusCode
      if(code===401||code===403||e?.name==='AiAuthError')throw new ReviewRunError(import.meta.env.DEV?'当前模型鉴权失败，请检查现有模型配置。':'','无法连接当前模型。请在 AI 设置中检查服务地址和密钥后重试。')
      if(code===429)throw new ReviewRunError(import.meta.env.DEV?'模型当前限流，请稍后重试；已保留草稿。':'','AI 服务暂时繁忙，请稍后再生成回顾。')
      // Reject on unrelated HTTP statuses or structured moderation signals even
      // if an echoed user string happens to mention a context limit.
      if(typeof e?.message==='string' && e.message.trimStart().startsWith('{')){
        try {
          const data=JSON.parse(e.message).error
          if(data && typeof data==='object') {
            const kind=String(data.code||data.type||'')
            if(/filter|moderation|policy|safety/i.test(kind+' '+String(data.type||'')))throw incompleteError('content_filter')
          }
        } catch(parseError){if(parseError instanceof ReviewRunError)throw parseError}
      }
      if((code===undefined||[400,413,422].includes(code)) && isModelContextOverflowError(error)){
        if(!visibleOutputStarted && !prefix) {
          const reported=getModelContextOverflowWindow(error)
          rt.observeOverflow?.(reported)
          // Only a first-request rejection may replan the whole selection.
          // Later failures use existing bounded in-run recovery; never redo
          // successful extraction or replay a draft/approved supplement.
          if(rt.resizeOnFirstOverflow && attempts===1 && !o.hasApprovedSupplements){
            const smaller=reported&&reported<window?reported:Math.max(512,Math.floor(window/2))
            if(smaller<window)throw new ReviewResize(smaller)
          }
        }
        throw new ReviewContextOverflowError()
      }
      throw new ReviewRunError(import.meta.env.DEV?'模型未能完成请求，请检查连接和模型窗口后重试；已保留草稿。':'','生成过程中连接中断。请检查网络后重试。')
    } finally {
      generationTrace=undefined
    }
  }
  let selectionHash:Promise<string|undefined>|undefined
  const compact=async(initial:Evidence[],forced:boolean)=>{
    // Hash only when extraction is required. An unbound caller (or missing
    // Web Crypto) still gets the original no-cache flow.
    const scope=reuse && !o.hasApprovedSupplements ? await (selectionHash??=
      reviewSelectionDigest(o.materials,reuse,o.date,window,rt.maxOutputTokens,rt.modelWindow)) : undefined
    checkActive()
    stage='extract'
    if(runId)Object.assign(summary,{source:'dailyReview.extract',forced})
    const {batches,preserved}=partition(initial,forced)
    if(runId)summary.initialExtractionBatches=batches.length
    let recoveryRequests=0,extractionRequests=0
    const extractBatch=async(batch:Evidence[],depth:number,round:number,batchNumber:number,target:number,formatRetry=false,priorBudget=0,laterInitialBatches=0):Promise<Evidence[]>=>{
      const category=categoryOf(batch[0])
      const request=plan.extraction(batch,target,round>1)
      if(formatRetry)request[0].content+='仅返回非空纯文本摘要。'
      // The target is a writing goal, not a reliable upper bound on what a
      // provider consumes. Give small batches some slack without borrowing
      // more than the actual input envelope or depressing small windows.
      const initialFloor=Math.min(1024,Math.floor(capacity*.2))
      const initialBudget=Math.min(plan.responseLimit,4096,Math.max(512,initialFloor,Math.ceil(target*1.6),Math.ceil(textCost(batch)*.4)))
      const remainingWindow=capacity-reqSize(request)
      const expected=Math.min(plan.responseLimit,Math.max(initialBudget,priorBudget),remainingWindow)
      const verifiedInputs=batch.every(row=>!row[origins] || confirmedRows.has(row))
      const key=scope && verifiedInputs && expected>0 ? await reviewBatchDigest(scope,request,batch.map(row=>[row.key,sourceIds([row])]),expected) : undefined
      checkActive()
      if(key && reuse && lease!==undefined){
        const cached=reuse.cache.get(lease,key)
        if(cached){
          if(runId)summary.localSummaryCacheHits=Number(summary.localSummaryCacheHits)+1
          return cached.map(({row,credit})=>{credits.set(row,credit);confirmedRows.add(row);return row})
        }
        if(runId)summary.localSummaryCacheMisses=Number(summary.localSummaryCacheMisses)+1
      }
      const publish=(result:Evidence[])=>{
        checkActive()
        if(key && reuse && lease!==undefined && result.every(row=>confirmedRows.has(row)))reuse.cache.put(lease,key,result,credits)
        return result
      }
      let spanId:string|undefined
      let started:number|undefined
      const finish=(action:'success'|'retry_format'|'split'|'increase_budget'|'defer'|'stop')=>{
        if(!runId)return
        if(started!==undefined){
          const elapsed=performance.now()-started
          if(action==='success')successfulRequestMs+=elapsed
          else failedRequestMs+=elapsed
        }
        if(spanId)finishAgentTraceSpan(runId,spanId,action==='success'?'success':'error',{action,retriesRemaining:MAX_EXTRACTION_RECOVERIES-recoveryRequests})
        started=undefined
        spanId=undefined
        extractionTrace=undefined
      }
      const requestSummary=async(tokens:number)=>{
        if(runId){
          started=performance.now()
          extractionTrace={round,formatRetry,batch:batchNumber,materialCount:batch.length,depth,category,initialBudget,remainingWindow,targetTextTokens:target,
            max_tokens:null,prompt_tokens:null,completion_tokens:null,finish_reason:null}
          extractionTrace.inputTextTokens=textCost(batch)
          extractionTrace.summaryUnits=1
          extractionTrace.groupedUnits=batch.length>1?1:0
          extractionTrace.sourceCount=sourceIds(batch).length
          for(const row of batch){
            const field='count_'+(row.speaker??row.kind)
            extractionTrace[field]=Number(extractionTrace[field]??0)+1
          }
          spanId=startAgentTraceSpan(runId,'dailyReview.extract',extractionTrace)
        }
        if (++extractionRequests > MAX_EXTRACTION_REQUESTS) throw new ReviewRunError(import.meta.env.DEV?'整理请求达到上限，请缩小材料范围；未静默丢弃材料。':'','本轮材料提炼已达到请求次数上限，请减少选材后重试。')
        if(runId)Object.assign(summary,{extractionRequests,recoveryRequests})
        const raw=(await send(request,true,tokens)).trim()
        if(!raw){
          if(runId && extractionTrace)extractionTrace.validationFailure='empty_text'
          throw new EmptySummaryError()
        }
        const cards=[aggregate(batch,raw)]
        if(verifiedInputs && confirmedRequests.has(request))confirmedRows.add(cards[0])
        credits.set(cards[0],summaryCredit(estimateModelTokens(raw),responseTokens.get(request)))
        if(runId && extractionTrace){
          const length=textCost(cards)
          Object.assign(extractionTrace,{parsedTokens:size(cards),parsedTextTokens:length,
            cardCount:1,mergedCount:batch.length-1,linkedInputCount:sourceIds(cards).length,
            maxTextTokens:length,medianTextTokens:length,p90TextTokens:length,overTargetCount:length>target?1:0})
        }
        finish('success')
        return cards
      }
      const largerBudget=()=>outputBudget(request,Math.min(4096,Math.max(reserve,expected*2)))
      const recover=async(initialError:unknown):Promise<Evidence[]>=>{
        checkActive()
        let error=initialError
        let increasedBudget=priorBudget
        if(error instanceof ReviewOutputLimitError && !priorBudget && recoveryRequests<MAX_EXTRACTION_RECOVERIES && extractionRequests<MAX_EXTRACTION_REQUESTS){
          const more=largerBudget()
          if(more>expected){
            increasedBudget=more
            ++recoveryRequests
            finish('increase_budget')
            status('正在继续整理学习材料')
            try {return await requestSummary(more)}
            catch(retryError){error=retryError}
          }
        }
        if(error instanceof EmptySummaryError && !formatRetry && recoveryRequests<MAX_EXTRACTION_RECOVERIES && extractionRequests<MAX_EXTRACTION_REQUESTS){
          ++recoveryRequests
          finish('retry_format')
          // Resend only the original evidence. Never replay or repair untrusted model output.
          return extractBatch(batch,depth,round,batchNumber,target,true,increasedBudget)
        }
        if (!(error instanceof ReviewOutputLimitError) && !(error instanceof ReviewContextOverflowError)) {
          finish('stop')
          throw error
        }
        const parts=depth>=2||recoveryRequests>=MAX_EXTRACTION_RECOVERIES?[]:batch.length>1
          ? [batch.slice(0,Math.ceil(batch.length/2)),batch.slice(Math.ceil(batch.length/2))]
          : splitEvidence(batch,Math.max(200,Math.floor(size(batch)/2)))
        if(parts.length>=2 && recoveryRequests+parts.length<=MAX_EXTRACTION_RECOVERIES && extractionRequests+parts.length<=MAX_EXTRACTION_REQUESTS){
          recoveryRequests+=parts.length
          finish('split')
          status('正在分组整理学习材料')
          const result:typeof rows=[]
          const total=textCost(batch)
          for(const part of parts){
            const share=Math.max(part.length,Math.floor(target*textCost(part)/total))
            result.push(...await extractBatch(part,depth+1,round,batchNumber,share,formatRetry))
          }
          return result
        }
        finish('stop')
        if(error instanceof ReviewOutputLimitError){
          const reason=extractionRequests>=MAX_EXTRACTION_REQUESTS?'本轮提炼请求已达上限':
            recoveryRequests>=MAX_EXTRACTION_RECOVERIES?'本轮恢复机会已用尽':
            largerBudget()<=expected?'当前批次的上下文或单次提炼上限不允许再加额':
            '加额后仍截断，无法在限制内继续拆分'
          const phase=round===1?`第 ${batchNumber}/${batches.length} 批`:`第 ${batchNumber} 次合并`
          throw new ReviewRunError(import.meta.env.DEV?'整理材料时达到模型长度上限，尚未生成回顾正文。'+phase+'，'+reason+'。请减少本次选材后重试。'+error.diagnostic(window):'',round===1?'本批材料提炼输出被截断，尚未生成正文。请核对模型输出上限或减少本批选材。':'合并摘要时输出被截断，尚未生成正文。请缩小选材后重试。')
        }
        throw error
      }
      try { return publish(await requestSummary(expected)) }
      catch (error) {
        const reserved=Math.min(2,laterInitialBatches)
        // Park only an already-truncated initial batch, and only if retrying
        // it would spend a slot reserved for a pending first attempt. If later
        // batches don't need it, the parked retry still uses that same slot.
        // This is best effort for initial length failures; advanced split and
        // format recovery still share the same global ceiling as before.
        if(reserved && error instanceof ReviewOutputLimitError && !priorBudget && largerBudget()>expected &&
          recoveryRequests>=MAX_EXTRACTION_RECOVERIES-reserved && recoveryRequests<MAX_EXTRACTION_RECOVERIES &&
          extractionRequests<MAX_EXTRACTION_REQUESTS){
          finish('defer')
          throw new DeferredExtraction(async()=>publish(await recover(error)))
        }
        return publish(await recover(error))
      }
    }
    const parents=batches.map(batch=>aggregate(batch,''))
    const fixed=inputCost([...parents,...preserved],'compacted')
    const available=limit-fixed
    if(available<batches.length){
      stage='structure-limit'
      throw new ReviewRunError(import.meta.env.DEV?'容纳摘要的空间不足，请减少材料或提高当前模型窗口。':'','模型窗口容不下本次选材的来源信息，请减少选材或核对上下文设置。')
    }
    // Text length labels and short writing instructions are final-only. Do not
    // churn every extraction key because "500–800" occupies one token less.
    // Retain the actual input ceiling, response reserve and any large user request;
    // exact final-envelope checks below are independent of this writing target.
    const planningEnvelope=generation([...parents,...preserved],'compacted',
      o.extra && estimateModelTokens(o.extra.trim())>128 ? o.extra.trim() : '')
    planningEnvelope[0]={role:'system',content:generationPrompt({...o,length:'standard'},true)}
    const planningSpace=limit-reqSize(planningEnvelope)
    const weights=batches.map(batch=>Math.sqrt(textCost(batch)))
    const total=weights.reduce((sum,w)=>sum+w,0)
    const nodes:SummaryNode[]=[]
    const assembled=()=>nodes.map(node=>node.row)
    const cost=()=>inputCost(assembled(),'compacted')
    if(runId)Object.assign(summary,{round1Before:originalTokens,round1Fixed:fixed,round1Target:available,
      round1Batches:batches.length,round1Fragments:batches.flat().length,round1Reused:preserved.length})
    const primary:(Evidence[]|DeferredExtraction)[]=[]
    for(const [index,batch] of batches.entries()){
      status('正在提炼所选材料 '+(index+1)+'/'+batches.length)
      const target=Math.max(1,Math.floor(planningSpace*weights[index]/total))
      try {
        primary.push(await extractBatch(batch,0,1,index+1,target,false,0,batches.length-index-1))
      } catch(error) {
        if(!(error instanceof DeferredExtraction))throw error
        primary.push(error)
      }
    }
    // Keep final summary order unchanged even when a retry ran later.
    for(const item of primary){
      checkActive()
      if(item instanceof DeferredExtraction)status('正在汇总学习材料')
      const parts=item instanceof DeferredExtraction?await item.resume():item
      nodes.push(...parts.map(row=>({row,level:1})))
    }
    nodes.push(...preserved.map(row=>({row,level:0})))
    let current=cost()
    if(runId)Object.assign(summary,{round1After:current,round1Cards:nodes.length,round1LinkedInputs:sourceIds(assembled()).length,
      round1Gap:Math.max(0,current-limit),round1Reduction:1-current/originalTokens})
    // Recheck the complete envelope after each change. Never replace a useful
    // summary with a larger one or re-send unaffected groups.
    let reductions=0
    // A provider may reject the local estimate. Reuse the same tree and all
    // counters for a single additional reduction before any draft is written.
    return async(serverOverflow=false)=>{
      stage='extract'
      const start=current
      const goal=serverOverflow?Math.floor(current*.8):limit
      const accepted=serverOverflow?goal:elasticLimit
      const maximum=serverOverflow?Math.min(6,reductions+1):6
      if(serverOverflow){
        if(recoveryRequests>=MAX_EXTRACTION_RECOVERIES || reductions>=6 || extractionRequests>=MAX_EXTRACTION_REQUESTS)throw new ReviewContextOverflowError()
        recoveryRequests++
        if(runId)summary.serverRecompression=true
      }
      while(current>accepted && reductions<maximum && extractionRequests<MAX_EXTRACTION_REQUESTS){
        const selected=nextReduction(nodes,items=>reqSize(plan.extraction(items,999999,true))+512<=capacity)
        if(!selected.length)break
        const batch=selected.map(n=>n.row)
        const before=textCost(batch)
        const level=Math.max(...selected.map(n=>n.level))+1
        const target=Math.max(1,Math.floor(Math.max(before*.25,Math.min(before*.65,before-(current-goal)-32))))
        const parts=await extractBatch(batch,0,level,++reductions,target)
        if(runId)summary.incrementalReductions=reductions
        const next:SummaryNode[]=nodes.flatMap(node=>node===selected[0]?parts.map(row=>({row,level})):selected.includes(node)?[]:[node])
        const after=inputCost(next.map(node=>node.row),'compacted')
        const stalled=lowCompressionGain(before,current-after)
        if(runId)Object.assign(summary,{
          ['reduction'+reductions+'LowGain']:stalled,
          ['reduction'+reductions+'Before']:current,['reduction'+reductions+'After']:after,
          ['reduction'+reductions+'Reused']:nodes.length-selected.length,
        })
        if(after>=current){
          for(const node of selected)node.stalled=true
          continue
        }
        // Accept even a small improvement, but never spend another call on
        // the resulting node when the latest reduction barely helped.
        if(stalled)for(const node of next)if(parts.includes(node.row))node.stalled=true
        nodes.splice(0,nodes.length,...next)
        current=after
      }
      if(runId)Object.assign(summary,{reductions,borrowedTokens:Math.max(0,current-limit),finalTokens:current,finalGroups:nodes.length,finalLinkedInputs:sourceIds(assembled()).length})
      if(current>elasticLimit || (serverOverflow && current>=start)){
        stage='insufficient-compression'
        throw new ReviewRunError(import.meta.env.DEV?'合并摘要后仍超过上下文；请减少材料或提高当前模型窗口。':'','多轮提炼后仍超出当前模型预算，资料没有被静默删减。请减少选材后重试。')
      }
      const result=assembled()
      ledger=groupLedger(result,originalLedger)
      return result
    }
  }
  const execute=async()=>{
    let evidence=rows
    let reduce:Awaited<ReturnType<typeof compact>>|undefined
    const supplementOverflow=()=>new ReviewRunError(import.meta.env.DEV?'原材料与本次确认的补读超出模型容量，未改为分批或静默删除。请减少补读或选择只用原材料后重新生成。':'','补读内容太多，请减少补读段落或只用原材料生成回顾。')
    if (originalTokens>limit) {
      if(o.hasApprovedSupplements)throw supplementOverflow()
      reduce=await compact(rows,false)
      evidence=await reduce()
    }
    stage='generate'
    status(rt.stream?'正在生成回顾':'正在生成回顾（当前配置整篇返回）')
    const generate=async(input:typeof rows,stage:'selected'|'compacted',outputCeiling?:number):Promise<string> => {
      const request=generation(input,stage)
      if(stage==='compacted' && outputCeiling===undefined){
        setCredit(request,input.reduce((sum,row)=>sum+(credits.get(row)??0),0))
      }
      const available=outputBudget(request,outputCeiling??preferredOutput(o.deep))
      // Reasoning shares max_tokens with the visible review. Keep at least
      // 1K beyond the writing target and avoid small shared budgets altogether.
      const minimumDeep=Math.max(4096,preferredOutput(false)+1024)
      const preemptive=o.deep && rt.canDisableReasoning===true && available<minimumDeep
      const useDeep=o.deep&&!preemptive
      if(runId && preemptive)summary.reasoningPreflight=true
      const maxTokens=preemptive?Math.min(available,Math.max(4096,preferredOutput(false))):available
      try {return await send(request,false,maxTokens,'',useDeep)}
      catch(error){
        if(!(error instanceof ReviewOutputLimitError))throw error
        const hasDraft=!!error.partial.trim()
        const ordinaryRecovery=useDeep && rt.canDisableReasoning===true
        const recoveryDeep=useDeep&&!ordinaryRecovery
        const lengthMessage=(partial:boolean,issue:ReviewOutputLimitError)=>new ReviewRunError(
          import.meta.env.DEV?(partial?'撰写回顾时达到模型长度上限，已保留收到的草稿。':'模型达到长度上限，未返回回顾正文。')+
          '可缩小选材或改用较短篇幅后重试。'+issue.diagnostic(window):'','最终正文输出达到模型上限。可改用「精简」或减少学习材料后重试。')
        // A length reason may also mean provider context overflow. With
        // specifically approved supplemental material, stop without resending.
        if(o.hasApprovedSupplements || (!hasDraft&&!ordinaryRecovery))throw lengthMessage(hasDraft,error)
        const continuation:ModelMessage[]=hasDraft?[...request,{role:'assistant',content:error.partial},
          {role:'user',content:'请从上次截断处继续，保持既有结构和来源编号，不重复已输出内容。'}]:request
        // The full approved input and prior draft stay intact; the retry gets
        // only actual remaining room. Do not silently truncate evidence or draft.
        const measured=promptCredit(reqSize(request),error.usage?.promptTokens)
        // After a server overflow, never reintroduce optimistic adjustments.
        const adjustment=outputCeiling===undefined?measured:Math.min(0,measured)
        setCredit(continuation,adjustment)
        const preferred=preferredOutput(recoveryDeep)
        const ceiling=stage==='compacted' && (ordinaryRecovery||preemptive) && adjustment>0
          ? Math.max(preferred,Math.min(4096,outputCeiling??preferredOutput(o.deep))) : preferred
        const remaining=outputBudget(continuation,ceiling)
        if(remaining<Math.min(768,reserve))throw lengthMessage(hasDraft,error)
        if(runId && ordinaryRecovery)summary.reasoningRecovery=true
        status(rt.stream?'正在生成回顾':'正在生成回顾（当前配置整篇返回）')
        try {
          const next=await send(continuation,false,remaining,hasDraft?error.partial:'',recoveryDeep,true)
          if(!next.trim())throw new ReviewRunError(import.meta.env.DEV?(hasDraft?'续写未返回内容，已保留收到的草稿。':'重试未返回回顾正文。'):'')
          return (hasDraft?error.partial:'')+next
        }
        catch(nextError){
          if(nextError instanceof ReviewOutputLimitError)throw lengthMessage(hasDraft||!!nextError.partial.trim(),nextError)
          if(nextError instanceof ReviewContextOverflowError)throw new ReviewRunError(import.meta.env.DEV?(hasDraft
            ?'续写时模型报告上下文超限，已保留收到的草稿。':'重试时模型报告上下文超限，未生成正文。请缩小选材后重试。'):'')
          throw nextError
        }
      }
    }
    let body:string
    try { body=await generate(evidence,evidence===rows?'selected':'compacted') }
    catch(error) {
      if (!(error instanceof ReviewContextOverflowError) || visibleOutputStarted) throw error
      if(o.hasApprovedSupplements)throw supplementOverflow()
      status('正在分批整理学习材料')
      // Do not spend the newly freed input space on a larger output allowance.
      const previousOutput=outputBudget(generation(evidence,reduce?'compacted':'selected'),preferredOutput(o.deep))
      if(reduce)evidence=await reduce(true)
      else {
        const forcedReduction=await compact(rows,true)
        evidence=await forcedReduction()
      }
      stage='generate'
      body=await generate(evidence,'compacted',previousOutput)
    }
    stage='verify'
    checkActive()
    const links=documentLinks(o.materials)
    const document=formatReviewDocument(body,ledger)
    requireReviewKnowledge(document)
    const result=headline(o.date)+document+(links?'\n\n## 相关文档'+links:'')
    o.onUpdate(result)
    return result
  }
  try {
    const result=await execute()
    success=true
    return result
  } finally {
    if(runId)finishAgentTrace(runId,success?'completed':(o.signal.aborted||!isCurrent())?'cancelled':'error',{
      ...summary,...metrics?.describe(),successfulRequestMs,failedRequestMs,stage:success?'completed':stage,
    })
  }
}
