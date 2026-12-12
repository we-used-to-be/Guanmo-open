import { performance as nodePerformance } from 'node:perf_hooks'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { clearMocks, mockConvertFileSrc, mockIPC, mockWindows } from '@tauri-apps/api/mocks'
import { createRuntimeGuard } from './runtimeGuard'
import { getAiPanelView } from '@/services/aiPanelNavigation'

const native = vi.hoisted(() => ({
  violations: [] as string[],
  subscriptionReadable:true,alternateSource:false,
  readGate:undefined as undefined|Promise<void>,
  files: {
    'C:\\smoke\\alpha.md': '# Smoke Alpha\n\n匿名文档 A。',
    'C:\\smoke\\beta.md': '# Smoke Beta\n\n匿名文档 B。',
  } as Record<string, string>,
  selectedPath: 'C:\\smoke\\alpha.md',
  fullscreen: false,
  block(operation: string): never {
    this.violations.push(operation)
    throw new Error(`Smoke 禁止外部访问 / 未声明 mock: ${operation}`)
  },
}))

// 只替换宿主边界；App、lazy 页面、Store、Hook 和业务 Service 使用真实实现。
vi.mock('@settings-entry', () => import('@/features/settings/SettingsPage'))
function invokeMock(command: string, args?: Record<string, unknown>) {
  switch (command) {
      case 'plugin:window|is_maximized': return false
      case 'plugin:window|is_minimized': return false
      case 'plugin:window|is_visible': return true
      case 'plugin:window|is_focused': return true
      case 'plugin:window|is_fullscreen': return native.fullscreen
      case 'plugin:window|set_fullscreen': native.fullscreen = Boolean(args?.value); return undefined
      case 'plugin:app|version': return '0.0.0-smoke'
      case 'get_system_memory_snapshot': return { availablePhysicalMb: 4096, totalPhysicalMb: 8192, availableCommitMb: 4096, commitLimitMb: 12288 }
      case 'plugin:path|join': return (args?.paths as string[]).join('\\')
      case 'plugin:dialog|open': return (args?.options as { directory?: boolean })?.directory ? 'C:\\smoke' : native.selectedPath
      case 'wait_for_file_access_restore': return { restoreSucceeded: true, legacyMigrationCompleted: true, workspaceCount: 0, selectedFileCount: 0, pendingCount: 0 }
      case 'has_pending_open_files': return false
      case 'begin_fullscreen_dwm_transition': return null
      case 'take_pending_open_files':
      case 'load_reading_marks':
      case 'list_authorized_api_origins':
      case 'load_reading_marks_page': return []
      case 'subscription_status':
        if(!native.subscriptionReadable)throw new Error('fixture unavailable')
        {const view=native.alternateSource?{supported:true,revision:0,billing:'subscription',generation:'native-alt',active:'B',permitted:true,model:'sub',accounts:[]}:{supported:true,revision:0,billing:'never',generation:'native-smoke',active:null,permitted:false,model:null,accounts:[]}
        return native.readGate?native.readGate.then(()=>view):view}
      case 'configure_api_connection': return { configId: 'smoke-config', configured: false }
      case 'persist_chat_message_with_memory_intake': return true
      case 'authorize_selected_path':
      case 'authorize_workspace_path':
      case 'record_diagnostic_event':
      case 'record_startup_metrics': return undefined
      case 'read_text_file_by_path': return native.files[String(args?.path)] ?? native.block(command)
      case 'path_exists': return Object.prototype.hasOwnProperty.call(native.files, String(args?.path))
      case 'read_dir_by_path': return [{ name: 'alpha.md', path: 'C:\\smoke\\alpha.md', isDirectory: false }, { name: 'beta.md', path: 'C:\\smoke\\beta.md', isDirectory: false }]
      case 'list_reading_backgrounds': return { version: 1, localBackgrounds: [], downloadedScenes: [] }
      case 'get_diagnostics_mode': return false
      default: return native.block(command)
  }
}
vi.mock('@tauri-apps/plugin-sql', () => ({
  default: { load: vi.fn(async () => ({
    execute: vi.fn(async () => ({ rowsAffected: 0, lastInsertId: 0 })),
    select: vi.fn(async (sql: string) => {
      if (sql === 'PRAGMA user_version') {
        const { CURRENT_DB_SCHEMA_VERSION } = await import('@/services/database/schema')
        return [{ user_version: CURRENT_DB_SCHEMA_VERSION }]
      }
      if (/^SELECT\s+COUNT\(/i.test(sql.trim())) return [{ count: 0, total: 0 }]
      return []
    }),
    close: vi.fn(async () => undefined),
  })) },
}))
vi.mock('@tauri-apps/plugin-dialog', () => ({ open: async (options: { directory?: boolean }) => options.directory ? 'C:\\smoke' : native.selectedPath, save: async () => native.block('save dialog') }))
vi.mock('@tauri-apps/plugin-fs', () => ({ exists: async () => false, readDir: async () => [], readTextFile: async () => native.block('plugin-fs read'), writeTextFile: async () => native.block('plugin-fs write') }))
vi.mock('@tauri-apps/plugin-shell', () => ({ open: async () => native.block('shell open') }))

import App from '@/App'
import { useAppStore } from '@/stores/appStore'
import { useEditorStore } from '@/stores/editorStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { useChatStore } from '@/stores/chatStore'
import { useToastStore } from '@/stores/toastStore'
import { closeDatabase, getDatabaseRuntimeState } from '@/services/database/db'
import { OpenAICompatibleProvider } from '@/services/ai/providers/openaiCompatible'
import { resetAiClient } from '@/services/ai/aiClient'

let guard: ReturnType<typeof createRuntimeGuard>
let root: HTMLDivElement

beforeEach(() => {
  native.subscriptionReadable=true;native.alternateSource=false;native.readGate=undefined
  native.violations.length = 0
  native.fullscreen = false
  native.selectedPath = 'C:\\smoke\\alpha.md'
  mockWindows('main')
  mockIPC((command, args) => invokeMock(command, args as Record<string, unknown> | undefined), { shouldMockEvents: true })
  mockConvertFileSrc('windows')
  vi.stubGlobal('performance', nodePerformance)
  vi.stubGlobal('fetch', () => native.block('fetch'))
  vi.stubGlobal('XMLHttpRequest', class { constructor() { native.block('XMLHttpRequest') } })
  vi.stubGlobal('WebSocket', class { constructor() { native.block('WebSocket') } })
  if (!HTMLElement.prototype.scrollTo) HTMLElement.prototype.scrollTo = () => undefined
  if (!Range.prototype.getClientRects) Range.prototype.getClientRects = () => [] as unknown as DOMRectList
  if (!Range.prototype.getBoundingClientRect) Range.prototype.getBoundingClientRect = () => new DOMRect()
  localStorage.clear()
  useAppStore.setState(useAppStore.getInitialState())
  useEditorStore.setState(useEditorStore.getInitialState())
  useChatStore.setState(useChatStore.getInitialState())
  useToastStore.setState(useToastStore.getInitialState())
  useAppStore.setState({ sidebarCollapsed: false, aiPanelOpen: false })
  useSettingsStore.setState((state) => ({
    editor: { ...state.editor, defaultOpenMode: 'edit', autoSave: false, modePerformancePolicy: 'memory' },
    appearance: { ...state.appearance, customCursorEnabled: false, fullscreenTransitionEnabled: false, fullscreenBackgroundEnabled: false },
    knowledge: { ...state.knowledge, autoIndexEnabled: false },
    ai: { ...state.ai, apiKey: '', baseUrl: '', chatModel: '', embedding: { ...state.ai.embedding, apiKey: '', baseUrl: '' } },
  }))
  // 避免首次邀请弹出；只跳过产品导览，不替换入口组件。
  localStorage.setItem('guanmo-product-tour-invite-v1', '1')
  // 更新检查走既有 24 小时缓存；Smoke 不验证联网更新。
  localStorage.setItem('guanmo:update:last-check', String(Date.now()))
  root = document.createElement('div')
  root.id = 'root'
  document.body.append(root)
  guard = createRuntimeGuard(root)
})

afterEach(async () => {
  try {
    guard.assertHealthy()
    expect(native.violations).toEqual([])
  } finally {
    // 主动卸载允许壳层消失，但卸载期间的 runtime error 仍须失败。
    guard.disarmShell()
    cleanup()
    root.remove()
    try {
      await vi.dynamicImportSettled()
      await new Promise((resolve) => setTimeout(resolve, 30))
      guard.assertHealthy()
      expect(native.violations).toEqual([])
    } finally {
      guard.stop()
      await closeDatabase()
      resetAiClient('chat')
      vi.restoreAllMocks()
      clearMocks()
      vi.unstubAllGlobals()
    }
  }
})

async function checkpoint(assertSurface: () => void) {
  await waitFor(() => { guard.assertHealthy(); assertSurface() }, { timeout: 8000 })
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)) })
  guard.assertHealthy()
  expect(native.violations).toEqual([])
}

