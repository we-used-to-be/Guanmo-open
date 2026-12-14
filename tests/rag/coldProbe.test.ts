// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { summarize } from '../../scripts/rag-ingest-profile'
import { edgeCases, edgeDatabase } from './fixtures/coldProbeCases'
import { indexed, model, sizedMarkdown } from './fixtures/ingestCases'
import { loadDocumentIndexMetadata } from '@/services/database/persistence'
import { canSkipDocumentIndexMetadata } from '@/services/rag/reconciler'
import { ingestDocument } from '@/services/rag/pipeline'
import { vectorStore } from '@/services/rag/vectorStore'

const { invoke, select, execute } = vi.hoisted(() => ({
  invoke: vi.fn(), select: vi.fn(), execute: vi.fn(),
}))
vi.mock('@tauri-apps/api/core', () => ({ invoke }))
vi.mock('@/services/ai/aiClient', () => ({ getEmbeddingConfig: () => ({ embeddingModel: 'fixture-a' }) }))
vi.mock('@/services/database/db', () => ({
  isDatabaseReady: () => true, getDatabase: () => ({ select, execute }),
}))

let db: ReturnType<typeof edgeDatabase>
beforeEach(() => {
  vi.clearAllMocks()
  db = edgeDatabase()
  select.mockImplementation(async (sql: string, params: string[] = []) => {
    expect(sql.trim()).toMatch(/^SELECT\b/i)
    return db.prepare(sql).all(Object.fromEntries(params.map((value, i) => ['$' + (i + 1), value])))
  })
})

afterEach(() => {
  vi.restoreAllMocks()
  db.close()
})

describe('offline control: real TS metadata reads, not Rust or IPC', () => {
  it.each(edgeCases())('$name', async ({ request, expected }) => {
    const { filePath, contentHash, title, embeddingModel, preprocessVersion } = request
    const row = await loadDocumentIndexMetadata(filePath, embeddingModel, preprocessVersion)
    const unchanged = canSkipDocumentIndexMetadata(row, contentHash, embeddingModel, title)
    if (expected === 'rag_probe_ambiguous_path') {
      // Legacy takes the first alias. It must never be the fallback for native ambiguity.
      expect(['alias', 'duplicate']).toContain(row?.id)
      expect(unchanged).toBe(true)
    } else {
      expect(row?.id).toBe(expected.documentId)
      expect(unchanged).toBe(expected.unchanged)
      expect({
        totalChunks: row?.totalChunks ?? 0, embeddedChunks: row?.embeddedChunks ?? 0,
        compatibleChunks: row?.compatibleChunks ?? 0,
      }).toEqual(expected.counts)
    }
    expect(select).toHaveBeenCalledTimes(row ? 2 : 1)
    expect(invoke).not.toHaveBeenCalled()
    expect(execute).not.toHaveBeenCalled()
  })

  it('keeps the hot ingest branch in memory without SQL, probe or native writes', async () => {
    const doc = await indexed(sizedMarkdown(4096))
    expect(doc.chunks[0].embeddingModel).toBe(model)
    const lookup = vi.spyOn(vectorStore, 'findByFilePath').mockReturnValue(doc)
    const result = await ingestDocument(doc.filePath, doc.title, doc.content)
    expect(lookup).toHaveBeenCalledOnce()
    expect(result).toMatchObject({ unchanged: true, stats: { total: doc.chunks.length, reused: doc.chunks.length } })
    expect(select).not.toHaveBeenCalled()
    expect(execute).not.toHaveBeenCalled()
    expect(invoke).not.toHaveBeenCalled()
  })
})

describe('profile statistics', () => {
  it('excludes first and warmups and ignores array.map indices in single, paired and cold runs', () => {
    const raw = (n: number, base: number) => [999, 888, 777, ...Array.from({ length: n }, (_, i) => base + n - i)]
    const first = raw(10, 0)
    const single = [first].map(summarize)
    expect(single[0]).toMatchObject({ firstMs: 999, warmupMs: [888, 777], medianMs: 5.5, p95Ms: 10, maxMs: 10 })
    const paired = [first, raw(10, 20)].map(summarize)
    expect(paired[0]).toEqual(single[0])
    expect(paired[1]).toMatchObject({ medianMs: 25.5, p95Ms: 30, maxMs: 30 })
    const cold = summarize(raw(40, 0))
    expect(cold.samplesMs).toHaveLength(40)
    expect(cold).toMatchObject({ medianMs: 20.5, p95Ms: 38, maxMs: 40 })
    expect(() => summarize([1, 2, 3, Number.NaN])).toThrow()
  })
})
