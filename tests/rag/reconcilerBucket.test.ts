// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { chunkMarkdown } from '@/services/rag/chunker'
import { createEmbeddingInputHash, EMBEDDING_PREPROCESS_VERSION } from '@/services/rag/embeddingInput'
import { reconcileDocumentChunks, type ReconciledDocument } from '@/services/rag/reconciler'
import type { Chunk, Document } from '@/services/rag/types'
import { clock, deltaMarkdown, indexed, model, modes, nextVersion } from './fixtures/ingestCases'

// Frozen oracle: ffbd1f9584bac630c343d2adbc74b03cbe94d912, reconciler.ts:43-end.
// Never replace its filter + stable sort with the production candidate or the benchmark control.
function allocateChunkId(documentId: string, usedIds: Set<string>, nextIndex: { value: number }): string {
  while (usedIds.has(`${documentId}-chunk-${nextIndex.value}`)) nextIndex.value += 1
  const id = `${documentId}-chunk-${nextIndex.value}`
  nextIndex.value += 1
  usedIds.add(id)
  return id
}

async function legacyReconcile(
  existing: Document | undefined,
  nextDocument: Omit<Document, 'chunks'>,
  parsedChunks: Chunk[],
  embeddingModel: string | null,
): Promise<ReconciledDocument> {
  const oldChunks = existing?.chunks || []
  const usedOldIds = new Set<string>()

  const usedIds = new Set((existing?.chunks || []).map((chunk) => chunk.id))
  const nextIdIndex = { value: 0 }
  const chunks: Chunk[] = []
  let reused = 0
  let added = 0
  let reembedded = 0

  // 未配置 Embedding 时不会复用或生成向量，无需为每个块启动一次 SHA-256。
  // 超长文档可能包含数千块，这批无效摘要会在文件打开后的自动索引中阻塞 WebView。
  const nextInputHashes = embeddingModel === null
    ? parsedChunks.map(() => undefined)
    : await Promise.all(parsedChunks.map((chunk) => (
        createEmbeddingInputHash(chunk, nextDocument.title)
      )))
  for (let index = 0; index < parsedChunks.length; index += 1) {
    const parsedChunk = parsedChunks[index]
    const candidates = oldChunks.filter((candidate) => (
      !usedOldIds.has(candidate.id) && candidate.content === parsedChunk.content
    ))
    const oldChunk = candidates.sort((left, right) => {
      const affinity = (candidate: Chunk) => (
        (candidate.titlePath?.join('\0') === parsedChunk.titlePath?.join('\0') ? 4 : 0)
        + (candidate.sourceType === parsedChunk.sourceType ? 2 : 0)
        - Math.abs(candidate.index - parsedChunk.index)
      )
      return affinity(right) - affinity(left)
    })[0]
    if (oldChunk) usedOldIds.add(oldChunk.id)
    const embeddingInputHash = embeddingModel === null
      ? oldChunk?.embeddingInputHash
      : nextInputHashes[index]

    const canReuseEmbedding = Boolean(
      oldChunk?.embedding && (
        embeddingModel === null
          ? true
          : oldChunk.embeddingModel === embeddingModel
            && oldChunk.embeddingPreprocessVersion === EMBEDDING_PREPROCESS_VERSION
            && oldChunk.embeddingInputHash === embeddingInputHash
      )
    )
    const id = oldChunk?.id || allocateChunkId(nextDocument.id, usedIds, nextIdIndex)
    if (canReuseEmbedding) reused += 1
    else if (embeddingModel !== null) reembedded += 1
    if (!oldChunk) added += 1

    chunks.push({
      ...parsedChunk,
      id,
      documentId: nextDocument.id,
      embeddingInputHash,
      embeddingModel: canReuseEmbedding ? oldChunk?.embeddingModel || null : embeddingModel,
      embeddingPreprocessVersion: canReuseEmbedding
        ? oldChunk?.embeddingPreprocessVersion || null
        : EMBEDDING_PREPROCESS_VERSION,
      embedding: canReuseEmbedding ? oldChunk?.embedding : undefined,
      createdAt: oldChunk?.createdAt || parsedChunk.createdAt,
      updatedAt: Date.now(),
    })
  }

  const deleted = oldChunks.length - usedOldIds.size
  return {
    document: { ...nextDocument, chunks },
    stats: { total: chunks.length, reused, added, deleted, reembedded },
  }
}

async function compare(
  existing: Document | undefined,
  next: Omit<Document, 'chunks'>,
  parsed: Chunk[],
  target: string | null,
) {
  const expected = await legacyReconcile(existing, next, parsed, target)
  const actual = await reconcileDocumentChunks(existing, next, parsed, target)
  expect(actual).toStrictEqual(expected)
  // Same queue predicate as indexDocumentWithinSerializedOperationCore, not a database write.
  const enqueue = (result: ReconciledDocument) => result.document.chunks.some(c => !c.embedding)
  expect(enqueue(actual)).toBe(enqueue(expected))
  return actual
}

