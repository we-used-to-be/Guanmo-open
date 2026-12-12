// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { chunkMarkdown } from '@/services/rag/chunker'
import { canSkipDocumentIndex, canSkipDocumentIndexMetadata, reconcileDocumentChunks } from '@/services/rag/reconciler'
import {
  bucketControl, changes, clock, deltaMarkdown, indexed, model, modes, nextVersion, sizedMarkdown,
} from './fixtures/ingestCases'

describe('offline ingest baseline', () => {
  it('uses exact encoded sizes and UTF-16 units at the automatic boundary', () => {
    for (const kib of [4, 32, 256, 1024]) {
      const text = sizedMarkdown(kib * 1024)
      expect(Buffer.byteLength(text)).toBe(kib * 1024)
      expect(Buffer.from(text).toString()).toBe(text)
    }
    for (const n of [99999, 100000]) expect(sizedMarkdown(n, 'utf16').length).toBe(n)
  })

  it('distinguishes an unchanged document from model, hash and title changes', async () => {
    const doc = await indexed(sizedMarkdown(4096))
    const hash = doc.contentHash!
    for (const target of modes) {
      const compatible = target === null || target === model
      const meta = { ...doc, totalChunks: doc.chunks.length, embeddedChunks: doc.chunks.length,
        compatibleChunks: compatible ? doc.chunks.length : 0 }
      expect(canSkipDocumentIndex(doc, hash, target)).toBe(compatible)
      expect(canSkipDocumentIndexMetadata(meta, hash, target)).toBe(compatible)
      expect(canSkipDocumentIndex(doc, hash, target, 'other.md')).toBe(false)
      expect(canSkipDocumentIndexMetadata(meta, 'changed', target)).toBe(false)
    }
    doc.chunks[0].embeddingInputHash = ''
    expect(canSkipDocumentIndex(doc, hash, model)).toBe(false)
  })

  for (const n of [100, 1000]) {
    it.each(changes)(`${n} blocks: %s preserves all fields across model modes`, async change => {
      vi.spyOn(Date, 'now').mockReturnValue(clock)
      const [before, after] = deltaMarkdown(n, change)
      const original = await indexed(before)
      const next = await nextVersion(original, after)
      const parsed = chunkMarkdown(after, original.id)
      expect(original.chunks).toHaveLength(n)
      expect(parsed).toHaveLength(change === 'clear' ? 0 : n + (
        change === 'delete-first' ? -1 : change === 'insert-first' || change === 'repeat' ? 1 : 0
      ))
      if (change === 'edit') {
        expect(parsed[0].content).toBe('$$\r\nx_{0}^2\r\n$$')
        expect(parsed[7].content).toContain('```ts\r\n')
        expect(parsed[1].content).toContain('🧪')
      }
      for (const target of modes) {
        const reference = await reconcileDocumentChunks(original, next, parsed, target)
        const candidate = await bucketControl(original, next, parsed, target)
        expect(candidate).toStrictEqual(reference)
        const chunks = candidate.document.chunks
        expect(new Set(chunks.map(c => c.id)).size).toBe(parsed.length)
        const expectedQueue = change !== 'clear' && (
          target === 'fixture-b' || change === 'edit' || change === 'insert-first' || change === 'repeat'
          || (change === 'retitle' && target === model)
        )
        expect(chunks.some(c => !c.embedding)).toBe(expectedQueue)
        if (change === 'edit') {
          expect(candidate.stats).toEqual({ total: n, added: 1, deleted: 1,
            reused: target !== null && target !== model ? 0 : n - 1,
            reembedded: target === null ? 0 : target === model ? 1 : n })
          expect(chunks[n / 2].id).toBe(`${original.id}-chunk-${n}`)
        }
        if (change === 'retitle' && target === model) expect(candidate.stats.reembedded).toBe(1)
        if (change === 'clear') expect(candidate.stats.deleted).toBe(n)
      }
    }, 20000)
  }

  it('does not reuse a vector with a stale input hash or preprocess version', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(clock)
    const doc = await indexed('a\n\nb')
    doc.chunks[0].embeddingInputHash = 'stale'
    doc.chunks[1].embeddingPreprocessVersion = 'old'
    const next = await nextVersion(doc, doc.content)
    const parsed = chunkMarkdown(next.content, doc.id)
    const result = await bucketControl(doc, next, parsed, model)
    expect(result).toStrictEqual(await reconcileDocumentChunks(doc, next, parsed, model))
    expect(result.stats).toMatchObject({ reused: 0, reembedded: 2, added: 0, deleted: 0 })
  })

  it('uses stable ties and never matches different text by content hash alone', async () => {
    const doc = await indexed('same')
    const next = await nextVersion(doc, 'new\n\nsame')
    const parsed = chunkMarkdown(next.content, doc.id)
    const old = doc.chunks[0]
    doc.chunks = [old, { ...old, index: 2, id: 'later' }]
    parsed[0].contentHash = old.contentHash
    const result = await bucketControl(doc, next, parsed, null)
    expect(result.document.chunks.map(c => c.id)).toEqual([`${doc.id}-chunk-1`, old.id])
  })
})
