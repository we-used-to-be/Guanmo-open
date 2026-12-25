import { afterEach, expect, it, vi } from 'vitest'
import { canUseWebReviewConnection } from '@/web/webAiClient'
import { setWebChatApiKeyForTarget, setWebSessionApiKeys } from '@/web/webSecretRuntime'
import { resolveWebChatTarget } from '@/web/webAiClient'
import { useSettingsStore } from '@/stores/settingsStore'

const original = useSettingsStore.getState().ai
afterEach(() => {
  useSettingsStore.setState({ ai: original })
  setWebSessionApiKeys({chatApiKey:'',webSearchApiKey:''})
  vi.unstubAllGlobals()
})

function configure(baseUrl: string, apiKey = '') {
  const ai = {...original, protocol:'openai-chat' as const, chatModel:'fixture', baseUrl, apiKey}
  useSettingsStore.setState({ai})
  return ai
}

it('allows only a valid loopback without a key, with no probe or HTTP request', () => {
  const fetchMock = vi.fn()
  vi.stubGlobal('fetch', fetchMock)
  expect(canUseWebReviewConnection(configure('http://127.0.0.1:8000/v1'))).toBe(true)
  expect(canUseWebReviewConnection(configure('http://[::1]:8000/v1'))).toBe(true)
  for(const url of ['https://example.invalid/v1','http://192.168.1.2/v1','http://localhost.example.invalid/v1','https://a:b@localhost/v1','https://localhost/v1?secret=x']) {
    expect(canUseWebReviewConnection(configure(url))).toBe(false)
  }
  expect(fetchMock).not.toHaveBeenCalled()
})

it('requires a key bound to its exact current endpoint and active model before opening Web Review',()=>{
  const cfg = configure('https://one.invalid/v1','fixture-opaque-key')
  expect(canUseWebReviewConnection(cfg)).toBe(false)
  setWebChatApiKeyForTarget(cfg.apiKey,resolveWebChatTarget(cfg.protocol,cfg.baseUrl))
  expect(canUseWebReviewConnection(cfg)).toBe(true)
  expect(canUseWebReviewConnection({...cfg,chatModel:'old-model'})).toBe(false)
  expect(canUseWebReviewConnection(configure('https://two.invalid/v1',cfg.apiKey))).toBe(false)
  const reconfigured=configure(cfg.baseUrl,'different-fixture-key')
  expect(canUseWebReviewConnection(reconfigured)).toBe(false)
})
