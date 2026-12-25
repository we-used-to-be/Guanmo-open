import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { webcrypto } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import WebApp from '@/WebApp'
import WebSettingsPage from '@/web/WebSettingsPage'
import * as webAiClient from '@/web/webAiClient'
import { useEditorStore } from '@/stores/editorStore'
import { useChatStore } from '@/stores/chatStore'
import { useAppStore } from '@/stores/appStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { useToastStore } from '@/stores/toastStore'
import { requestWebAiChat, resolveWebChatCompletionsUrl, resolveWebChatTarget, testWebAiConnection } from '@/web/webAiClient'
import { OpenAICompatibleProvider } from '@/services/ai/providers/openaiCompatible'
import { parseSSEStream } from '@/services/ai/stream'
import { bindUnboundWebChatKey, cancelWebChatBinding, getWebSecretRuntimeState, persistWebApiKeys, setWebChatApiKeyForTarget, setWebSessionApiKeys, unlockWebApiKeys } from '@/web/webSecretRuntime'
import {
  saveEncryptedWebApiKeys,
  unlockEncryptedWebApiKeys,
  WEB_API_KEY_STORAGE_KEY,
  WEB_PLAINTEXT_API_KEYS_STORAGE_KEY,
} from '@/web/webSecretStorage'

