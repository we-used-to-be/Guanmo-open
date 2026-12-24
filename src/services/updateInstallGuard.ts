export interface UpdateGuard {
  busy: () => boolean
  dirty: () => string[]
  confirm: (count: number) => Promise<boolean>
  save: (id: string) => Promise<boolean>
}
/** A save dialog may be cancelled, or the user may edit another tab while it is open. */
export async function prepareUpdateInstall(guard: UpdateGuard): Promise<boolean> {
  const check = () => {
    if (guard.busy()) throw new Error('AI 正在工作，请在输出结束后再安装。')
  }
  check()
  const ids = guard.dirty()
  if (ids.length && !await guard.confirm(ids.length)) return false
  for (const id of ids) {
    check()
    if (guard.dirty().includes(id) && !await guard.save(id)) {
      throw new Error('没有保存全部修改，更新尚未安装。')
    }
  }
  check()
  if (guard.dirty().length) throw new Error('仍有新的未保存修改，请确认后重试。')
  return true
}
