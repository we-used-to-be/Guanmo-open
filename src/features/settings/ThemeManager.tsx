import { useModalFocus } from '@/hooks/useModalFocus'
import { useEffect, useMemo, useRef, useState } from 'react'
import { Button } from 'animal-island-ui'
import { ThemePicker } from './ThemePicker'
import { ContextMenu } from '@/components/common/ContextMenu'
import {
  createCustomThemeImport,
  createAppearanceRegistry,
  createCustomThemeDefinition,
  isCustomThemeImport,
  normalizeCustomThemePalette,
} from '@/services/appearance/appearanceRegistry'
import { useSettingsStore } from '@/stores/settingsStore'
import type { ThemeDefinition } from '@/services/appearance/appearanceRegistry'
import { applyAppearanceToDocument, previewAppearanceTheme } from '@/services/appearance/appearanceDom'
import { setThemeWithFade } from '@/services/appearance/quickThemeFade'
import type { CustomThemeColorKey, CustomThemeDefinition } from '@/services/appearance/appearanceSchema'
import { toast } from '@/services/toast'

const THEME_GENERATION_PROMPT = `你是Markdown软件的主题设计助手。请根据我的描述或者逐项询问我：
1. 主题名称、简介和整体氛围；
2. 明亮或深色模式，以及窗口框架、导航与工具栏、辅助面板、浮层、正文、次要文字和边框颜色；
3. 主色、主色上的文字、强调色；
4. 编辑器背景、标题、链接、代码块背景和代码文字；
5. 选区颜色，以及成功、警告、错误颜色。

来确定主题风格。在我确认全部细节后，只输出一个 JSON 对象，不要 Markdown 代码围栏，不要额外解释。所有颜色必须是 6 位十六进制格式 #RRGGBB，字段必须完整：
{ "version": 1, "name": "主题名称", "description": "一句话简介", "colorScheme": "light", "colors": { "canvas": "#RRGGBB", "surface": "#RRGGBB", "elevated": "#RRGGBB", "windowFrame": "#RRGGBB", "navigationToolbar": "#RRGGBB", "text": "#RRGGBB", "mutedText": "#RRGGBB", "border": "#RRGGBB", "primary": "#RRGGBB", "onPrimary": "#RRGGBB", "accent": "#RRGGBB", "editorBackground": "#RRGGBB", "heading": "#RRGGBB", "link": "#RRGGBB", "codeBackground": "#RRGGBB", "codeText": "#RRGGBB", "selection": "#RRGGBB", "success": "#RRGGBB", "warning": "#RRGGBB", "error": "#RRGGBB" } }`

const THEME_COLOR_GROUPS: { title: string; fields: { key: CustomThemeColorKey; label: string }[] }[] = [
  { title: '界面分区', fields: [
    { key: 'canvas', label: '应用背景' },
    { key: 'windowFrame', label: '窗口框架' },
    { key: 'surface', label: '辅助面板' },
    { key: 'navigationToolbar', label: '导航与工具栏' },
    { key: 'elevated', label: '浮层' },
  ] },
  { title: '正文与代码', fields: [
    { key: 'editorBackground', label: '正文背景' },
    { key: 'codeBackground', label: '代码块背景' },
    { key: 'codeText', label: '代码文字' },
    { key: 'selection', label: '选区' },
  ] },
  { title: '文字与强调', fields: [
    { key: 'text', label: '正文文字' },
    { key: 'mutedText', label: '次要文字' },
    { key: 'heading', label: '标题' },
    { key: 'link', label: '链接' },
    { key: 'border', label: '边框' },
    { key: 'primary', label: '主色' },
    { key: 'onPrimary', label: '主色文字' },
    { key: 'accent', label: '强调色' },
    { key: 'success', label: '成功状态' },
    { key: 'warning', label: '警告状态' },
    { key: 'error', label: '错误状态' },
  ] },
]

function hexToHsv(color: string): [number, number, number] {
  const [r, g, b] = [1, 3, 5].map((offset) => parseInt(color.slice(offset, offset + 2), 16) / 255)
  const max = Math.max(r, g, b), min = Math.min(r, g, b), delta = max - min
  const hue = !delta ? 0 : max === r ? ((g - b) / delta + 6) % 6 : max === g ? (b - r) / delta + 2 : (r - g) / delta + 4
  return [hue * 60, max === 0 ? 0 : delta / max, max]
}

