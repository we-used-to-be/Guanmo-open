import { isTauri } from '@/hooks/useTauri'
import { resolveChatModelContext } from '../reviewModelContext'
import { CONTEXT_TOO_LARGE, chatOutputSpace, chatOutputGoal, getModelContextOverflowWindow, isModelContextOverflowError } from '../contextBudget'
import { readReviewUsage } from '../reviewUsage'
import type {
  AiProvider,
  AiConfig,
  ChatRequest,
  ChatResponse,
  StreamChunk,
  EmbeddingResponse,
  ValidateResult,
} from '../types'
import { beginChatModelCatalog, recordModelContextOverflow, isLocalApi } from '../modelCapabilities'
import { DEFAULT_AI_CONFIG } from '../types'
import { AiAuthError, AiNetworkError, AiError } from '../errors'
import { isIncompleteFinishReason, parseSSEStream, reviewGatewaySignal } from '../stream'
import { ExternalHttpError, externalApiFetch, UnsupportedCapabilityError } from '@/services/externalHttp'
import { chatConnection, embeddingConnection, type ApiConnection } from '@/services/apiConnection'
import { adaptOfficialOpenAIRequest, applyReasoningMode, removeReasoningParams } from '../reasoningAdapter'

function wrapNetworkError(err: unknown, baseUrl: string): AiNetworkError {
  const rawMsg = (err as Error).message || String(err)
  if (isLocalApi(baseUrl)) {
    return new AiNetworkError(`本地模型服务连接失败，请确认模型已启动（${rawMsg}）`)
  }
  return new AiNetworkError(rawMsg)
}

// A workflow must not automatically resend a filtered request, or fall back on
// an unrelated error. Only a structured rejection of an actual reasoning field
// is a capability mismatch. Regular chat keeps its existing compatibility path.
function reviewReasoningParameterRejected(text: string, body: Record<string, unknown>) {
  try {
    const signal=reviewGatewaySignal(JSON.parse(text)?.error)
    return signal?.code==='unsupported_parameter' && !!signal.param && Object.prototype.hasOwnProperty.call(body,signal.param)
  } catch { return false }
}

const validationAuth = 'API Key 无效或权限不足'

const validationTimeout = '连接超时，请检查网络或地址是否正确'

export class OpenAICompatibleProvider implements AiProvider {
  private get unifiedBudget() { return this.kind==='chat' && !this.independent && isTauri() }
  get maxOutputTokens() { return this.unifiedBudget ? (resolveChatModelContext(this.config).maxOutputTokens??Infinity) : undefined }
  observeContextOverflow(error:unknown,attemptedWindow=this.contextWindow) {
    if(!this.unifiedBudget || !attemptedWindow || !isModelContextOverflowError(error))return
    return recordModelContextOverflow(this.config,attemptedWindow,getModelContextOverflowWindow(error))
  }
  private outputLimit(request:ChatRequest) {
    if(!this.unifiedBudget || request.strictReviewTransport) return request.maxTokens
    const limits=resolveChatModelContext(this.config)
    const available=chatOutputSpace(Math.min(limits.effectiveWindow,request.contextRecoveryWindow??Infinity),request.messages,request.tools)
    const max=Math.min(available,limits.maxOutputTokens??Infinity,request.maxTokens??chatOutputGoal(request.reasoningMode))
    if(max<1)throw new Error(CONTEXT_TOO_LARGE)
    return max
  }
  get contextWindow(): number | undefined {
    if(this.unifiedBudget)return resolveChatModelContext(this.config).effectiveWindow
    // The settings default is shared across models and is not a provider-reported limit.
    const configured = this.config.maxContextLength
    return configured === DEFAULT_AI_CONFIG.maxContextLength ? undefined : configured
  }

  // DeepSeek thinking mode requires reasoning_content on native tool continuations.
  // The current adapters do not retain that field.
  get agentToolResultMode(): 'text' | undefined {
    return this.config.provider === 'deepseek' ? 'text' : undefined
  }

