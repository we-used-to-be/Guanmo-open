import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import type { ReviewMaterial } from '@/services/dailyReview/collector'

const fixture = vi.hoisted(() => ({
  run: vi.fn(),
  ai:{apiKeyConfigured:true,baseUrl:'https://example.invalid',protocol:'openai-chat',provider:'custom',chatModel:'fixture',maxContextLength:4096,streamEnabled:false},
  materials: [
    { id:'chat:a', kind:'chat', title:'AI 回复', text:'匿名回答', sessionId:'s', sourceMessageId:'a', parentMessageId:'q', speaker:'assistant', createdAt:1 },
    { id:'chat:q', kind:'chat', title:'我的提问', text:'匿名提问', sessionId:'s', sourceMessageId:'q', speaker:'user', createdAt:2 },
  ] as ReviewMaterial[],
}))
vi.mock('@/services/dailyReview/collector', () => ({
  collectReviewMaterials: async () => ({materials:fixture.materials,warnings:[]}),
  recentReviewSuggestions: () => [],
}))
vi.mock('@/services/dailyReview/runner', () => ({
  runDailyReview: fixture.run, canDisableReviewReasoning: () => false, getDailyReviewError: () => '生成失败',
  estimateReviewInput: () => ({tokens:30,limit:100,requiresCompaction:false}),
}))
vi.mock('@/services/ai/aiClient', () => ({
  getAiConfig: () => null, getAiClient: () => ({}), isAiReady: () => false,
  createChatProvider: () => ({}),
}))
vi.mock('@/services/settingsSecrets', () => ({ensureChatSecretsHydrated: async () => {}}))
vi.mock('@/stores/settingsStore', () => ({ isChatCredentialWritePending: () => false, subscribeChatCredentialMutation: () => () => {},useSettingsStore:{getState:()=>({ai:fixture.ai})}}))
vi.mock('@/hooks/useTauri', () => ({isTauri:()=>true,reviewDocumentAccessible:async()=>true}))
vi.mock('@/services/fileSystem', () => ({openFile:async()=>null}))
vi.mock('@/stores/editorStore', () => ({useEditorStore:Object.assign((fn:(s:{recentFiles:never[]})=>unknown)=>fn({recentFiles:[]}),{getState:()=>({})})}))
vi.mock('@/services/dailyReview/draft', () => ({createDailyReviewDraft:()=>({tabId:'draft',finish:()=>{},update:()=>true})}))
import { DailyReviewDialog } from '@/components/reading-artifacts/DailyReviewDialog'

it('shows design sources on hover and keyboard focus without closing the review', async () => {
  Object.defineProperty(HTMLDialogElement.prototype,'showModal',{configurable:true,value:function(this:HTMLDialogElement){this.open=true}})
  render(<DailyReviewDialog onClose={()=>{}} />)
  await screen.findByRole('checkbox',{name:'选用 匿名提问'})
  const button=screen.getByRole('button',{name:'设计参考'})
  expect(button).toHaveAttribute('aria-expanded','false')
  fireEvent.mouseEnter(button)
  for(const source of [/课堂测验元分析/,/一分钟反思/,/学习实践指南/]){
    expect(screen.getByRole('link',{name:source})).toHaveAttribute('href',expect.stringMatching(/^https:/))
  }
  fireEvent.mouseLeave(button)
  expect(button).toHaveAttribute('aria-expanded','false')
  act(()=>button.focus())
  const link=screen.getByRole('link',{name:/一分钟反思/})
  act(()=>link.focus())
  fireEvent.keyDown(link,{key:'Escape'})
  expect(button).toHaveFocus()
  expect(button).toHaveAttribute('aria-expanded','false')
})

it('selects and sends one linked question with its answer as a single item', async () => {
  fixture.run.mockClear()
  Object.defineProperty(HTMLDialogElement.prototype,'showModal',{configurable:true,value:function(this:HTMLDialogElement){this.open=true}})
  fixture.run.mockResolvedValue('# 回顾')
  render(<DailyReviewDialog onClose={()=>{}} />)
  const checkbox = await screen.findByRole('checkbox',{name:'选用 匿名提问'})
  fireEvent.click(checkbox)
  expect(screen.getByLabelText('本次回顾')).toHaveTextContent('AI 对话 1 组')
  const item = checkbox.parentElement!
  fireEvent.click(within(item).getByText(/^匿名提问 ·/))
  expect(checkbox).toBeChecked()
  expect(within(item).getByText('匿名回答')).toBeInTheDocument()
  await waitFor(()=>expect(screen.getByRole('button',{name:'生成回顾'})).toBeEnabled())
  fireEvent.click(screen.getByRole('button',{name:'生成回顾'}))
  await waitFor(()=>expect(fixture.run).toHaveBeenCalledOnce())
  expect(fixture.run.mock.calls[0][0].materials.map((x:ReviewMaterial)=>x.text)).toEqual(['匿名提问','匿名回答'])
})


