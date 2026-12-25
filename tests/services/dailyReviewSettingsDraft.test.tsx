import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { useState } from 'react'
import { beforeEach, expect, it, vi } from 'vitest'
import { bindReviewMarkProof, type ReviewMaterial } from '@/services/dailyReview/collector'
import type { ReviewRange } from '@/services/dailyReview/date'

const fixture = vi.hoisted(() => {
  const content = '前言不选择\n# 第一节\n\n原选章节正文\n# 第二节\n\n不可随第一节发送'
  const question: ReviewMaterial = { id:'chat:q', kind:'chat', title:'我的提问', text:'合成问题', sessionId:'s', sourceMessageId:'q', speaker:'user' }
  const answer: ReviewMaterial = { id:'chat:a', kind:'chat', title:'AI 回复', text:'合成答案', sessionId:'s', sourceMessageId:'a', parentMessageId:'q', speaker:'assistant' }
  const artifact: ReviewMaterial = { id:'artifact:r', kind:'artifact', title:'回顾成果', text:'合成成果' }
  return {
    open: vi.fn(), read: vi.fn(), collect: vi.fn(), run: vi.fn(), content, question, answer, artifact,
    ai:{apiKeyConfigured:true,baseUrl:'https://example.invalid',protocol:'openai-chat',provider:'custom',chatModel:'fixture',maxContextLength:8192,streamEnabled:false},
  }
})
vi.mock('motion/react', async importOriginal => ({ ...await importOriginal<typeof import('motion/react')>(), useReducedMotion: () => true }))
vi.mock('@/hooks/useTauri', () => ({isTauri:()=>true,reviewDocumentAccessible:async()=>true}))
vi.mock('@/services/settingsSecrets', () => ({ensureChatSecretsHydrated:async()=>{}}))
vi.mock('@/stores/settingsStore', () => ({ isChatCredentialWritePending: () => false, subscribeChatCredentialMutation: () => () => {},useSettingsStore:{getState:()=>({ai:fixture.ai})}}))
vi.mock('@/services/fileSystem', () => ({openFile:fixture.open}))
vi.mock('@/services/markdownFileOpenPolicy', () => ({readMarkdownFileForOpen:fixture.read,formatFileSize:()=>'',parseFileTooLargeError:()=>null}))
vi.mock('@/services/dailyReview/collector', async importOriginal => {
  const original = await importOriginal<typeof import('@/services/dailyReview/collector')>()
  return {...original, collectReviewMaterials:fixture.collect,recentReviewSuggestions:()=>[]}
})
vi.mock('@/services/ai/aiClient', () => ({
  getAiConfig:()=>null, getAiClient:()=>({}), isAiReady:()=>false, isLocalApi:()=>false, createChatProvider:()=>({}),
}))
vi.mock('@/services/dailyReview/runner', () => ({
  canDisableReviewReasoning:()=>false, getDailyReviewError:()=> '生成失败', runDailyReview:fixture.run,
  estimateReviewInput:()=>({tokens:20,limit:100,requiresCompaction:false}),
}))
vi.mock('@/services/dailyReview/draft', () => ({createDailyReviewDraft:()=>({tabId:'draft',finish:()=>{},update:()=>true})}))
vi.mock('@/stores/editorStore', () => ({useEditorStore:Object.assign((fn:(s:{recentFiles:never[]})=>unknown)=>fn({recentFiles:[]}),{getState:()=>({})})}))

import { DailyReviewDialog } from '@/components/reading-artifacts/DailyReviewDialog'
import { rememberReviewDialogDraft, rememberReviewSourceChoices, revalidateReviewSourceChoices } from '@/services/dailyReview/dialogDraft'

const preferences = 'guanmo:daily-review:prefs:v1'
beforeEach(() => {
  fixture.open.mockReset().mockResolvedValue({name:'讲义.md',path:'D:\\local\\讲义.md',content:fixture.content})
  fixture.read.mockReset().mockResolvedValue(fixture.content)
  fixture.collect.mockReset().mockImplementation(async (range:ReviewRange) => {
    expect(range.startMs).toBeLessThan(range.endMs)
    return {materials:[fixture.question,fixture.answer,fixture.artifact],warnings:[]}
  })
  fixture.run.mockReset().mockResolvedValue('# 合成回顾')
  localStorage.clear()
  rememberReviewDialogDraft({day:'',documents:[],documentChoices:new Set(),removedDocumentPaths:new Set(),external:'',chatSearch:'',extra:''})
  Object.defineProperty(HTMLDialogElement.prototype,'showModal',{configurable:true,value:function(this:HTMLDialogElement){this.open=true}})
})

