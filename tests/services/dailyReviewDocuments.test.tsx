import { useState } from 'react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
const fake = vi.hoisted(() => ({
  recent: [
    { path:'D:\\a\\one.md', name:'one.md', lastOpened:Date.now() },
    { path:'D:\\b\\missing.md', name:'missing.md', lastOpened:Date.now() },
  ],
  read: vi.fn(async () => '# 第一节\n\n第一段正文\n\n# 第二节\n\n第二段正文'),
  open: vi.fn<() => Promise<{name:string;path:string;content:string}|null>>(async()=>null),
  ai: { apiKeyConfigured:false, baseUrl:'', chatModel:'' },
  access: vi.fn(async (path:string) => !path.includes('missing')),
}))
vi.mock('@/hooks/useTauri', () => ({isTauri:()=>true, reviewDocumentAccessible:fake.access}))
vi.mock('@/services/markdownFileOpenPolicy', () => ({readMarkdownFileForOpen:fake.read,formatFileSize:()=>'',parseFileTooLargeError:()=>null}))
vi.mock('@/services/dailyReview/collector', async importOriginal => {
  const original = await importOriginal<typeof import('@/services/dailyReview/collector')>()
  return {...original,collectReviewMaterials:async()=>({materials:[],warnings:[]}),recentReviewSuggestions:()=>fake.recent}
})
vi.mock('@/services/settingsSecrets', () => ({ensureChatSecretsHydrated:async()=>{}}))
vi.mock('@/stores/settingsStore', () => ({ isChatCredentialWritePending: () => false, subscribeChatCredentialMutation: () => () => {},useSettingsStore:{getState:()=>({ai:fake.ai})}}))
vi.mock('@/services/fileSystem', () => ({openFile:fake.open}))
vi.mock('@/stores/editorStore', () => ({useEditorStore:Object.assign((fn:(s:{recentFiles:typeof fake.recent})=>unknown)=>fn({recentFiles:fake.recent}),{getState:()=>({})})}))
import { DailyReviewDialog } from '@/components/reading-artifacts/DailyReviewDialog'

it('shows accessible files once and toggles selection without rereading on removal',async()=>{
  fake.read.mockClear()
  fake.access.mockClear()
  Object.defineProperty(HTMLDialogElement.prototype,'showModal',{configurable:true,value:function(this:HTMLDialogElement){this.open=true}})
  render(<DailyReviewDialog onClose={()=>{}}/>)
  const chip=await screen.findByRole('button',{name:'one.md'})
  await waitFor(()=>expect(fake.access).toHaveBeenCalledTimes(2))
  expect(screen.queryByRole('button',{name:'missing.md'})).toBeNull()
  expect(chip).toHaveAttribute('title','D:\\a\\one.md')
  fireEvent.click(chip)
  await waitFor(()=>expect(chip).toHaveAttribute('aria-pressed','true'))
  expect(screen.getByLabelText('本次回顾')).toHaveTextContent('文档 1 篇')
  fireEvent.click(chip)
  expect(chip).toHaveAttribute('aria-pressed','false')
  expect(fake.read).toHaveBeenCalledTimes(1)
})


it('keeps selected chapters of a previously attached Windows alias and never opens the entire new revision',async()=>{
  fake.open.mockResolvedValueOnce({ name:'one.md', path:'d:/a/one.md', content:'# 已更新\n\n新版本未授权内容' })
  render(<DailyReviewDialog onClose={()=>{}}/>)
  const chip=await screen.findByRole('button',{name:'one.md'})
  fireEvent.click(chip)
  await waitFor(()=>expect(chip).toHaveAttribute('aria-pressed','true'))
  fireEvent.click(screen.getByRole('checkbox',{name:/第二节/}))
  expect(screen.getByLabelText('本次回顾')).toHaveTextContent('文档 1 篇 · 1 节')
  fireEvent.click(screen.getByRole('button',{name:'添加文档'}))
  await screen.findByText(/原选材仍是此前预览的版本/)
  expect(screen.getByRole('checkbox',{name:'全选'})).toBePartiallyChecked()
  expect(screen.getByRole('checkbox',{name:/第二节/})).not.toBeChecked()
  expect(screen.getByLabelText('本次回顾')).toHaveTextContent('文档 1 篇 · 1 节')
})


it('关闭原生今日回顾后将焦点归还仍有效的触发按钮', async () => {
  Object.defineProperty(HTMLDialogElement.prototype,'showModal',{configurable:true,value:function(this:HTMLDialogElement){this.open=true; this.querySelector<HTMLElement>('button')?.focus()}})
  function Fixture() {
    const [open, setOpen] = useState(false)
    return <><button onClick={() => setOpen(true)}>打开回顾</button>{open && <DailyReviewDialog onClose={() => setOpen(false)}/>}</>
  }
  try {
    render(<Fixture/>)
    const trigger = screen.getByRole('button',{name:'打开回顾'})
    trigger.focus()
    fireEvent.click(trigger)
    const close = screen.getByRole('button',{name:'关闭今日回顾'})
    expect(close).toHaveFocus()
    fireEvent.click(close)
    expect(close.closest('.gm-modal-panel')).toHaveAttribute('inert')
    await waitFor(()=>expect(screen.queryByRole('button',{name:'关闭今日回顾'})).not.toBeInTheDocument())
    expect(trigger).toHaveFocus()
  } finally { Reflect.deleteProperty(HTMLDialogElement.prototype,'showModal') }
})
