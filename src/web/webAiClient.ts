import { normalizeRequestTimeoutMs } from '@/services/requestTimeout'
import type { ValidateResult } from '@/services/ai/types'
import { adaptOfficialOpenAIRequest } from '@/services/ai/reasoningAdapter'
import { reviewGatewaySignal } from '@/services/ai/stream'
import { useSettingsStore } from '@/stores/settingsStore'
import { getWebSecretRuntimeState } from './webSecretRuntime'

export interface WebAiMessage {
  role: 'system' | 'user' | 'assistant'
  content: string
}

export interface WebAiConnectionRequest {
  baseUrl: string
  apiKey: string
  model: string
  timeoutMs: number
}

export interface WebAiRequest {
  baseUrl: string
  apiKey: string
  model: string
  messages: WebAiMessage[]
  signal?: AbortSignal
}

const MAX_RESPONSE_BYTES = 2 * 1024 * 1024

function isLoopbackHostname(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]'
}

export function resolveWebChatCompletionsUrl(baseUrl: string): string {
  let url: URL
  try {
    url = new URL(baseUrl.trim())
  } catch {
    throw new Error('API 地址无效')
  }

  if (url.username || url.password || url.search || url.hash) {
    throw new Error('API 地址不能包含凭据、查询参数或片段')
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopbackHostname(url.hostname))) {
    throw new Error('Web 端仅允许 HTTPS API；本机回环地址可使用 HTTP')
  }

  url.pathname = `${url.pathname.replace(/\/$/, '')}/chat/completions`
  return url.toString()
}

export function resolveWebChatTarget(protocol: string, baseUrl: string): string {
  if (protocol !== 'openai-chat') throw new Error('Web 端仅支持 OpenAI Chat Completions')
  return JSON.stringify([protocol, resolveWebChatCompletionsUrl(baseUrl)])
}

function assertWebChatKeyTarget(protocol: string, baseUrl: string, apiKey: string): void {
  if (!apiKey) return
  const target = resolveWebChatTarget(protocol, baseUrl)
  const secrets = getWebSecretRuntimeState()
  if (secrets.chatApiTarget !== target || secrets.chatApiKey !== apiKey) {
    throw new Error('此 API Key 尚未绑定当前服务地址，请在设置中确认或重新填写 API Key')
  }
}

/** Review preflight only; the existing transport rechecks live key and endpoint. */
export function canUseWebReviewConnection(config: { protocol: string; baseUrl: string; chatModel: string; apiKey: string }): boolean {
  try {
    const endpoint = new URL(resolveWebChatCompletionsUrl(config.baseUrl))
    const current = useSettingsStore.getState().ai
    if (config.protocol !== 'openai-chat' || config.protocol !== current.protocol ||
        config.baseUrl !== current.baseUrl || config.chatModel !== current.chatModel ||
        config.apiKey !== current.apiKey || !config.chatModel.trim()) return false
    if (!config.apiKey) return isLoopbackHostname(endpoint.hostname)
    assertWebChatKeyTarget(config.protocol, config.baseUrl, config.apiKey)
    return true
  } catch { return false }
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string | null> {
  const reader = response.body?.getReader()
  if (!reader) return ''
  const decoder = new TextDecoder()
  let bytes = 0
  let text = ''
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) return text + decoder.decode()
      bytes += value.byteLength
      if (bytes > maxBytes) {
        await reader.cancel()
        return null
      }
      text += decoder.decode(value, { stream: true })
    }
  } catch (error) {
    if ((error as Error)?.name === 'AbortError') throw new DOMException('Aborted', 'AbortError')
    return null
  } finally {
    reader.releaseLock()
  }
}

