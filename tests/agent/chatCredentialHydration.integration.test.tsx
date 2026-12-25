import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useAiChat } from '@/hooks/useAiChat'
import { useChatStore } from '@/stores/chatStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { DEFAULT_AI_CONFIG } from '@/services/ai/types'
import { resetAiClient } from '@/services/ai/aiClient'
import { resetSettingsSecretsHydrationForTest } from '@/services/settingsSecrets'
import { beginChatModelCatalog } from '@/services/ai/modelCapabilities'
import { singletonManager, SINGLETON_IDS } from '@/services/singletonPromise'
import type { ApiConnection } from '@/services/apiConnection'

const mocks = vi.hoisted(() => ({
  transport: vi.fn<(connection: ApiConnection, operation: string, init: { body: string; signal: AbortSignal }) => Promise<Response>>(),
  intake: vi.fn(async () => true),
  save: vi.fn(async () => {}),
  early: vi.fn(async () => []),
  configure: vi.fn<(connection: ApiConnection, change?: {migrateLegacy?:boolean; value?:string; importLegacy?:boolean}) => Promise<{ configId: string; configured: boolean }>>(),
}))
// Real chat hook, Agent executor, provider JSON/SSE adapter and settings store;
// only replace native transport/storage, never call a real endpoint.
vi.mock('@/hooks/useTauri', async original => ({ ...await original<typeof import('@/hooks/useTauri')>(), isTauri: () => true }))
vi.mock('@/services/externalHttp', async original => ({ ...await original<typeof import('@/services/externalHttp')>(), externalApiFetch: mocks.transport }))
vi.mock('@/services/secureStorage', async original => ({ ...await original<typeof import('@/services/secureStorage')>(), configureApiConnection: mocks.configure }))
vi.mock('@/services/memory/memoryIntake', () => ({ persistGlobalMemoryMessage: mocks.intake }))
vi.mock('@/services/memory/memoryWindowScheduler', () => ({
  setWindowSchedulerForegroundBusy: () => {}, scheduleGlobalWindowExtraction: async () => {},
}))
vi.mock('@/services/database/db', async original => ({ ...await original<typeof import('@/services/database/db')>(), isDatabaseReady: () => true }))
vi.mock('@/services/database/persistence', async original => ({ ...await original<typeof import('@/services/database/persistence')>(), loadEarlyChatMessages: mocks.early }))

