import { describe, expect, it } from 'vitest'
import {
  appearanceRegistry,
  createAppearanceRegistry,
  createCustomThemeImport,
  createCustomThemeDefinition,
  isCustomThemeImport,
  isThemeDefinition,
  normalizeCustomThemePalette,
} from '@/services/appearance/appearanceRegistry'
import {
  DEFAULT_APPEARANCE_CONFIG_V1,
  resolveAppearanceConfig,
} from '@/services/appearance/appearanceSchema'
import { previewAppearanceTheme, syncDocumentTheme } from '@/services/appearance/appearanceDom'

describe('Appearance Schema 与 Registry', () => {
  it('提供五个内置主题 descriptor 和版本化默认配置', () => {
    expect(appearanceRegistry.builtInThemes.map((theme) => theme.id)).toEqual([
      'warm',
      'light',
      'dark',
      'paper',
      'github-light',
    ])
    expect(DEFAULT_APPEARANCE_CONFIG_V1).toMatchObject({
      version: 2,
      themeId: 'warm',
      assistantVisualId: 'sprite',
      motionPreference: 'system',
    })
  })

  it('迁移旧主题字段并回退未知的新外观字段', () => {
    expect(resolveAppearanceConfig({ theme: 'dark' })).toMatchObject({ version: 2, themeId: 'dark' })
    expect(resolveAppearanceConfig({
      version: 99,
      themeId: 'removed-theme',
      assistantVisualId: 'user-code',
      motionPreference: 'invalid',
    })).toEqual(DEFAULT_APPEARANCE_CONFIG_V1)
  })

  it('只接受结构完整的 descriptor，并对未知 ID 安全回退', () => {
    const custom = {
      id: 'custom-theme',
      label: '自定义',
      description: '测试主题',
      colorScheme: 'light',
      tokens: {
        canvas: '#fff',
        surface: '#fff',
        border: '#eee',
        text: '#111',
        placeholder: 'rgba(0, 0, 0, .1)',
        placeholderStrong: 'rgba(0, 0, 0, .2)',
      },
      startupCanvas: '#fff',
    }
    expect(isThemeDefinition(custom)).toBe(true)
    const registry = createAppearanceRegistry([custom, { id: 'broken' }])
    expect(registry.getTheme('custom-theme').label).toBe('自定义')
    expect(registry.getTheme('removed-theme').id).toBe('warm')
  })

  it('DOM applicator 使用 descriptor 的启动颜色并同步主题属性', () => {
    syncDocumentTheme('dark')
    expect(document.documentElement.dataset.themeId).toBe('dark')
    expect(document.documentElement.style.colorScheme).toBe('dark')
    expect(document.documentElement.style.getPropertyValue('--gmss-canvas')).toBe('#15130f')
    expect(document.documentElement.style.getPropertyValue('--gm-window-frame')).toBe('#15130f')
    expect(document.documentElement.style.getPropertyValue('--gm-navigation-toolbar')).toBe('#1c1914')
  })

  it.each([
    ['warm', '#f5eee0', '#f8f3e6', '#faf6eb'],
    ['light', '#f0f2f3', '#f6f7f8', '#f9fafb'],
    ['dark', '#15130f', '#1c1914', '#1d1a15'],
  ])('默认主题 %s 同步窗口、工具栏和辅助面板颜色', (id, frame, toolbar, surface) => {
    syncDocumentTheme(id)
    expect(document.documentElement.style.getPropertyValue('--gm-window-frame')).toBe(frame)
    expect(document.documentElement.style.getPropertyValue('--gm-navigation-toolbar')).toBe(toolbar)
    expect(document.documentElement.style.getPropertyValue('--gmss-surface')).toBe(surface)
  })

  it('校验 AI 主题 JSON 并生成内部主题 ID', () => {
    const input = {
      version: 1,
      name: '海盐蓝',
      description: '清爽的蓝色阅读主题',
      colorScheme: 'light',
      colors: {
        canvas: '#F5F8FC', surface: '#FFFFFF', elevated: '#EEF4FA', text: '#1F2937', mutedText: '#64748B',
        border: '#CBD5E1', primary: '#2563EB', onPrimary: '#FFFFFF', accent: '#0F766E', editorBackground: '#FFFFFF',
        heading: '#172554', link: '#1D4ED8', codeBackground: '#EFF6FF', codeText: '#1E3A8A', selection: '#93C5FD',
        success: '#16A34A', warning: '#D97706', error: '#DC2626',
      },
    } as const
    expect(isCustomThemeImport(input)).toBe(true)
    expect(createCustomThemeDefinition(input, 'custom-salt-blue')).toMatchObject({
      id: 'custom-salt-blue',
      label: '海盐蓝',
      startupCanvas: '#F5F8FC',
    })
    expect(isCustomThemeImport({ ...input, colors: { ...input.colors, primary: 'url(x)' } })).toBe(false)
  })

  it('兼容旧主题与非法可选分区色，并在 JSON 往返中保留扩展字段', () => {
    const input = {
      version: 1,
      name: '海盐蓝',
      description: '清爽的蓝色阅读主题',
      colorScheme: 'light',
      colors: {
        canvas: '#F5F8FC', surface: '#FFFFFF', elevated: '#EEF4FA', text: '#1F2937', mutedText: '#64748B',
        border: '#CBD5E1', primary: '#2563EB', onPrimary: '#FFFFFF', accent: '#0F766E', editorBackground: '#FFFFFF',
        heading: '#172554', link: '#1D4ED8', codeBackground: '#EFF6FF', codeText: '#1E3A8A', selection: '#93C5FD',
        success: '#16A34A', warning: '#D97706', error: '#DC2626',
      },
    } as const
    const extendedInput = {
      ...input,
      generator: { source: 'fixture' },
      colors: { ...input.colors, vendorColor: '#AABBCC' },
    }
    expect(isCustomThemeImport(extendedInput)).toBe(true)

    const extendedTheme = createCustomThemeDefinition(extendedInput, 'custom-extended')
    expect(extendedTheme.palette.windowFrame).toBe('#f4f4f4')
    expect(extendedTheme.palette.navigationToolbar).toBe('#fafafa')
    expect(extendedTheme.extensions).toEqual({ generator: { source: 'fixture' } })
    expect(extendedTheme.palette.extensions).toEqual({ vendorColor: '#AABBCC' })

    const warm = normalizeCustomThemePalette({ ...input.colors, editorBackground: '#fdf8ec' })!
    expect(warm.windowFrame).toBe('#f2ede1')
    expect(warm.navigationToolbar).toBe('#f8f3e7')
    const dark = normalizeCustomThemePalette({ ...input.colors, editorBackground: '#17140f' })!
    expect(dark.windowFrame).toBe('#15120e')
    expect(dark.navigationToolbar).toBe('#1d1a15')
    expect(normalizeCustomThemePalette({ ...input.colors, windowFrame: '#123456', navigationToolbar: '#abcdef' })).toMatchObject({
      windowFrame: '#123456', navigationToolbar: '#abcdef', editorBackground: '#FFFFFF', text: '#1F2937',
    })

    const exported = createCustomThemeImport(extendedTheme)
    expect(exported.generator).toEqual({ source: 'fixture' })
    expect(exported.colors).toMatchObject({
      windowFrame: '#f4f4f4',
      navigationToolbar: '#fafafa',
      vendorColor: '#AABBCC',
    })

    const invalidOptional = {
      ...input,
      colors: { ...input.colors, windowFrame: 'url(x)', navigationToolbar: null },
    }
    expect(isCustomThemeImport(invalidOptional)).toBe(true)
    if (!isCustomThemeImport(invalidOptional)) throw new Error('Expected the optional colors to fall back independently')
    const invalidTheme = createCustomThemeDefinition(invalidOptional, 'custom-invalid-optional')
    const previewRegistry = createAppearanceRegistry([{ kind: 'custom', theme: invalidTheme }])
    previewAppearanceTheme(previewRegistry.getTheme(invalidTheme.id))
    expect(document.documentElement.style.getPropertyValue('--gm-window-frame')).toBe('#f4f4f4')
    expect(document.documentElement.style.getPropertyValue('--gm-navigation-toolbar')).toBe('#fafafa')
    syncDocumentTheme('dark')
  })
})
