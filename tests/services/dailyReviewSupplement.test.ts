import { describe, expect, it, vi } from 'vitest'
import { createMarkdownPreviewModel } from '@/services/markdownPreviewModel'
import { getTextForSourceRange, buildDocumentRangeInfo } from '@/services/previewHighlight'
import type { ReadingMark } from '@/services/readingMarks'
import { bindReviewMarkProof, readReviewMarkProof, type ReviewMaterial } from '@/services/dailyReview/collector'
import { createReviewDocument } from '@/services/dailyReview/sections'
import { discoverReviewSupplements } from '@/services/dailyReview/supplement'
const file = '/fake/学习笔记.md'
const direct = '完整正文保留公式与条件，后文举例说明不同的使用限制。'
const children = '这是下一级标题内的未授权秘密，不应出现在补读。'
const sample = `# 父章节标题\n\n${direct}\n\n## 子章节标题\n\n${children}\n`
function mark(text: string, quote: string, id = 'one', opts: {path?: string; note?: string; blankContext?: boolean} = {}): ReadingMark {
  const model = createMarkdownPreviewModel(text)
  const from = text.indexOf(quote), to = from + quote.length
  const range = buildDocumentRangeInfo(model, from, to)!.range
  return {
    id, documentId: 'synthetic', documentPath: opts.path ?? file, type: opts.note ? 'annotation' : 'highlight',
    anchor: {
      range, startOffset: from, endOffset: to, quote,
      contextBefore: opts.blankContext ? '' : getTextForSourceRange(model, Math.max(0, from - 512), from).slice(-64),
      contextAfter: opts.blankContext ? '' : getTextForSourceRange(model, to, to + 512).slice(0, 64),
    },
    color:'yellow', ...(opts.note ? {note:opts.note} : {}), createdAt:123,updatedAt:123,
  }
}
function material(m: ReadingMark): ReviewMaterial {
  const result: ReviewMaterial = {id:m.type+':'+m.id,kind:m.type,title:'标注',text:m.note ? `${m.anchor.quote}\n批注：${m.note}` : m.anchor.quote,sourceLabel:m.documentPath.split(/[\\/]/).pop()}
  const a=m.anchor,r=a.range
  bindReviewMarkProof(result,JSON.stringify([m.documentId,m.documentPath,a.startOffset,a.endOffset,r.startBlockId,r.startOffset,
    r.endBlockId,r.endOffset,a.contextBefore,a.contextAfter,m.updatedAt]))
  return result
}
function fixture(text: string, selected: ReadingMark[], excluded: ReadingMark[] = []) {
  const map = new Map([...selected, ...excluded].map(m=>[m.id,m]))
  const deps = {
    readFile: vi.fn(async () => text),
    getMark: vi.fn(async (id: string) => { const m = map.get(id);if(!m) throw new Error('local test');return m }),
  }
  const input = { selectedMarks:selected.map(material), excludedMarks:excluded.map(material), documents:[], selectedDocumentIds:new Set<string>() }
  return {deps,input}
}
describe('Daily Review local complete-block suggestions', () => {
  it('reads canonical Windows drive paths unchanged but rejects verbatim UNC and device paths', async () => {
    const local = '\\\\?\\D:\\notes\\study.md'
    const { input, deps } = fixture(sample, [mark(sample, '父章节标题', 'local', { path: local })])
    const result = await discoverReviewSupplements(input, deps)
    expect(result.candidates.map(x => x.material.text)).toEqual([direct])
    expect(deps.readFile).toHaveBeenCalledWith(local, expect.objectContaining({ maxBytes: 192 * 1024 }))
    for (const path of ['\\\\?\\UNC\\server\\notes\\study.md', '\\\\?\\GLOBALROOT\\study.md', '\\\\?\\D:\\..\\study.md']) {
      const blocked = fixture(sample, [mark(sample, '父章节标题', 'blocked', { path })])
      await discoverReviewSupplements(blocked.input, blocked.deps)
      expect(blocked.deps.readFile).not.toHaveBeenCalled()
    }
  })
  it('uses first direct body after both ATX and Setext, never sends child content', async () => {
    for (const text of [sample, sample.replace('# 父章节标题','父章节标题\n========')]) {
      const {deps,input}=fixture(text,[mark(text,'父章节标题')])
      const result=await discoverReviewSupplements(input,deps)
      expect(result.candidates.map(x=>x.material.text)).toEqual([direct])
      expect(result.candidates[0].sectionTitle).toBe('父章节标题')
      expect(result.candidates[0].material).not.toHaveProperty('sectionTitle')
      expect(result.candidates[0].material).not.toHaveProperty('sourcePath')
      expect(JSON.stringify(result)).not.toContain(children)
      expect(deps.readFile).toHaveBeenCalledOnce()
    }
  })
  it('does not cross a directly nested heading even if the parent has no direct body',async()=>{
    const text=sample.replace(direct+'\n\n','')
    const {deps,input}=fixture(text,[mark(text,'父章节标题')])
    expect((await discoverReviewSupplements(input,deps)).candidates).toEqual([])
  })
  it('gets the enclosing complete paragraph, reuses one read and deduplicates its file/range',async()=>{
    const {deps,input}=fixture(sample,[mark(sample,'完整正文','a'),mark(sample,'使用限制','b', {note:'保留我的问题'})])
    const result=await discoverReviewSupplements(input,deps)
    expect(deps.readFile).toHaveBeenCalledOnce()
    expect(result.candidates).toHaveLength(1)
    expect(result.candidates[0]).toMatchObject({fileName:'学习笔记.md',fromLine:3,toLine:3})
    expect(result.candidates[0].material.text).toBe(direct)
    expect(input.selectedMarks[1].text).toContain('保留我的问题')
  })
  it('accepts an old highlight with a later note without using the note as source material',async()=>{
    const old=mark(sample,'父章节标题')
    const {deps,input}=fixture(sample,[old])
    deps.getMark.mockResolvedValueOnce({...old,type:'annotation',note:'canary-later-note'})
    const result=await discoverReviewSupplements(input,deps)
    expect(result.candidates[0].material.text).toBe(direct)
    expect(JSON.stringify(result)).not.toContain('canary-later-note')
  })
  it('refuses changed snapshots, ambiguous anchors and changed source regardless of reused quote',async()=>{
    const valid=mark(sample,'完整正文')
    const duplicate=mark(sample,'完整正文','two',{blankContext:true})
    const {deps,input}=fixture(sample.replace('保留公式','删掉公式'),[valid])
    expect((await discoverReviewSupplements(input,deps)).candidates).toEqual([])
    const repeated=fixture(sample+sample,[duplicate])
    expect((await discoverReviewSupplements(repeated.input,repeated.deps)).candidates).toEqual([])
    deps.getMark.mockResolvedValueOnce({...valid,anchor:{...valid.anchor,quote:'新版摘录'}})
    expect((await discoverReviewSupplements(input,deps)).candidates).toEqual([])
    expect(deps.readFile).toHaveBeenCalledTimes(1)
  })
  it('finds an in-file moved block if its quote and original surrounding evidence survive', async()=>{
    const text='# 摘录\n\n'+ '前置文本'.repeat(30)+direct+'后置内容'.repeat(30)
    const {deps,input}=fixture('# 插入前言\n\n前序段落\n\n'+text,[mark(text,'完整正文')])
    expect((await discoverReviewSupplements(input,deps)).candidates[0].fromLine).toBe(7)
  })
  it('respects explicit same-file exclusion, existing selected chapter and inaccessible identity',async()=>{
    const {deps,input}=fixture(sample,[mark(sample,'父章节标题')])
    const doc=createReviewDocument('doc','学习笔记.md',sample,file)
    const discover=(o:Partial<Parameters<typeof discoverReviewSupplements>[0]>)=>discoverReviewSupplements({...input,...o},deps)
    expect((await discover({documents:[doc], selectedDocumentIds:new Set(['doc:5'])})).candidates).toEqual([])
    expect((await discover({documents:[doc], selectedDocumentIds:new Set(['doc:1'])})).covered).toBe(1)
    expect((await discover({documents:[doc], selectedDocumentIds:new Set(['doc'])})).covered).toBe(1)
    expect((await discover({excludedDocumentPaths:[file]})).candidates).toEqual([])
    expect((await discover({documents:[createReviewDocument('unknown','学习笔记.md',sample)]})).candidates).toEqual([])
    expect(deps.readFile).not.toHaveBeenCalled()
  })
  it('does not expand an explicitly excluded note in the same range or open its same-name sibling',async()=>{
    const selected=mark(sample,'父章节标题')
    const exclusion=mark(sample,'保留公式','excluded',{note:'不要发出'})
    let f=fixture(sample,[selected],[exclusion])
    expect((await discoverReviewSupplements(f.input,f.deps)).candidates).toEqual([])
    expect(f.deps.readFile).toHaveBeenCalledTimes(1)
    const sibling={...exclusion,documentPath:'/另一目录/学习笔记.md'}
    f=fixture(sample,[selected],[sibling])
    expect((await discoverReviewSupplements(f.input,f.deps)).candidates[0].material.text).toBe(direct)
    expect(f.deps.readFile).toHaveBeenCalledExactlyOnceWith(file,{maxBytes:192*1024})
  })
  it('does not use tiny/oversized blocks, linked blocks, summary outputs or network paths',async()=>{
    for(const body of ['很短。','长'.repeat(1300),'这段包含引用附件 [私有文件](../other.md) 的信息。']){
      const text=sample.replace(direct,body)
      const {deps,input}=fixture(text,[mark(text,'父章节标题')])
      expect((await discoverReviewSupplements(input,deps)).candidates).toEqual([])
    }
    const summary='---\nguanmo_workflow: daily-review\nguanmo_workflow_version: 1\n---\n\n'+sample
    let f=fixture(summary,[mark(summary,'父章节标题')])
    expect((await discoverReviewSupplements(f.input,f.deps)).candidates).toEqual([])
    f=fixture(sample,[mark(sample,'父章节标题','net',{path:'\\\\server\\private\\学习笔记.md'})])
    expect((await discoverReviewSupplements(f.input,f.deps)).candidates).toEqual([])
    expect(f.deps.readFile).not.toHaveBeenCalled()
  })
  it('blocks a reused mark ID moved to another same-name path before opening any file',async()=>{
    const picked=mark(sample,'父章节标题')
    const {deps,input}=fixture(sample,[picked])
    expect(readReviewMarkProof(input.selectedMarks[0])?.[1]).toBe(file)
    expect(JSON.stringify(input.selectedMarks[0])).not.toContain(file)
    expect(JSON.stringify(input.selectedMarks[0])).not.toContain('proof')
    deps.getMark.mockResolvedValueOnce({...picked,documentPath:'/other/学习笔记.md'})
    expect((await discoverReviewSupplements(input,deps)).candidates).toEqual([])
    deps.getMark.mockResolvedValueOnce({...picked,updatedAt:picked.updatedAt+1})
    expect((await discoverReviewSupplements(input,deps)).candidates).toEqual([])
    expect((await discoverReviewSupplements({...input,selectedMarks:input.selectedMarks.map(x=>({...x}))},deps)).candidates).toEqual([])
    expect(deps.readFile).not.toHaveBeenCalled()
  })
  it('cannot reintroduce a body block via another mark when its title was explicitly excluded',async()=>{
    const selected=mark(sample,'完整正文','selected')
    const excluded=mark(sample,'父章节标题','excluded')
    const {deps,input}=fixture(sample,[selected],[excluded])
    expect((await discoverReviewSupplements(input,deps)).candidates).toEqual([])
    expect(deps.readFile).toHaveBeenCalledExactlyOnceWith(file,{maxBytes:192*1024})
  })
  it('checks cancellation after async load and performs no subsequent reads',async()=>{
    const c=new AbortController()
    const {deps,input}=fixture(sample,[mark(sample,'父章节标题')])
    deps.readFile.mockImplementationOnce(async()=>{ c.abort(); return sample })
    await expect(discoverReviewSupplements({...input,signal:c.signal},deps)).rejects.toMatchObject({name:'AbortError'})
    expect(deps.readFile).toHaveBeenCalledOnce()
  })
})
