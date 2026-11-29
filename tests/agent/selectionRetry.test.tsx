import { act, fireEvent, render, renderHook, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_AI_CONFIG } from '@/services/ai/types'
import { canRetrySelectionAnswer, useAiChat } from '@/hooks/useAiChat'
import { useChatStore } from '@/stores/chatStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { ChatBubble } from '@/components/ai/AiPanel'
import { parseSSEStream } from '@/services/ai/stream'
import { streamChatResponse } from '@/services/aiChatFlow'
import type { AiProvider } from '@/services/ai/types'

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(async () => undefined),
  select: vi.fn(async () => [{ content: '旧回答', metadata: null }]),
  read: vi.fn(async () => {
    const result = JSON.stringify({ chunks: [
      { role: 'current', content: '选区', startLine: 2, endLine: 2, headingPath: [] },
      { role: 'before', content: '邻文', startLine: 1, endLine: 1, headingPath: [] },
    ], source: { kind: 'selection_context', filePath: 'C:/Temp/test.md', fileName: 'test.md' } })
    return { result, rawResult: result, status: 'success' as const }
  }),
  answer: vi.fn(async () => ({ id: 'x', role: 'assistant', content: '新回答' })),
  hash: vi.fn(async () => 'hash'),
}))

vi.mock('@tauri-apps/api/core', async importOriginal => ({
  ...await importOriginal<typeof import('@tauri-apps/api/core')>(), invoke: mocks.invoke,
}))
vi.mock('@/services/runtimeCapabilities', async importOriginal => ({
  ...await importOriginal<typeof import('@/services/runtimeCapabilities')>(), isWebRuntime: () => false,
}))
vi.mock('@/services/database/db', async importOriginal => ({
  ...await importOriginal<typeof import('@/services/database/db')>(), isDatabaseReady: () => true,
  getDatabase: () => ({ select: mocks.select }),
}))
vi.mock('@/services/ai/aiClient', async importOriginal => ({
  ...await importOriginal<typeof import('@/services/ai/aiClient')>(), isAiReady: () => true,
  isLocalApi: () => true, isEmbeddingReady: () => false, getEmbeddingConfig: () => null,
  getAiClient: () => ({ chat: mocks.answer }), initAiClient: () => ({}),
}))
vi.mock('@/services/settingsSecrets', () => ({ ensureSettingsSecretsHydrated: async () => {} }))
vi.mock('@/services/markdownFileOpenPolicy', () => ({ readRememberedMarkdownFileForOpen: async () => '匿名正文' }))
vi.mock('@/services/rag/contentHash', async importOriginal => ({
  ...await importOriginal<typeof import('@/services/rag/contentHash')>(), createExactContentHash: mocks.hash,
}))
vi.mock('@/services/memory/memoryWindowScheduler', () => ({
  setWindowSchedulerForegroundBusy: () => {}, scheduleGlobalWindowExtraction: async () => {},
}))
vi.mock('@/services/agent', async importOriginal => ({
  ...await importOriginal<typeof import('@/services/agent')>(), initAgent: () => {},
}))
vi.mock('@/services/agent/executor', async importOriginal => ({
  ...await importOriginal<typeof import('@/services/agent/executor')>(), executeTool: mocks.read,
}))
vi.mock('@/services/agent/toolEligibilityContext', () => ({ currentToolEligibilityContext: () => ({
  desktop: true, databaseAvailable: true, readAllowed: true, hasSelection: true,
}) }))
vi.mock('@/stores/readingArtifactsStore', () => ({ useReadingArtifactsStore: { getState: () => ({
  loadArtifacts: async () => {}, loadAllArtifacts: async () => {},
}) } }))