describe('changed-document matching versus frozen scan and sort', () => {
  beforeEach(() => {
    vi.spyOn(Date, 'now').mockReturnValue(clock)
  })

  it.each(['edit', 'insert-first', 'delete-first', 'clear', 'repeat', 'retitle'] as const)(
    '%s: keeps old identities, ordering, timestamps, stats and vectors across model modes', async change => {
      const [before, after] = deltaMarkdown(100, change)
      const doc = await indexed(before)
      const next = await nextVersion(doc, after)
      const parsed = chunkMarkdown(after, doc.id)
      for (const target of modes) await compare(doc, next, parsed, target)
    },
  )

  it('matches first import, empty input and historical ID gaps without matching hash collisions', async () => {
    const doc = await indexed('Alpha\n\nBeta')
    doc.chunks[1].id = `${doc.id}-chunk-2`
    for (const content of ['', 'Beta\n\nalpha\n\nnew']) {
      const next = await nextVersion(doc, content)
      const parsed = chunkMarkdown(content, doc.id)
      await compare(undefined, next, parsed, model)
      await compare({ ...doc, chunks: [] }, next, parsed, null)
      if (parsed.length) {
        expect(parsed[1].contentHash).toBe(doc.chunks[0].contentHash)
        const { document } = await compare(doc, next, parsed, null)
        expect(document.chunks.map(c => c.id)).toEqual([2, 1, 3].map(i => `${doc.id}-chunk-${i}`))
      }
    }
  })

  it('breaks ties by original order, not index order, and consumes an old ID across buckets once', async () => {
    const doc = await indexed('same')
    const old = doc.chunks[0]
    const parsed = chunkMarkdown('first\n\nsame\n\nother\n\nsame', doc.id)
    doc.chunks = [
      { ...old, index: 2, id: 'first-tie' },
      { ...old, index: 0, id: 'second-tie' },
      { ...old, index: 1, id: 'other-heading', titlePath: ['wrong'] },
      { ...old, index: 1, id: 'other-type', sourceType: 'text' },
      { ...old, index: 2, id: 'first-tie', content: 'other' },
    ]
    const next = await nextVersion(doc, 'first\n\nsame\n\nother\n\nsame')
    const { document } = await compare(doc, next, parsed, null)
    expect(document.chunks[1].id).toBe('first-tie')
    expect(document.chunks[2].id).not.toBe('first-tie')
    expect(document.chunks[3].id).toBe('second-tie')
  })

  it('preserves the old score across reordered, missing and NUL-joined title paths', async () => {
    const doc = await indexed('same')
    const old = doc.chunks[0]
    doc.chunks = [
      { ...old, index: 2, id: 'joined', titlePath: ['a', 'b'], sourceType: 'text' },
      { ...old, index: 1, id: 'absent', titlePath: undefined },
      { ...old, index: 0, id: 'empty', titlePath: [] },
    ]
    const next = await nextVersion(doc, 'same\n\nsame\n\nsame')
    const parsed = chunkMarkdown(next.content, doc.id)
    parsed[0].titlePath = ['a\0b']
    parsed[0].sourceType = 'text'
    parsed[1].titlePath = undefined
    for (const target of modes) {
      const result = await compare(doc, next, parsed, target)
      expect(result.document.chunks.map(c => c.id)).toEqual(['joined', 'absent', 'empty'])
    }
  })

  it('does not revive stale vectors, and retains the legacy no-model behavior after a reorder', async () => {
    const doc = await indexed('a\n\nb\n\nc\n\nd\n\ne')
    doc.chunks[0].embeddingModel = 'other'
    doc.chunks[1].embeddingInputHash = 'stale'
    doc.chunks[2].embeddingPreprocessVersion = 'old'
    doc.chunks[3].embedding = undefined
    const next = await nextVersion(doc, 'e\n\nd\n\nc\n\nb\n\na')
    const parsed = chunkMarkdown(next.content, doc.id)
    const on = await compare(doc, next, parsed, model)
    expect(on.stats).toMatchObject({ reused: 1, reembedded: 4 })
    const off = await compare(doc, next, parsed, null)
    expect(off.stats).toMatchObject({ reused: 4, reembedded: 0 })
  })

  it.each([false, true])('1,000 repeated bodies; also repeat headings: %s', async sameHeading => {
    const [before, after] = deltaMarkdown(1000, 'repeat').map(s =>
      sameHeading ? s.replace(/^## .+$/gm, '## identical') : s)
    const doc = await indexed(before)
    const parsed = chunkMarkdown(after, doc.id)
    expect(doc.chunks).toHaveLength(1000)
    expect(parsed).toHaveLength(1001)
    const next = await nextVersion(doc, after)
    const result = await compare(doc, next, parsed, model)
    expect(result.stats.added).toBe(1)
    expect(new Set(result.document.chunks.map(c => c.id)).size).toBe(1001)
  }, 15000)
})