  constructor(private config: AiConfig, private kind: 'chat' | 'embedding' = 'chat', private independent=false) {
    this.config = { ...config, apiKey: '', embedding: { ...config.embedding, apiKey: '' } }
  }

  private throwRequestError(err:unknown,signal?:AbortSignal):never {
    if(err instanceof UnsupportedCapabilityError || err instanceof ExternalHttpError || err instanceof AiError)throw err
    if((err as Error).name==='AbortError')throw new AiNetworkError(signal?.aborted?'Request aborted':'Request timeout')
    throw wrapNetworkError(err,this.baseUrl)
  }

  private createAbortContext(signal?: AbortSignal) {
    const controller = new AbortController()
    let timeout: ReturnType<typeof setTimeout>
    const refreshTimeout = () => {
      clearTimeout(timeout)
      timeout = setTimeout(() => controller.abort(new DOMException('timeout', 'AbortError')), this.config.timeout)
    }
    const forwardAbort = () => controller.abort(signal?.reason || 'aborted')
    signal?.addEventListener('abort', forwardAbort, { once: true })
    refreshTimeout()

    return {
      signal: controller.signal,
      refreshTimeout,
      cleanup: () => {
        clearTimeout(timeout)
        signal?.removeEventListener('abort', forwardAbort)
      },
    }
  }

  private fetch(operation: 'chat' | 'models' | 'embedding', init: { body?: string; signal?: AbortSignal; timeoutMs?: number; strictReviewTransport?: boolean; authorizationHost?: HTMLDialogElement }): Promise<Response> {
    if (import.meta.env?.MODE === 'web' && this.kind === 'chat' && operation === 'chat') {
      return import('@/web/webAiClient').then(({ requestWebChatResponse }) => requestWebChatResponse(this.config.baseUrl, init))
    }
    const connection: ApiConnection = this.kind === 'embedding' || operation === 'embedding'
      ? embeddingConnection(this.kind === 'embedding' ? { ...this.config.embedding, baseUrl: this.config.baseUrl } : this.config.embedding)
      : chatConnection(this.config)
    return externalApiFetch(connection, operation, init)
  }

  private get baseUrl(): string {
    return this.config.baseUrl.replace(/\/+$/, '')
  }

  private chatBody(request:ChatRequest, stream:boolean) {
    const body:Record<string,unknown> = {
      model:this.config.chatModel, messages:request.messages, stream,
      ...(stream && request.strictReviewTransport && this.config.provider==='deepseek' &&
        /^https:\/\/api\.deepseek\.com(?::443)?(?:\/(?:v1|beta))?$/i.test(this.baseUrl)
        ? {stream_options:{include_usage:true}} : {}),
      temperature:request.temperature ?? this.config.temperature,
      top_p:this.config.topP, max_tokens:this.outputLimit(request),
      tools:request.tools?.length ? request.tools : undefined,
      tool_choice:request.tools?.length ? request.toolChoice || 'auto' : undefined,
    }
    const reasoningApplied=adaptOfficialOpenAIRequest(this.config,body,request.reasoningMode) ??
      (!!request.reasoningMode && applyReasoningMode(this.config.provider,this.config.chatModel,body,request.reasoningMode))
    if(request.signal?.aborted)throw new DOMException('已取消请求','AbortError')
    if(request.reasoningMode==='on'&&!reasoningApplied)request.onReasoningUnavailable?.('unsupported')
    return {body,reasoningApplied}
  }

