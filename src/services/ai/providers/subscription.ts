import type { AiProvider, ChatRequest, ChatResponse, ChatToolCall, ModelMessage, StreamChunk } from '../types'
import { subscriptionInference, UnsupportedCapabilityError } from '@/services/externalHttp'

type Item = Record<string, unknown>
type Group = { items: Item[]; calls: Map<string, string> }
type Inference = typeof subscriptionInference
const bad = () => new Error('订阅协议响应不完整或不一致，未执行工具。')
const object = (x: unknown): x is Item => typeof x === 'object' && x !== null && !Array.isArray(x)
const id = (s: unknown): s is string => typeof s === 'string' && s.length > 0 && s.length <= 256
const max = 16 * 1024 * 1024
export function subscriptionError(status: number, code?: unknown): Error {
  if (code === 'subscription_sharing_usage_limit_exceeded' || status === 429) return new Error('订阅用量受限。请稍后重试，或在 ChatGPT 设置中查看用量。')
  if (status === 401 || code === 'subscription_sharing_invalid_user') return new Error('订阅身份未获接受，请在设置中重新连接。')
  if (status === 403 || code === 'subscription_sharing_user_not_eligible') return new Error('当前账号、工作区或地区不支持此订阅请求。')
  if (code === 'subscription_sharing_unsupported_capability' || status === 400) return new Error('订阅模型不接受当前输入或功能。')
  if (status === 503 || code === 'subscription_sharing_usage_unavailable') return new Error('暂时无法确认订阅可用性，请稍后手动重试。')
  return new Error('订阅请求未完成。没有改用其他付费路径。')
}
async function* events(r: Response, signal: AbortSignal): AsyncGenerator<Item> {
  if (!r.ok) { const e = await r.json().catch(() => null); throw subscriptionError(r.status, e?.error?.code) }
  if (!r.body || !/^text\/event-stream(?:;|$)/i.test(r.headers.get('content-type') || '')) throw bad()
  const reader = r.body.getReader(), dec = new TextDecoder('utf-8', { fatal: true })
  let bytes = 0, buffer = '', last = -1
  try {
    for (;;) {
      signal.throwIfAborted()
      const { value, done } = await reader.read()
      signal.throwIfAborted()
      bytes += value?.byteLength || 0
      if (bytes > max) throw bad()
      buffer += dec.decode(value, { stream: !done })
      for (;;) {
        const match = /\r?\n\r?\n/.exec(buffer)
        if (!match) break
        const lines = buffer.slice(0, match.index).split(/\r?\n/); buffer = buffer.slice(match.index + match[0].length)
        const data = lines.filter(l => l.startsWith('data:')).map(l => l.slice(5).trimStart()).join('\n')
        if (!data || data === '[DONE]') continue
        let e: unknown; try { e = JSON.parse(data) } catch { throw bad() }
        if (!object(e) || typeof e.type !== 'string') throw bad()
        if (e.sequence_number !== undefined) {
          if (typeof e.sequence_number !== 'number' || !Number.isSafeInteger(e.sequence_number) || e.sequence_number <= last) throw bad()
          last = e.sequence_number
        }
        yield e
      }
      if (done) { if (buffer.trim()) throw bad(); return }
    }
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock() }
}
/** Per foreground turn only. The executor owns authorization. This map cannot outlive the lease. */
export class SubscriptionProvider implements AiProvider {
  readonly nativeOnly = true
  private groups = new Map<string, Group>()
  private bytes = 0
  constructor(readonly model: string, private generation: string, private turn: string, private signal: AbortSignal,
    private fetch: Inference = subscriptionInference) {}
  dispose() { this.groups.clear(); this.bytes = 0 }
  private project(messages: ModelMessage[]): Item[] {
    const input: Item[] = []
    for (let i = 0; i < messages.length; i++) {
      const m = messages[i]
      if ('tool_calls' in m) {
        const calls = m.tool_calls, group = this.groups.get(calls[0]?.id)
        if (!group || calls.length !== group.calls.size || new Set(calls.map(c => c.id)).size !== calls.length ||
          calls.some(c => group.calls.get(c.id) !== c.function.name)) throw bad()
        input.push(...group.items)
        const used = new Set<string>()
        for (let j = 0; j < calls.length; j++) {
          const res = messages[++i]
          if (!res || res.role !== 'tool' || !group.calls.has(res.tool_call_id) || used.has(res.tool_call_id)) throw bad()
          used.add(res.tool_call_id); input.push({ type: 'function_call_output', call_id: res.tool_call_id, output: res.content })
        }
      } else if (m.role === 'tool') throw bad()
      else input.push({ role: m.role === 'system' ? 'developer' : m.role, content: m.content })
    }
    return input
  }
  async *streamChat(q: ChatRequest): AsyncGenerator<StreamChunk> {
    const signal = q.signal ? AbortSignal.any([this.signal, q.signal]) : this.signal
    signal.throwIfAborted()
    const tools = q.toolChoice === 'none' ? [] : (q.tools || []).map(t => ({ type: 'function', ...t.function, strict: false }))
    const body = JSON.stringify({ model: this.model, input: this.project(q.messages), store: false, stream: true,
      include: ['reasoning.encrypted_content'],
      ...(tools.length ? { tools: [{ type: 'namespace', name: 'guanmo', description: '本轮已授权的观墨工具', tools }] } : {}) })
    const res = await this.fetch(this.generation, this.turn, body, signal)
    let complete: Item | undefined, text = ''
    type PartialCall = { itemId?:string; call?:string; name?:string; namespace?:string; args:string; done?:string; added?:boolean; closed?:boolean }
    const partial = new Map<number,PartialCall>()
    const observe = (e:Item, item?:Item) => {
      const n=e.output_index
      if (typeof n !== 'number' || !Number.isSafeInteger(n) || n<0 || n>4096) throw bad()
      const p=partial.get(n)||{args:''}; partial.set(n,p)
      for(const [k,value] of [['itemId',item?.id??e.item_id],['call',item?.call_id],['name',item?.name],['namespace',item?.namespace]] as const){
        if(value!==undefined){if(!id(value)||p[k]!==undefined&&p[k]!==value) throw bad();p[k]=value}
      }
      if(e.type==='response.output_item.added'){if(p.added||p.closed)throw bad();p.added=true}
      else if(e.type==='response.output_item.done'){if(p.closed || typeof item?.arguments!=='string'||p.done!==undefined&&p.done!==item.arguments)throw bad();p.closed=true;p.done=item.arguments}
      else if(e.type==='response.function_call_arguments.delta'){if(p.done!==undefined||p.closed||typeof e.delta!=='string')throw bad();p.args+=e.delta}
      else if(e.type==='response.function_call_arguments.done'){if(p.done!==undefined||p.closed||typeof e.arguments!=='string')throw bad();p.done=e.arguments}
    }
    // A completed event is authoritative; never execute partially assembled arguments.
    for await (const e of events(res, signal)) {
      if (complete) throw bad()
      if (e.type === 'response.failed' || e.type === 'response.incomplete' || e.type === 'error') {
        const err = object(e.response) ? e.response.error : e.error
        throw subscriptionError(0, object(err) ? err.code : e.code)
      }
      if ((e.type==='response.output_item.added'||e.type==='response.output_item.done') && object(e.item) && e.item.type==='function_call') observe(e,e.item)
      if (e.type==='response.function_call_arguments.delta'||e.type==='response.function_call_arguments.done') observe(e)
      if (e.type === 'response.output_text.delta') {
        if (typeof e.delta !== 'string') throw bad()
        text += e.delta; yield { content: e.delta, done: false }
      }
      if (e.type === 'response.completed') {
        if (!object(e.response) || e.response.status !== 'completed' || !Array.isArray(e.response.output)) throw bad()
        complete = e.response
      }
    }
    signal.throwIfAborted()
    if (!complete) throw bad()
    const items = complete.output as unknown[], calls = new Map<string, string>(), raw: Item[] = [], deltas: NonNullable<StreamChunk['toolCallDeltas']> = []
    for (const [index,p] of partial){
      const v=items[index]
      if(!object(v)||v.type!=='function_call'||p.itemId!==undefined&&v.id!==p.itemId||p.call!==undefined&&v.call_id!==p.call||
        p.name!==undefined&&v.name!==p.name||p.namespace!==undefined&&v.namespace!==p.namespace||
        p.args&&v.arguments!==p.args||p.done!==undefined&&v.arguments!==p.done) throw bad()
    }
    let finalText = ''
    for (const v of items) {
      if (!object(v)) throw bad()
      if (v.type === 'function_call') {
        if (v.namespace !== 'guanmo' || !id(v.name) || !tools.some(t => t.name === v.name) || !id(v.call_id) ||
          calls.has(v.call_id) || this.groups.has(v.call_id) || typeof v.arguments !== 'string' ||
          v.status && v.status !== 'completed') throw bad()
        let args: unknown; try { args = JSON.parse(v.arguments) } catch { throw bad() }
        if (!object(args)) throw bad()
        calls.set(v.call_id,v.name); deltas.push({ index: deltas.length, id:v.call_id, name:v.name, arguments:v.arguments })
      } else if (v.type === 'message') {
        if (v.role !== 'assistant' || !Array.isArray(v.content)) throw bad()
        for (const c of v.content) {
          if (!object(c)) throw bad()
          if (c.type === 'output_text' && typeof c.text === 'string') finalText += c.text
          else if (c.type === 'refusal' && typeof c.refusal === 'string') finalText += c.refusal
          else throw bad()
        }
      } else if (v.type !== 'reasoning') throw bad()
      raw.push(v)
    }
    if (finalText !== text && text) throw bad()
    if (!text && finalText) yield { content: finalText, done: false }
    if (calls.size) {
      this.bytes += JSON.stringify(raw).length
      if (this.bytes > 2 * 1024 * 1024 || this.groups.size + calls.size > 32) throw bad()
      const group = { items:raw, calls }; for (const k of calls.keys()) this.groups.set(k,group)
    }
    yield { content:'', done:true, toolCallDeltas:deltas }
  }
  async chat(q: ChatRequest): Promise<ChatResponse> {
    let content = ''; const calls: ChatToolCall[] = []
    for await (const c of this.streamChat(q)) {content += c.content; for (const d of c.toolCallDeltas || []) calls.push({id:d.id,name:d.name!,args:JSON.parse(d.arguments!)})}
    return {id:'',role:'assistant',content,toolCalls:calls}
  }
  async embedding():Promise<never>{throw new UnsupportedCapabilityError('订阅 Embedding')}
  async batchEmbedding():Promise<never>{throw new UnsupportedCapabilityError('订阅 Embedding')}
  async listModels():Promise<never>{throw new UnsupportedCapabilityError('推理轮次内模型发现')}
  async validateConfig(){return {ok:false,message:'请在订阅设置中检查连接'}}
}
