import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { FullscreenControlBar } from '@/components/editor/FullscreenControlBar'
import { useEditorStore } from '@/stores/editorStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { fadeOutFullscreenBackground, releaseFullscreenBackground, restoreFullscreenBackground, updateFullscreenBackground } from '@/services/fullscreenBackgroundLayer'

const fileDialog = vi.hoisted(() => vi.fn())
const listBackgrounds = vi.hoisted(() => vi.fn())
const importBackground = vi.hoisted(() => vi.fn())
const deleteBackground = vi.hoisted(() => vi.fn())
const downloadBackground = vi.hoisted(() => vi.fn())
const readBackground = vi.hoisted(() => vi.fn())
const readLegacy = vi.hoisted(() => vi.fn())

vi.mock('@/hooks/useFullscreen', () => ({ useFullscreen: () => ({ exitFullscreen: vi.fn() }) }))
vi.mock('@/hooks/useTauri', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/hooks/useTauri')>(), isTauri: () => true,
  openFileDialog: fileDialog, readBinaryFile: readLegacy,
}))
vi.mock('@/services/fullscreenBackgrounds', () => ({
  OFFICIAL_BACKGROUNDS: [
    { id: 'snow', label: '雪山', kind: 'official', thumbnail: '/snow.webp', downloaded: false, extension: 'png' },
    { id: 'sea', label: '海边', kind: 'official', thumbnail: '/sea.webp', downloaded: false, extension: 'png' },
    { id: 'stars', label: '星空', kind: 'official', thumbnail: '/stars.webp', downloaded: false, extension: 'png' },
  ],
  listReadingBackgrounds: listBackgrounds, importReadingBackground: importBackground,
  deleteReadingBackground: deleteBackground, downloadReadingBackground: downloadBackground,
  readReadingBackground: readBackground,
}))

const props = { productTourStep: null, fileDrawerOpen: false, onToggleFileDrawer: vi.fn(), onCloseFileDrawer: vi.fn(), onNewFile: vi.fn(), onOpenFile: vi.fn() }
const local = (count: number) => Array.from({ length: count }, (_, index) => ({ id: `00000000-0000-0000-0000-00000000000${index}`, label: `本地 ${index + 1}`, extension: 'png' }))

