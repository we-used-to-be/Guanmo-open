import { describe, expect, it } from 'vitest'
import { createReviewDocument, selectedReviewDocumentMaterials } from '@/services/dailyReview/sections'

describe('daily review document selection', () => {
  const doc = createReviewDocument('doc', '计算机体系结构.md',
    '# A\npadded\n## 重名\n选择的内容\n```md\n# 假标题\n```\n# B\n## 重名\nEXCLUDED_CANARY')
  it('differentiates duplicate headings by hierarchy and does not include following sibling sections', () => {
    expect(doc.sections.map(x => x.title)).toEqual(['A', 'A › 重名', 'B', 'B › 重名'])
    const child = selectedReviewDocumentMaterials(doc, new Set([doc.sections[1].id]))
    expect(child).toHaveLength(1)
    expect(child[0].text).toContain('选择的内容')
    expect(child[0].text).not.toMatch(/EXCLUDED_CANARY|padded/)
  })
  it('selects only direct parent text; a child requires an explicit check or whole document', () => {
    const parent = selectedReviewDocumentMaterials(doc, new Set([doc.sections[0].id]))
    expect(parent[0].text).toContain('padded')
    expect(parent[0].text).not.toMatch(/选择的内容|EXCLUDED_CANARY/)
    expect(selectedReviewDocumentMaterials(doc, new Set([doc.sections[0].id, doc.sections[1].id]))).toHaveLength(2)
    expect(selectedReviewDocumentMaterials(doc, new Set([doc.id, doc.sections[1].id])).map(x => x.text)).toEqual([doc.text])
  })
  it('ends selected sections at the same Setext and indented ATX headings as Markdown preview', () => {
    const markdown = [
      '---', 'description: 课程资料', '---', '',
      '# 第一章', '只发送这一行。', '',
      '第二章', '------', '下章未选。', '',
      '   ### 子章节', '缩进标题下的内容也未选。', '',
      '> # 引用的话',
    ].join('\r\n')
    const parsed = createReviewDocument('scope', '课程.md', markdown)
    expect(parsed.sections.map(section => section.title)).toEqual(['第一章','第一章 › 第二章','第一章 › 第二章 › 子章节'])
    const first = selectedReviewDocumentMaterials(parsed,new Set([parsed.sections[0].id]))
    expect(first[0].text).toBe('# 第一章\n只发送这一行。\n')
    expect(first[0].text).not.toMatch(/课程资料|下章未选|缩进标题下/)
  })

})
