import { addFileContextTag, addFolderContextTag, addSelectionContextTag } from '@/services/aiContext'
import { registerComposer, type PromptDrop } from '@/services/internalDrag'

const tabType = 'application/x-guanmo-tab'
const fileType = 'application/x-guanmo-file'
const folderType = 'application/x-guanmo-folder'

// 指针拖动与浏览器拖放共用面板边界。只有聊天视图接收普通文本。
export function bindAiDropTarget(panel: HTMLElement, insertText?: (text: string) => void) {
  function accept(item: PromptDrop) {
    switch (item.kind) {
      case 'selection': return addSelectionContextTag(item.selection)
      case 'file': return addFileContextTag({ title: item.name, filePath: item.path })
      case 'folder': return addFolderContextTag({ title: item.name, folderPath: item.path })
      case 'text': return insertText?.(item.text)
    }
  }

  function supportedType(data: DataTransfer) {
    if (data.types.includes('Files')) return
    const type = [tabType, fileType, folderType].find(key => data.types.includes(key))
    return type ?? (insertText && data.types.includes('text/plain') ? 'text/plain' : undefined)
  }

  function over(event: DragEvent) {
    const data = event.dataTransfer
    if (!data || !supportedType(data)) return
    event.preventDefault()
    data.dropEffect = 'copy'
    panel.setAttribute('data-gm-drop', '')
  }

  function leave(event: DragEvent) {
    if (event.relatedTarget instanceof Node && panel.contains(event.relatedTarget)) return
    panel.removeAttribute('data-gm-drop')
  }

  function drop(event: DragEvent) {
    panel.removeAttribute('data-gm-drop')
    const data = event.dataTransfer
    if (!data) return
    const type = supportedType(data)
    if (!type) return
    event.preventDefault()
    const raw = data.getData(type)
    if (type === 'text/plain') return accept({ kind: 'text', text: raw })
    try {
      const item = JSON.parse(raw)
      const name = type === tabType ? item.title : item.name
      const path = type === tabType ? item.filePath : item.path
      if (typeof name === 'string' && typeof path === 'string' && path) {
        accept({ kind: type === folderType ? 'folder' : 'file', name, path })
      }
    } catch { /* 忽略损坏的拖放数据 */ }
  }

  const unregister = registerComposer(panel, accept)
  panel.addEventListener('dragover', over)
  panel.addEventListener('dragleave', leave)
  panel.addEventListener('drop', drop)
  return () => {
    unregister()
    panel.removeAttribute('data-gm-drop')
    panel.removeEventListener('dragover', over)
    panel.removeEventListener('dragleave', leave)
    panel.removeEventListener('drop', drop)
  }
}
