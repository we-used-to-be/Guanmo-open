import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useAiChat } from '@/hooks/useAiChat'
import { useChatStore } from '@/stores/chatStore'
import { useSettingsStore, syncDesktopCredential, isChatCredentialWritePending } from '@/stores/settingsStore'
import { DEFAULT_AI_CONFIG, type ChatMessage, type ModelMessage } from '@/services/ai/types'
import { resetAiClient } from '@/services/ai/aiClient'
import { beginChatModelCatalog } from '@/services/ai/modelCapabilities'
import { estimateRequestTokens } from '@/services/ai/contextBudget'
import { singletonManager, SINGLETON_IDS } from '@/services/singletonPromise'
import type { ApiConnection } from '@/services/apiConnection'

type WireBody = { model: string; messages: ModelMessage[]; stream: boolean; max_tokens: number; tools?: Parameters<typeof estimateRequestTokens>[1] }
const mocks = vi.hoisted(() => ({
  transport: vi.fn<(connection: ApiConnection, operation: string, init: { body: string; signal: AbortSignal }) => Promise<Response>>(),
  hydrate: vi.fn(async () => {}),
  intake: vi.fn(async () => true),
  save: vi.fn(async () => {}),
  early: vi.fn(async () => []),
  configure: vi.fn<() => Promise<{ configId: string; configured: boolean }>>(),
}))
// Real chat hook, Agent executor, provider JSON/SSE adapter and settings store;
// only replace native transport/storage, never call a real endpoint.
vi.mock('@/hooks/useTauri', async original => ({ ...await original<typeof import('@/hooks/useTauri')>(), isTauri: () => true }))
vi.mock('@/services/externalHttp', async original => ({ ...await original<typeof import('@/services/externalHttp')>(), externalApiFetch: mocks.transport }))
vi.mock('@/services/secureStorage', async original => ({ ...await original<typeof import('@/services/secureStorage')>(), configureApiConnection: mocks.configure }))
vi.mock('@/services/settingsSecrets', () => ({ ensureChatSecretsHydrated: mocks.hydrate }))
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
const wire = (index: number) => JSON.parse(mocks.transport.mock.calls[index][2].body) as WireBody
const sse = (content: string) => new Response('data: ' + JSON.stringify({ choices: [{ delta: { content }, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n')
const json = (content: string) => new Response(JSON.stringify({ id: 'fixture', choices: [{ message: { content }, finish_reason: 'stop' }] }))
const payload = (body: WireBody) => body.messages.map(message => message.content).join('\n')
const first = config('fixture-A', 'https://fixture-a.invalid/v1')
const second = config('fixture-B', 'https://fixture-b.invalid/v1', 2)
function advertise(cfg: typeof first, window: number) {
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
  mocks.hydrate.mockReset().mockResolvedValue(undefined)
  mocks.early.mockClear()
  mocks.configure.mockReset().mockResolvedValue({ configId: 'fixture', configured: true })
  mocks.intake.mockClear()
  mocks.save.mockClear()
  singletonManager.reset(SINGLETON_IDS.CHAT_AI)
  resetAiClient('chat')
  useSettingsStore.setState({ ai: first, aiContextOverrides: {}, knowledge: { ...useSettingsStore.getState().knowledge, autoMemoryExtractionEnabled: true } })
  advertise(first, 8192)
  advertise(second, 32768)
  useChatStore.setState({ currentSessionId: 'session-a', messages: [], streaming: false, error: null, draftInput: '', contextTags: [], agentTaskContext: null, saveCurrentSession: mocks.save })
})
afterEach(() => resetAiClient('chat'))

describe('ordinary chat real request lifecycle (synthetic native transport)', () => {
  it('sends compressed long history and the real current question through the actual provider, without mutating stored original turns', async () => {
    const marker = '必须保留红色，不能使用蓝色。'
    const history: ChatMessage[] = Array.from({ length: 18 }, (_, index): ChatMessage[] => [
      { role: 'user', id: 'u' + index, sessionId: 'session-a', content: index === 0 ? marker : '历史提问 ' + index },
      { role: 'assistant', id: 'a' + index, parentId: 'u' + index, sessionId: 'session-a', content: '历史回复 ' + index + '。段落信息。'.repeat(115) },
    ]).flat()
    useChatStore.setState({ messages: history })
    const original = JSON.stringify(history)
    mocks.transport.mockImplementation(async (_connection, operation, init) => {
      expect(operation).toBe('chat')
      const request = JSON.parse(init.body) as WireBody
      expect(estimateRequestTokens(request.messages, request.tools) + request.max_tokens).toBeLessThanOrEqual(8192)
      if (!request.stream) {
        expect(payload(request)).toContain(marker)
        return json(JSON.stringify({ goals: [], constraints: [marker], corrections: [], conclusions: [], pending: [], evidence: [] }))
      }
      return sse('最终使用红色')
    })
    const { result } = renderHook(() => useAiChat())
    await act(async () => { await result.current.sendMessage('当前要如何实现？') })
    expect(mocks.transport).toHaveBeenCalledTimes(2)
    expect(wire(0).stream).toBe(false)
    expect(wire(1).stream).toBe(true)
    expect(payload(wire(1))).toContain(marker)
    expect(payload(wire(1))).toContain('当前要如何实现？')
    expect(payload(wire(1))).toContain('历史提问 17')
    expect(useChatStore.getState().messages.at(-1)?.content).toBe('最终使用红色')
    expect(JSON.stringify(useChatStore.getState().messages.slice(0, history.length))).toBe(original)
  })

  it('switches destination, model and manual budget together on the next normal send', async () => {
    const { result } = renderHook(() => useAiChat())
    await act(async () => { await result.current.sendMessage('问 A') })
    act(() => {
      useSettingsStore.getState().updateAiConfig({ chatModel: second.chatModel })
      // Native credential metadata refresh is deliberately isolated, not a real key.
      useSettingsStore.setState({ ai: second })
      useSettingsStore.getState().setAiContextWindow(second, 8192)
    })
    await act(async () => { await result.current.sendMessage('问 B', false, undefined, undefined, 'on') })
    expect(mocks.transport).toHaveBeenCalledTimes(2)
    expect(mocks.transport.mock.calls[0][0].baseUrl).toBe(first.baseUrl)
    expect(mocks.transport.mock.calls[1][0].baseUrl).toBe(second.baseUrl)
    expect(wire(0).model).toBe(first.chatModel)
    expect(wire(1).model).toBe(second.chatModel)
    expect(estimateRequestTokens(wire(1).messages, wire(1).tools) + wire(1).max_tokens).toBeLessThanOrEqual(8192)
    expect(payload(wire(1))).toContain('问 B')
    expect(useChatStore.getState().error).toBeNull()
  })

  it('does not silently send an accepted request to a changed recipient while credential hydration is pending', async () => {
    const gate = deferred<void>()
    mocks.hydrate.mockImplementationOnce(() => gate.promise)
    const { result } = renderHook(() => useAiChat())
    let task!: Promise<void>
    act(() => { task = result.current.sendMessage('仅授权发送给 A 的材料') })
    await waitFor(() => expect(mocks.hydrate).toHaveBeenCalledTimes(1))
    act(() => {
      useSettingsStore.getState().updateAiConfig({ chatModel: second.chatModel })
      useSettingsStore.setState({ ai: second })
    })
    await act(async () => { gate.resolve(undefined); await task })
    // The accepted request belongs to A: abort or keep A's immutable recipient.
    expect(mocks.transport.mock.calls.every(([destination]) => destination.baseUrl === first.baseUrl)).toBe(true)
    if (mocks.transport.mock.calls.length) expect(wire(0).model).toBe(first.chatModel)
    expect(useChatStore.getState().streaming).toBe(false)
    await act(async () => { await result.current.sendMessage('切换后向 B 提问') })
    const latest = mocks.transport.mock.calls.at(-1)!
    expect(latest[0].baseUrl).toBe(second.baseUrl)
    expect(JSON.parse(latest[2].body).model).toBe(second.chatModel)
  })

  it('allows first hydration of unknown credential metadata at the same authorized recipient', async () => {
    useSettingsStore.setState({ ai: { ...first, apiKeyConfigured: false, credentialVersion: undefined } })
    mocks.hydrate.mockImplementationOnce(async () => {
      useSettingsStore.getState().applyDesktopCredentialStatus('chat', true, 1)
    })
    const { result } = renderHook(() => useAiChat())
    await act(async () => { await result.current.sendMessage('首轮提问') })
    expect(mocks.transport).toHaveBeenCalledTimes(1)
    expect(mocks.transport.mock.calls[0][0].baseUrl).toBe(first.baseUrl)
    expect(useChatStore.getState().messages.at(-1)?.content).toBe('匿名回答')
    expect(useChatStore.getState().error).toBeNull()
  })

  it('cancels during a change to the active model window without letting the stale response overwrite the draft', async () => {
    const old = deferred<Response>()
    mocks.transport.mockImplementationOnce(() => old.promise)
    const { result } = renderHook(() => useAiChat())
    let task!: Promise<void>
    act(() => { task = result.current.sendMessage('窗口切换前的问题') })
    await waitFor(() => expect(mocks.transport).toHaveBeenCalledTimes(1))
    act(() => {
      useSettingsStore.getState().setAiContextWindow(second, 16384)
      useChatStore.getState().setDraftInput('窗口切换期间的新草稿')
    })
    expect(mocks.transport.mock.calls[0][2].signal.aborted).toBe(false)
    act(() => useSettingsStore.getState().setAiContextWindow(first, 16384))
    expect(mocks.transport.mock.calls[0][2].signal.aborted).toBe(true)
    await act(async () => { old.resolve(sse('窗口调整前迟到的答复')); await task })
    expect(useChatStore.getState().draftInput).toBe('窗口切换期间的新草稿')
    expect(JSON.stringify(useChatStore.getState().messages)).not.toContain('窗口调整前迟到的答复')
    expect(mocks.save).not.toHaveBeenCalled()
  })

  it('cancels an in-flight ordinary request when the same destination replaces its known credential epoch', async () => {
    const old = deferred<Response>()
    mocks.transport.mockImplementationOnce(() => old.promise)
    const { result } = renderHook(() => useAiChat())
    let task!: Promise<void>
    act(() => { task = result.current.sendMessage('旧凭据请求') })
    await waitFor(() => expect(mocks.transport).toHaveBeenCalledTimes(1))
    act(() => useSettingsStore.getState().applyDesktopCredentialStatus('chat', true, 2))
    const oldSignalAborted = mocks.transport.mock.calls[0][2].signal.aborted
    await act(async () => { old.resolve(sse('旧凭据迟到内容')); await task })
    expect(oldSignalAborted).toBe(true)
    expect(JSON.stringify(useChatStore.getState().messages)).not.toContain('旧凭据迟到内容')
    expect(mocks.save).not.toHaveBeenCalled()
    expect(useChatStore.getState().streaming).toBe(false)
    await act(async () => { await result.current.sendMessage('新凭据请求') })
    expect(mocks.transport).toHaveBeenCalledTimes(2)
    expect(wire(1).model).toBe(first.chatModel)
  })

  it.each([true, false])('invalidates old requests before native key mutation resolves and blocks ambiguous sends (save succeeds=%s)', async succeeds => {
    const old = deferred<Response>(), save = deferred<{ configId: string; configured: boolean }>()
    mocks.transport.mockImplementationOnce(() => old.promise)
    mocks.configure.mockImplementationOnce(() => save.promise)
    const { result } = renderHook(() => useAiChat())
    let task!: Promise<void>, mutation!: Promise<boolean>
    act(() => { task = result.current.sendMessage('保存新凭据前发出的请求') })
    await waitFor(() => expect(mocks.transport).toHaveBeenCalledTimes(1))
    act(() => { mutation = syncDesktopCredential('chat', { value: 'synthetic-nonsecret' }) })
    const abortedDuringWrite = mocks.transport.mock.calls[0][2].signal.aborted
    const epochDuringWrite = useSettingsStore.getState().ai.credentialVersion
    // Model must not use unknown credentials even before native metadata arrives.
    await act(async () => { await result.current.sendMessage('凭据未确认期间的请求') })
    const sentDuringWrite = mocks.transport.mock.calls.length
    const saved = mutation.catch(() => false)
    await act(async () => {
      if (succeeds) save.resolve({ configId: 'fixture', configured: true })
      else save.reject(new Error('fixture write failed'))
      await saved
      old.resolve(sse('不应保存的旧凭据内容'))
      await task
    })
    expect(abortedDuringWrite).toBe(true)
    expect(epochDuringWrite).toBe(1) // do not invent native metadata while saving
    expect(sentDuringWrite).toBe(1)
    expect(await saved).toBe(succeeds)
    expect(mocks.save).not.toHaveBeenCalled()
    expect(JSON.stringify(useChatStore.getState().messages)).not.toContain('不应保存的旧凭据内容')
    expect(useSettingsStore.getState().ai.apiKeyConfigured).toBe(true)
    await act(async () => { await result.current.sendMessage('保存结束后重新发送') })
    expect(mocks.transport).toHaveBeenCalledTimes(2)
  })

  it('keeps a failed and unconfirmed mutation blocked until a later metadata probe confirms the destination', async () => {
    mocks.configure.mockRejectedValueOnce(new Error('write outcome unknown')).mockRejectedValueOnce(new Error('probe unavailable'))
    const { result } = renderHook(() => useAiChat())
    await act(async () => { await expect(syncDesktopCredential('chat', { remove: true })).rejects.toThrow('write outcome unknown') })
    expect(isChatCredentialWritePending()).toBe(true)
    expect(useSettingsStore.getState().ai.credentialVersion).toBe(1)
    // Native normalize strips trailing slashes; a cosmetic address edit must
    // not turn the same unconfirmed stored credential into a usable one.
    act(() => useSettingsStore.setState({ ai: { ...first, baseUrl: first.baseUrl + '/' } }))
    expect(isChatCredentialWritePending()).toBe(true)
    await act(async () => { await result.current.sendMessage('还未确认凭据，禁止发送') })
    expect(mocks.transport).not.toHaveBeenCalled()
    await act(async () => { await syncDesktopCredential('chat') })
    expect(isChatCredentialWritePending()).toBe(false)
    expect(useSettingsStore.getState().ai.credentialVersion).toBeGreaterThan(1)
    await act(async () => { await result.current.sendMessage('重新确认后发送') })
    expect(mocks.transport).toHaveBeenCalledTimes(1)
  })

  it('does not reopen the sending boundary between two queued same-recipient writes', async () => {
    const a = deferred<{ configId: string; configured: boolean }>(), b = deferred<{ configId: string; configured: boolean }>()
    mocks.configure.mockImplementationOnce(() => a.promise).mockImplementationOnce(() => b.promise)
    const { result } = renderHook(() => useAiChat())
    let firstWrite!: Promise<boolean>, secondWrite!: Promise<boolean>
    act(() => {
      firstWrite = syncDesktopCredential('chat', { value: 'synthetic-first' })
      secondWrite = syncDesktopCredential('chat', { value: 'synthetic-second' })
    })
    await waitFor(() => expect(mocks.configure).toHaveBeenCalledTimes(1))
    await act(async () => { a.resolve({ configId: 'fixture', configured: true }); expect(await firstWrite).toBe(false) })
    expect(mocks.configure).toHaveBeenCalledTimes(2)
    expect(isChatCredentialWritePending()).toBe(true)
    await act(async () => { await result.current.sendMessage('两次保存之间禁止发送') })
    expect(mocks.transport).not.toHaveBeenCalled()
    await act(async () => { b.resolve({ configId: 'fixture', configured: true }); expect(await secondWrite).toBe(true) })
    expect(isChatCredentialWritePending()).toBe(false)
    expect(useSettingsStore.getState().ai.credentialVersion).toBeGreaterThan(1)
    await act(async () => { await result.current.sendMessage('两次保存结束后发送') })
    expect(mocks.transport).toHaveBeenCalledTimes(1)
  })

  it('ignores a cancelled ordinary chat response even if the transport delivers it after a new request begins, preserving the new draft', async () => {
    const old = deferred<Response>(), next = deferred<Response>()
    mocks.transport.mockImplementationOnce(() => old.promise).mockImplementationOnce(() => next.promise)
    const { result } = renderHook(() => useAiChat())
    let taskA!: Promise<void>, taskB!: Promise<void>
    act(() => { taskA = result.current.sendMessage('请求 A') })
    await waitFor(() => expect(mocks.transport).toHaveBeenCalledTimes(1))
    act(() => {
      result.current.cancelStream()
      useChatStore.getState().setDraftInput('待发新草稿')
      taskB = result.current.sendMessage('请求 B')
    })
    await waitFor(() => expect(mocks.transport).toHaveBeenCalledTimes(2))
    expect(mocks.transport.mock.calls[0][2].signal.aborted).toBe(true)
    await act(async () => { old.resolve(sse('不应出现的迟到回答')); await taskA })
    expect(useChatStore.getState().streaming).toBe(true)
    expect(JSON.stringify(useChatStore.getState().messages)).not.toContain('不应出现的迟到回答')
    expect(mocks.save).not.toHaveBeenCalled()
    await act(async () => { next.resolve(sse('有效回答 B')); await taskB })
    expect(useChatStore.getState().messages.at(-1)?.content).toBe('有效回答 B')
    expect(useChatStore.getState().draftInput).toBe('待发新草稿')
    expect(mocks.save).toHaveBeenCalledTimes(1)
    expect(useChatStore.getState().streaming).toBe(false)
  })
})
