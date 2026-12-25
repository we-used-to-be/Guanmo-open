import {render,waitFor,fireEvent} from '@testing-library/react'
import {describe,it,expect,vi} from 'vitest'
import {MarkdownPreview} from '@/components/editor/MarkdownPreview'
import {resolveMarkdownLink} from '@/services/markdownLinks'
import {formatReview,inertMarkdown} from '@/services/dailyReview/output'
import {runDailyReview,type ReviewRuntime} from '@/services/dailyReview/runner'
import {selectedReviewDocumentMaterials} from '@/services/dailyReview/sections'
import {bindReviewDocument,documentLinks} from '@/services/dailyReview/documentLinks'
import {groupLedger,aggregate} from '@/services/dailyReview/compression'
import {freezeMaterials} from '@/services/dailyReview/context'

const body=[
  '## 主动回忆','Q1. 加速比怎样计算？','## 核心知识','### 性能对比',
  '| 方法 | 周期 |\n| --- | --- |\n| 原始 | 6 |\n| 改进 | 3 |',
  '```svg\n<svg viewBox="0 0 160 36"><rect width="80" height="30" fill="#369"/><text x="95" y="20">周期</text></svg>\n```',
  '## 迁移自测','Q2. 快了多少？','## 明日行动','- [ ] 复算',
  '## 参考答案','Q1. 代入公式。','$$\nS=\\frac{T_1}{T_2}\n$$','Q2. 两倍。',
].join('\n\n')

it('folds bold typed labels and separates knowledge sentences around inline markup',()=>{
  const sentence='在每个窗口内**逐元素乘加**，再按步长移动到下一个位置。'
  const rule='数学卷积需要先旋转核 $180^\\circ$，再计算输出。'
  const raw=['## 一、主动回忆（先作答）','**Q1.【简答】** 何时翻核？','## 二、核心知识','### 卷积',
    sentence+rule+'每个窗口只计算一次，结果不能与未翻转的结果相加。','## 四、迁移应用','**Q2.【计算】** 如何计算？',
    '## 参考答案','**Q1.** 数学卷积。','**Q2.** **步骤：** 逐项乘加。'].join('\n\n')
  const text=formatReview(raw,[])
  expect(text.match(/<details>/g)).toHaveLength(2)
  expect(text.indexOf('数学卷积。')).toBeLessThan(text.indexOf('## 二'))
  expect(text).toContain(sentence+'\n\n'+rule)
  expect(text).toContain('**步骤：** 逐项乘加。')
  expect(text).not.toContain('## 参考答案')
})

