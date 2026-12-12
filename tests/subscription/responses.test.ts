import { describe,it,expect,vi } from 'vitest'
import { SubscriptionProvider } from '@/services/ai/providers/subscription'
import type { ChatRequest, ModelMessage } from '@/services/ai/types'
const text = (t:string) => ({type:'message',role:'assistant',content:[{type:'output_text',text:t}]})
const call = (i:string) => ({type:'function_call',namespace:'guanmo',name:'search_memory',arguments:'{"query":"test"}',call_id:i})
const complete = (output:unknown[]) => ({type:'response.completed',response:{status:'completed',output}})
export function fixture(events:unknown[], bytewise=false) {
  const data=new TextEncoder().encode(events.map(e=>'data: '+JSON.stringify(e)+'\r\n\r\n').join(''))
  return new Response(new ReadableStream({start(c){if(bytewise)for(const b of data)c.enqueue(Uint8Array.of(b));else c.enqueue(data);c.close()}}),{headers:{'Content-Type':'text/event-stream'}})
}
const base:ChatRequest={messages:[{role:'system',content:'system'},{role:'user',content:'question'}],tools:[{type:'function',function:{name:'search_memory',description:'lookup',parameters:{type:'object',properties:{},required:[]}}}]}
const native=(id:string)=>({id,type:'function' as const,function:{name:'search_memory',arguments:'{"query":"test"}'}})
describe('subscription: completed native frames only',()=>{
 it('replays ordered provider items and matches two same-name results by call_id, not index',async()=>{
   const raw=[{type:'reasoning',id:'r',encrypted_content:'opaque-fixture',summary:[]},call('two'),text('中'),call('one')]
   const fetch=vi.fn().mockResolvedValueOnce(fixture([{type:'response.output_text.delta',delta:'中'},complete(raw)],true)).mockResolvedValueOnce(fixture([complete([text('done')])]))
   const p=new SubscriptionProvider('model','generation','lease',new AbortController().signal,fetch)
   const a=await p.chat(base);expect(a.toolCalls?.map(c=>c.id)).toEqual(['two','one'])
   const messages:ModelMessage[]=[...base.messages,{role:'assistant',content:a.content,tool_calls:[native('two'),native('one')]},
     {role:'tool',tool_call_id:'one',content:'first'},{role:'tool',tool_call_id:'two',content:'second'}]
   expect((await p.chat({...base,messages})).content).toBe('done')
   const wire=JSON.parse(fetch.mock.calls[1][2]);expect(wire.input.slice(2)).toEqual([...raw,{type:'function_call_output',call_id:'one',output:'first'},{type:'function_call_output',call_id:'two',output:'second'}])
   expect(wire).toMatchObject({model:'model',stream:true,store:false,tools:[{type:'namespace',name:'guanmo'}]});expect(wire.input[0].role).toBe('developer');expect(wire).not.toHaveProperty('previous_response_id');expect(wire).not.toHaveProperty('temperature')
   p.dispose();await expect(p.chat({...base,messages})).rejects.toThrow();expect(fetch).toHaveBeenCalledTimes(2)
 })
 it.each([
   ['conflicting call id',[{type:'response.output_item.added',output_index:0,item:call('different')},complete([call('expected')])]],
   ['conflicting arguments',[{type:'response.function_call_arguments.delta',output_index:0,delta:'{"query":"other"}'},complete([call('a')])]],
   ['truncated',[{type:'response.function_call_arguments.done',arguments:'{}'}]],
   ['duplicate',[complete([call('a'),call('a')])]],
   ['bad arguments',[complete([{...call('a'),arguments:'{'}])]],
   ['not qualified',[complete([{...call('a'),name:'read_context_file'}])]],
   ['other namespace',[complete([{...call('a'),namespace:'other'}])]],
   ['terminal failure',[{type:'response.failed',response:{error:{code:'subscription_sharing_usage_limit_exceeded'}}}]],
   ['incomplete',[{type:'response.incomplete'}]],
   ['inconsistent',[{type:'response.output_text.delta',delta:'x'},complete([text('y')])]],
   ['second terminal',[complete([]),complete([])]],
   ['out of order',[{type:'response.created',sequence_number:2},{...complete([]),sequence_number:1}]],
 ] as const)('fails closed: %s',async(_name,es)=>{
   const f=vi.fn().mockResolvedValue(fixture([...es]));const p=new SubscriptionProvider('m','g','t',new AbortController().signal,f)
   const deltas:unknown[]=[];await expect((async()=>{for await(const c of p.streamChat(base))deltas.push(...(c.toolCallDeltas||[]))})()).rejects.toThrow();expect(deltas).toHaveLength(0);expect(f).toHaveBeenCalledTimes(1)
 })
 it('plain JSON is text, and canceled turns perform no inference',async()=>{
   const ctrl=new AbortController();const prose='{"name":"search_memory","arguments":{}}';const f=vi.fn().mockResolvedValueOnce(fixture([complete([text(prose)])]))
   const p=new SubscriptionProvider('m','g','t',ctrl.signal,f);expect(await p.chat(base)).toMatchObject({content:prose,toolCalls:[]});ctrl.abort();await expect(p.chat(base)).rejects.toThrow();expect(f).toHaveBeenCalledTimes(1)
 })
 it.each([400,401,403,429,503])('does not retry or expose a raw HTTP %i body',async(status)=>{
   const f=vi.fn().mockResolvedValue(new Response('{"detail":"sensitive-fixture"}',{status}));const p=new SubscriptionProvider('m','g','t',new AbortController().signal,f)
   await expect(p.chat(base)).rejects.not.toThrow('sensitive-fixture');expect(f).toHaveBeenCalledTimes(1)
 })
})
