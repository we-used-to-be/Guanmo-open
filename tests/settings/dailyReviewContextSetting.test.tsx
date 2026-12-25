import { render, screen, fireEvent, cleanup } from '@testing-library/react'
import { afterEach, it, expect } from 'vitest'
import { ReviewContextSetting } from '@/features/settings/ReviewContextSetting'
import { DEFAULT_AI_CONFIG } from '@/services/ai/types'
import { resolveChatModelContext, resolveReviewModelContext, reviewRuntimeContext } from '@/services/ai/reviewModelContext'
import { useSettingsStore } from '@/stores/settingsStore'
afterEach(cleanup)
it('shows seven choices, restores exact model scopes, preserves a legacy review preference until explicit choice', () => {
 const config={...DEFAULT_AI_CONFIG,baseUrl:'https://api.deepseek.com/v1',chatModel:'deepseek-flash'}
 const state=useSettingsStore.getState()
 state.setReviewContextWindow(config,19200)
 const view=render(<ReviewContextSetting config={config}/>)
 const select=()=>screen.getByRole('combobox',{name:'上下文窗口'}) as HTMLSelectElement
 expect(Array.from(select().options,o=>o.text)).toEqual(['自动（推荐）','8K','16K','32K','64K','128K','256K'])
 expect(screen.queryByRole('textbox')).toBeNull()
 expect(screen.getByRole('button',{name:/今日回顾保留旧配置/})).toBeInTheDocument()
 expect(resolveReviewModelContext(config).effectiveWindow).toBe(19200)
 expect(resolveChatModelContext(config).effectiveWindow).toBe(131072)
 fireEvent.change(select(),{target:{value:'8192'}})
 expect(resolveReviewModelContext(config).effectiveWindow).toBe(8192)
 expect(resolveChatModelContext(config).effectiveWindow).toBe(8192)
 view.rerender(<ReviewContextSetting config={{...config,chatModel:'different'}}/>)
 expect(select().value).toBe('0')
 view.rerender(<ReviewContextSetting config={config}/>)
 expect(select().value).toBe('8192')
 fireEvent.change(select(),{target:{value:'0'}})
 expect(resolveReviewModelContext(config).effectiveWindow).toBe(131072)
})
it.each(['desktop','web'] as const)('real %s settings visibility',async mode=>{
 const Page=mode==='desktop'?(await import('@/features/settings/SettingsPage')).SettingsPage:(await import('@/web/WebSettingsPage')).SettingsPage
 const old=useSettingsStore.getState().ai
 const current={...DEFAULT_AI_CONFIG,baseUrl:'https://api.deepseek.com',chatModel:'deepseek-flash'}
 useSettingsStore.setState({ai:current})
 try {
  render(<Page initialSection="ai"/>)
  if(mode==='web'){
   await screen.findByLabelText('对话模型')
   expect(screen.queryByRole('combobox',{name:'上下文窗口'})).toBeNull()
   expect(reviewRuntimeContext(current).effectiveWindow).toBe(current.maxContextLength)
   return
  }
  const select=await screen.findByRole('combobox',{name:'上下文窗口'})
  const afterMount=useSettingsStore.getState().ai
  fireEvent.change(select,{target:{value:'65536'}})
  expect(resolveChatModelContext(current).effectiveWindow).toBe(65536)
  expect(resolveReviewModelContext(current).effectiveWindow).toBe(65536)
  expect(useSettingsStore.getState().ai).toBe(afterMount)
  fireEvent.change(select,{target:{value:'0'}})
 }finally{cleanup();useSettingsStore.setState({ai:old})}
},30000)

it('keeps historical review preference distinct from chat auto and lets the user explicitly reset both',()=>{
 const config={...DEFAULT_AI_CONFIG,baseUrl:'https://custom.example/v1',chatModel:'older-context-compat'}
 const state=useSettingsStore.getState()
 state.setReviewContextWindow(config,19200)
 const view=render(<ReviewContextSetting config={config}/>)
 expect(resolveReviewModelContext(config).effectiveWindow).toBe(19200)
 expect(screen.getByRole('button',{name:/今日回顾保留旧配置（19200）/})).toBeInTheDocument()
 fireEvent.click(screen.getByRole('button',{name:/点击统一为自动/}))
 expect(resolveReviewModelContext(config).effectiveWindow).toBe(16384)
 expect(screen.queryByRole('button',{name:/今日回顾保留旧配置/})).toBeNull()
 cleanup()
 state.setAiContextWindow(config,32768)
 expect(resolveChatModelContext(config).effectiveWindow).toBe(32768)
 state.resetReviewContextWindows()
 expect(resolveChatModelContext(config).effectiveWindow).toBe(16384)
 view.unmount()
})
