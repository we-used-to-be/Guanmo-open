import { beforeEach, afterEach, it, expect, vi } from 'vitest';
import { useEditorStore } from '@/stores/editorStore';
import { openExternalFilePaths } from '@/services/externalFileOpen';
import { ReadingPositionSession } from '@/services/editorSession';
import { FileReadingHistory, FILE_READING_KEY } from '@/services/fileReadingHistory';
import { attachFileReadingHistory } from '@/components/editor/desktopFileReadingBridge';
import type { MarkdownPreviewHandle } from '@/components/editor/markdownPreviewTypes';
vi.mock('@/services/markdownFileOpenPolicy', () => ({ readMarkdownFileForOpen: async () => Array.from({ length: 200 }, (_, i) => 'paragraph ' + (i + 1)).join('\n') }));
vi.mock('@/services/rag/indexer', () => ({ scheduleMarkdownDocumentIndex: vi.fn() }));
const dir = 'C:/anonymous-reading/';
function boot() {
  const el = document.createElement('div');
  el.dataset.readingSurface = 'left';
  document.body.appendChild(el);
  const session = new ReadingPositionSession(), apply = vi.fn();
  const handle = { getLineForTop: (y: number) => Math.floor((y - 32) / 10) + 1, getTopForLine: (line: number) => (line - 1) * 10 + 32 } as MarkdownPreviewHandle;
  const leftHandle: {current: MarkdownPreviewHandle | null} = { current: handle };
  const close = attachFileReadingHistory({ editor: { current: null }, left: { current: el }, right: { current: null }, leftHandle, rightHandle: { current: null },
    session, layout: () => 'preview:500', apply: { current: apply } }, new FileReadingHistory(() => localStorage, () => Date.now()));
  return { el, session, apply, leftHandle, handle, open: async (name: string) => {
      const result = await openExternalFilePaths([dir + name + '.md'], 'startup');
      expect(result.failed).toEqual([]);
      const id = useEditorStore.getState().activeTabId!;
      el.dataset.readingTab = id;
      return id;
    }, read: (line: number) => {
      el.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: 10 }));
      el.scrollTop = (line - 1) * 10;
    }, close: () => { close(); el.remove(); } };
}
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('requestAnimationFrame', (fn: FrameRequestCallback) => setTimeout(() => fn(0), 1));
  vi.stubGlobal('cancelAnimationFrame', clearTimeout);
  Object.defineProperty(window, '__TAURI__', { configurable: true, value: {} });
  localStorage.clear();
  useEditorStore.setState({ tabs: [], activeTabId: null, readingPositions: {}, viewMode: 'preview', rightPaneTabId: null, rightPaneUserSelected: false, pendingReveal: null });
});
afterEach(() => { Reflect.deleteProperty(window, '__TAURI__'); vi.useRealTimers(); vi.unstubAllGlobals(); });
it('A → early native-close request → cold external open of B only → open A under a new ID, recovering paragraph 80', async () => {
  const a = boot(), oldId = await a.open('A');
  a.read(80);
  expect(localStorage.getItem(FILE_READING_KEY)).toBeNull();
  expect(window.dispatchEvent(new Event('guanmo:before-native-close', { cancelable: true }))).toBe(true);
  const saved = JSON.parse(localStorage.getItem(FILE_READING_KEY)!);
  expect(saved.files[0].slots.shared.value.topLine).toBe(80);
  a.close();
  // These are the actual store reset and external-open entry used by App.restoreTabs on a cold shell launch.
  useEditorStore.getState().resetTabsForExternalOpen('preview');
  const next = boot();
  await next.open('B');
  await vi.advanceTimersByTimeAsync(5);
  expect(useEditorStore.getState().tabs.map(t => t.title)).toEqual(['B.md']);
  const reopened = await next.open('A');
  expect(reopened).not.toBe(oldId);
  await vi.advanceTimersByTimeAsync(5);
  expect(next.session.get(reopened)?.topLine).toBe(80);
  expect(next.apply).not.toHaveBeenCalled();
  next.close(); // A was already in memory: seeded before render, no late jump.
});
it('does not save every scroll, coalesces continuous use, and stays idle after a successful flush', async () => {
  const a = boot();
  await a.open('A');
  const spy = vi.spyOn(Storage.prototype, 'setItem');
  const count = () => spy.mock.calls.filter(([k]) => k === FILE_READING_KEY).length;
  for (let i = 0; i < 600; i++) {
    a.read(1 + i % 100);
    a.el.dispatchEvent(new Event('scroll'));
    await vi.advanceTimersByTimeAsync(1000);
  }
  expect(count()).toBeGreaterThan(0);
  expect(count()).toBeLessThanOrEqual(10);
  const prev = count();
  await vi.advanceTimersByTimeAsync(600000);
  expect(count()).toBe(prev);
  a.close();
  expect(count()).toBe(prev);
});
it('flushes the independent history key without writing the old session keys', async () => {
  const a = boot();
  await a.open('A');
  a.read(80);
  const writes = vi.spyOn(Storage.prototype, 'setItem');
  writes.mockClear();
  expect(window.dispatchEvent(new Event('guanmo:before-native-close', { cancelable: true }))).toBe(true);
  expect(writes.mock.calls.filter(([key]) => key === FILE_READING_KEY)).toHaveLength(1);
  expect(writes.mock.calls.filter(([key]) => key === 'guanmo-editor' || key === 'guanmo-boot-snapshot')).toHaveLength(0);
  writes.mockRestore();
  a.close();
});
it('does not persist reading history for an ephemeral tab', async () => {
  const a = boot();
  const id = await a.open('A');
  useEditorStore.setState((state) => ({ tabs: state.tabs.map((tab) => tab.id === id ? { ...tab, ephemeral: true } : tab) }));
  a.read(80);
  a.el.dispatchEvent(new Event('scroll'));
  expect(window.dispatchEvent(new Event('guanmo:before-native-close', { cancelable: true }))).toBe(true);
  expect(localStorage.getItem(FILE_READING_KEY)).toBeNull();
  a.close();
});
it('does not initialize desktop reading history in Web mode', () => {
  Reflect.deleteProperty(window, '__TAURI__');
  const reads = vi.spyOn(Storage.prototype, 'getItem');
  const writes = vi.spyOn(Storage.prototype, 'setItem');
  reads.mockClear(); writes.mockClear();
  const a = boot();
  a.el.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: 10 }));
  window.dispatchEvent(new Event('guanmo:before-native-close', { cancelable: true }));
  a.close();
  expect(reads.mock.calls.filter(([key]) => key === FILE_READING_KEY)).toHaveLength(0);
  expect(writes.mock.calls.filter(([key]) => key === FILE_READING_KEY)).toHaveLength(0);
  reads.mockRestore(); writes.mockRestore();
});
it('does not restore over a later user gesture or an explicit reveal', async () => {
  const a = boot();
  await a.open('A');
  a.read(80);
  a.close();
  useEditorStore.getState().resetTabsForExternalOpen('preview');
  const n = boot();
  await n.open('A');
  n.read(2);
  await vi.advanceTimersByTimeAsync(5);
  expect(n.apply).not.toHaveBeenCalled();
  const id = await n.open('B');
  useEditorStore.getState().requestReveal(id, 60, 61, 'preview');
  await vi.advanceTimersByTimeAsync(5);
  expect(n.apply).not.toHaveBeenCalled();
  n.close();
});

