import { describe, it, expect, vi } from 'vitest';
import { FileReadingHistory, FILE_READING_KEY as key, READING_TTL } from '@/services/fileReadingHistory';
const layouts = { sharedEditor: 'e500', sharedPreview: 'p500', left: 'l500', right: 'r500' };
const doc = Array.from({ length: 200 }, (_, i) => 'paragraph ' + i).join('\n');
function fixture() {
  const db = new Map<string, string>(), io = { getItem: vi.fn((k: string) => db.get(k) ?? null), setItem: vi.fn((k: string, v: string) => { db.set(k, v); }) };
  let now = Date.UTC(2026, 0, 1);
  const fresh = () => new FileReadingHistory(() => io, () => now);
  return { io, db, fresh, time: (ms: number) => { now += ms; } };
}
function save(h: FileReadingHistory, path = 'C:/test/A.md', line = 80) {
  h.capture(path, doc, 'shared', { topLine: line, previewScrollTop: line * 10, cursor: 12 }, 'p500');
}
describe('bounded desktop file-reading history', () => {
  it('reads only on demand and merges untouched A before the first write of B', () => {
    const f = fixture(), a = f.fresh();
    save(a);
    a.capture('C:/test/A.md', doc, 'left', { topLine: 30, previewScrollTop: 300 }, 'l500');
    a.capture('C:/test/A.md', doc, 'right', { topLine: 60, previewScrollTop: 600 }, 'r500');
    expect(f.io.getItem).not.toHaveBeenCalled();
    a.flush();
    const originalA = JSON.parse(f.db.get(key)!).files[0];
    const b = f.fresh();
    save(b, 'C:/test/B.md');
    expect(b.restore('C:/test/B.md', doc, layouts, false).shared?.topLine).toBe(80);
    b.flush();
    expect(JSON.parse(f.db.get(key)!).files.find((entry: { path: string }) => entry.path === 'c:/test/a.md')).toEqual(originalA);
    const c = f.fresh();
    expect(c.restore('c:\\test\\A.MD', doc, layouts).shared?.topLine).toBe(80);
    expect(c.restore('D:/test/A.md', doc, layouts)).toEqual({});
    expect(c.restore('C:/test/B.md', doc, layouts).shared?.topLine).toBe(80);
    expect(f.io.getItem).toHaveBeenCalledTimes(3);
  });
  it('does not write after idempotent capture or a passive revisit; real return to top wins', () => {
    const f = fixture(), a = f.fresh();
    save(a);
    a.flush();
    save(a);
    a.flush();
    f.time(86400000);
    a.restore('C:/test/A.md', doc, layouts);
    a.flush();
    expect(f.io.setItem).toHaveBeenCalledTimes(1);
    save(a, undefined, 1);
    a.flush();
    expect(f.fresh().restore('C:/test/A.md', doc, layouts).shared?.topLine).toBe(1);
  });
  it('drops pixels on reflow, finds a unique shifted line, rejects another file or ambiguous line', () => {
    const f = fixture(), a = f.fresh();
    save(a);
    a.flush();
    const c = f.fresh(), p = 'C:/test/A.md';
    expect(c.restore(p, doc, { ...layouts, sharedPreview: 'p700' }).shared).toEqual({ topLine: 80, cursor: 12 });
    expect(c.restore(p, 'added\n' + doc, layouts).shared).toEqual({ topLine: 81 });
    expect(c.restore(p, 'another article', layouts)).toEqual({});
    expect(c.restore(p, doc + '\nparagraph 79', layouts)).toEqual({});
  });
  it('counts files not scopes; LRU evicts the oldest and TTL never revives it', () => {
    const f = fixture(), a = f.fresh();
    for (let i = 0; i <= 100; i++) {
      save(a, 'C:/t/' + i + '.md');
      a.capture('C:/t/' + i + '.md', doc, 'right', { topLine: 3 }, 'r500');
      a.flush();
      f.time(1);
    }
    expect(JSON.parse(f.db.get(key)!).files).toHaveLength(100);
    expect(a.restore('C:/t/0.md', doc, layouts)).toEqual({});
    expect(a.restore('C:/t/100.md', doc, layouts).right?.topLine).toBe(3);
    f.time(READING_TTL - 2);
    expect(a.restore('C:/t/100.md', doc, layouts).shared).toBeTruthy();
    f.time(1);
    expect(a.restore('C:/t/100.md', doc, layouts)).toEqual({});
  });
  it('does not infer file history from legacy tab-only positions', () => {
    const f = fixture();
    const legacy = JSON.stringify({ state: { readingPositions: { 'old-tab': { topLine: 80 } } } });
    f.db.set('guanmo-editor', legacy);
    expect(f.fresh().restore('C:/test/A.md', doc, layouts)).toEqual({});
    expect(f.db.get('guanmo-editor')).toBe(legacy);
    expect(f.io.setItem).not.toHaveBeenCalled();
    expect(f.io.getItem).toHaveBeenCalledTimes(1);
    expect(f.io.getItem).toHaveBeenCalledWith(key);
  });
  it('filters expired records on load and removes them on the next merge', () => {
    const f = fixture(), original = f.fresh();
    save(original);
    expect(original.flush()).toBe(true);
    const expiredRaw = f.db.get(key);
    f.time(READING_TTL);
    const next = f.fresh();
    expect(next.restore('C:/test/A.md', doc, layouts)).toEqual({});
    expect(f.db.get(key)).toBe(expiredRaw);
    save(next, 'C:/test/B.md', 42);
    expect(next.flush()).toBe(true);
    expect(JSON.parse(f.db.get(key)!).files.map((entry: { path: string }) => entry.path)).toEqual(['c:/test/b.md']);
  });
  it('renames only into an unused key and leaves another file in place', () => {
    const f = fixture(), a = f.fresh();
    save(a);
    a.flush();
    a.rename('C:/test/A.md', 'C:/test/C.md');
    save(a, 'C:/test/B.md', 20);
    a.rename('C:/test/C.md', 'C:/test/B.md');
    a.flush();
    const c = f.fresh();
    expect(c.restore('C:/test/A.md', doc, layouts)).toEqual({});
    expect(c.restore('C:/test/C.md', doc, layouts).shared?.topLine).toBe(80);
    expect(c.restore('C:/test/B.md', doc, layouts).shared?.topLine).toBe(20);
  });
  it.each(['{', '{"version":2,"files":[]}', 'x'.repeat(2000001)])('protects malformed or future envelope %#', raw => {
    const f = fixture();
    f.db.set(key, raw);
    const a = f.fresh();
    save(a);
    expect(a.flush()).toBe(false);
    expect(f.db.get(key)).toBe(raw);
    expect(f.io.setItem).not.toHaveBeenCalled();
  });
  it('skips a malformed entry without losing a valid file during the next merge', () => {
    const f = fixture(), original = f.fresh();
    save(original); expect(original.flush()).toBe(true);
    const data = JSON.parse(f.db.get(key)!);
    data.files.push({ path: 'C:/test/bad.md', at: 'invalid', slots: {} });
    f.db.set(key, JSON.stringify(data));
    const reopened = f.fresh();
    expect(reopened.restore('C:/test/A.md', doc, layouts).shared?.topLine).toBe(80);
    save(reopened, 'C:/test/B.md', 42);
    expect(reopened.flush()).toBe(true);
    const next = f.fresh();
    expect(next.restore('C:/test/A.md', doc, layouts).shared?.topLine).toBe(80);
    expect(next.restore('C:/test/B.md', doc, layouts).shared?.topLine).toBe(42);
    expect(next.restore('C:/test/bad.md', doc, layouts)).toEqual({});
  });
  it('stops retrying after two consecutive storage write failures', () => {
    const f = fixture(), a = f.fresh();
    f.io.setItem.mockImplementation(() => { throw Error('quota'); });
    save(a);
    expect(a.flush()).toBe(false);
    expect(a.flush()).toBe(false);
    expect(a.flush()).toBe(false);
    expect(f.io.setItem).toHaveBeenCalledTimes(2);
  });
  it('does not overwrite on getItem failure; on write failure keeps dirty state for bounded retry', () => {
    const f = fixture(), a = f.fresh();
    f.io.getItem.mockImplementationOnce(() => { throw Error('security'); });
    save(a);
    expect(a.flush()).toBe(false);
    expect(f.io.setItem).not.toHaveBeenCalled();
    const b = f.fresh();
    f.io.setItem.mockImplementationOnce(() => { throw Error('quota'); });
    save(b);
    expect(b.flush()).toBe(false);
    expect(b.flush()).toBe(true);
    expect(f.fresh().restore('C:/test/A.md', doc, layouts).shared?.topLine).toBe(80);
  });
});
