export function isDebugBridgeEnabled(): boolean {
  return (typeof __GUANMO_DEBUG_BRIDGE_RELEASE_TEST__ === 'boolean' && __GUANMO_DEBUG_BRIDGE_RELEASE_TEST__)
    || (import.meta.env.DEV && import.meta.env.VITE_GUANMO_DEBUG_BRIDGE === '1')
}
