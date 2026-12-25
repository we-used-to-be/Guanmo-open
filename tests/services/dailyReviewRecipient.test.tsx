import type { AiConfig } from '@/services/ai/types'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
const mock = vi.hoisted(() => ({ webAllowed: true, listeners: new Set<() => void>(), desktop: false, current: null as AiConfig|null, client: Symbol('fixture provider'), run: vi.fn(), open: vi.fn<() => Promise<{ name: string; path: string; content: string } | null>>().mockResolvedValue(null) }))
vi.mock('@/services/ai/aiClient', () => ({
  getAiConfig: () => null,
  getAiClient: () => { throw new Error('普通聊天单例不可用') },
  isAiReady: () => false,
  isLocalApi: (url: string) => url.startsWith('http://127.0.0.1:'),
  createChatProvider: () => mock.client,
}))
vi.mock('@/web/webAiClient', () => ({canUseWebReviewConnection: () => mock.webAllowed}))
vi.mock('@/services/settingsSecrets', () => ({ ensureChatSecretsHydrated: async () => {} }))
// These tests check recipient locking/abort, not the animation clock.
vi.mock('motion/react', async importOriginal => ({ ...await importOriginal<typeof import('motion/react')>(), useReducedMotion: () => true }))
vi.mock('@/stores/settingsStore', () => ({ isChatCredentialWritePending: () => false, subscribeChatCredentialMutation: () => () => {}, useSettingsStore: { getState: () => ({ ai: mock.current }), subscribe: (fn: () => void) => { mock.listeners.add(fn); return () => mock.listeners.delete(fn) } } }))
vi.mock('@/services/dailyReview/runner', () => ({ runDailyReview: mock.run, canDisableReviewReasoning: () => false, getDailyReviewError: () => '生成失败', estimateReviewInput: () => ({tokens:10,limit:100,requiresCompaction:false}) }))
vi.mock('@/services/dailyReview/collector', () => ({ collectReviewMaterials: async () => ({materials:[],warnings:[]}), recentReviewSuggestions: () => [] }))
vi.mock('@/services/fileSystem', () => ({ openFile: mock.open }))
vi.mock('@/hooks/useTauri', () => ({ isTauri: () => mock.desktop }))
vi.mock('@/stores/editorStore', () => ({ useEditorStore: Object.assign((fn: (s: {recentFiles: never[]}) => unknown) => fn({recentFiles:[]}), {getState:() => ({})}) }))
vi.mock('@/services/dailyReview/draft', () => ({ createDailyReviewDraft: () => ({tabId:'fixture-draft',finish:()=>{},update:()=>true}) }))
import { rotateReviewWebEpoch } from '@/services/ai/reviewCredentialEpoch'
import { beginChatModelCatalog, runtimeModelWindow } from '@/services/ai/modelCapabilities'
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
  expect(within(recap).getByRole('heading',{name:'本次回顾'}).className).toBe(within(dialog).getByRole('heading',{name:'设置'}).className)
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
  expect(mock.run.mock.calls[0][1]).toEqual({client:mock.client,window:desktop?16384:8192,modelWindow:undefined,maxOutputTokens:undefined,observeOverflow:expect.any(Function),resizeOnFirstOverflow:desktop,summaryReuse:expect.objectContaining({cache:expect.any(Object),recipient:expect.anything()}),stream:true,canDisableReasoning:false,authorizationHost:screen.getByRole('dialog',{name:'今日回顾'})})
  const retry = await screen.findByRole('button', {name:'重新生成'})
  fireEvent.click(screen.getByRole('tab', {name:'日常'}))
  fireEvent.click(screen.getByRole('tab', {name:'精简'}))
  mock.run.mockImplementationOnce(({signal, onStatus}) => new Promise((_, reject) => {
    onStatus('正在提炼所选材料 1/2')
    signal.addEventListener('abort', () => reject(new Error('stopped')), {once:true})
  }))
  await waitFor(() => expect(retry).toBeEnabled())
  fireEvent.click(retry)
  await waitFor(() => expect(mock.run).toHaveBeenCalledTimes(2))
  expect(mock.run.mock.calls[1][0]).toMatchObject({mode:'daily', length:'short'})
  expect(screen.getByRole('progressbar')).not.toHaveAttribute('aria-valuenow')
  expect(screen.getByText('正在提炼所选材料 1/2')).toBeVisible()
  expect(screen.getByRole('tab', {name:'备考'})).toBeDisabled()
  fireEvent.click(screen.getByRole('button', {name:'停止生成'}))
  await screen.findByText('已停止，尚未生成草稿。')
  expect(screen.queryByRole('progressbar')).toBeNull()
  expect(screen.queryByRole('button', {name:'查看草稿'})).toBeNull()
  expect(screen.getByRole('tab', {name:'日常'})).toBeEnabled()
  mock.run.mockImplementationOnce(async ({onUpdate})=>{
    onUpdate('# 今日回顾\n\n已有正文')
    throw new Error('interrupted')
  })
  fireEvent.click(screen.getByRole('button',{name:'生成回顾'}))
  expect(await screen.findByRole('button',{name:'查看草稿'})).toBeEnabled()
  expect(screen.queryByRole('alert')).toBeNull()
  mock.run.mockRejectedValueOnce(new Error('no response'))
  fireEvent.click(screen.getByRole('button',{name:'重新生成'}))
  expect(await screen.findByRole('alert')).toHaveTextContent('生成失败')
  expect(screen.queryByRole('button',{name:'查看草稿'})).toBeNull()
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