describe('review rendering and local source boundary',()=>{
  it('folds topic notes independently of numbered transfer questions',async()=>{
    const raw=['## 主动回忆','### 时间公式','$$\nt=nT\n$$','### 有哪些条件？','- 等周期','- 无停顿',
      '## 核心知识','### 其他主题','保留讲解','## 来源列表','旧来源','## 迁移自测','Q1. 时间如何变化？',
      '## 五、明日行动','### 计划','再算一次','## 参考答案','Q1. 减半。'].join('\n\n')
    const result=formatReview(raw,[])
    expect(result).not.toMatch(/明日行动|再算一次|### 计划/)
    expect(result).toContain('如何写出「时间公式」')
    expect(result).toContain('有哪些条件？')
    expect(result).toContain('## 迁移应用')
    expect(result).not.toMatch(/迁移自测|旧来源/)
    const {container}=render(<MarkdownPreview content={result}/>)
    await waitFor(()=>expect(container.querySelectorAll('details')).toHaveLength(3))
    const [first,second,last]=container.querySelectorAll('details')
    expect(first.open).toBe(false)
    expect(first.querySelector('.katex')).toBeInTheDocument()
    expect(second.querySelectorAll('li')).toHaveLength(2)
    expect(second).not.toHaveTextContent('保留讲解')
    expect(container).toHaveTextContent('保留讲解')
    expect(last).toHaveTextContent('减半')
    expect(()=>formatReview(raw.replace(/### 时间公式[\s\S]*?## 核心知识/,'## 核心知识'),[])).toThrow(/编号/)
  })
  it('pairs short recall and worked application answers by ID across sections',()=>{
    const raw=['## 主动回忆','Q1. 【简答】周期是什么？','Q2. 【判断】周期越短总耗时一定越少。',
      '## 核心知识','周期与次数','## 疑难纠错','注意次数变化','## 迁移应用',
      'Q3. 【计算】周期减半、次数增至三倍，耗时如何变化？','## 参考答案',
      'Q3. 先求比例。','$$\n3\\times 0.5=1.5\n$$','- 耗时增加一半','- 不能忽略次数',
      'Q1. 单次所需时间。','Q2. 错，还取决于次数。','## 相关文档','伪造链接'].join('\n\n')
    const result=formatReview(raw,[])
    const blocks=[...result.matchAll(/<details>([\s\S]*?)<\/details>/g)].map(m=>m[1])
    expect(blocks).toHaveLength(3)
    expect(blocks[0]).toContain('单次所需时间')
    expect(blocks[1]).toContain('错，还取决于次数')
    expect(blocks[2]).toContain('3\\times 0.5')
    expect(blocks[2]).toContain('不能忽略次数')
    expect(result).not.toMatch(/伪造链接|参考答案\nQ|## 相关文档/)
    expect(()=>formatReview(raw.replace('Q3. 【计算】','Q1. 【计算】'),[])).toThrow(/编号/)
  })
  it('folds unnumbered application solutions without treating an unanswered task as a solution',()=>{
    const prefix='## 主动回忆\n\n### 周期\n\n单次耗时。\n\n## 迁移应用\n\n'
    const result=formatReview(prefix+'### 条件变化后是否成立？\n\n不成立，次数不同。',[])
    expect(result.match(/<details>/g)).toHaveLength(2)
    expect(result).toMatch(/是否成立？\s*<details>[\s\S]*不成立/)
    expect(()=>formatReview(prefix+'请计算新的耗时。',[])).toThrow(/编号/)
  })
  it('renders each answer collapsed with math, a safe diagram and the correct document link',async()=>{
    const path='D:/匿名/数学 (1) #测试.MD'
    const doc={id:'d',name:'数学',text:'上\n下',sourcePath:path,sections:[
      {id:'a',title:'甲',from:0,to:1},{id:'b',title:'乙',from:1,to:2},
    ]}
    const materials=selectedReviewDocumentMaterials(doc,new Set(['a','b']))
    const chat=vi.fn(async()=>({id:'',role:'assistant' as const,content:body}))
    const runtime:ReviewRuntime={window:8192,stream:false,client:{chat,streamChat:vi.fn()}}
    const result=await runDailyReview({materials,date:'2026-12-19',length:'standard',mode:'exam',deep:false,
      signal:new AbortController().signal,onUpdate:vi.fn()},runtime)
    expect(JSON.stringify(chat.mock.calls)).not.toMatch(/匿名|数学|测试/)
    expect(result).not.toMatch(/## 参考答案|资料来源|\[S\d+\]/)
    const {container}=render(<MarkdownPreview content={result}/>)
    await waitFor(()=>expect(container.querySelectorAll('details')).toHaveLength(2))
    const [first,second]=container.querySelectorAll('details')
    expect(first.open).toBe(false)
    fireEvent.click(first.querySelector('summary')!)
    expect(first.open).toBe(true)
    expect(second.open).toBe(false)
    expect(first).toHaveTextContent('代入公式')
    expect(first.querySelector('.katex')).toBeInTheDocument()
    expect(second).toHaveTextContent('两倍')
    expect(container.querySelector('svg rect')).toBeInTheDocument()
    expect(container.querySelector('table')).toBeInTheDocument()
    expect(result).toContain('## 相关文档\n\n- [')
    const links=container.querySelectorAll('a')
    expect(links).toHaveLength(1)
    expect(resolveMarkdownLink(links[0].getAttribute('href')!)).toMatchObject({kind:'markdown',path})
  })
  it('allows more than five questions, strips source annotations and preserves literal syntax',()=>{
    const questions=Array.from({length:8},(_,i)=>'Q'+(i+1)+'. 问题 [S1]')
    const answers=questions.map((_,i)=>'Q'+(i+1)+'. 解答'+(i+1))
    const result=formatReview([...questions,'## 参考答案',...answers,'## 明日行动','### 任务','复算','## 附录','运行 `[S1]`','## 资料来源','不应显示'].join('\n\n'),[{source:'S1',title:'匿名'}])
    expect(result.match(/<details>/g)).toHaveLength(8)
    expect(result).not.toMatch(/问题 \[S1\]|不应显示|资料来源|明日行动|任务|复算/)
    expect(result).toContain('`[S1]`')
    for(let i=1;i<=8;i++)expect(result.indexOf('Q'+i+'.')).toBeLessThan(result.indexOf('解答'+i))
    expect(()=>formatReview(body+'\n\nQ2. 重复',[])).toThrow(/编号/)
    expect(()=>formatReview(body.replace('Q2. 两倍。','Q9. 错号'),[])).toThrow(/编号/)
  })
  it('separates dense paragraphs without rewriting formulas or question boundaries',()=>{
    const sentence='每个步骤依赖前一阶段的计算结果，执行前需要确认资源可用。'
    const result=formatReview(body.replace('### 性能对比','### 性能对比\n\n'+sentence.repeat(9)),[])
    expect(result).toContain('。\n\n每个步骤')
    expect(result.match(/每个步骤/g)).toHaveLength(9)
    expect(result).toContain('S=\\frac{T_1}{T_2}')
    expect(result.match(/<details>/g)).toHaveLength(2)
  })
  it('allows constrained chart JSON and never trusts HTML, active SVG or remote assets',()=>{
    const chart='```echarts\n{"series":[{"type":"bar","data":[1,3]}]}\n```'
    const cartesian = inertMarkdown(chart)
    expect(cartesian.startsWith('```echarts\n')).toBe(true)
    expect(JSON.parse(cartesian.split('\n')[1])).toEqual({
      xAxis:{type:'category',data:['1','2']}, yAxis:{type:'value'},
      series:[{type:'bar',data:[1,3]}],
    })
    expect(inertMarkdown(cartesian)).toBe(cartesian)
    for(const value of [
      '<details open><summary>伪造</summary></details>',
      '```svg\n<svg onload="bad()"><script>bad()</script></svg>\n```',
      '```svg\n<svg><rect fill="url(https://bad)"/></svg>\n```',
      '```echarts\n{"series":[{"type":"bar","symbol":"image://https://bad"}]}\n```',
    ])expect(inertMarkdown(value)).not.toMatch(/bad|伪造|<details/)
  })
  it('uses fresh pure-data options for line and pie charts and drops unrecognized settings',()=>{
    const wrap=(config:unknown)=>'```echarts\n'+JSON.stringify(config)+'\n```'
    const line=inertMarkdown(wrap({
      title:{text:'延迟对比',left:'center'}, xAxis:{name:'阶段',data:['读入','显示'],axisLabel:{margin:12}},
      yAxis:{name:'毫秒',splitNumber:3}, legend:{top:32}, grid:{left:40},
      series:[{type:'line',name:'中位数',data:[2.3,1.6],smooth:true,lineStyle:{width:4}}],
    }))
    expect(JSON.parse(line.split('\n')[1])).toEqual({
      title:{text:'延迟对比'}, xAxis:{type:'category',data:['读入','显示'],name:'阶段'}, yAxis:{type:'value',name:'毫秒'},
      series:[{type:'line',name:'中位数',data:[2.3,1.6]}],
    })
    const horizontal=inertMarkdown(wrap({
      yAxis:{type:'category',data:['阅读','复习']},
      series:{type:'bar',data:[{value:2,itemStyle:{color:'bad'}},{value:4}]},
    }))
    expect(JSON.parse(horizontal.split('\n')[1])).toEqual({
      xAxis:{type:'value'},yAxis:{type:'category',data:['阅读','复习']},
      series:[{type:'bar',data:[2,4]}],
    })
    const pie=inertMarkdown(wrap({
      series:{type:'pie',name:'主题',data:[{name:'基本概念',value:2,selected:true},{name:'练习',value:3}],radius:['30%','60%']},
    }))
    expect(JSON.parse(pie.split('\n')[1])).toEqual({
      series:[{type:'pie',name:'主题',data:[{name:'基本概念',value:2},{name:'练习',value:3}]}],
    })
    expect(inertMarkdown(pie)).toBe(pie)
    expect(inertMarkdown(wrap({series:[{type:'scatter',data:[[1,2]]}]}))).toBe('（不受支持的图表已省略）')
    expect(inertMarkdown(wrap({series:[{type:'bar',data:[1,NaN]}]}))).toBe('（不受支持的图表已省略）')
  })

  it('never folds pure follow-up questions as answers but keeps valid structured solutions',()=>{
    const numbered='## 主动回忆\n\nQ1. 周期怎样计算？\n\n## 参考答案\n\n'
    expect(()=>formatReview(numbered+'Q1. 怎样求周期？',[])).toThrow(/编号/)
    expect(formatReview(numbered+'Q1. 先相乘。后续还要检查什么？',[])).toContain('先相乘')
    const unnumbered='## 主动回忆\n\n### 周期怎样计算？\n\n'
    expect(()=>formatReview(unnumbered+'- 有哪些条件？\n- 存在停顿吗？',[])).toThrow(/编号/)
    const explanation=formatReview(unnumbered+'为什么要考虑停顿？因为它会延长总耗时。',[])
    expect(explanation).toContain('展开查看参考答案')
    expect(explanation).toContain('因为它会延长总耗时')
    expect(formatReview('## 主动回忆\n\n### 时间公式\n\n$$\nt=nT\n$$',[])).toContain('t=nT')
  })

  it('uses only explicitly bound local Markdown targets and retains internal coverage checks',()=>{
    const rows=Array.from({length:72},(_,i)=>({id:String(i),kind:'document',title:'title'+i,text:'内容'}))
    const {rows:source,ledger}=freezeMaterials(rows)
    expect(groupLedger([aggregate(source,'摘要')],ledger)).toHaveLength(72)
    expect(()=>groupLedger([aggregate(source.slice(1),'摘要')],ledger)).toThrow(/来源/)
    expect(documentLinks([{...rows[0]}])).toBe('')
    for(const target of ['https://evil/a.md','//host/share/a.md','D:/dir/../a.md','D:/a.html']){
      expect(documentLinks([bindReviewDocument({...rows[0]},target)])).toBe('')
    }
    const file=bindReviewDocument({...rows[0]},'D:/private/one.md')
    expect(JSON.stringify(file)).not.toContain('private')
    expect(documentLinks([file,{...file}])).toBe('\n\n- [one.md](D%3A/private/one.md)\n')
  })
})