function hsvToHex(h: number, s: number, v: number): string {
  const chroma = v * s, x = chroma * (1 - Math.abs((h / 60) % 2 - 1)), m = v - chroma
  const rgb = h < 60 ? [chroma, x, 0] : h < 120 ? [x, chroma, 0] : h < 180 ? [0, chroma, x]
    : h < 240 ? [0, x, chroma] : h < 300 ? [x, 0, chroma] : [chroma, 0, x]
  return `#${rgb.map((part) => Math.round((part + m) * 255).toString(16).padStart(2, '0')).join('')}`
}

function ThemeColorControl({ label, color, onChange }: { label: string; color: string; onChange: (color: string) => void }) {
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null)
  const [hsv, setHsv] = useState<[number, number, number]>(() => hexToHsv(color))
  const update = (next: [number, number, number]) => { setHsv(next); onChange(hsvToHex(...next)) }
  const selectPoint = (event: React.PointerEvent<HTMLDivElement>) => {
    const rect = event.currentTarget.getBoundingClientRect()
    if (!rect.width || !rect.height) return
    update([hsv[0], Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width)), Math.max(0, Math.min(1, 1 - (event.clientY - rect.top) / rect.height))])
  }
  return (
    <span className="gm-theme-editor__control">
      <code>{color}</code>
      <button type="button" className="gm-theme-editor__swatch" aria-label={`${label}颜色`} aria-expanded={Boolean(anchor)}
        style={{ backgroundColor: color }} onClick={(event) => { if (!anchor) setHsv(hexToHsv(color)); setAnchor(anchor ? null : event.currentTarget) }} />
      {anchor && <ContextMenu anchor={anchor} role="dialog" aria-label={`${label}选色`} placement="bottom-end" className="!z-[1200]" onClose={() => setAnchor(null)}>
        <div className="gm-theme-editor__palette" style={{ backgroundColor: `hsl(${hsv[0]} 100% 50%)` }}
          onPointerDown={(event) => { event.currentTarget.setPointerCapture(event.pointerId); selectPoint(event) }}
          onPointerMove={(event) => { if (event.currentTarget.hasPointerCapture(event.pointerId)) selectPoint(event) }}>
          <span className="gm-theme-editor__palette-marker" style={{ left: `${hsv[1] * 100}%`, top: `${(1 - hsv[2]) * 100}%` }} />
        </div>
        <input className="gm-theme-editor__hue" type="range" min="0" max="359" value={hsv[0]} aria-label={`${label}色相`} onChange={(event) => update([Number(event.target.value), hsv[1], hsv[2]])} />
        <label className="gm-theme-editor__channel">饱和度<input type="range" min="0" max="100" value={Math.round(hsv[1] * 100)} aria-label={`${label}饱和度`} onChange={(event) => update([hsv[0], Number(event.target.value) / 100, hsv[2]])} /></label>
        <label className="gm-theme-editor__channel">亮度<input type="range" min="0" max="100" value={Math.round(hsv[2] * 100)} aria-label={`${label}亮度`} onChange={(event) => update([hsv[0], hsv[1], Number(event.target.value) / 100])} /></label>
      </ContextMenu>}
    </span>
  )
}

