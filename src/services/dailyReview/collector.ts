import { hasNote } from '@/services/database/markTime'
import {bindReviewDocument} from './documentLinks'
import { FileReadingHistory } from '@/services/fileReadingHistory'
import { getDatabase, isDatabaseReady } from '@/services/database/db'
import type { ReviewRange } from './date'
import { isDailyReviewDocument } from './marker'

export interface ReviewMaterial {
  id: string
  kind: 'chat'|'artifact'|'highlight'|'annotation'|'document'|'external'
  title: string
  text: string
  sessionId?: string
  sourceMessageId?: string
  parentMessageId?: string
  documentGroup?: string
  createdAt?: number
  speaker?: 'user'|'assistant'
  sourceLabel?: string
}
type Row = { id: string; stamp: number; title: string; body: string | null; session?: string; message?: string; role?: string; label?: string; proof?: string; parent?: string }
// Not a source label: this is private local proof for resolving the exact
// original mark at the next step. It does not survive spreading/serialization.
export type ReviewMarkProof = readonly [string,string,number,number,string,number,string,number,string,string,number]
const markProof = new WeakMap<ReviewMaterial, ReviewMarkProof>()
export function readReviewMarkProof(material: ReviewMaterial): ReviewMarkProof | undefined {
  return markProof.get(material)
}
export function bindReviewMarkProof(material: ReviewMaterial, raw: string): void {
  if ((material.kind !== 'highlight' && material.kind !== 'annotation') || raw.length > 32_768) return
  try {
    const values: unknown = JSON.parse(raw)
    if (!Array.isArray(values) || values.length !== 11) return
    if ([0,1,4,6,8,9].some(i => typeof values[i] !== 'string')
      || [2,3,5,7,10].some(i => !Number.isSafeInteger(values[i]) || values[i] < 0)
      || !values[0] || !values[1] || !values[4] || !values[6] || values[3] <= values[2]) return
    bindReviewDocument(material,values[1])
    markProof.set(material, Object.freeze([...values]) as unknown as ReviewMarkProof)
  } catch { /* no exact origin proof: supplementation must refuse this mark */ }
}
const ROWS = 32
const ITEM_CHARS = 256 * 1024
const MAX_CHARS = 3 * 1024 * 1024
const MAX_ROWS = 2000
const threshold = 100000000000
const millis = (field: string) => `CASE WHEN ${field} > ${threshold} THEN ${field} ELSE ${field}*1000 END`
const within = (field: string) => `(${millis(field)} >= $1 AND ${millis(field)} < $2)`
// Never send or even return metadata, context tags, tool outputs or a system message.
// Mirrors the conservative projection in database/persistence.ts, but without truncating text.
const looksInjected = (column: string) => `(instr(${column},'【上下文')>0 OR instr(${column},'【当前文档上下文】')>0)`
// Compute basename inside SQLite, so the raw path never returns to the renderer.
const basename = (field: string) => `json_extract('[' || replace(json_quote(replace(${field},char(92),'/')),'/','","') || ']','$[#-1]')`
const chat = `CASE WHEN metadata IS NULL THEN CASE WHEN NOT ${looksInjected('content')} THEN content END
 WHEN json_valid(metadata) THEN CASE WHEN json_type(metadata) <> 'object' THEN NULL
 WHEN json_type(metadata,'$.hidden') IS NOT NULL AND json_type(metadata,'$.hidden') <> 'false' THEN NULL
 WHEN json_type(metadata,'$.editConfirmation') IS NOT NULL OR json_type(metadata,'$.actionProposal') IS NOT NULL THEN NULL
 WHEN json_type(metadata,'$.displayContent') = 'text' AND NOT ${looksInjected("json_extract(metadata,'$.displayContent')")} THEN json_extract(metadata,'$.displayContent')
 WHEN json_type(metadata,'$.displayContent') IS NOT NULL OR json_type(metadata,'$.tags') IS NOT NULL OR ${looksInjected('content')} THEN NULL
 ELSE content END END`