beforeEach(() => {
  vi.stubEnv('MODE', 'web')
  setWebSessionApiKeys({ chatApiKey: '', webSearchApiKey: '' })
  useToastStore.setState({ toasts: [], timers: new Map() })
  useSettingsStore.setState((state) => ({
    editor: { ...state.editor, autoSendAiShortcut: true, defaultOpenMode: 'preview' },
  }))
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

function configureWebChat(baseUrl: string, apiKey: string) {
  const protocol = 'openai-chat'
  useSettingsStore.setState((state) => ({ ai: { ...state.ai, protocol, baseUrl, apiKey } }))
  setWebChatApiKeyForTarget(apiKey, resolveWebChatTarget(protocol, baseUrl))
}

describe('Web AI transport', () => {
  it('错误响应体读取被取消时保留取消语义且不泄露异常内容', async () => {
    configureWebChat('https://example.com/v1', 'anonymous-key-canary')
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(new ReadableStream({
      pull(controller) { controller.error(new DOMException('anonymous-key-canary', 'AbortError')) },
    }), { status: 403 })))
    const error = await webAiClient.requestWebChatResponse('https://example.com/v1', { body: '{}' }).catch((value: unknown) => value)
    expect(error).toMatchObject({ name: 'AbortError' })
    expect(String(error)).not.toContain('anonymous-key-canary')
  })
  it('桌面 SSE 跳过异常结构并继续读取后续事件', async () => {
    const chunks = []
    for await (const chunk of parseSSEStream(new Response('data: null\n\ndata: {"choices":[{"delta":{"tool_calls":[null]}}]}\n\ndata: [DONE]\n\n'))) chunks.push(chunk)
    expect(chunks[chunks.length - 1]).toMatchObject({ done: true })
  })
  it('共享 SSE 解析器默认保留桌面端对畸形事件的容错', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const chunks = []
      for await (const chunk of parseSSEStream(new Response(
        'data: invalid anonymous-key-canary {\n\ndata: [DONE]\n\n',
        { status: 200 },
      ))) chunks.push(chunk)
      expect(chunks[chunks.length - 1]).toMatchObject({ done: true })
      expect(JSON.stringify(warn.mock.calls)).not.toContain('anonymous-key-canary')
    } finally {
      warn.mockRestore()
    }
  })

  it('网页聊天限制响应大小并拒绝非安全 API 地址', async () => {
    const previous = useSettingsStore.getState().ai
    const config = { ...previous, baseUrl: 'https://example.com/v1', apiKey: 'session-key' }
    useSettingsStore.setState({ ai: config })
    setWebChatApiKeyForTarget(config.apiKey, resolveWebChatTarget(config.protocol, config.baseUrl))
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('oversize', { headers: { 'content-length': String(2 * 1024 * 1024 + 1) } })))
    try {
      await expect(webAiClient.requestWebChatResponse(config.baseUrl, {})).rejects.toThrow('API 响应过大')
      useSettingsStore.setState({ ai: { ...config, baseUrl: 'http://example.com/v1' } })
      await expect(webAiClient.requestWebChatResponse('http://example.com/v1', {})).rejects.toThrow('Web 端仅允许 HTTPS')
    } finally {
      useSettingsStore.setState({ ai: previous })
    }
  })

  it.each([false, true])('普通聊天使用浏览器配置和密钥发送，流式=%s', async (streaming) => {
    const previous = useSettingsStore.getState().ai
    const config = { ...previous, baseUrl: 'https://example.com/v1', apiKey: 'session-key', chatModel: 'test-model' }
    useSettingsStore.setState({ ai: config })
    setWebChatApiKeyForTarget(config.apiKey, resolveWebChatTarget(config.protocol, config.baseUrl))
    const payload = streaming
      ? 'data: {"choices":[{"delta":{"content":"回答内容"}}]}\n\ndata: [DONE]\n\n'
      : JSON.stringify({ id: 'anonymous', choices: [{ message: { content: '回答内容' } }] })
    const fetchMock = vi.fn().mockImplementation(() => Promise.resolve(new Response(payload, { status: 200 })))
    vi.stubGlobal('fetch', fetchMock)
    try {
      const provider = new OpenAICompatibleProvider(config)
      const request = { messages: [{ role: 'user' as const, content: '你好' }] }
      if (streaming) {
        const chunks = []
        for await (const chunk of provider.streamChat(request)) chunks.push(chunk.content)
        expect(chunks.join('')).toBe('回答内容')
      } else {
        expect((await provider.chat(request)).content).toBe('回答内容')
      }
      const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
      expect(url).toBe('https://example.com/v1/chat/completions')
      expect(new Headers(init.headers).get('Authorization')).toBe('Bearer session-key')
      expect(JSON.parse(String(init.body)).messages).toEqual(request.messages)
      expect(init.redirect).toBe('error')
      useSettingsStore.setState({ ai: { ...config, chatModel: 'second-model' } })
      const secondProvider = new OpenAICompatibleProvider({ ...config, chatModel: 'second-model' })
      if (streaming) {
        for await (const _chunk of secondProvider.streamChat(request)) { /* consume */ }
      } else {
        await secondProvider.chat(request)
      }
      const [, secondInit] = fetchMock.mock.calls[1] as [string, RequestInit]
      expect(JSON.parse(String(secondInit.body)).model).toBe('second-model')
      useSettingsStore.setState({ ai: { ...config, baseUrl: 'https://other.example/v1' } })
      await expect(provider.chat(request)).rejects.toThrow('AI 配置已变更')
      expect(fetchMock).toHaveBeenCalledTimes(2)
    } finally {
      useSettingsStore.setState({ ai: previous })
    }
  })

  it('只允许 HTTPS 或本机回环 HTTP 地址', () => {
    expect(resolveWebChatCompletionsUrl('https://api.openai.com/v1')).toBe('https://api.openai.com/v1/chat/completions')
    expect(resolveWebChatCompletionsUrl('http://localhost:11434/v1')).toBe('http://localhost:11434/v1/chat/completions')
    expect(() => resolveWebChatCompletionsUrl('http://example.com/v1')).toThrow('仅允许 HTTPS')
  })

  it('本机模型无 API Key 时仍允许聊天', async () => {
    const previous = useSettingsStore.getState().ai
    const config = { ...previous, protocol: 'openai-chat' as const, baseUrl: 'http://localhost:11434/v1', apiKey: '', chatModel: 'local-model' }
    useSettingsStore.setState({ ai: config })
    setWebChatApiKeyForTarget('', resolveWebChatTarget(config.protocol, config.baseUrl))
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      id: 'anonymous', choices: [{ message: { content: '本机回复' } }],
    }), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    try {
      const provider = new OpenAICompatibleProvider(config)
      await expect(provider.chat({ messages: [{ role: 'user', content: '你好' }] })).resolves.toMatchObject({ content: '本机回复' })
      const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
      expect(url).toBe('http://localhost:11434/v1/chat/completions')
      expect(new Headers(init.headers).has('Authorization')).toBe(false)
    } finally {
      useSettingsStore.setState({ ai: previous })
    }
  })

  it('通过 OpenAI-compatible Chat Completions 发送请求', async () => {
    configureWebChat('https://example.com/v1', 'secret-key')
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      choices: [{ message: { content: '回答内容' } }],
    }), { status: 200, headers: { 'content-type': 'application/json' } }))
    vi.stubGlobal('fetch', fetchMock)

    await expect(requestWebAiChat({
      baseUrl: 'https://example.com/v1',
      apiKey: 'secret-key',
      model: 'test-model',
      messages: [{ role: 'user', content: '你好' }],
    })).resolves.toBe('回答内容')

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('https://example.com/v1/chat/completions')
    expect(new Headers(init.headers).get('Authorization')).toBe('Bearer secret-key')
    expect(init.redirect).toBe('error')
    expect(JSON.parse(String(init.body))).toEqual({
      model: 'test-model',
      messages: [{ role: 'user', content: '你好' }],
      stream: false,
    })
  })

  it('Web 连通性测试直接使用浏览器 fetch 并返回成功', async () => {
    configureWebChat('https://example.com/v1', 'secret-key')
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      id: 'anonymous', choices: [{ message: { content: '回复' } }],
    }), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)

    await expect(testWebAiConnection({
      baseUrl: 'https://example.com/v1',
      apiKey: 'secret-key',
      model: 'test-model',
      timeoutMs: 5_000,
    })).resolves.toEqual({ ok: true })

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('https://example.com/v1/chat/completions')
    expect(new Headers(init.headers).get('Authorization')).toBe('Bearer secret-key')
    expect(init.mode).toBe('cors')
    expect(init.redirect).toBe('error')
    expect(JSON.parse(String(init.body))).toEqual({
      model: 'test-model',
      messages: [{ role: 'user', content: 'hi' }],
      max_tokens: 5,
      stream: false,
    })
  })

  it.each([
    ['https://api.openai.com/v1','max_completion_tokens'],
    ['https://api.openai.com.evil.invalid/v1','max_tokens'],
  ])('Web validation uses the confirmed output parameter for %s',async(baseUrl,outputParameter)=>{
    configureWebChat(baseUrl,'anonymous-key')
    const fetchMock=vi.fn().mockResolvedValue(new Response('{}',{status:200}))
    vi.stubGlobal('fetch',fetchMock)
    await expect(testWebAiConnection({baseUrl,apiKey:'anonymous-key',model:'o3',timeoutMs:5000})).resolves.toEqual({ok:true})
    const [url,init]=fetchMock.mock.calls[0] as [string,RequestInit]
    expect(url).toBe(baseUrl+'/chat/completions')
    expect(init).toMatchObject({redirect:'error',credentials:'omit',mode:'cors'})
    expect(new Headers(init.headers).get('Authorization')).toBe('Bearer anonymous-key')
    const body=JSON.parse(String(init.body))
    expect(body).toMatchObject({[outputParameter]:5,model:'o3',stream:false})
    expect(body).not.toHaveProperty(outputParameter==='max_tokens'?'max_completion_tokens':'max_tokens')
  })
  it.each([
    [401, 'auth_failed', 'API Key 无效或权限不足'],
    [403, 'auth_failed', 'API Key 无效或权限不足'],
    [404, 'not_found', '端点或模型不存在，请检查 Base URL 和模型名称'],
    [400, 'bad_request', '请求参数被拒绝，可能是模型名称不支持'],
    [422, 'bad_request', '请求参数被拒绝，可能是模型名称不支持'],
  ])('连通性测试映射 HTTP %s', async (status, error, message) => {
    configureWebChat('https://example.com/v1', 'secret-key')
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('', { status })))

    await expect(testWebAiConnection({
      baseUrl: 'https://example.com/v1',
      apiKey: 'secret-key',
      model: 'test-model',
      timeoutMs: 5_000,
    })).resolves.toEqual({ ok: false, error, message })
  })

  it('连通性测试区分超时和浏览器网络/CORS 失败', async () => {
    configureWebChat('https://example.com/v1', 'secret-key')
    vi.useFakeTimers()
    const fetchMock = vi.fn((_input: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true })
    }))
    vi.stubGlobal('fetch', fetchMock)
    const timeoutResult = testWebAiConnection({
      baseUrl: 'https://example.com/v1',
      apiKey: 'secret-key',
      model: 'test-model',
      timeoutMs: 5_000,
    })
    await vi.advanceTimersByTimeAsync(5_000)
    await expect(timeoutResult).resolves.toMatchObject({ ok: false, error: 'timeout' })

    vi.useRealTimers()
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')))
    await expect(testWebAiConnection({
      baseUrl: 'https://example.com/v1',
      apiKey: 'secret-key',
      model: 'test-model',
      timeoutMs: 5_000,
    })).resolves.toEqual({
      ok: false,
      error: 'network_error',
      message: '网络连接失败：API 请求失败，请确认地址可访问且服务允许浏览器跨域请求',
    })
  })

  it('地址切换时阻止旧 Key 外发，切回绑定地址后恢复可用', async () => {
    configureWebChat('https://first.example/v1', 'anonymous-key-canary')
    const previous = useSettingsStore.getState().ai
    const providerConfig = { ...previous, baseUrl: 'https://second.example/v1' }
    useSettingsStore.setState({ ai: providerConfig })
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      id: 'anonymous', choices: [{ message: { content: '回复' } }],
    }), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    const provider = new OpenAICompatibleProvider(providerConfig)
    await expect(provider.chat({ messages: [{ role: 'user', content: 'anonymous' }] })).rejects.toThrow('尚未绑定当前服务地址')
    await expect(testWebAiConnection({
      baseUrl: providerConfig.baseUrl,
      apiKey: providerConfig.apiKey,
      model: providerConfig.chatModel,
      timeoutMs: 5_000,
    })).resolves.toMatchObject({ ok: false, error: 'bad_request' })
    expect(fetchMock).not.toHaveBeenCalled()

    useSettingsStore.setState({ ai: previous })
    await expect(new OpenAICompatibleProvider(previous).chat({ messages: [{ role: 'user', content: 'anonymous' }] })).resolves.toMatchObject({ content: '回复' })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('恢复出的不同 Key 即使服务地址相同也不会外发', async () => {
    configureWebChat('https://example.com/v1', 'bound-key')
    useSettingsStore.setState((state) => ({ ai: { ...state.ai, apiKey: 'restored-key' } }))
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      id: 'anonymous', choices: [{ message: { content: '不应请求' } }],
    }), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    const provider = new OpenAICompatibleProvider(useSettingsStore.getState().ai)
    await expect(provider.chat({ messages: [{ role: 'user', content: 'anonymous' }] })).rejects.toThrow('尚未绑定当前服务地址')
    await expect(testWebAiConnection({
      baseUrl: 'https://example.com/v1',
      apiKey: 'restored-key',
      model: 'test-model',
      timeoutMs: 5_000,
    })).resolves.toMatchObject({ ok: false, error: 'bad_request' })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it.each([false, true])('HTTP 错误回显 Key 时不会进入聊天错误，流式=%s', async (streaming) => {
    configureWebChat('https://example.com/v1', 'anonymous-key-canary')
    const config = useSettingsStore.getState().ai
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({
      error: { message: 'Invalid key anonymous-key-canary' },
    }), { status: 403 })))
    const provider = new OpenAICompatibleProvider(config)
    const request = { messages: [{ role: 'user' as const, content: 'anonymous' }] }
    const result = streaming
      ? (async () => { for await (const _chunk of provider.streamChat(request)) { /* consume */ } })()
      : provider.chat(request)
    await expect(result).rejects.toThrow(/API 请求失败/)
    await expect(result).rejects.not.toThrow('anonymous-key-canary')
  })

  it('无效 JSON 的解析错误不包含响应正文', async () => {
    configureWebChat('https://example.com/v1', 'anonymous-key-canary')
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('invalid anonymous-key-canary {', { status: 200 })))
    const provider = new OpenAICompatibleProvider(useSettingsStore.getState().ai)
    const error = await provider.chat({ messages: [{ role: 'user', content: 'anonymous' }] }).catch((value: unknown) => value)
    expect(error).toHaveProperty('message', expect.stringContaining('API 返回了无效 JSON'))
    expect(String(error)).not.toContain('anonymous-key-canary')
  })

  it('异常 SSE 返回固定提示且不把响应正文写入日志', async () => {
    configureWebChat('https://example.com/v1', 'anonymous-key-canary')
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(
      'data: invalid anonymous-key-canary {\n\ndata: [DONE]\n\n',
      { status: 200 },
    )))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const provider = new OpenAICompatibleProvider(useSettingsStore.getState().ai)
    try {
      const result = (async () => { for await (const _chunk of provider.streamChat({ messages: [{ role: 'user', content: 'anonymous' }] })) { /* consume */ } })()
      await expect(result).rejects.toThrow('API 返回了无效 SSE 响应')
      await expect(result).rejects.not.toThrow('anonymous-key-canary')
      expect(JSON.stringify(warn.mock.calls)).not.toContain('anonymous-key-canary')
    } finally {
      warn.mockRestore()
    }
  })
})

