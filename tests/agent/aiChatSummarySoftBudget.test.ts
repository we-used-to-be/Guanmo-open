import { describe, expect, it, vi } from 'vitest'
import { prepareCompressedChatHistory } from '../../src/services/aiChatSummary'
import { buildMessagesForModel } from '../../src/services/aiChatMessages'
import { estimateRequestTokens, modelInputLimit } from '../../src/services/ai/contextBudget'
import type { AiProvider, ChatMessage, ChatRequest } from '../../src/services/ai/types'

function scenario(window: number, target: number, maxOutputTokens?:number) {
  const constraint='红色是唯一许可颜色，不得采用蓝色。'
  const messages=Array.from({length:24},(_,i):ChatMessage[]=>[
    {role:'user',id:'u'+i,content:i===0?constraint:'问题'+i},
    {role:'assistant',id:'a'+i,parentId:'u'+i,content:'回答'+i+' '+ 'x'.repeat(24)},
  ]).flat()
  const question:ChatMessage={role:'user',content:'继续解释。'}
  const estimate=(history:ChatMessage[])=>estimateRequestTokens(buildMessagesForModel({history,userMessage:question}))
  const fill=target-estimate(messages)
  expect(fill).toBeGreaterThan(0)
  for(let i=1;i<24;i++) messages[i*2+1].content+='x'.repeat(Math.floor(fill/23)*4)
  messages.at(-1)!.content+='x'.repeat((target-estimate(messages))*4)
  expect(estimate(messages)).toBe(target)
  const chat=vi.fn(async (_r:ChatRequest)=>({content:JSON.stringify({goals:[],constraints:[constraint],corrections:[],conclusions:[],pending:[],evidence:[]}),finishReason:'stop'}))
  const options={
    client:{chat,contextWindow:window,maxOutputTokens} as unknown as AiProvider,messages,userMessage:question,sessionId:'scenario',
    loadEarly:async()=>[],getLiveHistoryVersion:()=>messages,isCurrent:()=>true,signal:new AbortController().signal,
    cache:{current:null},estimateHistory:estimate,
  }
  return {options,messages,question,estimate,chat,constraint}
}

describe('soft history budget measured savings and platform isolation',()=>{
  it.each([[5898,5038,4096],[6144,5326,undefined]])('returns to lower target instead of increasing input: hard=%i, initial=%i',async(limit,target,maxOutputTokens)=>{
    const f=scenario(8192,target!,maxOutputTokens)
    // In the unified budget branch the supplied output capability selects the unified reserve.
    expect(modelInputLimit(8192,maxOutputTokens)).toBe(limit)
    const compressed=await prepareCompressedChatHistory(f.options)
    const after=f.estimate(compressed)
    console.info('SOFT_COMPARE',JSON.stringify({limit,initial:target,after,calls:f.chat.mock.calls.length,retained:compressed.length}))
    expect(compressed[0].content).toContain(f.constraint)
    expect(after).toBeLessThanOrEqual(Math.floor(limit!*.65))
  })
  it('Web-compatible budget avoids proactive spend even above 80%',async()=>{
    const f=scenario(32768,26422)
    expect(modelInputLimit(32768)).toBe(30720)
    const compressed=await prepareCompressedChatHistory(Object.assign(f.options,{proactive:false}))
    console.info('WEB_COMPARE',JSON.stringify({initial:26422,after:f.estimate(compressed),calls:f.chat.mock.calls.length}))
    expect(f.chat).not.toHaveBeenCalled()
    expect(compressed.map(m=>m.content)).toEqual(f.messages.map(m=>m.content))
  })
  it('retains an identical batch while appending 16 short follow-up turns',async()=>{
    const f=scenario(8192,5038,4096)
    const results=[]
    for(let i=0;i<16;i++){
      const history=await prepareCompressedChatHistory(f.options)
      results.push(f.estimate(history))
      expect(history[0].content).toContain(f.constraint)
      f.messages.push({role:'user',id:'new-u'+i,content:'继续'+i},{role:'assistant',id:'new-a'+i,parentId:'new-u'+i,content:'补充'+ 'x'.repeat(100)})
    }
    console.info('FOLLOWUP_COMPARE',JSON.stringify({calls:f.chat.mock.calls.length,results}))
    expect(f.chat.mock.calls.length).toBeLessThanOrEqual(2)
  })
})

it('does not pay for extraction when fixed request overhead defeats the target',async()=>{
  const f=scenario(8192,3000,4096)
  const cost=(history:ChatMessage[])=>f.estimate(history)+2038
  expect(cost(f.messages)).toBe(5038)
  const history=await prepareCompressedChatHistory({...f.options,estimateHistory:cost})
  expect(f.chat).not.toHaveBeenCalled()
  expect(cost(history)).toBe(5038)
})

it('keeps all original messages rather than claiming extraction savings beyond the independent 6000-token cap',async()=>{
  const f=scenario(65536,54000,4096)
  // A big optional compression cannot admit all of its old turns within the
  // bounded extraction. Preserve their raw messages and skip unprofitable work.
  f.messages[4].content='A unique earlier constraint that must remain visible.'
  const history=await prepareCompressedChatHistory(f.options)
  expect(history.map(m=>m.content)).toEqual(f.messages.map(m=>m.content))
  expect(f.chat).not.toHaveBeenCalled()
})

it('retains the rejected summary result without repeating a paid extraction',async()=>{
  const f=scenario(8192,5038,4096)
  const many=Array(16).fill(f.constraint)
  f.chat.mockResolvedValue({content:JSON.stringify({goals:many,constraints:many,corrections:many,conclusions:many,pending:many,evidence:many}),finishReason:'stop'})
  for(let i=0;i<3;i++){
    const history=await prepareCompressedChatHistory(f.options)
    expect(f.estimate(history)).toBe(5038)
    expect(history.map(m=>m.content)).toEqual(f.messages.map(m=>m.content))
  }
  expect(f.chat).toHaveBeenCalledOnce()
})

it('does not omit a constraint that was outside the bounded extraction even during necessary compression',async()=>{
  const f=scenario(32768,40000)
  f.messages[2].content='Very long early user background '+ 'x'.repeat(22000)
  f.messages[4].content='An independent later constraint '+ 'y'.repeat(3200)
  const marker=f.messages[4].content
  const history=await prepareCompressedChatHistory(f.options)
  expect(f.chat).toHaveBeenCalledOnce()
  expect(JSON.stringify(f.chat.mock.calls)).not.toContain(marker)
  // Either keep an admitted summary plus the intact source turn, or return the
  // original scope to the existing hard-fitting stage; never invent coverage.
  expect(history.some(m=>m.content===marker)).toBe(true)
})
