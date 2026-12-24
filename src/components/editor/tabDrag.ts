import { dropIntoComposer, trackInternalDrag } from '@/services/internalDrag'
import { useEditorStore } from '@/stores/editorStore'

interface Slot {
  left: number
  width: number
}

// 比较拖动标签的前沿与邻居原位置的中线，避免让位动画反复触发换位。
export function tabDestination(slots: Slot[], origin: number, dx: number) {
  let index = origin
  const edge = slots[origin].left + dx + (dx > 0 ? slots[origin].width : 0)
  const step = dx > 0 ? 1 : -1
  while (slots[index + step]) {
    const next = slots[index + step]
    if ((edge - next.left - next.width / 2) * step <= 0) break
    index += step
  }
  return index
}

function createTabLayout(list: HTMLElement, source: HTMLElement, startX: number) {
  const tabs = Array.from(list.querySelectorAll<HTMLElement>('[data-drag-tab]'))
    .filter(tab => tab.dataset.pinned === source.dataset.pinned)
  const origin = tabs.indexOf(source)
  if (origin < 0) return
  const slots = tabs.map(tab => tab.getBoundingClientRect())
  const first = slots[0]
  const last = slots[slots.length - 1]
  const gap = slots.length > 1 ? slots[1].left - first.right : 0
  const shift = slots[origin].width + gap
  const scrollStart = list.scrollLeft
  const limit = list.scrollWidth - list.clientWidth
  let frame = 0
  let previous = origin
  const distance = (x: number) => x - startX + list.scrollLeft - scrollStart

  function layout(x: number) {
    cancelAnimationFrame(frame)
    const rect = list.getBoundingClientRect()
    const dx = distance(x)
    const index = tabDestination(slots, origin, dx)
    list.setAttribute('data-sorting', '')
    source.style.translate = Math.max(first.left - slots[origin].left, Math.min(dx, last.right - slots[origin].right)) + 'px'
    if (index !== previous) {
      tabs.forEach((tab, i) => {
        if (i === origin) return
        const offset = i >= index && i < origin ? shift : i <= index && i > origin ? -shift : 0
        tab.style.translate = offset + 'px'
      })
      previous = index
    }
    const speed = x < rect.left + 24 ? -9 : x > rect.right - 24 ? 9 : 0
    if ((speed < 0 && list.scrollLeft > 0) || (speed > 0 && list.scrollLeft < limit)) {
      frame = requestAnimationFrame(() => {
        if (!source.isConnected) return
        list.scrollLeft = Math.max(0, Math.min(limit, list.scrollLeft + speed))
        layout(x)
      })
    }
  }

  function clearLayout() {
    cancelAnimationFrame(frame)
    list.removeAttribute('data-sorting')
    tabs.forEach(tab => tab.style.removeProperty('translate'))
  }

  return {
    layout,
    clearLayout,
    destination: (x: number) => tabs[tabDestination(slots, origin, distance(x))].dataset.dragTab,
  }
}

export function startTabDrag(event: MouseEvent, source: HTMLElement) {
  const list = source.parentElement
  if (!list) return
  let slide: ReturnType<typeof createTabLayout>
  trackInternalDrag(event, source, {
    kind: 'tab',
    move(target, pointer) {
      if (!target || !list.contains(target)) {
        slide?.clearLayout()
        slide = undefined
        return
      }
      slide ??= createTabLayout(list, source, event.clientX)
      slide?.layout(pointer.clientX)
    },
    finish: () => slide?.clearLayout(),
    drop(target, pointer) {
      const store = useEditorStore.getState()
      const tab = store.tabs.find(item => item.id === source.dataset.dragTab)
      if (!tab) return
      if (list.contains(target)) {
        const id = slide?.destination(pointer.clientX)
        const dest = store.tabs.find(item => item.id === id)
        if (dest && dest.id !== tab.id && Boolean(dest.pinned) === Boolean(tab.pinned)) {
          store.reorderTabs(tab.id, dest.id)
        }
      } else if (target.closest('[data-reading-surface="right"]')) {
        store.setRightPaneTabId(tab.id)
      } else if (tab.filePath) {
        dropIntoComposer(target, { kind: 'file', name: tab.title, path: tab.filePath })
      }
    },
  })
}
