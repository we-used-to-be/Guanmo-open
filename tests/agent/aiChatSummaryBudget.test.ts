import { describe, expect, it, vi } from 'vitest'
import { prepareCompressedChatHistory } from '../../src/services/aiChatSummary'
import { buildMessagesForModel } from '../../src/services/aiChatMessages'
import { estimateRequestTokens, modelInputLimit } from '../../src/services/ai/contextBudget'
import type { AiProvider, ChatMessage, ChatRequest } from '../../src/services/ai/types'

function fixture(window: number, size: number) {
  const correction = 'User constraint: no blue. Preserve red.'
  const messages: ChatMessage[] = Array.from({ length: 24 }, (_, i): ChatMessage[] => [
    { role: 'user', id: 'u'+i, content: i === 0 ? correction : 'Q'+i },
    { role: 'assistant', id: 'a'+i, parentId: 'u'+i, content: 'A'+i+' '+ 'x'.repeat(size) },
  ]).flat()
  const chat = vi.fn(async (r: ChatRequest) => {
    expect(estimateRequestTokens(r.messages) + r.maxTokens!).toBeLessThanOrEqual(window)
    expect(r.messages[1].content).toContain(correction)
    return { content: JSON.stringify({ goals: [], constraints: [correction], corrections: [], conclusions: [], pending: [], evidence: [] }), finishReason: 'stop' }
  })
  const controller = new AbortController()
  const options: Parameters<typeof prepareCompressedChatHistory>[0] = {
    client: { chat, contextWindow: window } as unknown as AiProvider,
    messages, userMessage: { role:'user', content: 'Explain the red result.' }, sessionId:'session',
    loadEarly:async()=>[], getLiveHistoryVersion:()=>messages, isCurrent:()=>true, signal:controller.signal, cache:{ current:null },
  }
  return { options, messages, correction, chat, controller }
}

describe('conversation summary dynamic history budget', () => {
  it.each([8192,16384,32768,65536,131072,262144])('fits full selected recent turns and summary at %i', async window => {
    const f=fixture(window, Math.floor(window*.26))
    const history=await prepareCompressedChatHistory(f.options)
    expect(history[0].content).toContain(f.correction)
    expect(f.chat).toHaveBeenCalledTimes(1)
    expect(history.slice(1).length%2).toBe(0)
    expect(history.slice(1).map(x=>x.content)).toEqual(f.messages.slice(-(history.length-1)).map(x=>x.content))
    expect(estimateRequestTokens(buildMessagesForModel({history,userMessage:f.options.userMessage}))).toBeLessThanOrEqual(modelInputLimit(window))
    expect(await prepareCompressedChatHistory(f.options)).toEqual(history)
    expect(f.chat).toHaveBeenCalledTimes(1)
  })

  it('compresses when fixed four recent turns and current reference cannot fit', async () => {
    const f=fixture(8192,6500)
    f.options.userMessage={role:'user',content:'Discuss this with the reference.\n\n'+'z'.repeat(6500)}
    const history=await prepareCompressedChatHistory(f.options)
    expect(history[0].content).toContain(f.correction)
    expect(history.length).toBeLessThan(9)
    expect(history[0].content).not.toContain('z'.repeat(80))
    expect(estimateRequestTokens(buildMessagesForModel({history,userMessage:f.options.userMessage}))).toBeLessThanOrEqual(modelInputLimit(8192))
  })

  it('does not return foreign session history on short conversations',async()=>{
    const f=fixture(8192,100)
    f.options.messages=[...f.messages.slice(0,2),{role:'user',content:'foreign',sessionId:'elsewhere'}]
    expect(JSON.stringify(await prepareCompressedChatHistory(f.options))).not.toContain('foreign')
  })
})

it('uses actual first-request cost, including selected context and tool definitions', async () => {
  const f=fixture(8192,600)
  const cost=(history:ChatMessage[])=>estimateRequestTokens(buildMessagesForModel({history,userMessage:f.options.userMessage,supplementalContext:'reference '.repeat(700)})) + 1100
  expect(cost(f.messages)).toBeGreaterThan(modelInputLimit(8192))
  const history=await prepareCompressedChatHistory({...f.options,estimateHistory:cost})
  expect(f.chat).toHaveBeenCalledOnce()
  expect(history[0].content).toContain(f.correction)
  expect(cost(history)).toBeLessThanOrEqual(modelInputLimit(8192))
})

it('rejects a truncated extraction, never writes it into the cache', async()=>{
  const f=fixture(8192,6500)
  f.chat.mockResolvedValueOnce({content:JSON.stringify({ goals:[], constraints:[f.correction], corrections:[], conclusions:[],pending:[],evidence:[] }),finishReason:'length'})
  expect(await prepareCompressedChatHistory(f.options)).toHaveLength(f.messages.length)
  expect(f.options.cache.current).toBeNull()
  expect((await prepareCompressedChatHistory(f.options))[0].content).toContain(f.correction)
  expect(f.chat).toHaveBeenCalledTimes(2)
})

it('prioritizes user constraints over oversized older assistant explanations', async () => {
  const f=fixture(8192,15000)
  f.messages[0].content='Start a different topic.'
  f.messages[12].content=f.correction
  const history=await prepareCompressedChatHistory(f.options)
  expect(f.chat).toHaveBeenCalledOnce()
  expect(history[0].content).toContain(f.correction)
  expect(history[0].content).toContain('"id":"u6"')
})

it('rebuilds the cache when the active model budget changes on the same provider', async()=>{
  const f=fixture(8192,6500)
  await prepareCompressedChatHistory(f.options)
  const first=f.options.cache.current
  expect(first).not.toBeNull()
  Object.defineProperty(f.options.client,'contextWindow',{value:16384})
  await prepareCompressedChatHistory(f.options)
  expect(f.chat).toHaveBeenCalledTimes(2)
  expect(f.options.cache.current?.key).not.toBe(first?.key)
})

it('proactively compresses an otherwise fitting history above the soft threshold',async()=>{
  const f=fixture(8192,100)
  while(estimateRequestTokens(buildMessagesForModel({history:f.messages,userMessage:f.options.userMessage})) < modelInputLimit(8192)*.85) {
    f.messages.forEach(m=>{ if(m.role==='assistant')m.content+=' '+ 'x'.repeat(48) })
  }
  expect(estimateRequestTokens(buildMessagesForModel({history:f.messages,userMessage:f.options.userMessage}))).toBeLessThan(modelInputLimit(8192))
  expect((await prepareCompressedChatHistory(f.options))[0].content).toContain(f.correction)
  expect(f.chat).toHaveBeenCalledOnce()
})
