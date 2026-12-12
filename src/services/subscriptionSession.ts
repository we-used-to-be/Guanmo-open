// Rust's protected vault is authoritative. Neither localStorage nor a cached status chooses billing.
import { invoke } from '@tauri-apps/api/core'
import { isTauri } from '@/hooks/useTauri'
import { useChatStore } from '@/stores/chatStore'
import type { ChatMessageRow } from './database/persistence'
import type { ChatMessage } from './ai/types'
import type { SubscriptionProvider } from './ai/providers/subscription'
type Billing = 'never'|'subscription'|'api'
export type AccountView = { billing:Billing; revision:number; supported:boolean; generation:string; accounts:[string,string][]; active:string|null; model:string|null; permitted:boolean }
let current:AccountView|undefined, last:AccountView|undefined
let sourceChanges=0
let live: AbortController | undefined
const guards=new Set<()=>void>()
/** Nonsecret process-local billing witness. A failed status read must not erase
 * the last known account when deciding whether an explicit draft retry is safe. */
export function retrySourceWitness(){return last?.generation}
export function watchRetrySource(check:()=>void){guards.add(check);return ()=>{guards.delete(check)}}
export function retrySourceMatches(witness:string|undefined,v:AccountView|undefined){
  return witness!==undefined ? v?.generation===witness : !v || v.billing==='never'
}
export function guardSource(view:AccountView|undefined,cancel:()=>void){
  if(!view)return ()=>{}
  const currentSource=()=>current?.generation===view.generation && current.billing===view.billing &&
    (view.billing!=='subscription' || (current.active===view.active && current.model===view.model && current.permitted))
  if(!currentSource())throw uncertain()
  const check=()=>{if(!currentSource())cancel()}
  guards.add(check);return ()=>{guards.delete(check)}
}
function publish(){for(const g of guards)g()}
let draftOwner:{session:string;owner:string|null}|undefined
const ownerOf=(view:AccountView)=>view.billing==='subscription'?view.active:null
const uncertain = () => new Error('无法确认本机计费来源，未发送请求。请在设置中检查连接。')
const blocked = () => new Error('此对话或草稿属于原连接，已保留在本机。请新建对话后发送。')
export function subscriptionChosen() { return current?.billing==='subscription' }
export const isCurrentSubscription = (g?:string) => !g || !!(current?.generation===g && current.billing==='subscription' && current.model && current.active && current.permitted)
function expireCards() {
  const {messages}=useChatStore.getState()
  let changed=false
  const next=messages.map(m=>{
    if(m.inlineSelectionEdit?.subscriptionGeneration && !isCurrentSubscription(m.inlineSelectionEdit.subscriptionGeneration)) {
      changed=true;return {...m,inlineSelectionEdit:undefined}
    }
    if(m.actionProposal?.subscriptionGeneration && m.actionProposal.status==='pending' && !isCurrentSubscription(m.actionProposal.subscriptionGeneration)){
      changed=true;return {...m,actionProposal:{...m.actionProposal,status:'expired' as const,errorCategory:'expired' as const,updatedAt:Date.now()}}
    }
    return m
  })
  if(changed)useChatStore.setState({messages:next})
}
export function invalidateSubscription() {
  sourceChanges++;live?.abort('connection_changed'); live=undefined; current=undefined;publish();expireCards()
}
export function reflectSubscription(s:AccountView) {
  if(!s || !['never','subscription','api'].includes(s.billing) || !Number.isSafeInteger(s.revision) ||
    typeof s.supported!=='boolean' || (s.supported && !s.generation) ||
    (s.model && (s.billing!=='subscription'||!s.active)))throw uncertain()
  if(last && s.revision<last.revision)throw uncertain()
  const prev=last;current=s;last=s
  if(prev && (prev.generation!==s.generation || prev.permitted && !s.permitted)){
    sourceChanges++
    live?.abort('connection_changed');live=undefined
    if(prev.billing!==s.billing || (prev.billing==='subscription' && prev.active!==s.active)){
      const chat=useChatStore.getState()
      if((chat.draftInput || chat.contextTags.length) && draftOwner?.session!==chat.currentSessionId)draftOwner={session:chat.currentSessionId,owner:ownerOf(prev)}
    }
  }
  publish();expireCards()
}
/** Only an explicit successful account switch (never a status read) opens an empty
 * conversation. Existing content must be durably saved, and unsent edits always win. */
