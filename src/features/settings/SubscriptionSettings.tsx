import { useEffect, useRef, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { ContextMenu, ContextMenuItem } from '@/components/common/ContextMenu'
import { beginNewChatAfterSwitch, reflectSubscription, readAuthority, subscriptionChosen, type AccountView } from '@/services/subscriptionSession'

type Model={slug:string;display_name:string}
export function SubscriptionSettings() {
  const [s,setS]=useState<AccountView>(),[models,setModels]=useState<Model[]>([]),[msg,setMsg]=useState(''),[busy,setBusy]=useState(false),[login,setLogin]=useState(false)
  const [menu,setMenu]=useState<{x:number;y:number}|null>(null)
  const alive=useRef(true), pending=useRef(false)
  const sync=async()=>{const next=await readAuthority(); if(alive.current){setS(next)}return next}
  useEffect(()=>{alive.current=true;void sync().catch(()=>{if(alive.current)setMsg('无法读取订阅连接')});return()=>{alive.current=false}},[])
  async function run(fn:()=>Promise<void>){if(pending.current)return;pending.current=true;setBusy(true);setMsg('');try{await fn()}catch(e){await sync().catch(()=>{});if(alive.current)setMsg(e instanceof Error?e.message:'连接失败：'+String(e))}finally{pending.current=false;if(alive.current){setBusy(false);setLogin(false)}}}
  function connect(account:string|null){void run(async()=>{setLogin(true);const next=await invoke<AccountView>('subscription_login',{account});reflectSubscription(next);await beginNewChatAfterSwitch(s,next);if(alive.current){setS(next);setModels([]);setMsg(next.permitted?'已连接。刷新模型，选中后才使用订阅。':'未获得订阅推理权限。')}})}
  if(!s?.supported&&!msg)return null
  return <section className="mb-4 rounded-lg border p-3">
    <h3>ChatGPT 订阅（可选）</h3>
    <p className="text-caption">仅用于手动发送的前台对话。问题、已授权上下文和工具结果会发送给 OpenAI；与其他应用共享用量，也可能使用你已开启的额外点数。</p>
    <button type="button" onClick={()=>void import('@tauri-apps/plugin-shell').then(m=>m.open('https://chatgpt.com/settings/usage')).catch(()=>setMsg('请打开 ChatGPT 设置 → 用量'))}>查看 ChatGPT 用量</button>
    <p>{s?.active?s.accounts.find(([id])=>id===s.active)?.[1]:'未连接'} · {s?.model||(subscriptionChosen()?'订阅暂停，未切换计费路径':'当前使用原 API 配置')}</p>
    <div className="flex flex-wrap gap-2">
      <button disabled={busy} onClick={()=>connect(null)}>Continue with ChatGPT</button>
      {s?.accounts.map(([id,label])=><button key={id} disabled={busy} onClick={()=>connect(id)}>连接 {label}</button>)}
      {login&&<button onClick={()=>void invoke('subscription_cancel_login')}>取消授权</button>}
      {s?.permitted&&<button disabled={busy} onClick={()=>void run(async()=>{const ms=await invoke<Model[]>('subscription_models',{generation:s.generation});await sync();setModels(ms);if(!ms.length)setMsg('当前账号没有可用模型')})}>刷新模型</button>}
      {!!models.length&&<button disabled={busy} onClick={e=>{const r=e.currentTarget.getBoundingClientRect();setMenu({x:r.left,y:r.bottom})}}>选择前台模型</button>}
      {s&&subscriptionChosen()&&<button disabled={busy} onClick={()=>void run(async()=>{const next=await invoke<AccountView>('subscription_select',{generation:s.generation,model:null});reflectSubscription(next);setS(next);setModels([])})}>切回原 API 配置</button>}
      {s?.active&&<button disabled={busy} onClick={()=>void run(async()=>{const revoked=await invoke<boolean>('subscription_logout',{generation:s.generation});await sync();setModels([]);setMsg(revoked?'已退出并撤销续期授权。':'已在本机退出，远端撤销未确认。请在 ChatGPT 设置中检查。')})}>断开账户</button>}
    </div>
    {menu&&s&&<ContextMenu position={menu} onClose={()=>setMenu(null)}>{models.map(m=><ContextMenuItem key={m.slug} onClick={()=>{setMenu(null);void run(async()=>{const next=await invoke<AccountView>('subscription_select',{generation:s.generation,model:m.slug});reflectSubscription(next);setS(next);setModels([])})}}>{m.display_name}</ContextMenuItem>)}</ContextMenu>}
    {msg&&<p role="status">{msg}</p>}
  </section>
}