const requestClose = () => {
  const detail = { saved: false };
  const dispatched = window.dispatchEvent(new CustomEvent('guanmo:before-native-close', { cancelable: true, detail }));
  return dispatched && detail.saved;
};
const lastLine = () => JSON.parse(localStorage.getItem(FILE_READING_KEY)!).files[0].slots.shared.value.topLine;
it('saves a navigation that has already moved the viewport before its signal', async () => {
  const a = boot(); await a.open('A'); a.read(80); expect(requestClose()).toBe(true);
  a.el.scrollTop = 890;
  a.el.dispatchEvent(new Event('guanmo:reading-navigation', { bubbles: true }));
  a.el.dispatchEvent(new Event('scroll'));
  expect(requestClose()).toBe(true); expect(lastLine()).toBe(90);
  a.close();
});
it('keeps the other pane pending when the left pane receives input', async () => {
  const content = Array.from({ length: 200 }, (_, i) => 'paragraph ' + (i + 1)).join('\n');
  const history = new FileReadingHistory(() => localStorage);
  history.capture(dir + 'A.md', content, 'left', { topLine: 40 }, 'preview:500');
  history.capture(dir + 'B.md', content, 'right', { topLine: 80 }, 'preview:500');
  expect(history.flush()).toBe(true);
  await openExternalFilePaths([dir + 'A.md', dir + 'B.md'], 'startup');
  const [b, a] = useEditorStore.getState().tabs;
  useEditorStore.setState({ activeTabId: a.id, viewMode: 'dual-preview', rightPaneTabId: b.id, rightPaneUserSelected: true });
  const left = document.createElement('div'), right = document.createElement('div');
  left.dataset.readingSurface = 'left'; left.dataset.readingTab = a.id;
  right.dataset.readingSurface = 'right'; right.dataset.readingTab = b.id;
  document.body.append(left, right);
  const session = new ReadingPositionSession();
  const detach = attachFileReadingHistory({ editor: { current: null }, left: { current: left }, right: { current: right },
    leftHandle: { current: null }, rightHandle: { current: null }, session, layout: () => 'preview:500', apply: { current: vi.fn() } },
    new FileReadingHistory(() => localStorage));
  await vi.advanceTimersByTimeAsync(1);
  left.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: 10 }));
  await vi.advanceTimersByTimeAsync(5);
  expect(session.getForPane(b.id, 'right')?.topLine).toBe(80);
  detach(); left.remove(); right.remove();
});
it('reports unavailable dirty geometry and retries it when the handle returns', async () => {
  const a = boot(); await a.open('A'); a.read(80);
  a.leftHandle.current = null;
  expect(requestClose()).toBe(false);
  expect(localStorage.getItem(FILE_READING_KEY)).toBeNull();
  a.leftHandle.current = a.handle;
  expect(requestClose()).toBe(true); expect(lastLine()).toBe(80); a.close();
});
it('persists the verified final scroll event when its handle has just unmounted', async () => {
  const a = boot(); await a.open('A'); a.read(80);
  a.el.dispatchEvent(new Event('scroll'));
  a.leftHandle.current = null;
  expect(requestClose()).toBe(true); expect(lastLine()).toBe(80); a.close();
});
it('Ctrl+Home / Ctrl+End replace the last saved viewport', async () => {
  const a = boot(); await a.open('A'); a.read(80); expect(requestClose()).toBe(true);
  for (const [key, line] of [['Home', 1], ['End', 197]] as const) {
    a.el.dispatchEvent(new KeyboardEvent('keydown', { bubbles:true, ctrlKey:true, key }));
    a.el.scrollTop = (line-1)*10; a.el.dispatchEvent(new Event('scroll'));
    expect(requestClose()).toBe(true); expect(lastLine()).toBe(line);
  }
  a.close();
});
it('one held gesture continues owning scroll after a checkpoint; unrelated scroll after release does not', async () => {
  const a = boot(); await a.open('A');
  a.el.dispatchEvent(new Event('touchstart', {bubbles:true}));
  a.el.scrollTop=790; a.el.dispatchEvent(new Event('scroll'));
  await vi.advanceTimersByTimeAsync(60001); expect(lastLine()).toBe(80);
  a.el.scrollTop=990; a.el.dispatchEvent(new Event('scroll'));
  a.el.dispatchEvent(new Event('touchend', {bubbles:true}));
  await vi.advanceTimersByTimeAsync(1000);
  a.el.scrollTop=100; a.el.dispatchEvent(new Event('scroll'));
  expect(requestClose()).toBe(true); expect(lastLine()).toBe(100); a.close();
});

