import { Pencil, Pin, Star } from 'lucide-react'
import { ContextMenu, ContextMenuGroupTitle, ContextMenuItem, ContextMenuSubmenu, type ContextMenuPosition } from '@/components/common/ContextMenu'

type Action = 'favorite' | 'pinTab' | 'rename' | 'openInRightPane' | 'saveAs' | 'copyPath' | 'revealFile' | 'aiSummarize' | 'addToAi' | 'addToKb' | 'updateKb' | 'close' | 'closeOthers' | 'closeRight' | 'closeAll'
type KbStatus = 'idle' | 'checking' | 'not-indexed' | 'indexed' | 'adding'

export function TabContextMenu({ position, onClose, onAction, hasPath, favorite, pinned, kbStatus, fullscreen = false }: {
  position: ContextMenuPosition
  onClose: () => void
  onAction: (action: Action) => void
  hasPath: boolean
  favorite: boolean
  pinned: boolean
  kbStatus: KbStatus
  fullscreen?: boolean
}) {
  const quick = (label: string, active: boolean, disabled: boolean, action: Action, icon: React.ReactNode) => (
    <ContextMenuItem
      key={action}
      title={active ? `取消${label}` : label === '收藏' ? '收藏文档' : label}
      aria-label={active ? `取消${label}` : label === '收藏' ? '收藏文档' : label}
      role={action === 'rename' ? 'menuitem' : 'menuitemcheckbox'}
      selected={active}
      disabled={disabled}
      onClick={() => onAction(action)}
      className={`!m-0 !w-auto flex-1 !px-1 !py-1.5 !text-center !text-[11px] [&>svg]:hidden ${active ? '!text-gm-primary' : '!text-gm-text-secondary'}`}
    >
      <span className="flex flex-col items-center gap-1">{icon}<span>{label}</span></span>
    </ContextMenuItem>
  )

  return (
    <ContextMenu position={position} onClose={onClose} minWidth={184} maxWidth={184} className={fullscreen ? 'gm-fullscreen-menu' : undefined}>
      <>
          <div className="mx-1.5 mb-1 flex gap-1">
            {quick('收藏', favorite, !hasPath, 'favorite', <Star size={16} fill={favorite ? 'currentColor' : 'none'} />)}
            {quick('固定', pinned, false, 'pinTab', <Pin size={16} fill={pinned ? 'currentColor' : 'none'} />)}
            {quick('重命名', false, !hasPath, 'rename', <Pencil size={16} />)}
          </div>
          <ContextMenuGroupTitle>文档操作</ContextMenuGroupTitle>
          <ContextMenuItem onClick={() => onAction('openInRightPane')}>在右栏打开</ContextMenuItem>
          <ContextMenuSubmenu label="更多文件操作">
            <ContextMenuItem onClick={() => onAction('saveAs')}>另存为</ContextMenuItem>
            {hasPath && <ContextMenuItem onClick={() => onAction('copyPath')}>复制路径</ContextMenuItem>}
            {hasPath && <ContextMenuItem onClick={() => onAction('revealFile')}>打开文件位置</ContextMenuItem>}
          </ContextMenuSubmenu>
          <ContextMenuSubmenu label="AI 助手">
            <ContextMenuItem onClick={() => onAction('aiSummarize')}>总结此文件</ContextMenuItem>
            <ContextMenuItem onClick={() => onAction('addToAi')}>添加到上下文</ContextMenuItem>
          </ContextMenuSubmenu>
          {kbStatus === 'checking' && <ContextMenuItem disabled>读取知识库状态…</ContextMenuItem>}
          {kbStatus === 'not-indexed' && <ContextMenuItem onClick={() => onAction('addToKb')}>加入知识库</ContextMenuItem>}
          {kbStatus === 'indexed' && <ContextMenuItem onClick={() => onAction('updateKb')}>更新知识库索引</ContextMenuItem>}
          {kbStatus === 'adding' && <ContextMenuItem disabled>正在加入知识库…</ContextMenuItem>}
          <ContextMenuGroupTitle>关闭标签</ContextMenuGroupTitle>
          <ContextMenuItem onClick={() => onAction('close')}>关闭</ContextMenuItem>
          <ContextMenuItem onClick={() => onAction('closeOthers')}>关闭其他</ContextMenuItem>
          <ContextMenuItem onClick={() => onAction('closeRight')}>关闭右侧标签</ContextMenuItem>
          <ContextMenuItem onClick={() => onAction('closeAll')}>全部关闭</ContextMenuItem>
      </>
    </ContextMenu>
  )
}
