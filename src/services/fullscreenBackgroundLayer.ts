import { isTauri, readBinaryFile } from '@/hooks/useTauri'
import { readReadingBackground } from '@/services/fullscreenBackgrounds'
import { toast } from '@/services/toast'

const BACKGROUND_FADE_MS = 380
type BackgroundLayer = { key: string | null; url: string | null }
type BackgroundSelection = {
  enabled: boolean
  path: string | null
  scene: string
  protection: number
}

async function sampleReadingTone(image: HTMLImageElement, blob: Blob): Promise<'dark' | 'light' | undefined> {
  if (!image.naturalWidth || !image.naturalHeight) return
  try {
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = 24
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    const { clientWidth, clientHeight } = document.documentElement
    const scale = Math.max(clientWidth / image.naturalWidth, clientHeight / image.naturalHeight)
    const width = clientWidth * 0.76 / scale
    const height = clientHeight / scale
    const left = (image.naturalWidth - width) / 2
    const top = (image.naturalHeight - height) / 2
    if (typeof createImageBitmap === 'function') {
      const bitmap = await createImageBitmap(blob, Math.round(left), Math.round(top), Math.round(width), Math.round(height), {
        resizeWidth: 24, resizeHeight: 24, resizeQuality: 'low',
      })
      try { ctx.drawImage(bitmap, 0, 0) } finally { bitmap.close() }
    } else {
      ctx.drawImage(image, left, top, width, height, 0, 0, 24, 24)
    }
    const { data } = ctx.getImageData(0, 0, 24, 24)
    let lightPixels = 0
    for (let i = 0; i < data.length; i += 4) {
      if (data[i + 3] < 250) return
      if (0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2] >= 118) lightPixels++
    }
    return lightPixels >= 288 ? 'light' : 'dark'
  } catch {
    return
  }
}

const layers: [BackgroundLayer, BackgroundLayer] = [{ key: null, url: null }, { key: null, url: null }]
let activeLayer = 0
let revision = 0
let fadeTimer: number | null = null
let fadeDone: Promise<void> | null = null
let finishFade: (() => void) | null = null
let fadeOnCancel: (() => void) | null = null

export function waitForFullscreenVisualIdle(): Promise<void> {
  const root = document.documentElement
  if (!root.dataset.fullscreenTransitionPhase) return Promise.resolve()
  return new Promise((resolve) => {
    const observer = new MutationObserver(() => {
      if (root.dataset.fullscreenTransitionPhase) return
      observer.disconnect()
      resolve()
    })
    observer.observe(root, { attributes: true, attributeFilter: ['data-fullscreen-transition-phase'] })
  })
}

function stopFade(): void {
  if (fadeTimer !== null) window.clearTimeout(fadeTimer)
  fadeTimer = null
  fadeOnCancel?.()
  fadeOnCancel = null
  finishFade?.()
  finishFade = null
  fadeDone = null
}

function pauseFade(): void {
  if (fadeTimer !== null) window.clearTimeout(fadeTimer)
  fadeTimer = null
  fadeOnCancel = null
  finishFade?.()
  finishFade = null
  fadeDone = null
}

function clearBackground(): void {
  stopFade()
  const root = document.documentElement
  delete root.dataset.fullscreenReadingTone
  delete root.dataset.fullscreenReadingContrast
  delete root.dataset.fullscreenBackgroundReady
  for (const index of [0, 1]) {
    if (layers[index].url) URL.revokeObjectURL(layers[index].url)
    layers[index] = { key: null, url: null }
    root.style.removeProperty(`--gm-fullscreen-background-image-${index}`)
  }
  root.style.removeProperty('--gm-fullscreen-background-mix')
  root.style.removeProperty('--gm-fullscreen-background-visible')
  root.style.removeProperty('--gm-fullscreen-reading-blur')
  root.style.removeProperty('--gm-fullscreen-reading-shade')
  activeLayer = 0
}

function startFade(onComplete: () => void, onCancel: (() => void) | null = null): Promise<void> {
  stopFade()
  const done = new Promise<void>((resolve) => {
    finishFade = resolve
    fadeOnCancel = onCancel
    fadeTimer = window.setTimeout(() => {
      fadeTimer = null
      finishFade = null
      fadeDone = null
      fadeOnCancel = null
      onComplete()
      resolve()
    }, window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : BACKGROUND_FADE_MS)
  })
  fadeDone = done
  return done
}

function hasDecodedBackground(): boolean {
  return layers.some((layer) => layer.url !== null)
}

/**
 * Hides the current background while retaining the decoded layers.
 * Callers can release the layers after the fullscreen transition succeeds,
 * or restore them when the native transition fails/cancels.
 */
export async function fadeOutFullscreenBackground(): Promise<boolean> {
  const request = revision
  await waitForFullscreenVisualIdle()
  if (request !== revision) return false

  if (!hasDecodedBackground()) return true
  const root = document.documentElement
  root.style.setProperty('--gm-fullscreen-background-visible', '0%')
  await startFade(() => undefined)
  return request === revision
}

