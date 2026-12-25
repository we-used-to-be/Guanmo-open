import {ReviewRunError,reduceMaterials} from './errors'
import {estimateModelTokens} from '../ai/contextBudget'
export interface ReviewMaterial {
  id: string; title: string; kind: string; text: string; sourceMessageId?: string; parentMessageId?:string; documentGroup?:string; sourceLabel?:string; createdAt?:number; sessionId?:string; speaker?:"user"|"assistant"
}
// Symbols survive local object spreads but cannot enter a JSON request.
export const topic=Symbol('reviewTopic')
export const origins=Symbol('reviewOrigins')
export const covered=Symbol('reviewCoveredKeys')
export interface Evidence {
  [topic]?:string
  [origins]?:string[]
  [covered]?:string[]
  key: string; source: string; kind: string; text: string; dialogue?:string; speaker?:"user"|"assistant"; order?:number
}
export interface LedgerEntry { source:string; title:string }
export const size = (value:unknown) => estimateModelTokens(JSON.stringify(value))
const MAX_INPUT_CHARS = 4_000_000
// The model receives opaque labels and text, never raw IDs, paths or hidden DTO metadata.
export function freezeMaterials(inputs: readonly ReviewMaterial[]) {
  const rows: Evidence[] = [], ledger: LedgerEntry[] = [], keys = new Set<string>()
  const seen = new Map<string, string>()
  const dialogueIds=new Map<string,string>()
  const dialogueOrder=new Map<string,number>()
  const topics=new Map<string,string>()
  const topicFor=(kind:string,group:string)=>{
    const id=JSON.stringify([kind,group])
    if(!topics.has(id))topics.set(id,'T'+(topics.size+1))
    return topics.get(id)
  }
  const chatInfo=new Map<string,{[topic]?:string;dialogue?:string;speaker?:"user"|"assistant";order?:number}>()
  // The selector supplies linked questions before their replies even when
  // imported timestamps are identical or out of order.
  for(const m of inputs){
    if(m.kind!=="chat" || !m.sessionId || !m.sourceMessageId)continue
    if(!dialogueIds.has(m.sessionId))dialogueIds.set(m.sessionId,"C"+(dialogueIds.size+1))
    const order=(dialogueOrder.get(m.sessionId)||0)+1;dialogueOrder.set(m.sessionId,order)
    const link=m.speaker==='assistant'?m.parentMessageId:m.speaker==='user'?m.sourceMessageId:undefined
    chatInfo.set(JSON.stringify([m.sessionId,m.sourceMessageId,m.speaker]),{
      [topic]:link?topicFor('chat:'+m.sessionId,link):undefined,dialogue:dialogueIds.get(m.sessionId),order,speaker:m.speaker==="user"||m.speaker==="assistant"?m.speaker:undefined})
  }
  let chars = 0
  for (const m of inputs) {
    if (!m.id || keys.has(m.id)) throw new ReviewRunError(import.meta.env.DEV?'材料编号缺失或重复，请重新选择。':'','请重新选择有正文的学习材料，或粘贴学习记录。')
    keys.add(m.id)
    const body = m.text.trim()
    if (!body) continue
    // Only send controlled activity labels, never arbitrary titles or file paths.
    const activity = m.kind === 'annotation' && /^(新增批注|更新批注|批注（按标记日期）)(（后来有修改，显示当前内容）)?$/.test(m.title)
    const text = activity ? `【${m.title}】\n${body}` : body
    if ((chars += text.length) > MAX_INPUT_CHARS) throw new ReviewRunError(import.meta.env.DEV?'所选材料超过单次本地处理上限（400万字符），请分次生成；尚未发送。':'','本次选材超过本地 400 万字符处理上限。请分次生成；资料尚未发送。')
    // Never collapse unrelated follow-up questions or similar-but-not-identical notes.
    const group = m.sourceMessageId || (m.kind === 'chat' || m.kind === 'message' ? m.id : '')
    let key = group ? JSON.stringify([group,text]) : ''
    // Never collapse two speakers or sessions on the strength of an imported message ID.
    const evidenceMeta=m.kind==="chat"
      ? chatInfo.get(JSON.stringify([m.sessionId,m.sourceMessageId,m.speaker])) ??
        {speaker:m.speaker==='user'||m.speaker==='assistant'?m.speaker:undefined}
      : undefined
    const prior=key && seen.get(key)
    if(prior && m.kind==='chat'){
      const existing=rows.find(row=>row.source===prior)
      if(existing?.kind==='chat' && (existing.dialogue!==evidenceMeta?.dialogue || existing.speaker!==m.speaker)){
        key=JSON.stringify([group,text,m.sessionId,m.speaker])
      }
    }
    const source = (key && seen.get(key)) || 'S'+(rows.length+1)
    const title = m.title.split(/[/\\]/).pop()?.replace(/[\r\n\t]/g,' ').trim().slice(0,160) || '已选材料'
    const origin=m.sourceLabel?.split(/[/\\]/).pop()?.replace(/[\r\n\t]/g," ").trim().slice(0,100)
    ledger.push({source,title:origin && origin!==title ? title+" · "+origin : title})
    if (key && seen.has(key)) {
      if(m.kind==="chat"){const matched=rows.find(r=>r.source===source);if(matched)Object.assign(matched,evidenceMeta,{kind:"chat"})}
      continue
    }
    if (key) seen.set(key,source)
    rows.push({[topic]:m.kind==="document" && m.documentGroup?topicFor("document",m.documentGroup):undefined,...evidenceMeta,key:source,source,kind:/^(chat|message|document|chapter|artifact|mark|annotation|highlight|external|paste|file|assistant|user)$/.test(m.kind)?m.kind:'material',text})
  }
  if (!rows.length) throw new ReviewRunError(import.meta.env.DEV?'还没有可用的学习材料。':'','请重新选择有正文的学习材料，或粘贴学习记录。')
  return {rows, ledger}
}
// Partition on Unicode code points. Tests verify that concatenation reproduces each input.
export function splitEvidence(rows:Evidence[], max:number):Evidence[][] {
  if (max < 200) throw new ReviewRunError(import.meta.env.DEV?'可用上下文太小，请换用更大窗口或减少补充要求。':'',reduceMaterials)
  const batches:Evidence[][] = []
  let batch:Evidence[] = [], cost = 8
  for (const [index,row] of rows.entries()) {
    // Start a fresh batch for a linked turn if it fits as a whole.
    const group=row[topic]
    if(batch.length && group && row.kind==='chat' && group!==rows[index-1]?.[topic]){
      let turn=0
      for(let j=index;j<rows.length && rows[j][topic]===group && turn<=max;j++){
        turn+=size({...rows[j],key:rows[j].key+'.1'})+3
      }
      if(turn+8<=max && cost+turn>max){batches.push(batch);batch=[];cost=8}
    }
    const raw = Array.from(row.text)
    let offset=0, seq=0
    while (offset<raw.length) {
      const key=row.key+'.'+(++seq)
      let lo=1, hi=Math.min(raw.length-offset,max*4), best=0
      while (lo<=hi) {
        const n=Math.floor((lo+hi)/2)
        if (size({...row,key,text:raw.slice(offset,offset+n).join('')})+8<=max) {best=n; lo=n+1} else hi=n-1
      }
      if (!best) throw new ReviewRunError(import.meta.env.DEV?'单个证据片段无法纳入当前上下文。':'',reduceMaterials)
      // Prefer nearby paragraph or sentence boundaries without dropping delimiters.
      if(offset+best<raw.length){
        const floor=Math.ceil(best*.75)
        for(let n=best;n>=floor;n--){
          if(/[\n。！？]/.test(raw[offset+n-1])){best=n;break}
        }
      }
      const piece={...row,key,text:raw.slice(offset,offset+best).join('')};offset+=best
      const added=size(piece)+3
      if (batch.length && cost+added>max) {batches.push(batch);batch=[];cost=8}
      batch.push(piece);cost+=added
      if (batches.length>48) throw new ReviewRunError(import.meta.env.DEV?'所选材料需要超过48次提炼，请缩小范围；未静默截断。':'','本次选材需要超过 48 个首轮提炼批次。请分次生成；资料尚未发送。')
    }
  }
  if (batch.length) batches.push(batch)
  if (batches.length>48) throw new ReviewRunError(import.meta.env.DEV?'材料分组过多，请缩小范围。':'','本次选材需要超过 48 个首轮提炼批次，请减少选材。')
  return batches
}
// Each level combines neighboring children, never unrelated files or speakers.
export function summaryUnits(rows:Evidence[],round:number):Evidence[][] {
  const units:Evidence[][]=[]
  const width=round===1?4:round===2?8:16
  for(const row of rows){
    const unit=units[units.length-1]
    const head=unit?.[0]
    const related=head && (head.source===row.source || (head[topic] && head[topic]===row[topic]))
    if(related && unit.length<width && row.kind===head.kind && row.dialogue===head.dialogue &&
      row.speaker===head.speaker && (row.kind!=='chat' || row.speaker!==undefined)){
      unit.push(row)
    }else units.push([row])
  }
  return units
}

