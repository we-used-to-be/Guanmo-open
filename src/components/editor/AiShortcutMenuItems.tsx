import { useSettingsStore } from '@/stores/settingsStore'
import { ContextMenuItem } from '@/components/common/ContextMenu'
import { isAiShortcutAvailable } from '@/services/aiShortcutActions'

export function AiShortcutMenuItems({ onAction }: { onAction: (prompt: string) => void }) {
  const actions = useSettingsStore((state) => state.aiShortcutActions)

  return actions.map((action) => action.enabled && isAiShortcutAvailable(action) ? (
    <ContextMenuItem key={action.id} onClick={() => onAction(action.prompt)}>
      <span className="block truncate">{action.label}</span>
    </ContextMenuItem>
  ) : null)
}
