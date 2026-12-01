/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_GUANMO_DEBUG_BRIDGE?: string
  readonly VITE_GUANMO_DEBUG_BRIDGE_SESSION_ID?: string
}

declare const __GUANMO_DEBUG_BRIDGE_RELEASE_TEST__: boolean