const noteProof = `CASE WHEN length(document_path) <= 4096 AND length(document_id) <= 8192
 AND length(start_block_id) <= 512 AND length(end_block_id) <= 512
 AND length(context_before) <= 512 AND length(context_after) <= 512 THEN
 json_array(document_id,document_path,start_offset,end_offset,start_block_id,start_block_offset,end_block_id,end_block_offset,
 context_before,context_after, CASE WHEN updated_at > 0 AND updated_at < 1000000000000 THEN updated_at*1000 ELSE updated_at END)
 END AS proof`
// Keep the indexed creation and edit ranges separate. Group before pagination
// so a busy mark contributes one current body per selected learning day.
const noteActivity = `reading_marks JOIN (
  SELECT mark_id, MAX(activity_ms) AS activity_ms FROM (
    SELECT id AS mark_id, ${millis('note_created_at')} AS activity_ms FROM reading_marks
      WHERE ${within('note_created_at')}
    UNION ALL
    SELECT id, ${millis('created_at')} FROM reading_marks
      WHERE note_created_at IS NULL AND ${within('created_at')}
    UNION ALL
    SELECT mark_id, edited_at FROM reading_mark_events WHERE edited_at >= $1 AND edited_at < $2
  ) GROUP BY mark_id
) AS activity ON activity.mark_id = reading_marks.id`
const noteTitle = `CASE
  WHEN ${within('note_created_at')} THEN '新增批注'
  WHEN note_created_at IS NULL AND ${within('created_at')} THEN '批注（按标记日期）'
  ELSE '更新批注' END ||
  CASE WHEN EXISTS (SELECT 1 FROM reading_mark_events WHERE mark_id=reading_marks.id AND edited_at >= $2)
    THEN '（后来有修改，显示当前内容）' ELSE '' END`
