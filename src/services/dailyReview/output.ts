import {ReviewRunError} from './errors'
import {remark} from 'remark'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import type {LedgerEntry} from './context'

const parser=remark().use(remarkGfm,{singleTilde:false}).use(remarkMath)
interface Node {type:string;depth?:number; value?:string;lang?:string|null;children?:Node[];position?:{start:{offset?:number};end:{offset?:number}}}
// Only elementary flowcharts, without directives, interactions, HTML or assets.
const nodeId='[A-Za-z][A-Za-z0-9_]{0,20}(?:\\[[\\p{L}\\p{N} _，、]{1,32}\\])?'
const edge=new RegExp('^'+nodeId+'(?:\\s*-->\\s*'+nodeId+')?$', 'u')
function safeDiagram(value:string) {
  const lines=value.trim().split(/\r?\n/).map(s=>s.trim()).filter(Boolean)
  return value.length<=2400 && lines.length>=2 && lines.length<=32 && /^(?:flowchart|graph) (?:TD|TB|LR|RL|BT)$/.test(lines[0])
    && lines.slice(1).every(s=>edge.test(s)&& !/^(?:click|style|class|subgraph|linkStyle|end)\b/i.test(s))
}
// Decode only a complete, bounded XML drawing. Rebuild from geometry and
// text, never insert the provider's HTML or permit external references.
const shapes=new Set('svg g rect circle ellipse line polyline polygon path text tspan title desc'.split(' '))
const attributes=new Set(('viewBox width height x y x1 x2 y1 y2 cx cy r rx ry d points fill stroke stroke-width '+
  'stroke-dasharray stroke-linecap stroke-linejoin text-anchor font-size font-weight dominant-baseline opacity transform').split(' '))