function ReviewHarness() {
  const [open, setOpen] = useState(true)
  return open ? <DailyReviewDialog onClose={()=>setOpen(false)} /> : <button onClick={()=>setOpen(true)}>重开回顾</button>
}
async function closeAndReopen() {
  fireEvent.click(screen.getByRole('button',{name:'关闭今日回顾'}))
  fireEvent.click(await screen.findByRole('button',{name:'重开回顾'}))
}

it('uses the settings segmented control keyboard behavior and defaults to midnight without persisting an inferred value', async () => {
  render(<ReviewHarness />)
  await screen.findByRole('checkbox',{name:'选用 合成问题'})
  expect(screen.getByRole('heading',{name:'设置'})).toBeVisible()
  const mode=screen.getByRole('tablist',{name:'回顾模式'})
  const length=screen.getByRole('tablist',{name:'内容篇幅'})
  expect(mode).toHaveClass('gm-segmented-tabs')
  const exam=within(mode).getByRole('tab',{name:'备考',selected:true})
  exam.focus()
  fireEvent.keyDown(exam,{key:'Home'})
  expect(within(mode).getByRole('tab',{name:'日常',selected:true})).toHaveFocus()
  fireEvent.keyDown(within(length).getByRole('tab',{name:'标准',selected:true}),{key:'ArrowRight'})
  expect(within(length).getByRole('tab',{name:'详细',selected:true})).toHaveFocus()
  const cutoff=screen.getByLabelText('学习日分界')
  expect(cutoff).toHaveValue('00:00')
  expect(cutoff.closest('details')).toBeNull()
  expect(screen.queryByText(/深度思考|不含结束时刻/)).toBeNull()
  expect(JSON.parse(localStorage.getItem(preferences) ?? '{}')).not.toHaveProperty('cutoff')
  fireEvent.change(cutoff,{target:{value:'03:25'}})
  await closeAndReopen()
  expect(screen.getByLabelText('学习日分界')).toHaveValue('03:25')
  expect(within(screen.getByRole('tablist',{name:'内容篇幅'})).getByRole('tab',{name:'详细',selected:true})).toBeVisible()
  await screen.findByRole('checkbox',{name:'选用 合成问题'})
})

it.each(['04:00','02:37'])('preserves a previously stored %s cutoff', async cutoff => {
  localStorage.setItem(preferences,JSON.stringify({cutoff}))
  render(<ReviewHarness />)
  expect(screen.getByLabelText('学习日分界')).toHaveValue(cutoff)
  await screen.findByRole('checkbox',{name:'选用 合成问题'})
})

it('restores only the known date, untouched selected chapters, entire chosen dialogue, artifact and pasted text without sending on open', async () => {
  render(<ReviewHarness />)
  fireEvent.change(screen.getByLabelText('学习日期'),{target:{value:'2026-12-15'}})
  fireEvent.click(await screen.findByRole('checkbox',{name:'选用 合成问题'}))
  fireEvent.click(screen.getByRole('checkbox',{name:'选用 阅读成果 合成成果'}))
  fireEvent.click(screen.getByRole('button',{name:'添加文档'}))
  fireEvent.click(await screen.findByRole('checkbox',{name:'第二节'}))
  fireEvent.change(screen.getByLabelText('粘贴学习记录'),{target:{value:'不应落盘的合成粘贴'}})
  fireEvent.change(screen.getByLabelText('补充要求'),{target:{value:'不应落盘的合成要求'}})
  await closeAndReopen()
  expect(screen.getByLabelText('学习日期')).toHaveValue('2026-12-15')
  expect(screen.getByLabelText('粘贴学习记录')).toHaveValue('不应落盘的合成粘贴')
  expect(screen.getByLabelText('补充要求')).toHaveValue('不应落盘的合成要求')
  await waitFor(()=>expect(screen.getByRole('checkbox',{name:'选用 合成问题'})).toBeChecked())
  expect(screen.getByRole('checkbox',{name:'选用 阅读成果 合成成果'})).toBeChecked()
  expect(await screen.findByRole('checkbox',{name:'第一节'})).toBeChecked()
  expect(screen.getByRole('checkbox',{name:'第二节'})).not.toBeChecked()
  expect(fixture.read).toHaveBeenCalledExactlyOnceWith('D:\\local\\讲义.md')
  expect(fixture.run).not.toHaveBeenCalled()
  expect(JSON.stringify(localStorage)).not.toContain('不应落盘')
  const generate = screen.getByRole('button',{name:'生成回顾'})
  await waitFor(()=>expect(generate).toBeEnabled())
  fireEvent.click(generate)
  await waitFor(()=>expect(fixture.run).toHaveBeenCalledOnce())
  const request = fixture.run.mock.calls[0][0]
  expect(request).toMatchObject({deep:true,date:'2026-12-15'})
  const text = request.materials.map((item:ReviewMaterial)=>item.text).join(' ')
  for (const included of ['合成问题','合成答案','合成成果','原选章节正文','不应落盘的合成粘贴']) expect(text).toContain(included)
  for (const skipped of ['前言不选择','不可随第一节发送']) expect(text).not.toContain(skipped)
})