/** Restore a background that was hidden for a pending fullscreen exit. */
export function restoreFullscreenBackground(): void {
  ++revision
  stopFade()
  if (!hasDecodedBackground()) return
  document.documentElement.style.setProperty('--gm-fullscreen-background-visible', '100%')
}

export async function updateFullscreenBackground(selection: BackgroundSelection): Promise<void> {
  const request = ++revision
  await waitForFullscreenVisualIdle()
  if (request !== revision) return

  const root = document.documentElement
  if (!isTauri()) {
    clearBackground()
    return
  }
  const protection = Math.min(100, Math.max(0, selection.protection))
  const blur = Math.min(protection / 50, 1) ** 2 * 9
  const shade = Math.max(0, protection - 50) * 0.5
  root.style.setProperty('--gm-fullscreen-reading-blur', `${blur.toFixed(2)}px`)
  root.style.setProperty('--gm-fullscreen-reading-shade', `${shade}%`)
  root.toggleAttribute('data-fullscreen-reading-contrast', shade > 0)
  const key = selection.scene === 'custom' ? selection.path : selection.scene
  if (!selection.enabled || !key) {
    if (layers.every((layer) => layer.url === null)) {
      clearBackground()
      return
    }
    root.style.setProperty('--gm-fullscreen-background-visible', '0%')
    // 淡出期间若已开始新的场景加载（revision 变化），保留已解码图层交给新请求接管。
    startFade(() => {
      if (request === revision) clearBackground()
    })
    return
  }
  if (layers[activeLayer].key === key) {
    stopFade()
    const inactive = 1 - activeLayer
    if (layers[inactive].url) URL.revokeObjectURL(layers[inactive].url)
    layers[inactive] = { key: null, url: null }
    root.style.removeProperty(`--gm-fullscreen-background-image-${inactive}`)
    root.style.setProperty('--gm-fullscreen-background-visible', '100%')
    return
  }

  try {
    await import('@/styles/fullscreenBackground.css')
    if (request !== revision) return
    const id = selection.scene.startsWith('local:') ? selection.scene.slice(6) : selection.scene
    const bytes = selection.scene === 'custom' && selection.path
      ? await readBinaryFile(selection.path, { maxBytes: 20 * 1024 * 1024 })
      : await readReadingBackground(id)
    if (request !== revision) return
    if (bytes.byteLength > 20 * 1024 * 1024) throw new Error('图片超过 20 MB')
    const first = bytes instanceof ArrayBuffer ? new Uint8Array(bytes)[0] : bytes[0]
    const extension = selection.scene === 'custom' ? selection.path?.split('.').pop()?.toLowerCase()
      : first === 0xff ? 'jpg' : first === 0x47 ? 'gif' : first === 0x52 ? 'webp' : first === 0x42 ? 'bmp' : 'png'
    const mime = extension === 'jpg' ? 'image/jpeg' : `image/${extension}`
    // Keep a library buffer intact; a legacy custom view may span only part of its buffer.
    const part = bytes instanceof ArrayBuffer ? bytes : new Uint8Array(bytes)
    const blob = new Blob([part], { type: mime })
    const url = URL.createObjectURL(blob)
    try {
      const image = new Image()
      image.src = url
      if (image.decode) await image.decode()
      if (fadeDone) await fadeDone
      if (request !== revision) return
      const previous = activeLayer
      const next = 1 - previous
      const initial = layers[previous].url === null
      if (layers[next].url) URL.revokeObjectURL(layers[next].url)
      layers[next] = { key, url }
      root.style.setProperty(`--gm-fullscreen-background-image-${next}`, `url("${url}")`)
      await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()))
      if (request !== revision) {
        if (layers[next].url === url) {
          layers[next] = { key: null, url: null }
          root.style.removeProperty(`--gm-fullscreen-background-image-${next}`)
        }
        return
      }
      root.style.setProperty('--gm-fullscreen-background-mix', next === 1 ? '100%' : '0%')
      root.style.setProperty('--gm-fullscreen-background-visible', '100%')
      activeLayer = next
      if (initial) {
        root.dataset.fullscreenBackgroundReady = 'true'
      } else {
        const clearPrevious = () => {
          if (layers[previous].url) URL.revokeObjectURL(layers[previous].url)
          layers[previous] = { key: null, url: null }
          root.style.removeProperty(`--gm-fullscreen-background-image-${previous}`)
        }
        startFade(clearPrevious, clearPrevious)
      }
      const tone = await sampleReadingTone(image, blob)
      if (layers[activeLayer].url !== url) return
      if (tone) root.dataset.fullscreenReadingTone = tone
      else delete root.dataset.fullscreenReadingTone
    } finally {
      if (layers.every((layer) => layer.url !== url)) URL.revokeObjectURL(url)
    }
  } catch {
    if (request === revision) {
      if (root.style.getPropertyValue('--gm-fullscreen-background-visible') === '0%') clearBackground()
      toast.error('背景图片无法读取，请重新选择')
    }
  }
}

export async function releaseFullscreenBackground(): Promise<void> {
  const request = ++revision
  pauseFade()
  await waitForFullscreenVisualIdle()
  if (request === revision) clearBackground()
}
