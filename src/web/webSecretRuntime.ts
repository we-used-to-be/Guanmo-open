import { rotateReviewWebEpoch } from '@/services/ai/reviewCredentialEpoch'
import {
  clearStoredWebApiKeys,
  clearEncryptedWebApiKeys,
  clearPlaintextWebApiKeys,
  hasEncryptedWebApiKeys,
  loadPlaintextWebApiKeys,
  unlockEncryptedWebApiKeys,
  saveEncryptedWebApiKeys,
  savePlaintextWebApiKeys,
  type WebApiSecrets,
} from './webSecretStorage'

export type WebSecretMode = 'session' | 'plaintext' | 'encrypted'

export interface WebSecretRuntimeState {
  mode: WebSecretMode
  saved: boolean
  unlocked: boolean
  chatApiKey: string
  webSearchApiKey: string
  chatApiTarget?: string
  needsChatBinding: boolean
}

const listeners = new Set<() => void>()
let bindingRevision = 0
export function cancelWebChatBinding(): void { bindingRevision++ }
let state: WebSecretRuntimeState = (() => {
  if (hasEncryptedWebApiKeys()) {
    return { mode: 'encrypted', saved: true, unlocked: false, chatApiKey: '', webSearchApiKey: '', needsChatBinding: false }
  }
  const plaintext = loadPlaintextWebApiKeys()
  return plaintext
    ? { mode: 'plaintext', saved: true, unlocked: true, ...plaintext, needsChatBinding: Boolean(plaintext.chatApiKey && !plaintext.chatApiTarget) }
    : { mode: 'session', saved: false, unlocked: true, chatApiKey: '', webSearchApiKey: '', needsChatBinding: false }
})()

// Keep the same session identity when only search credentials or storage mode change.
let lastNotified = state
function emit() {
  const previous = lastNotified
  lastNotified = state
  if (previous.chatApiKey !== state.chatApiKey || previous.chatApiTarget !== state.chatApiTarget ||
    previous.unlocked !== state.unlocked || previous.needsChatBinding !== state.needsChatBinding) rotateReviewWebEpoch()
  listeners.forEach((listener) => listener())
}

export function getWebSecretRuntimeState(): WebSecretRuntimeState {
  return state
}

export function subscribeWebSecretRuntime(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function setWebSessionApiKeys(secrets: WebApiSecrets): void {
  cancelWebChatBinding()
  try {
    clearStoredWebApiKeys()
  } catch {
    // 会话模式不依赖 LocalStorage；隐私模式下清理失败不阻断当前页使用。
  }
  state = { mode: 'session', saved: false, unlocked: true, ...secrets, needsChatBinding: Boolean(secrets.chatApiKey && !secrets.chatApiTarget) }
  emit()
}

export function setWebChatApiKeyForTarget(chatApiKey: string, chatApiTarget?: string): void {
  cancelWebChatBinding()
  state = {
    ...state,
    chatApiKey,
    chatApiTarget,
    needsChatBinding: Boolean(chatApiKey && !chatApiTarget),
  }
  emit()
}

export function persistWebApiKeys(secrets: WebApiSecrets, mode: 'plaintext' | 'encrypted', password?: string): Promise<void> {
  cancelWebChatBinding()
  return (async () => {
    if (mode === 'plaintext') {
      savePlaintextWebApiKeys(secrets)
      clearEncryptedWebApiKeys()
    }
    else {
      if (!password) throw new Error('请输入用于保护 API Key 的密码')
      await saveEncryptedWebApiKeys(secrets, password)
      clearPlaintextWebApiKeys()
    }
    state = { mode, saved: true, unlocked: true, ...secrets, needsChatBinding: Boolean(secrets.chatApiKey && !secrets.chatApiTarget) }
    emit()
  })()
}

export async function unlockWebApiKeys(password: string): Promise<void> {
  const secrets = await unlockEncryptedWebApiKeys(password)
  state = { mode: 'encrypted', saved: true, unlocked: true, ...secrets, needsChatBinding: Boolean(secrets.chatApiKey && !secrets.chatApiTarget) }
  emit()
}

export async function bindUnboundWebChatKey(chatApiTarget: string, password?: string): Promise<void> {
  const revision = ++bindingRevision
  if (!state.chatApiKey) throw new Error('没有可绑定的对话 API Key')
  const secrets: WebApiSecrets = { chatApiKey: state.chatApiKey, webSearchApiKey: state.webSearchApiKey, chatApiTarget }
  if (state.mode === 'plaintext') savePlaintextWebApiKeys(secrets)
  else if (state.mode === 'encrypted') {
    if (!password) throw new Error('请输入本地密码以确认绑定并更新加密记录')
    let stored: WebApiSecrets
    try {
      stored = await unlockEncryptedWebApiKeys(password)
    } catch {
      throw new Error('本地密码不正确或 API Key 已变更')
    }
    if (stored.chatApiKey !== state.chatApiKey || stored.webSearchApiKey !== state.webSearchApiKey) {
      throw new Error('本地密码不正确或 API Key 已变更')
    }
    await saveEncryptedWebApiKeys(secrets, password, () => revision === bindingRevision)
  }
  state = { ...state, ...secrets, needsChatBinding: false }
  emit()
}

export function clearWebApiKeys(): void {
  cancelWebChatBinding()
  clearStoredWebApiKeys()
  state = { mode: 'session', saved: false, unlocked: true, chatApiKey: '', webSearchApiKey: '', needsChatBinding: false }
  emit()
}