async function boot() {
  render(<App />, { container: root })
  await checkpoint(() => {
    expect(getDatabaseRuntimeState().status).toBe('ready')
    expect(screen.getByTitle('设置')).toBeInTheDocument()
    expect(screen.getByText('未打开文件')).toBeInTheDocument()
  })
  const shell = root.querySelector<HTMLElement>('.bg-gm-canvas')
  expect(shell).not.toBeNull()
  guard.armShell(shell!)
}

describe('Core Smoke（真实 Desktop React Tree，隔离原生 I/O）', () => {
  it('空会话启动并完成主界面首次渲染', async () => { await boot() })

  it('本机计费权威无法读取时保留输入和附件，不调用原模型',async()=>{
    native.subscriptionReadable=false
    const legacy=vi.spyOn(OpenAICompatibleProvider.prototype,'streamChat')
    const user=userEvent.setup();await boot()
    await user.click(screen.getByRole('button',{name:/打开 AI 助手/}))
    const input=await screen.findByPlaceholderText('输入消息... (Enter 发送)',undefined,{timeout:4000})
    await user.type(input,'保持本地草稿')
    act(()=>useChatStore.getState().addContextTag({type:'file',title:'alpha.md',filePath:'C:/smoke/alpha.md'}))
    await user.type(input,'{Enter}')
    await checkpoint(()=>expect(useChatStore.getState().error).toContain('未发送请求'))
    expect(input).toHaveValue('保持本地草稿')
    expect(useChatStore.getState().contextTags.map(t=>t.filePath)).toContain('C:/smoke/alpha.md')
    expect(legacy).not.toHaveBeenCalled()
  })

  it('真正重试只发送刚才失败的草稿，绝不删除或外发另一账户的分页历史',async()=>{
    native.subscriptionReadable=false
    const foreign='fixture-private-history-A',draft='fixture-current-draft'
    const chat=vi.spyOn(OpenAICompatibleProvider.prototype,'streamChat').mockImplementation(async function*(){yield {content:'fixture-retry-completed',done:true}})
    useSettingsStore.setState(s=>({ai:{...s.ai,baseUrl:'http://127.0.0.1:11434',chatModel:'smoke-model',streamEnabled:true}}))
    const user=userEvent.setup();await boot();await user.click(screen.getByRole('button',{name:/打开 AI 助手/}))
    await screen.findByPlaceholderText('输入消息... (Enter 发送)',undefined,{timeout:4000})
    act(()=>useChatStore.setState({messages:[{id:'a-user',role:'user',content:foreign,sessionId:'separate-history',subscriptionOwner:'A'}]}))
    const input=screen.getByPlaceholderText('输入消息... (Enter 发送)')
    await user.type(input,draft+'{Enter}');await checkpoint(()=>expect(useChatStore.getState().error).toContain('未发送请求'))
    expect(chat).not.toHaveBeenCalled();native.subscriptionReadable=true
    await user.click(await screen.findByTitle('重试'))
    await checkpoint(()=>expect(chat).toHaveBeenCalledTimes(1))
    const body=JSON.stringify(chat.mock.calls[0][0].messages)
    expect(body).not.toContain(foreign);expect(body).toContain(draft)
    expect(useChatStore.getState().messages.some(m=>m.id==='a-user')).toBe(true)
  })

  it.each(['changed-source','draft-edited','unrelated-error','new-session'] as const)('只在原失败尝试仍可证明时允许重试：%s',async mode=>{
    const chat=vi.spyOn(OpenAICompatibleProvider.prototype,'streamChat')
    const user=userEvent.setup();await boot();await user.click(screen.getByRole('button',{name:/打开 AI 助手/}))
    const input=await screen.findByPlaceholderText('输入消息... (Enter 发送)',undefined,{timeout:4000})
    if(mode==='unrelated-error'){act(()=>useChatStore.getState().setError('无发送归属的错误'));expect(screen.queryByTitle('重试')).toBeNull();return}
    await (await import('@/services/subscriptionSession')).readAuthority()
    native.subscriptionReadable=false;await user.type(input,'fixture-kept{Enter}')
    await checkpoint(()=>expect(screen.getByTitle('重试')).toBeInTheDocument())
    if(mode==='changed-source'){
      native.subscriptionReadable=true;native.alternateSource=true
      await user.click(screen.getByTitle('重试'))
      await checkpoint(()=>expect(useChatStore.getState().error).toMatch(/来源已变化|草稿属于原连接/))
      expect(input).toHaveValue('fixture-kept')
    }else if(mode==='draft-edited')await user.type(input,'-changed')
    else act(()=>useChatStore.getState().clearMessages())
    expect(screen.queryByTitle('重试')).toBeNull();expect(chat).not.toHaveBeenCalled()
  })

  it('受理后失败：保留原消息并恢复未编辑的草稿，不把未知副作用变成通用重试',async()=>{
    await (async()=>{const user=userEvent.setup();await boot();await user.click(screen.getByRole('button',{name:/打开 AI 助手/}))
      const input=await screen.findByPlaceholderText('输入消息... (Enter 发送)',undefined,{timeout:4000})
      await (await import('@/services/subscriptionSession')).readAuthority()
      await user.type(input,'fixture-not-configured{Enter}')
      await checkpoint(()=>expect(useChatStore.getState().error).toContain('配置'))
      expect(input).toHaveValue('fixture-not-configured');expect(screen.queryByTitle('重试')).toBeNull()
      expect(useChatStore.getState().messages.some(m=>m.role==='user'&&m.content==='fixture-not-configured')).toBe(true)
    })()
  })

  it('Debug Bridge waits for its own real send registration, with one model request and no inferred historical ID',async()=>{
    vi.stubEnv('VITE_GUANMO_DEBUG_BRIDGE','1')
    try{
      const chat=vi.spyOn(OpenAICompatibleProvider.prototype,'streamChat').mockImplementation(async function*(){yield {content:'debug ok',done:true}})
      useSettingsStore.setState(s=>({ai:{...s.ai,baseUrl:'http://127.0.0.1:11434',chatModel:'smoke-model',streamEnabled:true}}))
      const user=userEvent.setup();await boot();await user.click(screen.getByRole('button',{name:/打开 AI 助手/}))
      const bridgeModule=await import('@/services/debugBridge')
      await checkpoint(()=>expect(bridgeModule.hasDebugCommand('ai.send')).toBe(true))
      await (await import('@/services/subscriptionSession')).readAuthority()
      let release!:()=>void;native.readGate=new Promise<void>(r=>{release=r})
      let pending!:ReturnType<NonNullable<typeof window.__GUANMO_DEBUG_BRIDGE__>['invoke']>,settled=false
      act(()=>{pending=window.__GUANMO_DEBUG_BRIDGE__!.invoke('fixture-send','ai.send',{prompt:'fixture-debug-draft'});void pending.then(()=>{settled=true})})
      await act(async()=>{await Promise.resolve()});expect(settled).toBe(false);expect(chat).not.toHaveBeenCalled()
      let reply!:Awaited<typeof pending>;await act(async()=>{release();reply=await pending})
      expect(reply.status).toBe('ok')
      const ids=reply.result as {sessionId:string;userMessageId:string;assistantMessageId:string}
      await checkpoint(()=>{expect(chat).toHaveBeenCalledTimes(1);expect(useChatStore.getState().streaming).toBe(false)})
      expect(useChatStore.getState().messages.find(m=>m.id===ids.userMessageId)?.content).toBe('fixture-debug-draft')
      expect(useChatStore.getState().messages.find(m=>m.id===ids.assistantMessageId)?.parentId).toBe(ids.userMessageId)
      expect(JSON.stringify(chat.mock.calls[0][0].messages)).toContain('fixture-debug-draft')
    }finally{vi.unstubAllEnvs()}
  })

  it('Agent 调用只读工具并展示最终回答', async () => {
    const user = userEvent.setup()
    vi.spyOn(OpenAICompatibleProvider.prototype, 'validateConfig').mockResolvedValue({ ok: true })
    const chat = vi.spyOn(OpenAICompatibleProvider.prototype, 'streamChat')
      .mockImplementationOnce(async function* () {
        yield { content: '', done: false, toolCallDeltas: [{ index: 0, id: 'smoke-call', name: 'read_reading_artifacts', arguments: '{}' }] }
        yield { content: '', done: true }
      })
      .mockImplementationOnce(async function* () {
        yield { content: '已检查最近的阅读成果。', done: false }
        yield { content: '', done: true }
      })
    useSettingsStore.setState(state => ({ ai: { ...state.ai, baseUrl: 'http://127.0.0.1:11434', chatModel: 'smoke-model', streamEnabled: true } }))
    await boot()
    await user.click(screen.getByRole('button', { name: /打开 AI 助手/ }))
    await checkpoint(() => expect(screen.getByPlaceholderText('输入消息... (Enter 发送)')).toBeInTheDocument())
    const input = screen.getByPlaceholderText('输入消息... (Enter 发送)')
    await user.type(input, '查找最近的阅读成果{Enter}')
    await checkpoint(() => {
      expect(screen.getByText('已检查最近的阅读成果。')).toBeInTheDocument()
      expect(useChatStore.getState().streaming).toBe(false)
    })
    expect(chat).toHaveBeenCalledTimes(2)
    expect(chat.mock.calls[1][0].messages).toEqual(expect.arrayContaining([
      expect.objectContaining({ role: 'tool', tool_call_id: 'smoke-call', content: expect.stringContaining('reading_artifact') }),
    ]))
    expect(useChatStore.getState().agentSteps).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'observation', toolName: 'read_reading_artifacts' }),
    ]))
  }, 30000)

  it('AI 与阅读成果快捷键按当前页面开关侧栏，打开 AI 时聚焦并保留草稿', async () => {
    const user = userEvent.setup()
    await boot()
    // 草稿用于验证焦点；隔离挂载时自动发送快捷提问的既有行为。
    useSettingsStore.getState().updateEditorSettings({ autoSendAiShortcut: false })
    let shortcutCount = 0
    const pressShortcut = (shiftKey = false, metaKey = false) => {
      shortcutCount += 1
      fireEvent.keyDown(window, { key: 'j', code: 'KeyJ', ctrlKey: !metaKey, metaKey, shiftKey })
    }
    const expectChatFocused = () => {
      expect(useAppStore.getState().aiPanelOpen, `shortcut ${shortcutCount}`).toBe(true)
      expect(screen.getByPlaceholderText('输入消息... (Enter 发送)')).toHaveFocus()
    }
    pressShortcut()
    await checkpoint(expectChatFocused)
    await user.type(screen.getByPlaceholderText('输入消息... (Enter 发送)'), '保留问题草稿')
    // 对应页面已打开时关闭；再次按下则打开并聚焦。
    pressShortcut()
    await checkpoint(() => expect(useAppStore.getState().aiPanelOpen).toBe(false))
    pressShortcut()
    await checkpoint(expectChatFocused)
    pressShortcut(true)
    await checkpoint(() => {
      expect(useAppStore.getState().aiPanelOpen, `shortcut ${shortcutCount}`).toBe(true)
      expect(getAiPanelView()).toBe('artifacts')
      expect(screen.getByPlaceholderText('搜索阅读成果')).toBeVisible()
    })
    pressShortcut(true)
    await checkpoint(() => expect(useAppStore.getState().aiPanelOpen).toBe(false))
    pressShortcut(true)
    await checkpoint(() => {
      expect(useAppStore.getState().aiPanelOpen, `shortcut ${shortcutCount}`).toBe(true)
      expect(getAiPanelView()).toBe('artifacts')
      expect(screen.getByPlaceholderText('搜索阅读成果')).toBeVisible()
    })
    pressShortcut()
    await checkpoint(expectChatFocused)
    expect(screen.getByPlaceholderText('输入消息... (Enter 发送)')).toHaveValue('保留问题草稿')
    pressShortcut(true)
    await checkpoint(() => {
      expect(useAppStore.getState().aiPanelOpen, `shortcut ${shortcutCount}`).toBe(true)
      expect(getAiPanelView()).toBe('artifacts')
      expect(screen.getByPlaceholderText('搜索阅读成果')).toBeVisible()
    })
    // 已打开的成果视图与 macOS Meta 键入口。
    pressShortcut(false, true)
    await checkpoint(expectChatFocused)
    await user.click(screen.getByTitle('进入全屏 F11'))
    await checkpoint(() => expect(useAppStore.getState().isFullscreen).toBe(true))
    await checkpoint(() => expect(useAppStore.getState().aiPanelOpen).toBe(false))
    pressShortcut(true)
    await checkpoint(() => {
      expect(useAppStore.getState().aiPanelOpen, `shortcut ${shortcutCount}`).toBe(true)
      expect(getAiPanelView()).toBe('artifacts')
      expect(screen.getByPlaceholderText('搜索阅读成果')).toBeVisible()
    })
    pressShortcut()
    await checkpoint(expectChatFocused)
    pressShortcut()
    await checkpoint(() => expect(useAppStore.getState().aiPanelOpen).toBe(false))
    pressShortcut()
    await checkpoint(expectChatFocused)
    await user.click(screen.getByTitle('退出全屏'))
    await checkpoint(() => expect(useAppStore.getState().isFullscreen).toBe(false))
  }, 30000)

  it('通用设置的主动关怀独立显示，时长提示随使用统计启停', async () => {
    const user = userEvent.setup()
    const settings = useSettingsStore.getState()
    settings.updateUsageTrackingSettings({ enabled: true })
    settings.updateProactiveCareSettings({ enabled: true, durationEnabled: true })
    await boot()
    await user.click(screen.getByTitle('设置'))
    await checkpoint(() => expect(screen.getByRole('tab', { name: /通用/ })).toBeVisible())
    await user.click(screen.getByRole('tab', { name: /通用/ }))

    const care = within(await screen.findByRole('region', { name: '温馨提醒' }))
    const master = care.getByRole('switch', { name: '启用温馨提醒' })
    const duration = care.getByRole('switch', { name: '使用时长提醒' })
    const holiday = care.getByRole('switch', { name: '节日祝福' })
    const notifications = care.getByRole('switch', { name: '使用系统通知' })
    await user.click(screen.getByLabelText('统计设置'))
    const usageMenu = within(screen.getByLabelText('统计设置').parentElement!)
    expect(usageMenu.getAllByRole('switch')).toHaveLength(1)
    const tracking = usageMenu.getByRole('switch', { name: '记录使用时长' })

    expect(duration).toBeEnabled()
    await user.click(tracking)
    await checkpoint(() => {
      expect(duration).toBeDisabled()
      expect(duration.parentElement).toHaveAttribute('title', '请在使用统计的设置中开启记录使用时长')
      expect(holiday).toBeEnabled()
      expect(notifications).toBeEnabled()
    })
    await user.click(tracking)
    await checkpoint(() => {
      expect(duration).toBeEnabled()
      expect(duration).toBeChecked()
    })
    await user.click(master)
    await checkpoint(() => {
      expect(duration).toBeDisabled()
      expect(holiday).toBeDisabled()
      expect(notifications).toBeDisabled()
    })
    await user.click(master)
    expect(duration).toBeEnabled()
  }, 30000)

  it('Markdown 编辑/预览/分屏/全屏、侧栏、AI/阅读成果、设置/知识库和 Tab 往返', async () => {
    const user = userEvent.setup()
    await boot()
    await user.click(screen.getByTitle('打开文件'))
    await checkpoint(() => expect(root.querySelector('.cm-content')?.textContent).toContain('Smoke Alpha'))
    expect(useEditorStore.getState().tabs[0]?.filePath).toBe('C:\\smoke\\alpha.md')

    await user.click(screen.getByRole('button', { name: '更多视图与导出操作' }))
    await user.click(screen.getByRole('menuitem', { name: '预览模式' }))
    await checkpoint(() => expect(screen.getByRole('heading', { name: 'Smoke Alpha' })).toBeInTheDocument())
    await user.click(screen.getByRole('button', { name: '更多视图与导出操作' }))
    await user.click(screen.getByRole('menuitem', { name: '编辑与预览' }))
    await checkpoint(() => {
      expect(root.querySelector('.cm-content')?.textContent).toContain('Smoke Alpha')
      expect(screen.getByRole('heading', { name: 'Smoke Alpha' })).toBeInTheDocument()
    })
    await user.click(screen.getByRole('button', { name: '更多视图与导出操作' }))
    await user.click(screen.getByRole('menuitem', { name: '预览模式' }))
    await user.click(screen.getByTitle('进入全屏 F11'))
    await checkpoint(() => {
      expect(useAppStore.getState().isFullscreen).toBe(true)
      expect(screen.getByTitle('退出全屏')).toBeInTheDocument()
      expect(screen.getByRole('heading', { name: 'Smoke Alpha' })).toBeInTheDocument()
    })
    await user.click(screen.getByTitle('退出全屏'))
    await checkpoint(() => expect(screen.getByTitle('设置')).toBeInTheDocument())

    await user.click(screen.getByRole('button', { name: /打开 AI 助手/ }))
    await checkpoint(() => {
      expect(screen.getByText('AI 助手')).toBeInTheDocument()
      expect(screen.getByPlaceholderText('输入消息... (Enter 发送)')).toBeInTheDocument()
    })
    await user.click(screen.getByRole('button', { name: '打开阅读成果' }))
    await checkpoint(() => expect(screen.getByPlaceholderText('搜索阅读成果')).toBeInTheDocument())
    await user.click(screen.getByRole('button', { name: /打开 AI 助手/ }))
    await checkpoint(() => expect(screen.getByPlaceholderText('输入消息... (Enter 发送)')).toBeInTheDocument())
    await user.click(screen.getByRole('button', { name: '关闭面板' }))
    await checkpoint(() => {
      const content = root.querySelector<HTMLElement>('.gm-layout-ai-panel .gm-layout-sidebar-content')
      expect(content).not.toBeNull()
      expect(content?.inert).toBe(true)
      expect(screen.getByRole('button', { name: /打开 AI 助手/ })).toHaveFocus()
    })
    await user.click(screen.getByRole('button', { name: /打开 AI 助手/ }))
    await checkpoint(() => expect(screen.getByPlaceholderText('输入消息... (Enter 发送)')).toBeInTheDocument())

    await user.click(screen.getByTitle('折叠侧边栏'))
    await checkpoint(() => {
      const content = root.querySelector<HTMLElement>('.gm-layout-sidebar > .gm-layout-sidebar-content')
      expect(content).not.toBeNull()
      expect(content?.inert).toBe(true)
      expect(screen.getByRole('button', { name: '展开侧边栏' })).toHaveFocus()
    })
    await user.click(screen.getByRole('button', { name: '展开侧边栏' }))
    await checkpoint(() => expect(screen.getByText('文件侧边栏')).toBeInTheDocument())

    await user.click(screen.getByTitle('设置'))
    await checkpoint(() => expect(screen.getByText('AI 模型')).toBeInTheDocument())
    await user.click(screen.getByText('管理文档'))
    await checkpoint(() => {
      expect(screen.getByText('知识库文档管理')).toBeInTheDocument()
      expect(screen.getByText('暂无已入库文档')).toBeInTheDocument()
    })
    await user.click(screen.getByRole('button', { name: '关闭知识库管理' }))
    await checkpoint(() => expect(screen.queryByText('知识库文档管理')).not.toBeInTheDocument())
    fireEvent.keyDown(document, { key: 'Escape' })
    await checkpoint(() => expect(screen.queryByText('AI 模型')).not.toBeInTheDocument())

    await user.click(screen.getByTitle('打开文件夹'))
    await checkpoint(() => {
      expect(screen.getByText('smoke')).toBeInTheDocument()
      expect(screen.getAllByText('beta.md').length).toBeGreaterThan(0)
    })
    native.selectedPath = 'C:\\smoke\\beta.md'
    await user.click(screen.getByTitle('打开文件'))
    await checkpoint(() => expect(screen.getByRole('heading', { name: 'Smoke Beta' })).toBeInTheDocument())
    for (const name of ['alpha.md', 'beta.md', 'alpha.md']) {
      const tab = screen.getAllByText(name).find((element) => element.closest('[role="button"][draggable]'))
      expect(tab).toBeDefined()
      await user.click(tab!)
      await checkpoint(() => expect(screen.getByRole('heading', { name: name === 'alpha.md' ? 'Smoke Alpha' : 'Smoke Beta' })).toBeInTheDocument())
    }
    await user.click(screen.getByTitle('切换到编辑模式'))
    await checkpoint(() => expect(root.querySelector('.cm-content')?.textContent).toContain('Smoke Alpha'))
  }, 30000)
})
