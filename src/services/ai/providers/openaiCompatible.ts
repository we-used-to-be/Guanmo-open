import type {
  AiProvider,
  AiConfig,
  ChatRequest,
  ChatResponse,
  StreamChunk,
  EmbeddingResponse,
  ValidateResult,
} from '../types'
import { DEFAULT_AI_CONFIG } from '../types'
import { AiAuthError, AiNetworkError, AiError } from '../errors'
import { isIncompleteFinishReason, parseSSEStream, reviewGatewaySignal } from '../stream'
import { ExternalHttpError, externalApiFetch, UnsupportedCapabilityError } from '@/services/externalHttp'
import { chatConnection, embeddingConnection, type ApiConnection } from '@/services/apiConnection'
import { applyReasoningMode, removeReasoningParams } from '../reasoningAdapter'

function isLocalApi(baseUrl: string): boolean {
  try {
    const { hostname } = new URL(baseUrl)
    return (
      hostname === 'localhost' ||
      hostname === '127.0.0.1' ||
      hostname === '::1' ||
      hostname === '[::1]' ||
      /^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname) ||
      /^172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}$/.test(hostname) ||
      /^192\.168\.\d{1,3}\.\d{1,3}$/.test(hostname)
    )
  } catch {
    return false
  }
}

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

export class OpenAICompatibleProvider implements AiProvider {
  get contextWindow(): number | undefined {
    // The settings default is shared across models and is not a provider-reported limit.
    const configured = this.config.maxContextLength
    return configured === DEFAULT_AI_CONFIG.maxContextLength ? undefined : configured
  }

  // DeepSeek thinking mode requires reasoning_content on native tool continuations.
  // The current adapters do not retain that field.
  get agentToolResultMode(): 'text' | undefined {
    return this.config.provider === 'deepseek' ? 'text' : undefined
  }

