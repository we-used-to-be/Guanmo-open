import { normalizeFilePath } from './pathIdentity';
import type { ReadingPosition, RuntimeFileLayoutKeys } from './editorSession';
export const FILE_READING_KEY = 'guanmo-file-reading-positions-v1';
export const READING_TTL = 30 * 86400000;
export const READING_WRITE_INTERVAL = 60000;
const LIMIT = 100;
const MAX_JSON = 2000000;
const scopes = ['shared', 'left', 'right'] as const;
export type FilePositionScope = typeof scopes[number];
type Anchor = {
  line: string;
  before: string;
  after: string;
};
type Slot = {
  content: string;
  layout: string;
  anchor?: Anchor;
  value: ReadingPosition;
};
type Slots = Partial<Record<FilePositionScope, Slot>>;
type Entry = {
  path: string;
  at: number;
  slots: Slots;
};
type Layouts = RuntimeFileLayoutKeys;
type StoragePort = Pick<Storage, 'getItem' | 'setItem'>;
function obj(v: unknown): v is Record<string, unknown> { return !!v && typeof v === 'object' && !Array.isArray(v); }
function coord(v: unknown): v is number { return typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= Number.MAX_SAFE_INTEGER; }
function small(v: unknown, n: number): v is string { return typeof v === 'string' && v.length <= n; }
function range(v: unknown): v is {
  anchor: number;
  head: number;
} {
  return obj(v) && coord(v.anchor) && Number.isInteger(v.anchor) && coord(v.head) && Number.isInteger(v.head);
}
function pickPosition(v: unknown): ReadingPosition | undefined {
  if (!obj(v))
    return;
  const p: ReadingPosition = {};
  for (const k of ['editorScrollTop', 'previewScrollTop', 'previewLineOffset'] as const)
    if (coord(v[k]))
      p[k] = v[k];
  if (coord(v.topLine) && Number.isInteger(v.topLine) && v.topLine >= 1)
    p.topLine = v.topLine;
  if (coord(v.cursor) && Number.isInteger(v.cursor))
    p.cursor = v.cursor;
  if (range(v.selection))
    p.selection = { anchor: v.selection.anchor, head: v.selection.head };
  if (Array.isArray(v.ranges) && v.ranges.length > 0 && v.ranges.length <= 16 && v.ranges.every(range)
    && coord(v.mainIndex) && Number.isInteger(v.mainIndex) && v.mainIndex < v.ranges.length) {
    p.ranges = v.ranges.map(({ anchor, head }) => ({ anchor, head }));
    p.mainIndex = v.mainIndex;
  }
  return p.topLine !== undefined || p.editorScrollTop !== undefined || p.previewScrollTop !== undefined ? p : undefined;
}
function key(path: string | null | undefined) {
  const k = normalizeFilePath(path);
  return k.length <= 2048 && k.endsWith('.md') ? k : '';
}
function decode(v: unknown): Entry | undefined {
  if (!obj(v) || !small(v.path, 2048) || !key(v.path) || !coord(v.at) || !obj(v.slots))
    return;
  const slots: Slots = {};
  for (const s of scopes) {
    const x = v.slots[s];
    if (!obj(x) || !small(x.layout, 512) || !small(x.content, 80))
      continue;
    const value = pickPosition(x.value);
    if (!value)
      continue;
    const a = x.anchor;
    const anchor = obj(a) && small(a.line, 80) && small(a.before, 80) && small(a.after, 80)
      ? { line: a.line, before: a.before, after: a.after } : undefined;
    slots[s] = { content: x.content, layout: x.layout, anchor, value };
  }
  if (Object.keys(slots).length)
    return { path: key(v.path), at: v.at, slots };
}
function digest(s: string) {
  let a = 0x811c9dc5, b = 5381;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    a = Math.imul(a ^ c, 16777619);
    b = Math.imul(b, 33) ^ c;
  }
  return [s.length, (a >>> 0).toString(36), (b >>> 0).toString(36)].join('.');
}
type Revision = {
  text: string;
  id: string;
  lines: string[];
};
function anchorAt(lines: string[], i: number): Anchor | undefined {
  const line = lines[i]?.trim();
  if (!line)
    return;
  return { line: digest(line), before: digest(lines[i - 1]?.trim() ?? ''), after: digest(lines[i + 1]?.trim() ?? '') };
}
function relocated(slot: Slot, rev: Revision): ReadingPosition | undefined {
  if (!slot.anchor || !slot.value.topLine)
    return;
  const n = slot.value.topLine - 1;
  let match = -1;
  for (let i = Math.max(0, n - 160); i <= Math.min(rev.lines.length - 1, n + 160); i++) {
    const a = anchorAt(rev.lines, i);
    if (a?.line !== slot.anchor.line)
      continue;
    // A repeated line isn't a safe anchor; an absent/blank neighbour isn't corroboration.
    if (match >= 0)
      return;
    match = i;
  }
  if (match < 0)
    return;
  const a = anchorAt(rev.lines, match)!;
  if (!(rev.lines[match - 1]?.trim() && a.before === slot.anchor.before)
    && !(rev.lines[match + 1]?.trim() && a.after === slot.anchor.after))
    return;
  return { topLine: match + 1 };
}
export class FileReadingHistory {
  private entries = new Map<string, Entry>();
  private patches = new Map<string, Entry>();
  private revisions: Revision[] = [];
  private state: 'new' | 'ready' | 'protected' = 'new';
  private failures = 0;
  private needsPrune = false;
  constructor(private storage: () => StoragePort, private now: () => number = () => Date.now()) { }
  private revision(text: string) {
    const prev = this.revisions.find(v => v.text === text);
    if (prev)
      return prev;
    const rev = { text, id: digest(text), lines: text.split(/\r\n?|\n/) };
    this.revisions = [rev, ...this.revisions.slice(0, 1)];
    return rev;
  }
  private live(e?: Entry) { return e && this.now() - e.at < READING_TTL && e.at <= this.now() + 86400000 ? e : undefined; }
  private trim() {
    if (this.entries.size > LIMIT) {
      const sorted = [...this.entries.values()].sort((a, b) => b.at - a.at || (a.path < b.path ? -1 : 1));
      for (const e of sorted.slice(LIMIT))
        this.entries.delete(e.path);
      this.needsPrune = true;
    }
  }
  private load() {
    if (this.state !== 'new')
      return;
    try {
      const raw = this.storage().getItem(FILE_READING_KEY);
      if (raw !== null) {
        if (raw.length > MAX_JSON)
          throw Error();
        const data: unknown = JSON.parse(raw);
        if (!obj(data) || data.version !== 1 || !Array.isArray(data.files))
          throw Error();
        for (const v of data.files) {
          const e = this.live(decode(v));
          if (e)
            this.entries.set(e.path, e);
          else
            this.needsPrune = true;
        }
      }
      this.state = 'ready';
      this.trim();
    }
    catch {
      this.state = 'protected';
    }
  }
  /** Weak local recommendations only, never return selection snapshots/position payload. */
  listRecentPaths(): Array<{ path: string; at: number }> {
    this.load();
    return [...new Map([...this.entries, ...this.patches]).values()].filter(e => this.live(e)).map(e => ({ path: e.path, at: e.at }));
  }
  capture(path: string, text: string, scope: FilePositionScope, position: ReadingPosition, layout: string) {
    const k = key(path), value = pickPosition(position);
    if (!k || !value || layout.length > 512)
      return;
    const r = this.revision(text);
    const slot = { content: r.id, layout, anchor: value.topLine ? anchorAt(r.lines, value.topLine - 1) : undefined, value };
    const prev = this.live(this.patches.get(k)), base = this.live(this.entries.get(k));
    if (JSON.stringify(prev?.slots[scope] ?? base?.slots[scope]) === JSON.stringify(slot)
      && Math.floor((prev?.at ?? base?.at ?? 0) / 86400000) === Math.floor(this.now() / 86400000))
      return;
    this.patches.set(k, { path: k, at: this.now(), slots: { ...prev?.slots, [scope]: slot } });
    if (this.patches.size > LIMIT) {
      const oldest = [...this.patches.values()].sort((a, b) => a.at - b.at || (a.path < b.path ? -1 : 1))[0];
      this.patches.delete(oldest.path);
    }
  }
  restore(path: string, text: string, layouts: Layouts, readStored = true) {
    if (readStored)
      this.load();
    const k = key(path);
    const patch = this.live(this.patches.get(k)), base = this.live(this.entries.get(k));
    const restored: Partial<Record<FilePositionScope, ReadingPosition>> = {};
    if (!patch && !base)
      return restored;
    const r = this.revision(text);
    for (const s of scopes) {
      const slot = patch?.slots[s] ?? base?.slots[s];
      if (!slot)
        continue;
      if (slot.content !== r.id) {
        const p = relocated(slot, r);
        if (p)
          restored[s] = p;
        continue;
      }
      const p = { ...slot.value }, layout = s === 'shared' ? (p.previewScrollTop !== undefined ? layouts.sharedPreview : layouts.sharedEditor) : layouts[s];
      if (!layout || layout !== slot.layout) {
        delete p.editorScrollTop;
        delete p.previewScrollTop;
        delete p.previewLineOffset;
      }
      if (pickPosition(p))
        restored[s] = p;
    }
    return restored;
  }
  rename(from: string, to: string) {
    const a = key(from), b = key(to);
    if (!a || !b || a === b)
      return;
    this.load();
    const old = this.live(this.patches.get(a)), base = this.live(this.entries.get(a));
    if (!(old || base) || this.live(this.patches.get(b)) || this.live(this.entries.get(b)))
      return;
    this.entries.delete(a);
    this.patches.delete(a);
    this.patches.set(b, { path: b, at: this.now(), slots: { ...base?.slots, ...old?.slots } });
    this.flush();
  }
  flush(): boolean {
    if (!this.patches.size && !this.needsPrune)
      return true;
    this.load(); // A first write of B must never replace unread A.
    if (this.state !== 'ready' || this.failures >= 2)
      return false;
    const merged = new Map(this.entries);
    let changed = this.needsPrune;
    for (const [k, p] of this.patches)
      if (this.live(p)) {
        const previous = this.live(merged.get(k)), slots = { ...previous?.slots, ...p.slots };
        if (!previous || Math.floor(previous.at / 86400000) !== Math.floor(p.at / 86400000)
          || JSON.stringify(slots) !== JSON.stringify(previous.slots)) {
          merged.set(k, { ...p, slots });
          changed = true;
        }
      }
    if (!changed) {
      this.patches.clear();
      return true;
    }
    const files = [...merged.values()].filter(e => this.live(e)).sort((a, b) => b.at - a.at || (a.path < b.path ? -1 : 1)).slice(0, LIMIT);
    try {
      const raw = JSON.stringify({ version: 1, files });
      if (raw.length > MAX_JSON)
        throw Error();
      this.storage().setItem(FILE_READING_KEY, raw);
      this.entries = new Map(files.map(e => [e.path, e]));
      this.patches.clear();
      this.needsPrune = false;
      this.failures = 0;
      return true;
    }
    catch {
      this.failures++;
      return false;
    }
  }
}
