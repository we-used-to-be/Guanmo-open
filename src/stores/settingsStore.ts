import { normalizeReviewOverrides, reviewContextChanged, reviewTargetKey, updateReviewOverrides } from '@/services/ai/modelCapabilities'
import { DEFAULT_STATUS_DISPLAY, normalizeStatusDisplay, type StatusDisplay } from '@/services/statusQuotes'
import { pendingLegacyCredentials } from '@/services/legacyApiCredentials'
import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import type { AiConfig, ChatProtocol, CustomPreset, EmbeddingConfig, EmbeddingProtocol, ProviderId } from '@/services/ai/types'
import { DEFAULT_AI_CONFIG } from '@/services/ai/types'
import { inferProvider, resetAiClient } from '@/services/ai/aiClient'
import type { WebSearchConfig } from '@/services/webSearch'
import { updateSearchConfig } from '@/services/webSearch'
import { DEFAULT_REQUEST_TIMEOUT_MS, normalizeRequestTimeoutMs } from '@/services/requestTimeout'
import { isTauri } from '@/hooks/useTauri'
import { configureApiConnection } from '@/services/secureStorage'
import { chatConnection, embeddingConnection, searchConnection, connectionIdentity, type ApiConnection, type ApiConnectionStatus } from '@/services/apiConnection'
import { toast } from '@/services/toast'
import {
  createDefaultAiShortcutActions,
  normalizeAiShortcutActions,
  type AiShortcutAction,
} from '@/services/aiShortcutActions'
import {
  DEFAULT_APPEARANCE_CONFIG_V1,
  resolveAppearanceConfig,
  resolveLastLightThemeId,
  resolveThemeId,
  THEME_IDS,
} from '@/services/appearance/appearanceSchema'
import type { AppearanceConfigV1, CustomThemeDefinition, NonDarkThemeId, ThemeId, ThemeSlot } from '@/services/appearance/appearanceSchema'
import { createAppearanceRegistry } from '@/services/appearance/appearanceRegistry'
import { normalizePreviewScrollDamping, PREVIEW_SCROLL_DAMPING } from '@/services/previewWheel'
import { setAppearanceRegistry, syncDocumentTheme as applyDocumentTheme } from '@/services/appearance/appearanceDom'

export { THEME_IDS, resolveLastLightThemeId, resolveThemeId }
export type { NonDarkThemeId, ThemeId }

interface EditorSettings {
  tocStyle: 'list' | 'overview'
  singlePreviewWidth: 'reading' | 'fill'
  previewScrollDamping: number
  fontSize: number
  lineHeight: number
  fontFamily: string
  tabSize: number
  wordWrap: boolean
  lineNumbers: boolean
  minimap: boolean
  autoSave: boolean
  autoSaveDelay: number
  syncScroll: boolean
  autoSendAiShortcut: boolean
  inlinePreviewEdit: boolean
  modePerformancePolicy: 'memory' | 'balanced' | 'speed'
  fullscreenContentPaddingPercent: number
  defaultOpenMode: 'edit' | 'preview'
}

export const AI_ASSISTANT_FONT_SIZES = [12, 14, 16, 18] as const
export type AiAssistantFontSize = typeof AI_ASSISTANT_FONT_SIZES[number]

// 保留字段名与持久化结构，避免旧版本配置读取失败；运行时唯一头像方案为小球。
export const AI_AVATAR_STYLES = ['sprite'] as const
export type AiAvatarStyle = typeof AI_AVATAR_STYLES[number]

interface AppearanceSettings extends AppearanceConfigV1 {
  customCursorEnabled: boolean
  aiAssistantName: string
  aiAvatarStyle: AiAvatarStyle
  aiAssistantFontSize: AiAssistantFontSize
  fullscreenTransitionEnabled: boolean
  sendMessageAnimationEnabled: boolean
  fullscreenOptionAnimationEnabled: boolean
  lastLightThemeId: NonDarkThemeId
  fullscreenBackgroundPath: string | null
  fullscreenBackgroundBlur: number
  fullscreenBackgroundEnabled: boolean
  fullscreenBackgroundScene: 'snow' | 'sea' | 'stars' | 'custom' | `local:${string}`
}

interface KnowledgeSettings {
  autoIndexEnabled: boolean
  autoMemoryExtractionEnabled: boolean
}

interface UsageTrackingSettings {
  enabled: boolean
}

interface ProactiveCareSettings {
  enabled: boolean
  durationEnabled: boolean
  holidayEnabled: boolean
  systemNotificationsEnabled: boolean
}

interface SettingsState {
  statusDisplay: StatusDisplay
  updateStatusDisplay: (settings: Partial<StatusDisplay>) => void
  ai: AiConfig
  aiContextOverrides: Record<string, number>
  setAiContextWindow: (target: AiConfig, value: number | null) => void
  reviewContextOverrides: Record<string, number>
  setReviewContextWindow: (target: AiConfig, value: number | null) => void
  resetReviewContextWindows: () => void
  editor: EditorSettings
  appearance: AppearanceSettings
  webSearch: WebSearchConfig
  knowledge: KnowledgeSettings
  usageTracking: UsageTrackingSettings
  proactiveCare: ProactiveCareSettings
  aiShortcutActions: AiShortcutAction[]
  customChatPresets: CustomPreset[]
  customEmbeddingPresets: CustomPreset[]

