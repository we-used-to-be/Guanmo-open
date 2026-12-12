import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useReadingPositionBridge } from '@/components/editor/useReadingPositionBridge'
import { FileReadingHistory, FILE_READING_KEY } from '@/services/fileReadingHistory'
import { ScrollSyncSession } from '@/services/editorSession'
import { useEditorStore, type Tab } from '@/stores/editorStore'

vi.mock('@/hooks/useTauri', () => ({ isTauri: () => true }))

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => setTimeout(() => callback(0), 1))
  vi.stubGlobal('cancelAnimationFrame', clearTimeout)
  localStorage.clear()
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('retries delayed file history after a stale preview becomes ready', () => {
  const content = Array.from({ length: 100 }, (_, i) => '# Paragraph ' + (i + 1)).join('\n\n')
  const path = 'C:/fixtures/delayed-history.md'
  const prior = new FileReadingHistory(() => localStorage)
  prior.capture(path, content, 'shared', { topLine: 80 }, 'other-layout')
  expect(prior.flush()).toBe(true)
  const tabB: Tab = {
    id: 'delayed-b', title: 'B.md', filePath: 'C:/fixtures/delayed-b.md', content: '# B',
    savedContent: '# B', originalContent: '# B', modified: false,
  }
  useEditorStore.setState({
    tabs: [tabB], activeTabId: tabB.id, readingPositions: {}, viewMode: 'preview',
    rightPaneTabId: null, rightPaneUserSelected: false, pendingReveal: null,
  })
  const container = document.createElement('div')
  container.dataset.readingStale = 'false'
  Object.defineProperty(container, 'clientWidth', { value: 500 })
  const restoredKeys = { current: { left: null as string | null, right: null as string | null } }
  const { result, unmount } = renderHook(() => useReadingPositionBridge({
    activeTabId: tabB.id, viewMode: 'preview', viewModeRef: { current: 'preview' },
    editorViewRef: { current: null },
    leftPreviewContainerRef: { current: container }, rightPreviewContainerRef: { current: null },
    leftMarkdownPreviewRef: { current: null }, rightMarkdownPreviewRef: { current: null },
    restoredPreviewKeysRef: restoredKeys,
    scrollSyncSessionRef: { current: new ScrollSyncSession() },
    clearPreviewSwitching: vi.fn(), setPreviewRestoreTick: vi.fn(), flushReadingPositions: vi.fn(),
    updateEditorHeading: vi.fn(), setTocFocus: vi.fn(),
  }))
  try {
    act(() => useEditorStore.getState().addTab(path, 'delayed-history.md', content))
    const id = useEditorStore.getState().activeTabId!
    act(() => result.current.restorePreviewReadingPosition(id, container, 'left'))
    expect(restoredKeys.current.left).toBe(`${id}:preview`)
    container.dataset.readingStale = 'true'
    act(() => vi.advanceTimersByTime(10))
    expect(result.current.readingPositionsRef.current.get(id)?.topLine).toBe(80)
    expect(restoredKeys.current.left).toBeNull()
    container.dataset.readingStale = 'false'
    act(() => result.current.restorePreviewReadingPosition(id, container, 'left'))
    expect(restoredKeys.current.left).toBe(`${id}:preview`)
  } finally {
    unmount()
    localStorage.removeItem(FILE_READING_KEY)
  }
})
