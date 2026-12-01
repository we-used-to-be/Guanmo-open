import { useEffect, useRef } from 'react'

type DebugCommand = (args: unknown) => unknown | Promise<unknown>

export function useDebugBridgeCommands(handlers?: Record<string, DebugCommand>): void {
  const handlersRef = useRef(handlers)
  handlersRef.current = handlers

  useEffect(() => {
    if (!(typeof __GUANMO_DEBUG_BRIDGE_RELEASE_TEST__ === 'boolean' && __GUANMO_DEBUG_BRIDGE_RELEASE_TEST__)
      && !(import.meta.env.DEV && import.meta.env.VITE_GUANMO_DEBUG_BRIDGE === '1')) return
    let cancelled = false
    let unregister: (() => void) | undefined

    void import('@/services/debugBridge').then(({ registerDebugCommands }) => {
      if (cancelled || !handlersRef.current) return
      const liveHandlers = Object.fromEntries(Object.keys(handlersRef.current).map((name) => [
        name,
        (args: unknown) => handlersRef.current?.[name](args),
      ]))
      unregister = registerDebugCommands(liveHandlers)
    }).catch((error: unknown) => {
      console.error('[DebugBridge] Command registration failed', error instanceof Error ? error.message : 'unknown error')
    })

    return () => {
      cancelled = true
      unregister?.()
    }
  }, [])
}
