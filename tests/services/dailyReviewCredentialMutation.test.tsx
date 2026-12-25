import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const native = vi.hoisted(() => ({ invoke: vi.fn(), hydrate: vi.fn<() => Promise<void>>(), genericHydrate: vi.fn<() => Promise<void>>() }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: native.invoke, Channel: class { onmessage?: unknown } }))
vi.mock('@/hooks/useTauri', async original => ({ ...await original<typeof import('@/hooks/useTauri')>(), isTauri: () => true }))
vi.mock('@/services/settingsSecrets', () => ({ ensureSettingsSecretsHydrated: native.genericHydrate, ensureChatSecretsHydrated: native.hydrate }))
vi.mock('@/services/dailyReview/collector', async original => ({
  ...await original<typeof import('@/services/dailyReview/collector')>(),
  collectReviewMaterials: async () => ({ materials: [], warnings: [] }),
  recentReviewSuggestions: () => [],
}))
import { useSettingsStore, syncDesktopCredential } from '@/stores/settingsStore'
import { DEFAULT_AI_CONFIG } from '@/services/ai/types'
import { useEditorStore } from '@/stores/editorStore'
import { DailyReviewDialog } from '@/components/reading-artifacts/DailyReviewDialog'

function deferred() {
  let resolve!: (value: { configId: string; configured: boolean }) => void
  let reject!: (reason: Error) => void
  const promise = new Promise<{ configId: string; configured: boolean }>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

const requests = () => native.invoke.mock.calls.filter(([command]) => command === 'external_http_stream')
const cancels = () => native.invoke.mock.calls.filter(([command]) => command === 'cancel_external_http_request')
const select = async () => {
  render(<DailyReviewDialog onClose={() => {}} />)
  fireEvent.change(screen.getByRole('textbox', { name: '粘贴学习记录' }), { target: { value: '匿名矩阵例题。' } })
  await waitFor(() => expect(screen.getByRole('button', { name: '生成回顾' })).toBeEnabled())
}
beforeEach(() => {
  Object.defineProperty(HTMLDialogElement.prototype, 'showModal', { configurable: true, value: function (this: HTMLDialogElement) { this.open = true } })
  useEditorStore.setState({ tabs: [], activeTabId: null, recentFiles: [] })
  useSettingsStore.setState({ ai: { ...DEFAULT_AI_CONFIG, baseUrl: 'http://127.0.0.1:12345/v1', provider: 'ollama', chatModel: 'fixture-model', credentialVersion: 100, apiKeyConfigured: false, streamEnabled: false }, aiContextOverrides: {} })
  native.invoke.mockReset()
  native.hydrate.mockReset().mockResolvedValue(undefined)
  native.genericHydrate.mockReset().mockResolvedValue(undefined)
})
afterEach(() => {
  cleanup()
  Reflect.deleteProperty(HTMLDialogElement.prototype, 'showModal')
})
function arrange() {
  const write = deferred()
  native.invoke.mockImplementation(async (command, args) => {
    if (command === 'configure_api_connection') {
      if (args.request.value === 'synthetic-new-key') return write.promise
      return { configId: 'fixture-local', configured: false }
    }
    // Do not emit an HTTP start: the in-flight transport is stopped via native cancellation.
    if (command === 'external_http_stream' || command === 'cancel_external_http_request') return undefined
    throw new Error('unexpected IPC ' + command)
  })
  return write
}
const settleMicrotasks = async () => { await act(async () => { await new Promise(resolve => setTimeout(resolve, 30)) }) }

it.each([false, true])('pending loopback key mutation never sends; settle %s requires fresh confirmation', async fail => {
  const write = arrange()
  await select()
  let mutation!: Promise<boolean>
  act(() => { mutation = syncDesktopCredential('chat', { value: 'synthetic-new-key' }) })
  const completed = mutation.catch(() => false)
  try {
    const button = screen.getByRole('button', { name: '生成回顾' })
    fireEvent.click(button)
    await settleMicrotasks()
    expect(requests()).toHaveLength(0)
    expect(screen.getByRole('alert')).toHaveTextContent('AI 凭据正在更新')
    if (fail) write.reject(new Error('fixture write failure'))
    else write.resolve({ configId: 'fixture-local', configured: true })
    await act(async () => { expect(await completed).toBe(!fail) })
    expect(useSettingsStore.getState().ai.apiKeyConfigured).toBe(!fail)
    expect(useSettingsStore.getState().ai.credentialVersion).not.toBe(100)
    expect(screen.getByRole('textbox', { name: '粘贴学习记录' })).toHaveValue('匿名矩阵例题。')
    expect(requests()).toHaveLength(0)
    const generateButton = () => screen.getByRole('button', { name: /^(生成回顾|重新生成)$/ })
    await waitFor(() => expect(generateButton()).toBeEnabled())
    fireEvent.click(generateButton())
    await settleMicrotasks()
    expect(requests()).toHaveLength(0)
    expect(screen.getByText(/AI 配置已变更，资料尚未发送/)).toBeVisible()
    fireEvent.click(generateButton())
    await waitFor(() => expect(requests()).toHaveLength(1))
    const body = new TextDecoder().decode(Uint8Array.from(requests()[0][1].request.body))
    expect(body).toContain('匿名矩阵例题。')
    expect(body).not.toContain('synthetic-new-key')
    expect(screen.queryByRole('button', { name: '查看草稿' })).not.toBeInTheDocument()
  } finally {
    cleanup()
    write.resolve({ configId: 'fixture-local', configured: true })
    await completed
  }
})

it('aborts an actual native request before the same endpoint key save has settled', async () => {
  const write = arrange()
  await select()
  fireEvent.click(screen.getByRole('button', { name: '生成回顾' }))
  await waitFor(() => expect(requests()).toHaveLength(1))
  let mutation!: Promise<boolean>
  act(() => { mutation = syncDesktopCredential('chat', { value: 'synthetic-new-key' }) })
  try {
    await waitFor(() => expect(cancels().length).toBeGreaterThan(0))
    expect(requests()).toHaveLength(1)
    expect(screen.queryByRole('button', { name: '查看草稿' })).not.toBeInTheDocument()
  } finally {
    cleanup()
    write.resolve({ configId: 'fixture-local', configured: true })
    await mutation
  }
})


it('waits for first desktop hydration, including loopback with no known key', async () => {
  arrange()
  const hydration = deferred()
  native.hydrate.mockReturnValueOnce(hydration.promise.then(() => undefined))
  useSettingsStore.setState(state => ({ ai: { ...state.ai, credentialVersion: undefined } }))
  const button = () => screen.getByRole('button', { name: /^(生成回顾|重新生成)$/ })
  try {
    await select()
    expect(native.hydrate).toHaveBeenCalledTimes(1)
    fireEvent.click(button())
    await settleMicrotasks()
    expect(requests()).toHaveLength(0)
    await act(async () => {
      useSettingsStore.getState().applyDesktopCredentialStatus('chat', true, 101)
      hydration.resolve({ configId: 'fixture-local', configured: true })
    })
    expect(requests()).toHaveLength(0)
    expect(screen.getByRole('textbox', { name: '粘贴学习记录' })).toHaveValue('匿名矩阵例题。')
    fireEvent.click(button())
    expect(requests()).toHaveLength(0)
    expect(screen.getByText(/AI 配置已变更，资料尚未发送/)).toBeVisible()
    fireEvent.click(button())
    await waitFor(() => expect(requests()).toHaveLength(1))
    expect(new TextDecoder().decode(Uint8Array.from(requests()[0][1].request.body))).toContain('匿名矩阵例题。')
  } finally { cleanup(); hydration.resolve({ configId: 'fixture-local', configured: true }) }
})

it('keeps selected material on hydration failure and retries only after a fresh click', async () => {
  arrange()
  const first = deferred(), retry = deferred()
  native.hydrate.mockReturnValueOnce(first.promise.then(() => undefined)).mockReturnValueOnce(retry.promise.then(() => undefined))
  const button = () => screen.getByRole('button', { name: /^(生成回顾|重新生成)$/ })
  try {
    await select()
    await act(async () => { first.reject(new Error('fixture hydration failure')) })
    expect(screen.getByRole('alert')).toHaveTextContent('无法加载 AI 配置')
    fireEvent.click(button())
    await settleMicrotasks()
    expect(native.hydrate).toHaveBeenCalledTimes(2)
    expect(requests()).toHaveLength(0)
    await act(async () => { retry.resolve({ configId: 'fixture-local', configured: false }) })
    expect(requests()).toHaveLength(0)
    expect(screen.getByRole('textbox', { name: '粘贴学习记录' })).toHaveValue('匿名矩阵例题。')
    fireEvent.click(button())
    await waitFor(() => expect(requests()).toHaveLength(1))
    expect(new TextDecoder().decode(Uint8Array.from(requests()[0][1].request.body))).toContain('匿名矩阵例题。')
  } finally { cleanup(); first.resolve({ configId: 'fixture-local', configured: false }); retry.resolve({ configId: 'fixture-local', configured: false }) }
})


it('a generic partial hydration success cannot authorize review when chat hydration failed', async () => {
  arrange()
  const retry = deferred()
  // Generic hydration may resolve because Embedding/search succeeded, despite
  // failure of the exact chat target. Chat readiness must reject independently.
  native.genericHydrate.mockResolvedValue(undefined)
  native.hydrate.mockRejectedValueOnce(new Error('fixture chat metadata unavailable'))
    .mockReturnValueOnce(retry.promise.then(() => undefined))
  useSettingsStore.setState(state => ({ ai: { ...state.ai, credentialVersion: undefined } }))
  const button = () => screen.getByRole('button', { name: /^(生成回顾|重新生成)$/ })
  try {
    render(<DailyReviewDialog onClose={() => {}} />)
    fireEvent.change(screen.getByRole('textbox', { name: '粘贴学习记录' }), { target: { value: '匿名矩阵例题。' } })
    await waitFor(() => expect(button()).toBeEnabled())
    await settleMicrotasks()
    fireEvent.click(button())
    await settleMicrotasks()
    expect(requests()).toHaveLength(0)
    expect(native.genericHydrate).not.toHaveBeenCalled()
    expect(native.hydrate).toHaveBeenCalledTimes(2)
    expect(screen.getByRole('textbox', { name: '粘贴学习记录' })).toHaveValue('匿名矩阵例题。')
    await act(async () => { retry.resolve({ configId: 'fixture-local', configured: false }) })
    expect(requests()).toHaveLength(0)
    fireEvent.click(button())
    await waitFor(() => expect(requests()).toHaveLength(1))
    expect(new TextDecoder().decode(Uint8Array.from(requests()[0][1].request.body))).toContain('匿名矩阵例题。')
  } finally { cleanup(); retry.resolve({ configId: 'fixture-local', configured: false }) }
})
