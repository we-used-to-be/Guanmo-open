import { afterEach, describe, expect, it, vi } from 'vitest'
import { setAgentScopeContext } from '@/services/aiScope'
import { getTool } from '@/services/agent/toolRegistry'
import { contextFileVersionMatches, registerBuiltinTools } from '@/services/agent/tools'
import { useEditorStore } from '@/stores/editorStore'
import { useAppStore } from '@/stores/appStore'
import { useChatStore } from '@/stores/chatStore'
import { createUserChatMessage } from '@/services/aiChatMessages'
import { createSourceReferenceRegistry } from '@/services/ai/sourceReferences'
import { prepareAgentToolResultForModel } from '@/services/agent/executor'
import * as workspaceApi from '@/hooks/useTauri'
import * as filePolicy from '@/services/markdownFileOpenPolicy'

describe('authorized context file paging', () => {
  afterEach(() => { setAgentScopeContext(null); vi.restoreAllMocks() })
  const allowRememberedRead = () => vi.spyOn(filePolicy, 'readRememberedMarkdownFileForOpen').mockResolvedValue('已通过文件权限复核')

  it('reads the open document from a line and continues without widening authorization', async () => {
    registerBuiltinTools()
    const path = 'C:/Temp/anonymous.md'
    allowRememberedRead()
    const content = `第一行\n${'甲'.repeat(2000)}\n最后一行`
    const state = useEditorStore.getState()
    vi.spyOn(useEditorStore, 'getState').mockReturnValue({ ...state, tabs: [{ filePath: path, title: '匿名', content } as typeof state.tabs[number]] })
    setAgentScopeContext({ contextTags: [{ id: 'file', type: 'file', title: '匿名', filePath: path, content: null, preview: '' }] })
    const tool = getTool('read_context_file')!
    const first = JSON.parse(await tool.execute({ path, mode: 'range', startLine: 2 }))
    expect(first.source).toMatchObject({ startLine: 2, truncated: true })
    const second = JSON.parse(await tool.execute({ path, mode: 'range', startLine: 2, nextOffset: first.nextOffset, version: first.version }))
    expect(first.content + second.content).toBe(content.slice(4))
    expect(second.source.truncated).toBe(true)
    expect(await tool.execute({ path: 'C:/Temp/other.md', startLine: 1 })).toContain('读取被拒绝')
  })

  it('lists headings and reads only the selected chapter, rejecting stale versions', async () => {
    registerBuiltinTools()
    const path = 'C:/Temp/anonymous.md'
    allowRememberedRead()
    const content = `# 文档\n## 重名\n甲正文\n### 子节\n${'字'.repeat(1800)}\n## 重名\n乙正文`
    const state = useEditorStore.getState()
    const getState = vi.spyOn(useEditorStore, 'getState').mockReturnValue({ ...state, tabs: [{ filePath: path, title: '匿名', content } as typeof state.tabs[number]] })
    setAgentScopeContext({ contextTags: [{ id: 'file', type: 'file', title: '匿名', filePath: path, content: null, preview: '' }] })
    const tool = getTool('read_context_file')!
    const outline = JSON.parse(await tool.execute({ path, mode: 'outline' }))
    expect(await contextFileVersionMatches(path, 'outline', outline.version)).toBe(true)
    expect(outline.headings.filter((item: { title: string }) => item.title === '重名')).toHaveLength(2)
    const first = JSON.parse(await tool.execute({ path, mode: 'section', headingLine: 2, version: outline.version }))
    expect(first.content).toContain('甲正文')
    const second = JSON.parse(await tool.execute({ path, mode: 'section', headingLine: 2, version: outline.version, nextOffset: first.nextOffset }))
    expect(second.content).not.toContain('乙正文')
    expect(second.nextOffset).toBeNull()
    getState.mockReturnValue({ ...state, tabs: [{ filePath: path, title: '匿名', content: `${content}变化` } as typeof state.tabs[number]] })
    expect(await contextFileVersionMatches(path, 'outline', outline.version)).toBe(false)
    expect(await tool.execute({ path, mode: 'section', headingLine: 2, version: outline.version })).toContain('版本不匹配')
    expect(await tool.execute({ path: 'C:/Temp/other.md', mode: 'outline' })).toContain('读取被拒绝')
    setAgentScopeContext({ contextTags: [{ id: 'selection', type: 'selection', title: '匿名', filePath: path, content: '甲正文', preview: '' }] })
    expect(await tool.execute({ path, mode: 'outline' })).toContain('读取被拒绝')
  })

  it('paginates a long outline with a stable version', async () => {
    registerBuiltinTools()
    const path = 'C:/Temp/anonymous.md'
    allowRememberedRead()
    const content = Array.from({ length: 45 }, (_, i) => `## 标题${i}\n正文`).join('\n')
    const state = useEditorStore.getState()
    vi.spyOn(useEditorStore, 'getState').mockReturnValue({ ...state, tabs: [{ filePath: path, title: '匿名', content } as typeof state.tabs[number]] })
    setAgentScopeContext({ contextTags: [{ id: 'file', type: 'file', title: '匿名', filePath: path, content: null, preview: '' }] })
    const tool = getTool('read_context_file')!
    const first = JSON.parse(await tool.execute({ path, mode: 'outline' }))
    const second = JSON.parse(await tool.execute({ path, mode: 'outline', cursor: first.nextCursor, version: first.version }))
    expect([...first.headings, ...second.headings]).toHaveLength(45)
    expect(second.nextCursor).toBeNull()
  })

  it('reads a bounded range when the document has no titles and rejects stale versions', async () => {
    registerBuiltinTools()
    const path = 'C:/Temp/anonymous.md'
    allowRememberedRead()
    const content = `前言\n${'正文'.repeat(900)}\n结尾`
    const state = useEditorStore.getState()
    vi.spyOn(useEditorStore, 'getState').mockReturnValue({ ...state, tabs: [{ filePath: path, title: '匿名', content } as typeof state.tabs[number]] })
    setAgentScopeContext({ contextTags: [{ id: 'file', type: 'file', title: '匿名', filePath: path, content: null, preview: '' }] })
    const tool = getTool('read_context_file')!
    const outline = JSON.parse(await tool.execute({ path, mode: 'outline' }))
    expect(outline).toMatchObject({ status: 'no_headings', headings: [], nextCursor: null })
    const first = JSON.parse(await tool.execute({ path, mode: 'range', version: outline.version, startLine: 2, endLine: 2 }))
    const next = JSON.parse(await tool.execute({ path, mode: 'range', version: outline.version, startLine: 2, endLine: 2, nextOffset: first.nextOffset }))
    expect(first.content + next.content).toBe(`${'正文'.repeat(900)}\n`)
    expect(next.nextOffset).toBeNull()
    expect(await tool.execute({ path, mode: 'range', version: 'stale', startLine: 1 })).toContain('版本不匹配')
    expect(await tool.execute({ path, mode: 'range', version: outline.version, startLine: 2, endLine: 2, nextOffset: 0 })).toContain('不是本轮该文件正文返回的续读位置')
  })

  it('paginates full text from offset zero using UTF-16 continuation offsets', async () => {
    registerBuiltinTools()
    allowRememberedRead()
    const path = 'C:/Temp/anonymous.md'
    const content = `${'😀'.repeat(800)}尾`
    const state = useEditorStore.getState()
    vi.spyOn(useEditorStore, 'getState').mockReturnValue({ ...state, tabs: [{ filePath: path, title: '匿名', content } as typeof state.tabs[number]] })
    setAgentScopeContext({ contextTags: [{ id: 'file', type: 'file', title: '匿名', filePath: path, content: null, preview: '' }] })
    const tool = getTool('read_context_file')!
    const outline = JSON.parse(await tool.execute({ path, mode: 'outline' }))
    expect(await tool.execute({ path, mode: 'full', nextOffset: 100, version: outline.version })).toContain('不是本轮该文件正文返回的续读位置')
    const first = JSON.parse(await tool.execute({ path, mode: 'full' }))
    const second = JSON.parse(await tool.execute({ path, mode: 'full', nextOffset: first.nextOffset, version: first.version }))
    expect(first.startOffset).toBe(0)
    expect(first.content.length).toBe(first.endOffset - first.startOffset)
    expect(first.endOffset).toBe(second.startOffset)
    expect(first.content + second.content).toBe(content)
    expect(second.nextOffset).toBeNull()
    expect(second.source.truncated).toBe(true)
    expect(tool.parameters.map(parameter => parameter.name)).not.toContain('startOffset')
    expect(tool.parameters.map(parameter => parameter.name)).not.toContain('maxLength')
  })

  it('keeps escaped body pages as complete JSON under the result budget', async () => {
    registerBuiltinTools()
    allowRememberedRead()
    const path = 'C:/Temp/anonymous.md'
    const content = Array.from({ length: 1500 }, (_, index) => index % 2 ? '\n' : '"\\').join('')
    const state = useEditorStore.getState()
    vi.spyOn(useEditorStore, 'getState').mockReturnValue({ ...state, tabs: [{ filePath: path, title: '匿名', content } as typeof state.tabs[number]] })
    setAgentScopeContext({ contextTags: [{ id: 'file', type: 'file', title: '匿名', filePath: path, content: null, preview: '' }] })
    const raw = await getTool('read_context_file')!.execute({ path, mode: 'full' })
    expect(raw.length).toBeLessThanOrEqual(3600)
    const page = JSON.parse(raw)
    expect(page.content.length).toBe(page.endOffset - page.startOffset)
    expect(page.nextOffset).not.toBeNull()
  })

  it('identifies the preamble before the first heading', async () => {
    registerBuiltinTools()
    const path = 'C:/Temp/anonymous.md'
    allowRememberedRead()
    const state = useEditorStore.getState()
    vi.spyOn(useEditorStore, 'getState').mockReturnValue({ ...state, tabs: [{ filePath: path, title: '匿名', content: '前言\n\n## 标题\n章节' } as typeof state.tabs[number]] })
    setAgentScopeContext({ contextTags: [{ id: 'file', type: 'file', title: '匿名', filePath: path, content: null, preview: '' }] })
    const tool = getTool('read_context_file')!
    const outline = JSON.parse(await tool.execute({ path, mode: 'outline' }))
    expect(outline.preambleEndLine).toBe(2)
    const preamble = JSON.parse(await tool.execute({ path, mode: 'range', version: outline.version, startLine: 1, endLine: 2 }))
    expect(preamble.content).toBe('前言\n\n')
  })

  it('rejects invalid input, stale directory cursors and empty-file reads', async () => {
    registerBuiltinTools()
    const path = 'C:/Temp/anonymous.md'
    allowRememberedRead()
    const state = useEditorStore.getState()
    const getState = vi.spyOn(useEditorStore, 'getState').mockReturnValue({ ...state, tabs: [{ filePath: path, title: '匿名', content: '' } as typeof state.tabs[number]] })
    setAgentScopeContext({ contextTags: [{ id: 'file', type: 'file', title: '匿名', filePath: path, content: null, preview: '' }] })
    const tool = getTool('read_context_file')!
    const outline = JSON.parse(await tool.execute({ path, mode: 'outline' }))
    expect(outline.status).toBe('no_headings')
    expect(await tool.execute({ path, mode: 'range', version: outline.version, startLine: 1 })).toContain('读取失败')
    const emptyFull = await tool.execute({ path, mode: 'full' })
    expect(JSON.parse(emptyFull).content).toBe('')
    expect(prepareAgentToolResultForModel(createSourceReferenceRegistry(), 'read_context_file', emptyFull).registry.entries).toHaveLength(0)
    expect(await tool.execute({ path, mode: 'invalid' })).toContain('mode 必须')
    expect(await tool.execute({ path, mode: 'outline', cursor: -1 })).toContain('目录续页必须传有效 cursor 和 version')
    expect(await tool.execute({ path, mode: 'range', version: outline.version, startLine: 0 })).toContain('行范围无效')
    expect(await tool.execute({ path, mode: 'range', version: outline.version, startLine: 2, endLine: 1 })).toContain('行范围无效')
    getState.mockReturnValue({ ...state, tabs: [{ filePath: path, title: '匿名', content: '## 新标题\n正文' } as typeof state.tabs[number]] })
    expect(await tool.execute({ path, mode: 'outline', cursor: 1, version: outline.version })).toContain('文件已变化')
    const fresh = JSON.parse(await tool.execute({ path, mode: 'outline' }))
    expect(await tool.execute({ path, mode: 'section', headingLine: 99, version: fresh.version })).toContain('标题行不存在')
  })

  it('rejects an open tab when its permission recheck fails and keeps paths distinct', async () => {
    registerBuiltinTools()
    const a = 'C:/Temp/a.md', b = 'C:/Temp/b.md'
    const state = useEditorStore.getState()
    vi.spyOn(useEditorStore, 'getState').mockReturnValue({ ...state, tabs: [{ filePath: a, title: 'A', content: '## A\n甲' } as typeof state.tabs[number]] })
    vi.spyOn(filePolicy, 'readRememberedMarkdownFileForOpen').mockRejectedValue(new Error('匿名读取失败'))
    setAgentScopeContext({ contextTags: [a, b].map((filePath, i) => ({ id: String(i), type: 'file' as const, title: String(i), filePath, content: null, preview: '' })) })
    const tool = getTool('read_context_file')!
    expect(await tool.execute({ path: a, mode: 'outline' })).toContain('读取文件失败')
    expect(await tool.execute({ path: b, mode: 'outline' })).toContain('读取文件失败')
    expect(await tool.execute({ path: 'C:/Temp/c.md', mode: 'outline' })).toContain('读取被拒绝')
  })

  it('uses the folder tag only to authorize a concrete file inside its current workspace root', async () => {
    registerBuiltinTools()
    const previousRoots = useAppStore.getState().workspaceRoots
    const rootPath = 'C:/Workspace'
    const folderPath = `${rootPath}/Docs`
    const path = `${folderPath}/README.md`
    useAppStore.setState({ workspaceRoots: [{ id: 'root', path: rootPath, name: 'Workspace' }] })
    const read = vi.spyOn(workspaceApi, 'readWorkspaceSearchMatch').mockResolvedValue({
      path, content: '## 标题\n正文', version: 'native-version',
    })
    setAgentScopeContext({ contextTags: [{ id: 'folder', type: 'folder', title: 'docs', folderPath, content: null, preview: '' }], namedFolderFiles: [path.toLowerCase()] })
    const tool = getTool('read_context_file')!
    try {
      const result = JSON.parse(await tool.execute({ path, mode: 'full' }))
      expect(result.content).toBe('## 标题\n正文')
      expect(read).toHaveBeenCalledExactlyOnceWith(rootPath, 'Docs/README.md')
      expect(await tool.execute({ path: `${rootPath}/outside.md`, mode: 'full' })).toContain('读取被拒绝')
      expect(await tool.execute({ path: `${folderPath}/../private.md`, mode: 'full' })).toContain('读取被拒绝')
      expect(read).toHaveBeenCalledTimes(1)
    } finally {
      useAppStore.setState({ workspaceRoots: previousRoots })
    }
  })

  it('never promotes a bare selection to full-read scope and ignores historical tags for authorization', async () => {
    registerBuiltinTools()
    allowRememberedRead()
    const path = 'C:/Temp/anonymous.md'
    const state = useEditorStore.getState()
    vi.spyOn(useEditorStore, 'getState').mockReturnValue({ ...state, tabs: [{ filePath: path, title: '匿名', content: '全文正文' } as typeof state.tabs[number]] })
    const tool = getTool('read_context_file')!
    const selectionTag = { id: 'selection', type: 'selection' as const, title: '匿名', filePath: path, content: '选区', preview: '' }
    setAgentScopeContext({ contextTags: [selectionTag], fullReadSelectionPath: path })
    expect(await tool.execute({ path, mode: 'outline' })).toContain('读取被拒绝')
    expect(await tool.execute({ path, mode: 'full' })).toContain('读取被拒绝')
    setAgentScopeContext({ contextTags: [selectionTag] })
    expect(await tool.execute({ path, mode: 'full' })).toContain('读取被拒绝')

    const previousMessages = useChatStore.getState().messages
    try {
      useChatStore.setState({ messages: [createUserChatMessage('历史文件', '', [{
        type: 'file', title: '匿名', filePath: path, preview: '', content: null,
      }])] })
      setAgentScopeContext(null)
      expect(await tool.execute({ path, mode: 'full' })).toContain('读取被拒绝')
    } finally {
      useChatStore.setState({ messages: previousMessages })
    }
  })
})