async function sanitizeWebErrorResponse(response: Response, review = false): Promise<Response> {
  const contentLength = Number(response.headers.get('content-length'))
  const text = Number.isFinite(contentLength) && contentLength > 64 * 1024
    ? null
    : await readBoundedText(response, 64 * 1024)
  let safeBody = JSON.stringify({ error: { message: 'API 请求失败' } })
  if (text) {
    try {
      const payload = JSON.parse(text) as { error?: { code?: unknown } | string; code?: unknown }
      const code = typeof payload.error === 'object' && payload.error !== null
        ? payload.error.code
        : payload.code
      const signal=review ? reviewGatewaySignal(payload.error ?? payload) : null
      if(signal) {
        safeBody=JSON.stringify({error:signal})
      } else if (code === 'context_length_exceeded' || code === 'context_window_exceeded') {
        safeBody = JSON.stringify({ error: { code, message: '模型上下文长度超出限制' } })
      }
    } catch {
      // 错误正文不进入应用状态、日志或 UI。
    }
  }
  return new Response(safeBody, {
    status: response.status,
    statusText: 'API Error',
    headers: { 'Content-Type': 'application/json' },
  })
}

function readAssistantContent(value: unknown): string {
  if (!value || typeof value !== 'object') throw new Error('API 返回格式不受支持')
  const choices = (value as { choices?: unknown }).choices
  if (!Array.isArray(choices) || choices.length === 0) throw new Error('API 未返回回答')
  const first = choices[0]
  if (!first || typeof first !== 'object') throw new Error('API 返回格式不受支持')
  const message = (first as { message?: unknown }).message
  if (!message || typeof message !== 'object') throw new Error('API 返回格式不受支持')
  const content = (message as { content?: unknown }).content
  if (typeof content !== 'string' || !content.trim()) throw new Error('API 返回了空回答')
  return content
}

export async function requestWebChatResponse(baseUrl: string, init: { body?: string; signal?: AbortSignal; strictReviewTransport?:boolean }): Promise<Response> {
  const current = useSettingsStore.getState().ai
  if (current.protocol !== 'openai-chat' || current.baseUrl !== baseUrl) throw new Error('AI 配置已变更，请重新发送')
  const endpoint = resolveWebChatCompletionsUrl(baseUrl)
  assertWebChatKeyTarget(current.protocol, baseUrl, current.apiKey)
  const headers = new Headers({ 'Content-Type': 'application/json' })
  if (current.apiKey) headers.set('Authorization', `Bearer ${current.apiKey}`)
  try {
    const response = await fetch(endpoint, {
      method: 'POST', headers, body: init.body, signal: init.signal,
      credentials: 'omit', cache: 'no-store', mode: 'cors', redirect: 'error', referrerPolicy: 'no-referrer',
    })
    const declaredLength = Number(response.headers.get('content-length'))
    if (Number.isFinite(declaredLength) && declaredLength > MAX_RESPONSE_BYTES) throw new Error('API 响应过大')
    if (!response.body) return response.ok ? response : await sanitizeWebErrorResponse(response,init.strictReviewTransport)
    let bytes = 0
    const reader = response.body.getReader()
    const safeSource = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const result = await reader.read()
          if (result.done) {
            reader.releaseLock()
            controller.close()
          }
          else controller.enqueue(result.value)
        } catch (error) {
          controller.error((error as Error)?.name === 'AbortError' ? new DOMException('Aborted', 'AbortError') : new Error('API 响应读取失败'))
        }
      },
      async cancel(reason) {
        await reader.cancel(reason).catch(() => undefined)
        reader.releaseLock()
      },
    })
    const limited = safeSource.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        bytes += chunk.byteLength
        if (bytes > MAX_RESPONSE_BYTES) throw new Error('API 响应过大')
        controller.enqueue(chunk)
      },
    }))
    const limitedResponse = new Response(limited, { status: response.status, statusText: response.statusText, headers: response.headers })
    if (!limitedResponse.ok) return await sanitizeWebErrorResponse(limitedResponse,init.strictReviewTransport)
    const requestBody = JSON.parse(init.body || '{}') as { stream?: boolean }
    if (requestBody.stream !== true) {
      const text = await limitedResponse.text()
      try {
        JSON.parse(text)
      } catch {
        return new Response(JSON.stringify({ error: { message: 'API 返回了无效 JSON' } }), {
          status: 502,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      return new Response(text, { status: response.status, statusText: response.statusText, headers: response.headers })
    }
    return limitedResponse
  } catch (error) {
    if ((error as Error)?.name === 'AbortError') throw error
    if (error instanceof Error && error.message === 'API 响应过大') throw error
    throw new Error('API 请求失败，请确认地址可访问且服务允许浏览器跨域请求')
  }
}

export async function requestWebAiChat(request: WebAiRequest): Promise<string> {
  const model = request.model.trim()
  if (!model) throw new Error('请填写模型名称')
  const current = useSettingsStore.getState().ai
  if (current.protocol !== 'openai-chat' || current.baseUrl !== request.baseUrl) throw new Error('AI 配置已变更，请重新发送')
  assertWebChatKeyTarget(current.protocol, request.baseUrl, request.apiKey)
  const endpoint = resolveWebChatCompletionsUrl(request.baseUrl)
  const headers = new Headers({ 'Content-Type': 'application/json' })
  if (request.apiKey) headers.set('Authorization', `Bearer ${request.apiKey}`)

  let response: Response
  try {
    response = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({ model, messages: request.messages, stream: false }),
      signal: request.signal,
      credentials: 'omit',
      cache: 'no-store',
      mode: 'cors',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
    })
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error
    throw new Error('API 请求失败，请确认地址可访问且服务允许浏览器跨域请求')
  }

  if (!response.ok) throw new Error(`API 请求失败（HTTP ${response.status}）`)
  const declaredLength = Number(response.headers.get('content-length'))
  if (Number.isFinite(declaredLength) && declaredLength > MAX_RESPONSE_BYTES) {
    throw new Error('API 响应过大')
  }
  const text = await readBoundedText(response, MAX_RESPONSE_BYTES)
  if (text === null) throw new Error('API 响应过大或读取失败')
  try {
    return readAssistantContent(JSON.parse(text))
  } catch (error) {
    if (error instanceof SyntaxError) throw new Error('API 返回了无效 JSON')
    throw error
  }
}

