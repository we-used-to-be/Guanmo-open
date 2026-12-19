import {ReviewRunError} from './errors'
import {estimateModelTokens} from '../ai/contextBudget'
export interface ReviewMaterial {
  id: string; title: string; kind: string; text: string; sourceMessageId?: string; sourceLabel?:string; createdAt?:number; sessionId?:string; speaker?:"user"|"assistant"
}
export interface Evidence {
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
  const chatInfo=new Map<string,{dialogue?:string;speaker?:"user"|"assistant";order?:number}>()
  for(const m of [...inputs].sort((a,b)=>(a.createdAt??0)-(b.createdAt??0))){
    if(m.kind!=="chat" || !m.sessionId || !m.sourceMessageId)continue
    if(!dialogueIds.has(m.sessionId))dialogueIds.set(m.sessionId,"C"+(dialogueIds.size+1))
    const order=(dialogueOrder.get(m.sessionId)||0)+1;dialogueOrder.set(m.sessionId,order)
    chatInfo.set(m.sourceMessageId,{dialogue:dialogueIds.get(m.sessionId),order,speaker:m.speaker==="user"||m.speaker==="assistant"?m.speaker:undefined})
  }
  let chars = 0
  for (const m of inputs) {
    if (!m.id || keys.has(m.id)) throw new ReviewRunError('材料编号缺失或重复，请重新选择。')
    keys.add(m.id)
    const text = m.text.trim()
    if (!text) continue
    if ((chars += text.length) > MAX_INPUT_CHARS) throw new ReviewRunError('所选材料超过单次本地处理上限（400万字符），请分次生成；尚未发送。')
    // Never collapse unrelated follow-up questions or similar-but-not-identical notes.
    const group = m.sourceMessageId || (m.kind === 'chat' || m.kind === 'message' ? m.id : '')
    const key = group ? JSON.stringify([group,text]) : ''
    const source = (key && seen.get(key)) || 'S'+(rows.length+1)
    const title = m.title.split(/[/\\]/).pop()?.replace(/[\r\n\t]/g,' ').trim().slice(0,160) || '已选材料'
    const origin=m.sourceLabel?.split(/[/\\]/).pop()?.replace(/[\r\n\t]/g," ").trim().slice(0,100)
    ledger.push({source,title:origin && origin!==title ? title+" · "+origin : title})
    if (key && seen.has(key)) {
      if(m.kind==="chat"){const matched=rows.find(r=>r.source===source);if(matched)Object.assign(matched,chatInfo.get(m.sourceMessageId||m.id),{kind:"chat"})}
      continue
    }
    if (key) seen.set(key,source)
    const evidenceMeta=m.kind==="chat"?chatInfo.get(m.sourceMessageId||m.id):undefined
    rows.push({...evidenceMeta,key:source,source,kind:/^(chat|message|document|chapter|artifact|mark|annotation|highlight|external|paste|file|assistant|user)$/.test(m.kind)?m.kind:'material',text})
  }
  if (!rows.length) throw new ReviewRunError('还没有可用的学习材料。')
  return {rows, ledger}
}
// Partition on Unicode code points. Tests verify that concatenation reproduces each input.
export function splitEvidence(rows:Evidence[], max:number):Evidence[][] {
  if (max < 200) throw new ReviewRunError('可用上下文太小，请换用更大窗口或减少补充要求。')
  const batches:Evidence[][] = []
  let batch:Evidence[] = [], cost = 8
  for (const row of rows) {
    const raw = Array.from(row.text)
    let offset=0, seq=0
    while (offset<raw.length) {
      const key=row.key+'.'+(++seq)
      let lo=1, hi=Math.min(raw.length-offset,max*4), best=0
      while (lo<=hi) {
        const n=Math.floor((lo+hi)/2)
        if (size({...row,key,text:raw.slice(offset,offset+n).join('')})+8<=max) {best=n; lo=n+1} else hi=n-1
      }
      if (!best) throw new ReviewRunError('单个证据片段无法纳入当前上下文。')
      const piece={...row,key,text:raw.slice(offset,offset+best).join('')};offset+=best
      const added=size(piece)+3
      if (batch.length && cost+added>max) {batches.push(batch);batch=[];cost=8}
      batch.push(piece);cost+=added
      if (batches.length>48) throw new ReviewRunError('所选材料需要超过48次提炼，请缩小范围；未静默截断。')
    }
  }
  if (batch.length) batches.push(batch)
  if (batches.length>48) throw new ReviewRunError('材料分组过多，请缩小范围。')
  return batches
}
export function parseCards(value:string, batch:Evidence[]): Evidence[] {
  let cards:unknown
  try {cards=JSON.parse(value.trim().replace(/^\x60\x60\x60(?:json)?\s*/i,'').replace(/\s*\x60\x60\x60$/,''))} catch { /* invalid */ }
  if (!Array.isArray(cards) || cards.length!==batch.length) throw new ReviewRunError('提炼未返回每项材料的证据，已停止，不会生成缺漏的回顾。')
  return batch.map(row=>{
    const hits=cards.filter(c=>c && c.key===row.key && typeof c.text==='string' && c.text.trim())
    if (hits.length!==1) throw new ReviewRunError('提炼材料编号缺失或重复，请减少材料后重试。')
    return {...row,text:hits[0].text}
  })
}
