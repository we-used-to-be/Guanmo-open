import { beforeAll, afterEach, describe, expect, it, vi } from 'vitest'
import { registerBuiltinTools } from '@/services/agent/tools'
import { getTool } from '@/services/agent/toolRegistry'
import { executeTool } from '@/services/agent/executor'
import { setAgentScopeContext } from '@/services/aiScope'
import { useEditorStore } from '@/stores/editorStore'
import { createExactContentHash } from '@/services/rag/contentHash'

const file = vi.hoisted(() => ({ content: '' }))
vi.mock('@/services/markdownFileOpenPolicy', () => ({ readRememberedMarkdownFileForOpen: async () => file.content }))
vi.mock('@/hooks/useTauri', async importOriginal => ({
  ...await importOriginal<typeof import('@/hooks/useTauri')>(),
  isTauri: () => true,
}))

describe('selection context version for a closed document', () => {
  beforeAll(() => registerBuiltinTools())
  afterEach(() => setAgentScopeContext(null))

  it('rejects an equal-length disk edit after the document closes', async () => {
    const original = '# Title\n\nBefore.\n\nSelected.\n\nAfter.\n'
    const from = original.indexOf('Selected.')
    file.content = original.replace('Before.', 'Change.')
    useEditorStore.setState({ tabs: [], activeTabId: null })
    const target = { id: 'target', type: 'selection' as const, title: 'anonymous.md', filePath: 'C:/Temp/anonymous.md', selectionFrom: from, selectionTo: from + 9 }
    setAgentScopeContext({ contextTags: [{ ...target, id: 'tag', content: 'Selected.', preview: 'Selected.', selectionDocumentVersion: await createExactContentHash(original) }], editTargets: [target] })
    const result = await getTool('read_selection_context')!.execute({ targetId: 'target' })
    expect(result).toContain('文档内容已变化或无法核验')
    expect(result).not.toContain('Change.')
  })

  it('reports new text separately from the tool payload and checks the version at both levels', async () => {
    const firstParagraph = '设备说明'.repeat(100)
    const selected = '# 设备\n\n' + firstParagraph
    const neighbor = '设备说明和详细参数。'.repeat(40)
    file.content = selected + '\n\n' + neighbor
    const target = { id: 'target', type: 'selection' as const, title: 'anonymous.md', filePath: 'C:/Temp/anonymous.md',
      selectionFrom: 0, selectionTo: selected.length }
    const scope = { workspacePath: null, selectionScope: {
      contextTags: [{ ...target, id: 'tag', content: selected, preview: selected,
        selectionDocumentVersion: await createExactContentHash(file.content) }],
      editTargets: [target],
    } }
    const read = (level: 1 | 2) => executeTool('read_selection_context', { level }, 1000, '解释选区',
      undefined, undefined, undefined, scope)
    const first = await read(1)
    expect(first).toMatchObject({ status: 'success', hasTextOutsideSelection: false })
    expect(JSON.parse(first.result).chunks).toMatchObject([{ role: 'current', content: firstParagraph }])
    const second = await read(2)
    expect(second).toMatchObject({ status: 'success', hasTextOutsideSelection: true })
    expect(JSON.parse(second.result).chunks).toMatchObject([{ role: 'after', content: neighbor }])
    expect(second.result).not.toContain('hasTextOutsideSelection')
    file.content = file.content.replace('详细参数', '替换内容')
    const stale = await read(2)
    expect(stale.status).toBe('tool_error')
    expect(stale.rawResult).toContain('文档内容已变化')
    expect(stale).not.toHaveProperty('hasTextOutsideSelection')
  })
})
