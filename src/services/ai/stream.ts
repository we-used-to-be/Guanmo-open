import type { StreamChunk } from './types'

export function isIncompleteFinishReason(reason: unknown): boolean {
  return reason === 'length' || reason === 'content_filter' || reason === 'error'
}

export async function* parseSSEStream(
  response: Response,
  options: { strictErrors?: boolean } = {},
): AsyncIterable<StreamChunk> {
  const reader = response.body?.getReader()
  if (!reader) throw new Error('No response body')

  const decoder = new TextDecoder()
  let buffer = ''

  const parseEvent = (eventText: string): StreamChunk | null => {
    const data = eventText
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trimStart())
      .join('\n')

    if (!data) return null
    if (data === '[DONE]') return { content: '', done: true }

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
    if (hasError && options.strictErrors) throw new Error('API 流式响应返回错误')
    const done = Boolean(choice?.finish_reason) || hasError
    return { content, done, toolCallDeltas,
      ...(hasError || isIncompleteFinishReason(choice?.finish_reason) ? { incomplete: true } : {}) }
  }

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break

      buffer += decoder.decode(value, { stream: true })

      // 改进：支持多种分隔符格式
      const events = buffer.split(/\r?\n\r?\n|\n\n|\r\r/)
      buffer = events.pop() || ''

      for (const event of events) {
        if (!event.trim()) continue
        const chunk = parseEvent(event)
        if (!chunk) continue
        if (chunk.content || chunk.toolCallDeltas?.length || chunk.done) yield chunk
        if (chunk.done) return
      }

      // 改进：处理单行事件（没有空行分隔的情况）
      const lines = buffer.split(/\r?\n/)
      const completeEvents: string[] = []
      let i = 0
      while (i < lines.length) {
        if (lines[i].trim() === '') {
          // 空行表示事件结束
          if (completeEvents.length > 0) {
            const eventText = completeEvents.join('\n')
            const chunk = parseEvent(eventText)
            if (chunk) {
              if (chunk.content || chunk.toolCallDeltas?.length || chunk.done) yield chunk
              if (chunk.done) return
            }
            completeEvents.length = 0
          }
        } else {
          completeEvents.push(lines[i])
        }
        i++
      }
      buffer = completeEvents.join('\n')
    }

    // 处理剩余的缓冲区内容
    buffer += decoder.decode()
    if (buffer.trim()) {
      const tail = parseEvent(buffer)
      if (tail && (tail.content || tail.toolCallDeltas?.length || tail.done)) yield tail
      if (tail?.done) return
    }
  } finally {
    reader.releaseLock()
  }

  yield { content: '', done: true, incomplete: true }
}