  // Same request and reasoning compatibility policy for streamed and whole replies.
  private async fetchChat(request:ChatRequest, body:Record<string,unknown>, reasoningApplied:boolean, signal:AbortSignal) {
    const send=()=>this.fetch('chat',{
      body:JSON.stringify(body),signal,authorizationHost:request.authorizationHost,
      strictReviewTransport:request.strictReviewTransport,timeoutMs:this.config.timeout,
    })
    const res=await send()
    if(res.status===401)throw new AiAuthError()
    if(res.ok)return res
    const text=await res.text()
    if(reasoningApplied && request.reasoningMode==='on' && request.allowParameterRetry!==false && (res.status===400 || res.status===422)
      && reviewReasoningParameterRejected(text,body)
      && (!request.strictReviewTransport || request.reviewReasoningRetry!==false)) {
      if(signal.aborted)throw new DOMException('已取消请求','AbortError')
      if('reasoning_effort' in body)delete body.reasoning_effort
      else removeReasoningParams(this.config.provider,body)
      if(request.strictReviewTransport)request.onReviewCompatibilityRetry?.()
      const retry=await send()
      if(!retry.ok)throw new AiError(await retry.text(),'API_ERROR',retry.status)
      request.onReasoningUnavailable?.('fallback')
      return retry
    }
    throw new AiError(text,'API_ERROR',res.status)
  }

  async chat(request: ChatRequest): Promise<ChatResponse> {
    const {body,reasoningApplied}=this.chatBody(request,false)
    const abort=this.createAbortContext(request.signal)
    try {
      const res=await this.fetchChat(request,body,reasoningApplied,abort.signal)
      const data = await res.json()
      const message = data.choices[0].message
      return {
        id: data.id,
        content: message.content || '',
        role: 'assistant',
        ...(typeof data.choices[0].finish_reason === 'string' ? { finishReason: data.choices[0].finish_reason } : {}),
        ...((request.strictReviewTransport && !data.choices[0].finish_reason) || isIncompleteFinishReason(data.choices[0].finish_reason) ? { incomplete: true } : {}),
        toolCalls: Array.isArray(message.tool_calls)
          ? message.tool_calls
              .filter((call: { function?: { name?: unknown; arguments?: unknown } }) => typeof call.function?.name === 'string')
              .map((call: { id?: string; function: { name: string; arguments?: string } }) => {
                let args: Record<string, unknown> = {}
                try {
                  args = call.function.arguments ? JSON.parse(call.function.arguments) : {}
                } catch {
                  args = {}
                }
                return { id: call.id, name: call.function.name, args }
              })
          : undefined,
        usage: request.strictReviewTransport ? readReviewUsage(data.usage) : data.usage
          ? {
              promptTokens: data.usage.prompt_tokens,
              completionTokens: data.usage.completion_tokens,
              totalTokens: data.usage.total_tokens,
            }
          : undefined,
      }
    } catch (err) {
      this.throwRequestError(err,request.signal)
    } finally {
      abort.cleanup()
    }
  }

  async *streamChat(request: ChatRequest): AsyncIterable<StreamChunk> {
    const {body,reasoningApplied}=this.chatBody(request,true)
    const abort = this.createAbortContext(request.signal)
    const strictSseErrors = this.unifiedBudget || !!request.strictReviewTransport || (import.meta.env?.MODE === 'web' && this.kind === 'chat')

    try {
      const res=await this.fetchChat(request,body,reasoningApplied,abort.signal)
      abort.refreshTimeout()
      for await (const chunk of parseSSEStream(res, { strictErrors: strictSseErrors, reviewErrors: request.strictReviewTransport, contextErrors:this.unifiedBudget })) {
        abort.refreshTimeout()
        yield chunk
      }
    } catch (err) {
      this.throwRequestError(err,request.signal)
    } finally {
      abort.cleanup()
    }
  }

  private async requestEmbedding<T>(input:string|string[],signal:AbortSignal|undefined,decode:(data:any)=>T):Promise<T> {
    const abort=this.createAbortContext(signal)
    try {
      const res=await this.fetch('embedding',{
        body:JSON.stringify({model:this.config.embedding.embeddingModel,input}),
        signal:abort.signal,timeoutMs:this.config.timeout,
      })
      if(res.status===401)throw new AiAuthError()
      if(!res.ok)throw new AiError(await res.text(),'API_ERROR',res.status)
      return decode(await res.json())
    }catch(err){
      this.throwRequestError(err,signal)
    }finally{
      abort.cleanup()
    }
  }

