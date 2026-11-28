import {
  DEFAULT_APPEARANCE_CONFIG_V1,
  CUSTOM_THEME_REQUIRED_COLOR_KEYS,
  EDITABLE_THEME_IDS,
  THEME_IDS,
  type CustomThemeDefinition,
  type CustomThemePalette,
  type ThemeId,
  type ThemeSlot,
} from './appearanceSchema'

export interface ThemeTokens {
  canvas: string
  surface: string
  border: string
  text: string
  placeholder: string
  placeholderStrong: string
}

export interface ThemeDefinition<Id extends string = string> {
  id: Id
  label: string
  description: string
  colorScheme: 'light' | 'dark'
  tokens: ThemeTokens
  startupCanvas: string
  palette?: CustomThemePalette
}

export interface CustomThemeImportV1 {
  version: 1
  name: string
  description: string
  colorScheme: 'light' | 'dark'
  colors: CustomThemePalette
  [extension: string]: unknown
}

const BUILT_IN_THEME_DEFINITIONS: readonly ThemeDefinition<ThemeId>[] = [
  {
    id: 'warm',
    label: '暖色',
    description: '观墨经典暖色',
    colorScheme: 'light',
    tokens: {
      canvas: '#f8f4e8',
      surface: '#faf6eb',
      border: '#f0ece2',
      text: '#794f27',
      placeholder: 'rgba(121, 79, 39, 0.08)',
      placeholderStrong: 'rgba(121, 79, 39, 0.12)',
    },
    startupCanvas: '#f8f4e8',
  },
  {
    id: 'light',
    label: '浅色',
    description: '清爽通用浅色',
    colorScheme: 'light',
    tokens: {
      canvas: '#ffffff',
      surface: '#fafbfc',
      border: '#eceef0',
      text: '#1f2937',
      placeholder: 'rgba(31, 41, 55, 0.06)',
      placeholderStrong: 'rgba(31, 41, 55, 0.1)',
    },
    startupCanvas: '#ffffff',
  },
  {
    id: 'dark',
    label: '深色',
    description: '沉浸夜间写作',
    colorScheme: 'dark',
    tokens: {
      canvas: '#15130f',
      surface: '#1d1a15',
      border: '#2d271f',
      text: '#eee4d2',
      placeholder: 'rgba(224, 190, 132, 0.1)',
      placeholderStrong: 'rgba(224, 190, 132, 0.16)',
    },
    startupCanvas: '#15130f',
  },
  {
    id: 'paper',
    label: 'Paper',
    description: '舒适长文阅读',
    colorScheme: 'light',
    tokens: {
      canvas: '#f1eadc',
      surface: '#f7f0e3',
      border: '#e9dfcf',
      text: '#4e4033',
      placeholder: 'rgba(78, 64, 51, 0.07)',
      placeholderStrong: 'rgba(78, 64, 51, 0.12)',
    },
    startupCanvas: '#f1eadc',
  },
  {
    id: 'github-light',
    label: 'GitHub Light',
    description: '技术文档与代码',
    colorScheme: 'light',
    tokens: {
      canvas: '#f5f7f9',
      surface: '#ffffff',
      border: '#eaeef2',
      text: '#20262d',
      placeholder: 'rgba(32, 38, 45, 0.06)',
      placeholderStrong: 'rgba(32, 38, 45, 0.1)',
    },
    startupCanvas: '#f5f7f9',
  },
]

const THEME_TOKEN_KEYS = ['canvas', 'surface', 'border', 'text', 'placeholder', 'placeholderStrong'] as const
const HEX_COLOR = /^#[0-9a-f]{6}$/i
const OPTIONAL_PALETTE_KEYS = ['windowFrame', 'navigationToolbar'] as const
const KNOWN_PALETTE_KEYS = new Set<string>([
  ...CUSTOM_THEME_REQUIRED_COLOR_KEYS,
  ...OPTIONAL_PALETTE_KEYS,
])

// Derive legacy chrome from the editor itself, keeping its hue instead of adding grey.
function legacyChromeColor(background: string, frame: boolean): string {
  const channels = [1, 3, 5].map((offset) => parseInt(background.slice(offset, offset + 2), 16))
  const dark = (channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722) < 128
  const target = dark && !frame ? 255 : 0
  const amount = dark ? (frame ? 0.08 : 0.025) : (frame ? 0.045 : 0.02)
  return `#${channels.map((channel) => Math.round(channel + (target - channel) * amount).toString(16).padStart(2, '0')).join('')}`
}

