import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { installDebugBridge, registerDebugCommands } from '@/services/debugBridge'

const probes = vi.hoisted(() => ({
  state: vi.fn(), index: vi.fn(), search: vi.fn(), memory: vi.fn(),
}))
vi.mock('@/stores/editorStore', () => ({ useEditorStore: { getState: probes.state } }))
vi.mock('@/services/rag/knowledgeBase', () => ({ addKnowledgeDocument: probes.index }))
vi.mock('@/services/rag/pipeline', () => ({ searchRelevant: probes.search }))
vi.mock('@/services/memory/memoryService', () => ({ searchMemories: probes.memory }))

describe('Debug Bridge', () => {
  let uninstall: (() => void) | null

  beforeEach(() => {
    vi.stubEnv('VITE_GUANMO_DEBUG_BRIDGE', '1')
    uninstall = installDebugBridge()
  })

  afterEach(() => {
    uninstall?.()
    vi.clearAllMocks()
    vi.unstubAllEnvs()
  })

  it('only indexes the active saved tab and never accepts a supplied path or body', async () => {
    const { invoke } = window.__GUANMO_DEBUG_BRIDGE__!
    const tab = { id: 'a', filePath: 'C:/fixture.md', content: 'sample', savedContent: 'sample', title: 'fixture' }
    probes.state.mockReturnValue({ activeTabId: 'a', tabs: [tab] })
    for (const [i, args] of [{ tabId: 'b' }, { tabId: 'a', filePath: 'x' }, { tabId: 'a', content: 'x' }].entries()) {
      expect((await invoke(String(i), 'knowledge.indexActive', args)).status).toBe('error')
    }
    probes.state.mockReturnValueOnce({ activeTabId: 'a', tabs: [{ ...tab, modified: true }] })
    expect((await invoke('dirty', 'knowledge.indexActive', { tabId: 'a' })).status).toBe('error')
    expect(probes.index).not.toHaveBeenCalled()
    probes.index.mockResolvedValueOnce({ success: true })
    expect((await invoke('saved', 'knowledge.indexActive', { tabId: 'a' })).result).toEqual({ success: true })
    expect(probes.index).toHaveBeenCalledWith({ filePath: tab.filePath, title: tab.title, content: tab.content })
  })

  it('limits retrieval probes to counters and retrieval modes', async () => {
    const { invoke } = window.__GUANMO_DEBUG_BRIDGE__!
    const tab = { id: 'a', filePath: 'C:/fixture.md', content: 'sample', savedContent: 'sample' }
    probes.state.mockReturnValue({ activeTabId: 'a', tabs: [tab] })
    probes.search.mockResolvedValueOnce([{ chunk: { content: 'sample' }, retrievalMode: 'keyword' }])
    probes.memory.mockResolvedValueOnce([{ content: 'sample' }])
    expect((await invoke('lookup', 'knowledge.searchActive', { tabId: 'a', query: 'sample' })).result)
      .toEqual({ count: 1, matches: 1, modes: ['keyword'] })
    expect(probes.search).toHaveBeenCalledWith('sample', expect.objectContaining({ filePaths: [tab.filePath] }))
    expect((await invoke('memory', 'memory.searchConfirmed', { query: 'sample' })).result).toEqual({ count: 1, matches: 1 })
    expect((await invoke('empty', 'memory.searchConfirmed', { query: ' ' })).status).toBe('error')
    expect(probes.memory).toHaveBeenCalledTimes(1)
  })

  it('does not repeat a write with an in-flight or completed request ID', async () => {
    const save = vi.fn(async () => ({ id: 'mark-1' }))
    registerDebugCommands({ 'reading.marks.create': save })
    const bridge = window.__GUANMO_DEBUG_BRIDGE__!
    const first = bridge.invoke('same-id', 'reading.marks.create', {})

    expect(await bridge.invoke('same-id', 'reading.marks.create', {})).toMatchObject({
      error: { code: 'duplicate_request_id' },
    })
    expect(await first).toMatchObject({ status: 'ok', result: { id: 'mark-1' } })
    expect(await bridge.invoke('same-id', 'reading.marks.create', {})).toMatchObject({
      error: { code: 'duplicate_request_id' },
    })
    expect(save).toHaveBeenCalledTimes(1)
  })

  it('does not transfer pending write ownership across installations', async () => {
    const bridge = window.__GUANMO_DEBUG_BRIDGE__!
    let finish!: (result: { id: string }) => void
    registerDebugCommands({
      'reading.marks.create': () => new Promise<{ id: string }>((resolve) => { finish = resolve }),
    })
    const pending = bridge.invoke('create', 'reading.marks.create', {})
    uninstall?.()
    uninstall = installDebugBridge()
    const remove = vi.fn()
    registerDebugCommands({ 'reading.marks.delete': remove })
    finish({ id: 'old-mark' })

    expect(await pending).toMatchObject({ error: { code: 'bridge_closed' } })
    expect(await window.__GUANMO_DEBUG_BRIDGE__!.invoke('delete', 'reading.marks.delete', { id: 'old-mark' })).toMatchObject({
      error: { code: 'debug_record_not_owned' },
    })
    expect(remove).not.toHaveBeenCalled()
  })
})
