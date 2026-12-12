import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { releaseFullscreenBackground, updateFullscreenBackground } from '@/services/fullscreenBackgroundLayer'
import { deleteReadingBackground, readReadingBackground } from '@/services/fullscreenBackgrounds'

const invoke = vi.fn()
beforeEach(() => {
  invoke.mockReset()
  vi.stubGlobal('__TAURI_INTERNALS__', { invoke })
})
afterEach(() => vi.unstubAllGlobals())

describe('reading background binary bridge', () => {
  it.each([1, 8, 20])('returns the original %i MiB response without a JS copy', async (size) => {
    const bytes = new ArrayBuffer(size * 1024 * 1024)
    invoke.mockResolvedValue(bytes)
    const id = '00000000-0000-0000-0000-000000000001'
    expect(await readReadingBackground(id)).toBe(bytes)
    expect(invoke).toHaveBeenCalledExactlyOnceWith('read_reading_background', { id, thumbnail: false }, undefined)
  })

  it('handles Raw postMessage fallback only for dense bounded bytes and never retries a command', async () => {
    const bytes = new Uint8Array([255, 216, 255]).buffer
    invoke.mockResolvedValueOnce(bytes)
    expect(await readReadingBackground('thumb', true)).toBe(bytes)
    expect(invoke).toHaveBeenCalledExactlyOnceWith('read_reading_background', { id: 'thumb', thumbnail: true }, undefined)

    invoke.mockClear().mockResolvedValueOnce([255, 216, 0])
    expect(new Uint8Array(await readReadingBackground('thumb', true))).toEqual(new Uint8Array([255, 216, 0]))
    expect(invoke).toHaveBeenCalledTimes(1)

    const tooMany = 20 * 1024 * 1024 + 1
    for (const bad of [
      [], [0, -1], [256], [1.5], [NaN], [Infinity], ['0'], [true], [null], [undefined],
      new Array(2), new Array(tooMany), new Uint8Array(bytes), null, new ArrayBuffer(0), new ArrayBuffer(tooMany),
    ]) {
      invoke.mockClear().mockResolvedValueOnce(bad)
      await expect(readReadingBackground('thumb', true)).rejects.toThrow('无效的背景图片数据')
      expect(invoke).toHaveBeenCalledTimes(1)
    }
    invoke.mockRejectedValueOnce(new Error('background not found'))
    await expect(readReadingBackground('unknown')).rejects.toThrow('background not found')
  })

  it('shares one pending HD read across nine protection changes and displays the newest revision', async () => {
    await releaseFullscreenBackground()
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL = vi.fn(() => 'blob:latest')
      static revokeObjectURL = vi.fn()
    })
    vi.stubGlobal('Image', class { decode = vi.fn().mockResolvedValue(undefined) })
    let finish!: (bytes: ArrayBuffer) => void
    invoke.mockReturnValue(new Promise<ArrayBuffer>(resolve => { finish = resolve }))
    const selection = { enabled: true, path: null, scene: 'sea', protection: 0 }
    const updates = [updateFullscreenBackground(selection)]
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(1))
    for (let i = 1; i <= 9; i++) {
      updates.push(updateFullscreenBackground({ ...selection, protection: i * 10 }))
      await vi.dynamicImportSettled()
    }
    finish(new Uint8Array([137, 80, 78, 71]).buffer)
    await Promise.all(updates)
    const root = document.documentElement
    expect(invoke).toHaveBeenCalledExactlyOnceWith('read_reading_background', { id: 'sea', thumbnail: false }, undefined)
    expect(root.dataset.fullscreenBackgroundReady).toBe('true')
    expect(root.style.getPropertyValue('--gm-fullscreen-reading-shade')).toBe('20%')
    expect(URL.createObjectURL).toHaveBeenCalledTimes(1)
    await releaseFullscreenBackground()
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:latest')

    const fresh = new ArrayBuffer(4)
    invoke.mockResolvedValueOnce(fresh)
    expect(await readReadingBackground('sea')).toBe(fresh)
    expect(invoke).toHaveBeenCalledTimes(2)
  })

  it('isolates IDs and sizes, shares failure and allows a fresh read after rejection', async () => {
    const thumb = new ArrayBuffer(1)
    const other = new ArrayBuffer(2)
    let fail!: (error: Error) => void
    invoke.mockReturnValueOnce(new Promise<ArrayBuffer>((_, reject) => { fail = reject }))
      .mockResolvedValueOnce(thumb).mockResolvedValueOnce(other)
    const pending = readReadingBackground('a')
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(1))
    const both = Promise.allSettled([pending, readReadingBackground('a')])
    expect(await readReadingBackground('a', true)).toBe(thumb)
    expect(await readReadingBackground('b')).toBe(other)
    const error = new Error('read failed')
    fail(error)
    expect(await both).toEqual(Array(2).fill({ status: 'rejected', reason: error }))
    expect(invoke).toHaveBeenCalledTimes(3)
    const retry = new ArrayBuffer(3)
    invoke.mockResolvedValueOnce(retry)
    expect(await readReadingBackground('a')).toBe(retry)
    expect(invoke).toHaveBeenCalledTimes(4)
  })

  it('invalidates pending reads on mutation without old cleanup evicting the replacement', async () => {
    let finishOld!: (bytes: ArrayBuffer) => void
    let finishNew!: (bytes: ArrayBuffer) => void
    invoke.mockReturnValueOnce(new Promise<ArrayBuffer>(resolve => { finishOld = resolve }))
      .mockResolvedValueOnce(undefined)
      .mockReturnValueOnce(new Promise<ArrayBuffer>(resolve => { finishNew = resolve }))
    const old = readReadingBackground('changed', true)
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(1))
    await deleteReadingBackground('changed')
    const replacement = readReadingBackground('changed', true)
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(3))
    finishOld(new ArrayBuffer(1))
    await old
    const duplicate = readReadingBackground('changed', true)
    await vi.dynamicImportSettled()
    const fresh = new ArrayBuffer(2)
    finishNew(fresh)
    expect(await replacement).toBe(fresh)
    expect(await duplicate).toBe(fresh)
    expect(invoke).toHaveBeenCalledTimes(3)
  })

  it('rejects Web calls before invoking the desktop bridge', async () => {
    vi.stubGlobal('__TAURI_INTERNALS__', undefined)
    vi.stubGlobal('__TAURI__', undefined)
    await expect(readReadingBackground('sea')).rejects.toMatchObject({ name: 'UnsupportedCapabilityError' })
    expect(invoke).not.toHaveBeenCalled()
  })
})