  updateAiConfig: (config: Partial<AiConfig>) => void
  updateEmbeddingConfig: (config: Partial<EmbeddingConfig>) => void
  updateEditorSettings: (settings: Partial<EditorSettings>) => void
  updateAppearanceSettings: (settings: Partial<Omit<AppearanceSettings, 'version'>>) => void
  updateWebSearchConfig: (config: Partial<WebSearchConfig>) => void
  updateKnowledgeSettings: (settings: Partial<KnowledgeSettings>) => void
  // 仅将 Web 密钥运行时读取到的 API Key 写入内存（不触发 secureStorage 持久化）
  applyWebRuntimeApiKeys: (keys: { chatApiKey: string; webSearchApiKey: string }) => void
  applyDesktopCredentialStatus: (kind: ApiConnection['kind'], configured: boolean, revision: number) => void
  updateUsageTrackingSettings: (settings: Partial<UsageTrackingSettings>) => void
  updateProactiveCareSettings: (settings: Partial<ProactiveCareSettings>) => void
  setAiShortcutActions: (actions: AiShortcutAction[]) => void
  resetAiShortcutActions: () => void
  addCustomChatPreset: (preset: CustomPreset) => void
  removeCustomChatPreset: (id: string) => void
  addCustomEmbeddingPreset: (preset: CustomPreset) => void
  removeCustomEmbeddingPreset: (id: string) => void
  addCustomTheme: (theme: CustomThemeDefinition) => boolean
  updateCustomTheme: (theme: CustomThemeDefinition) => boolean
  removeTheme: (themeId: ThemeId) => boolean
  restoreDefaultThemes: () => void
}

export const FULLSCREEN_CONTENT_PADDING_PERCENT = {
  min: 2,
  max: 30,
  step: 1,
  default: 7,
} as const

const LEGACY_FULLSCREEN_CONTENT_PADDING_REFERENCE_WIDTH = 1280

function resolveFullscreenContentPaddingPercent(value: unknown, legacyValue?: unknown) {
  const numericValue = typeof value === 'number' && Number.isFinite(value)
    ? value
    : typeof legacyValue === 'number' && Number.isFinite(legacyValue)
      ? Math.round((legacyValue / LEGACY_FULLSCREEN_CONTENT_PADDING_REFERENCE_WIDTH) * 100)
      : FULLSCREEN_CONTENT_PADDING_PERCENT.default
  return Math.min(
    FULLSCREEN_CONTENT_PADDING_PERCENT.max,
    Math.max(FULLSCREEN_CONTENT_PADDING_PERCENT.min, Math.round(numericValue)),
  )
}

function resolveFullscreenBackgroundScene(value: unknown): AppearanceSettings['fullscreenBackgroundScene'] {
  if (value === 'snow' || value === 'sea' || value === 'stars') return value
  if (typeof value === 'string' && /^local:[0-9a-f-]{36}$/i.test(value)) return value as `local:${string}`
  return 'custom'
}

const DEFAULT_EDITOR_SETTINGS: EditorSettings = {
  tocStyle: 'overview',
  singlePreviewWidth: 'reading',
  previewScrollDamping: PREVIEW_SCROLL_DAMPING.default,
  fontSize: 14,
  lineHeight: 1.65,
  fontFamily: "'JetBrains Mono', 'Cascadia Code', monospace",
  tabSize: 2,
  wordWrap: true,
  lineNumbers: true,
  minimap: false,
  autoSave: true,
  autoSaveDelay: 1000,
  syncScroll: true,
  autoSendAiShortcut: true,
  inlinePreviewEdit: true,
  modePerformancePolicy: 'balanced',
  fullscreenContentPaddingPercent: FULLSCREEN_CONTENT_PADDING_PERCENT.default,
  defaultOpenMode: 'preview',
}

const DEFAULT_APPEARANCE_SETTINGS: AppearanceSettings = {
  ...DEFAULT_APPEARANCE_CONFIG_V1,
  customCursorEnabled: false,
  aiAssistantName: 'Momo',
  aiAvatarStyle: 'sprite',
  aiAssistantFontSize: 14,
  fullscreenTransitionEnabled: true,
  sendMessageAnimationEnabled: true,
  fullscreenOptionAnimationEnabled: true,
  lastLightThemeId: 'warm',
  fullscreenBackgroundPath: null,
  fullscreenBackgroundBlur: 0,
  fullscreenBackgroundEnabled: false,
  fullscreenBackgroundScene: 'custom',
}

function resolveAiAssistantFontSize(value: unknown): AiAssistantFontSize {
  return typeof value === 'number' && AI_ASSISTANT_FONT_SIZES.includes(value as AiAssistantFontSize)
    ? value as AiAssistantFontSize
    : DEFAULT_APPEARANCE_SETTINGS.aiAssistantFontSize
}