const config = (model: string, baseUrl: string, credentialVersion = 1) => ({
  ...DEFAULT_AI_CONFIG, provider: 'custom' as const, baseUrl, chatModel: model,
  apiKeyConfigured: true, credentialVersion, streamEnabled: true,
})
const sse = (content: string) => new Response('data: ' + JSON.stringify({ choices: [{ delta: { content }, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n')
const first = { ...config('fixture-A', 'http://127.0.0.1:9876/v1'), apiKeyConfigured:false, credentialVersion:undefined, embedding:{...DEFAULT_AI_CONFIG.embedding, baseUrl:'https://embedding.invalid/v1', embeddingModel:''} }
function advertise(cfg: Parameters<typeof beginChatModelCatalog>[0], window: number) {
  beginChatModelCatalog(cfg)([{ id: cfg.chatModel, context_window: window }])
}
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

beforeEach(() => {
  mocks.transport.mockReset().mockImplementation(async () => sse('匿名回答'))
  mocks.early.mockClear()
  mocks.configure.mockReset().mockImplementation(async connection => ({ configId: connection.baseUrl, configured: connection.kind !== 'chat' }))
  mocks.intake.mockClear()
  mocks.save.mockClear()
  singletonManager.reset(SINGLETON_IDS.CHAT_AI)
  resetAiClient('chat')
  useSettingsStore.setState({ ai: first, aiContextOverrides: {}, knowledge: { ...useSettingsStore.getState().knowledge, autoMemoryExtractionEnabled: true } })
  advertise(first, 8192)
  resetSettingsSecretsHydrationForTest()
  useChatStore.setState({ currentSessionId: 'session-a', messages: [], streaming: false, error: null, draftInput: '', contextTags: [], agentTaskContext: null, saveCurrentSession: mocks.save })
})
afterEach(() => resetAiClient('chat'))

describe('ordinary chat real credential restoration', () => {
  it('fails closed when chat metadata IPC fails even if embedding succeeds; explicit retry restores chat', async () => {
    const configure = mocks.configure.getMockImplementation()!
    mocks.configure.mockImplementation(async (connection, change) => {
      if (connection.kind === 'chat') throw new Error('chat credentials unavailable')
      return configure(connection, change)
    })
    const { result } = renderHook(() => useAiChat())
    await act(async () => { await result.current.sendMessage('本地聊天尚未核对的材料') })
    expect(mocks.transport).not.toHaveBeenCalled()
    expect(useChatStore.getState().error).toBeTruthy()
    expect(useSettingsStore.getState().ai.embedding.apiKeyConfigured).toBe(true)
    mocks.configure.mockImplementation(configure)
    await act(async () => { await result.current.sendMessage('恢复后重新发送') })
    expect(mocks.transport).toHaveBeenCalledTimes(1)
    expect(useChatStore.getState().messages.at(-1)?.content).toBe('匿名回答')
  })

  it('fails closed even when the shared hydration itself rejects for every connection', async () => {
    mocks.configure.mockRejectedValue(new Error('secure store unavailable'))
    const { result } = renderHook(() => useAiChat())
    await act(async () => { await result.current.sendMessage('全部凭据读取失败') })
    expect(mocks.transport).not.toHaveBeenCalled()
    expect(useChatStore.getState().error).toBeTruthy()
  })

  it('rechecks a new target even if earlier shared hydration succeeded and was cached', async () => {
    const { result } = renderHook(() => useAiChat())
    await act(async () => { await result.current.sendMessage('A 已确认') })
    expect(mocks.transport).toHaveBeenCalledTimes(1)
    const next = 'http://127.0.0.1:9898/v1'
    const configure = mocks.configure.getMockImplementation()!
    mocks.configure.mockImplementation(async (connection, change) => {
      if (connection.kind === 'chat' && connection.baseUrl === next) throw new Error('B not verified')
      return configure(connection, change)
    })
    act(() => useSettingsStore.setState({ ai: { ...first, baseUrl: next, chatModel:'fixture-new' } }))
    await act(async () => { await result.current.sendMessage('B 不可复用 A 确认结果') })
    expect(mocks.transport).toHaveBeenCalledTimes(1)
    expect(useChatStore.getState().error).toBeTruthy()
    mocks.configure.mockImplementation(configure)
    await act(async () => { await result.current.sendMessage('B 重新确认后发送') })
    expect(mocks.transport).toHaveBeenCalledTimes(2)
    expect(mocks.transport.mock.calls[1][0].baseUrl).toBe(next)
  })

  it('does not block a confirmed chat when optional embedding metadata fails', async () => {
    const configure = mocks.configure.getMockImplementation()!
    mocks.configure.mockImplementation(async (connection, change) => {
      if (connection.kind === 'embedding') throw new Error('embedding unavailable')
      return configure(connection, change)
    })
    const { result } = renderHook(() => useAiChat())
    await act(async () => { await result.current.sendMessage('已经确认的聊天目标') })
    expect(mocks.transport).toHaveBeenCalledTimes(1)
    expect(useChatStore.getState().error).toBeNull()
  })

  it('permits a newly verified destination when only the earlier preset migration fails', async () => {
    const configure = mocks.configure.getMockImplementation()!
    mocks.configure.mockImplementation(async (connection, change) => {
      if (connection.kind === 'chat' && connection.baseUrl === first.baseUrl && change?.migrateLegacy) throw new Error('old preset legacy unavailable')
      return configure(connection, change)
    })
    const next = 'http://127.0.0.1:9899/v1'
    act(() => useSettingsStore.setState({ ai: { ...first, baseUrl: next, chatModel:'fixture-next' } }))
    const { result } = renderHook(() => useAiChat())
    await act(async () => { await result.current.sendMessage('新目标已核对') })
    expect(mocks.transport).toHaveBeenCalledTimes(1)
    expect(mocks.transport.mock.calls[0][0].baseUrl).toBe(next)
    expect(useChatStore.getState().error).toBeNull()
  })

  it('never lets a delayed old probe authorize a newly selected model or recipient', async () => {
    const gate = deferred<{ configId:string; configured:boolean }>()
    const configure = mocks.configure.getMockImplementation()!
    mocks.configure.mockImplementation(async (connection, change) => {
      if (connection.kind === 'chat' && !change?.migrateLegacy && connection.baseUrl === first.baseUrl) return gate.promise
      if (connection.kind === 'chat' && connection.baseUrl !== first.baseUrl) throw new Error('new recipient unavailable')
      return configure(connection, change)
    })
    const { result } = renderHook(() => useAiChat())
    let task!: Promise<void>
    act(() => { task = result.current.sendMessage('最初发送给 A') })
    await waitFor(() => expect(mocks.configure.mock.calls.some(([connection, change]) => connection.kind === 'chat' && !change?.migrateLegacy)).toBe(true))
    act(() => useSettingsStore.setState({ ai: { ...first, baseUrl:'http://127.0.0.1:9877/v1', chatModel:'fixture-B' } }))
    await act(async () => { gate.resolve({ configId:first.baseUrl, configured:false }); await task })
    expect(mocks.transport).not.toHaveBeenCalled()
    await act(async () => { await result.current.sendMessage('新的 B 尚未核对') })
    expect(mocks.transport).not.toHaveBeenCalled()
    expect(useChatStore.getState().error).toBeTruthy()
  })
})