const specs = [
  ['chat','chat_messages','created_at',chat,"'' AS title, session_id AS session,NULL AS message,role,NULL AS label,NULL AS proof,parent_id AS parent", "role IN ('user','assistant')"],
  ['artifact','reading_artifacts','created_at','content',`title,NULL AS session,source_message_id AS message,NULL AS role,${basename('COALESCE(source_file_name,source_file_path)')} AS label,NULL AS proof`,"status='active'"],
  ['highlight','reading_marks','created_at','quote',`'高亮' AS title,NULL AS session,NULL AS message,NULL AS role,${basename('document_path')} AS label,${noteProof}`,`NOT (${hasNote}) OR ${millis('note_created_at')} >= $2`],
  ['annotation',noteActivity,'activity_ms',"quote || char(10) || '批注：' || note",`${noteTitle} AS title,NULL AS session,NULL AS message,NULL AS role,${basename('document_path')} AS label,${noteProof}`,hasNote],
] as const
function check(signal?: AbortSignal) {
  if (signal?.aborted) throw new DOMException('已取消', 'AbortError')
}
export async function collectReviewMaterials(range: ReviewRange, signal?: AbortSignal): Promise<{materials:ReviewMaterial[]; warnings:string[]}> {
  check(signal)
  const materials: ReviewMaterial[] = [], warnings: string[] = []
  if (!Number.isSafeInteger(range.startMs) || !Number.isSafeInteger(range.endMs) || range.endMs <= range.startMs || range.endMs-range.startMs > 48*3600000) throw new Error('日期范围无效')
  if (!isDatabaseReady()) return { materials, warnings:['本地学习记录不可用；仍可手动添加资料。'] }
  const params = [range.startMs,range.endMs]
  const db = getDatabase()
  for (const [kind, table, field, projection, extra, where] of specs) {
    let total = 0
    let skipped = 0
    let reviewOutputs = 0
    for(let offset=0;offset<MAX_ROWS;offset+=ROWS) {
      check(signal)
      // Only mark rows include proof; it is immediately moved into a private WeakMap.
      // Bounded transfers; oversize input is never silently shortened.
      const sql = `SELECT id,stamp,title,session,message,role,label,proof,parent, CASE WHEN length(body) BETWEEN 1 AND ${ITEM_CHARS} THEN body END AS body FROM
        (SELECT id,${millis(field)} AS stamp,${extra}${kind === 'chat' ? '' : ',NULL AS parent'},${projection} AS body FROM ${table} WHERE (${where}) AND ${within(field)}
         ORDER BY stamp,id LIMIT ${Math.min(ROWS,MAX_ROWS-offset)} OFFSET ${offset}) ORDER BY stamp,id`
      let rows: Row[]
      try { rows = await db.select<Row>(sql,params) } catch { check(signal); warnings.push('部分本地记录未能读取：'+kind); break }
      check(signal)
      for(const row of rows) {
        if(row.body && isDailyReviewDocument(row.body)) { reviewOutputs++; continue }
        if(!row.body?.trim() || (kind==='chat' && (/^\[系统\]/.test(row.body) || /^(正在读取上下文|正在准备 AI 请求|正在生成最终回答)\.{3}$/.test(row.body))) || total+row.body.length > MAX_CHARS) { skipped++; continue }
        total+=row.body.length
        const chatTitle = row.role === 'user' ? '我的提问' : 'AI 回复'
        const material: ReviewMaterial = {id:kind+':'+row.id, kind,text:row.body,title:kind==='chat'?chatTitle:(row.title||'阅读成果'),createdAt:row.stamp,
          ...(row.label ? {sourceLabel:row.label}:{}),
          ...(kind==='chat'?{sessionId:row.session,sourceMessageId:row.id,parentMessageId:row.parent || undefined,speaker:row.role==='user'?'user' as const:'assistant' as const}:row.message?{sourceMessageId:row.message}:{})}
        if(typeof row.proof === 'string') bindReviewMarkProof(material, row.proof)
        materials.push(material)
      }
      if(rows.length<Math.min(ROWS,MAX_ROWS-offset)) break
      if(offset+ROWS>=MAX_ROWS || total>=MAX_CHARS) { warnings.push(kind+' 达到当日读取上限，未读取的材料可通过粘贴或导入补充。'); break }
    }
    if(reviewOutputs) warnings.push('已排除 '+reviewOutputs+' 条今日回顾输出，避免循环引用。')
    if(skipped) warnings.push(kind+' 有 '+skipped+' 条为空、超出大小限制或不能安全提取可见正文，未加入。')
  }
  materials.sort((a,b)=>(a.createdAt??0)-(b.createdAt??0)||a.id.localeCompare(b.id))
  return {materials,warnings}
}
type Recent = {path:string;name:string;lastOpened:number}
export function reviewDocumentPathKey(path: string): string {
  const forward = path.replace(/\\/g, '/')
  const local = forward.replace(/^\/\/\?\/UNC\//i, '//').replace(/^\/\/\?\/(?=[A-Za-z]:\/)/, '')
  return /^[A-Za-z]:\//.test(local) || /^\/\/[^/.?][^/]*\/[^/]/.test(local)
    ? local.toLowerCase() : path
}
export function recentReviewSuggestions(range:ReviewRange,recentFiles:readonly Recent[]): Recent[] {
  const merged = new Map<string, Recent>()
  for (const item of recentFiles) {
    const key = reviewDocumentPathKey(item.path)
    const previous = merged.get(key)
    if (!previous || item.lastOpened > previous.lastOpened) merged.set(key, item)
  }
  try {
    const positions = new FileReadingHistory(()=>window.localStorage)
    for(const item of positions.listRecentPaths()) {
      const key = reviewDocumentPathKey(item.path)
      const stored = merged.get(key)
      if(!stored || item.at>stored.lastOpened) merged.set(key, {path:stored?.path??item.path,name:stored?.name??item.path.split(/[\\/]/).pop()??'文档',lastOpened:item.at})
    }
  } catch { /* storage may be disabled */ }
  return [...merged.values()].sort((a,b)=>b.lastOpened-a.lastOpened).filter(x=>x.lastOpened>=range.startMs&&x.lastOpened<range.endMs&&/\.(?:md|markdown|mdown)$/i.test(x.path))
}