export function summaryPayload(units:Evidence[][]){
  return units.map(unit=>{
    const row=unit[0]
    return {
      key:row.key,group:row[topic]??row.source,type:row.speaker??row.kind,
      ...(row.dialogue?{chat:row.dialogue}:{}),
      ...(unit.length===1?{text:row.text}:{items:unit.map(item=>item.text)}),
    }
  })
}

type ValidationReason =
  | 'invalid_json' | 'not_array' | 'unit_count' | 'missing_key' | 'duplicate_key' | 'unknown_key'
  | 'unexpected_points' | 'empty_text' | 'missing_points' | 'point_count'
  | 'missing_refs' | 'ref_type' | 'ref_range' | 'ref_duplicate' | 'ref_order' | 'incomplete_coverage'

// Only local categories, positions and counts may cross the diagnostic boundary.
export class ReviewFormatError extends ReviewRunError {
  constructor(readonly reason:ValidationReason,readonly unitIndex?:number,readonly pointIndex?:number,
    readonly expectedCount?:number,readonly actualCount?:number){
    super(['invalid_json','not_array','unit_count'].includes(reason)
      ? '提炼未返回每项材料的证据，已停止，不会生成缺漏的回顾。'
      : '提炼材料编号缺失、重复或跨组，请减少材料后重试。')
  }
}

