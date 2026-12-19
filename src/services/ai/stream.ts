import type { StreamChunk } from './types'
import { AiError } from './errors'

export function isIncompleteFinishReason(reason: unknown): boolean {
  return reason === 'length' || reason === 'content_filter' || reason === 'error'
}

// Only predefined enum values may cross the Web error scrubber or be used
// for bounded workflow recovery. Never pass through provider-supplied prose.
export function reviewGatewaySignal(value: unknown): {code:string;param?:string}|null {
  if (!value || typeof value!=='object')return null
  const obj=value as {code?:unknown;type?:unknown;param?:unknown}
  const fields=[obj.code,obj.type]
  if(fields.some(x=>['content_filter','content_policy_violation','moderation_blocked','safety_violation'].some(key=>key===x)))return {code:'content_filter'}
  if(fields.some(x=>x==='context_length_exceeded'||x==='context_window_exceeded'))return {code:'context_length_exceeded'}
  const field=typeof obj.param==='string'?obj.param.split('.')[0]:''
  if(['thinking','thinkingConfig','reasoning_effort','enable_thinking'].includes(field)
    && ['unsupported_parameter','unknown_parameter','unrecognized_parameter','unsupported_value'].some(x=>x===obj.code))return {code:'unsupported_parameter',param:field}
  return null
}

export async function* parseSSEStream(
  response: Response,
  options: { strictErrors?: boolean; reviewErrors?: boolean } = {},
): AsyncIterable<StreamChunk> {
  const reader = response.body?.getReader()
  if (!reader) throw new Error('No response body')

  const decoder = new TextDecoder()
  let buffer = ''
  let reachedEof = false

  const parseEvent = (eventText: string): StreamChunk | null => {
    const data = eventText
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trimStart())
      .join('\n')

    if (!data) return null
    if (data === '[DONE]') return { content: '', done: true, ...(options.reviewErrors?{incomplete:true}:{}) }

    let parsed: any
    try {
      parsed = JSON.parse(data)
    } catch {
      console.warn(`[AI Stream] 忽略无法解析的 SSE 事件（${data.length} 字符）`)
      if (options.strictErrors) throw new Error('API 返回了无效 SSE 响应')
      return null
    }
    if (!parsed || typeof parsed !== 'object' || (Array.isArray(parsed.choices?.[0]?.delta?.tool_calls) && parsed.choices[0].delta.tool_calls.some((call: unknown) => !call || typeof call !== 'object'))) {
      if (options.strictErrors) throw new Error('API 返回了无效 SSE 响应')
      return null
    }
    const choice = parsed.choices?.[0]
    const content = choice?.delta?.content ?? choice?.message?.content ?? ''
    const toolCallDeltas = Array.isArray(choice?.delta?.tool_calls)
      ? choice.delta.tool_calls
          .filter((call: { index?: unknown }) => typeof call.index === 'number')
          .map((call: { index: number; id?: string; function?: { name?: string; arguments?: string } }) => ({
            index: call.index,
            id: call.id,
            name: call.function?.name,
            arguments: call.function?.arguments,
          }))
      : undefined
    const hasError = Boolean(parsed.error || choice?.error)
    if(hasError && options.reviewErrors){
      const signal=reviewGatewaySignal(parsed.error||choice?.error)
      if(signal?.code==='content_filter')return {content:'',done:true,incomplete:true,finishReason:'content_filter'}
      if(signal?.code==='context_length_exceeded')throw new AiError('模型报告上下文超限','context_length_exceeded',400)
    }
    if (hasError && options.strictErrors) throw new Error('API 流式响应返回错误')
    const done = Boolean(choice?.finish_reason) || hasError
    const tokens=options.reviewErrors?parsed.usage:undefined
    const usage=tokens&&[tokens.prompt_tokens,tokens.completion_tokens,tokens.total_tokens].every(n=>Number.isSafeInteger(n)&&n>=0)
      ?{promptTokens:tokens.prompt_tokens,completionTokens:tokens.completion_tokens,totalTokens:tokens.total_tokens}:undefined
    return { content, done, toolCallDeltas, ...(usage?{usage}:{}),
      ...(typeof choice?.finish_reason === 'string' ? { finishReason: choice.finish_reason } : {}),
      ...(hasError || isIncompleteFinishReason(choice?.finish_reason) ? { incomplete: true } : {}) }
  }

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) { reachedEof = true; break }

      buffer += decoder.decode(value, { stream: true })

      // 改进：支持多种分隔符格式
      const events = buffer.split(/\r?\n\r?\n|\n\n|\r\r/)
      buffer = events.pop() || ''

      for (const event of events) {
        if (!event.trim()) continue
        const chunk = parseEvent(event)
        if (!chunk) continue
        if (chunk.content || chunk.toolCallDeltas?.length || chunk.usage || chunk.done) yield chunk
        if (chunk.done) return
      }

      // A transport chunk may end after just one newline of the blank-line
      // delimiter. Keep the *exact* tail until another chunk or EOF. Splitting
      // and rejoining lines here would discard that newline, merging events.

    }

    // 处理剩余的缓冲区内容
    buffer += decoder.decode()
    if (buffer.trim()) {
      const tail = parseEvent(buffer)
      if (tail && (tail.content || tail.toolCallDeltas?.length || tail.usage || tail.done)) yield tail
      if (tail?.done) return
    }
  } finally {
    // The workflow may exit on a terminal or malformed event before transport
    // EOF. Propagate cancellation to the native/Web reader, not just its lock.
    if(options.reviewErrors && !reachedEof)void reader.cancel().catch(()=>undefined)
    reader.releaseLock()
  }

  yield { content: '', done: true, incomplete: true }
}
