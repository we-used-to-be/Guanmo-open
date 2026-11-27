import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createCustomThemeDefinition } from '@/services/appearance/appearanceRegistry'
import { ThemeManager } from '@/features/settings/ThemeManager'
import { useSettingsStore } from '@/stores/settingsStore'

const customThemeJson = JSON.stringify({
  version: 1,
  name: '海盐蓝',
  description: '清爽蓝色',
  colorScheme: 'light',
  colors: {
    canvas: '#F5F8FC', surface: '#FFFFFF', elevated: '#EEF4FA', text: '#1F2937', mutedText: '#64748B',
    border: '#CBD5E1', primary: '#2563EB', onPrimary: '#FFFFFF', accent: '#0F766E', editorBackground: '#FFFFFF',
    heading: '#172554', link: '#1D4ED8', codeBackground: '#EFF6FF', codeText: '#1E3A8A', selection: '#93C5FD',
    success: '#16A34A', warning: '#D97706', error: '#DC2626',
  },
})

function changePrimaryColor() {
  fireEvent.click(screen.getByRole('button', { name: '主色颜色' }))
  fireEvent.change(screen.getByLabelText('主色色相'), { target: { value: '0' } })
  fireEvent.change(screen.getByLabelText('主色饱和度'), { target: { value: '100' } })
  fireEvent.change(screen.getByLabelText('主色亮度'), { target: { value: '100' } })
  fireEvent.keyDown(window, { key: 'Escape' })
}

describe('ThemeManager', () => {
  beforeEach(() => {
    useSettingsStore.getState().restoreDefaultThemes()
    useSettingsStore.getState().removeTheme('paper')
    useSettingsStore.getState().updateAppearanceSettings({ themeId: 'warm' })
  })

  it('不再渲染已移除的本机说明和顶部复制提示词按钮', () => {
    render(<ThemeManager />)

    expect(screen.queryByText('自定义主题只保存在本机设置中，不会上传到观墨。')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '复制 AI 提示词' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '添加主题' })).toBeInTheDocument()
  })

  it('通过主题管理弹窗导入合法 JSON 并更新主题槽位', () => {
    render(<ThemeManager />)

    fireEvent.click(screen.getByRole('button', { name: '添加主题' }))
    fireEvent.change(screen.getByLabelText('粘贴主题 JSON'), { target: { value: customThemeJson } })
    fireEvent.click(screen.getByRole('button', { name: '校验并导入' }))

    expect(useSettingsStore.getState().appearance.themeSlots.some((slot) => slot?.kind === 'custom')).toBe(true)
    expect(useSettingsStore.getState().appearance.themeId).toMatch(/^custom-/)
  })

  it('编辑时即时预览，取消恢复，保存后只更新自定义主题', async () => {
    const theme = createCustomThemeDefinition(JSON.parse(customThemeJson), 'custom-salt-blue')
    useSettingsStore.getState().addCustomTheme(theme)
    render(<ThemeManager />)

    fireEvent.click(screen.getByRole('button', { name: '编辑主题 海盐蓝' }))
    changePrimaryColor()
    expect(document.documentElement.style.getPropertyValue('--gm-primary')).toBe('#ff0000')
    expect(useSettingsStore.getState().appearance.themeSlots[0]).toMatchObject({
      kind: 'custom', theme: { palette: { primary: '#2563EB' } },
    })

    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    expect(document.documentElement.style.getPropertyValue('--gm-primary')).toBe('#2563EB')
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())

    fireEvent.click(screen.getByRole('button', { name: '编辑主题 海盐蓝' }))
    changePrimaryColor()
    fireEvent.click(screen.getByRole('button', { name: '保存主题' }))
    expect(useSettingsStore.getState().appearance.themeSlots[0]).toMatchObject({
      kind: 'custom', theme: { id: 'custom-salt-blue', palette: { primary: '#ff0000' } },
    })
    expect(document.documentElement.style.getPropertyValue('--gm-primary')).toBe('#ff0000')
  })

  it('在编辑弹窗复制当前草稿的主题 JSON', async () => {
    const theme = createCustomThemeDefinition(JSON.parse(customThemeJson), 'custom-salt-blue')
    useSettingsStore.getState().addCustomTheme(theme)
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    render(<ThemeManager />)

    expect(screen.queryByRole('button', { name: '导出主题 海盐蓝' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '编辑主题 海盐蓝' }))
    changePrimaryColor()
    fireEvent.click(screen.getByRole('button', { name: '复制' }))
    await waitFor(() => expect(writeText).toHaveBeenCalledOnce())
    expect(JSON.parse(writeText.mock.calls[0][0])).toMatchObject({ name: '海盐蓝', colors: { primary: '#ff0000' } })
  })
})