describe('Web API Key 加密存储', () => {
  it('取消进行中的旧版加密绑定保留原记录', async () => {
    vi.stubGlobal('crypto', webcrypto)
    await saveEncryptedWebApiKeys({ chatApiKey: 'legacy-key', webSearchApiKey: '' }, 'password')
    await unlockWebApiKeys('password')
    const original = localStorage.getItem(WEB_API_KEY_STORAGE_KEY)
    const binding = bindUnboundWebChatKey(resolveWebChatTarget('openai-chat', 'https://example.com/v1'), 'password')
    cancelWebChatBinding()
    await expect(binding).rejects.toThrow('绑定已取消或 Key 已变更')
    expect(localStorage.getItem(WEB_API_KEY_STORAGE_KEY)).toBe(original)
    expect(getWebSecretRuntimeState().needsChatBinding).toBe(true)
  })
  it('用一个密码加密两把 Key，正确密码同时解锁且错误密码失败', async () => {
    vi.stubGlobal('crypto', webcrypto)
    await saveEncryptedWebApiKeys({ chatApiKey: 'sk-chat-secret', webSearchApiKey: 'sk-search-secret' }, 'local-password')

    const saved = localStorage.getItem(WEB_API_KEY_STORAGE_KEY) ?? ''
    expect(saved).not.toContain('sk-chat-secret')
    expect(saved).not.toContain('sk-search-secret')
    expect(saved).not.toContain('local-password')
    await expect(unlockEncryptedWebApiKeys('local-password')).resolves.toEqual({
      chatApiKey: 'sk-chat-secret',
      webSearchApiKey: 'sk-search-secret',
    })
    await expect(unlockEncryptedWebApiKeys('wrong-password')).rejects.toThrow('密码不正确')
  })

  it('兼容旧版单 Key 密文并归入对话 API', async () => {
    vi.stubGlobal('crypto', webcrypto)
    localStorage.setItem(WEB_API_KEY_STORAGE_KEY, JSON.stringify({
      version: 1,
      iterations: 600_000,
      salt: 'BwcHBwcHBwcHBwcHBwcHBw==',
      iv: 'CQkJCQkJCQkJCQkJ',
      ciphertext: 'MvSm5QiMgBEPOld1zdHohHo8ulBrTnUmUK2CSlTw/tC9qRo=',
    }))

    await expect(unlockEncryptedWebApiKeys('legacy-password')).resolves.toEqual({
      chatApiKey: 'sk-legacy-anonymous',
      webSearchApiKey: '',
    })
  })

  it('旧版加密 Key 绑定前不可用，确认时校验原密码并迁移目标', async () => {
    vi.stubGlobal('crypto', webcrypto)
    localStorage.setItem(WEB_API_KEY_STORAGE_KEY, JSON.stringify({
      version: 1,
      iterations: 600_000,
      salt: 'BwcHBwcHBwcHBwcHBwcHBw==',
      iv: 'CQkJCQkJCQkJCQkJ',
      ciphertext: 'MvSm5QiMgBEPOld1zdHohHo8ulBrTnUmUK2CSlTw/tC9qRo=',
    }))
    const original = localStorage.getItem(WEB_API_KEY_STORAGE_KEY)
    await expect(unlockWebApiKeys('wrong-password')).rejects.toThrow('密码不正确')
    await unlockWebApiKeys('legacy-password')
    expect(getWebSecretRuntimeState().needsChatBinding).toBe(true)
    await expect(bindUnboundWebChatKey('openai-chat:https://example.com/v1/chat/completions', 'wrong-password'))
      .rejects.toThrow('密码不正确或 API Key 已变更')
    expect(localStorage.getItem(WEB_API_KEY_STORAGE_KEY)).toBe(original)

    const target = resolveWebChatTarget('openai-chat', 'https://example.com/v1')
    await bindUnboundWebChatKey(target, 'legacy-password')
    expect(getWebSecretRuntimeState().needsChatBinding).toBe(false)
    await expect(unlockEncryptedWebApiKeys('legacy-password')).resolves.toEqual({
      chatApiKey: 'sk-legacy-anonymous',
      webSearchApiKey: '',
      chatApiTarget: target,
    })
  })

  it('明文旧 Key 绑定写入失败时保留旧记录，成功后写入目标', async () => {
    await persistWebApiKeys({ chatApiKey: 'legacy-key', webSearchApiKey: 'search-key' }, 'plaintext')
    expect(getWebSecretRuntimeState().needsChatBinding).toBe(true)
    const original = localStorage.getItem(WEB_PLAINTEXT_API_KEYS_STORAGE_KEY)
    const originalSetItem = Storage.prototype.setItem
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (key: string, value: string) {
      if (key === WEB_PLAINTEXT_API_KEYS_STORAGE_KEY) throw new Error('write denied')
      return originalSetItem.call(this, key, value)
    })
    const target = resolveWebChatTarget('openai-chat', 'https://example.com/v1')
    try {
      await expect(bindUnboundWebChatKey(target)).rejects.toThrow('浏览器不允许保存 API Key')
      expect(localStorage.getItem(WEB_PLAINTEXT_API_KEYS_STORAGE_KEY)).toBe(original)
      expect(getWebSecretRuntimeState().needsChatBinding).toBe(true)
    } finally {
      setItemSpy.mockRestore()
    }
    await bindUnboundWebChatKey(target)
    expect(getWebSecretRuntimeState().needsChatBinding).toBe(false)
    expect(JSON.parse(localStorage.getItem(WEB_PLAINTEXT_API_KEYS_STORAGE_KEY) || '{}')).toMatchObject({ chatApiTarget: target })
  })
})