afterEach(() => {
  useEditorStore.getState().setViewMode('edit')
  useSettingsStore.getState().updateAppearanceSettings({ fullscreenBackgroundPath: null, fullscreenBackgroundBlur: 0, fullscreenBackgroundEnabled: false, fullscreenBackgroundScene: 'custom', fullscreenOptionAnimationEnabled: false })
  delete document.documentElement.dataset.fullscreenTransitionPhase
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

describe('Fullscreen background', () => {
  it('morphs the button radius and leaves option text fully visible during opening', async () => {
    useSettingsStore.getState().updateAppearanceSettings({ fullscreenOptionAnimationEnabled: true })
    const rect = (left: number, top: number, width: number, height: number) => ({
      left, top, width, height, right: left + width, bottom: top + height,
      x: left, y: top, toJSON: () => ({}),
    }) as DOMRect
    const rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.matches('[data-fullscreen-control-bar]')) return rect(100, 40, 600, 60)
      if (this.matches('[data-fullscreen-theme-control] button')) return rect(260, 50, 56, 36)
      return rect(0, 0, 100, 30)
    })
    try {
      const { container } = render(<FullscreenControlBar {...props} />)
      const trigger = container.querySelector<HTMLButtonElement>('[data-fullscreen-theme-control] button')!
      trigger.style.borderRadius = '9999px'
      fireEvent.click(trigger)
      const panel = await waitFor(() => {
        const element = container.querySelector<HTMLElement>('#fullscreen-theme-card')
        expect(element).not.toBeNull()
        expect(Number.parseFloat(element!.style.borderRadius)).toBeLessThanOrEqual(18)
        return element!
      })
      expect(panel.querySelector('[data-fullscreen-option-panel-content]')?.getAttribute('style') ?? '').not.toContain('opacity')
    } finally {
      rectSpy.mockRestore()
    }
  })

  it('anchors the theme panel below its button and closes with Escape or an outside click', async () => {
    const rect = (left: number, top: number, width: number, height: number) => ({
      left, top, width, height, right: left + width, bottom: top + height,
      x: left, y: top, toJSON: () => ({}),
    }) as DOMRect
    const rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.matches('[data-fullscreen-control-bar]')) return rect(100, 40, 600, 60)
      if (this.matches('[data-fullscreen-theme-control] button')) return rect(630, 60, 50, 30)
      return rect(0, 0, 100, 30)
    })
    try {
      const { container } = render(<FullscreenControlBar {...props} />)
      const trigger = container.querySelector<HTMLButtonElement>('[data-fullscreen-theme-control] button')!
      fireEvent.click(trigger)
      const panel = await waitFor(() => {
        const element = container.querySelector<HTMLElement>('#fullscreen-theme-card')
        expect(element).not.toBeNull()
        expect(element!.style.left).toBe('244px')
        expect(element!.style.top).toBe('60px')
        return element!
      })
      expect(panel).toHaveAttribute('role', 'dialog')

      fireEvent.keyDown(window, { key: 'Escape' })
      expect(trigger).toHaveFocus()
      await waitFor(() => expect(container.querySelector('#fullscreen-theme-card')).toBeNull())

      fireEvent.click(trigger)
      fireEvent.pointerDown(document.body)
      await waitFor(() => expect(container.querySelector('#fullscreen-theme-card')).toBeNull())
    } finally {
      rectSpy.mockRestore()
    }
  })

  it('sizes the background panel to its content without an internal scrollbar', async () => {
    const rect = (left: number, top: number, width: number, height: number) => ({
      left, top, width, height, right: left + width, bottom: top + height,
      x: left, y: top, toJSON: () => ({}),
    }) as DOMRect
    const rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.matches('[data-fullscreen-control-bar]')) return rect(100, 40, 600, 60)
      if (this.matches('[data-fullscreen-background-control] button')) return rect(600, 60, 50, 30)
      return rect(0, 0, 100, 30)
    })
    const previousScrollHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollHeight')
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      get(this: HTMLElement) { return this.hasAttribute('data-fullscreen-option-panel-content') ? 520 : 0 },
    })
    listBackgrounds.mockResolvedValue({ downloadedOfficialIds: [], localBackgrounds: [] })
    try {
      const { container } = render(<FullscreenControlBar {...props} />)
      fireEvent.click(container.querySelector('[data-fullscreen-background-control] button')!)
      const panel = await waitFor(() => {
        const element = container.querySelector<HTMLElement>('#fullscreen-background-card')
        expect(element).not.toBeNull()
        expect(element!.style.height).toBe('522px')
        return element!
      })
      expect((panel.firstElementChild as HTMLElement).style.width).toBe('440px')
      expect((panel.firstElementChild as HTMLElement).style.height).toBe('522px')
      expect(panel.className).not.toContain('overflow-y-auto')
      expect(panel.querySelector('[data-fullscreen-option-panel-content]')).not.toHaveClass('overflow-y-auto')
    } finally {
      rectSpy.mockRestore()
      if (previousScrollHeight) Object.defineProperty(HTMLElement.prototype, 'scrollHeight', previousScrollHeight)
      else delete (HTMLElement.prototype as Partial<HTMLElement>).scrollHeight
    }
  })

  it('keeps legacy background selections and restores explicitly saved blur', () => {
    const merge = useSettingsStore.persist.getOptions().merge!
    const current = useSettingsStore.getState()
    const path = 'C:\\Pictures\\reading.png'
    const restore = (appearance: Record<string, unknown>) =>
      merge({ appearance: { fullscreenBackgroundPath: path, ...appearance } }, current).appearance

    expect(restore({ fullscreenBackgroundOpacity: 55 })).toMatchObject({
      fullscreenBackgroundBlur: 0,
      fullscreenBackgroundEnabled: true,
      fullscreenBackgroundPath: path,
      fullscreenBackgroundScene: 'custom',
    })
    expect(restore({ fullscreenBackgroundOpacity: 0 }).fullscreenBackgroundEnabled).toBe(false)
    expect(restore({ fullscreenBackgroundBrightness: 0 }).fullscreenBackgroundEnabled).toBe(false)
    expect(restore({ fullscreenBackgroundVividness: 0, fullscreenBackgroundEnabled: true })).toMatchObject({
      fullscreenBackgroundBlur: 0,
      fullscreenBackgroundEnabled: true,
    })
    expect(restore({ fullscreenBackgroundBlur: 65, fullscreenBackgroundOpacity: 0 })).toMatchObject({
      fullscreenBackgroundBlur: 65,
      fullscreenBackgroundEnabled: true,
    })
  })

  it.each([0, 1, 2, 3])('shows exactly %i imported cards', async (count) => {
    listBackgrounds.mockResolvedValue({ downloadedOfficialIds: [], localBackgrounds: local(count) })
    readBackground.mockResolvedValue(new Uint8Array([0xff, 0xd8, 0xff]).buffer)
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL = vi.fn(() => 'blob:thumbnail')
      static revokeObjectURL = vi.fn()
    })
    render(<FullscreenControlBar {...props} />)
    fireEvent.click(screen.getByTitle('设置阅读背景'))
    await waitFor(() => expect(screen.queryAllByRole('button', { name: /使用本地.*背景/ })).toHaveLength(count))
    expect(screen.getAllByRole('button', { name: /下载.*背景/ })).toHaveLength(3)
    if (count === 0) expect(screen.getByText('还没有导入背景')).toBeTruthy()
    expect(readBackground.mock.calls.every(([, thumbnail]) => thumbnail === true)).toBe(true)
    expect((screen.getByRole('button', { name: '导入' }) as HTMLButtonElement).disabled).toBe(count === 3)
  })

  it('discards late thumbnails after unmount and revokes those already created', async () => {
    const thumbnail = new Uint8Array([0xff, 0xd8, 0xff]).buffer
    let finish!: (value: ArrayBuffer) => void
    const pending = new Promise<ArrayBuffer>(resolve => { finish = resolve })
    listBackgrounds.mockResolvedValue({ downloadedOfficialIds: [], localBackgrounds: local(3) })
    readBackground.mockResolvedValueOnce(thumbnail).mockRejectedValueOnce(new Error('missing')).mockReturnValueOnce(pending)
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL = vi.fn(() => 'blob:thumb-one')
      static revokeObjectURL = vi.fn()
    })
    const { unmount } = render(<FullscreenControlBar {...props} />)
    fireEvent.click(screen.getByTitle('设置阅读背景'))
    await waitFor(() => expect(URL.createObjectURL).toHaveBeenCalledTimes(1))
    expect(readBackground).toHaveBeenCalledTimes(3)
    expect(vi.mocked(URL.createObjectURL).mock.calls[0][0]).toMatchObject({ size: 3, type: 'image/jpeg' })
    unmount()
    finish(thumbnail)
    await pending
    expect(vi.mocked(URL.revokeObjectURL).mock.calls.map(([url]) => url)).toEqual(['blob:thumb-one'])
    expect(URL.createObjectURL).toHaveBeenCalledTimes(1)
  })

  it('finishes the initial background when protection changes during tone sampling', async () => {
    await releaseFullscreenBackground()
    readBackground.mockResolvedValue(new Uint8Array([137, 80, 78, 71]).buffer)
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL = vi.fn(() => 'blob:tone-race')
      static revokeObjectURL = vi.fn()
    })
    vi.stubGlobal('Image', class { naturalWidth = 100; naturalHeight = 100; decode = async () => {} })
    let finish!: (value: ImageBitmap) => void
    const bitmap = vi.fn(() => new Promise<ImageBitmap>(resolve => { finish = resolve }))
    vi.stubGlobal('createImageBitmap', bitmap)
    const canvas = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      drawImage: vi.fn(),
      getImageData: () => ({ data: new Uint8ClampedArray(24 * 24 * 4).fill(255) }),
    } as unknown as CanvasRenderingContext2D)
    try {
      const selection = { enabled: true, scene: 'snow', path: null, protection: 0 }
      const pending = updateFullscreenBackground(selection)
      await waitFor(() => expect(bitmap).toHaveBeenCalled())
      await updateFullscreenBackground({ ...selection, protection: 80 })
      finish({ close: vi.fn() } as unknown as ImageBitmap)
      await pending
      expect(document.documentElement.dataset.fullscreenBackgroundReady).toBe('true')
      expect(document.documentElement.dataset.fullscreenReadingTone).toBe('light')
      expect(document.documentElement.style.getPropertyValue('--gm-fullscreen-reading-shade')).toBe('15%')
    } finally {
      canvas.mockRestore()
      await releaseFullscreenBackground()
    }
  })

  it('keeps the sampled tone when fullscreen exit is cancelled during fade-out', async () => {
    await releaseFullscreenBackground()
    readBackground.mockResolvedValue(new Uint8Array([137, 80, 78, 71]).buffer)
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL = vi.fn(() => 'blob:cancelled-exit')
      static revokeObjectURL = vi.fn()
    })
    vi.stubGlobal('Image', class { naturalWidth = 100; naturalHeight = 100; decode = async () => {} })
    let finish!: (value: ImageBitmap) => void
    const bitmap = vi.fn(() => new Promise<ImageBitmap>(resolve => { finish = resolve }))
    vi.stubGlobal('createImageBitmap', bitmap)
    const canvas = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      drawImage: vi.fn(),
      getImageData: () => ({ data: new Uint8ClampedArray(24 * 24 * 4).fill(255) }),
    } as unknown as CanvasRenderingContext2D)
    try {
      const pending = updateFullscreenBackground({ enabled: true, scene: 'snow', path: null, protection: 80 })
      await waitFor(() => expect(bitmap).toHaveBeenCalled())
      const fade = fadeOutFullscreenBackground()
      await waitFor(() => expect(document.documentElement.style.getPropertyValue('--gm-fullscreen-background-visible')).toBe('0%'))
      finish({ close: vi.fn() } as unknown as ImageBitmap)
      await pending
      restoreFullscreenBackground()
      await fade
      expect(document.documentElement.dataset.fullscreenReadingTone).toBe('light')
      expect(document.documentElement.style.getPropertyValue('--gm-fullscreen-background-visible')).toBe('100%')
    } finally {
      canvas.mockRestore()
      await releaseFullscreenBackground()
    }
  })

  it('keeps the current tone when a replacement background fails', async () => {
    await releaseFullscreenBackground()
    readBackground.mockResolvedValue(new Uint8Array([137, 80, 78, 71]).buffer)
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL = vi.fn(() => 'blob:cancelled-exit')
      static revokeObjectURL = vi.fn()
    })
    vi.stubGlobal('Image', class { naturalWidth = 100; naturalHeight = 100; decode = async () => {} })
    let finish!: (value: ImageBitmap) => void
    const bitmap = vi.fn(() => new Promise<ImageBitmap>(resolve => { finish = resolve }))
    vi.stubGlobal('createImageBitmap', bitmap)
    const canvas = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      drawImage: vi.fn(),
      getImageData: () => ({ data: new Uint8ClampedArray(24 * 24 * 4).fill(255) }),
    } as unknown as CanvasRenderingContext2D)
    try {
      const pending = updateFullscreenBackground({ enabled: true, scene: 'snow', path: null, protection: 80 })
      await waitFor(() => expect(bitmap).toHaveBeenCalled())
      readBackground.mockRejectedValueOnce(new Error('unavailable'))
      await updateFullscreenBackground({ enabled: true, scene: 'sea', path: null, protection: 80 })
      finish({ close: vi.fn() } as unknown as ImageBitmap)
      await pending
      expect(document.documentElement.dataset.fullscreenReadingTone).toBe('light')
      expect(document.documentElement.style.getPropertyValue('--gm-fullscreen-background-visible')).toBe('100%')
    } finally {
      canvas.mockRestore()
      await releaseFullscreenBackground()
    }
  })

  it('uses raw bytes for the latest scene only and keeps legacy paths limited to the requested view', async () => {
    await releaseFullscreenBackground()
    const selection = { enabled: true, scene: 'snow', path: null, protection: 0 }
    const parts: BlobPart[] = []
    vi.stubGlobal('Blob', class extends Blob {
      constructor(data: BlobPart[], options: BlobPropertyBag) {
        super(data, options)
        parts.push(data[0])
      }
    })
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL = vi.fn(() => `blob:binary-${parts.length}`)
      static revokeObjectURL = vi.fn()
    })
    let finish!: (value: ArrayBuffer) => void
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff]).buffer
    readBackground.mockReturnValueOnce(new Promise<ArrayBuffer>(resolve => { finish = resolve })).mockResolvedValueOnce(jpeg)
    const old = updateFullscreenBackground(selection)
    await waitFor(() => expect(readBackground).toHaveBeenCalledWith('snow'))
    await updateFullscreenBackground({ ...selection, scene: 'local:recent' })
    finish(new Uint8Array([137, 80, 78, 71]).buffer)
    await old
    expect(readBackground).toHaveBeenCalledWith('recent')
    expect(parts).toHaveLength(1)
    expect(parts[0]).toBe(jpeg)
    expect(vi.mocked(URL.createObjectURL).mock.calls[0][0]).toMatchObject({ type: 'image/jpeg', size: 3 })
    await releaseFullscreenBackground()
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:binary-1')

    readLegacy.mockResolvedValueOnce(new Uint8Array([123, 0x47, 0x49, 0x46, 123]).subarray(1, 4))
    const path = 'C:\\Pictures\\legacy.gif'
    await updateFullscreenBackground({ ...selection, scene: 'custom', path })
    expect(readLegacy).toHaveBeenCalledWith(path, { maxBytes: 20 * 1024 * 1024 })
    expect(vi.mocked(URL.createObjectURL).mock.calls[1][0]).toMatchObject({ type: 'image/gif', size: 3 })
    await releaseFullscreenBackground()
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:binary-2')
  })

  it('revokes HD object URLs on failed decoding and when a pending decode is superseded', async () => {
    await releaseFullscreenBackground()
    const selection = { enabled: true, scene: 'snow', path: null, protection: 0 }
    readBackground.mockResolvedValue(new Uint8Array([137, 80, 78, 71]).buffer)
    let created = 0
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL = vi.fn(() => `blob:decode-${++created}`)
      static revokeObjectURL = vi.fn()
    })
    let finish!: () => void
    const decode = vi.fn().mockRejectedValueOnce(new Error('invalid image'))
      .mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve }))
    vi.stubGlobal('Image', class { decode = decode })
    await updateFullscreenBackground(selection)
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:decode-1')
    const old = updateFullscreenBackground(selection)
    await waitFor(() => expect(decode).toHaveBeenCalledTimes(2))
    await releaseFullscreenBackground()
    finish()
    await old
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:decode-2')
    expect(document.documentElement.dataset.fullscreenBackgroundReady).toBeUndefined()
  })

  it('recognizes an official preset already downloaded before opening the panel', async () => {
    listBackgrounds.mockResolvedValue({ downloadedOfficialIds: ['snow'], localBackgrounds: [] })
    render(<FullscreenControlBar {...props} />)
    fireEvent.click(screen.getByTitle('设置阅读背景'))
    expect(await screen.findByRole('button', { name: '使用雪山背景' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '使用雪山背景' }))
    expect(downloadBackground).not.toHaveBeenCalled()
  })

  it('restores the download icon after failure', async () => {
    listBackgrounds.mockResolvedValue({ downloadedOfficialIds: [], localBackgrounds: [] })
    downloadBackground.mockRejectedValue(new Error('offline'))
    render(<FullscreenControlBar {...props} />)
    fireEvent.click(screen.getByTitle('设置阅读背景'))
    fireEvent.click(screen.getByRole('button', { name: '下载海边背景' }))
    await waitFor(() => expect(screen.getByRole('button', { name: '下载海边背景' }).hasAttribute('disabled')).toBe(false))
  })

  it('imports to the owned library and falls back when deleting the selected image', async () => {
    let items = local(0)
    listBackgrounds.mockImplementation(async () => ({ downloadedOfficialIds: [], localBackgrounds: items }))
    readBackground.mockResolvedValue(new Uint8Array([0xff, 0xd8, 0xff]).buffer)
    fileDialog.mockResolvedValue('C:\\Pictures\\reading.png')
    importBackground.mockImplementation(async () => { items = local(1); return items[0] })
    deleteBackground.mockImplementation(async () => { items = local(0) })
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL = vi.fn(() => 'blob:reading-background')
      static revokeObjectURL = vi.fn()
    })
    render(<FullscreenControlBar {...props} />)
    fireEvent.click(screen.getByTitle('设置阅读背景'))
    await screen.findByText('还没有导入背景')
    fireEvent.click(screen.getByRole('button', { name: '导入' }))
    await waitFor(() => expect(importBackground).toHaveBeenCalledWith('C:\\Pictures\\reading.png'))
    await waitFor(() => expect(useSettingsStore.getState().appearance.fullscreenBackgroundScene).toBe(`local:${local(1)[0].id}`))
    expect(useSettingsStore.getState().appearance.fullscreenBackgroundPath).toBeNull()
    fireEvent.click(await screen.findByRole('button', { name: '删除本地 1背景' }))
    await waitFor(() => expect(deleteBackground).toHaveBeenCalledWith(local(1)[0].id))
    await waitFor(() => expect(screen.getByText('还没有导入背景')).toBeTruthy())
    expect(useSettingsStore.getState().appearance.fullscreenBackgroundEnabled).toBe(false)
  })

  it('shows download progress, enables the preset, and keeps visibility controls', async () => {
    useEditorStore.getState().setViewMode('preview')
    listBackgrounds.mockResolvedValue({ downloadedOfficialIds: [], localBackgrounds: [] })
    let finish!: () => void
    downloadBackground.mockImplementation((_id: string, onProgress: (value: number) => void) => {
      onProgress(42)
      return new Promise<void>((resolve) => { finish = resolve })
    })
    readBackground.mockResolvedValue(new Uint8Array([137, 80, 78, 71]).buffer)
    render(<FullscreenControlBar {...props} />)
    fireEvent.click(screen.getByTitle('设置阅读背景'))
    fireEvent.click(screen.getByRole('button', { name: '下载雪山背景' }))
    expect(await screen.findByLabelText('下载进度 42%')).toBeTruthy()
    finish()
    await waitFor(() => expect(useSettingsStore.getState().appearance.fullscreenBackgroundScene).toBe('snow'))
    fireEvent.change(screen.getByRole('slider', { name: '正文保护' }), { target: { value: '0' } })
    await waitFor(() => expect(document.documentElement.style.getPropertyValue('--gm-fullscreen-reading-blur'))
      .toBe('0.00px'))
    expect(document.documentElement.style.getPropertyValue('--gm-fullscreen-glass-cover')).toBe('')
    fireEvent.change(screen.getByRole('slider', { name: '正文保护' }), { target: { value: '100' } })
    await waitFor(() => expect(document.documentElement.style.getPropertyValue('--gm-fullscreen-reading-blur'))
      .toBe('9.00px'))
    fireEvent.click(screen.getByRole('button', { name: '停用背景' }))
    expect(useSettingsStore.getState().appearance.fullscreenBackgroundEnabled).toBe(false)
    await waitFor(() => expect(document.documentElement.dataset.fullscreenBackgroundReady).toBeUndefined())
    expect(document.documentElement.style.getPropertyValue('--gm-fullscreen-reading-blur')).toBe('')
  })

  it('keeps the old image during a scene fade and fades out when disabled', async () => {
    useEditorStore.getState().setViewMode('preview')
    listBackgrounds.mockResolvedValue({ downloadedOfficialIds: ['snow', 'sea'], localBackgrounds: [] })
    readBackground.mockResolvedValue(new Uint8Array([137, 80, 78, 71]).buffer)
    let imageNumber = 0
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL = vi.fn(() => `blob:scene-${++imageNumber}`)
      static revokeObjectURL = vi.fn()
    })
    render(<FullscreenControlBar {...props} />)
    act(() => useSettingsStore.getState().updateAppearanceSettings({ fullscreenBackgroundScene: 'snow', fullscreenBackgroundEnabled: true }))
    const root = document.documentElement
    await waitFor(() => expect(readBackground).toHaveBeenCalledWith('snow'))
    await waitFor(() => expect(root.style.getPropertyValue('--gm-fullscreen-background-visible')).toBe('100%'))
    expect(root.style.getPropertyValue('--gm-fullscreen-background-mix')).toBe('100%')
    expect(root.style.getPropertyValue('--gm-fullscreen-background-image-1')).toContain('blob:scene-1')

    useSettingsStore.getState().updateAppearanceSettings({ fullscreenBackgroundScene: 'sea' })
    expect(root.style.getPropertyValue('--gm-fullscreen-background-image-1')).toContain('blob:scene-1')
    await waitFor(() => expect(root.style.getPropertyValue('--gm-fullscreen-background-mix')).toBe('0%'))
    expect(root.style.getPropertyValue('--gm-fullscreen-background-visible')).toBe('100%')
    expect(root.style.getPropertyValue('--gm-fullscreen-background-image-0')).toContain('blob:scene-2')

    useSettingsStore.getState().updateAppearanceSettings({ fullscreenBackgroundEnabled: false })
    await waitFor(() => expect(root.style.getPropertyValue('--gm-fullscreen-background-visible')).toBe('0%'))
    expect(root.style.getPropertyValue('--gm-fullscreen-background-image-0')).toContain('blob:scene-2')
    await waitFor(() => expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:scene-1'))
  })

  it('keeps the decoded image while an exit fade can still be canceled', async () => {
    useEditorStore.getState().setViewMode('preview')
    listBackgrounds.mockResolvedValue({ downloadedOfficialIds: ['snow'], localBackgrounds: [] })
    readBackground.mockResolvedValue(new Uint8Array([137, 80, 78, 71]).buffer)
    let imageNumber = 0
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL = vi.fn(() => `blob:exit-cancel-${++imageNumber}`)
      static revokeObjectURL = vi.fn()
    })
    render(<FullscreenControlBar {...props} />)
    act(() => useSettingsStore.getState().updateAppearanceSettings({ fullscreenBackgroundScene: 'snow', fullscreenBackgroundEnabled: true }))
    const root = document.documentElement
    await waitFor(() => expect(root.style.getPropertyValue('--gm-fullscreen-background-image-1')).toContain('blob:exit-cancel'))
    const selectedUrl = root.style.getPropertyValue('--gm-fullscreen-background-image-1').match(/blob:exit-cancel-\d+/)?.[0]
    expect(selectedUrl).toBeTruthy()

    const fade = fadeOutFullscreenBackground()
    await waitFor(() => expect(root.style.getPropertyValue('--gm-fullscreen-background-visible')).toBe('0%'))
    await fade
    expect(URL.revokeObjectURL).not.toHaveBeenCalledWith(selectedUrl)

    restoreFullscreenBackground()
    expect(root.style.getPropertyValue('--gm-fullscreen-background-visible')).toBe('100%')
    await releaseFullscreenBackground()
    expect(URL.revokeObjectURL).toHaveBeenCalledWith(selectedUrl)
  })

  it('completes the exit fade immediately when reduced motion is enabled', async () => {
    useEditorStore.getState().setViewMode('preview')
    listBackgrounds.mockResolvedValue({ downloadedOfficialIds: ['snow'], localBackgrounds: [] })
    readBackground.mockResolvedValue(new Uint8Array([137, 80, 78, 71]).buffer)
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL = vi.fn(() => 'blob:reduced-motion')
      static revokeObjectURL = vi.fn()
    })
    render(<FullscreenControlBar {...props} />)
    act(() => useSettingsStore.getState().updateAppearanceSettings({ fullscreenBackgroundScene: 'snow', fullscreenBackgroundEnabled: true }))
    await waitFor(() => expect(document.documentElement.style.getPropertyValue('--gm-fullscreen-background-image-1')).toContain('blob:reduced-motion'))

    const previousMatchMedia = window.matchMedia
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: (query: string) => ({ ...previousMatchMedia(query), matches: query.includes('prefers-reduced-motion') }),
    })
    try {
      const startedAt = performance.now()
      await fadeOutFullscreenBackground()
      expect(performance.now() - startedAt).toBeLessThan(100)
    } finally {
      Object.defineProperty(window, 'matchMedia', { configurable: true, writable: true, value: previousMatchMedia })
    }
    await releaseFullscreenBackground()
  })

  it('shows one decoded background across all view modes after the fullscreen transition', async () => {
    readBackground.mockResolvedValue(new Uint8Array([137, 80, 78, 71]).buffer)
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL = vi.fn(() => 'blob:deferred-background')
      static revokeObjectURL = vi.fn()
    })
    useSettingsStore.getState().updateAppearanceSettings({ fullscreenBackgroundScene: 'snow', fullscreenBackgroundEnabled: true })
    document.documentElement.dataset.fullscreenTransitionPhase = 'switching'
    const { unmount } = render(<FullscreenControlBar {...props} />)
    expect(readBackground).not.toHaveBeenCalled()
    delete document.documentElement.dataset.fullscreenTransitionPhase
    await waitFor(() => expect(readBackground).toHaveBeenCalledWith('snow'))
    await waitFor(() => expect(document.documentElement.style.getPropertyValue('--gm-fullscreen-background-image-1')).toContain('blob:deferred-background'))
    for (const mode of ['preview', 'edit-preview', 'dual-preview', 'diff-preview', 'edit'] as const) {
      act(() => useEditorStore.getState().setViewMode(mode))
      expect(document.documentElement.style.getPropertyValue('--gm-fullscreen-background-image-1')).toContain('blob:deferred-background')
    }
    expect(readBackground).toHaveBeenCalledTimes(1)
    expect(URL.revokeObjectURL).not.toHaveBeenCalledWith('blob:deferred-background')
    unmount()
  })

  it('releases the decoded image after the fullscreen transition', async () => {
    useEditorStore.getState().setViewMode('preview')
    useSettingsStore.getState().updateAppearanceSettings({ fullscreenBackgroundScene: 'snow', fullscreenBackgroundEnabled: true })
    readBackground.mockResolvedValue(new Uint8Array([137, 80, 78, 71]).buffer)
    let imageNumber = 0
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL = vi.fn(() => `blob:exit-${++imageNumber}`)
      static revokeObjectURL = vi.fn()
    })
    const { unmount } = render(<FullscreenControlBar {...props} />)
    const root = document.documentElement
    await waitFor(() => expect(root.style.getPropertyValue('--gm-fullscreen-background-image-1')).toContain('blob:exit-1'))
    await waitFor(() => expect(root.style.getPropertyValue('--gm-fullscreen-background-mix')).toBe('100%'))
    act(() => useSettingsStore.getState().updateAppearanceSettings({ fullscreenBackgroundScene: 'sea' }))
    await waitFor(() => expect(root.style.getPropertyValue('--gm-fullscreen-background-image-0')).toContain('blob:exit-2'))
    await waitFor(() => expect(root.style.getPropertyValue('--gm-fullscreen-background-mix')).toBe('0%'))
    document.documentElement.dataset.fullscreenTransitionPhase = 'switching'
    unmount()
    await new Promise((resolve) => setTimeout(resolve, 420))
    expect(URL.revokeObjectURL).not.toHaveBeenCalledWith('blob:exit-1')
    expect(URL.revokeObjectURL).not.toHaveBeenCalledWith('blob:exit-2')
    delete document.documentElement.dataset.fullscreenTransitionPhase
    await waitFor(() => expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:exit-1'))
    await waitFor(() => expect(root.dataset.fullscreenBackgroundReady).toBeUndefined())
    expect(root.style.getPropertyValue('--gm-fullscreen-reading-blur')).toBe('')
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:exit-2')
  })
})
