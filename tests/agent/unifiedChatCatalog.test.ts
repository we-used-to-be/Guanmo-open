import { makeRoutingDecision as legacyRoute } from '../fixtures/legacy-router/routingService'
import { describe, expect, it, beforeAll } from 'vitest'
import { initAgent } from '@/services/agent/executor'
import { CHAT_CATALOG, resolveNamedFolderFiles } from '@/services/agent/chatCatalog'
import { buildChatTurn } from '@/services/agent/chatTurn'
import { getToolsForLLM, getTool } from '@/services/agent/toolRegistry'
import { setAgentScopeContext } from '@/services/aiScope'
import type { ToolEligibilityContext } from '@/services/agent/toolEligibility'
import type { ContextTag } from '@/types/contextTag'

const ctx:ToolEligibilityContext = {desktop:true,databaseAvailable:true,readAllowed:true,writeAllowed:true,hasSelection:true,hasEditTarget:true,hasReadableContext:true,memoryWriteRequested:false,webEnabled:true,reminderEnabled:true}
beforeAll(initAgent)
describe('unified chat catalog contract',()=>{
  it('does not require a full file for the built-in selection context request', () => {
    const query = '请结合上下文解释这段内容，优先读取选区附近内容，不要默认阅读全文'
    const decision = buildChatTurn(query, { ...ctx, userRequest: query }, [], 'selection')
    expect(decision.required).not.toContain('file_read')
  })
  it('filters objective states in fixed order; ordinary words never remove available schemas',()=>{
    for(let n=0;n<128;n++){
      const c={...ctx,databaseAvailable:!!(n&1),webEnabled:!!(n&2),hasSelection:!!(n&4),hasEditable:!!(n&8),hasReadableContext:!!(n&16),writeAllowed:!!(n&32),desktop:!!(n&64)}
      const state={...c,hasEditTarget:c.hasSelection && c.hasEditable}
      const expected=CHAT_CATALOG.filter(name=> c.desktop && (name==='web_search'?c.webEnabled:name==='read_selection_context'?c.hasSelection:name==='read_context_file'?c.hasReadableContext:name==='replace_current_tab_text'?state.hasEditTarget&&c.writeAllowed:
        c.databaseAvailable && (!['save_memory','propose_create_reading_reminder'].includes(name)||c.writeAllowed)))
      for(const query of ['你好','检索知识库','翻译：记住这个词','改写这段','请生成一个提醒']){
        expect(buildChatTurn(query,state).candidateTools).toEqual(expected)
      }
    }
    const all=getToolsForLLM()
    expect(all.map(s=>s.function.name)).toEqual(CHAT_CATALOG)
    expect(getToolsForLLM(['get_current_time','list_memories','get_current_tab_text'])).toEqual([])
    const off=getToolsForLLM(buildChatTurn('hello',{...ctx,webEnabled:false}).candidateTools)
    expect(JSON.stringify(all.slice(0,5))).toBe(JSON.stringify(off.slice(0,5)))
  })
  it('emits a paired offline catalog report (payload sizes, not provider tokens or latency)',()=>{
    const cases=[
      ['普通','你好'],['知识','能不能去我存的资料里翻一翻这个论点'],['记忆','咱们之前聊过的口味呢'],
      ['成果','帮我翻一翻以前画过的重点'],['提醒','半小时后叫我接着读'],['选择','把这段换个说法'],
      ['附件','看看我这次附上的那个文件'],['网络','能上网验证一下吗'],
    ]
    const rows=cases.map(([scene,query])=>{
      const legacy=legacyRoute(query,{hasSelection:true,hasContextTags:true,hasFileAttachment:true})
      const b=buildChatTurn(query,{...ctx,userRequest:query})
      const wire=JSON.stringify(getToolsForLLM(b.candidateTools))
      return {scene,A_rule_suggested:legacy.candidateTools,B_eligible:b.candidateTools,B_schema_utf8:new TextEncoder().encode(wire).length}
    })
    expect(rows.every(r=>r.B_eligible.length===9)).toBe(true)
    console.info('OFFLINE_PAIRED_CATALOG',JSON.stringify(rows))
  })
  it('user denials remain enforceable but never revoke unrelated tools',()=>{
    expect(buildChatTurn('不要联网', {...ctx,userRequest:'不要联网'}).candidateTools).not.toContain('web_search')
    expect(buildChatTurn('不要联网', {...ctx,userRequest:'不要联网'}).candidateTools).toContain('search_knowledge')
    expect(buildChatTurn('不要联网，请检索知识库',{...ctx,userRequest:'不要联网，请检索知识库'}).candidateTools).toContain('search_knowledge')
    expect(buildChatTurn('不要修改', {...ctx,userRequest:'不要修改'}).candidateTools).not.toContain('replace_current_tab_text')
    const explicitOptOut = '只解释这个 JSON，不联网、不查知识库'
    const decision = buildChatTurn(explicitOptOut, { ...ctx, userRequest: explicitOptOut })
    expect(decision.candidateTools).not.toContain('web_search')
    expect(decision.candidateTools).not.toContain('search_knowledge')
    expect(decision.candidateTools).toContain('search_memory')
    expect(decision.required).not.toContain('knowledge')
    const quotedOptOut = '解释「断开网线，不联网」这句话，然后请联网查证。'
    expect(buildChatTurn(quotedOptOut, { ...ctx, userRequest: quotedOptOut }).candidateTools).toContain('web_search')
    const fullTurnOptOut = '全程不联网，请检索知识库'
    expect(buildChatTurn(fullTurnOptOut, { ...ctx, userRequest: fullTurnOptOut }).candidateTools).not.toContain('web_search')
  })
  it('resolves named paths without searching; only a direct target can disambiguate two roots',()=>{
    const tags:ContextTag[]=[{id:'f',type:'folder',title:'Docs',folderPath:'C:/Notes',preview:'',content:null}]
    expect(resolveNamedFolderFiles('总结「周报.md」',tags)).toEqual(['c:/notes/周报.md'])
    expect(resolveNamedFolderFiles('总结这篇文章',tags)).toEqual([])
    expect(resolveNamedFolderFiles('读取「../else.md」',tags)).toEqual([])
    expect(resolveNamedFolderFiles('读取「C:/Else/X.md」',tags)).toEqual([])
    expect(resolveNamedFolderFiles('读取「周报.md」',[...tags,{...tags[0],folderPath:'C:/Other'}])).toEqual([])
  })
  it('anchors relative reminders at capture and shows timezone; rejects invalid/past or mixed requests',async()=>{
    const tool=getTool('propose_create_reading_reminder')!
    const acceptedAt=Date.now()
    setAgentScopeContext({contextTags:[],acceptedAt})
    try{
      const result=JSON.parse(await tool.execute({title:'复习',afterMinutes:30,timezone:'Asia/Shanghai'}))
      expect(Date.parse(result.payload.dueAt)).toBe(acceptedAt+30*60_000)
      expect(result.target).toContain('Asia/Shanghai')
      expect(await tool.execute({title:'x',afterMinutes:1,dueAt:'2099-01-01T01:00:00Z'})).toContain('错误')
      expect(await tool.execute({title:'x',afterMinutes:-1})).toContain('错误')
      expect(await tool.execute({title:'x',dueAt:'2032-11-07T01:30:00',timezone:'America/New_York'})).toContain('错误')
      expect(await tool.execute({title:'x',dueAt:'2032-03-14T02:30:00-05:00',timezone:'America/New_York'})).toContain('错误')
      expect(await tool.execute({title:'x',dueAt:'2032-02-30T23:00:00Z'})).toContain('错误')
    }finally{setAgentScopeContext(null)}
  })
})
