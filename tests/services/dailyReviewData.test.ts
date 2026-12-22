// @vitest-environment node
import { freezeMaterials } from '@/services/dailyReview/context'
import { DatabaseSync } from 'node:sqlite'
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import { currentReviewDay, reviewDayRange } from '@/services/dailyReview/date'
import { DB_SCHEMA, MARK_EDIT_TRIGGERS, splitDatabaseSchemaStatements } from '@/services/database/schema'
import { collectReviewMaterials, recentReviewSuggestions, readReviewMarkProof } from '@/services/dailyReview/collector'
import { readFileSync } from 'node:fs'
const context=vi.hoisted(()=>({ db:null as unknown as DatabaseSync, ready:true }))
vi.mock('@/services/database/db',()=>({isDatabaseReady:()=>context.ready,getDatabase:()=>({select:async(sql:string,args:number[]=[])=>context.db.prepare(sql).all(Object.fromEntries(args.map((v,i)=>['$'+(i+1),v])))})}))
const day=reviewDayRange('2026-12-18','04:00')
const previousKey='2026-12-17'
beforeEach(()=>{
 context.db=new DatabaseSync(':memory:');context.ready=true
 for (const sql of splitDatabaseSchemaStatements(DB_SCHEMA)) context.db.exec(sql)
 for (const sql of MARK_EDIT_TRIGGERS) context.db.exec(sql)
 context.db.exec("INSERT INTO chat_sessions (id,title) VALUES ('s','canary-private-yesterday-title')")
})
afterEach(()=>context.db.close())
describe('daily review local collection',()=>{
 it('uses local calendar boundaries with precise cutoff',()=>{
  expect(currentReviewDay('04:00',new Date(day.startMs-1))).toBe(previousKey)
  expect(currentReviewDay('04:00',new Date(day.startMs))).toBe('2026-12-18')
  expect(()=>reviewDayRange('2026-02-30')).toThrow()
  expect(()=>reviewDayRange('2026-02-12','24:00')).toThrow()
 })
 it('keeps only visible, selected-day text in mixed timestamp units; never expands session or metadata',async()=>{
  const add=context.db.prepare("INSERT INTO chat_messages(id,session_id,role,content,metadata,created_at) VALUES(?,'s',?,?,?,?)")
  add.run('prior','user','canary-prior',null,day.startMs-1)
  add.run('first','user','raw【上下文canary-file',JSON.stringify({displayContent:'可见提问',sources:[{text:'canary-source'}]}),day.startMs/1000)
  add.run('reply','assistant','可见回答',null,day.endMs-1)
  add.run('after','assistant','canary-later',null,day.endMs/1000)
  add.run('hidden','user','canary-hidden','{"hidden":true}',day.startMs)
  add.run('broken','assistant','canary-broken','{',day.startMs)
  add.run('old','user','【上下文canary-legacy',null,day.startMs)
  add.run('currentctx','user','问题\n\n【当前文档上下文】canary-tag',null,day.startMs)
  add.run('actions','assistant','canary-tool-action','{"actionProposal":{"id":"a"}}',day.startMs)
  add.run('sys','system','canary-sys',null,day.startMs)
  const result=await collectReviewMaterials(day)
  expect(result.materials.map(x=>x.text)).toEqual(['可见提问','可见回答'])
  expect(JSON.stringify(result)).not.toContain('canary')
  expect(result.warnings[0]).toMatch(/5 条/)
 })
 it('keeps parent identity for replies selected on the learning day without reading an earlier question',async()=>{
  const add=context.db.prepare("INSERT INTO chat_messages(id,session_id,role,parent_id,content,created_at) VALUES(?,'s',?,?,?,?)")
  add.run('before','user',null,'旧问题',day.startMs-1)
  add.run('question','user',null,'当天问题',day.startMs)
  add.run('reply','assistant','question','当天回答',day.startMs+1)
  add.run('cross','assistant','before','跨日回答',day.startMs+2)
  const rows=(await collectReviewMaterials(day)).materials.filter(x=>x.kind==='chat')
  expect(rows.map(x=>x.sourceMessageId)).toEqual(['question','reply','cross'])
  expect(rows.find(x=>x.sourceMessageId==='reply')?.parentMessageId).toBe('question')
  expect(rows.some(x=>x.text==='旧问题')).toBe(false)
 })
 it('uses mixed artifact and note creation, not archive/color/edit times; preserves source identity',async()=>{
  context.db.prepare("INSERT INTO reading_artifacts(id,type,title,content,source_message_id,created_at) VALUES('a','note','标题','保存的答复','reply',?)").run(day.startMs/1000)
  const mark=context.db.prepare("INSERT INTO reading_marks(id,document_id,document_path,type,start_block_id,start_block_offset,end_block_id,end_block_offset,start_offset,end_offset,quote,color,note,created_at,updated_at,note_created_at) VALUES(?,'doc','/canary-path/p.md','highlight','b',0,'b',1,0,1,'选中文本','pink',?,?,?,?)")
  mark.run('oldnote','旧批注',day.startMs-3000,day.startMs,null)
  mark.run('added','刚补的',day.startMs-3000,day.startMs,day.startMs)
  mark.run('highlight',null,day.endMs-1,day.endMs,null)
  const result=await collectReviewMaterials(day)
  expect(result.materials.map(m=>m.id).sort()).toEqual(['annotation:added','artifact:a','highlight:highlight'])
  expect(result.materials.find(m=>m.kind==='artifact')?.sourceMessageId).toBe('reply')
  expect(result.materials.find(m=>m.kind==='annotation')?.sourceLabel).toBe('p.md')
  const selectedMark=result.materials.find(m=>m.kind==='annotation')!
  expect(readReviewMarkProof(selectedMark)?.slice(0,4)).toEqual(['doc','/canary-path/p.md',0,1])
  expect(readReviewMarkProof({...selectedMark})).toBeUndefined()
  expect(JSON.stringify(result)).not.toMatch(/canary-path|旧批注/)
 })
 it('deduplicates edits across learning-day boundaries and distinguishes inferred dates', async () => {
  const db = context.db
  const add = db.prepare(`INSERT INTO reading_marks(id,document_id,document_path,type,start_block_id,start_block_offset,end_block_id,end_block_offset,start_offset,end_offset,quote,color,note,created_at,updated_at,note_created_at)
    VALUES(?,'doc','a.md','highlight','b',0,'b',1,0,1,'quote','pink',?,?,?,?)`)
  add.run('first','text',day.startMs,day.startMs+1,day.startMs+1)
  add.run('legacy','old',day.startMs,day.startMs,null)
  add.run('edited','prior',day.startMs-5000,day.startMs-4000,day.startMs-4000)
  const edit = db.prepare('UPDATE reading_marks SET note=?,updated_at=? WHERE id=?')
  edit.run('a',day.startMs,'edited')
  edit.run('b',day.endMs-1,'edited')
  edit.run('c',day.endMs,'edited')
  edit.run('text2',day.startMs+4,'first')
  db.exec("UPDATE reading_marks SET color='blue', note=note")
  const result = await collectReviewMaterials(day)
  expect(result.warnings).toEqual([])
  expect(freezeMaterials(result.materials).rows[2].text).toContain('【更新批注（后来有修改，显示当前内容）】')
  expect(result.materials.map(m=>m.title)).toEqual(['批注（按标记日期）','新增批注','更新批注（后来有修改，显示当前内容）'])
  expect(result.materials.at(-1)).toMatchObject({id:'annotation:edited',createdAt:day.endMs-1,text:'quote\n批注：c'})
  const next = reviewDayRange('2026-12-19','04:00')
  expect((await collectReviewMaterials(next)).materials.map(m=>m.title)).toEqual(['更新批注'])
  const {loadAllReadingMarksForBackup}=await import('@/services/database/readingMarks')
  expect((await loadAllReadingMarksForBackup()).find(m=>m.id==='edited')?.noteEditTimes).toEqual([day.startMs,day.endMs-1,day.endMs])
  edit.run(null,day.endMs+1,'edited')
  db.exec("DELETE FROM reading_marks WHERE id='first'")
  expect(db.prepare('SELECT count(*) AS n FROM reading_mark_events').get()?.n).toBe(0)
 })
 it('checks Rust upsert SQL against SQLite for mark note create/edit/remove/re-add and legacy values',()=>{
  const file=readFileSync('src-tauri/src/database_transactions.rs','utf8').split('async fn upsert_reading_mark_row(')[1]
  const stmt=context.db.prepare(file.split('sqlx::query(')[1].split('"')[1].replace(/\\\r?\n\s*/g,' '))
  const update=(note:string|null)=>stmt.run('test','doc','/anon.md','highlight','b',0,'b',1,0,1,'q','','','pink',note,123,note,123)
  const at=()=>context.db.prepare("SELECT note_created_at FROM reading_marks WHERE id='test'").get()?.note_created_at
  update('first');expect(at()).toBe(123)
  update('edited');expect(at()).toBe(123)
  context.db.exec("UPDATE reading_marks SET note_created_at=NULL WHERE id='test'")
  update('legacy edited');expect(at()).toBeNull()
  update(null);expect(at()).toBeNull()
  update('new');expect(Number(at())).toBeGreaterThan(123)
 })
 it('preserves known note times across an old backup merge, never fabricates a date for an old imported note',async()=>{
  const file=readFileSync('src-tauri/src/database_transactions.rs','utf8').split('for mark in &payload.reading_marks {').at(-1)!
  const restore=context.db.prepare(file.split('sqlx::query(')[1].split('"')[1])
  const put=(id:string,note:string,stamp:number|null)=>restore.run(id,'doc','a.md','annotation','b',0,'b',1,0,1,'q','','','pink',note,day.startMs,day.startMs,stamp,id,'doc','q',note)
  put('a','same',day.startMs);put('a','same',null);put('b','old',null)
  const {loadAllReadingMarksForBackup}=await import('@/services/database/readingMarks')
  const rows=await loadAllReadingMarksForBackup()
  expect(rows.find(x=>x.id==='a')?.noteCreatedAt).toBe(day.startMs)
  expect(rows.find(x=>x.id==='b')?.noteCreatedAt).toBeUndefined()
  put('a','different legacy value',null)
  expect((await loadAllReadingMarksForBackup()).find(x=>x.id==='a')?.noteCreatedAt).toBeUndefined()
 })
 it('constructs DST gap and fold as local clock boundaries when run with America/New_York',()=>{
  if(Intl.DateTimeFormat().resolvedOptions().timeZone!=='America/New_York') return
  const spring=reviewDayRange('2026-03-07','04:00'), fall=reviewDayRange('2026-10-31','04:00')
  expect(spring.endMs-spring.startMs).toBe(23*3600000)
  expect(fall.endMs-fall.startMs).toBe(25*3600000)
  expect(new Date(reviewDayRange('2026-03-08','02:30').startMs).toISOString()).toBe('2026-03-08T07:30:00.000Z')
  expect(new Date(reviewDayRange('2026-11-01','01:30').startMs).toISOString()).toBe('2026-11-01T05:30:00.000Z')
 })
 it('pages over equal timestamps, filters generated outputs and uses expression index',async()=>{
  const add=context.db.prepare("INSERT INTO chat_messages(id,session_id,role,content,created_at) VALUES(?,'s','user',?,?)")
  for(let i=0;i<128;i++) add.run('row'+i,'题'+i,day.startMs)
  add.run('repeat','---\nguanmo_workflow: daily-review\nguanmo_workflow_version: 1\n---\n\n旧回顾',day.startMs)
  const result=await collectReviewMaterials(day)
  expect(result.materials).toHaveLength(128)
  expect(new Set(result.materials.map(x=>x.id)).size).toBe(128)
  expect(result.warnings).toEqual(['已排除 1 条今日回顾输出，避免循环引用。'])
  const ms='CASE WHEN created_at > 100000000000 THEN created_at ELSE created_at*1000 END'
  const plan=context.db.prepare(`EXPLAIN QUERY PLAN SELECT id FROM chat_messages WHERE ${ms} >= ? AND ${ms} < ? ORDER BY ${ms},id LIMIT 32 OFFSET 96`).all(day.startMs,day.endMs)
  expect(JSON.stringify(plan)).toMatch(/idx_review_chat_messages_created_at/)
 })
 it('empty, unavailable and cancellation stay distinct',async()=>{
  expect(await collectReviewMaterials(day)).toEqual({materials:[],warnings:[]})
  context.ready=false
  expect((await collectReviewMaterials(day)).warnings).toHaveLength(1)
  const c=new AbortController();c.abort()
  await expect(collectReviewMaterials(day,c.signal)).rejects.toMatchObject({name:'AbortError'})
 })
 it('recommends only day-matched Markdown paths',()=>{
  expect(recentReviewSuggestions(day,[{path:'x.md',name:'x',lastOpened:day.startMs},{path:'y.md',name:'y',lastOpened:day.endMs}]).map(x=>x.path)).toEqual(['x.md'])
 })
 it('deduplicates Windows local path variants but preserves same-name files in other folders',()=>{
  const items = [
   {path:'D:\\notes\\02.md',name:'02.md',lastOpened:day.startMs},
   {path:'\\\\?\\D:\\notes\\02.md',name:'02.md',lastOpened:day.startMs+1},
   {path:'d:/notes/02.md',name:'02.md',lastOpened:day.startMs+2},
   {path:'D:\\other\\02.md',name:'02.md',lastOpened:day.startMs+3},
   {path:'\\\\server\\share\\02.md',name:'02.md',lastOpened:day.startMs+4},
   {path:'\\\\?\\UNC\\server\\share\\02.md',name:'02.md',lastOpened:day.startMs+5},
  ]
  expect(recentReviewSuggestions(day,items).map(item=>item.path)).toEqual(['\\\\?\\UNC\\server\\share\\02.md','D:\\other\\02.md','d:/notes/02.md'])
 })
})


it('uses local midnight by default without altering an explicit custom cutoff', () => {
  const midnight = new Date(2026,11,18,0,0).getTime()
  expect(reviewDayRange('2026-12-18').startMs).toBe(midnight)
  expect(currentReviewDay(undefined,new Date(midnight))).toBe('2026-12-18')
  expect(currentReviewDay('04:00',new Date(midnight))).toBe('2026-12-17')
})
