import type { AiConfig } from '@/services/ai/types'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
const mock = vi.hoisted(() => ({ desktop: false, current: null as AiConfig|null, client: Symbol('fixture provider'), run: vi.fn() }))
vi.mock('@/services/ai/aiClient', () => ({
  getAiConfig: () => mock.desktop ? null : mock.current,
  getAiClient: () => mock.client,
  isAiReady: () => !mock.desktop,
  createChatProvider: () => mock.client,
}))
vi.mock('@/services/settingsSecrets', () => ({ ensureSettingsSecretsHydrated: async () => {} }))
vi.mock('@/stores/settingsStore', () => ({ useSettingsStore: { getState: () => ({ ai: mock.current }) } }))
vi.mock('@/services/dailyReview/runner', () => ({ runDailyReview: mock.run, getDailyReviewError: () => '生成失败' }))
vi.mock('@/services/dailyReview/collector', () => ({ collectReviewMaterials: async () => ({materials:[],warnings:[]}), recentReviewSuggestions: () => [] }))
vi.mock('@/services/fileSystem', () => ({ openFile: async () => null }))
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
  expect(screen.getByRole('dialog').querySelector('footer')?.textContent).toBe('已选 0 项生成回顾')
  expect(screen.queryByText(/synthetic.invalid\/v1/)).toBeNull()
  fireEvent.click(screen.getByRole('button',{name:'粘贴记录'}))
  fireEvent.change(screen.getByRole('textbox',{name:'粘贴学习记录'}),{target:{value:'选中的合成材料'}})
  expect(screen.getByText('已选 1 项')).toBeVisible()
  await waitFor(() => expect(screen.getByRole('button', {name:'生成回顾'})).toBeEnabled())
  mock.current={...mock.current,baseUrl:'https://synthetic.invalid/v2'}
  fireEvent.click(screen.getByRole('button',{name:'生成回顾'}))
  expect(mock.run).not.toHaveBeenCalled()
  expect(screen.getByText(/所选材料未发送/)).toBeVisible()
  expect(screen.getByText(/synthetic.invalid\/v2/)).toBeVisible()
  expect(screen.getByRole('textbox',{name:'粘贴学习记录'})).toHaveValue('选中的合成材料')
  fireEvent.click(screen.getByRole('button',{name:'生成回顾'}))
  await waitFor(()=>expect(mock.run).toHaveBeenCalledTimes(1))
  expect(mock.run.mock.calls[0][0].materials).toEqual([expect.objectContaining({text:'选中的合成材料'})])
  expect(mock.run.mock.calls[0][1]).toEqual({client:mock.client,window:4096,stream:true,authorizationHost:screen.getByRole('dialog',{name:'今日回顾'})})
  const retry = await screen.findByRole('button', {name:'重新生成'})
  fireEvent.click(screen.getByRole('button', {name:'日常'}))
  fireEvent.click(screen.getByRole('button', {name:'精简'}))
  mock.run.mockImplementationOnce(({signal, onStatus}) => new Promise((_, reject) => {
    onStatus('正在提炼所选材料 1/2')
    signal.addEventListener('abort', () => reject(new Error('stopped')), {once:true})
  }))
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
