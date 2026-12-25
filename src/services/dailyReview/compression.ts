import {origins,topic,size,splitEvidence,type Evidence,type LedgerEntry} from './context'
import {ReviewRunError} from './errors'
import type {Category} from './prompt'

export function categoryOf(row:Evidence):Category {
  if(['dialogue','chat','message','user','assistant'].includes(row.kind))return 'dialogue'
  if(['reading','artifact','mark','annotation','highlight'].includes(row.kind))return 'reading'
  return 'document'
}

export function summaryInput(rows:Evidence[]){
  return rows.map(row=>({
    type:row.speaker??row.kind,text:row.text,
    ...(row.dialogue?{chat:row.dialogue,order:row.order}:{}),
    ...(row[topic]?{group:row[topic]}:{}),
  }))
}

export function sourceIds(rows:Evidence[]){
  return [...new Set(rows.flatMap(row=>row[origins]??[row.source]))]
}

export function aggregate(rows:Evidence[],text:string):Evidence {
  const first=rows[0]
  return {key:first.key,source:first.source,kind:categoryOf(first),text,[origins]:sourceIds(rows)}
}

export function planGroups(rows:Evidence[],max:number,limit:number,forced:boolean){
  const batches:Evidence[][]=[], preserved:Evidence[]=[]
  for(const category of ['document','dialogue','reading'] as const){
    const group=rows.filter(row=>categoryOf(row)===category)
    if(!group.length)continue
    if(!forced && category==='reading' && size(group)<=Math.min(768,limit*.15)){
      preserved.push(...group)
      continue
    }
    batches.push(...splitEvidence(group,max))
  }
  if(batches.length>48)throw new ReviewRunError(import.meta.env.DEV?'材料分组过多，请缩小范围。':'','本次选材需要超过 48 个首轮提炼批次，请减少选材。')
  return {batches,preserved}
}

// The final S numbers identify groups. Original labels never enter a model request.
export function groupLedger(groups:Evidence[],ledger:LedgerEntry[]):LedgerEntry[]{
  const labels=new Map<string,string[]>()
  for(const {source,title} of ledger){
    const entries=labels.get(source)??[]
    entries.push(title)
    labels.set(source,entries)
  }
  const covered=new Set<string>()
  const result=groups.flatMap((row,i)=>sourceIds([row]).flatMap(id=>{
    const entries=labels.get(id)
    if(!entries)throw new ReviewRunError(import.meta.env.DEV?'摘要包含未知材料来源。':'')
    covered.add(id)
    return entries.map(title=>({source:'S'+(i+1),title:'原资料 '+id.slice(1)+' · '+title}))
  }))
  if(covered.size!==labels.size)throw new ReviewRunError(import.meta.env.DEV?'摘要缺少材料来源。':'')
  return result
}

export interface SummaryNode {row:Evidence; level:number; stalled?:boolean}

// Prefer fresh, related summaries. Keep short personal notes until other choices run out.
export function nextReduction(nodes:SummaryNode[],fits:(rows:Evidence[])=>boolean){
  const candidates=nodes.filter(n=>!n.stalled && n.level<3)
  const priority=(n:SummaryNode)=>n.level+(categoryOf(n.row)==='reading'?4:0)
  candidates.sort((a,b)=>priority(a)-priority(b)||size(b.row)-size(a.row))
  for(const first of candidates){
    const second=candidates.find(other=>other!==first && other.level===first.level &&
      categoryOf(other.row)===categoryOf(first.row) && fits([first.row,other.row]))
    if(second)return nodes.filter(n=>n===first||n===second)
    if(fits([first.row]))return [first]
  }
  return []
}

// A small miss after compaction may borrow from the output reservation.
// Preflight and supplement admission still use the original limit.
export function compactedLimit(limit:number,reserve:number){
  return limit+Math.min(256,Math.floor(reserve*.05))
}

export function lowCompressionGain(before:number,saved:number){
  return saved<Math.max(32,Math.ceil(before*.1))
}

// Only credit text that will actually appear in the request. Completion
// usage may include reasoning, so never subtract an excess from another row.
export function summaryCredit(estimated:number,reported?:number){
  if(typeof reported!=='number'||!Number.isSafeInteger(reported)||reported<estimated/2)return 0
  return Math.max(0,Math.floor((estimated-reported)/2))
}

// A continuation repeats the exact original prompt plus new messages.
// Keep the full local cost of the added messages and a quarter of any
// observed overestimate. Account for a larger server count in full.
export function promptCredit(estimated:number,reported?:number){
  if(typeof reported!=='number'||!Number.isSafeInteger(reported)||reported<estimated*.75)return 0
  const difference=estimated-reported
  return difference>0?Math.floor(difference*.75):difference
}