function isThemeTokens(value: unknown): value is ThemeTokens {
  if (!value || typeof value !== 'object') return false
  const tokens = value as Record<string, unknown>
  return THEME_TOKEN_KEYS.every((key) => typeof tokens[key] === 'string' && tokens[key] !== '')
}

export function isCustomThemePalette(value: unknown): value is CustomThemePalette {
  if (!value || typeof value !== 'object') return false
  const palette = value as Record<string, unknown>
  return CUSTOM_THEME_REQUIRED_COLOR_KEYS.every((key) => (
    typeof palette[key] === 'string' && HEX_COLOR.test(palette[key] as string)
  ))
}

export function normalizeCustomThemePalette(value: unknown): CustomThemePalette | null {
  if (!isCustomThemePalette(value)) return null
  const raw = value as unknown as Record<string, unknown>
  const extensions: Record<string, unknown> = {}
  if (raw.extensions && typeof raw.extensions === 'object' && !Array.isArray(raw.extensions)) {
    Object.assign(extensions, raw.extensions)
  }
  for (const [key, entry] of Object.entries(raw)) {
    if (!KNOWN_PALETTE_KEYS.has(key) && key !== 'extensions') extensions[key] = entry
  }
  for (const key of KNOWN_PALETTE_KEYS) delete extensions[key]

  return {
    ...Object.fromEntries(CUSTOM_THEME_REQUIRED_COLOR_KEYS.map((key) => [key, raw[key]])),
    windowFrame: typeof raw.windowFrame === 'string' && HEX_COLOR.test(raw.windowFrame) ? raw.windowFrame : legacyChromeColor(raw.editorBackground as string, true),
    navigationToolbar: typeof raw.navigationToolbar === 'string' && HEX_COLOR.test(raw.navigationToolbar) ? raw.navigationToolbar : legacyChromeColor(raw.editorBackground as string, false),
    ...(Object.keys(extensions).length > 0 ? { extensions } : {}),
  } as CustomThemePalette
}

export function isCustomThemeImport(value: unknown): value is CustomThemeImportV1 {
  if (!value || typeof value !== 'object') return false
  const input = value as Record<string, unknown>
  return input.version === 1
    && typeof input.name === 'string'
    && input.name.trim().length >= 1
    && input.name.trim().length <= 24
    && typeof input.description === 'string'
    && input.description.trim().length >= 1
    && input.description.trim().length <= 60
    && (input.colorScheme === 'light' || input.colorScheme === 'dark')
    && isCustomThemePalette(input.colors)
}

export function createCustomThemeDefinition(input: CustomThemeImportV1, id: string): CustomThemeDefinition {
  const palette = normalizeCustomThemePalette(input.colors)!
  const extensions = Object.fromEntries(Object.entries(input).filter(([key]) => (
    !['version', 'name', 'description', 'colorScheme', 'colors'].includes(key)
  )))
  return {
    id,
    label: input.name.trim(),
    description: input.description.trim(),
    colorScheme: input.colorScheme,
    palette,
    startupCanvas: palette.canvas,
    ...(Object.keys(extensions).length > 0 ? { extensions } : {}),
  }
}

export function createCustomThemeImport(theme: CustomThemeDefinition): CustomThemeImportV1 {
  const palette = normalizeCustomThemePalette(theme.palette)!
  const { extensions: paletteExtensions, ...colors } = palette
  const extensions = Object.fromEntries(Object.entries(theme.extensions ?? {}).filter(([key]) => (
    !['version', 'name', 'description', 'colorScheme', 'colors'].includes(key)
  )))
  return {
    ...extensions,
    version: 1,
    name: theme.label,
    description: theme.description,
    colorScheme: theme.colorScheme,
    colors: { ...(paletteExtensions ?? {}), ...colors },
  }
}

