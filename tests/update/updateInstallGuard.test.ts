import {describe,it,expect,vi} from 'vitest'
import {prepareUpdateInstall,type UpdateGuard} from '@/services/updateInstallGuard'
import {duringReview,isReviewBusyForUpdate,duringAnswerSave,hasPendingAnswerSave} from '@/services/updateBusy'
function setup(files:string[]=[]) {
  const pending=new Set(files)
  const g:UpdateGuard={busy:()=>false,dirty:()=>[...pending],confirm:vi.fn(async()=>true),save:vi.fn(async id=>pending.delete(id))}
  return {g,pending}
}
describe('重启前保护',()=>{
  it('干净时无需确认；逐个保存后才允许安装',async()=>{const a=setup();expect(await prepareUpdateInstall(a.g)).toBe(true);expect(a.g.confirm).not.toHaveBeenCalled();const b=setup(['a','b']);expect(await prepareUpdateInstall(b.g)).toBe(true);expect(b.g.save).toHaveBeenCalledTimes(2)})
  it('取消不保存；拒绝或保存失败不安装',async()=>{const {g}=setup(['a']);g.confirm=async()=>false;expect(await prepareUpdateInstall(g)).toBe(false);expect(g.save).not.toHaveBeenCalled();g.confirm=async()=>true;g.save=async()=>false;await expect(prepareUpdateInstall(g)).rejects.toThrow('没有保存')})
  it('保存期间新增编辑或开始生成时必须中止',async()=>{const {g,pending}=setup(['a']);g.save=async id=>{pending.delete(id);pending.add('new');return true};await expect(prepareUpdateInstall(g)).rejects.toThrow('新的未保存');g.busy=()=>true;await expect(prepareUpdateInstall(g)).rejects.toThrow('AI')})
  it('AI 已停止吐字时，最后的 SQLite 保存仍然阻止退出',async()=>{
    const {g}=setup();g.busy=hasPendingAnswerSave
    let finish!:()=>void
    const pending=duringAnswerSave(new Promise<void>(resolve=>{finish=resolve}))
    await expect(prepareUpdateInstall(g)).rejects.toThrow('AI')
    finish();await pending;expect(await prepareUpdateInstall(g)).toBe(true)
  })
  it('今日回顾从准备到生成结束占用，异常退出能释放',async()=>{await expect(duringReview(async()=>{expect(isReviewBusyForUpdate()).toBe(true);throw Error('stop')})).rejects.toThrow('stop');expect(isReviewBusyForUpdate()).toBe(false)})
})
