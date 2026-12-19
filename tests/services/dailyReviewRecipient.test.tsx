import type { AiConfig } from '@/services/ai/types'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
const mock = vi.hoisted(() => ({ desktop: false, current: null as AiConfig|null, client: Symbol('fixture provider'), run: vi.fn(), open: vi.fn<() => Promise<{ name: string; path: string; content: string } | null>>().mockResolvedValue(null) }))
vi.mock('@/services/ai/aiClient', () => ({
  getAiConfig: () => mock.desktop ? null : mock.current,
  getAiClient: () => mock.client,
  isAiReady: () => !mock.desktop,
  createChatProvider: () => mock.client,
}))
vi.mock('@/services/settingsSecrets', () => ({ ensureSettingsSecretsHydrated: async () => {} }))
vi.mock('@/stores/settingsStore', () => ({ useSettingsStore: { getState: () => ({ ai: mock.current }) } }))
vi.mock('@/services/dailyReview/runner', () => ({ runDailyReview: mock.run, canDisableReviewReasoning: () => false, getDailyReviewError: () => '生成失败', estimateReviewInput: () => ({tokens:10,limit:100,requiresCompaction:false}) }))
vi.mock('@/services/dailyReview/collector', () => ({ collectReviewMaterials: async () => ({materials:[],warnings:[]}), recentReviewSuggestions: () => [] }))
vi.mock('@/services/fileSystem', () => ({ openFile: mock.open }))
vi.mock('@/hooks/useTauri', () => ({ isTauri: () => mock.desktop }))
vi.mock('@/stores/editorStore', () => ({ useEditorStore: Object.assign((fn: (s: {recentFiles: never[]}) => unknown) => fn({recentFiles:[]}), {getState:() => ({})}) }))
vi.mock('@/services/dailyReview/draft', () => ({ createDailyReviewDraft: () => ({tabId:'fixture-draft',finish:()=>{},update:()=>true}) }))
import { DailyReviewDialog } from '@/components/reading-artifacts/DailyReviewDialog'

it.each([false, true])('pins the confirmed runtime after path changes, including cold desktop chat (desktop=%s)',async desktop=>{
  mock.desktop = desktop
  mock.run.mockClear()
  Object.defineProperty(HTMLDialogElement.prototype,'showModal',{configurable:true,value:function(this:HTMLDialogElement){this.open=true}})
  mock.current = {apiKeyConfigured:true,chatModel:'sandbox model',protocol:'openai-chat',provider:'custom',baseUrl:'https://synthetic.invalid/v1',maxContextLength:4096,streamEnabled:true} as AiConfig
  mock.run.mockResolvedValue('# 合成回顾')
  render(<DailyReviewDialog onClose={() => {}}/>)
  expect(screen.getByLabelText('本次回顾')).toHaveTextContent('文档 0 篇')
  const dialog = screen.getByRole('dialog', {name:'今日回顾'})
  const recap = within(dialog).getByRole('region', {name:'本次回顾'})
  expect(dialog.querySelector('footer')).toBeNull()
  expect(within(dialog).queryByText(/接收方|synthetic\.invalid|sandbox model|预计输入/)).toBeNull()
  expect(within(recap).getByRole('button',{name:'生成回顾'})).toBeInTheDocument()
  expect(within(recap).getByRole('heading',{name:'本次回顾'}).className).toBe(within(dialog).getByRole('heading',{name:'回顾选项'}).className)
  fireEvent.change(screen.getByRole('textbox',{name:'粘贴学习记录'}),{target:{value:'选中的合成材料'}})
  expect(screen.getByLabelText('本次回顾')).toHaveTextContent('粘贴记录')
  await waitFor(() => expect(screen.getByRole('button', {name:'生成回顾'})).toBeEnabled())
  mock.current={...mock.current,baseUrl:'https://synthetic.invalid/v2'}
  fireEvent.click(screen.getByRole('button',{name:'生成回顾'}))
  expect(mock.run).not.toHaveBeenCalled()
  expect(within(recap).getByText(/AI 配置已变更，资料尚未发送/)).toBeVisible()
  expect(within(dialog).queryByText(/接收方|synthetic\.invalid|sandbox model|预计输入/)).toBeNull()
  expect(screen.getByRole('textbox',{name:'粘贴学习记录'})).toHaveValue('选中的合成材料')
  mock.current={...mock.current,maxContextLength:8192}
  fireEvent.click(screen.getByRole('button',{name:'生成回顾'}))
  expect(mock.run).not.toHaveBeenCalled()
  expect(within(recap).getByText(/AI 配置已变更，资料尚未发送/)).toBeVisible()
  await waitFor(() => expect(screen.getByRole('button', {name:'生成回顾'})).toBeEnabled())
  fireEvent.click(screen.getByRole('button',{name:'生成回顾'}))
  await waitFor(()=>expect(mock.run).toHaveBeenCalledTimes(1))
  expect(mock.run.mock.calls[0][0].materials).toEqual([expect.objectContaining({text:'选中的合成材料'})])
  expect(mock.run.mock.calls[0][1]).toEqual({client:mock.client,window:8192,stream:true,canDisableReasoning:false,authorizationHost:screen.getByRole('dialog',{name:'今日回顾'})})
  const retry = await screen.findByRole('button', {name:'重新生成'})
  fireEvent.click(screen.getByRole('button', {name:'日常'}))
  fireEvent.click(screen.getByRole('button', {name:'精简'}))
  mock.run.mockImplementationOnce(({signal, onStatus}) => new Promise((_, reject) => {
    onStatus('正在提炼所选材料 1/2')
    signal.addEventListener('abort', () => reject(new Error('stopped')), {once:true})
  }))
  await waitFor(() => expect(retry).toBeEnabled())
  fireEvent.click(retry)
  expect(mock.run.mock.calls[1][0]).toMatchObject({mode:'daily', length:'short'})
  expect(screen.getByRole('progressbar')).not.toHaveAttribute('aria-valuenow')
  expect(screen.getByText('正在提炼所选材料 1/2')).toBeVisible()
  expect(screen.getByRole('button', {name:'备考'})).toBeDisabled()
  fireEvent.click(screen.getByRole('button', {name:'停止生成'}))
  await screen.findByText('已停止，尚未生成草稿。')
  expect(screen.queryByRole('progressbar')).toBeNull()
  expect(screen.queryByRole('button', {name:'查看草稿'})).toBeNull()
  expect(screen.getByRole('button', {name:'日常'})).toBeEnabled()
  Reflect.deleteProperty(HTMLDialogElement.prototype,'showModal')
})