function createThemeId() {
  try {
    return `custom-${crypto.randomUUID()}`
  } catch {
    return `custom-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  }
}

export function ThemeManager() {
  const appearance = useSettingsStore((state) => state.appearance)
  const addCustomTheme = useSettingsStore((state) => state.addCustomTheme)
  const updateCustomTheme = useSettingsStore((state) => state.updateCustomTheme)
  const removeTheme = useSettingsStore((state) => state.removeTheme)
  const restoreDefaultThemes = useSettingsStore((state) => state.restoreDefaultThemes)
  const registry = useMemo(() => createAppearanceRegistry(appearance.themeSlots), [appearance.themeSlots])
  const [dialog, setDialog] = useState<'add' | 'edit' | 'delete' | null>(null)
  const [closing, setClosing] = useState(false)
  const [draft, setDraft] = useState('')
  const [error, setError] = useState('')
  const [pendingDelete, setPendingDelete] = useState<ThemeDefinition | null>(null)
  const [editingTheme, setEditingTheme] = useState<CustomThemeDefinition | null>(null)
  const previewingRef = useRef(false)
  const previewBaseThemeIdRef = useRef<string | null>(null)
  const closeTimerRef = useRef<number>()
  const dialogRef = useRef<HTMLDivElement>(null)
  const hasEmptySlot = appearance.themeSlots.some((slot) => slot === null)

  useEffect(() => () => {
    if (closeTimerRef.current) window.clearTimeout(closeTimerRef.current)
  }, [])

  const finishClose = () => {
    setDialog(null)
    setPendingDelete(null)
    setEditingTheme(null)
    setClosing(false)
  }

  const restoreThemePreview = () => {
    if (!previewingRef.current) return
    const current = useSettingsStore.getState().appearance
    applyAppearanceToDocument({ themeId: current.themeId })
    previewingRef.current = false
    previewBaseThemeIdRef.current = null
  }

  const closeDialog = () => {
    if (closing) return
    if (dialog === 'edit') restoreThemePreview()
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      finishClose()
      return
    }
    setClosing(true)
    closeTimerRef.current = window.setTimeout(finishClose, 200)
  }

  useModalFocus(Boolean(dialog), dialogRef, closeDialog, closing)

  const copyPrompt = async () => {
    try {
      await navigator.clipboard.writeText(THEME_GENERATION_PROMPT)
      toast.success('主题提示词已复制')
    } catch {
      toast.error('复制失败，请手动选择提示词')
    }
  }

  const openAdd = () => {
    setDraft('')
    setError('')
    setClosing(false)
    setDialog('add')
  }

  const previewDraftTheme = (theme: CustomThemeDefinition) => {
    const slots = useSettingsStore.getState().appearance.themeSlots.map((slot) => (
      slot?.kind === 'custom' && slot.theme.id === theme.id ? { kind: 'custom' as const, theme } : slot
    )) as [typeof appearance.themeSlots[number], typeof appearance.themeSlots[number]]
    const previewRegistry = createAppearanceRegistry(slots)
    previewAppearanceTheme(previewRegistry.getTheme(theme.id))
    previewingRef.current = true
  }

  const editTheme = (theme: ThemeDefinition) => {
    const storedSlot = useSettingsStore.getState().appearance.themeSlots.find((slot) => (
      slot?.kind === 'custom' && slot.theme.id === theme.id
    ))
    if (!storedSlot || storedSlot.kind !== 'custom') return
    const palette = normalizeCustomThemePalette(storedSlot.theme.palette)
    if (!palette) return
    const draftTheme = { ...storedSlot.theme, palette }
    previewBaseThemeIdRef.current = useSettingsStore.getState().appearance.themeId
    setError('')
    setClosing(false)
    setEditingTheme(draftTheme)
    setDialog('edit')
    previewDraftTheme(draftTheme)
  }

  const updateDraftColor = (key: CustomThemeColorKey, value: string) => {
    if (!editingTheme) return
    const draftTheme: CustomThemeDefinition = {
      ...editingTheme,
      palette: { ...editingTheme.palette, [key]: value },
      ...(key === 'canvas' ? { startupCanvas: value } : {}),
    }
    setEditingTheme(draftTheme)
    previewDraftTheme(draftTheme)
  }

  const saveEditedTheme = () => {
    if (!editingTheme) return
    if (!updateCustomTheme(editingTheme)) {
      setError('主题槽位已变化，无法保存；请关闭后重新打开编辑。')
      return
    }
    previewingRef.current = false
    previewBaseThemeIdRef.current = null
    setEditingTheme(null)
    closeDialog()
    toast.success(`主题“${editingTheme.label}”已保存`)
  }

  const copyTheme = async () => {
    if (!editingTheme) return
    try {
      await navigator.clipboard.writeText(JSON.stringify(createCustomThemeImport(editingTheme), null, 2))
      toast.success('主题 JSON 已复制')
    } catch {
      toast.error('复制主题 JSON 失败')
    }
  }

  const importTheme = () => {
    let parsed: unknown
    try {
      parsed = JSON.parse(draft)
    } catch {
      setError('JSON 格式不正确，请粘贴 AI 输出的完整 JSON。')
      return
    }
    if (!isCustomThemeImport(parsed)) {
      setError('主题字段不完整或颜色不是 #RRGGBB 格式，请按提示词重新生成。')
      return
    }
    const theme = createCustomThemeDefinition(parsed, createThemeId())
    if (!addCustomTheme(theme)) {
      setError(hasEmptySlot ? '已有同名主题，请修改名称后再导入。' : '主题槽位已满，请先删除后两个槽位中的主题。')
      return
    }
    closeDialog()
    setDraft('')
    toast.success(`主题“${theme.label}”已导入`)
  }

  const confirmDelete = () => {
    if (!pendingDelete) return
    const label = pendingDelete.label
    removeTheme(pendingDelete.id)
    closeDialog()
    toast.success(`主题“${label}”已删除`)
  }

  useEffect(() => () => {
    if (!previewingRef.current) return
    const current = useSettingsStore.getState().appearance
    applyAppearanceToDocument({ themeId: current.themeId })
    previewingRef.current = false
    previewBaseThemeIdRef.current = null
  }, [])

  useEffect(() => {
    if (!editingTheme || !previewingRef.current || appearance.themeId === previewBaseThemeIdRef.current) return
    const current = useSettingsStore.getState().appearance
    applyAppearanceToDocument({ themeId: current.themeId })
    previewingRef.current = false
    previewBaseThemeIdRef.current = null
    setEditingTheme(null)
    setDialog(null)
  }, [appearance.themeId, editingTheme])

  return (
    <div className="gm-theme-manager" data-product-tour="theme-picker">
      <div className="gm-theme-manager__toolbar" data-product-tour="theme-manager-actions">
        <div>
          <span className="text-body text-gm-text">主题管理</span>
          <p className="mt-0.5 text-caption text-gm-text-tertiary">前三个系统主题不可删除，后两个槽位可由你自由替换。</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button type="default" size="small" disabled={!hasEmptySlot} onClick={openAdd}>添加主题</Button>
          <Button type="text" size="small" onClick={() => { restoreThemePreview(); restoreDefaultThemes(); toast.success('已恢复默认主题列表') }}>恢复默认主题</Button>
        </div>
      </div>
      <ThemePicker
        value={appearance.themeId}
        onChange={setThemeWithFade}
        themes={registry.themes}
        slots={appearance.themeSlots}
        onAddSlot={openAdd}
        onEdit={editTheme}
        onRemove={(theme) => { setPendingDelete(theme); setDialog('delete') }}
      />
      {dialog === 'add' && (
        <div className={`gm-settings-mask gm-ai-shortcut-dialog-mask gm-modal-scrim fixed inset-0 z-[1100] flex items-center justify-center p-4 ${closing ? 'is-closing' : ''}`} onMouseDown={(event) => { if (event.target === event.currentTarget) closeDialog() }}>
          <div className={`gm-settings-modal gm-ai-shortcut-dialog-panel gm-modal-panel w-full max-w-[560px] ${closing ? 'is-closing' : ''}`}>
            <div ref={dialogRef} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby="theme-import-title" className="max-h-[calc(100vh-32px)] overflow-y-auto">
              <div className="flex items-center justify-between border-b border-gm-border-subtle pb-3">
                <div>
                  <h2 id="theme-import-title" className="text-heading font-bold text-gm-text">导入主题</h2>
                  <p className="mt-1 text-caption text-gm-text-tertiary">复制提示词到任意 AI，让它完成追问后生成 JSON，再粘贴到这里。</p>
                </div>
                <button
                  type="button"
                  onClick={closeDialog}
                  aria-label="关闭主题导入弹窗"
                  className="rounded-[var(--gm-radius-control)] px-2 py-1 text-body text-gm-text-secondary hover:bg-gm-surface-hover hover:text-gm-text"
                >
                  ×
                </button>
              </div>
              <div className="space-y-4 py-4">
                <div className="rounded-[var(--gm-radius-surface)] border border-gm-border-subtle bg-gm-surface-elevated p-3">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-caption font-semibold text-gm-text">主题生成提示词</span>
                    <Button type="default" size="small" onClick={() => void copyPrompt()}>复制</Button>
                  </div>
                  <pre className="mt-2 max-h-36 overflow-auto whitespace-pre-wrap text-micro leading-relaxed text-gm-text-secondary">{THEME_GENERATION_PROMPT}</pre>
                </div>
                <label className="block" htmlFor="theme-import-json">
                  <span className="block text-caption font-semibold text-gm-text">粘贴主题 JSON</span>
                  <textarea id="theme-import-json" value={draft} onChange={(event) => { setDraft(event.target.value); setError('') }} rows={10} spellCheck={false} className="mt-2 min-h-40 w-full resize-y rounded-[var(--gm-radius-control)] border border-gm-border bg-gm-surface-elevated px-3 py-2 font-mono text-micro leading-relaxed text-gm-text outline-none transition-colors focus:border-gm-primary" placeholder={'{\n  "version": 1,\n  ...\n}'} />
                  {error && <span className="mt-2 block text-caption text-gm-error" role="alert">{error}</span>}
                </label>
              </div>
              <div className="flex justify-end gap-2 border-t border-gm-border-subtle pt-3">
                <Button type="default" size="small" onClick={closeDialog}>取消</Button>
                <Button type="primary" size="small" disabled={!draft.trim()} onClick={importTheme}>校验并导入</Button>
              </div>
            </div>
          </div>
        </div>
      )}

      {dialog === 'edit' && editingTheme && (
        <div className={`gm-settings-mask gm-ai-shortcut-dialog-mask gm-modal-scrim fixed inset-0 z-[1100] flex items-center justify-center p-4 ${closing ? 'is-closing' : ''}`} onMouseDown={(event) => { if (event.target === event.currentTarget) closeDialog() }}>
          <div className={`gm-settings-modal gm-ai-shortcut-dialog-panel gm-modal-panel w-full max-w-[760px] ${closing ? 'is-closing' : ''}`}>
            <div ref={dialogRef} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby="theme-edit-title" className="max-h-[calc(100vh-32px)] overflow-y-auto">
              <div className="flex items-center justify-between border-b border-gm-border-subtle pb-3">
                <div>
                  <h2 id="theme-edit-title" className="text-heading font-bold text-gm-text">编辑主题</h2>
                  <p className="mt-1 text-caption text-gm-text-tertiary">颜色会立即预览；取消后恢复原主题，保存后写入当前主题槽位。</p>
                </div>
                <button
                  type="button"
                  onClick={closeDialog}
                  aria-label="关闭主题编辑"
                  className="rounded-[var(--gm-radius-control)] px-2 py-1 text-body text-gm-text-secondary hover:bg-gm-surface-hover hover:text-gm-text"
                >
                  ×
                </button>
              </div>
              <div className="space-y-3 py-4">
                {THEME_COLOR_GROUPS.map((group) => (
                  <section key={group.title} className="gm-theme-editor__group" aria-label={group.title}>
                    <h3 className="gm-theme-editor__heading">{group.title}</h3>
                    <div className="gm-theme-editor__fields">
                      {group.fields.map((field) => {
                        const color = editingTheme.palette[field.key] ?? '#ffffff'
                        return (
                          <div key={field.key} className="gm-theme-editor__field">
                            <span>{field.label}</span>
                            <ThemeColorControl label={field.label} color={color} onChange={(value) => updateDraftColor(field.key, value)} />
                          </div>
                        )
                      })}
                    </div>
                  </section>
                ))}
                {error && <p role="alert" className="text-caption text-gm-error">{error}</p>}
              </div>
              <div className="flex justify-end gap-2 border-t border-gm-border-subtle pt-3">
                <Button type="default" size="small" onClick={closeDialog}>取消</Button>
                <Button type="default" size="small" onClick={() => void copyTheme()}>复制</Button>
                <Button type="primary" size="small" onClick={saveEditedTheme}>保存主题</Button>
              </div>
            </div>
          </div>
        </div>
      )}

      {dialog === 'delete' && pendingDelete && (
        <div className={`gm-settings-mask gm-ai-shortcut-dialog-mask gm-modal-scrim fixed inset-0 z-[1100] flex items-center justify-center p-4 ${closing ? 'is-closing' : ''}`} onMouseDown={(event) => { if (event.target === event.currentTarget) closeDialog() }}>
          <div className={`gm-settings-modal gm-ai-shortcut-dialog-panel gm-modal-panel w-full max-w-[560px] ${closing ? 'is-closing' : ''}`}>
            <div ref={dialogRef} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby="theme-delete-title" className="max-h-[calc(100vh-32px)] overflow-y-auto">
              <div className="flex items-center justify-between border-b border-gm-border-subtle pb-3">
                <h2 id="theme-delete-title" className="text-heading font-bold text-gm-text">删除主题</h2>
                <button
                  type="button"
                  onClick={closeDialog}
                  aria-label="关闭删除主题弹窗"
                  className="rounded-[var(--gm-radius-control)] px-2 py-1 text-body text-gm-text-secondary hover:bg-gm-surface-hover hover:text-gm-text"
                >
                  ×
                </button>
              </div>
              <div className="space-y-4 py-4">
                <p className="text-body font-semibold text-gm-text">确定删除“{pendingDelete.label}”？</p>
                <p className="mt-2 text-caption leading-relaxed text-gm-text-secondary">自定义主题删除后无法找回；系统主题可以通过“恢复默认主题”重新加入。</p>
              </div>
              <div className="flex justify-end gap-2 border-t border-gm-border-subtle pt-3">
                <Button type="default" size="small" onClick={closeDialog}>取消</Button>
                <Button type="default" size="small" danger onClick={confirmDelete}>删除主题</Button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
