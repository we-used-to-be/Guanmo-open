import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { installDebugBridge, registerDebugCommands } from '@/services/debugBridge'

describe('development Debug Bridge', () => {
  let uninstall: (() => void) | null

  beforeEach(() => {
    vi.stubEnv('VITE_GUANMO_DEBUG_BRIDGE', '1')
    uninstall = installDebugBridge()
  })

  afterEach(() => {
    uninstall?.()
    vi.unstubAllEnvs()
  })

  it('does not repeat a write with an in-flight or completed request ID', async () => {
    const save = vi.fn(async () => ({ id: 'mark-1' }))
    registerDebugCommands({ 'reading.marks.create': save })
    const bridge = window.__GUANMO_DEBUG_BRIDGE__!
    const first = bridge.invoke('same-id', 'reading.marks.create', {})

    expect(await bridge.invoke('same-id', 'reading.marks.create', {})).toMatchObject({
      error: { code: 'duplicate_request_id' },
    })
    expect(await first).toMatchObject({ status: 'ok', result: { id: 'mark-1' } })
    expect(await bridge.invoke('same-id', 'reading.marks.create', {})).toMatchObject({
      error: { code: 'duplicate_request_id' },
    })
    expect(save).toHaveBeenCalledTimes(1)
  })

  it('does not transfer pending write ownership across installations', async () => {
    const bridge = window.__GUANMO_DEBUG_BRIDGE__!
    let finish!: (result: { id: string }) => void
    registerDebugCommands({
      'reading.marks.create': () => new Promise<{ id: string }>((resolve) => { finish = resolve }),
    })
    const pending = bridge.invoke('create', 'reading.marks.create', {})
    uninstall?.()
    uninstall = installDebugBridge()
    const remove = vi.fn()
    registerDebugCommands({ 'reading.marks.delete': remove })
    finish({ id: 'old-mark' })

    expect(await pending).toMatchObject({ error: { code: 'bridge_closed' } })
    expect(await window.__GUANMO_DEBUG_BRIDGE__!.invoke('delete', 'reading.marks.delete', { id: 'old-mark' })).toMatchObject({
      error: { code: 'debug_record_not_owned' },
    })
    expect(remove).not.toHaveBeenCalled()
  })
})