  constructor(private config: AiConfig, private kind: 'chat' | 'embedding' = 'chat') {
    this.config = { ...config, apiKey: '', embedding: { ...config.embedding, apiKey: '' } }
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

  async chat(request: ChatRequest): Promise<ChatResponse> {
    const body: Record<string, unknown> = {
      model: this.config.chatModel,
      messages: request.messages,
      stream: false,
      temperature: request.temperature ?? this.config.temperature,
      top_p: this.config.topP,
      max_tokens: request.maxTokens,
      tools: request.tools && request.tools.length > 0 ? request.tools : undefined,
      tool_choice: request.tools && request.tools.length > 0 ? request.toolChoice || 'auto' : undefined,
    }

    // 应用思考模式参数
    let reasoningApplied = false
    if (request.reasoningMode) {
      reasoningApplied = applyReasoningMode(this.config.provider, this.config.chatModel, body, request.reasoningMode)
    }

    if (request.signal?.aborted) throw new DOMException('已取消请求', 'AbortError')
    if (request.reasoningMode === 'on' && !reasoningApplied) request.onReasoningUnavailable?.('unsupported')
    const abort = this.createAbortContext(request.signal)

    try {
      const res = await this.fetch('chat', {
        body: JSON.stringify(body),
        signal: abort.signal,
        authorizationHost: request.authorizationHost,
        strictReviewTransport: request.strictReviewTransport,
        timeoutMs: this.config.timeout,
      })

      if (res.status === 401) throw new AiAuthError()
      if (!res.ok) {
        const text = await res.text()
        // 如果开启了思考模式且请求失败，尝试移除思考参数重试
        if (reasoningApplied && (res.status === 400 || res.status === 422)
          && (!request.strictReviewTransport || (request.reasoningMode==='on' && request.reviewReasoningRetry!==false && reviewReasoningParameterRejected(text, body)))) {
          if (abort.signal.aborted) throw new DOMException('已取消请求', 'AbortError')
          removeReasoningParams(this.config.provider, body)
          const retryRes = await this.fetch('chat', {
            body: JSON.stringify(body),
            signal: abort.signal,
            authorizationHost: request.authorizationHost,
            strictReviewTransport: request.strictReviewTransport,
            timeoutMs: this.config.timeout,
          })
          if (request.strictReviewTransport && !retryRes.ok) throw new AiError(await retryRes.text(), 'API_ERROR', retryRes.status)
          if (retryRes.ok) {
            if (request.reasoningMode === 'on') request.onReasoningUnavailable?.('fallback')
            const data = await retryRes.json()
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
              usage: data.usage
                ? {
                    promptTokens: data.usage.prompt_tokens,
                    completionTokens: data.usage.completion_tokens,
                    totalTokens: data.usage.total_tokens,
                  }
                : undefined,
            }
          }
        }
        throw new AiError(text, 'API_ERROR', res.status)
      }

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
        usage: data.usage
          ? {
              promptTokens: data.usage.prompt_tokens,
              completionTokens: data.usage.completion_tokens,
              totalTokens: data.usage.total_tokens,
            }
          : undefined,
      }
    } catch (err) {
      if (err instanceof UnsupportedCapabilityError || err instanceof ExternalHttpError) throw err
      if (err instanceof AiError) throw err
      if ((err as Error).name === 'AbortError') {
        throw new AiNetworkError(request.signal?.aborted ? 'Request aborted' : 'Request timeout')
      }
      throw wrapNetworkError(err, this.baseUrl)
    } finally {
      abort.cleanup()
    }
  }

  async *streamChat(request: ChatRequest): AsyncIterable<StreamChunk> {
    const body: Record<string, unknown> = {
      model: this.config.chatModel,
      messages: request.messages,
      stream: true,
      // Request optional usage only on the documented first-party route.
      // A custom relay (even with provider=deepseek) gets its unchanged body.
      ...(request.strictReviewTransport && this.config.provider==='deepseek' &&
        /^https:\/\/api\.deepseek\.com(?::443)?(?:\/(?:v1|beta))?$/i.test(this.baseUrl)
        ? { stream_options: { include_usage: true } } : {}),
      temperature: request.temperature ?? this.config.temperature,
      top_p: this.config.topP,
      max_tokens: request.maxTokens,
      tools: request.tools && request.tools.length > 0 ? request.tools : undefined,
      tool_choice: request.tools && request.tools.length > 0 ? request.toolChoice || 'auto' : undefined,
    }

    // 应用思考模式参数
    let reasoningApplied = false
    if (request.reasoningMode) {
      reasoningApplied = applyReasoningMode(this.config.provider, this.config.chatModel, body, request.reasoningMode)
    }

    if (request.signal?.aborted) throw new DOMException('已取消请求', 'AbortError')
    if (request.reasoningMode === 'on' && !reasoningApplied) request.onReasoningUnavailable?.('unsupported')
    const abort = this.createAbortContext(request.signal)
    const strictSseErrors = !!request.strictReviewTransport || (import.meta.env?.MODE === 'web' && this.kind === 'chat')

    try {
      const res = await this.fetch('chat', {
        body: JSON.stringify(body),
        signal: abort.signal,
        authorizationHost: request.authorizationHost,
        strictReviewTransport: request.strictReviewTransport,
        timeoutMs: this.config.timeout,
      })

      if (res.status === 401) throw new AiAuthError()
      if (!res.ok) {
        const text = await res.text()
        // 如果开启了思考模式且请求失败，尝试移除思考参数重试
        if (reasoningApplied && (res.status === 400 || res.status === 422)
          && (!request.strictReviewTransport || (request.reasoningMode==='on' && request.reviewReasoningRetry!==false && reviewReasoningParameterRejected(text, body)))) {
          if (abort.signal.aborted) throw new DOMException('已取消请求', 'AbortError')
          removeReasoningParams(this.config.provider, body)
          const retryRes = await this.fetch('chat', {
            body: JSON.stringify(body),
            signal: abort.signal,
            authorizationHost: request.authorizationHost,
            strictReviewTransport: request.strictReviewTransport,
            timeoutMs: this.config.timeout,
          })
          if (request.strictReviewTransport && !retryRes.ok) throw new AiError(await retryRes.text(), 'API_ERROR', retryRes.status)
          if (retryRes.ok) {
            if (request.reasoningMode === 'on') request.onReasoningUnavailable?.('fallback')
            abort.refreshTimeout()
            for await (const chunk of parseSSEStream(retryRes, { strictErrors: strictSseErrors, reviewErrors: request.strictReviewTransport })) {
              abort.refreshTimeout()
              yield chunk
            }
            return
          }
        }
        throw new AiError(text, 'API_ERROR', res.status)
      }

      abort.refreshTimeout()
      for await (const chunk of parseSSEStream(res, { strictErrors: strictSseErrors, reviewErrors: request.strictReviewTransport })) {
        abort.refreshTimeout()
        yield chunk
      }
    } catch (err) {
      if (err instanceof UnsupportedCapabilityError || err instanceof ExternalHttpError) throw err
      if (err instanceof AiError) throw err
      if ((err as Error).name === 'AbortError') {
        throw new AiNetworkError(request.signal?.aborted ? 'Request aborted' : 'Request timeout')
      }
      throw wrapNetworkError(err, this.baseUrl)
    } finally {
      abort.cleanup()
    }
  }

  async embedding(text: string, signal?: AbortSignal): Promise<EmbeddingResponse> {
    const body = {
      model: this.config.embedding.embeddingModel,
      input: text,
    }

    const abort = this.createAbortContext(signal)

    try {
      const res = await this.fetch('embedding', {
        body: JSON.stringify(body),
        signal: abort.signal,
        timeoutMs: this.config.timeout,
      })

      if (res.status === 401) throw new AiAuthError()
      if (!res.ok) {
        const errText = await res.text()
        throw new AiError(errText, 'API_ERROR', res.status)
      }

      const data = await res.json()
      return {
        embedding: data.data[0].embedding,
        usage: data.usage
          ? { totalTokens: data.usage.total_tokens }
          : undefined,
      }
    } catch (err) {
      if (err instanceof UnsupportedCapabilityError || err instanceof ExternalHttpError) throw err
      if (err instanceof AiError) throw err
      if ((err as Error).name === 'AbortError') {
        throw new AiNetworkError(signal?.aborted ? 'Request aborted' : 'Request timeout')
      }
      throw wrapNetworkError(err, this.baseUrl)
    } finally {
      abort.cleanup()
    }
  }

  async batchEmbedding(texts: string[], signal?: AbortSignal): Promise<number[][]> {
    if (texts.length === 0) return []

    const body = {
      model: this.config.embedding.embeddingModel,
      input: texts,
    }

    const abort = this.createAbortContext(signal)

    try {
      const res = await this.fetch('embedding', {
        body: JSON.stringify(body),
        signal: abort.signal,
        timeoutMs: this.config.timeout,
      })

      if (res.status === 401) throw new AiAuthError()
      if (!res.ok) {
        const errText = await res.text()
        throw new AiError(errText, 'API_ERROR', res.status)
      }

      const data = await res.json()
      return data.data
        .sort((a: { index: number; embedding: number[] }, b: { index: number }) => a.index - b.index)
        .map((item: { embedding: number[] }) => item.embedding)
    } catch (err) {
      if (err instanceof UnsupportedCapabilityError || err instanceof ExternalHttpError) throw err
      if (err instanceof AiError) throw err
      if ((err as Error).name === 'AbortError') {
        throw new AiNetworkError(signal?.aborted ? 'Request aborted' : 'Request timeout')
      }
      throw wrapNetworkError(err, this.baseUrl)
    } finally {
      abort.cleanup()
    }
  }

  async validateConfig(): Promise<ValidateResult> {
    // 1. 先尝试 /models 端点
    try {
      const res = await this.fetch('models', {
        timeoutMs: this.config.timeout,
      })
      if (res.ok) {
        const data = await res.json()
        const models: string[] = data.data?.map((m: { id: string }) => m.id) || []
        return { ok: true, models }
      }
      if (res.status === 401 || res.status === 403) {
        return { ok: false, error: 'auth_failed', message: 'API Key 无效或权限不足' }
      }
    } catch (err) {
      if (err instanceof UnsupportedCapabilityError || err instanceof ExternalHttpError) throw err
      // /models 网络不通，继续 fallback
      if ((err as Error).name === 'AbortError') {
        return { ok: false, error: 'timeout', message: '连接超时，请检查网络或地址是否正确' }
      }
    }

    // 2. fallback: 发一条最小 chat 请求检测连通性
    //    注意：部分 CodingPlan 可能有最小 token 限制或禁用 /models，用实际请求验证
    try {
      const controller = new AbortController()
      const timeout = setTimeout(() => controller.abort(), this.config.timeout)
      const res = await this.fetch('chat', {
        body: JSON.stringify({
          model: this.config.chatModel,
          messages: [{ role: 'user', content: 'hi' }],
          max_tokens: 5,
          stream: false,
        }),
        signal: controller.signal,
        timeoutMs: this.config.timeout,
      })
      clearTimeout(timeout)

      if (res.ok) {
        return { ok: true }
      }
      if (res.status === 401 || res.status === 403) {
        return { ok: false, error: 'auth_failed', message: 'API Key 无效或权限不足' }
      }
      if (res.status === 404) {
        const body = await res.text().catch(() => '')
        const hint = body ? `（${body.slice(0, 200)}）` : ''
        return { ok: false, error: 'not_found', message: `端点或模型不存在，请检查 Base URL 和模型名称${hint}` }
      }
      // 400 / 422 通常是参数问题（如模型名不对、max_tokens 不被接受等）
      if (res.status === 400 || res.status === 422) {
        const body = await res.text().catch(() => '')
        const hint = body ? `（${body.slice(0, 200)}）` : ''
        return { ok: false, error: 'bad_request', message: `请求参数被拒绝，可能是模型名称不支持${hint}` }
      }
      const body = await res.text().catch(() => '')
      const hint = body ? `（${body.slice(0, 200)}）` : ''
      return { ok: false, error: 'unknown', message: `服务返回 HTTP ${res.status}${hint}` }
    } catch (err) {
      if (err instanceof UnsupportedCapabilityError || err instanceof ExternalHttpError) throw err
      if ((err as Error).name === 'AbortError') {
        return { ok: false, error: 'timeout', message: '连接超时，请检查网络或地址是否正确' }
      }
      const rawMsg = (err as Error).message || String(err)
      return { ok: false, error: 'network_error', message: `网络连接失败：${rawMsg}` }
    }
  }

  async listModels(): Promise<string[]> {
    const res = await this.fetch('models', {
      timeoutMs: this.config.timeout,
    })

    if (!res.ok) return []

    const data = await res.json()
    return data.data?.map((m: { id: string }) => m.id) || []
  }
}