const DEFAULT_WEB_SEARCH: WebSearchConfig = {
  provider: 'tavily',
  apiKey: '',
  maxResults: 5,
  customUrl: '',
  timeout: DEFAULT_REQUEST_TIMEOUT_MS,
}

const DEFAULT_KNOWLEDGE_SETTINGS: KnowledgeSettings = {
  autoIndexEnabled: true,
  autoMemoryExtractionEnabled: true,
}

const DEFAULT_USAGE_TRACKING_SETTINGS: UsageTrackingSettings = {
  enabled: true,
}

const DEFAULT_PROACTIVE_CARE_SETTINGS: ProactiveCareSettings = {
  enabled: true,
  durationEnabled: true,
  holidayEnabled: true,
  systemNotificationsEnabled: false,
}

export function resolveAiAvatarStyle(
  appearance: unknown,
  current: { appearance: AppearanceSettings },
): AiAvatarStyle {
  // 兼容旧版 aiAvatarStyle 与 aiMascotAvatarEnabled，但已移除的方案统一迁移为小球。
  void appearance
  void current
  return 'sprite'
}

export function syncDocumentTheme(themeId: ThemeId) {
  applyDocumentTheme(themeId)
}

export const useSettingsStore = create<SettingsState>()(
  persist(
    (set) => ({
      statusDisplay: DEFAULT_STATUS_DISPLAY,
      updateStatusDisplay: (settings) => set((state) => ({ statusDisplay: normalizeStatusDisplay({ ...state.statusDisplay, ...settings }) })),
      ai: DEFAULT_AI_CONFIG,
      aiContextOverrides: {},
      setAiContextWindow: (target, value) => {
        const key = reviewTargetKey(target)
        if (!key || (value !== null && ![8192,16384,32768,65536,131072,262144].includes(value))) return
        set(s => ({aiContextOverrides: {...s.aiContextOverrides,[key]:value ?? 0},
          reviewContextOverrides:updateReviewOverrides(s.reviewContextOverrides,target,null)}))
        reviewContextChanged()
      },
      reviewContextOverrides: {},
      resetReviewContextWindows: () => { set({ reviewContextOverrides: {}, aiContextOverrides: {} }); reviewContextChanged() },
      setReviewContextWindow: (target, value) => {
        set(s => ({ reviewContextOverrides: updateReviewOverrides(s.reviewContextOverrides, target, value) }))
        reviewContextChanged()
      },
      editor: DEFAULT_EDITOR_SETTINGS,
      appearance: DEFAULT_APPEARANCE_SETTINGS,
      webSearch: DEFAULT_WEB_SEARCH,
      knowledge: DEFAULT_KNOWLEDGE_SETTINGS,
      usageTracking: DEFAULT_USAGE_TRACKING_SETTINGS,
      proactiveCare: DEFAULT_PROACTIVE_CARE_SETTINGS,
      aiShortcutActions: createDefaultAiShortcutActions(),
      customChatPresets: [],
      customEmbeddingPresets: [],

      updateAiConfig: (config) => {
        set((s) => {
          const ai = { ...s.ai, ...config, ...(isTauri() ? { apiKey: '' } : {}) }
          if (isTauri()) ai.embedding = { ...ai.embedding, apiKey: '' }
          if (isTauri() && connectionIdentity(chatConnection(ai)) !== connectionIdentity(chatConnection(s.ai))) {
            ai.apiKeyConfigured = false
          }
          return { ai }
        })
        resetAiClient('chat')
        if (isTauri() && ('apiKey' in config || 'baseUrl' in config || 'protocol' in config)) void syncDesktopCredential('chat', { value: config.apiKey }).catch(() => toast.error('API 配置保存失败，请重试'))
      },

      updateEmbeddingConfig: (config) => {
        set((s) => {
          const embedding = { ...s.ai.embedding, ...config, ...(isTauri() ? { apiKey: '' } : {}) }
          if (isTauri() && connectionIdentity(embeddingConnection(embedding)) !== connectionIdentity(embeddingConnection(s.ai.embedding))) {
            embedding.apiKeyConfigured = false
          }
          return { ai: { ...s.ai, embedding } }
        })
        resetAiClient('embedding')
        if (isTauri() && ('apiKey' in config || 'baseUrl' in config || 'protocol' in config)) void syncDesktopCredential('embedding', { value: config.apiKey }).catch(() => toast.error('Embedding 配置保存失败，请重试'))
      },

      updateEditorSettings: (settings) =>
        set((s) => ({ editor: { ...s.editor, ...settings, ...(settings.previewScrollDamping !== undefined ? { previewScrollDamping: normalizePreviewScrollDamping(settings.previewScrollDamping) } : {}) } })),

      updateKnowledgeSettings: (settings) => {
        set((s) => ({ knowledge: { ...s.knowledge, ...settings } }))
      },

      applyWebRuntimeApiKeys: ({ chatApiKey, webSearchApiKey }) => {
        if (isTauri()) return
        set((s) => ({
          ai: { ...s.ai, apiKey: chatApiKey },
          webSearch: { ...s.webSearch, apiKey: webSearchApiKey },
        }))
      },

      applyDesktopCredentialStatus: (kind, configured, revision) => {
        set((state) => {
          const metadata = { apiKey: '', apiKeyConfigured: configured, credentialVersion: revision }
          if (kind === 'chat') return { ai: { ...state.ai, ...metadata } }
          if (kind === 'embedding') return { ai: { ...state.ai, embedding: { ...state.ai.embedding, ...metadata } } }
          const webSearch = { ...state.webSearch, ...metadata }
          updateSearchConfig(webSearch)
          return { webSearch }
        })
      },

      updateUsageTrackingSettings: (settings) =>
        set((s) => ({ usageTracking: { ...s.usageTracking, ...settings } })),

      updateProactiveCareSettings: (settings) =>
        set((s) => ({ proactiveCare: { ...s.proactiveCare, ...settings } })),

      setAiShortcutActions: (actions) =>
        set({ aiShortcutActions: actions.map((action) => ({ ...action })) }),

      resetAiShortcutActions: () =>
        set({ aiShortcutActions: createDefaultAiShortcutActions() }),

      updateAppearanceSettings: (settings) =>
        set((s) => {
          const appearance: AppearanceSettings = {
            ...s.appearance,
            ...settings,
            version: DEFAULT_APPEARANCE_CONFIG_V1.version,
          }
          const registry = createAppearanceRegistry(appearance.themeSlots)
          setAppearanceRegistry(registry)
          if (settings.themeId && registry.getTheme(settings.themeId).colorScheme !== 'dark') {
            appearance.lastLightThemeId = settings.themeId
          }
          if ('themeId' in settings) applyDocumentTheme(appearance.themeId)
          return { appearance }
        }),

      updateWebSearchConfig: (config) => {
        set((s) => {
          const webSearch = { ...s.webSearch, ...config, ...(isTauri() ? { apiKey: '' } : {}) }
          if (isTauri() && connectionIdentity(searchConnection(webSearch)) !== connectionIdentity(searchConnection(s.webSearch))) {
            webSearch.apiKeyConfigured = false
          }
          updateSearchConfig(webSearch)
          return { webSearch }
        })
        if (isTauri() && ('apiKey' in config || 'provider' in config || 'customUrl' in config)) void syncDesktopCredential('search', { value: config.apiKey }).catch(() => toast.error('搜索配置保存失败，请重试'))
      },

      addCustomChatPreset: (preset) =>
        set((s) => {
          const existing = s.customChatPresets.findIndex((p) => p.id === preset.id)
          if (existing >= 0) {
            const updated = [...s.customChatPresets]
            updated[existing] = preset
            return { customChatPresets: updated }
          }
          return { customChatPresets: [...s.customChatPresets, preset] }
        }),

      removeCustomChatPreset: (id) =>
        set((s) => ({ customChatPresets: s.customChatPresets.filter((p) => p.id !== id) })),

      addCustomEmbeddingPreset: (preset) =>
        set((s) => {
          const existing = s.customEmbeddingPresets.findIndex((p) => p.id === preset.id)
          if (existing >= 0) {
            const updated = [...s.customEmbeddingPresets]
            updated[existing] = preset
            return { customEmbeddingPresets: updated }
          }
          return { customEmbeddingPresets: [...s.customEmbeddingPresets, preset] }
        }),

      removeCustomEmbeddingPreset: (id) =>
        set((s) => ({ customEmbeddingPresets: s.customEmbeddingPresets.filter((p) => p.id !== id) })),

      addCustomTheme: (theme) => {
        let added = false
        set((s) => {
          const slots = [...s.appearance.themeSlots] as [ThemeSlot, ThemeSlot]
          const emptyIndex = slots.findIndex((slot) => slot === null)
          if (emptyIndex < 0) return s
          const registry = createAppearanceRegistry(slots)
          const duplicate = registry.themes.some((entry) => (
            entry.label.trim().toLocaleLowerCase() === theme.label.trim().toLocaleLowerCase()
          ))
          if (duplicate) return s
          slots[emptyIndex] = { kind: 'custom', theme }
          const nextRegistry = createAppearanceRegistry(slots)
          setAppearanceRegistry(nextRegistry)
          const appearance: AppearanceSettings = {
            ...s.appearance,
            themeId: theme.id,
            lastLightThemeId: theme.colorScheme === 'dark' ? s.appearance.lastLightThemeId : theme.id,
            themeSlots: slots,
            version: DEFAULT_APPEARANCE_CONFIG_V1.version,
          }
          applyDocumentTheme(appearance.themeId)
          added = true
          return { appearance }
        })
        return added
      },

      updateCustomTheme: (theme) => {
        let updated = false
        set((s) => {
          const slots = [...s.appearance.themeSlots] as [ThemeSlot, ThemeSlot]
          const slotIndex = slots.findIndex((slot) => slot?.kind === 'custom' && slot.theme.id === theme.id)
          if (slotIndex < 0) return s
          const currentRegistry = createAppearanceRegistry(slots)
          const duplicate = currentRegistry.themes.some((entry) => (
            entry.id !== theme.id
            && entry.label.trim().toLocaleLowerCase() === theme.label.trim().toLocaleLowerCase()
          ))
          if (duplicate) return s

          slots[slotIndex] = { kind: 'custom', theme }
          const registry = createAppearanceRegistry(slots)
          setAppearanceRegistry(registry)
          const appearance: AppearanceSettings = {
            ...s.appearance,
            themeSlots: slots,
            version: DEFAULT_APPEARANCE_CONFIG_V1.version,
          }
          applyDocumentTheme(appearance.themeId)
          updated = true
          return { appearance }
        })
        return updated
      },

      removeTheme: (themeId) => {
        let removed = false
        set((s) => {
          if (themeId === 'warm' || themeId === 'light' || themeId === 'dark') return s
          const slots = [...s.appearance.themeSlots] as [ThemeSlot, ThemeSlot]
          const slotIndex = slots.findIndex((slot) => (
            slot?.kind === 'builtin'
              ? slot.themeId === themeId
              : slot?.kind === 'custom' && slot.theme.id === themeId
          ))
          if (slotIndex < 0) return s
          slots[slotIndex] = null
          const registry = createAppearanceRegistry(slots)
          setAppearanceRegistry(registry)
          const themeExists = registry.themes.some((theme) => theme.id === s.appearance.themeId)
          const lightExists = registry.themes.some((theme) => (
            theme.id === s.appearance.lastLightThemeId && theme.colorScheme === 'light'
          ))
          const appearance: AppearanceSettings = {
            ...s.appearance,
            themeId: themeExists ? s.appearance.themeId : 'warm',
            lastLightThemeId: lightExists ? s.appearance.lastLightThemeId : 'warm',
            themeSlots: slots,
            version: DEFAULT_APPEARANCE_CONFIG_V1.version,
          }
          applyDocumentTheme(appearance.themeId)
          removed = true
          return { appearance }
        })
        return removed
      },

      restoreDefaultThemes: () => set((s) => {
        const themeSlots = DEFAULT_APPEARANCE_CONFIG_V1.themeSlots
        const registry = createAppearanceRegistry(themeSlots)
        setAppearanceRegistry(registry)
        const themeId = registry.themes.some((theme) => theme.id === s.appearance.themeId)
          ? s.appearance.themeId
          : 'warm'
        const lastLightThemeId = registry.themes.some((theme) => (
          theme.id === s.appearance.lastLightThemeId && theme.colorScheme === 'light'
        )) ? s.appearance.lastLightThemeId : 'warm'
        applyDocumentTheme(themeId)
        return {
          appearance: {
            ...s.appearance,
            themeId,
            lastLightThemeId,
            themeSlots,
            version: DEFAULT_APPEARANCE_CONFIG_V1.version,
          },
        }
      }),
    }),
    {
      name: 'guanmo-settings',
      partialize: (state) => ({
        ...state,
        legacyApiCredentials: isTauri() ? pendingLegacyCredentials() : undefined,
        ai: {
          ...state.ai,
          apiKey: '',
          apiKeyConfigured: undefined, credentialVersion: undefined,
          embedding: { ...state.ai.embedding, apiKey: '', apiKeyConfigured: undefined, credentialVersion: undefined },
        },
        webSearch: { ...state.webSearch, apiKey: '', apiKeyConfigured: undefined, credentialVersion: undefined },
      }),
      merge: (persisted, current) => {
        const saved = { ...(persisted as Partial<SettingsState>) }
        delete (saved as Record<string, unknown>).legacyApiCredentials
        // 向后兼容：旧配置没有 protocol/provider，自动补全
        const savedAi = saved.ai
        const patchedAi = savedAi ? {
          ...current.ai,
          ...savedAi,
          timeout: normalizeRequestTimeoutMs(savedAi.timeout),
          protocol: savedAi.protocol || 'openai-chat' as const,
          provider: savedAi.provider || (savedAi.baseUrl ? inferProvider(savedAi.baseUrl) : 'custom' as const),
          embedding: savedAi.embedding ? {
            ...current.ai.embedding,
            ...savedAi.embedding,
            protocol: savedAi.embedding.protocol || 'openai-embedding' as const,
            provider: savedAi.embedding.provider || (savedAi.embedding.baseUrl ? inferProvider(savedAi.embedding.baseUrl) : 'custom' as const),
            apiKey: '',
            apiKeyConfigured: false, credentialVersion: undefined,
            timeout: normalizeRequestTimeoutMs(savedAi.embedding.timeout),
          } : current.ai.embedding,
          apiKey: '',
          apiKeyConfigured: false, credentialVersion: undefined,
        } : undefined
        const patchedWebSearch = saved.webSearch ? {
          ...current.webSearch,
          ...saved.webSearch,
          provider: (saved.webSearch as { provider?: string }).provider === 'duckduckgo'
            ? 'tavily'
            : saved.webSearch.provider,
          apiKey: '',
          apiKeyConfigured: false, credentialVersion: undefined,
          timeout: normalizeRequestTimeoutMs(saved.webSearch.timeout),
        } : current.webSearch
        // 向后兼容：旧自定义预设没有 protocol/provider，补齐后类型断言
        const VALID_CHAT_PROTOCOLS: ChatProtocol[] = ['openai-chat', 'anthropic-messages', 'openai-responses']
        const patchedChatPresets: CustomPreset[] = (saved.customChatPresets || []).map((p) => ({
          id: p.id || '',
          label: p.label || '',
          protocol: VALID_CHAT_PROTOCOLS.includes((p as unknown as Record<string, unknown>).protocol as ChatProtocol)
            ? (p as unknown as Record<string, unknown>).protocol as ChatProtocol
            : 'openai-chat',
          provider: ((p as unknown as Record<string, unknown>).provider as ProviderId) || (p.baseUrl ? inferProvider(p.baseUrl) : 'custom'),
          baseUrl: p.baseUrl || '',
          chatModel: p.chatModel,
          embeddingModel: p.embeddingModel,
          capabilities: p.capabilities,
        }))
        const patchedEmbPresets: CustomPreset[] = (saved.customEmbeddingPresets || []).map((p) => ({
          id: p.id || '',
          label: p.label || '',
          protocol: ((p as unknown as Record<string, unknown>).protocol as EmbeddingProtocol) || 'openai-embedding',
          provider: ((p as unknown as Record<string, unknown>).provider as ProviderId) || (p.baseUrl ? inferProvider(p.baseUrl) : 'custom'),
          baseUrl: p.baseUrl || '',
          chatModel: p.chatModel,
          embeddingModel: p.embeddingModel,
          capabilities: p.capabilities,
        }))
        return {
          ...current,
          ...saved,
          statusDisplay: normalizeStatusDisplay(saved.statusDisplay),
          ai: patchedAi || current.ai,
          aiContextOverrides: normalizeReviewOverrides(saved.aiContextOverrides, undefined, true),
          reviewContextOverrides: normalizeReviewOverrides(saved.reviewContextOverrides, patchedAi),
          customChatPresets: patchedChatPresets.length > 0 ? patchedChatPresets : current.customChatPresets,
          customEmbeddingPresets: patchedEmbPresets.length > 0 ? patchedEmbPresets : current.customEmbeddingPresets,
          editor: (() => {
            const savedEditor = (saved.editor ?? {}) as Record<string, unknown>
            const {
              modePrewarm: _mp,
              modeResourcePolicy: _mrp,
              modePerformancePolicy: _mpp,
              fullscreenContentPadding: legacyFullscreenContentPadding,
              ...cleanSaved
            } = savedEditor as Record<string, unknown>
            const mergedEditor = {
              ...current.editor,
              ...cleanSaved,
              tocStyle: cleanSaved.tocStyle === 'list' ? 'list' as const : 'overview' as const,
              singlePreviewWidth: cleanSaved.singlePreviewWidth === 'fill' ? 'fill' as const : 'reading' as const,
              previewScrollDamping: normalizePreviewScrollDamping(cleanSaved.previewScrollDamping),
            }
            const fullscreenContentPaddingPercent = resolveFullscreenContentPaddingPercent(
              cleanSaved.fullscreenContentPaddingPercent,
              legacyFullscreenContentPadding,
            )
            const validPolicies = ['memory', 'balanced', 'speed']
            const newPolicy = savedEditor.modePerformancePolicy
            if (typeof newPolicy === 'string' && validPolicies.includes(newPolicy)) {
              return {
                ...mergedEditor,
                fullscreenContentPaddingPercent,
                modePerformancePolicy: newPolicy as 'memory' | 'balanced' | 'speed',
              }
            }
            const oldPrewarm = savedEditor.modePrewarm
            const oldResource = savedEditor.modeResourcePolicy
            const prewarmValid = typeof oldPrewarm === 'string' && ['off', 'smart', 'turbo'].includes(oldPrewarm as string)
            const resourceValid = typeof oldResource === 'string' && validPolicies.includes(oldResource as string)
            let migrated: 'memory' | 'balanced' | 'speed' = 'balanced'
            if (prewarmValid && !resourceValid) {
              migrated = ({ off: 'memory' as const, smart: 'balanced' as const, turbo: 'speed' as const })[oldPrewarm as string]!
            } else if (!prewarmValid && resourceValid) {
              migrated = oldResource as 'memory' | 'balanced' | 'speed'
            } else if (prewarmValid && resourceValid) {
              const prewarmRank = ({ off: 0, smart: 1, turbo: 2 } as Record<string, number>)[oldPrewarm as string] ?? 1
              const resourceRank = ({ memory: 0, balanced: 1, speed: 2 } as Record<string, number>)[oldResource as string] ?? 1
              migrated = (['memory', 'balanced', 'speed'] as const)[Math.min(prewarmRank, resourceRank)]
            }
            return { ...mergedEditor, fullscreenContentPaddingPercent, modePerformancePolicy: migrated }
          })(),
          appearance: (() => {
            const savedAppearance = (saved.appearance ?? {}) as unknown as Record<string, unknown>
            const blur = savedAppearance.fullscreenBackgroundBlur
            const hasBlur = typeof blur === 'number' && Number.isFinite(blur)
            const vividness = savedAppearance.fullscreenBackgroundVividness
            const opacity = savedAppearance.fullscreenBackgroundOpacity
            const legacyBackgroundHidden = !hasBlur && !(typeof vividness === 'number' && Number.isFinite(vividness))
              && (typeof opacity === 'number' && Number.isFinite(opacity)
                ? opacity <= 0
                : savedAppearance.fullscreenBackgroundBrightness === 0)
            const resolved = resolveAppearanceConfig(savedAppearance)
            const registry = createAppearanceRegistry(resolved.themeSlots)
            setAppearanceRegistry(registry)
            const themeId = registry.themes.some((theme) => theme.id === resolved.themeId)
              ? resolved.themeId
              : DEFAULT_APPEARANCE_CONFIG_V1.themeId
            const requestedLastLightThemeId = resolveLastLightThemeId(savedAppearance)
            const lastLightThemeId = registry.themes.some((theme) => (
              theme.id === requestedLastLightThemeId && theme.colorScheme === 'light'
            )) ? requestedLastLightThemeId : DEFAULT_APPEARANCE_CONFIG_V1.themeId
            return {
              customCursorEnabled: typeof savedAppearance.customCursorEnabled === 'boolean'
                ? savedAppearance.customCursorEnabled
                : current.appearance.customCursorEnabled,
              aiAvatarStyle: resolveAiAvatarStyle(savedAppearance, current),
              aiAssistantFontSize: resolveAiAssistantFontSize(savedAppearance.aiAssistantFontSize),
              fullscreenTransitionEnabled: typeof savedAppearance.fullscreenTransitionEnabled === 'boolean'
                ? savedAppearance.fullscreenTransitionEnabled
                : current.appearance.fullscreenTransitionEnabled,
              sendMessageAnimationEnabled: typeof savedAppearance.sendMessageAnimationEnabled === 'boolean'
                ? savedAppearance.sendMessageAnimationEnabled
                : current.appearance.sendMessageAnimationEnabled,
              fullscreenOptionAnimationEnabled: typeof savedAppearance.fullscreenOptionAnimationEnabled === 'boolean'
                ? savedAppearance.fullscreenOptionAnimationEnabled
                : current.appearance.fullscreenOptionAnimationEnabled,
              fullscreenBackgroundPath: typeof savedAppearance.fullscreenBackgroundPath === 'string' && savedAppearance.fullscreenBackgroundPath
                ? savedAppearance.fullscreenBackgroundPath
                : null,
              fullscreenBackgroundBlur: hasBlur ? Math.min(100, Math.max(0, blur)) : DEFAULT_APPEARANCE_SETTINGS.fullscreenBackgroundBlur,
              fullscreenBackgroundEnabled: typeof savedAppearance.fullscreenBackgroundEnabled === 'boolean'
                ? savedAppearance.fullscreenBackgroundEnabled && !legacyBackgroundHidden
                : Boolean(savedAppearance.fullscreenBackgroundPath) && !legacyBackgroundHidden,
              fullscreenBackgroundScene: resolveFullscreenBackgroundScene(savedAppearance.fullscreenBackgroundScene),
              ...resolved,
              aiAssistantName: typeof savedAppearance.aiAssistantName === 'string'
                ? savedAppearance.aiAssistantName
                : DEFAULT_APPEARANCE_SETTINGS.aiAssistantName,
              themeId,
              lastLightThemeId,
            }
          })(),
          webSearch: patchedWebSearch,
          knowledge: {
            ...current.knowledge,
            ...(saved.knowledge || {}),
          },
          usageTracking: {
            ...current.usageTracking,
            ...(saved.usageTracking || {}),
          },
          proactiveCare: (() => {
            const savedCare = (saved.proactiveCare ?? {}) as Partial<ProactiveCareSettings>
            return {
              enabled: typeof savedCare.enabled === 'boolean' ? savedCare.enabled : current.proactiveCare.enabled,
              durationEnabled: typeof savedCare.durationEnabled === 'boolean' ? savedCare.durationEnabled : current.proactiveCare.durationEnabled,
              holidayEnabled: typeof savedCare.holidayEnabled === 'boolean'
                ? savedCare.holidayEnabled
                : current.proactiveCare.holidayEnabled,
              systemNotificationsEnabled: typeof savedCare.systemNotificationsEnabled === 'boolean'
                ? savedCare.systemNotificationsEnabled
                : current.proactiveCare.systemNotificationsEnabled,
            }
          })(),
          aiShortcutActions: Object.prototype.hasOwnProperty.call(saved, 'aiShortcutActions')
            ? normalizeAiShortcutActions(saved.aiShortcutActions)
            : current.aiShortcutActions,
        }
      },
    }
  )
)

