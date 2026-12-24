import { useEffect } from 'react'
import { Button } from 'animal-island-ui'
import { downloadUpdate, finishUpdate, getUpdateChannel, openUpdateFallback, useTransfer } from '@/services/updateTransfer'

export function UpdateTransferAction({ version }: {version:string}) {
  const {channel,phase,percent,error,version:active}=useTransfer()
  useEffect(()=>{void getUpdateChannel()},[])
  if(channel==='store'||channel==='manual')return <Button type="default" size="small" onClick={()=>void openUpdateFallback(channel==='store')}>{channel==='store'?'前往微软商店':'前往手动下载'}</Button>
  const same=active===version
  const pending=phase==='downloading'||phase==='installing'
  const ready=same&&phase==='ready'
  const failed=same&&phase==='failed'
  const text=!channel?'正在识别版本…':pending&&!same?'正在处理其他版本':phase==='downloading'?'下载中'+(percent===null?'…':' '+percent+'%'):phase==='installing'?'正在准备安装…':ready?(channel==='portable'?'打开所在文件夹':'重启安装'):failed?'重新下载':'下载更新'
  return <span className="inline-flex flex-wrap items-center justify-end gap-2">
    <Button type="default" size="small" disabled={!channel||pending} onClick={()=>void (ready?finishUpdate(version):downloadUpdate(version))}>{text}</Button>
    {failed && <button type="button" className="text-caption text-gm-text-secondary underline" onClick={()=>void openUpdateFallback()}>手动下载</button>}
    {same && error && <span role="status" className="text-caption text-gm-text-secondary">{error}</span>}
  </span>
}
export function PendingUpdateAction(){
  const version=useTransfer(s=>s.version)
  return version?<UpdateTransferAction version={version}/>:null
}
