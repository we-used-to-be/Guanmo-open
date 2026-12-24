import { create } from 'zustand'
import { Channel, invoke } from '@tauri-apps/api/core'
import { isTauri } from '@/hooks/useTauri'
import { toast } from '@/services/toast'
import { LATEST_RELEASE_PAGE_URL, openReleaseInSystemBrowser } from '@/services/updateService'
import { useEditorStore } from '@/stores/editorStore'
import { useChatStore } from '@/stores/chatStore'
import { hasPendingAnswerSave, isReviewBusyForUpdate } from './updateBusy'
import { prepareUpdateInstall } from './updateInstallGuard'

export type UpdateChannel = 'nsis'|'msi'|'portable'|'store'|'manual'
type Phase = 'idle'|'downloading'|'ready'|'installing'|'failed'
interface Progress { received: number; total: number|null }
interface Transfer { channel: UpdateChannel|null; phase: Phase; version: string; percent: number|null; error: string }
const defaults: Transfer = {channel:null, phase:'idle',version:'',percent:null,error:''}
export const useTransfer = create<Transfer>(() => defaults)
const patch = useTransfer.setState
let downloadGeneration=0
let channelRequest: Promise<UpdateChannel>|undefined

export function getUpdateChannel(): Promise<UpdateChannel> {
  if (!isTauri()) return Promise.resolve('manual')
  if (!channelRequest) channelRequest = invoke<unknown>('get_update_channel')
    .then((ch): UpdateChannel => ch==='nsis'||ch==='msi'||ch==='portable'||ch==='store'?ch:'manual')
    .catch((): UpdateChannel => 'manual')
    .then(channel => { patch({channel});return channel })
  return channelRequest
}
export async function openUpdateFallback(store = false) {
  try { await openReleaseInSystemBrowser(store
    ? 'https://apps.microsoft.com/detail/9N2C2C3ZS467'
    : LATEST_RELEASE_PAGE_URL) }
  catch { toast.error('未能打开更新页面，请稍后重试。') }
}
function failText(e: unknown, fallback:string):string {
  return (typeof e==='string' && e) || (e instanceof Error && e.message) || fallback
}
export async function downloadUpdate(version:string) {
  const channel=await getUpdateChannel()
  if (channel==='store'||channel==='manual') return openUpdateFallback(channel==='store')
  const state=useTransfer.getState()
  if (state.phase==='downloading'||state.phase==='installing'||(state.version===version && state.phase==='ready')) return
  const generation=++downloadGeneration
  patch({phase:'downloading',version,percent:null,error:''})
  const onProgress=new Channel<Progress>()
  onProgress.onmessage=({received,total})=>{
    const now=useTransfer.getState()
    if(downloadGeneration!==generation || now.version!==version || now.phase!=='downloading')return
    const percent=total && total>0 ? Math.max(0,Math.min(99,Math.floor(received/total*100))) : null
    if (percent!==now.percent) patch({percent})
  }
  try {
    await invoke('download_app_update',{version,onProgress})
  } catch (error) {
    const message=failText(error,'下载或校验失败，请重试。')
    patch({phase:'failed',error:message,percent:null}); toast.error(message);return
  }
  patch({phase:'ready',percent:100})
  const portable=channel==='portable'
  toast.show({id:'update-ready-'+version,type:'success',duration:15000,
    title:portable?'便携包已下载':'新版本已就绪',message:'观墨 v'+version+' 已通过校验。',
    actions:[{label:portable?'打开所在文件夹':'重启安装',primary:true,onClick:()=>finishUpdate(version)},
      {label:'稍后',onClick:()=>{}}]})
}
function busy() { return useChatStore.getState().streaming || isReviewBusyForUpdate() || hasPendingAnswerSave() }
function dirty(){ return useEditorStore.getState().tabs.filter(t=>t.modified).map(t=>t.id) }

export async function finishUpdate(version:string) {
  const state=useTransfer.getState()
  if(state.version!==version||state.phase!=='ready') return
  if(state.channel==='portable') {
    try { await invoke('reveal_portable_update',{version}) }
    catch(e){
      const error=failText(e,'无法打开下载目录。')
      if(useTransfer.getState().version===version)patch({phase:'failed',error,percent:null})
      toast.error(error)
    }
    return
  }
  if(state.channel!=='nsis'&&state.channel!=='msi') return
  patch({phase:'installing',error:''})
  let handedOff=false
  try {
    const { saveDocument }=await import('@/services/documentSave')
    const { confirm }=await import('@tauri-apps/plugin-dialog')
    const safe=await prepareUpdateInstall({busy,dirty,
      confirm:count=>confirm('有 '+count+' 份未保存的文档。全部保存成功后才会安装更新。',{title:'保存并安装？',okLabel:'保存并安装',cancelLabel:'稍后'}),
      save:async id=>(await saveDocument(id))?.status==='written'})
    if (!safe) { patch({phase:'ready'});return }
    if(busy()||dirty().length) throw new Error('当前工作状态已改变，更新尚未安装。')
    // Do not use close() or relaunch(): only the native installer may hand off on success.
    // Give the existing desktop close bridge a chance to persist the reading position.
    window.dispatchEvent(new CustomEvent('guanmo:before-native-close',{cancelable:true,detail:{saved:false}}))
    handedOff=true
    await invoke('install_app_update',{version})
  } catch(e) {
    const error=failText(e,'未能开始安装，原版本保持不变。')
    patch({phase:handedOff?'failed':'ready',error});toast.warning(error)
  }
}