export function desktopConnection(kind: ApiConnection['kind']): ApiConnection {
  const state = useSettingsStore.getState()
  return kind === 'chat' ? chatConnection(state.ai)
    : kind === 'embedding' ? embeddingConnection(state.ai.embedding) : searchConnection(state.webSearch)
}

// Explicit native key writes can change the credential before their metadata
// response arrives. Keep the transition process-local and never persist a key
// or pretend that an unacknowledged write is configured.
const chatCredentialMutations = new Set<() => void>()
let pendingChatCredentialWrites = 0
const uncertainChatCredentials = new Set<string>()
const pendingChatChanges = new Set<string>()
const chatCredentialIdentity = (connection: ApiConnection) =>
  reviewTargetKey({ ...connection, protocol: connection.protocol as AiConfig['protocol'], chatModel: 'credential' })
  ?? connectionIdentity(connection)
const notifyChatCredentialMutation = () => chatCredentialMutations.forEach(listener => listener())
export const isChatCredentialWritePending = () => pendingChatCredentialWrites > 0
  || uncertainChatCredentials.has(chatCredentialIdentity(desktopConnection('chat')))
  || pendingChatChanges.has(chatCredentialIdentity(desktopConnection('chat')))
export function subscribeChatCredentialMutation(listener: () => void) {
  chatCredentialMutations.add(listener)
  return () => { chatCredentialMutations.delete(listener) }
}