// Resolve point references only against the local unit. No provider-supplied
// source, speaker, or session field is copied into the next level.
export function parseCards(value:string, units:Evidence[][]): Evidence[] {
  let cards:unknown
  try {cards=JSON.parse(value.trim().replace(/^```(?:json)?\s*/i,'').replace(/\s*```$/,''))} catch {throw new ReviewFormatError('invalid_json')}
  if(!Array.isArray(cards))throw new ReviewFormatError('not_array')
  const expectedKeys=new Set(units.map(unit=>unit[0].key))
  const byKey=new Map<string,Record<string,unknown>>()
  for(const [index,card] of cards.entries()){
    if(typeof card?.key!=='string'||!card.key)throw new ReviewFormatError('missing_key',index+1)
    if(!expectedKeys.has(card.key))throw new ReviewFormatError('unknown_key',index+1)
    if(byKey.has(card.key))throw new ReviewFormatError('duplicate_key',index+1)
    byKey.set(card.key,card)
  }
  if(cards.length!==units.length)throw new ReviewFormatError('unit_count',undefined,undefined,units.length,cards.length)
  return units.flatMap((unit,index)=>{
    const head=unit[0],card=byKey.get(head.key)!
    const fail=(reason:ValidationReason,point?:number,expected?:number,actual?:number)=>
      new ReviewFormatError(reason,index+1,point,expected,actual)
    if(unit.length===1){
      if(card.points!==undefined)throw fail('unexpected_points')
      if(typeof card.text!=='string'||!card.text.trim())throw fail('empty_text')
      return [{...head,text:card.text,[covered]:[head.key]}]
    }
    if(!Array.isArray(card.points))throw fail('missing_points')
    if(!card.points.length||card.points.length>unit.length)throw fail('point_count',undefined,unit.length,card.points.length)
    const seen=new Set<number>()
    const result:Evidence[]=[]
    for(const point of card.points){
      const position=result.length+1
      if(!Array.isArray(point?.refs)||!point.refs.length)throw fail('missing_refs',position)
      if(typeof point.text!=='string'||!point.text.trim())throw fail('empty_text',position)
      const sources=new Set<string>()
      let previous=0
      for(const ref of point.refs){
        if(!Number.isSafeInteger(ref))throw fail('ref_type',position)
        if(ref<1||ref>unit.length)throw fail('ref_range',position)
        if(ref===previous)throw fail('ref_duplicate',position)
        if(ref<previous)throw fail('ref_order',position)
        previous=ref
        seen.add(ref)
        const child=unit[ref-1]
        for(const id of child[origins]??[child.source])sources.add(id)
      }
      const first=unit[point.refs[0]-1]
      result.push({...first,key:head.key+'.p'+(result.length+1),text:point.text,
        [origins]:[...sources],[covered]:unit.map(row=>row.key)})
    }
    if(seen.size!==unit.length)throw fail('incomplete_coverage',undefined,unit.length,seen.size)
    return result
  })
}
