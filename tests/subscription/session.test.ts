import {beforeEach,describe,expect,it,vi} from 'vitest'
import {useChatStore} from '@/stores/chatStore'
const {ipc,upsert}=vi.hoisted(()=>({ipc:vi.fn(),upsert:vi.fn()}))
vi.mock('@/services/memory/memoryService',async orig=>({...await orig<typeof import('@/services/memory/memoryService')>(),upsertExplicitMemory:upsert}))
vi.mock('@tauri-apps/api/core',async orig=>({...await orig<typeof import('@tauri-apps/api/core')>(),invoke:ipc}))
vi.mock('@/hooks/useTauri',async orig=>({...await orig<typeof import('@/hooks/useTauri')>(),isTauri:()=>true}))
import {beginNewChatAfterSwitch,reflectSubscription,captureForegroundTurn,openSubscriptionTurn,isCurrentSubscription,subscriptionChosen,invalidateSubscription, type AccountView} from '@/services/subscriptionSession'
const account=(g:string,model:string|null='model',billing:AccountView['billing']='subscription')=>({revision:0,billing,generation:g,model,active:g,permitted:true,supported:true,accounts:[[g,g]] as [string,string][]})
beforeEach(()=>{localStorage.clear();invalidateSubscription();useChatStore.getState().clearMessages();ipc.mockReset()})
describe('subscription identity boundaries',()=>{
 it('only reads local authority on hydrate and never clears populated drafts, attachments or conversation',async()=>{
   const chat=useChatStore.getState(),message={role:'user' as const,id:'x',content:'retained'}
   useChatStore.setState({messages:[message],draftInput:'draft',contextTags:[{id:'f',type:'file',title:'file'}]})
   ipc.mockResolvedValue(account('one',null,'never'))
   expect((await captureForegroundTurn()).source?.billing).not.toBe('subscription');expect(subscriptionChosen()).toBe(false)
   expect(useChatStore.getState()).toMatchObject({messages:[message],draftInput:'draft',contextTags:[{id:'f'}],currentSessionId:chat.currentSessionId})
   expect(ipc.mock.calls.map(c=>c[0])).toEqual(['subscription_status'])
 })
 it('switch preserves the old chat locally while expiring its lease and preventing retransmission',async()=>{
   const a=account('A');ipc.mockImplementation(async n=>n==='subscription_status'?a:'lease')
   expect((await captureForegroundTurn()).source?.billing).toBe('subscription')
   const session=useChatStore.getState().currentSessionId;const lease=await openSubscriptionTurn(new AbortController().signal,session,a)
   const message={role:'user' as const,id:'old',subscriptionOwner:'A',content:'private fixture'};useChatStore.setState({messages:[message]})
   expect((await captureForegroundTurn()).history).toEqual([message])
   ipc.mockResolvedValue(account('B'));await expect(captureForegroundTurn()).rejects.toThrow('新建对话')
   expect(useChatStore.getState().messages).toEqual([message]);expect(lease.signal.aborted).toBe(true)
   expect(isCurrentSubscription('A')).toBe(false);expect(isCurrentSubscription('B')).toBe(true)
   await expect(lease.client.chat({messages:[message]})).rejects.toThrow();expect(ipc.mock.calls.map(c=>c[0])).not.toContain('subscription_stream');lease.close()
 })
 it('uses native source after WebView storage is cleared or forged; only explicit switch restores legacy',async()=>{
   localStorage.setItem('guanmo.subscription.foreground.v1','enabled')
   ipc.mockResolvedValue(account('api',null,'api'));expect((await captureForegroundTurn()).source?.billing).not.toBe('subscription')
   localStorage.clear();invalidateSubscription();ipc.mockResolvedValue(account('A'));expect((await captureForegroundTurn()).source?.billing).toBe('subscription')
   ipc.mockResolvedValue({...account('B',null),permitted:false});await expect(captureForegroundTurn()).rejects.toThrow('暂停')
   reflectSubscription(account('other',null,'api'));ipc.mockResolvedValue(account('other',null,'api'));expect((await captureForegroundTurn()).source?.billing).not.toBe('subscription')
 })
 it('does not resend restored legacy history and only sends subscriber history if it has matching opaque ownership',async()=>{
   ipc.mockResolvedValue(account('A'));const chat=useChatStore.getState()
   const own={id:'restored',content:'old',role:'assistant' as const,subscriptionOwner:'A'}
   useChatStore.setState({messages:[own]});expect((await captureForegroundTurn()).source?.billing).toBe('subscription');expect((await captureForegroundTurn()).history).toEqual([own])
   useChatStore.setState({messages:[{...own,subscriptionOwner:undefined}]});await expect(captureForegroundTurn()).rejects.toThrow('新建对话')
   expect(chat.currentSessionId).toBe(useChatStore.getState().currentSessionId)
 })
 it('does not silently attach an unsent draft to another account even when there is no historical message',async()=>{
   reflectSubscription(account('A'));useChatStore.setState({draftInput:'not-for-B'})
   ipc.mockResolvedValue(account('B'));await expect(captureForegroundTurn()).rejects.toThrow('新建对话')
   expect(useChatStore.getState().draftInput).toBe('not-for-B');reflectSubscription(account('A'));ipc.mockResolvedValue(account('A'));expect((await captureForegroundTurn()).source?.active).toBe('A')
 })
})

it.each(['on-confirm','settings-already-detected'] as const)('does not execute memory writes after native grant loss with current panel still open: %s',async visibility=>{
  const a=account('A');reflectSubscription(a)
  const {confirmActionProposalCommand}=await import('@/services/actionProposalCommand')
  const {createActionProposal}=await import('@/services/agent/actionProposal')
  const proposal=createActionProposal({kind:'save_memory',version:1,payload:{category:'preference',content:'synthetic'}},{id:'p',messageId:'m',memoryScopeKey:null})
  proposal.subscriptionGeneration='A'
  useChatStore.setState({messages:[{id:'m',role:'assistant',content:'fixture',actionProposal:proposal}],saveCurrentSession:vi.fn(async()=>{})})
  const lost={...account('expired',null),permitted:false};ipc.mockResolvedValue(lost)
  if(visibility==='settings-already-detected')reflectSubscription(lost)
  await confirmActionProposalCommand('p')
  expect(upsert).not.toHaveBeenCalled()
  expect(useChatStore.getState().messages[0].actionProposal?.status).toBe(visibility==='on-confirm'?'failed':'expired')
})

it.each(['stored','draft','save-failed'] as const)('explicit account switch starts a fresh chat only after lossless local save: %s',async mode=>{
 const a=account('A'),b=account('B');reflectSubscription(a)
 const save=vi.fn(async()=>{if(mode==='save-failed')throw Error('fixture-full')})
 useChatStore.setState({messages:[{id:'user-a',role:'user',content:'keep',subscriptionOwner:'A'}],draftInput:mode==='draft'?'keep draft':'',saveCurrentSession:save})
 const old=useChatStore.getState().currentSessionId;reflectSubscription(b)
 await beginNewChatAfterSwitch(a,b)
 expect(useChatStore.getState().currentSessionId===old).toBe(mode!=='stored')
 expect(save).toHaveBeenCalledTimes(mode==='draft'?0:1)
 if(mode==='draft')expect(useChatStore.getState().draftInput).toBe('keep draft')
})
