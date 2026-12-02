import { act, fireEvent, render, renderHook, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_AI_CONFIG } from '@/services/ai/types'
import { canRetrySelectionAnswer, useAiChat } from '@/hooks/useAiChat'
import { useChatStore } from '@/stores/chatStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { useAppStore } from '@/stores/appStore'
import { ChatBubble } from '@/components/ai/AiPanel'
import { parseSSEStream } from '@/services/ai/stream'
import { streamChatResponse } from '@/services/aiChatFlow'
import type { AgentResult, AgentRunRequest } from '@/services/agent/types'
import type { AiProvider } from '@/services/ai/types'
import { buildSelectionContextWindow, serializeSelectionContextWindow } from '@/services/agent/selectionContext'

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(async () => undefined),
  select: vi.fn(async () => [{ content: '旧回答', metadata: null }]),
  execute: vi.fn(async () => undefined),
  read: vi.fn(async (_name: string, _args: Record<string, unknown>): Promise<import('@/services/agent/executor').ToolExecutionResult> => {
    const result = JSON.stringify({ chunks: [
      { role: 'current', content: '选区', startLine: 2, endLine: 2, headingPath: [] },
      { role: 'before', content: '邻文', startLine: 1, endLine: 1, headingPath: [] },
    ], source: { kind: 'selection_context', filePath: 'C:/Temp/test.md', fileName: 'test.md' } })
    return { result, rawResult: result, status: 'success', hasTextOutsideSelection: true }
  }),
  answer: vi.fn(async (_request: unknown): Promise<{ id: string; role: string; content: string; incomplete?: boolean }> => ({
    id: 'x', role: 'assistant', content: '新回答',
  })),
  hash: vi.fn(async () => 'hash'),
  fileContent: '匿名正文',
  foregroundBusy: vi.fn(),
  searchMemory: vi.fn(async () => []),
  agent: vi.fn(async (_request: AgentRunRequest): Promise<AgentResult> => ({
    reason: 'completed', answer: '新回答', steps: [], toolCalls: 0,
  })),
}))