const credentialQueues = new Map<ApiConnection['kind'], Promise<unknown>>()
const credentialRevisions = { chat: 0, embedding: 0, search: 0 }
// A newer metadata probe must still invalidate clients after a queued key write.
const pendingCredentialChanges = new Set<ApiConnection['kind']>()

export function syncDesktopCredential(
  kind: ApiConnection['kind'],
  change: { value?: string; remove?: boolean; migrateLegacy?: boolean } = {},
): Promise<boolean> {
  const connection = desktopConnection(kind)
  let validAddress = false
  try { validAddress = Boolean(new URL(connection.baseUrl).hostname) } catch { /* Address may still be being edited. */ }
  if (!validAddress) return change.value || change.remove
    ? Promise.reject(new Error('请先配置 API 地址')) : Promise.resolve(false)
  const mutatingChat = kind === 'chat' && (Boolean(change.value) || change.remove === true)
  if (mutatingChat) {
    pendingChatCredentialWrites++
    notifyChatCredentialMutation()
  }
  const identity = connectionIdentity(connection)
  const currentConfig = useSettingsStore.getState()
  const priorVersion = kind === 'chat' ? currentConfig.ai.credentialVersion
    : kind === 'embedding' ? currentConfig.ai.embedding.credentialVersion : currentConfig.webSearch.credentialVersion
  const revision = credentialRevisions[kind] = Math.max(credentialRevisions[kind], priorVersion ?? 0) + 1
  const task = (credentialQueues.get(kind) || Promise.resolve()).catch(() => undefined).then(async () => {
    let status: ApiConnectionStatus
    let writeError: unknown, failed = false
    try {
      status = await configureApiConnection(connection, change)
    } catch (error) {
      if (!mutatingChat) throw error
      failed = true
      writeError = error
      // IPC errors can be ambiguous even though rejected native writes are atomic.
      // Re-read the connection before permitting another request; if unavailable
      // keep just this destination blocked until a later successful metadata probe.
      uncertainChatCredentials.add(chatCredentialIdentity(connection))
      status = await configureApiConnection(connection).catch(() => { throw error })
    }
    // A native write may finish after the current preset changed. Preserve its
    // invalidation marker until that same canonical recipient is next probed.
    if (kind === 'chat' && (change.value || change.remove || change.migrateLegacy)) pendingChatChanges.add(chatCredentialIdentity(connection))
    if (identity !== connectionIdentity(desktopConnection(kind))) {
      if (failed) throw writeError
      return false
    }
    if (kind !== 'chat' && (change.value || change.remove || change.migrateLegacy)) pendingCredentialChanges.add(kind)
    if (revision !== credentialRevisions[kind]) {
      if (failed) throw writeError
      return false
    }
    const changed = kind === 'chat' && pendingChatChanges.delete(chatCredentialIdentity(connection))
    const uncertain = kind === 'chat' && uncertainChatCredentials.delete(chatCredentialIdentity(connection))
    const current = useSettingsStore.getState()
    const metadata = kind === 'chat' ? current.ai : kind === 'embedding' ? current.ai.embedding : current.webSearch
    if (!changed && !uncertain && !pendingCredentialChanges.has(kind) && metadata.credentialVersion !== undefined && metadata.apiKeyConfigured === status.configured) return true
    if (kind !== 'search') resetAiClient(kind)
    current.applyDesktopCredentialStatus(kind, status.configured, revision)
    pendingCredentialChanges.delete(kind)
    if (failed) throw writeError
    return true
  })
  const settled = kind === 'chat' ? task.finally(() => {
    if (mutatingChat) pendingChatCredentialWrites--
    notifyChatCredentialMutation()
  }) : task
  credentialQueues.set(kind, settled)
  return settled
}