export async function beginNewChatAfterSwitch(previous:AccountView|undefined,next:AccountView){
  if(!previous?.active||!next.active||previous.active===next.active)return
  const before=useChatStore.getState()
  if(before.streaming||before.draftInput||before.contextTags.length||!before.messages.length ||
    before.messages.some(m=>m.hidden || m.sessionId && m.sessionId!==before.currentSessionId))return
  try{await before.saveCurrentSession()}catch{return}
  const latest=useChatStore.getState()
  if(current?.generation===next.generation && latest.currentSessionId===before.currentSessionId && latest.messages===before.messages &&
    !latest.streaming && !latest.draftInput && !latest.contextTags.length)latest.clearMessages()
}
export async function readAuthority():Promise<AccountView>{
  try{const s=await invoke<AccountView>('subscription_status');reflectSubscription(s);return s}
  catch{invalidateSubscription();throw uncertain()}
}
export async function validateSubscription(g?:string){
  if(!g)return true
  try{await readAuthority();return isCurrentSubscription(g)}catch{return false}
}
function frozenCopy<T>(data:T):T {
  const freeze=(v:unknown)=>{if(v && typeof v==='object' && !Object.isFrozen(v)){Object.freeze(v);Object.values(v).forEach(freeze)}}
  const copy=structuredClone(data);freeze(copy);return copy
}
export interface ConversationSnapshot { readonly sessionId:string; readonly history:ChatMessage[]; readonly observedChanges:number; readonly observedGeneration?:string }
export interface ForegroundTurn extends ConversationSnapshot { readonly source:AccountView|undefined }
/** Capture from the store, never from a React render. Detach nested tags too. */
export function snapshotConversation():ConversationSnapshot {
  const {currentSessionId:sessionId,messages}=useChatStore.getState()
  return Object.freeze({sessionId,observedGeneration:current?.generation,observedChanges:sourceChanges,history:frozenCopy(messages.filter(m=>!m.sessionId || m.sessionId===sessionId))})
}
export async function captureForegroundTurn(snapshot=snapshotConversation(),signal?:AbortSignal):Promise<ForegroundTurn>{
  signal?.throwIfAborted()
  const v=import.meta.env.MODE==='web' || !isTauri()?undefined:await readAuthority()
  signal?.throwIfAborted()
  if(useChatStore.getState().currentSessionId!==snapshot.sessionId)throw blocked()
  const owner=v?ownerOf(v):null
  if(draftOwner?.session===snapshot.sessionId && draftOwner.owner!==owner)throw blocked()
  if(snapshot.history.some(m=>(!m.hidden || m.subscriptionOwner) && (m.subscriptionOwner??null)!==owner))throw blocked()
  if(v?.billing==='subscription'&&(!v.active||!v.permitted||!v.model))throw new Error('订阅连接已暂停；未改用原 API。请检查订阅设置。')
  if(snapshot.observedGeneration && v && (snapshot.observedGeneration!==v.generation || snapshot.observedChanges!==sourceChanges))
    throw new Error('核对期间计费来源已变化，未发送请求。请确认后重新发送。')
  // The exact checked history, not another store read, drives all projections.
  const history=v?.billing==='subscription'?snapshot.history.filter(m=>!m.hidden):snapshot.history
  Object.freeze(history)
  return Object.freeze({...snapshot,source:v?frozenCopy(v):undefined,history})
}
/** Supplemental summary reads must obey the same snapshot boundary; never feed
 * other registrations or corrupt/unscoped DB metadata to a legacy summary call. */
export function authorizedSummaryRows(turn:ForegroundTurn,rows:ChatMessageRow[]):ChatMessageRow[]{
  if(turn.source?.billing==='subscription')return []
  return frozenCopy(rows.filter(row=>{
    if(row.session_id!==turn.sessionId)return false
    try{const meta=row.metadata?JSON.parse(row.metadata):{};return meta!==null && typeof meta==='object' && !Array.isArray(meta) && !('subscriptionOwner' in meta)}catch{return false}
  }))
}
export interface ForegroundLease { client: SubscriptionProvider; owner:string; generation:string; signal:AbortSignal; close:()=>void }
export async function openSubscriptionTurn(signal:AbortSignal, session:string,view:AccountView):Promise<ForegroundLease>{
  if (current?.generation!==view.generation || view.billing!=='subscription' || !view.active || !view.permitted || !view.model) throw uncertain()
  if(useChatStore.getState().currentSessionId!==session)throw blocked()
  signal.throwIfAborted()
  const controller=new AbortController();live?.abort();live=controller
  const scoped=AbortSignal.any([signal,controller.signal])
  let turn:string|undefined, client:SubscriptionProvider|undefined,closed=false
  const close=()=>{if(closed)return;closed=true;if(live===controller)live=undefined;controller.abort();client?.dispose();if(turn)void invoke('subscription_end_turn',{turn}).catch(()=>{})}
  try{
    turn=await invoke<string>('subscription_begin_turn',{generation:view.generation})
    const {SubscriptionProvider:Provider}=await import('./ai/providers/subscription')
    scoped.throwIfAborted()
    client=new Provider(view.model,view.generation,turn,scoped)
    return {client,owner:view.active,generation:view.generation,signal:scoped,close}
  }catch(e){close();throw e}
}