it('uses one native tri-state checkbox and sends only the selected explicit heading slices', async () => {
  mock.desktop = false
  mock.run.mockReset().mockResolvedValue('# 合成回顾')
  Object.defineProperty(HTMLDialogElement.prototype, 'showModal', { configurable:true, value:function(this:HTMLDialogElement){this.open=true} })
  mock.current = {apiKeyConfigured:true,chatModel:'sandbox model',protocol:'openai-chat',provider:'custom',baseUrl:'https://synthetic.invalid/v1',maxContextLength:4096,streamEnabled:true} as AiConfig
  mock.open.mockResolvedValueOnce({name:'学习笔记.md',path:'C:/synthetic/学习笔记.md',content:'标题之前的导言\n\n# 第一节\n甲模型\n\n## 子节\n子节资料\n\n# 第二节\n乙模型'})
  render(<DailyReviewDialog onClose={() => {}}/>)
  fireEvent.click(screen.getByRole('button',{name:'添加文档'}))
  const summary = await screen.findByText('已选 3 节', {exact:false})
  const card = summary.closest('details')!
  card.open = true
  const picker = within(card).getByRole('region', {name:'学习笔记.md 章节选择'})
  const all = within(picker).getByRole('checkbox',{name:'全选'})
  expect(within(picker).queryByRole('button',{name:/全选|全不选/})).toBeNull()
  expect(within(picker).queryByRole('checkbox',{name:'整篇文档'})).toBeNull()
  const first = within(picker).getByRole('checkbox',{name:'第一节'})
  const second = within(picker).getByRole('checkbox',{name:/第二节/})
  const child = within(picker).getByRole('checkbox',{name:/子节/})
  expect(all).toBeChecked()
  expect(second).toBeEnabled()
  fireEvent.click(second)
  expect(all).toBePartiallyChecked()
  expect(first).toBeChecked()
  expect(child).toBeChecked()
  expect(second).not.toBeChecked()
  fireEvent.click(all)
  expect(all).toBeChecked()
  expect(second).toBeChecked()
  fireEvent.click(all)
  expect(all).not.toBeChecked()
  expect(all).not.toBePartiallyChecked()
  expect(first).not.toBeChecked()
  expect(child).not.toBeChecked()
  expect(screen.getByRole('button',{name:'生成回顾'})).toBeDisabled()
  fireEvent.click(all)
  expect(all).toBeChecked()
  expect(second).toBeChecked()
  expect(second).toBeEnabled()
  fireEvent.click(second)
  await waitFor(() => expect(screen.getByRole('button',{name:'生成回顾'})).toBeEnabled())
  fireEvent.click(screen.getByRole('button',{name:'生成回顾'}))
  await waitFor(() => expect(mock.run).toHaveBeenCalledOnce())
  expect(mock.run.mock.calls[0][0].materials.map((item: {text:string}) => item.text)).toEqual(['# 第一节\n甲模型\n','## 子节\n子节资料\n'])
  Reflect.deleteProperty(HTMLDialogElement.prototype,'showModal')
})

it('can include or clear the full text of a document without headings using the same checkbox', async () => {
  mock.desktop = false
  mock.run.mockReset().mockResolvedValue('# 合成回顾')
  Object.defineProperty(HTMLDialogElement.prototype, 'showModal', { configurable:true, value:function(this:HTMLDialogElement){this.open=true} })
  mock.current = {apiKeyConfigured:true,chatModel:'fixture',protocol:'openai-chat',provider:'custom',baseUrl:'https://synthetic.invalid/v1',maxContextLength:4096,streamEnabled:true} as AiConfig
  mock.open.mockResolvedValueOnce({name:'无标题.md',path:'C:/synthetic/无标题.md',content:'仅普通正文'})
  render(<DailyReviewDialog onClose={() => {}}/>)
  fireEvent.click(screen.getByRole('button',{name:'添加文档'}))
  const summary = await screen.findByText('正文已选', {exact:false})
  const card = summary.closest('details')!
  card.open = true
  const picker = within(card).getByRole('region',{name:'无标题.md 章节选择'})
  const all = within(picker).getByRole('checkbox',{name:'全选'})
  expect(all).toBeChecked()
  fireEvent.click(all)
  expect(screen.getByRole('button',{name:'生成回顾'})).toBeDisabled()
  fireEvent.click(all)
  await waitFor(() => expect(screen.getByRole('button',{name:'生成回顾'})).toBeEnabled())
  fireEvent.click(screen.getByRole('button',{name:'生成回顾'}))
  await waitFor(() => expect(mock.run).toHaveBeenCalledOnce())
  expect(mock.run.mock.calls[0][0].materials.map((item: {text:string}) => item.text)).toEqual(['仅普通正文'])
  Reflect.deleteProperty(HTMLDialogElement.prototype,'showModal')
})