function staticSvg(source:string):string|undefined {
  if(source.length>16000 || !/^<svg[\s>]/.test(source.trim()) || /<(!|\?)|\b(?:url|var)\s*\(/i.test(source))return
  const root=new DOMParser().parseFromString(source,'image/svg+xml').documentElement
  if(root.tagName!=='svg'||root.querySelectorAll('*').length>200)return
  function draw(el:Element,depth:number):string {
    if(depth>12||!shapes.has(el.tagName)||depth && el.tagName==='svg')throw new Error()
    let out='<'+el.tagName
    for(const attr of Array.from(el.attributes)){
      if(attr.name==='xmlns' && !depth && attr.value==='http://www.w3.org/2000/svg')continue
      if(!attributes.has(attr.name)||!/^[a-zA-Z0-9.,%# +()-]+$/.test(attr.value)||/url\s*\(|var\s*\(/i.test(attr.value))throw new Error()
      if(!depth && attr.name==='width')continue
      out+=' '+attr.name+'="'+attr.value+'"'
    }
    out+=depth?'>':' width="100%">'
    for(const child of Array.from(el.childNodes)){
      if(child.nodeType===1)out+=draw(child as Element,depth+1)
      else if(child.nodeType===3)out+=(child.textContent||'').replace(/\s+/g,' ').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')
      else throw new Error()
    }
    return out+'</'+el.tagName+'>'
  }
  try{return draw(root,0)}catch{return}
}

function asChartRecord(value:unknown):Record<string,unknown>|undefined {
  if(value && typeof value==='object' && !Array.isArray(value))return value as Record<string,unknown>
}
function chartCaption(value:unknown):string|undefined {
  const text=typeof value==='string'?value.trim():chartNumber(value)?String(value):''
  return text && text.length<=80 && /^[\p{L}\p{M}\p{N} .,+%()（）·、，—–_°-]+$/u.test(text)?text:undefined
}
function chartNumber(value:unknown):value is number {
  return typeof value==='number' && Number.isFinite(value) && Math.abs(value)<=1e15
}

// Scalar line/bar data can describe one category dimension and one numeric
// dimension only. Omit shapes we cannot represent rather than changing units,
// scale or axis direction. As with the rest of the chart, reconstruct from data.
function chartAxes(rawX:unknown,rawY:unknown,count:number,positive:boolean) {
  const x=rawX===undefined?{}:asChartRecord(rawX), y=rawY===undefined?{}:asChartRecord(rawY)
  if(!x || !y)return
  const axisType=(axis:Record<string,unknown>)=>axis.type===undefined && axis.data!==undefined?'category':axis.type
  const xt=axisType(x),yt=axisType(y)
  const horizontal=yt==='category'
  const cat=horizontal?y:x, num=horizontal?x:y
  const catType=horizontal?yt:xt, numType=horizontal?xt:yt
  if((catType!==undefined && catType!=='category') ||
     (numType!==undefined && numType!=='value' && numType!=='log') || num.data!==undefined)return
  const log=numType==='log'
  if(log && !positive)return
  const labels=cat.data===undefined?Array.from({length:count},(_,i)=>String(i+1)):cat.data
  if(!Array.isArray(labels) || labels.length<count || labels.length>80)return
  const categories=labels.map(chartCaption)
  if(categories.some(label=>label===undefined))return
  for(const axis of [cat,num]){
    if(axis.inverse!==undefined && typeof axis.inverse!=='boolean')return
    // Breaks remove ranges; their geometry is not supported by our subset.
    if(axis.breaks!==undefined)return
  }
  if(cat.min!==undefined || cat.max!==undefined || cat.logBase!==undefined)return
  const {min,max,logBase,scale}=num
  if(min!==undefined && (!chartNumber(min) || (log && min<=0)))return
  if(max!==undefined && (!chartNumber(max) || (log && max<=0)))return
  if(typeof min==='number' && typeof max==='number' && min>=max)return
  // Bases very close to 1 may require excessive ticks. Keep the common bounded
  // range; never silently replace an unsupported base with the ECharts default.
  if(logBase!==undefined && (!log || !chartNumber(logBase) || logBase<2 || logBase>1000))return
  if(scale!==undefined && (log || typeof scale!=='boolean'))return
  const labelProps=(axis:Record<string,unknown>)=>{
    const name=chartCaption(axis.name)
    return {...(name?{name}:{}),...(typeof axis.inverse==='boolean'?{inverse:axis.inverse}:{})}
  }
  const category={type:'category',data:categories,...labelProps(cat)}
  const numeric={type:log?'log':'value',...labelProps(num),
    ...(logBase!==undefined?{logBase}:{}),...(min!==undefined?{min}:{}),...(max!==undefined?{max}:{}),
    ...(scale!==undefined?{scale}:{})}
  return {xAxis:horizontal?numeric:category,yAxis:horizontal?category:numeric}
}

// AI charts are data, not renderer options. No untrusted object or style
// subtree is forwarded. Hand-authored Markdown still uses the regular parser.
function staticChart(source:string):string|undefined {
  if(source.length>16000)return
  let input:Record<string,unknown>|undefined
  try{input=asChartRecord(JSON.parse(source))}catch{return}
  if(!input)return
  const inputSeries=Array.isArray(input.series)?input.series:[input.series]
  if(!inputSeries.length || inputSeries.length>6)return
  type Series={type:'line'|'bar';data:number[];name?:string}
    | {type:'pie';data:{name:string;value:number}[];name?:string}
  const series:Series[]=[]
  let cartesianCount=0
  for(const raw of inputSeries){
    const item=asChartRecord(raw)
    if(!item || !Array.isArray(item.data) || !item.data.length || item.data.length>80)return
    const name=chartCaption(item.name)
    const optionalName=name?{name}:{}
    if(item.type==='line'||item.type==='bar'){
      const data=item.data.map(point=>asChartRecord(point)?.value??point)
      if(!data.every(chartNumber))return
      cartesianCount=Math.max(cartesianCount,item.data.length)
      series.push({type:item.type,data,...optionalName})
    }else if(item.type==='pie'){
      const points:{name:string;value:number}[]=[]
      for(const [index,rawPoint] of item.data.entries()){
        const point=asChartRecord(rawPoint)
        const label=point?chartCaption(point.name):String(index+1)
        const value=point?point.value:rawPoint
        if(!label || !chartNumber(value) || value<0)return
        points.push({name:label,value})
      }
      series.push({type:'pie',data:points,...optionalName})
    }else{return}
  }
  const title=chartCaption(asChartRecord(input.title)?.text)
  let axes:Record<string,unknown>={}
  if(cartesianCount){
    const result=chartAxes(input.xAxis,input.yAxis,cartesianCount,series.every(s=>s.type==='pie'||s.data.every(v=>v>0)))
    if(!result)return
    axes=result
  }
  const chart=JSON.stringify({...(title?{title:{text:title}}:{}),...axes,series})
  if(chart.length<=16000)return chart
}
function safePass(raw:string) {
  const edits:{from:number;to:number;text:string}[]=[]
  const passive=new Set(['','text','txt','plaintext','python','py','js','javascript','ts','typescript','rust','c','cpp','css','json','sql','bash','sh','yaml','toml','java','kotlin','swift','go','diff'])
  function visit(n:Node,topLevel=false) {
    let replacement:string|undefined
    if(['link','linkReference','definition','image','imageReference','html'].includes(n.type)) replacement='（外部内容已禁用）'
    const language=(n.lang||'').toLowerCase()
    // Exact allowlist (including casing-normalized checks): an alias such as
    // "echarts.extra" must not reach a renderer which extracts only the prefix.
    if(n.type==='code' && language==='mermaid' && !safeDiagram(n.value||'')) replacement='（不受支持的流程图已省略）'
    if(n.type==='code' && language==='echarts'){
      const source=n.value||''
      const chart=topLevel?staticChart(source):undefined
      if(!chart)replacement='（不受支持的图表已省略）'
      else if(chart!==source || n.lang!=='echarts')replacement='```echarts\n'+chart+'\n```'
    }else if(n.type==='code' && language!=='mermaid' && language!=='math' && !passive.has(language)){
      if(language!=='svg' || !staticSvg(n.value||''))replacement='（不受支持的嵌入块已省略）'
    }
    if((n.type==='math'||n.type==='inlineMath'||n.type==='code'&&language==='math')&& /\\(?:href|url|includegraphics|html(?:Class|Style|Id|Data)|require|def|gdef|newcommand|renewcommand|csname|catcode)\b/i.test(n.value||''))replacement='（不受支持的公式已省略）'
    if(replacement!==undefined && typeof n.position?.start.offset==='number' && typeof n.position.end.offset==='number') {
      edits.push({from:n.position.start.offset,to:n.position.end.offset,text:replacement})
      return
    }
    n.children?.forEach(child=>visit(child))
  }
  parser.parse(raw).children.forEach(node=>visit(node,true))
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
  let invalid=false
  function visit(node:Node) {
    if(literalBlock.has(node.type))return
    if(citationBlock.has(node.type)) {
      const ids=[...visibleProse(node).matchAll(/\[(S\d+)\]/gi)].map(hit=>hit[1].toUpperCase())
      if(ids.some(id=>!allowed.has(id))) {
        invalid=true
        const from=node.position?.start.offset,to=node.position?.end.offset
        if(typeof from==='number' && typeof to==='number')rejected.push({from,to})
      }
      return
    }
    node.children?.forEach(visit)
  }
  const tree=parser.parse(clean)
  visit(tree)
  return {invalid,rejected}
}
type Edit={from:number;to:number;text:string}
function applyEdits(value:string,edits:Edit[]){
  const chunks:string[]=[]
  let end=0
  // Insertions before deletions at the same offset (last question before answers).
  for(const edit of edits.sort((a,b)=>a.from-b.from||a.to-b.to)){
    chunks.push(value.slice(end,edit.from),edit.text)
    end=edit.to
  }
  chunks.push(value.slice(end))
  return chunks.join('')
}

function withoutSources(clean:string):string{
  const tree=parser.parse(clean)
  const edits:Edit[]=[]
  let skipping=0
  function visit(node:Node){
    if(literalBlock.has(node.type))return
    if(node.type==='text' && node.position){
      const from=node.position.start.offset,to=node.position.end.offset
      if(from===undefined||to===undefined)return
      const raw=clean.slice(from,to)
      const text=raw.replace(/\[S\d+\]/gi,'')
      if(text!==raw)edits.push({from,to,text})
    }
    node.children?.forEach(visit)
  }
  for(const node of tree.children){
    if(node.type==='heading' && (!skipping || node.depth<=skipping)){
      const title=visibleProse(node).trim().replace(/^[一二三四五六七八九十\d]+[、.．：:]\s*/,'')
      if(node.depth===2 && /^迁移自测题?[：:]?$/.test(title)){
        skipping=0
        edits.push({from:node.position!.start.offset!,to:node.position!.end.offset!,text:'## 迁移应用'})
        continue
      }
      skipping=/^(?:相关文档|资料来源|参考资料|来源列表|参考文献|来源|明[日天](?:复习)?(?:行动|计划|行动计划))[：:]?$/.test(title)?node.depth:0
    }
    if(skipping && node.position)edits.push({from:node.position.start.offset!,to:node.position.end.offset!,text:''})
    else visit(node)
  }
  return inertMarkdown(applyEdits(clean,edits).trimEnd())
}

/** Protect the visible partial before it becomes a local document or preview. */
export function prepareReviewDraft(raw:string,ledger:LedgerEntry[]):string {
  const clean=inertMarkdown(raw)
  const {invalid,rejected}=scanCitations(clean,ledger)
  if(!invalid)return withoutSources(clean)
  if(!rejected.length)return '（尚有未确认的资料引用）'
  return withoutSources(applyEdits(clean,rejected.map(range=>({...range,text:'（含未确认的资料引用）'}))))
}

class ExerciseFormatError extends ReviewRunError {}
const mismatch=()=>new ExerciseFormatError(import.meta.env.DEV?'回顾题目与答案编号没有对应，草稿尚未通过校验，请重试。':'')
function isKnowledgeHeading(node:Node){
  return node.depth===2 &&
        /^(?:[一二三四五六七八九十\d]+[、.．：:]\s*)?核心(?:知识|考点)[：:]?$/.test(visibleProse(node).trim())
}

function presentBlocks(value:string){
  const edits:Edit[]=[]
  let knowledge=false
  for(const node of parser.parse(value).children){
    if(node.type==='heading' && node.depth<=2)knowledge=isKnowledgeHeading(node)
    if(node.type==='paragraph' && node.position){
      const from=node.position.start.offset!,to=node.position.end.offset!
      const raw=value.slice(from,to)
      // Split only top-level text. Keep inline math, emphasis, links and code intact.
      const plain=node.children.every(child=>child.type==='text')
      if(!raw.includes('\n') && (knowledge ? raw.length>=80 : plain && raw.length>150 && !/[$\\]/.test(raw))){
        let start=from
        for(const child of node.children){
          if(child.type!=='text'||!child.position)continue
          const at=child.position.start.offset!
          for(const hit of value.slice(at,child.position.end.offset).matchAll(/[。！？]/g)){
            const offset=at+hit.index!+1
            if(offset-start<(knowledge?24:65)||to-offset<(knowledge?12:20))continue
            if(!/[\p{L}\p{N}]/u.test(value[offset]))continue
            edits.push({from:offset,to:offset,text:'\n\n'})
            start=offset
          }
        }
      }
    }
    if(node.type==='code' && node.lang?.toLowerCase()==='svg' && node.position){
      edits.push({from:node.position.start.offset!,to:node.position.end.offset!,text:staticSvg(node.value)??'（图形已省略）'})
    }
  }
  return applyEdits(value,edits)
}

function foldedAnswer(answer:string){
  return '\n\n<details>\n<summary>展开查看参考答案</summary>\n\n'+inertMarkdown(answer)+'\n\n</details>\n\n'
}

// Match closing ** only for a bold Q label. Q1. **步骤：** starts a bold answer.
const questionPattern=/^(?:#{1,6}[ \t]+)?(\*\*)?Q(\d+)(?=[ \t、：:.)）、.，？！?？。*]|$)[ \t、：:.)）、.，]*(?:【[^】\r\n]{1,12}】(?=\*\*))?\1[ \t、：:.)）、.，]*/gim

// Only reject an unmistakable question-only body. Equations, tables, code
// and question-followed-by-an-explanation remain valid answer structures.
function questionOnlyBody(markdown:string):boolean {
  const question=(text:string)=>/^[^。！？?!\n]+[？?]$/.test(text.trim())
  function questionBlock(node:Node):boolean {
    if(node.type==='paragraph')return visibleProse(node).split('\n').filter(line=>line.trim()).every(question)
      && Boolean(visibleProse(node).trim())
    return (node.type==='list'||node.type==='listItem') && Boolean(node.children?.length)
      && node.children!.every(questionBlock)
  }
  const {children}=parser.parse(markdown)
  return children.length>0 && children.every(questionBlock)
}
function beginsWithQuestion(markdown:string):boolean {
  const first=parser.parse(markdown).children[0]
  if(first?.type!=='paragraph')return false
  const text=visibleProse(first).trim()
  return /^[^。！？?!\n]+[？?](?:\s|$)/.test(text)
}

// Recover unnumbered heading/answer pairs locally. Never invent an
// application scenario from a topic name or interpret a bare exercise as its solution.
function exerciseEdits(value:string,nodes:ReturnType<typeof parser.parse>['children']){
  const edits:Edit[]=[]
  for(let i=0;i<nodes.length;i++){
    const heading=nodes[i]
    if(heading.type!=='heading'||heading.depth!==2)continue
    const section=visibleProse(heading).trim().match(/^(?:[一二三四五六七八九十\d]+[、.．：:]\s*)?(主动回忆|迁移应用)题?[：:]?$/)
    if(!section)continue
    const application=section[1]==='迁移应用'
    let end=i+1,numbered=false
    const topics:number[]=[]
    for(;end<nodes.length;end++){
      const node=nodes[end]
      if(node.type==='heading' && node.depth<=2)break
      if(node.type==='heading' && node.depth===3)topics.push(end)
      if((node.type==='paragraph'||node.type==='heading') &&
        value.slice(node.position!.start.offset,node.position!.end.offset).match(questionPattern))numbered=true
    }
    if(numbered)continue
    if(end===i+1 || (application && topics[0]!==i+1))throw mismatch()
    if(topics[0]!==i+1)topics.unshift(i)
    topics.forEach((index,n)=>{
      const pos=nodes[index].position!
      const from=index===i?pos.end.offset!:pos.start.offset!
      const to=nodes[topics[n+1]??end]?.position?.start.offset??value.length
      const title=value.slice(pos.start.offset,pos.end.offset).replace(/^###\s+/,'').trim()
      const answer=value.slice(pos.end.offset,to).trim()
      if(!answer || questionOnlyBody(answer) || (application && !/[？?]$|^【(?:计算|分析|应用|辨析|综合)】/.test(title)))throw mismatch()
      const question=application?title:index===i?'今天学到的关键知识有哪些？':
        /[？?]$/.test(title)?title:/公式$/.test(title)?'如何写出「'+title+'」并解释各变量？':'如何解释「'+title+'」？'
      edits.push({from,to,text:'\n\n**'+(application?'应用 ':'回忆 ')+(n+1)+'** '+question+foldedAnswer(answer)})
    })
  }
  return edits
}

// Use top-level Markdown offsets so Q-like text in a formula, quote, table,
// diagram or code block never creates a question or terminates an answer.
function layoutExercises(raw:string,ledger:LedgerEntry[],partial:boolean):string {
  const clean=inertMarkdown(raw)
  if(scanCitations(clean,ledger).invalid)throw new ReviewRunError(import.meta.env.DEV?'回顾包含未选择的来源编号，草稿尚未通过校验，请重试。':'')
  const value=withoutSources(clean)
  const questions=new Map<string,{end:number;explicit:boolean}>(),answers=new Map<string,string>()
  const inlineRanges=new Map<string,{from:number;to:number}>()
  let knowledge=false
  let answerSection=false,sectionStart=-1,sectionEnd=value.length
  let pending:{id:string;body:number;inlineStart?:number}|undefined
  function finish(end:number){
    if(!pending)return
    const {id,body}=pending
    const content=value.slice(body,end).trim()
    if(!content || !content.replace(/[*_~\s]/g,''))throw mismatch()
    if(answerSection || pending.inlineStart!==undefined){
      if(pending.inlineStart!==undefined)inlineRanges.set(id,{from:pending.inlineStart,to:end})
      if(answers.has(id) || (questions.get(id)?.explicit && questionOnlyBody(content)))throw mismatch()
      answers.set(id,content)
    }else{
      if(questions.has(id))throw mismatch()
      questions.set(id,{end,explicit:beginsWithQuestion(content)})
    }
    pending=undefined
  }
  const nodes=parser.parse(value).children
  const edits=exerciseEdits(value,nodes)
  let current=0
  for(const node of nodes){
    if(!node.position)continue
    const from=node.position.start.offset!,to=node.position.end.offset!
    while(current<edits.length && edits[current].to<=from)current++
    if(current<edits.length && from>=edits[current].from)continue
    if(node.type==='heading'){
      finish(from)
      if(node.depth<=2)knowledge=isKnowledgeHeading(node)
      if(/^(?:[一二三四五六七八九十\d]+[、.．：:]\s*)?(?:参考答案|答案解析|答案与解析|答案)(?:[（(][^）)]*[）)])?[：:]?$/.test(visibleProse(node).trim())){
        if(sectionStart>=0)throw mismatch()
        answerSection=true
        sectionStart=from
        continue
      }
      if(answerSection && node.depth<=2){sectionEnd=from;answerSection=false}
    }
    if(knowledge)continue
    if(answerSection && node.type==='list' && node.ordered && !pending && !answers.size){
      for(const item of node.children){
        const rawItem=value.slice(item.position!.start.offset!,item.position!.end.offset!)
        const label=rawItem.match(/^(\d+)[.)]\s+/)
        if(!label)throw mismatch()
        const start=item.position!.start.offset!
        finish(start)
        pending={id:label[1],body:start+label[0].length}
      }
      continue
    }
    if(node.type!=='paragraph' && node.type!=='heading')continue
    const chunk=value.slice(from,to)
    const labels=[...chunk.matchAll(questionPattern)]
    if(!answerSection && node.type==='paragraph'){
      labels.push(...chunk.matchAll(/^(\*\*)?A(\d+)[.、：:)]?\1[.、：:)]?[ \t]+/gim))
      labels.sort((a,b)=>a.index!-b.index!)
    }
    for(const hit of labels){
      const start=from+hit.index!
      const inline=/^(?:\*\*)?A/i.test(hit[0])
      if(inline && (!pending || pending.inlineStart!==undefined || pending.id!==hit[2]))continue
      finish(start)
      pending={id:hit[2],body:start+hit[0].length,inlineStart:inline?start:undefined}
    }
  }
  finish(value.length)
  if(!edits.length&&!questions.size)throw mismatch()
  for(const id of answers.keys())if(!questions.has(id))throw mismatch()
  if(questions.size!==answers.size && (!partial || !answers.size)){
    if(answers.size)throw new ReviewRunError('部分题号缺少答案','部分题目未收到参考答案，已保留草稿。请重新生成。')
    throw mismatch()
  }
  if(sectionStart>=0)edits.push({from:sectionStart,to:sectionEnd,text:''})
  for(const [id,{end}] of questions){
    const answer=answers.get(id)
    const range=inlineRanges.get(id)??{from:end,to:end}
    edits.push({...range,text:answer?foldedAnswer(answer):'\n\n> 暂未收到本题参考答案。\n\n'})
  }
  return presentBlocks(applyEdits(value,edits).trim())
}

export function formatReview(raw:string,ledger:LedgerEntry[]):string {
  return layoutExercises(raw,ledger,false)
}

// Partial output may stop mid-answer. Never guess a pairing or discard unmatched text.
export function layoutReviewDraft(text:string,ledger:LedgerEntry[]):string {
  if(!/参考答案|^(?:\*\*)?A\d+[.、：:)]/im.test(text))return text
  try{return layoutExercises(text,ledger,true)}
  catch(error){
    if(error instanceof ExerciseFormatError)return text
    throw error
  }
}