describe('WebApp', () => {
  it('网页对话发送消息并显示回复，默认不发送打开的文档正文', async () => {
    const user = userEvent.setup()
    const previousScrollTo = HTMLElement.prototype.scrollTo
    HTMLElement.prototype.scrollTo = vi.fn()
    const originalAi = useSettingsStore.getState().ai
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      id: 'response', choices: [{ message: { content: '匿名回复' } }],
    }), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    useAppStore.getState().closeAiPanel()
    const { unmount } = render(<WebApp />)
    try {
      act(() => {
        useSettingsStore.getState().updateAiConfig({ baseUrl: 'https://example.com/v1', apiKey: 'session-key', chatModel: 'test-model', streamEnabled: false })
        setWebChatApiKeyForTarget('session-key', resolveWebChatTarget('openai-chat', 'https://example.com/v1'))
        useEditorStore.getState().addTab('webfs://anon/private.md', 'private.md', '不应发送的匿名正文')
      })
      await user.click(screen.getByRole('button', { name: /打开 AI 助手/ }))
      const input = await screen.findByPlaceholderText('输入消息... (Enter 发送)', {}, { timeout: 30000 })
      await user.type(input, '你好')
      await user.click(screen.getByRole('button', { name: '发送' }))
      expect(await screen.findByText('匿名回复', {}, { timeout: 30000 })).toBeInTheDocument()
      expect(fetchMock).toHaveBeenCalled()
      const sent = fetchMock.mock.calls.map(([, init]) => String((init as RequestInit).body)).join('\n')
      expect(sent).toContain('你好')
      expect(sent).not.toContain('不应发送的匿名正文')
      await waitFor(() => expect(useChatStore.getState().streaming).toBe(false), { timeout: 30000 })
      fetchMock.mockClear()
      act(() => useChatStore.getState().addContextTag({ type: 'selection', title: '选区', filePath: 'webfs://anon/private.md', content: '匿名', preview: '匿名' }))
      await user.type(input, '翻译')
      await user.click(screen.getByRole('button', { name: '发送' }))
      await waitFor(() => expect(fetchMock).toHaveBeenCalled(), { timeout: 15000 })
      const selectionRequest = fetchMock.mock.calls.map(([, init]) => String((init as RequestInit).body)).join('\n')
      expect(selectionRequest).toContain('匿名')
      expect(selectionRequest).not.toContain('不应发送的匿名正文')
      await waitFor(() => expect(useChatStore.getState().streaming).toBe(false), { timeout: 15000 })

      fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
        error: { message: 'Invalid key anonymous-key-canary' },
      }), { status: 403 }))
      await user.type(input, '再次测试')
      await user.click(screen.getByRole('button', { name: '发送' }))
      expect(await screen.findByText(/API 请求失败/)).toBeInTheDocument()
      expect(document.body.textContent).not.toContain('anonymous-key-canary')
      expect(JSON.stringify(useChatStore.getState().timeline)).not.toContain('anonymous-key-canary')

      act(() => useSettingsStore.getState().updateAiConfig({ streamEnabled: true }))
      fetchMock.mockResolvedValueOnce(new Response(
        'data: invalid anonymous-key-canary {\n\ndata: [DONE]\n\n',
        { status: 200 },
      ))
      await user.type(input, '测试异常流')
      await user.click(screen.getByRole('button', { name: '发送' }))
      expect(await screen.findByText(/API 返回了无效 SSE 响应/)).toBeInTheDocument()
      expect(document.body.textContent).not.toContain('anonymous-key-canary')
      expect(JSON.stringify(useChatStore.getState().timeline)).not.toContain('anonymous-key-canary')
      expect(JSON.stringify(warn.mock.calls)).not.toContain('anonymous-key-canary')
    } finally {
      warn.mockRestore()
      unmount()
      useAppStore.getState().closeAiPanel()
      await new Promise((resolve) => setTimeout(resolve, 50))
      HTMLElement.prototype.scrollTo = previousScrollTo
      useSettingsStore.setState({ ai: originalAi })
    }
  }, 90000)

  it('设置页的 AI 测试连接调用 Web 专用测试函数', async () => {
    const user = userEvent.setup()
    const testSpy = vi.spyOn(webAiClient, 'testWebAiConnection').mockResolvedValue({ ok: true })
    render(<WebSettingsPage />)
    await user.click(screen.getAllByText('测试连接')[0])
    await waitFor(() => expect(testSpy).toHaveBeenCalledTimes(1))
    expect(screen.getByText('连接成功')).toBeInTheDocument()
    testSpy.mockRestore()
  })

  it('网页设置可以切换目录样式并使用预览滚动设置和主题管理', async () => {
    const user = userEvent.setup()
    render(<WebSettingsPage />)
    await user.click(screen.getByText('编辑器'))
    await user.click(screen.getByRole('tab', { name: '浮动目录' }))
    expect(useSettingsStore.getState().editor.tocStyle).toBe('overview')
    expect(screen.getByRole('button', { name: /预览模式滚动手感/ })).toBeInTheDocument()

    await user.click(screen.getByText('通用'))
    expect(screen.getByRole('tablist', { name: '左下角显示' })).toBeInTheDocument()
    expect(screen.queryByText('全屏过渡动画', { exact: true })).not.toBeInTheDocument()
    expect(screen.getByText('全屏选项展开动画')).toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: 'AI 助手昵称' })).toBeInTheDocument()
    await user.click(screen.getByRole('tab', { name: '大' }))
    expect(useSettingsStore.getState().appearance.aiAssistantFontSize).toBe(16)
    await user.click(screen.getByRole('tab', { name: '默认' }))
    await user.click(screen.getByRole('tab', { name: '名言' }))
    expect(screen.getByRole('tablist', { name: '名言来源' })).toBeInTheDocument()
    await user.click(screen.getByRole('tab', { name: '文件名' }))
    expect(screen.getByText('主题管理')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '添加主题' })).toBeInTheDocument()
  })

  it('直接渲染共享桌面壳并保留浏览器可用入口', async () => {
    render(<WebApp />)
    expect(screen.getByText('观墨')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '打开文件' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '打开文件夹' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '设置' })).toBeInTheDocument()
  })

  it('网页会话使用默认打开模式并默认显示预览', () => {
    render(<WebApp />)
    expect(useEditorStore.getState().viewMode).toBe('preview')
    expect(useEditorStore.getState().previewVisible).toBe(true)
  })

  it('网页会话尊重设置的编辑模式', () => {
    useSettingsStore.setState((state) => ({
      editor: { ...state.editor, defaultOpenMode: 'edit' },
    }))
    render(<WebApp />)
    expect(useEditorStore.getState().viewMode).toBe('edit')
    expect(useEditorStore.getState().previewVisible).toBe(false)
  })

  it('网页首次访问显示导览 Toast，并记录邀请状态', async () => {
    const { unmount } = render(<WebApp />)
    expect(await screen.findByRole('button', { name: '开始导览' })).toBeInTheDocument()
    expect(localStorage.getItem('guanmo-product-tour-invite-v1')).toBe('1')

    unmount()
    render(<WebApp />)
    expect(screen.getAllByRole('button', { name: '开始导览' })).toHaveLength(1)
  })

  it('网页设置页提供产品导览入口', async () => {
    const user = userEvent.setup()
    render(<WebApp />)
    await user.click(screen.getByRole('button', { name: '设置' }))
    await user.click(await screen.findByText('通用'))
    await user.click(await screen.findByRole('button', { name: '产品导览' }))
    const tour = await screen.findByRole('dialog', { name: '打开 Markdown' })
    await user.click(within(tour).getByRole('button', { name: '全部专题' }))
    const topics = screen.getByRole('dialog', { name: '选择一个专题' })
    expect(within(topics).queryByRole('button', { name: /批注与阅读成果/ })).not.toBeInTheDocument()
    await user.click(within(topics).getByRole('button', { name: '关闭' }))
    expect(screen.getByRole('tab', { name: /通用/ })).toHaveAttribute('aria-selected', 'true')
    expect(useEditorStore.getState().tabs.some((tab) => tab.id === 'guanmo-product-tour-demo')).toBe(false)
  })

  it('设置弹窗具有明确名称并在 Escape 关闭后归还触发按钮焦点', async () => {
    const user = userEvent.setup()
    render(<WebApp />)
    const trigger = screen.getByRole('button', { name: '设置' })
    await user.click(trigger)
    const dialog = await screen.findByRole('dialog', { name: '设置' })
    expect(dialog).toHaveAttribute('aria-modal', 'true')
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '设置' })).not.toBeInTheDocument())
    expect(dialog).toHaveAttribute('aria-hidden','true')
    await waitFor(() => expect(trigger).toHaveFocus())
    expect(dialog).not.toBeInTheDocument()
  })
  it('设置弹窗提供 Web Key 配置，Embedding 入口保持禁用', async () => {
    const user = userEvent.setup()
    render(<WebApp />)
    await user.click(screen.getByRole('button', { name: '设置' }))
    expect(await screen.findByLabelText('对话 API Key')).toBeInTheDocument()
    expect(screen.queryByLabelText('联网搜索 API Key')).not.toBeInTheDocument()
    expect(screen.getByText('联网搜索在 Web 端不可用，可在桌面端配置和使用。')).toBeInTheDocument()
    expect(screen.getByText('Embedding 在 Web 端固定禁用。')).toBeInTheDocument()
  })

  it('设置弹窗保留对话服务预设并自动填充配置', async () => {
    const user = userEvent.setup()
    render(<WebApp />)
    await user.click(screen.getByRole('button', { name: '设置' }))

    const presetTrigger = screen.getByText('自定义')
    await user.click(presetTrigger)
    const openaiOptions = await screen.findAllByText('OpenAI')
    await user.click(openaiOptions[openaiOptions.length - 1])

    expect(screen.getByLabelText('对话 API 地址')).toHaveValue('https://api.openai.com/v1')
    expect(screen.getByLabelText('对话模型')).toHaveValue('gpt-6-luna')
  })

  it('取消旧版 Key 绑定后继续阻止对话请求', async () => {
    const user = userEvent.setup()
    useSettingsStore.setState((state) => ({ ai: { ...state.ai, baseUrl: 'https://example.com/v1', apiKey: 'legacy-key' } }))
    await persistWebApiKeys({ chatApiKey: 'legacy-key', webSearchApiKey: '' }, 'plaintext')
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    render(<WebSettingsPage />)

    expect(screen.getByRole('dialog', { name: '确认旧版对话 Key 的服务地址' })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '稍后' }))
    expect(screen.queryByRole('dialog', { name: '确认旧版对话 Key 的服务地址' })).not.toBeInTheDocument()
    expect(screen.getByText('旧版对话 Key 尚未绑定服务地址，发送和连接测试会被阻止。')).toBeInTheDocument()
    expect(getWebSecretRuntimeState().needsChatBinding).toBe(true)
    await expect(testWebAiConnection({
      baseUrl: 'https://example.com/v1',
      apiKey: 'legacy-key',
      model: 'test-model',
      timeoutMs: 5_000,
    })).resolves.toMatchObject({ ok: false, error: 'bad_request' })
    expect(fetchMock).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: '确认服务地址' }))
    expect(screen.getByRole('dialog', { name: '确认旧版对话 Key 的服务地址' })).toBeInTheDocument()
  })

  it('明文 LocalStorage 必须经过风险确认后才保存双 Key', async () => {
    const user = userEvent.setup()
    setWebSessionApiKeys({ chatApiKey: '', webSearchApiKey: 'sk-search' })
    render(<WebApp />)
    await user.click(screen.getByRole('button', { name: '设置' }))
    await user.type(await screen.findByLabelText('对话 API Key'), 'sk-chat')
    await user.click(screen.getByText('仅当前页面内存'))
    await user.click(await screen.findByText('明文 LocalStorage（低安全性）'))
    await user.click(screen.getByRole('button', { name: '保存 Key' }))
    expect(screen.getByRole('dialog', { name: '低安全性存储' })).toBeInTheDocument()
    expect(localStorage.getItem(WEB_PLAINTEXT_API_KEYS_STORAGE_KEY)).toBeNull()
    await user.click(screen.getByRole('button', { name: '仍然保存' }))
    expect(JSON.parse(localStorage.getItem(WEB_PLAINTEXT_API_KEYS_STORAGE_KEY) || '{}')).toMatchObject({
      chatApiKey: 'sk-chat',
      webSearchApiKey: 'sk-search',
    })
  })

  it('刷新会话不恢复文件和聊天状态', () => {
    const { unmount } = render(<WebApp />)
    unmount()
    render(<WebApp />)
    expect(screen.queryByText('AI 助手')).not.toBeInTheDocument()
  })
})