  async embedding(text:string,signal?:AbortSignal):Promise<EmbeddingResponse> {
    return this.requestEmbedding(text,signal,data=>({
      embedding:data.data[0].embedding,
      usage:data.usage?{totalTokens:data.usage.total_tokens}:undefined,
    }))
  }

  async batchEmbedding(texts:string[],signal?:AbortSignal):Promise<number[][]> {
    if(texts.length===0)return []
    return this.requestEmbedding(texts,signal,data=>data.data
      .sort((a:{index:number},b:{index:number})=>a.index-b.index)
      .map((item:{embedding:number[]})=>item.embedding))
  }

  async validateConfig(): Promise<ValidateResult> {
    const observeCatalog = this.kind === 'chat' ? beginChatModelCatalog(this.config) : undefined
    // 1. 先尝试 /models 端点
    try {
      const res = await this.fetch('models', {
        timeoutMs: this.config.timeout,
      })
      if (res.ok) {
        const data = await res.json()
        observeCatalog?.(data.data)
        const models: string[] = data.data?.map((m: { id: string }) => m.id) || []
        return { ok: true, models }
      }
      if (res.status === 401 || res.status === 403) {
        return { ok: false, error: 'auth_failed', message: validationAuth }
      }
    } catch (err) {
      if (err instanceof UnsupportedCapabilityError || err instanceof ExternalHttpError) throw err
      // /models 网络不通，继续 fallback
      if ((err as Error).name === 'AbortError') {
        return { ok: false, error: 'timeout', message: validationTimeout }
      }
    }

    // 2. fallback: 发一条最小 chat 请求检测连通性
    //    注意：部分 CodingPlan 可能有最小 token 限制或禁用 /models，用实际请求验证
    try {
      const controller = new AbortController()
      const timeout = setTimeout(() => controller.abort(), this.config.timeout)
      const validationBody:Record<string,unknown>={model:this.config.chatModel,messages:[{role:'user',content:'hi'}],max_tokens:5,stream:false}
      adaptOfficialOpenAIRequest(this.config,validationBody,'off')
      const res = await this.fetch('chat', {
        body: JSON.stringify(validationBody),
        signal: controller.signal,
        timeoutMs: this.config.timeout,
      })
      clearTimeout(timeout)

      if (res.ok) {
        return { ok: true }
      }
      if (res.status === 401 || res.status === 403) {
        return { ok: false, error: 'auth_failed', message: validationAuth }
      }
      const body=await res.text().catch(()=>'')
      const hint=body?`（${body.slice(0,200)}）`:''
      if(res.status===404)return {ok:false,error:'not_found',message:`端点或模型不存在，请检查 Base URL 和模型名称${hint}`}
      if(res.status===400||res.status===422)return {ok:false,error:'bad_request',message:`请求参数被拒绝，可能是模型名称不支持${hint}`}
      return {ok:false,error:'unknown',message:`服务返回 HTTP ${res.status}${hint}`}
    } catch (err) {
      if (err instanceof UnsupportedCapabilityError || err instanceof ExternalHttpError) throw err
      if ((err as Error).name === 'AbortError') {
        return { ok: false, error: 'timeout', message: validationTimeout }
      }
      const rawMsg = (err as Error).message || String(err)
      return { ok: false, error: 'network_error', message: `网络连接失败：${rawMsg}` }
    }
  }

  async listModels(): Promise<string[]> {
    const observeCatalog = this.kind === 'chat' ? beginChatModelCatalog(this.config) : undefined
    const res = await this.fetch('models', {
      timeoutMs: this.config.timeout,
    })

    if (!res.ok) return []

    const data = await res.json()
    observeCatalog?.(data.data)
    return data.data?.map((m: { id: string }) => m.id) || []
  }
}
