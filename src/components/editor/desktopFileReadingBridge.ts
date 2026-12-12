import { hasNestedReadingScroller } from '@/services/previewWheel';
import { EditorSelection } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import type { MutableRefObject } from 'react';
import { isTauri } from '@/hooks/useTauri';
import { useEditorStore, type ViewMode } from '@/stores/editorStore';
import { FileReadingHistory, READING_WRITE_INTERVAL, type FilePositionScope } from '@/services/fileReadingHistory';
import type { ReadingPosition, ReadingPositionSession } from '@/services/editorSession';
import type { MarkdownPreviewHandle } from './markdownPreviewTypes';
type State = ReturnType<typeof useEditorStore.getState>;
type Surface = 'editor' | 'left' | 'right';
type Positions = ReturnType<FileReadingHistory['restore']>;
type Ref<T> = MutableRefObject<T | null>;
const history = new FileReadingHistory(() => window.localStorage);
const OFFSET = 32;
type Sample = Parameters<FileReadingHistory['capture']>;
type Intent = { id: string; until: number; held: boolean; samples: Sample[]; dirty: boolean; revision: number; sampledRevision: number; ownedTop?: number; inputTop?: number; editorBefore?: EditorView['state'] };
export function signalReadingNavigation(el: HTMLElement | null) {
  el?.dispatchEvent(new Event('guanmo:reading-navigation', { bubbles: true }));
}
export type ApplyHistory = (id: string, pane: 'left' | 'right', pos: Positions) => void;
export function applyFileCursor(view: EditorView, p?: ReadingPosition) {
  if (!p)
    return;
  const ranges = p.ranges ?? (p.selection ? [p.selection] : p.cursor === undefined ? [] : [{ anchor: p.cursor, head: p.cursor }]);
  if (!ranges.length || ranges.some(r => r.anchor > view.state.doc.length || r.head > view.state.doc.length))
    return;
  view.dispatch({ selection: EditorSelection.create(ranges.map(r => EditorSelection.range(r.anchor, r.head)), p.mainIndex ?? 0) });
}
/** One owner in the desktop main WebView. Does not subscribe new history to Zustand persistence. */
export function attachFileReadingHistory(opts: {
  editor: Ref<EditorView>;
  left: Ref<HTMLElement>;
  right: Ref<HTMLElement>;
  leftHandle: Ref<MarkdownPreviewHandle>;
  rightHandle: Ref<MarkdownPreviewHandle>;
  session: ReadingPositionSession;
  layout: (mode: ViewMode, width: number) => string;
  apply: Ref<ApplyHistory>;
  passive?: (surface: Surface) => boolean;
}, cache = history) {
  if (!isTauri())
    return () => { };
  const intents = new Map<Surface, Intent>(), pending = new Map<Surface, number>();
  const activeId = (s: State, p: Surface) => p === 'right' && s.rightPaneUserSelected ? s.rightPaneTabId : s.activeTabId;
  let timer = 0, generation = 0;
  const cancel = () => { generation++; for (const id of pending.values())
    cancelAnimationFrame(id); pending.clear(); };
  const layouts = (mode: ViewMode) => ({
    sharedEditor: opts.layout(mode, opts.editor.current?.scrollDOM.clientWidth ?? 0),
    sharedPreview: opts.layout(mode, opts.left.current?.clientWidth ?? 0),
    left: opts.layout(mode, opts.left.current?.clientWidth ?? 0), right: opts.layout(mode, opts.right.current?.clientWidth ?? 0)
  });
  let editorText: { doc: EditorView['state']['doc']; text: string } | undefined;
  const sample = (state: State, surface: Surface, id: string): Sample[] => {
    const records: Sample[] = [];
    if (!opts.passive?.(surface)) {
      if (activeId(state, surface) !== id)
        return records;
      const tab = state.tabs.find(t => t.id === id);
      if (!tab?.filePath || tab.ephemeral)
        return records;
      if (surface === 'editor') {
        const v = opts.editor.current;
        if (!v || !['edit', 'edit-preview'].includes(state.viewMode) || v.state.doc.length !== tab.content.length
          || v.dom.closest<HTMLElement>('[data-reading-tab]')?.dataset.readingTab !== id)
          return records;
        if (editorText?.doc !== v.state.doc) editorText = { doc: v.state.doc, text: v.state.doc.toString() };
        if (editorText.text !== tab.content) return records;
        const selection = v.state.selection;
        const top = v.scrollDOM.scrollTop, block = v.lineBlockAtHeight(top + OFFSET);
        if (!block) return records;
        const pos: ReadingPosition = { editorScrollTop: top,
          topLine: v.state.doc.lineAt(block.from).number,
          cursor: selection.main.head, selection: { anchor: selection.main.anchor, head: selection.main.head } };
        if (selection.ranges.length > 1 && selection.ranges.length <= 16) {
          pos.ranges = selection.ranges.map(r => ({ anchor: r.anchor, head: r.head }));
          pos.mainIndex = selection.mainIndex;
        }
        records.push([tab.filePath, tab.content, 'shared', pos, opts.layout(state.viewMode, v.scrollDOM.clientWidth)]);
      }
      else {
        const container = opts[surface].current, handle = opts[surface === 'left' ? 'leftHandle' : 'rightHandle'].current;
        if (!container || !handle || container.dataset.readingTab !== id || container.dataset.readingStale === 'true')
          return records;
        const y = container.scrollTop, line = handle.getLineForTop(y + OFFSET);
        if (!line || !Number.isInteger(line) || line < 1)
          return records;
        const lineY = handle.getTopForLine(line);
        const p: ReadingPosition = { previewScrollTop: y, topLine: line,
          previewLineOffset: typeof lineY === 'number' ? Math.max(0, y + OFFSET - lineY) : undefined };
        const scope: FilePositionScope = state.viewMode === 'dual-preview' ? surface : 'shared';
        records.push([tab.filePath, tab.content, scope, p, opts.layout(state.viewMode, container.clientWidth)]);
        if (scope !== 'shared')
          records.push([tab.filePath, tab.content, 'shared', { topLine: line }, '']);
      }
    }
    return records;
  };
  const flush = (state = useEditorStore.getState()) => {
    clearTimeout(timer);
    timer = 0;
    let complete = true;
    for (const [surface, owner] of intents) {
      const top = surface === 'editor' ? opts.editor.current?.scrollDOM.scrollTop : opts[surface].current?.scrollTop;
      const ownsNewMovement = (owner.held || Date.now() <= owner.until) && !opts.passive?.(surface);
      // Capture a final user displacement even if its DOM scroll event has not fired.
      const editorNow = surface === 'editor' ? opts.editor.current?.state : undefined;
      const edited = !!(editorNow && owner.editorBefore && (editorNow.doc !== owner.editorBefore.doc || !editorNow.selection.eq(owner.editorBefore.selection)));
      if (ownsNewMovement && top !== undefined && owner.inputTop !== undefined && (top !== owner.inputTop || edited)) {
        owner.inputTop = top;
        if (editorNow) owner.editorBefore = editorNow;
        owner.revision++;
        owner.ownedTop = top;
        owner.dirty = true;
      }
      if (!owner.dirty) continue;
      // Lease expiry only ends ownership of NEW scrolls. An unsampled revision
      // remains outstanding until the same viewport/identity can be measured.
      if (owner.sampledRevision !== owner.revision && top !== undefined && top === owner.ownedTop) {
        const fresh = sample(state, surface, owner.id);
        if (fresh.length) {
          owner.samples = fresh;
          owner.sampledRevision = owner.revision;
          owner.ownedTop = top;
        }
      }
      const tab = state.tabs.find(t => t.id === owner.id), last = owner.samples[0];
      if (owner.sampledRevision !== owner.revision || !last || activeId(state, surface) !== owner.id
        || tab?.filePath !== last[0] || tab.content !== last[1]) {
        complete = false;
        continue; // keep dirty for another bounded lifecycle event, never report this as saved
      }
      for (const args of owner.samples) cache.capture(...args);
      owner.dirty = false;
    }
    return cache.flush() && complete;
  };
  const onBoundary = () => { flush(); };
  const onNativeClose = (e: Event) => {
    try {
      const saved = flush();
      if (e instanceof CustomEvent && e.detail && typeof e.detail === 'object') e.detail.saved = saved;
      if (!saved) e.preventDefault();
    }
    catch {
      e.preventDefault();
    }
  };
  const onRename = (e: Event) => {
    const detail = (e as CustomEvent<{
      from?: string;
      to?: string;
    }>).detail;
    if (typeof detail?.from === 'string' && typeof detail.to === 'string')
      cache.rename(detail.from, detail.to);
  };
  const observe = (surface: Surface, owner: Intent, top: number) => {
    owner.inputTop = owner.ownedTop = top;
    owner.dirty = true;
    owner.revision++;
    const records = sample(useEditorStore.getState(), surface, owner.id);
    if (records.length) { owner.samples = records; owner.sampledRevision = owner.revision; }
    if (!timer) timer = window.setTimeout(onBoundary, READING_WRITE_INTERVAL);
  };
  const onVisibility = () => { if (document.visibilityState === 'hidden')
    onBoundary(); };
  const mark = (e: Event) => {
    const el = e.target instanceof Element ? e.target.closest<HTMLElement>('[data-reading-surface]') : null;
    const surface = el?.dataset.readingSurface as Surface | undefined;
    const state = useEditorStore.getState();
    if (!surface || !el?.dataset.readingTab || activeId(state, surface) !== el.dataset.readingTab)
      return;
    const viewport = surface === 'editor' ? opts.editor.current?.scrollDOM : opts[surface].current;
    const target = e.target instanceof Element ? e.target : null;
    if (!viewport || !target || !viewport.contains(target)) return;
    const innerControl = target.closest('input,textarea,select,button,[role="slider"],[contenteditable="true"]');
    if (e.defaultPrevented || hasNestedReadingScroller(target, viewport)
      || (innerControl && viewport.contains(innerControl) && !(surface === 'editor' && innerControl === opts.editor.current?.contentDOM))
      || (e instanceof WheelEvent && (e.ctrlKey || e.metaKey || e.shiftKey || e.altKey || !e.deltaY || e.deltaX !== 0))) {
      const old = intents.get(surface);
      if (old) { old.until = -1; old.held = false; old.editorBefore = undefined; }
      return;
    }
    if (e instanceof KeyboardEvent && (e.altKey || ((e.ctrlKey || e.metaKey) && !['Home', 'End', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.key))))
      return;
    if (surface !== 'editor' && e instanceof KeyboardEvent && !['ArrowUp', 'ArrowDown', 'PageDown', 'PageUp', 'Home', 'End', ' '].includes(e.key))
      return;
    if (surface === 'right' && state.viewMode !== 'dual-preview')
      return;
    if (surface !== 'editor' && e.type === 'pointerdown') {
      const pointer = e as PointerEvent, rect = el.getBoundingClientRect();
      if (pointer.pointerType !== 'touch' && pointer.pointerType !== 'pen'
        && (e.target !== el || rect.width <= 0 || pointer.clientX < rect.right - 18))
        return;
    }
    const pane = surface === 'right' ? 'right' : 'left';
    const frame = pending.get(pane);
    if (frame !== undefined) cancelAnimationFrame(frame);
    pending.delete(pane);
    const tab = state.tabs.find(t => t.id === el.dataset.readingTab);
    if (!tab?.filePath || tab.ephemeral) return;
    const old = intents.get(surface);
    const owner: Intent = old?.id === tab.id ? old : { id: tab.id, until: 0, held: false, samples: [], dirty: false, revision: 0, sampledRevision: -1 };
    // An input is merely a candidate. Keep the preceding confirmed revision intact
    // until THIS viewport really scrolls, or the editor changes selection/content.
    owner.inputTop = viewport.scrollTop;
    owner.editorBefore = surface === 'editor' ? opts.editor.current?.state : undefined;
    owner.until = Date.now() + 800;
    owner.held ||= e.type === 'pointerdown' || e.type === 'touchstart';
    intents.delete(surface);
    intents.set(surface, owner);
    if (e.type === 'guanmo:reading-navigation') observe(surface, owner, viewport.scrollTop);
    if (surface === 'editor' && (e.type === 'keydown' || e.type === 'input' || e.type === 'pointerdown')) {
      const before = owner.editorBefore, view = opts.editor.current;
      queueMicrotask(() => {
        if (!before || !view || view !== opts.editor.current || intents.get(surface) !== owner
          || owner.editorBefore !== before || Date.now() > owner.until || opts.passive?.(surface)
          || activeId(useEditorStore.getState(), surface) !== owner.id) return;
        if (e.type === 'input' || view.state.doc !== before.doc || !view.state.selection.eq(before.selection)) {
          owner.editorBefore = view.state;
          observe(surface, owner, view.scrollDOM.scrollTop);
        }
      });
    }
    if (!timer)
      timer = window.setTimeout(onBoundary, READING_WRITE_INTERVAL);
  };
  // Track continued movement (including a drag spanning a background checkpoint) only
  // on its initiating surface. A passive follower or unrelated scroll cannot own history.
  const movement = (e: Event) => {
    if (!(e.target instanceof Element)) return;
    const el = e.target.closest<HTMLElement>('[data-reading-surface]');
    const surface = el?.dataset.readingSurface as Surface | undefined;
    if (!surface || (surface === 'editor' ? e.target !== opts.editor.current?.scrollDOM : e.target !== opts[surface].current)) return;
    const owner = intents.get(surface);
    if (!owner || owner.id !== el?.dataset.readingTab || (!owner.held && Date.now() > owner.until) || opts.passive?.(surface)) return;
    const nextTop = surface === 'editor' ? opts.editor.current?.scrollDOM.scrollTop : opts[surface].current?.scrollTop;
    if (nextTop === undefined || nextTop === owner.inputTop) return;
    observe(surface, owner, nextTop);
  };
  const release = () => {
    for (const owner of intents.values()) if (owner.held) {
      owner.held = false; owner.until = Date.now() + 800;
    }
  };
  const restore = (state: State, id: string | null, pane: 'left' | 'right') => {
    const tab = state.tabs.find(t => t.id === id);
    if (!id || !tab?.filePath || tab.ephemeral || state.pendingReveal?.tabId === id) return;
    if (opts.session.get(id) || opts.session.getForPane(id, pane)) {
      if (state.viewMode === 'dual-preview' && !opts.session.getForPane(id, pane) && opts.session.get(id)) {
        opts.session.seedPaneFromSharedPosition(id, pane);
      }
      return;
    }
    const path = tab.filePath, mode = state.viewMode, tag = generation;
    const apply = (p: Positions, painted: boolean) => {
      if (!Object.keys(p).length)
        return false;
      if (p.shared)
        opts.session.save(id, p.shared);
      for (const side of ['left', 'right'] as const)
        if (p[side])
          opts.session.saveForPane(id, side, p[side]!);
      if (mode === 'dual-preview' && !p[pane] && p.shared)
        opts.session.seedPaneFromSharedPosition(id, pane);
      if (painted)
        opts.apply.current?.(id, pane, p);
      return true;
    };
    if (apply(cache.restore(path, tab.content, layouts(mode), false), false))
      return;
    // Yield the initial paint; re-check intent and identity on the second frame.
    const frame = () => pending.set(pane, requestAnimationFrame(() => {
      pending.delete(pane);
      const now = useEditorStore.getState(), current = now.tabs.find(t => t.id === id);
      if (tag !== generation || activeId(now, pane) !== id || now.viewMode !== mode || now.pendingReveal?.tabId === id
        || current?.filePath !== path || current.content !== tab.content)
        return;
      apply(cache.restore(path, tab.content, layouts(mode)), true);
    }));
    pending.set(pane, requestAnimationFrame(frame));
  };
  const seed = (s: State) => { restore(s, s.activeTabId, 'left'); if (s.viewMode === 'dual-preview')
    restore(s, activeId(s, 'right'), 'right'); };
  const unsub = useEditorStore.subscribe((s, prev) => {
    const switched = s.activeTabId !== prev.activeTabId || activeId(s, 'right') !== activeId(prev, 'right') || s.viewMode !== prev.viewMode;
    const pathOf = (state: State, surface: Surface) => state.tabs.find(t => t.id === activeId(state, surface))?.filePath;
    // Never compare every old tab against every new tab on a keystroke.
    const renamed = !switched && s.tabs !== prev.tabs && (pathOf(s, 'left') !== pathOf(prev, 'left')
      || (s.viewMode === 'dual-preview' && pathOf(s, 'right') !== pathOf(prev, 'right')));
    if (s.pendingReveal && s.pendingReveal !== prev.pendingReveal)
      cancel();
    if (!switched && !renamed)
      return;
    cancel();
    flush(prev);
    for (const [surface, owner] of intents)
      if (activeId(s, surface) !== owner.id || prev.viewMode !== s.viewMode || renamed) intents.delete(surface);
    seed(s);
  });
  seed(useEditorStore.getState());
  for (const e of ['wheel', 'pointerdown', 'touchstart', 'keydown', 'input', 'guanmo:reading-navigation'])
    document.addEventListener(e, mark, true);
  document.addEventListener('scroll', movement, true);
  for (const e of ['pointerup', 'pointercancel', 'touchend', 'touchcancel', 'blur']) window.addEventListener(e, release, true);
  window.addEventListener('beforeunload', onBoundary);
  window.addEventListener('guanmo:before-native-close', onNativeClose);
  window.addEventListener('guanmo:file-renamed', onRename);
  document.addEventListener('visibilitychange', onVisibility);
  return () => {
    unsub();
    cancel();
    onBoundary();
    intents.clear();
    for (const e of ['wheel', 'pointerdown', 'touchstart', 'keydown', 'input', 'guanmo:reading-navigation'])
      document.removeEventListener(e, mark, true);
    document.removeEventListener('scroll', movement, true);
    for (const e of ['pointerup', 'pointercancel', 'touchend', 'touchcancel', 'blur']) window.removeEventListener(e, release, true);
    window.removeEventListener('beforeunload', onBoundary);
    window.removeEventListener('guanmo:before-native-close', onNativeClose);
    window.removeEventListener('guanmo:file-renamed', onRename);
    document.removeEventListener('visibilitychange', onVisibility);
  };
}