beforeEach(() => {
  mocks.invoke.mockReset().mockResolvedValue(undefined)
  mocks.read.mockClear()
  mocks.hash.mockReset().mockResolvedValue('hash')
  mocks.answer.mockReset().mockResolvedValue({ id: 'x', role: 'assistant', content: '新回答' })
  useSettingsStore.setState({ ai: { ...DEFAULT_AI_CONFIG, baseUrl: 'http://127.0.0.1:1234', chatModel: 'test', streamEnabled: false } })
  useChatStore.setState({ currentSessionId: 's', streaming: false, retryingMessageId: null, error: null,
    messages: [
      { id: 'u', role: 'user', content: '解释这个', tags: [{ type: 'selection', title: 'test', filePath: 'C:/Temp/test.md',
        content: '选区', preview: '选区', selectionFrom: 2, selectionTo: 4, selectionDocumentVersion: 'hash' }] },
      { id: 'a', parentId: 'u', role: 'assistant', content: '旧回答', selectionContextAttempted: false },
    ] })
})

describe('选区邻文重答', () => {
  it('流提前结束时拒绝提交部分回复', async () => {
    const response = new Response(new ReadableStream({ start(controller) {
      controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"半句"}}]}\n\n'))
      controller.close()
    } }))
    const client = { streamChat: () => parseSSEStream(response) } as unknown as AiProvider
    await expect(streamChatResponse({ client, messages: [{ role: 'user', content: '问题' }], streamEnabled: true,
      requireStreamCompletion: true, isCancelled: () => false, onUpdate: () => {} })).rejects.toThrow('模型回复中断')
  })
  it('仅对已知未调用、单个带版本和精确范围的选区开放', () => {
    const [parent, answer] = useChatStore.getState().messages
    expect(canRetrySelectionAnswer(answer, parent)).toBe(true)
    expect(canRetrySelectionAnswer({ ...answer, selectionContextAttempted: undefined }, parent)).toBe(false)
    expect(canRetrySelectionAnswer({ ...answer, selectionContextAttempted: true }, parent)).toBe(false)
    expect(canRetrySelectionAnswer(answer, { ...parent, tags: undefined })).toBe(false)
    expect(canRetrySelectionAnswer(answer, { ...parent, tags: [...parent.tags!, parent.tags![0]] })).toBe(false)
    expect(canRetrySelectionAnswer(answer, { ...parent, tags: [{ ...parent.tags![0], selectionDocumentVersion: undefined }] })).toBe(false)
  })
  it('重答按钮位于保存按钮左侧并可触发', () => {
    const retry = vi.fn()
    render(<ChatBubble role="assistant" content="旧回答" isLast streaming={false}
      onRetry={retry} onSaveAsMarkdown={() => {}} />)
    const retryButton = screen.getByRole('button', { name: '读取邻文后重答' })
    const saveButton = screen.getByRole('button', { name: '保存回复' })
    expect(retryButton.compareDocumentPosition(saveButton) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    fireEvent.click(retryButton)
    expect(retry).toHaveBeenCalledOnce()
  })

  it('重答期间模糊原回复并显示当前进度，结束后移除状态', () => {
    const { rerender } = render(<ChatBubble role="assistant" content="旧回答" isLast streaming retrying />)
    expect(screen.getByRole('status')).toHaveTextContent('读取上下文重新回答中')
    expect(screen.getByText('旧回答').closest('.blur-\\[2px\\]')).not.toBeNull()
    rerender(<ChatBubble role="assistant" content="新回答" isLast streaming={false} />)
    expect(screen.queryByRole('status')).toBeNull()
    expect(screen.getByText('新回答').closest('.blur-0')).not.toBeNull()
  })
  it('先读取邻文，成功后原位提交，模型历史不包含旧回答', async () => {
    const { result } = renderHook(() => useAiChat())
    await act(async () => { await result.current.retrySelectionAnswer('a') })
    expect(mocks.read).toHaveBeenCalledOnce()
    expect(mocks.answer).toHaveBeenCalledOnce()
    const request = mocks.answer.mock.calls[0][0] as { messages: Array<{ content: string }> }
    expect(JSON.stringify(request.messages)).toContain('邻文')
    expect(JSON.stringify(request.messages)).not.toContain('旧回答')
    expect(mocks.invoke).toHaveBeenCalledOnce()
    expect(useChatStore.getState().messages[1]).toMatchObject({ id: 'a', parentId: 'u', content: '新回答', selectionContextAttempted: true })
  })

  it('模型失败时保留旧回复并允许重试', async () => {
    mocks.answer.mockRejectedValueOnce(new Error('离线'))
    const { result } = renderHook(() => useAiChat())
    await act(async () => { await result.current.retrySelectionAnswer('a') })
    expect(mocks.invoke).not.toHaveBeenCalled()
    expect(useChatStore.getState().messages[1].content).toBe('旧回答')
    expect(useChatStore.getState().error).toContain('离线')
    expect(useChatStore.getState().retryingMessageId).toBeNull()
  })

  it('保存失败时保留旧回复', async () => {
    mocks.invoke.mockRejectedValueOnce(new Error('写入失败'))
    const { result } = renderHook(() => useAiChat())
    await act(async () => { await result.current.retrySelectionAnswer('a') })
    expect(useChatStore.getState().messages[1].content).toBe('旧回答')
    expect(useChatStore.getState().error).toContain('写入失败')
  })

  it('选区读取失败时不请求模型', async () => {
    mocks.read.mockResolvedValueOnce({ result: '文档已变化', rawResult: '文档已变化', status: 'success' })
    const { result } = renderHook(() => useAiChat())
    await act(async () => { await result.current.retrySelectionAnswer('a') })
    expect(mocks.answer).not.toHaveBeenCalled()
    expect(mocks.invoke).not.toHaveBeenCalled()
    expect(useChatStore.getState().messages[1].content).toBe('旧回答')
    expect(useChatStore.getState().error).toContain('文档已变化')
  })

  it('空回答不替换已有消息', async () => {
    mocks.answer.mockResolvedValueOnce({ id: 'x', role: 'assistant', content: '' })
    const { result } = renderHook(() => useAiChat())
    await act(async () => { await result.current.retrySelectionAnswer('a') })
    expect(mocks.invoke).not.toHaveBeenCalled()
    expect(useChatStore.getState().messages[1].content).toBe('旧回答')
  })

  it('生成期间文档变化时保留原回复', async () => {
    mocks.hash.mockResolvedValueOnce('changed')
    const { result } = renderHook(() => useAiChat())
    await act(async () => { await result.current.retrySelectionAnswer('a') })
    expect(mocks.invoke).not.toHaveBeenCalled()
    expect(useChatStore.getState().messages[1].content).toBe('旧回答')
    expect(useChatStore.getState().error).toContain('文档内容已变化')
  })

  it('取消后忽略迟到的模型结果', async () => {
    let finish!: (value: { id: string; role: string; content: string }) => void
    mocks.answer.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    const { result } = renderHook(() => useAiChat())
    let pending!: Promise<void>
    await act(async () => {
      pending = result.current.retrySelectionAnswer('a')
      while (!finish) await new Promise(resolve => setTimeout(resolve, 0))
    })
    act(() => result.current.cancelStream())
    await act(async () => { finish({ id: 'x', role: 'assistant', content: '迟到的回复' }); await pending })
    expect(mocks.invoke).not.toHaveBeenCalled()
    expect(useChatStore.getState().messages[1].content).toBe('旧回答')
  })

  it('切换会话后不提交迟到的模型结果', async () => {
    let finish!: (value: { id: string; role: string; content: string }) => void
    mocks.answer.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    const { result } = renderHook(() => useAiChat())
    let pending!: Promise<void>
    await act(async () => {
      pending = result.current.retrySelectionAnswer('a')
      while (!finish) await new Promise(resolve => setTimeout(resolve, 0))
    })
    act(() => useChatStore.setState({ currentSessionId: 'other', messages: [] }))
    await act(async () => { finish({ id: 'x', role: 'assistant', content: '迟到的回复' }); await pending })
    expect(mocks.invoke).not.toHaveBeenCalled()
    expect(useChatStore.getState().messages).toEqual([])
  })
})