it.each(['desktop-credentials', 'desktop-budget', 'web-binding', 'web-model'] as const)(
  'stops an in-flight review before the next batch after %s changes', async change => {
    mock.desktop = !change.startsWith('web-')
    mock.current = {apiKeyConfigured:true,credentialVersion:1,chatModel:'fixture',protocol:'openai-chat',
      provider:'custom',baseUrl:'https://fixture.invalid/v1',maxContextLength:4096,streamEnabled:false} as AiConfig
    mock.run.mockReset().mockImplementationOnce(({signal}) => new Promise((_,reject) =>
      signal.addEventListener('abort', () => reject(new DOMException('已停止','AbortError')), {once:true})))
    Object.defineProperty(HTMLDialogElement.prototype,'showModal',{configurable:true,value:function(this:HTMLDialogElement){this.open=true}})
    try {
      render(<DailyReviewDialog onClose={() => {}}/>)
      fireEvent.change(screen.getByRole('textbox',{name:'粘贴学习记录'}),{target:{value:'合成记录，不发送到网络'}})
      const start = screen.getByRole('button',{name:'生成回顾'})
      await waitFor(() => expect(start).toBeEnabled())
      fireEvent.click(start)
      await waitFor(() => expect(mock.run).toHaveBeenCalledTimes(1))
      const {signal} = mock.run.mock.calls[0][0]
      expect(signal.aborted).toBe(false)
      act(() => {
        if(change === 'web-binding') rotateReviewWebEpoch()
        else {
          mock.current = {...mock.current!, ...(change === 'web-model' ? {chatModel:'fixture-other'} : change === 'desktop-budget' ? {maxContextLength:2048} : {credentialVersion:2})}
          for(const changed of mock.listeners) changed()
        }
      })
      expect(signal.aborted).toBe(true)
      expect(await screen.findByText('已停止，尚未生成草稿。')).toBeVisible()
      expect(mock.run).toHaveBeenCalledTimes(1)
    } finally { Reflect.deleteProperty(HTMLDialogElement.prototype,'showModal') }
  })

it('allows cold Web loopback but refuses an unbound Web connection before calling the runner', async () => {
  mock.desktop = false
  mock.current = {apiKey:'',apiKeyConfigured:false,chatModel:'local-fixture',protocol:'openai-chat',
    provider:'custom',baseUrl:'http://127.0.0.1:7999/v1',maxContextLength:8192,streamEnabled:false} as AiConfig
  mock.run.mockReset().mockResolvedValue('# 合成回顾')
  Object.defineProperty(HTMLDialogElement.prototype,'showModal',{configurable:true,value:function(this:HTMLDialogElement){this.open=true}})
  try {
    render(<DailyReviewDialog onClose={() => {}}/>)
    fireEvent.change(screen.getByRole('textbox',{name:'粘贴学习记录'}),{target:{value:'匿名测试记录'}})
    const start = screen.getByRole('button',{name:'生成回顾'})
    await waitFor(() => expect(start).toBeEnabled())
    mock.webAllowed=false
    fireEvent.click(start)
    expect(await screen.findByRole('alert')).toHaveTextContent('尚未发送材料')
    expect(mock.run).not.toHaveBeenCalled()
    mock.webAllowed=true
    fireEvent.click(screen.getByRole('button',{name:'重新生成'}))
    await waitFor(() => expect(mock.run).toHaveBeenCalledTimes(1))
    expect(mock.run.mock.calls[0][1]).toMatchObject({client:mock.client,window:8192})
  } finally { mock.webAllowed=true; Reflect.deleteProperty(HTMLDialogElement.prototype,'showModal') }
})

it.each([32768, 65536, undefined, 16384])('only records a server-confirmed smaller hard capacity after a completed review (%s)', async reported=>{
  mock.desktop = true
  mock.run.mockReset()
  Object.defineProperty(HTMLDialogElement.prototype,'showModal',{configurable:true,value:function(this:HTMLDialogElement){this.open=true}})
  const model = {apiKeyConfigured:true,chatModel:'overflow fixture '+String(reported),protocol:'openai-chat',provider:'custom',baseUrl:'https://capacity.invalid/v1',maxContextLength:8192,streamEnabled:true} as AiConfig
  mock.current=model
  beginChatModelCatalog(model)([{id:model.chatModel,context_window:32768}])
  mock.run.mockImplementationOnce(async (_,runtime)=>{
    runtime.observeOverflow(reported)
    expect(runtimeModelWindow(model)).toBeUndefined() // no self cancellation before completion
    return '# 合成回顾'
  })
  mock.run.mockResolvedValue('# 第二次合成回顾')
  render(<DailyReviewDialog onClose={()=>{}}/>)
  fireEvent.change(screen.getByRole('textbox',{name:'粘贴学习记录'}),{target:{value:'匿名合成资料'}})
  await waitFor(()=>expect(screen.getByRole('button',{name:'生成回顾'})).toBeEnabled())
  fireEvent.click(screen.getByRole('button',{name:'生成回顾'}))
  await screen.findByText('回顾已生成，可在新标签页中继续编辑。')
  expect(runtimeModelWindow(model)).toBe(reported===16384?16384:undefined)
  expect(mock.run.mock.calls[0][1].window).toBe(32768)
  fireEvent.click(screen.getByRole('button',{name:'重新生成'}))
  await waitFor(()=>expect(mock.run).toHaveBeenCalledTimes(2))
  expect(mock.run.mock.calls[1][1].window).toBe(reported===16384?16384:32768)
  Reflect.deleteProperty(HTMLDialogElement.prototype,'showModal')
})
