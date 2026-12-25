import type { AiConfig } from '../ai/types'
import { createExactContentHash } from '../rag/contentHash'
import { readReviewMarkProof, type ReviewMaterial as CollectedMaterial } from './collector'
import { origins, type Evidence, type ReviewMaterial } from './context'
import { documentLinks } from './documentLinks'

// Opaque in-memory credential binding: never inspect or hash a secret.
let sequence = 0
const bindings = new WeakMap<object, number>()
function bindingId(object: object) {
  if (!bindings.has(object)) bindings.set(object, ++sequence)
  return bindings.get(object)!
}
export function reviewCacheRecipient(config: AiConfig, webBinding?: object) {
  return [config.provider, config.protocol, config.baseUrl, config.chatModel, config.topP,
    webBinding ? 'binding:' + bindingId(webBinding) :
      Number.isSafeInteger(config.credentialVersion) ? 'revision:' + config.credentialVersion : 'binding:' + bindingId(config)] as const
}
export interface ReviewSummaryReuse {
  cache: ReviewSummaryCache
  recipient: ReturnType<typeof reviewCacheRecipient>
}

// Disable reuse if exact hashing is unavailable. All material is memory only.
async function exactKey(parts: unknown): Promise<string | undefined> {
  try { return await createExactContentHash(JSON.stringify(parts)) } catch { return undefined }
}
export function reviewSelectionDigest(materials: readonly ReviewMaterial[], reuse: ReviewSummaryReuse,
  date: string, window: number, maxOutput?: number, modelWindow?: number) {
  // A whole-selection gate ensures source numbers from one selection can never
  // be reused in a different selection, even when their visible words overlap.
  return exactKey(['review-extract-v1', reuse.recipient, date, modelWindow, window, maxOutput,
    materials.map(m => [m.id, m.kind, m.text, m.title, m.documentGroup, m.sourceLabel, m.createdAt,
      m.sessionId, m.sourceMessageId, m.parentMessageId, m.speaker, documentLinks([m]),
      (m.kind === 'annotation' || m.kind === 'highlight') ? readReviewMarkProof(m as CollectedMaterial) : null])])
}
export function reviewBatchDigest(scope: string, request: unknown, sourceMap: unknown, output: number) {
  // Exact prompt + frozen request data includes mode, version, target and merge strategy.
  return exactKey([scope, request, sourceMap, output])
}

interface Snapshot { key: string; source: string; kind: string; text: string; sources: string[]; credit: number }
type Entry = { snapshots: Snapshot[]; bytes: number; expires: number }
export class ReviewSummaryCache {
  private readonly entries = new Map<string, Entry>()
  private bytes = 0
  private generation = 0
  private timer?: ReturnType<typeof setTimeout>
  constructor(private readonly ttlMs = 15*60_000, private readonly maxBytes = 4*1024*1024, private readonly maxEntries = 128) {}
  begin() { return ++this.generation }
  isCurrent(lease: number) { return lease === this.generation }
  clear() {
    ++this.generation
    this.entries.clear()
    this.bytes = 0
    clearTimeout(this.timer)
    this.timer = undefined
  }
  private remove(key: string) {
    const previous = this.entries.get(key)
    if (previous) this.bytes -= previous.bytes
    this.entries.delete(key)
  }
  private prune(now: number) {
    for (const [key, entry] of this.entries) if (entry.expires <= now) this.remove(key)
  }
  private schedule() {
    clearTimeout(this.timer)
    this.timer = undefined
    if (!this.entries.size) return
    const next = Math.min(...Array.from(this.entries.values(), entry => entry.expires))
    this.timer = setTimeout(() => { this.prune(Date.now()); this.schedule() }, Math.max(1, next-Date.now()))
  }
  get(lease: number, key: string) {
    if (!this.isCurrent(lease)) return
    const found = this.entries.get(key)
    if (!found) return
    if (found.expires <= Date.now()) { this.remove(key); return }
    this.entries.delete(key)
    this.entries.set(key, found)
    return found.snapshots.map(({sources, credit, ...snapshot}) => ({
      row: {...snapshot, [origins]: [...sources]} satisfies Evidence, credit,
    }))
  }
  put(lease: number, key: string, rows: Evidence[], credits: WeakMap<Evidence, number>) {
    if (!this.isCurrent(lease)) return
    const snapshots = rows.map(row => ({key:row.key, source:row.source, kind:row.kind, text:row.text,
      sources:[...(row[origins] ?? [row.source])], credit:credits.get(row) ?? 0}))
    // UTF-16 bytes + conservative per-object and nested-ID overhead.
    const bytes = 192 + 2*key.length + snapshots.reduce((n,s) => n+192+
      2*(s.key.length+s.source.length+s.kind.length+s.text.length)+s.sources.reduce((m,id)=>m+32+2*id.length,0),0)
    if (bytes > this.maxBytes || this.maxEntries < 1) return
    const now=Date.now()
    this.prune(now)
    this.remove(key)
    this.entries.set(key, {snapshots, bytes, expires:now+this.ttlMs})
    this.bytes+=bytes
    while (this.bytes>this.maxBytes || this.entries.size>this.maxEntries) {
      const oldest=this.entries.keys().next()
      if (oldest.done) break
      this.remove(oldest.value)
    }
    this.schedule()
  }
}
export const sessionReviewSummaryCache = new ReviewSummaryCache()