/** 测试 Web 端 AI 连通性；只使用浏览器 fetch，不经过桌面代理。 */
export async function testWebAiConnection(request: WebAiConnectionRequest): Promise<ValidateResult> {
  const model = request.model.trim()
  if (!model) return { ok: false, error: 'bad_request', message: '请填写模型名称' }

  let endpoint: string
  try {
    endpoint = resolveWebChatCompletionsUrl(request.baseUrl)
    const current = useSettingsStore.getState().ai
    if (current.baseUrl !== request.baseUrl || current.protocol !== 'openai-chat') throw new Error('AI 配置已变更，请重新测试')
    assertWebChatKeyTarget(current.protocol, request.baseUrl, request.apiKey)
  } catch (error) {
    return { ok: false, error: 'bad_request', message: error instanceof Error ? error.message : String(error) }
  }

  const headers = new Headers({ 'Content-Type': 'application/json' })
  if (request.apiKey) headers.set('Authorization', `Bearer ${request.apiKey}`)
  const controller = new AbortController()
  let timedOut = false
  const timeout = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, normalizeRequestTimeoutMs(request.timeoutMs))

  try {
    const body:Record<string,unknown>={model,messages:[{role:'user',content:'hi'}],max_tokens:5,stream:false}
    adaptOfficialOpenAIRequest({protocol:'openai-chat',baseUrl:request.baseUrl,chatModel:model},body,'off')
    const response = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
      credentials: 'omit',
      cache: 'no-store',
      mode: 'cors',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
    })

    if (response.ok) return { ok: true }
    if (response.status === 401 || response.status === 403) {
      return { ok: false, error: 'auth_failed', message: 'API Key 无效或权限不足' }
    }
    if (response.status === 404) {
      return { ok: false, error: 'not_found', message: '端点或模型不存在，请检查 Base URL 和模型名称' }
    }
    if (response.status === 400 || response.status === 422) {
      return { ok: false, error: 'bad_request', message: '请求参数被拒绝，可能是模型名称不支持' }
    }
    return { ok: false, error: 'unknown', message: `服务返回 HTTP ${response.status}` }
  } catch (error) {
    if (timedOut || (error as Error)?.name === 'AbortError') {
      return { ok: false, error: 'timeout', message: '连接超时，请检查网络或地址是否正确' }
    }
    return {
      ok: false,
      error: 'network_error',
      message: '网络连接失败：API 请求失败，请确认地址可访问且服务允许浏览器跨域请求',
    }
  } finally {
    clearTimeout(timeout)
  }
}
