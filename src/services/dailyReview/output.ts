import {ReviewRunError} from './errors'
import {remark} from 'remark'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import type {LedgerEntry} from './context'

const parser=remark().use(remarkGfm,{singleTilde:false}).use(remarkMath)
interface Node {type:string; value?:string;lang?:string|null;children?:Node[];position?:{start:{offset?:number};end:{offset?:number}}}
// Only elementary flowcharts, without directives, interactions, HTML or assets.
const nodeId='[A-Za-z][A-Za-z0-9_]{0,20}(?:\\[[\\p{L}\\p{N} _，、]{1,32}\\])?'
const edge=new RegExp('^'+nodeId+'(?:\\s*-->\\s*'+nodeId+')?$', 'u')
function safeDiagram(value:string) {
  const lines=value.trim().split(/\r?\n/).map(s=>s.trim()).filter(Boolean)
  return value.length<=2400 && lines.length>=2 && lines.length<=32 && /^(?:flowchart|graph) (?:TD|TB|LR|RL|BT)$/.test(lines[0])
    && lines.slice(1).every(s=>edge.test(s)&& !/^(?:click|style|class|subgraph|linkStyle|end)\b/i.test(s))
}
function safePass(raw:string) {
  const edits:{from:number;to:number;text:string}[]=[]
  const passive=new Set(['','text','txt','plaintext','python','py','js','javascript','ts','typescript','rust','c','cpp','css','json','sql','bash','sh','yaml','toml','java','kotlin','swift','go','diff'])
  function visit(n:Node) {
    let replacement:string|undefined
    if(['link','linkReference','definition','image','imageReference','html'].includes(n.type)) replacement='（外部内容已禁用）'
    const language=(n.lang||'').toLowerCase()
    // Exact allowlist (including casing-normalized checks): an alias such as
    // "echarts.extra" must not reach a renderer which extracts only the prefix.
    if(n.type==='code' && language==='mermaid' && !safeDiagram(n.value||'')) replacement='（不受支持的流程图已省略）'
    if(n.type==='code' && language!=='mermaid' && language!=='math' && !passive.has(language))replacement='（不受支持的嵌入块已省略）'
    if((n.type==='math'||n.type==='inlineMath'||n.type==='code'&&language==='math')&& /\\(?:href|url|includegraphics|html(?:Class|Style|Id|Data)|require|def|gdef|newcommand|renewcommand|csname|catcode)\b/i.test(n.value||''))replacement='（不受支持的公式已省略）'
    if(replacement!==undefined && typeof n.position?.start.offset==='number' && typeof n.position.end.offset==='number') {
      edits.push({from:n.position.start.offset,to:n.position.end.offset,text:replacement})
      return
    }
    n.children?.forEach(visit)
  }
  visit(parser.parse(raw))
  if (!edits.length)return raw
  let out='',i=0
  for (const e of edits){out+=raw.slice(i,e.from)+e.text;i=e.to}
  return out+raw.slice(i)
}
export function inertMarkdown(raw:string):string {
  const stripped=raw.replace(/\r\n?/g,'\n').replace(/[\p{Cc}\p{Cf}]/gu,c=>c==='\n'||c==='\t'?c:'')
  // Use the actual Markdown parser at every publication, including incomplete streams.
  // Reparse a modified source to guard against neighboring fragments becoming new syntax.
  let value=stripped
  for(let pass=0;pass<3;pass++){const next=safePass(value);if(value===next)return value;value=next}
  return '（不安全的标记已暂时隐藏）'
}
// The local ledger is the authority for source identifiers. Work on visible
// prose, crossing inline emphasis, but do not reinterpret math or code as citations.
const citationBlock = new Set(['paragraph','heading','tableCell'])
const literalBlock = new Set(['code','inlineCode','math','inlineMath'])
function visibleProse(node:Node):string {
  if(literalBlock.has(node.type))return ' '
  if(node.type==='text')return node.value||''
  if(node.type==='break')return '\n'
  return (node.children||[]).map(visibleProse).join('')
}
function scanCitations(clean:string,ledger:LedgerEntry[]) {
  const allowed=new Set(ledger.map(item=>item.source))
  const rejected:{from:number;to:number}[]=[]
  let cited=false, invalid=false
  function visit(node:Node,supporting=true) {
    if(literalBlock.has(node.type))return
    if(citationBlock.has(node.type)) {
      const ids=[...visibleProse(node).matchAll(/\[(S\d+)\]/gi)].map(hit=>hit[1].toUpperCase())
      if(ids.some(id=>!allowed.has(id))) {
        invalid=true
        const from=node.position?.start.offset,to=node.position?.end.offset
        if(typeof from==='number' && typeof to==='number')rejected.push({from,to})
      } else if(supporting && ids.length)cited=true
      return
    }
    const qualifies=supporting && node.type!=='blockquote' && node.type!=='footnoteDefinition'
    node.children?.forEach(child=>visit(child,qualifies))
  }
  const tree=parser.parse(clean)
  visit(tree)
  return {tree,cited,invalid,rejected}
}
/** Protect the visible partial before it becomes a local document or preview. */
export function prepareReviewDraft(raw:string,ledger:LedgerEntry[]):string {
  const clean=inertMarkdown(raw)
  const {invalid,rejected}=scanCitations(clean,ledger)
  if(!invalid)return clean
  if(!rejected.length)return '（尚有未确认的资料引用）'
  let offset=0,result=''
  for(const {from,to} of rejected) {
    result+=clean.slice(offset,from)+'（含未确认的资料引用）'
    offset=to
  }
  return inertMarkdown(result+clean.slice(offset))
}
export function verifyReview(raw:string,ledger:LedgerEntry[]) {
  const {tree,cited,invalid}=scanCitations(inertMarkdown(raw),ledger)
  if(invalid)throw new ReviewRunError('回顾包含未选择的来源编号，草稿尚未通过校验，请重试。')
  if(!cited)throw new ReviewRunError('没有可核对的来源引用，草稿尚未通过校验，请重试。')
  const q=new Set<string>(), a=new Set<string>()
  let answers=false
  function visit(node:Node) {
    if(literalBlock.has(node.type)||['blockquote','footnoteDefinition','table'].includes(node.type))return
    const text=visibleProse(node)
    if(node.type==='heading' && /^(?:[一二三四五六七八九十\d]+[、.．：:]\s*)?(?:参考答案|答案解析|答案与解析|答案)(?:$|[（(\s])/.test(text.trim()))answers=true
    if(node.type==='paragraph'||node.type==='heading') {
      for(const line of text.split('\n')) {
        const hit=/^\s*Q(\d+)(?=[\s、：:.)）、.，？！?？。]|\b)[\s、：:.)）、.，]*\S/i.exec(line)
        if(hit)(answers?a:q).add(hit[1])
      }
      return
    }
    node.children?.forEach(visit)
  }
  visit(tree)
  if(!answers||!q.size||q.size!==a.size||[...q].some(k=>!a.has(k)))throw new ReviewRunError('主动回忆题与答案编号没有对应，草稿尚未通过校验，请重试。')
}
export function formatSources(ledger:LedgerEntry[]) {
  const bySource=new Map<string,Set<string>>()
  for(const row of ledger){
    if(!bySource.has(row.source))bySource.set(row.source,new Set())
    // Labels are inert literal text, not model/user-controlled Markdown.
    const title=row.title.replace(/[^\p{L}\p{N} _，、.（）()·-]/gu,' ').replace(/\s+/g,' ').trim()
    bySource.get(row.source)!.add(title||'已选材料')
  }
  return inertMarkdown('\n\n## 资料来源\n\n'+Array.from(bySource,([key,titles])=>'- '+key+'：'+Array.from(titles).join('；')).join('\n')+'\n')
}