vi.mock('@tauri-apps/api/core', async importOriginal => ({
  ...await importOriginal<typeof import('@tauri-apps/api/core')>(), invoke: mocks.invoke,
}))
vi.mock('@/services/runtimeCapabilities', async importOriginal => ({
  ...await importOriginal<typeof import('@/services/runtimeCapabilities')>(), isWebRuntime: () => false,
}))
vi.mock('@/services/database/db', async importOriginal => ({
  ...await importOriginal<typeof import('@/services/database/db')>(), isDatabaseReady: () => true,
  getDatabase: () => ({ select: mocks.select, execute: mocks.execute }),
}))
vi.mock('@/services/ai/aiClient', async importOriginal => ({
  ...await importOriginal<typeof import('@/services/ai/aiClient')>(), isAiReady: () => true,
  isLocalApi: () => true, isEmbeddingReady: () => false, getEmbeddingConfig: () => null,
  getAiClient: () => ({ chat: mocks.answer }), initAiClient: () => ({}),
}))
vi.mock('@/services/settingsSecrets', () => ({ ensureSettingsSecretsHydrated: async () => {} }))
vi.mock('@/services/markdownFileOpenPolicy', () => ({
  readMarkdownFileForOpen: async () => mocks.fileContent,
  readRememberedMarkdownFileForOpen: async () => mocks.fileContent,
}))
vi.mock('@/services/rag/contentHash', async importOriginal => ({
  ...await importOriginal<typeof import('@/services/rag/contentHash')>(), createExactContentHash: mocks.hash,
}))
vi.mock('@/services/memory/memoryService', async importOriginal => ({
  ...await importOriginal<typeof import('@/services/memory/memoryService')>(), searchMemories: mocks.searchMemory,
}))
vi.mock('@/services/memory/memoryWindowScheduler', () => ({
  setWindowSchedulerForegroundBusy: mocks.foregroundBusy, scheduleGlobalWindowExtraction: async () => {},
}))
vi.mock('@/services/agent', async importOriginal => ({
  ...await importOriginal<typeof import('@/services/agent')>(), initAgent: () => {}, runAgent: mocks.agent,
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
  mocks.foregroundBusy.mockClear()
  mocks.searchMemory.mockClear()
  mocks.agent.mockClear()
  useAppStore.setState({ workspaceRoots: [] })
  mocks.invoke.mockReset().mockResolvedValue(undefined)
  mocks.select.mockClear()
  mocks.execute.mockClear()
  mocks.read.mockClear()
  mocks.hash.mockReset().mockResolvedValue('hash')
  mocks.fileContent = '匿名正文'
  mocks.answer.mockReset().mockResolvedValue({ id: 'x', role: 'assistant', content: '新回答' })
  useSettingsStore.setState({ ai: { ...DEFAULT_AI_CONFIG, baseUrl: 'http://127.0.0.1:1234', chatModel: 'test', streamEnabled: false } })
  useChatStore.setState({ currentSessionId: 's', streaming: false, retryingMessageId: null, error: null,
    messages: [
      { id: 'u', role: 'user', content: '解释这个', tags: [{ type: 'selection', title: 'test', filePath: 'C:/Temp/test.md',
        content: '选区', preview: '选区', selectionFrom: 2, selectionTo: 4, selectionDocumentVersion: 'hash' }] },
      { id: 'a', parentId: 'u', role: 'assistant', content: '旧回答', selectionContextAttempted: false },
    ] })
})

function openWorkspace(name: string) {
  useAppStore.setState({ workspaceRoots: [{ id: name, path: 'C:/Temp/' + name, name }] })
}

const fixtureTag = { id: 's', type: 'selection' as const, title: 'test', filePath: 'C:/Temp/test.md',
  content: '匿名正', preview: '匿名正', selectionFrom: 0, selectionTo: 3 }

describe('聊天请求归属', () => {
  it.each(['版本准备', 'Direct', 'Agent', '重答'] as const)('切换工作区后继续完成 %s', async phase => {
    const { result } = renderHook(() => useAiChat())
    const paused = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    const wait = async <T,>(value: T) => {
      paused.resolve()
      await resume.promise
      return value
    }
    const answer = { id: 'x', role: 'assistant', content: '工作区切换后的回复' }
    act(() => openWorkspace('original'))
    if (phase === '版本准备') mocks.hash.mockImplementationOnce(() => wait('hash'))
    if (phase === 'Direct' || phase === '重答') mocks.answer.mockImplementationOnce(() => wait(answer))
    if (phase === 'Agent') mocks.agent.mockImplementationOnce(() => wait({
      reason: 'completed', answer: answer.content, steps: [], toolCalls: 0,
    }))

    let pending!: Promise<void>
    await act(async () => {
      pending = phase === '重答' ? result.current.retrySelectionAnswer('a')
        : result.current.sendMessage('请回答', phase === 'Agent', phase === '版本准备' ? [fixtureTag] : undefined)
      await paused.promise
    })
    act(() => openWorkspace('other'))
    expect(useChatStore.getState().streaming).toBe(true)
    expect(mocks.foregroundBusy).toHaveBeenLastCalledWith(true)
    await act(async () => { resume.resolve(); await pending })
    expect(useChatStore.getState().currentSessionId).toBe('s')
    expect(useChatStore.getState().messages.at(-1)?.content)
      .toBe(phase === '版本准备' ? '新回答' : answer.content)
    expect(useChatStore.getState().streaming).toBe(false)
    expect(mocks.foregroundBusy).toHaveBeenLastCalledWith(false)
    await act(async () => { await result.current.sendMessage('下一条') })
    expect(useChatStore.getState().messages.at(-1)?.content).toBe('新回答')
  })

  it.each(['停止', '切换会话'] as const)('%s 在准备阶段立即释放状态，迟到回调保留新请求所有权', async mode => {
    const { result } = renderHook(() => useAiChat())
    const oldHash = Promise.withResolvers<string>()
    const nextAnswer = Promise.withResolvers<{ id: string; role: string; content: string }>()
    const modelStarted = Promise.withResolvers<void>()
    mocks.hash.mockImplementationOnce(() => oldHash.promise)
    mocks.answer.mockImplementationOnce(() => { modelStarted.resolve(); return nextAnswer.promise })
    let oldRequest!: Promise<void>
    act(() => { oldRequest = result.current.sendMessage('旧请求', false, [fixtureTag]) })
    act(() => {
      if (mode === '停止') result.current.cancelStream()
      else useChatStore.getState().clearMessages()
    })
    expect(useChatStore.getState().streaming).toBe(false)
    expect(mocks.foregroundBusy).toHaveBeenLastCalledWith(false)

    let newRequest!: Promise<void>
    await act(async () => {
      newRequest = result.current.sendMessage('新请求')
      await modelStarted.promise
    })
    await act(async () => { oldHash.resolve('hash'); await oldRequest })
    expect(useChatStore.getState().streaming).toBe(true)
    expect(mocks.foregroundBusy).toHaveBeenLastCalledWith(true)
    expect(mocks.answer).toHaveBeenCalledTimes(1)
    await act(async () => {
      nextAnswer.resolve({ id: 'x', role: 'assistant', content: '新请求完成' })
      await newRequest
    })
    expect(useChatStore.getState().messages.at(-1)?.content).toBe('新请求完成')
    expect(mocks.foregroundBusy.mock.calls).toEqual([[true], [false], [true], [false]])
  })

  it('工作区存在与否都只查全局记忆', async () => {
    const { result } = renderHook(() => useAiChat())
    await act(async () => { await result.current.sendMessage('查询我的记忆') })
    act(() => openWorkspace('other'))
    await act(async () => { await result.current.sendMessage('查询我的记忆') })
    expect(mocks.searchMemory).toHaveBeenCalledTimes(2)
    for (const args of mocks.searchMemory.mock.calls as unknown[][]) {
      expect(args[1]).toMatchObject({ scopeType: 'global' })
      expect(args[1]).not.toHaveProperty('scopeKey')
    }
  })

  it('重答事务已开始时换会话，提交仍只归属原会话', async () => {
    const committed = Promise.withResolvers<undefined>()
    const started = Promise.withResolvers<void>()
    mocks.invoke.mockImplementationOnce(() => { started.resolve(); return committed.promise })
    const { result } = renderHook(() => useAiChat())
    let pending!: Promise<void>
    await act(async () => {
      pending = result.current.retrySelectionAnswer('a')
      await started.promise
    })
    expect(mocks.invoke).toHaveBeenCalledWith('replace_chat_answer_transaction', {
      request: expect.objectContaining({ sessionId: 's', messageId: 'a', parentId: 'u' }),
    })
    act(() => useChatStore.getState().clearMessages())
    expect(useChatStore.getState().streaming).toBe(false)
    expect(mocks.foregroundBusy).toHaveBeenLastCalledWith(false)
    await act(async () => { committed.resolve(undefined); await pending })
    expect(useChatStore.getState().messages).toEqual([])
  })

  it.each(['只在当前项目记住这条约定', '查询当前工作区的长期记忆'])('明确要求项目范围时返回范围提示：%s', async content => {
    const { result } = renderHook(() => useAiChat())
    await act(async () => { await result.current.sendMessage(content) })
    expect(useChatStore.getState().messages.at(-1)?.content).toContain('聊天仅支持检索和保存全局记忆')
    expect(mocks.answer).not.toHaveBeenCalled()
    expect(mocks.agent).not.toHaveBeenCalled()
    expect(useChatStore.getState().streaming).toBe(false)
  })
})

describe('选区邻文重答', () => {
  it('表格内单元格的选区可使用同一语义块中的邻文重答', async () => {
    const content = '| 功能 | 说明 |\n| --- | --- |\n| 标签栏工具 | 简化操作 |\n'
    const from = content.indexOf('标签栏工具')
    const window = buildSelectionContextWindow(content, { from, to: from + '标签栏工具'.length }, true)!
    expect(window.chunks.map(chunk => chunk.role)).toEqual(['current'])
    const raw = serializeSelectionContextWindow(window)
    mocks.fileContent = content
    mocks.read.mockResolvedValueOnce({ result: raw, rawResult: raw, status: 'success', hasTextOutsideSelection: window.hasTextOutsideSelection })
    const parent = useChatStore.getState().messages[0]
    useChatStore.getState().updateMessage('u', { tags: [{ ...parent.tags![0], content: '标签栏工具', selectionFrom: from, selectionTo: from + '标签栏工具'.length }] })
    const { result } = renderHook(() => useAiChat())
    await act(async () => { await result.current.retrySelectionAnswer('a') })
    expect(mocks.answer).toHaveBeenCalledOnce()
    expect(JSON.stringify(mocks.answer.mock.calls[0][0])).toContain('简化操作')
  })

  it.each([
    ['段落', '这段正文包含目标词和相关说明。'],
    ['列表', '- 目标词：相关说明\n- 另一项：补充信息'],
    ['代码块', '```text\n目标词：相关说明\n```'],
    ['引用块', '> 目标词：相关说明'],
    ['公式块', '$$\n目标词 + 相关说明\n$$'],
    ['HTML 块', '<div>目标词：相关说明</div>'],
  ])('%s局部选区可使用当前语义块的其他内容重答', async (_type, content) => {
    const from = content.indexOf('目标词')
    const window = buildSelectionContextWindow(content, { from, to: from + '目标词'.length }, true)!
    expect(window.chunks.map(chunk => chunk.role)).toEqual(['current'])
    const raw = serializeSelectionContextWindow(window)
    mocks.fileContent = content
    mocks.read.mockResolvedValueOnce({ result: raw, rawResult: raw, status: 'success', hasTextOutsideSelection: window.hasTextOutsideSelection })
    const parent = useChatStore.getState().messages[0]
    useChatStore.getState().updateMessage('u', { tags: [{ ...parent.tags![0], content: '目标词', selectionFrom: from, selectionTo: from + '目标词'.length }] })
    const { result } = renderHook(() => useAiChat())
    await act(async () => { await result.current.retrySelectionAnswer('a') })
    expect(mocks.answer).toHaveBeenCalledOnce()
    expect(JSON.stringify(mocks.answer.mock.calls[0][0])).toContain('相关说明')
  })

  it('仅返回选区自身且没有其他内容时仍提示读取失败', async () => {
    mocks.fileContent = '前缀选区'
    const raw = JSON.stringify({ chunks: [{ role: 'current', content: '选区' }] })
    mocks.read.mockResolvedValueOnce({ result: raw, rawResult: raw, status: 'success', hasTextOutsideSelection: false })
    mocks.read.mockResolvedValueOnce({ result: '无新增语义块', rawResult: '无新增语义块', status: 'success' })
    const { result } = renderHook(() => useAiChat())
    await act(async () => { await result.current.retrySelectionAnswer('a') })
    expect(mocks.answer).not.toHaveBeenCalled()
    expect(mocks.invoke).not.toHaveBeenCalled()
    expect(useChatStore.getState().error).toContain('未读取到有效邻文')
  })

  it.each(['', '# 设备\n\n'])('一级只读到选区时补读二级，模型收到新增邻文且不能再读（%j）', async (prefix) => {
    const selected = prefix + '设备说明'.repeat(100)
    const neighbor = '设备说明和详细参数。'.repeat(40)
    const content = selected + '\n\n' + neighbor
    const range = { from: 0, to: selected.length }
    mocks.fileContent = content
    for (const level of [1, 2] as const) {
      const window = buildSelectionContextWindow(content, range, true, level)!
      expect(window.chunks.map(chunk => chunk.role)).toEqual([level === 1 ? 'current' : 'after'])
      const raw = serializeSelectionContextWindow(window)
      mocks.read.mockResolvedValueOnce({ result: raw, rawResult: raw, status: 'success', hasTextOutsideSelection: window.hasTextOutsideSelection })
    }
    const [parent] = useChatStore.getState().messages
    useChatStore.getState().updateMessage('u', { tags: [{
      ...parent.tags![0], content: selected, selectionFrom: range.from, selectionTo: range.to,
    }] })
    const { result } = renderHook(() => useAiChat())
    await act(async () => { await result.current.retrySelectionAnswer('a') })
    expect(mocks.read.mock.calls.map(call => call[1])).toEqual([
      { level: 1, direction: 'auto' }, { level: 2, direction: 'auto' },
    ])
    expect(mocks.answer).toHaveBeenCalledOnce()
    const request = mocks.answer.mock.calls[0][0]
    expect(JSON.stringify(request)).toContain(neighbor)
    expect(JSON.stringify(request)).not.toContain('hasTextOutsideSelection')
    expect(request).not.toHaveProperty('tools')
    expect(mocks.invoke).toHaveBeenCalledOnce()
  })

  it('两级读取间文档版本变化时停止重答并提示重新选择', async () => {
    const raw = JSON.stringify({ chunks: [{ role: 'current', content: '选区' }] })
    const error = '读取选区上下文失败：文档内容已变化，请重新选择目标文本。'
    mocks.read.mockResolvedValueOnce({ result: raw, rawResult: raw, status: 'success', hasTextOutsideSelection: false })
    mocks.read.mockResolvedValueOnce({ result: error, rawResult: error, status: 'tool_error' })
    const { result } = renderHook(() => useAiChat())
    await act(async () => { await result.current.retrySelectionAnswer('a') })
    expect(mocks.answer).not.toHaveBeenCalled()
    expect(useChatStore.getState().error).toContain('文档内容已变化')
  })
  it.each(['', 'length', 'content_filter', 'error', 'error-frame'])('流不完整时拒绝提交部分回复（%s）', async (reason) => {
    const error = reason.startsWith('error') ? { message: '上游响应中断' } : undefined
    const event = { error, choices: reason === 'error-frame' ? [] : [{ finish_reason: reason }] }
    const data = 'data: {"choices":[{"delta":{"content":"半句"}}]}\n\n'
      + (reason ? `data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n` : '')
    const client = { streamChat: () => parseSSEStream(new Response(data)) } as unknown as AiProvider
    const request = { client, messages: [{ role: 'user' as const, content: '问题' }], streamEnabled: true,
      isCancelled: () => false, onUpdate: () => {} }
    await expect(streamChatResponse({ ...request, requireCompleteAnswer: true })).rejects.toThrow('模型回复中断')
    await expect(streamChatResponse(request)).resolves.toMatchObject({ content: '半句' })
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

  it('另一个会话的后台保存失败后仍可重答已落库的回复', async () => {
    const targetSession = useChatStore.getState()
    const knowledge = useSettingsStore.getState().knowledge
    useSettingsStore.setState({ knowledge: { ...knowledge, autoMemoryExtractionEnabled: false } })
    useChatStore.setState({ currentSessionId: 'other', messages: [],
      saveCurrentSession: vi.fn().mockRejectedValue(new Error('临时写入失败')) })
    try {
      const { result } = renderHook(() => useAiChat())
      await act(async () => { await result.current.sendMessage('你好') })
      expect(useChatStore.getState().saveCurrentSession).toHaveBeenCalledOnce()
      act(() => useChatStore.setState(targetSession))
      await act(async () => { await result.current.retrySelectionAnswer('a') })
      expect(mocks.invoke).toHaveBeenCalledWith('replace_chat_answer_transaction', expect.objectContaining({
        request: expect.objectContaining({ sessionId: 's', messageId: 'a' }),
      }))
    } finally {
      useSettingsStore.setState({ knowledge })
      useChatStore.setState({ saveCurrentSession: targetSession.saveCurrentSession })
    }
  })

  it('选区读取失败时不请求模型', async () => {
    mocks.read.mockResolvedValueOnce({ result: '文档已变化', rawResult: '文档已变化', status: 'tool_error' })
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

  it('非流式回复被截断时保留原回复', async () => {
    mocks.answer.mockResolvedValueOnce({ id: 'x', role: 'assistant', content: '半句', incomplete: true })
    const { result } = renderHook(() => useAiChat())
    await act(async () => { await result.current.retrySelectionAnswer('a') })
    expect(mocks.invoke).not.toHaveBeenCalled()
    expect(useChatStore.getState().messages[1].content).toBe('旧回答')
    expect(useChatStore.getState().error).toContain('模型回复中断')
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
