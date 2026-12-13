/**
 * Node-only screen, never desktop telemetry. Reproduce with scripts/run-rag-ingest-profile.mjs.
 * W (manual): seed 20261212, temp 10 folders × (20 unique 4 KiB .md + 180 ignored entries,
 * including .git/node_modules); fresh / identical / replace each 10th; repeat ready / initializing /
 * keyword fallback. Record scan, read, prepare, commit, refresh, queue drain separately.
 * M (manual): W + isolated v3 intake 7/8/513, fake vectors, disconnect and cancel; in parallel
 * edit a separate L document for 60 s, >=100 inputs, scroll and switch tabs. Same Windows Release
 * settings, ABBA >=10/arm. Trace input→paint, frame intervals, CPU, lock wait, memory and retries.
 * Neither W/M nor automatic scheduling, native writes, IPC or index visibility run here.
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { cpus, release } from 'node:os'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { normalizeFilePath } from '@/services/pathIdentity'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { edgeCases, edgeDatabase } from '../tests/rag/fixtures/coldProbeCases'
import { DB_SCHEMA } from '@/services/database/schema'
import { loadDocumentByFilePath, loadDocumentIndexMetadata } from '@/services/database/persistence'
import { chunkMarkdown } from '@/services/rag/chunker'
import { createExactContentHash } from '@/services/rag/contentHash'
import { EMBEDDING_PREPROCESS_VERSION } from '@/services/rag/embeddingInput'
import { canSkipDocumentIndex, canSkipDocumentIndexMetadata, reconcileDocumentChunks } from '@/services/rag/reconciler'
import type { Document } from '@/services/rag/types'
import {
  bucketControl, clock, deltaMarkdown, indexed, modes, nextVersion, seed, sizedMarkdown,
} from '../tests/rag/fixtures/ingestCases'

const warmups = 2
const timed = 10
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value))
const digest = (input: string) => createHash('sha256').update(input).digest('hex')

export function summarize(rawMs: number[]) {
  const [firstMs, ...samplesMs] = rawMs
  const sorted = samplesMs.slice(warmups).sort((a, b) => a - b)
  const size = sorted.length
  assert.ok(size > 0 && sorted.every(Number.isFinite), 'Invalid profile samples')
  return {
    firstMs, warmupMs: samplesMs.slice(0, warmups), samplesMs: samplesMs.slice(warmups),
    medianMs: (sorted[Math.floor((size - 1) / 2)] + sorted[Math.floor(size / 2)]) / 2,
    p95Ms: sorted[Math.ceil(0.95 * size) - 1], maxMs: sorted[size - 1],
  }
}

// Alternate the paired arms (including two warmups each), keep setup and assertions outside timings.
async function measureStages(...stages: (() => unknown)[]) {
  const samples = stages.map((): number[] => [])
  for (let i = 0; i < 1 + warmups + timed; i++) {
    const order = [...stages.keys()]
    if (i % 2) order.reverse()
    for (const index of order) {
      const start = performance.now()
      const result = stages[index]()
      if (result instanceof Promise) await result
      samples[index].push(performance.now() - start)
    }
  }
  return samples.map(summarize)
}

async function measure(fn: () => unknown) {
  return (await measureStages(fn))[0]
}

// Only this runner redirects persistence.ts's db import here. No connection to a Tauri app.
let db: DatabaseSync | undefined
type Select = { sql: string; params: SQLInputValue[]; rows: Record<string, unknown>[] }
let trace: Select[] | undefined
export const isDatabaseReady = () => !!db
export const getDatabase = () => ({
  async select(sql: string, params: SQLInputValue[] = []) {
    if (!db || !/^\s*SELECT\b/i.test(sql)) throw new Error('Unexpected operation')
    const bindings = Object.fromEntries(params.map((p, i) => [`$${i + 1}`, p]))
    const rows = db.prepare(sql).all(bindings)
    trace?.push({ sql, params, rows })
    return rows
  },
})

function seedDatabase(doc: Document, count: number, peer = false) {
  const temp = new DatabaseSync(':memory:')
  db = temp
  temp.exec(DB_SCHEMA)
  const insert = temp.prepare('INSERT INTO documents(id,file_path,title,content,content_hash,last_modified,created_at) VALUES(?,?,?,?,?,?,?)')
  // Extra rows represent unrelated metadata; no unrelated vectors or bodies needed.
  for (let i = 1; i < count; i++) {
    if (peer && i === 1) {
      insert.run('peer', 'X:/fixture/peer.md', 'peer.md', '', digest(''), clock, clock)
      continue
    }
    insert.run(`doc-${i}`, `X:/fixture/${i}.md`, `${i}.md`, '', digest(''), clock, clock)
  }
  insert.run(doc.id, doc.filePath, doc.title, doc.content, doc.contentHash!, doc.lastModified, clock)
  const chunk = temp.prepare(`INSERT INTO chunks
    (id,document_id,content,content_hash,chunk_index,start_line,end_line,title_path,heading,source_type,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`)
  const vector = temp.prepare('INSERT INTO embeddings(chunk_id,embedding,embedding_model,preprocess_version,input_hash) VALUES(?,?,?,?,?)')
  for (const c of doc.chunks) {
    chunk.run(c.id, doc.id, c.content, c.contentHash!, c.index, c.startLine, c.endLine,
      JSON.stringify(c.titlePath), c.heading ?? null, c.sourceType!, c.createdAt!, c.updatedAt!)
    vector.run(c.id, JSON.stringify(c.embedding), c.embeddingModel!, c.embeddingPreprocessVersion!, c.embeddingInputHash!)
  }
  temp.exec('PRAGMA query_only=ON')
}

function payload(reads: Select[], doc: Document) {
  const meta = reads.filter(r => r.sql.includes('FROM documents') && !r.sql.includes('WHERE'))
  const vectors = reads.flatMap(r => r.rows.filter(row => typeof row.embedding === 'string'))
  const oldVectorText = vectors.reduce((n, row) => n + Buffer.byteLength(String(row.embedding)), 0)
  const unrelatedMetadata = meta.reduce((n, r) => n + r.rows.reduce(
    (sum, row) => sum + (row.id === doc.id ? 0 : bytes(row)), 0), 0)
  return {
    selects: reads.length, rowsPerSelect: reads.map(r => r.rows.length),
    inputJSONBytes: reads.reduce((n, r) => n + bytes({ query: r.sql, values: r.params }), 0),
    outputJSONBytes: reads.reduce((n, r) => n + bytes(r.rows), 0),
    oldVectorText, unrelatedMetadata, oldVectorAndUnrelatedBytes: oldVectorText + unrelatedMetadata,
  }
}

// Execute the actual read helpers, not a reconstruction of the SQL. Time tracing separately.
async function readPath(doc: Document, hash: string, target: string | null) {
  const metadata = () => loadDocumentIndexMetadata(doc.filePath, target, EMBEDDING_PREPROCESS_VERSION)
  const load = () => loadDocumentByFilePath(doc.filePath)
  const coldProbe = await measure(async () => canSkipDocumentIndexMetadata(await metadata(), hash, target, doc.title))
  trace = []
  const meta = await metadata()
  assert.equal(meta?.totalChunks, doc.chunks.length)
  const skip = canSkipDocumentIndexMetadata(meta, hash, target, doc.title)
  assert.equal(skip, canSkipDocumentIndex(doc, hash, target, doc.title))
  const old = skip ? undefined : await load()
  const reads = trace
  trace = undefined
  assert.equal(reads.length, skip ? 2 : 6)
  if (!skip) assert.deepEqual(old, doc)
  const vectorRows = reads.flatMap(r => r.rows.filter(row => typeof row.embedding === 'string'))
  return {
    target, skip, coldProbe,
    coldLoadIncludingDecode: skip ? null : await measure(load),
    vectorDecodeOnly: skip ? null : await measure(() => vectorRows.map(r => JSON.parse(String(r.embedding)))),
    payload: payload(reads, doc),
  }
}

async function preparation(name: string, text: string) {
  const parse = await measure(() => chunkMarkdown(text, 'fixture'))
  return {
    name, utf8: Buffer.byteLength(text), utf16: text.length, sha256: digest(text),
    chunks: chunkMarkdown(text, 'fixture').length, parse, exactHash: await measure(() => createExactContentHash(text)),
  }
}

async function small(kib: number, count: number) {
  const doc = await indexed(sizedMarkdown(kib * 1024))
  seedDatabase(doc, count)
  const probes = []
  for (const target of modes) {
    probes.push({
      ...await readPath(doc, doc.contentHash!, target),
      hotPredicateOnly: await measure(() => canSkipDocumentIndex(doc, doc.contentHash!, target)),
    })
  }
  return { kib, count, sha256: doc.contentHash, probes }
}

async function delta(n: number, change: 'edit' | 'repeat') {
  const [before, after] = deltaMarkdown(n, change)
  const doc = await indexed(before)
  const next = await nextVersion(doc, after)
  const parsed = chunkMarkdown(after, doc.id)
  assert.equal(doc.chunks.length, n)
  seedDatabase(doc, 200)
  const cases = []
  for (const target of modes) {
    const cold = await readPath(doc, next.contentHash!, target)
    assert.equal(cold.skip, false)
    const legacy = () => reconcileDocumentChunks(doc, next, parsed, target)
    const bucket = () => bucketControl(doc, next, parsed, target)
    const [oldPair, bucketPair] = await measureStages(legacy, bucket)
    const reference = await legacy()
    const candidate = await bucket()
    // Normalize only the wall clock; Vitest additionally compares these under a frozen clock.
    for (const result of [reference, candidate]) {
      for (const c of result.document.chunks) c.updatedAt = clock
    }
    assert.deepEqual(reference, candidate)
    const enqueueEmbeddingJob = reference.document.chunks.some(c => !c.embedding)
    const write = { request: { document: reference.document, enqueueEmbeddingJob } }
    const refresh = { path: doc.filePath }
    cases.push({
      ...cold, oldPair, bucketPair, stats: reference.stats, enqueueEmbeddingJob,
      writeEncodeOnly: await measure(() => JSON.stringify(write)),
      estimatedWriteBytes: bytes(write), estimatedRefreshBytes: bytes(refresh),
      estimatedTotalBytes: cold.payload.inputJSONBytes + cold.payload.outputJSONBytes + bytes(write) + bytes(refresh),
      expectedCallsThroughRefresh: cold.payload.selects + 2,
    })
  }
  return {
    n, change, count: 200, parse: await measure(() => chunkMarkdown(after, doc.id)),
    beforeSHA256: doc.contentHash, afterSHA256: next.contentHash,
    vectorSHA256: digest(JSON.stringify(doc.chunks.map(c => c.embedding))), cases,
  }
}

function probeRequest(doc: Document) {
  return {
    filePath: doc.filePath, normalizedPath: normalizeFilePath(doc.filePath), title: doc.title,
    contentHash: doc.contentHash!, embeddingModel: 'fixture-a', preprocessVersion: EMBEDDING_PREPROCESS_VERSION,
  }
}

// No native result is fabricated: the fixed response *shape* is only used for a byte budget.
async function coldMetadata(doc: Document, count: number) {
  const request = probeRequest(doc)
  const { filePath, contentHash, title, embeddingModel, preprocessVersion } = request
  const readMetadata = async () => {
    const metadata = await loadDocumentIndexMetadata(filePath, embeddingModel, preprocessVersion)
    const unchanged = canSkipDocumentIndexMetadata(metadata, contentHash, embeddingModel, title)
    return { metadata, unchanged }
  }
  const raw: number[] = []
  const timedCold = 40
  const totalChunks = doc.chunks.length
  const counts = { totalChunks, embeddedChunks: totalChunks, compatibleChunks: totalChunks }
  for (let i = 0; i < 1 + warmups + timedCold; i++) {
    const started = performance.now()
    const { unchanged, metadata } = await readMetadata()
    raw.push(performance.now() - started)
    assert.equal(unchanged, true)
    assert.ok(metadata)
    assert.equal(metadata.id, doc.id)
    assert.equal(metadata.totalChunks, totalChunks)
    assert.equal(metadata.embeddedChunks, totalChunks)
    assert.equal(metadata.compatibleChunks, totalChunks)
  }
  const reads: Select[] = []
  trace = reads
  try {
    await readMetadata()
    assert.equal(reads.length, 2)
    assert.equal(reads[0].rows.length, count)
    const initialReads = reads.length
    assert.equal(canSkipDocumentIndex(doc, contentHash, embeddingModel, title), true)
    assert.equal(reads.length, initialReads)
  } finally {
    trace = undefined
  }
  return {
    count, counts, fixtureSHA256: contentHash,
    metadata: summarize(raw), legacyPayload: payload(reads, doc),
    probeShapeEstimate: {
      inputJSONBytes: bytes({ request }),
      outputJSONBytes: bytes({ unchanged: true, documentId: doc.id, revision: '0'.repeat(64), counts }),
    },
  }
}

// Never open a supplied DB. Only create synthetic snapshots in a *new* directory.
export async function exportColdFixtures(directory: string) {
  const { backup } = await import('node:sqlite')
  if (typeof backup !== 'function') throw new Error('Requires node:sqlite backup')
  mkdirSync(directory, { mode: 0o700 })
  const edges = edgeDatabase()
  try {
    await backup(edges, join(directory, 'edge.db'))
    writeFileSync(join(directory, 'edge.json'), JSON.stringify(edgeCases()), { flag: 'wx' })
  } finally {
    edges.close()
  }
  const cases = []
  for (const kib of [4, 32]) {
    const doc = await indexed(sizedMarkdown(kib * 1024))
    for (const count of [20, 200, 2000]) {
      try {
        seedDatabase(doc, count, true)
        const file = join(directory, kib + '-' + count)
        await backup(db!, file + '.db')
        db!.close()
        db = undefined
        db = new DatabaseSync(file + '.db', { readOnly: true })
        cases.push({ kib, ...await coldMetadata(doc, count) })
        writeFileSync(file + '.json', JSON.stringify(probeRequest(doc)), { flag: 'wx' })
      } finally {
        db?.close()
        db = undefined
      }
    }
  }
  return {
    seed, node: process.version, sqlite: process.versions.sqlite, platform: [process.platform, release(), process.arch],
    method: [
      'Unchanged cold metadata only (no document Map); same-model target inserted last; unrelated rows metadata-only.',
      'Node single read-only file connection, actual TS helpers + SQLite. First, two warmups, 40 serial, median and nearest rank P95.',
      'Not OS cold. Hash precomputed. Payloads are JSON estimates excluding IPC envelopes; probeShapeEstimate uses fixed-width fields.',
      'No Rust, Tauri, WebView2, contention or OS process measurement here. Never infer speedups from JSON lengths.',
    ],
    cases,
  }
}

export async function runProfile() {
  const inputs = []
  const smallCases = []
  const deltas = []
  try {
    for (const kib of [4, 32, 256, 1024]) {
      inputs.push(await preparation(`${kib}KiB`, sizedMarkdown(kib * 1024)))
    }
    for (const n of [99999, 100000]) {
      inputs.push(await preparation(`${n}u16`, sizedMarkdown(n, 'utf16')))
    }
    for (const kib of [4, 32]) {
      for (const count of [1, 200, 2000]) {
        smallCases.push(await small(kib, count))
        db?.close()
        db = undefined
      }
    }
    for (const n of [100, 1000]) {
      for (const change of ['edit', 'repeat'] as const) {
        deltas.push(await delta(n, change))
        db?.close()
        db = undefined
      }
    }
  } finally {
    db?.close()
  }
  return {
    seed, warmups, timed, dimensions: 1024, node: process.version, sqlite: process.versions.sqlite,
    platform: [process.platform, release(), process.arch], cpu: cpus()[0]?.model, logical: cpus().length,
    method: [
      'First per stage, then 2 warmups + 10 timed; median of middle two, nearest rank P95 (=max for 10). Not process cold.',
      'S/L synthesize explicit chunkMarkdown. Automatic 99999/100000 scheduling NOT TESTED.',
      'Delta: oldPair = current checkout reconciler, NOT a frozen legacy oracle; bucketPair = experimental control. Edit or repeated-text insertion. Alternating arms include input hashes except model=null. No embedding service.',
      'Cold = no document Map. Query count and rows from persistence.ts reads on Node in-memory SQLite, not SQLx.',
      'Hot predicate excludes Map lookup and subsequent writes. Vector decode is contained in cold load; do not add.',
      'UTF-8 estimates: query/values and row arrays, persistDocument request, refreshNativeRagIndexDocument path.',
      'Calls = observed selects + inferred persist and refresh from indexer.ts; exclude IPC envelopes and later queue.',
      'NOT TESTED: Tauri, Worker, Release, Windows, queue drain, persistence, refresh, W/M and interaction.',
    ],
    inputs, smallCases, deltas,
  }
}
