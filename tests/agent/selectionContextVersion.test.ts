import { beforeAll, afterEach, describe, expect, it, vi } from 'vitest'
import { registerBuiltinTools } from '@/services/agent/tools'
import { getTool } from '@/services/agent/toolRegistry'
import { setAgentScopeContext } from '@/services/aiScope'
import { useEditorStore } from '@/stores/editorStore'
import { createExactContentHash } from '@/services/rag/contentHash'

const file = vi.hoisted(() => ({ content: '' }))
vi.mock('@/services/markdownFileOpenPolicy', () => ({ readRememberedMarkdownFileForOpen: async () => file.content }))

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
})
