import { afterEach, describe, expect, it, vi } from 'vitest'
import { setAgentScopeContext } from '@/services/aiScope'
import { getTool } from '@/services/agent/toolRegistry'
import { attachmentVersionMatches, registerBuiltinTools } from '@/services/agent/tools'
import { useEditorStore } from '@/stores/editorStore'
import * as filePolicy from '@/services/markdownFileOpenPolicy'

describe('authorized context file paging', () => {
  afterEach(() => { setAgentScopeContext(null); vi.restoreAllMocks() })

  it('reads the open document from a line and continues without widening authorization', async () => {
    registerBuiltinTools()
    const path = 'C:/Temp/anonymous.md'
    const content = `第一行\n${'甲'.repeat(1300)}\n最后一行`
    const state = useEditorStore.getState()
    vi.spyOn(useEditorStore, 'getState').mockReturnValue({ ...state, tabs: [{ filePath: path, title: '匿名', content } as typeof state.tabs[number]] })
    setAgentScopeContext({ contextTags: [{ id: 'file', type: 'file', title: '匿名', filePath: path, content: null, preview: '' }] })
    const tool = getTool('read_context_file')!
    const first = JSON.parse(await tool.execute({ path, startLine: 2 }))
    expect(first.source).toMatchObject({ startLine: 2, truncated: true })
    const second = JSON.parse(await tool.execute({ path, startOffset: first.nextOffset }))
    expect(first.content + second.content).toBe(content.slice(4))
    expect(second.source.truncated).toBe(false)
    expect(await tool.execute({ path: 'C:/Temp/other.md', startLine: 1 })).toContain('读取被拒绝')
  })

  it('lists headings and reads only the selected chapter, rejecting stale versions', async () => {
    registerBuiltinTools()
    const path = 'C:/Temp/anonymous.md'
    const content = `# 文档\n## 重名\n甲正文\n### 子节\n${'字'.repeat(1300)}\n## 重名\n乙正文`
    const state = useEditorStore.getState()
    const getState = vi.spyOn(useEditorStore, 'getState').mockReturnValue({ ...state, tabs: [{ filePath: path, title: '匿名', content } as typeof state.tabs[number]] })
    setAgentScopeContext({ contextTags: [{ id: 'file', type: 'file', title: '匿名', filePath: path, content: null, preview: '' }] })
    const tool = getTool('read_attachment')!
    const outline = JSON.parse(await tool.execute({ path, mode: 'outline' }))
    expect(await attachmentVersionMatches(path, outline.version)).toBe(true)
    expect(outline.headings.filter((item: { title: string }) => item.title === '重名')).toHaveLength(2)
    const first = JSON.parse(await tool.execute({ path, mode: 'section', headingLine: 2, version: outline.version }))
    expect(first.content).toContain('甲正文')
    const second = JSON.parse(await tool.execute({ path, mode: 'section', headingLine: 2, version: outline.version, startOffset: first.nextOffset }))
    expect(second.content).not.toContain('乙正文')
    expect(second.nextOffset).toBeNull()
    getState.mockReturnValue({ ...state, tabs: [{ filePath: path, title: '匿名', content: `${content}变化` } as typeof state.tabs[number]] })
    expect(await attachmentVersionMatches(path, outline.version)).toBe(false)
    expect(await tool.execute({ path, mode: 'section', headingLine: 2, version: outline.version })).toContain('版本不匹配')
    expect(await tool.execute({ path: 'C:/Temp/other.md', mode: 'outline' })).toContain('读取被拒绝')
    setAgentScopeContext({ contextTags: [{ id: 'selection', type: 'selection', title: '匿名', filePath: path, content: '甲正文', preview: '' }] })
    expect(await tool.execute({ path, mode: 'outline' })).toContain('读取被拒绝')
  })

  it('paginates a long outline with a stable version', async () => {
    registerBuiltinTools()
    const path = 'C:/Temp/anonymous.md'
    const content = Array.from({ length: 45 }, (_, i) => `## 标题${i}\n正文`).join('\n')
    const state = useEditorStore.getState()
    vi.spyOn(useEditorStore, 'getState').mockReturnValue({ ...state, tabs: [{ filePath: path, title: '匿名', content } as typeof state.tabs[number]] })
    setAgentScopeContext({ contextTags: [{ id: 'file', type: 'file', title: '匿名', filePath: path, content: null, preview: '' }] })
    const tool = getTool('read_attachment')!
    const first = JSON.parse(await tool.execute({ path, mode: 'outline' }))
    const second = JSON.parse(await tool.execute({ path, mode: 'outline', cursor: first.nextCursor, version: first.version }))
    expect([...first.headings, ...second.headings]).toHaveLength(45)
    expect(second.nextCursor).toBeNull()
  })

  it('reads a bounded range when the document has no titles and rejects stale versions', async () => {
    registerBuiltinTools()
    const path = 'C:/Temp/anonymous.md'
    const content = `前言\n${'正文'.repeat(900)}\n结尾`
    const state = useEditorStore.getState()
    vi.spyOn(useEditorStore, 'getState').mockReturnValue({ ...state, tabs: [{ filePath: path, title: '匿名', content } as typeof state.tabs[number]] })
    setAgentScopeContext({ contextTags: [{ id: 'file', type: 'file', title: '匿名', filePath: path, content: null, preview: '' }] })
    const tool = getTool('read_attachment')!
    const outline = JSON.parse(await tool.execute({ path, mode: 'outline' }))
    expect(outline).toMatchObject({ status: 'no_headings', headings: [], nextCursor: null })
    const first = JSON.parse(await tool.execute({ path, mode: 'range', version: outline.version, startLine: 2, endLine: 2 }))
    const next = JSON.parse(await tool.execute({ path, mode: 'range', version: outline.version, startLine: 2, endLine: 2, startOffset: first.nextOffset }))
    expect(first.content + next.content).toBe(`${'正文'.repeat(900)}\n`)
    expect(next.nextOffset).toBeNull()
    expect(await tool.execute({ path, mode: 'range', version: 'stale', startLine: 1 })).toContain('版本不匹配')
    expect(await tool.execute({ path, mode: 'range', version: outline.version, startLine: 2, endLine: 2, startOffset: 0 })).toContain('不在指定范围')
  })

  it('identifies the preamble before the first heading', async () => {
    registerBuiltinTools()
    const path = 'C:/Temp/anonymous.md'
    const state = useEditorStore.getState()
    vi.spyOn(useEditorStore, 'getState').mockReturnValue({ ...state, tabs: [{ filePath: path, title: '匿名', content: '前言\n\n## 标题\n章节' } as typeof state.tabs[number]] })
    setAgentScopeContext({ contextTags: [{ id: 'file', type: 'file', title: '匿名', filePath: path, content: null, preview: '' }] })
    const tool = getTool('read_attachment')!
    const outline = JSON.parse(await tool.execute({ path, mode: 'outline' }))
    expect(outline.preambleEndLine).toBe(2)
    const preamble = JSON.parse(await tool.execute({ path, mode: 'range', version: outline.version, startLine: 1, endLine: 2 }))
    expect(preamble.content).toBe('前言\n\n')
  })

  it('rejects invalid input, stale directory cursors and empty-file reads', async () => {
    registerBuiltinTools()
    const path = 'C:/Temp/anonymous.md'
    const state = useEditorStore.getState()
    const getState = vi.spyOn(useEditorStore, 'getState').mockReturnValue({ ...state, tabs: [{ filePath: path, title: '匿名', content: '' } as typeof state.tabs[number]] })
    setAgentScopeContext({ contextTags: [{ id: 'file', type: 'file', title: '匿名', filePath: path, content: null, preview: '' }] })
    const tool = getTool('read_attachment')!
    const outline = JSON.parse(await tool.execute({ path, mode: 'outline' }))
    expect(outline.status).toBe('no_headings')
    expect(await tool.execute({ path, mode: 'range', version: outline.version, startLine: 1 })).toContain('读取失败')
    expect(await tool.execute({ path, mode: 'invalid' })).toContain('mode 必须')
    expect(await tool.execute({ path, mode: 'outline', cursor: -1 })).toContain('游标无效')
    expect(await tool.execute({ path, mode: 'range', version: outline.version, startLine: 0 })).toContain('行范围无效')
    expect(await tool.execute({ path, mode: 'range', version: outline.version, startLine: 2, endLine: 1 })).toContain('行范围无效')
    getState.mockReturnValue({ ...state, tabs: [{ filePath: path, title: '匿名', content: '## 新标题\n正文' } as typeof state.tabs[number]] })
    expect(await tool.execute({ path, mode: 'outline', cursor: 1, version: outline.version })).toContain('文件已变化')
    const fresh = JSON.parse(await tool.execute({ path, mode: 'outline' }))
    expect(await tool.execute({ path, mode: 'section', headingLine: 99, version: fresh.version })).toContain('标题行不存在')
  })

  it('reports disk read failures and keeps multiple attachment paths distinct', async () => {
    registerBuiltinTools()
    const a = 'C:/Temp/a.md', b = 'C:/Temp/b.md'
    const state = useEditorStore.getState()
    vi.spyOn(useEditorStore, 'getState').mockReturnValue({ ...state, tabs: [{ filePath: a, title: 'A', content: '## A\n甲' } as typeof state.tabs[number]] })
    vi.spyOn(filePolicy, 'readRememberedMarkdownFileForOpen').mockRejectedValue(new Error('匿名读取失败'))
    setAgentScopeContext({ contextTags: [a, b].map((filePath, i) => ({ id: String(i), type: 'file' as const, title: String(i), filePath, content: null, preview: '' })) })
    const tool = getTool('read_attachment')!
    expect(JSON.parse(await tool.execute({ path: a, mode: 'outline' })).headings[0].title).toBe('A')
    expect(await tool.execute({ path: b, mode: 'outline' })).toContain('读取文件失败')
    expect(await tool.execute({ path: 'C:/Temp/c.md', mode: 'outline' })).toContain('读取被拒绝')
  })
})