// Formatting is optional for a document. Keep verification strict for callers
// that need paired exercises, and never recover a failed citation check here.
export function formatReviewDocument(raw:string,ledger:LedgerEntry[]):string {
  try{return formatReview(raw,ledger)}
  catch(error){
    if(!(error instanceof ExerciseFormatError))throw error
    const text=prepareReviewDraft(raw,ledger).trim()
    if(!text)throw new ReviewRunError('空回顾','没有收到回顾正文。请重新生成，或在 AI 设置中切换对话模型。')
    return presentBlocks(text)
  }
}

// Validate only newly generated documents. Legacy drafts and previews remain readable.
export function requireReviewKnowledge(markdown:string) {
  let inKnowledge=false
  let folded=false
  for(const node of parser.parse(markdown).children){
    if(node.type==='html'){
      if(node.value.startsWith('<details>'))folded=true
      if(node.value.includes('</details>'))folded=false
      continue
    }
    if(folded)continue
    if(node.type==='heading'){
      if(node.depth<=2)inKnowledge=isKnowledgeHeading(node)
      continue
    }
    if(!inKnowledge)continue
    const text=visibleProse(node).trim()
    if(/[\p{L}\p{N}]/u.test(text) && !text.match(questionPattern))return
  }
  throw new ReviewRunError('缺少核心知识正文','核心知识缺失或为空，已保留草稿。请重新生成。')
}

export function verifyReview(raw:string,ledger:LedgerEntry[]){
  formatReview(raw,ledger)
}
