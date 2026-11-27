import { getAgentScopeContext } from '@/services/aiScope'
import { isTauri } from '@/hooks/useTauri'
import { useSettingsStore } from '@/stores/settingsStore'
import { useEditorStore } from '@/stores/editorStore'
import { normalizeFilePath } from '@/services/pathIdentity'
import { READING_REMINDER_FEATURE_AVAILABLE } from '@/services/readingReminderFeature'
import { shouldAllowMemoryWrite } from './intentDetector'
import type { ToolEligibilityContext } from './toolEligibility'
import type { AgentEditTarget } from '@/services/aiScope'
import type { ContextTag } from '@/types/contextTag'
import { isDatabaseReady } from '@/services/database/db'

/** Read live state both before schema exposure and immediately before execution. */
export function currentToolEligibilityContext(query: string, scope: {
  contextTags: ContextTag[]
  editTargets?: AgentEditTarget[]
  fullReadSelectionPath?: string
} | null = getAgentScopeContext()): ToolEligibilityContext {
  const tags = scope?.contextTags || []
  const tabs = useEditorStore.getState().tabs
  const hasEditTarget = (scope?.editTargets || []).some(target =>
    tags.some(tag => tag.type === target.type && tag.filePath
      && normalizeFilePath(tag.filePath) === normalizeFilePath(target.filePath)
      && (target.type !== 'selection' || (tag.selectionFrom === target.selectionFrom && tag.selectionTo === target.selectionTo)))
    && tabs.some(tab => tab.filePath && normalizeFilePath(tab.filePath) === normalizeFilePath(target.filePath)))
  const hasSelection = (scope?.contextTags || []).some(tag => {
    if (tag.type !== 'selection' || !tag.filePath
      || typeof tag.selectionFrom !== 'number' || typeof tag.selectionTo !== 'number'
      || !Number.isInteger(tag.selectionFrom) || !Number.isInteger(tag.selectionTo)
      || tag.selectionFrom < 0 || tag.selectionTo <= tag.selectionFrom) return false
    const target = (scope?.editTargets || []).find(candidate => candidate.type === 'selection'
      && normalizeFilePath(candidate.filePath) === normalizeFilePath(tag.filePath)
      && candidate.selectionFrom === tag.selectionFrom && candidate.selectionTo === tag.selectionTo)
    const tab = tabs.find(candidate => candidate.filePath
      && normalizeFilePath(candidate.filePath) === normalizeFilePath(tag.filePath))
    return Boolean(target && (!tab || tag.selectionTo <= tab.content.length))
  })
  return {
    desktop: isTauri(),
    databaseAvailable: isDatabaseReady(),
    readAllowed: true,
    writeAllowed: true, // The existing per-tool scope and confirmation remain mandatory.
    hasSelection,
    hasReadableContext: tags.some(tag => (tag.type === 'file' && Boolean(tag.filePath))
      || (tag.type === 'folder' && Boolean(tag.folderPath)))
      || Boolean(scope?.fullReadSelectionPath),
    hasFileAttachment: tags.some(tag => tag.type === 'file' && Boolean(tag.filePath)),
    hasEditTarget,
    memoryWriteRequested: shouldAllowMemoryWrite(query),
    webEnabled: useSettingsStore.getState().ai.webSearchEnabled,
    reminderEnabled: READING_REMINDER_FEATURE_AVAILABLE,
  }
}