export function isThemeDefinition(value: unknown): value is ThemeDefinition {
  if (!value || typeof value !== 'object') return false
  const definition = value as Record<string, unknown>
  return typeof definition.id === 'string'
    && definition.id.length > 0
    && typeof definition.label === 'string'
    && typeof definition.description === 'string'
    && (definition.colorScheme === 'light' || definition.colorScheme === 'dark')
    && isThemeTokens(definition.tokens)
    && typeof definition.startupCanvas === 'string'
    && definition.startupCanvas !== ''
    && (definition.palette === undefined || isCustomThemePalette(definition.palette))
}

export interface AppearanceRegistry {
  readonly builtInThemes: readonly ThemeDefinition<ThemeId>[]
  readonly themes: readonly ThemeDefinition[]
  getTheme: (themeId: unknown) => ThemeDefinition
}

export function createAppearanceRegistry(userThemes: unknown = []): AppearanceRegistry {
  const customThemes = (Array.isArray(userThemes) ? userThemes : [])
    .flatMap((entry) => {
      if (entry && typeof entry === 'object' && 'kind' in entry) {
        const slot = entry as ThemeSlot
        if (slot?.kind === 'custom' && isStoredCustomTheme(slot.theme)) return [themeDefinitionFromCustom(slot.theme)]
        return []
      }
      return isThemeDefinition(entry) ? [entry] : []
    })
  const themesById = new Map<string, ThemeDefinition>(
    [
      ...BUILT_IN_THEME_DEFINITIONS.filter((theme) => (
        theme.id !== 'paper' && theme.id !== 'github-light'
      )),
      ...(Array.isArray(userThemes) ? userThemes : [])
        .filter((slot): slot is { kind: 'builtin'; themeId: 'paper' | 'github-light' } => (
          Boolean(slot && typeof slot === 'object' && 'kind' in slot)
          && (slot as ThemeSlot)?.kind === 'builtin'
          && EDITABLE_THEME_IDS.includes((slot as { themeId: string }).themeId as 'paper' | 'github-light')
        ))
        .map((slot) => BUILT_IN_THEME_DEFINITIONS.find((theme) => theme.id === slot.themeId)!)
        .filter(Boolean),
      ...customThemes,
    ].map((theme) => [theme.id, theme]),
  )
  const fallback = BUILT_IN_THEME_DEFINITIONS.find(
    (theme) => theme.id === DEFAULT_APPEARANCE_CONFIG_V1.themeId,
  )!

  return {
    builtInThemes: BUILT_IN_THEME_DEFINITIONS,
    themes: [...themesById.values()],
    getTheme: (themeId) => themesById.get(themeId as string) ?? fallback,
  }
}

export const appearanceRegistry = createAppearanceRegistry()
export const builtInThemeDefinitions = appearanceRegistry.builtInThemes

export function isBuiltInThemeId(value: unknown): value is ThemeId {
  return typeof value === 'string' && THEME_IDS.includes(value as typeof THEME_IDS[number])
}

function isStoredCustomTheme(value: unknown): value is CustomThemeDefinition {
  if (!value || typeof value !== 'object') return false
  const theme = value as Record<string, unknown>
  return typeof theme.id === 'string'
    && /^custom-[a-z0-9-]+$/.test(theme.id)
    && typeof theme.label === 'string'
    && theme.label.trim().length >= 1
    && theme.label.trim().length <= 24
    && typeof theme.description === 'string'
    && theme.description.trim().length >= 1
    && theme.description.trim().length <= 60
    && (theme.colorScheme === 'light' || theme.colorScheme === 'dark')
    && isCustomThemePalette(theme.palette)
}

function colorMix(color: string, percentage: number, base = 'transparent') {
  return `color-mix(in srgb, ${color} ${percentage}%, ${base})`
}

function themeDefinitionFromCustom(theme: CustomThemeDefinition): ThemeDefinition {
  const palette = normalizeCustomThemePalette(theme.palette)!
  return {
    id: theme.id,
    label: theme.label,
    description: theme.description,
    colorScheme: theme.colorScheme,
    startupCanvas: theme.startupCanvas,
    palette,
    tokens: {
      canvas: palette.canvas,
      surface: palette.surface,
      border: palette.border,
      text: palette.text,
      placeholder: colorMix(palette.text, 10),
      placeholderStrong: colorMix(palette.text, 16),
    },
  }
}