it('never restores a partial or changed chat group, changed artifacts, or a newer file as approved content', async () => {
  render(<ReviewHarness />)
  fireEvent.click(await screen.findByRole('checkbox',{name:'选用 合成问题'}))
  fireEvent.click(screen.getByRole('checkbox',{name:'选用 阅读成果 合成成果'}))
  fireEvent.click(screen.getByRole('button',{name:'添加文档'}))
  await screen.findByRole('checkbox',{name:'第一节'})
  fixture.read.mockResolvedValue('# 第一节\n\n未获同意的新文件材料')
  fixture.collect.mockResolvedValue({materials:[fixture.question,{...fixture.answer,text:'未获同意的新回答'},{...fixture.artifact,text:'未获同意的新成果'}],warnings:[]})
  await closeAndReopen()
  expect(await screen.findByText(/文档已变更或无法重新读取/)).toBeVisible()
  expect(await screen.findByText(/部分学习记录已变更/)).toBeVisible()
  expect(screen.queryByRole('checkbox',{name:'第一节'})).toBeNull()
  expect(screen.getByRole('checkbox',{name:'选用 合成问题'})).not.toBeChecked()
  expect(screen.getByRole('checkbox',{name:'选用 阅读成果 未获同意的新成果'})).not.toBeChecked()
  expect(screen.getByRole('button',{name:'生成回顾'})).toBeDisabled()
  expect(fixture.run).not.toHaveBeenCalled()
})

it('checks a reading mark’s fresh anchor without granting stale authority, and preserves a deliberate exclusion', () => {
  const before:ReviewMaterial = {id:'highlight:m',kind:'highlight',text:'同一句标注',title:'高亮',sourceLabel:'讲义.md'}
  const excluded:ReviewMaterial = {id:'highlight:e',kind:'highlight',text:'已排除',title:'高亮'}
  const after = {...before}
  const changed = {...before}
  const anchor = ['doc-1','D:/原处/讲义.md',12,30,'p-1',0,'p-1',1,'前','后',18]
  bindReviewMarkProof(before, JSON.stringify(anchor))
  bindReviewMarkProof(after, JSON.stringify(anchor))
  bindReviewMarkProof(changed, JSON.stringify(['doc-2','D:/改处/讲义.md',12,30,'p-1',0,'p-1',1,'前','后',19]))
  const draft = rememberReviewSourceChoices('range',[before,excluded],new Set([before.id]),new Set([excluded.id]))
  expect(revalidateReviewSourceChoices(draft,[after,excluded]).selected).toEqual(new Set([before.id]))
  expect(revalidateReviewSourceChoices(draft,[changed,{...excluded,text:'已排除标注的新内容'}])).toEqual({
    selected:new Set(),excluded:new Set([excluded.id]),excludedPaths:new Set(),uncertainExclusion:true,omitted:true,
  })
})


it('keeps the old file veto when a previously excluded mark moved or disappeared', () => {
  const prior:ReviewMaterial = {id:'highlight:m',kind:'highlight',text:'同一句标注',title:'高亮'}
  const moved = {...prior}
  bindReviewMarkProof(prior, JSON.stringify(['doc-1','D:/旧处/讲义.md',12,30,'p-1',0,'p-1',1,'前','后',18]))
  bindReviewMarkProof(moved, JSON.stringify(['doc-2','D:/新处/讲义.md',12,30,'p-1',0,'p-1',1,'前','后',18]))
  const draft = rememberReviewSourceChoices('range',[prior],new Set(),new Set([prior.id]))
  expect(revalidateReviewSourceChoices(draft,[moved])).toMatchObject({excluded:new Set([prior.id]),excludedPaths:new Set(['D:/旧处/讲义.md'])})
  expect(revalidateReviewSourceChoices(draft,[])).toMatchObject({excluded:new Set(),excludedPaths:new Set(['D:/旧处/讲义.md'])})
})

it('closes from the backdrop while clicks inside the panel keep it open', async () => {
  render(<ReviewHarness />)
  const dialog = screen.getByRole('dialog', { name: '今日回顾' })
  fireEvent.mouseDown(screen.getByRole('heading', { name: '今日回顾' }))
  expect(screen.getByRole('dialog', { name: '今日回顾' })).toBeInTheDocument()
  fireEvent.mouseDown(dialog)
  expect(dialog).toHaveClass('is-closing')
  await screen.findByRole('button', { name: '重开回顾' })
})