it('bulk-selects only search results and keeps explicitly selected questions from other results visible in the count', async () => {
  fixture.run.mockClear()
  fixture.materials.push(...Array.from({length:9},(_,i)=>({
    kind:'chat' as const, id:`chat:bulk-${i}`, title:'我的提问', speaker:'user' as const,
    sessionId:'synthetic-session', sourceMessageId:`bulk-${i}`, text:`批量选材合成 ${i}`, createdAt:i+10,
  })))
  try {
    fixture.run.mockResolvedValue('# 合成回顾')
    render(<DailyReviewDialog onClose={()=>{}} />)
    fireEvent.click(await screen.findByRole('checkbox',{name:'选用 批量选材合成 1'}))
    const search=screen.getByRole('textbox',{name:'搜索对话提问'})
    fireEvent.change(search,{target:{value:'合成 8'}})
    expect(screen.getByText(/仍选中 1 组/)).toBeVisible()
    fireEvent.click(screen.getByRole('button',{name:'全选搜索结果'}))
    await waitFor(()=>expect(screen.getByRole('button',{name:'生成回顾'})).toBeEnabled())
    fireEvent.click(screen.getByRole('button',{name:'生成回顾'}))
    await waitFor(()=>expect(fixture.run).toHaveBeenCalledOnce())
    expect(fixture.run.mock.calls[0][0].materials.map((x:ReviewMaterial)=>x.text)).toEqual(['批量选材合成 1','批量选材合成 8'])
  } finally { fixture.materials.splice(2) }
})

it('shows reading results beneath a section header and divider, without an extra collapsed parent', async () => {
  fixture.materials.push({id:'result:reading',kind:'artifact',title:'归纳',text:'笔记内容'})
  try {
    Object.defineProperty(HTMLDialogElement.prototype,'showModal',{configurable:true,value:function(this:HTMLDialogElement){this.open=true}})
    render(<DailyReviewDialog onClose={()=>{}} />)
    const chat = await screen.findByRole('region',{name:'AI 对话'})
    const reading = screen.getByRole('region',{name:'阅读成果'})
    expect(chat.className).toBe(reading.className)
    expect(within(reading).getByRole('heading',{name:/阅读成果 · 已选/})).toBeVisible()
    expect(within(reading).getByRole('checkbox',{name:'选用 阅读成果 笔记内容'})).toBeVisible()
    expect(screen.getByLabelText('本次回顾')).toHaveTextContent('阅读成果 0 项')
    fireEvent.click(within(reading).getByRole('button',{name:'全选'}))
    expect(screen.getByLabelText('本次回顾')).toHaveTextContent('阅读成果 1 项')
  } finally { fixture.materials.splice(2) }
})

it('returns control to the form immediately when generation completes', async () => {
  let finish!: (value: string) => void
  fixture.run.mockReset().mockImplementation(() => new Promise<string>(resolve => { finish = resolve }))
  render(<DailyReviewDialog onClose={() => {}} />)
  fireEvent.click(await screen.findByRole('checkbox', { name: '选用 匿名提问' }))
  await waitFor(() => expect(screen.getByRole('button', { name: '生成回顾' })).toBeEnabled())
  fireEvent.click(screen.getByRole('button', { name: '生成回顾' }))
  await waitFor(() => expect(fixture.run).toHaveBeenCalledOnce())
  expect(screen.getByRole('button', { name: '停止生成' })).toBeEnabled()
  await act(async () => finish('# 回顾'))
  expect(screen.getByRole('button', { name: '重新生成' })).toBeEnabled()
  expect(screen.queryByRole('button', { name: '停止生成' })).not.toBeInTheDocument()
})

it('allows retry before the cancelled request settles and ignores its late result', async () => {
  let finishOld!: (value: string) => void
  let finishNew!: (value: string) => void
  fixture.run.mockReset()
    .mockImplementationOnce(() => new Promise<string>(resolve => { finishOld = resolve }))
    .mockImplementationOnce(() => new Promise<string>(resolve => { finishNew = resolve }))
  render(<DailyReviewDialog onClose={() => {}} />)
  fireEvent.click(await screen.findByRole('checkbox', { name: '选用 匿名提问' }))
  const generate = () => screen.getByRole('button', { name: '生成回顾' })
  await waitFor(() => expect(generate()).toBeEnabled())
  fireEvent.click(generate())
  fireEvent.click(await screen.findByRole('button', { name: '停止生成' }))
  expect(fixture.run.mock.calls[0][0].signal.aborted).toBe(true)
  expect(generate()).toBeEnabled()
  fireEvent.click(generate())
  await act(async () => finishOld('# 旧结果'))
  expect(screen.getByRole('button', { name: '停止生成' })).toBeEnabled()
  expect(screen.queryByText(/已停止/)).toBeNull()
  await act(async () => finishNew('# 新结果'))
  expect(screen.getByRole('button', { name: '重新生成' })).toBeEnabled()
})
