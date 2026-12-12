import { isCurrentSubscription,validateSubscription } from './subscriptionSession'
import { useChatStore } from '@/stores/chatStore'
import { useEditorStore } from '@/stores/editorStore'
import { isSameFilePath } from '@/services/pathIdentity'
import { createExactContentHash } from '@/services/rag/contentHash'
import { flushEditorInput } from '@/services/editorInputBuffer'
import type { EditConfirmation } from '@/services/ai/types'

export function applyPendingEditCommand(editId?: string): boolean {
  const chat = useChatStore.getState()
  const pendingEdit = editId
    ? chat.messages.find((message) => message.editConfirmation?.id === editId)?.editConfirmation
    : chat.pendingEdit
  if (!pendingEdit || pendingEdit.status !== 'pending') return false

  // Old chat records remain readable, never fresh authorization. Only the user's reverse edit
  // for a matching, actually applied inline card may re-enter this legacy entry point.
  const parent = pendingEdit.undoOf && chat.messages.find(m => m.editConfirmation?.id === pendingEdit.undoOf)?.editConfirmation
  if (!parent || !parent.appliedInline || parent.status !== 'applied'
    || parent.tabId !== pendingEdit.tabId || parent.replaceFrom !== pendingEdit.replaceFrom
    || parent.replaceTo !== pendingEdit.replaceTo || parent.newText !== pendingEdit.oldText
    || parent.oldText !== pendingEdit.newText || pendingEdit.replaceWholeDocument) {
    chat.setError('此历史修改没有本轮有效的选区授权，请重新框选。')
    return false
  }
  return applyEdit(pendingEdit)
}

export async function applyInlineSelectionEditCommand(messageId: string): Promise<boolean> {
  const chat = useChatStore.getState()
  const message = chat.messages.find(current => current.id === messageId && current.role === 'assistant')
  const proposal = message?.inlineSelectionEdit
  if (chat.streaming || !proposal || message.editConfirmation || message.content !== proposal.newText) return false

  flushEditorInput(proposal.tabId)
  const tab = useEditorStore.getState().tabs.find(current => current.id === proposal.tabId && isSameFilePath(current.filePath, proposal.filePath))
  const version = tab && await createExactContentHash(tab.content).catch(() => undefined)
  if(proposal.subscriptionGeneration && !await validateSubscription(proposal.subscriptionGeneration))return false
  flushEditorInput(proposal.tabId)
  const latest = useChatStore.getState()
  if (!isCurrentSubscription(proposal.subscriptionGeneration) || latest.streaming || latest.currentSessionId !== chat.currentSessionId
    || latest.messages.find(current => current.id === messageId) !== message) return false
  const currentTab = useEditorStore.getState().tabs.find(current => current.id === proposal.tabId)
  if (!tab || version !== proposal.documentVersion || currentTab?.content !== tab.content
    || !isSameFilePath(currentTab.filePath, proposal.filePath)) {
    latest.setError('替换未应用：原文已变化或标签页已关闭，请重新框选。')
    return false
  }

  const { filePath: _filePath, documentVersion: _documentVersion, ...edit } = proposal
  return applyEdit({ ...edit, id: `inline-edit-${messageId}`, messageId, status: 'pending', appliedInline: true })
}

function applyEdit(pendingEdit: EditConfirmation): boolean {
  const chat = useChatStore.getState()

  const editor = useEditorStore.getState()
  const tab = editor.tabs.find((current) => current.id === pendingEdit.tabId)
  const { replaceFrom, replaceTo } = pendingEdit
  if (!tab || typeof replaceFrom !== 'number' || typeof replaceTo !== 'number'
    || !Number.isInteger(replaceFrom) || !Number.isInteger(replaceTo)
    || replaceFrom < 0 || replaceTo < replaceFrom || replaceTo > tab.content.length
    || (pendingEdit.appliedInline && replaceFrom === replaceTo)
    || tab.content.slice(replaceFrom, replaceTo) !== pendingEdit.oldText) {
    chat.setError('修改未应用：目标文本已变化，请重新发起修改确认。')
    return false
  }

  const nextContent = `${tab.content.slice(0, replaceFrom)}${pendingEdit.newText}${tab.content.slice(replaceTo)}`
  editor.updateTabContent(pendingEdit.tabId, nextContent)
  chat.completePendingEdit(pendingEdit)
  void chat.saveCurrentSession().catch((err) => {
    console.warn('[Chat] save edit confirmation failed:', err)
  })
  return true
}