it.each([true,false])('does not acknowledge an older checkpoint after lease expiry (scroll event delivered: %s)', async (deliverScroll) => {
  const a = boot(); await a.open('A'); a.read(80);
  expect(requestClose()).toBe(true); expect(lastLine()).toBe(80);
  a.leftHandle.current = null; a.read(100);
  if (deliverScroll) a.el.dispatchEvent(new Event('scroll'));
  expect(requestClose()).toBe(false);
  await vi.advanceTimersByTimeAsync(1001);
  expect(requestClose()).toBe(false); expect(lastLine()).toBe(80);
  a.leftHandle.current = a.handle;
  expect(requestClose()).toBe(true); expect(lastLine()).toBe(100);
  a.close();
});
it('does not attribute a later passive viewport to an outstanding owned scroll', async () => {
  const a=boot(); await a.open('A'); a.read(80); expect(requestClose()).toBe(true);
  a.leftHandle.current=null; a.read(100); a.el.dispatchEvent(new Event('scroll'));
  expect(requestClose()).toBe(false);
  await vi.advanceTimersByTimeAsync(1001);
  a.el.scrollTop=250; a.el.dispatchEvent(new Event('scroll')); a.leftHandle.current=a.handle;
  expect(requestClose()).toBe(false); expect(lastLine()).toBe(80);
  a.el.scrollTop=990;
  expect(requestClose()).toBe(true); expect(lastLine()).toBe(100);
  a.close();
});

it.each(['wheel','keydown','touchstart'])('nested scrolling controls never acquire the main viewport (%s)', async kind => {
  const a=boot(); await a.open('A'); a.read(80); expect(requestClose()).toBe(true);
  const inner=document.createElement('div'); inner.style.overflowY='auto';
  Object.defineProperties(inner, {clientHeight:{value:40},scrollHeight:{value:300}}); a.el.appendChild(inner);
  const event=kind==='wheel'? new WheelEvent('wheel',{bubbles:true,deltaY:35})
    : kind==='keydown'?new KeyboardEvent('keydown',{bubbles:true,key:'End'}):new Event('touchstart',{bubbles:true});
  inner.dispatchEvent(event); inner.scrollTop=50; inner.dispatchEvent(new Event('scroll'));
  await vi.advanceTimersByTimeAsync(1001);
  a.el.scrollTop=40; a.el.dispatchEvent(new Event('scroll'));
  expect(requestClose()).toBe(true); expect(lastLine()).toBe(80); a.close();
});
it('a wheel on the main pane without actual movement cannot claim a late layout change', async () => {
  const a=boot(); await a.open('A'); a.read(80); expect(requestClose()).toBe(true);
  a.el.dispatchEvent(new WheelEvent('wheel', {bubbles:true,deltaY:12}));
  await vi.advanceTimersByTimeAsync(1001);
  a.el.scrollTop=40; a.el.dispatchEvent(new Event('scroll'));
  expect(requestClose()).toBe(true); expect(lastLine()).toBe(80); a.close();
});
