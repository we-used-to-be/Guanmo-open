import type { Chunk, Document } from './types'
import { createEmbeddingInputHash, EMBEDDING_PREPROCESS_VERSION } from './embeddingInput'
import type { DocumentIndexMetadata } from '@/services/database/persistence'

export interface IndexUpdateStats {
  total: number
  reused: number
  added: number
  deleted: number
  reembedded: number
}

export interface ReconciledDocument {
  document: Document
  stats: IndexUpdateStats
}

export function canSkipDocumentIndex(
  existing: Document | undefined,
  contentHash: string,
  embeddingModel: string | null,
  title = existing?.title,
): boolean {
  if (!existing || existing.contentHash !== contentHash || existing.title !== title) return false
  if (embeddingModel === null) return true
  return existing.chunks.every((chunk) => (
    chunk.embeddingModel === embeddingModel
    && chunk.embeddingPreprocessVersion === EMBEDDING_PREPROCESS_VERSION
    && Boolean(chunk.embeddingInputHash)
  ))
}

export function canSkipDocumentIndexMetadata(
  metadata: DocumentIndexMetadata | undefined,
  contentHash: string,
  embeddingModel: string | null,
  title = metadata?.title,
): boolean {
  if (!metadata || metadata.contentHash !== contentHash || metadata.title !== title) return false
  return embeddingModel === null || metadata.compatibleChunks === metadata.totalChunks
}

function allocateChunkId(documentId: string, usedIds: Set<string>, nextIndex: { value: number }): string {
  while (usedIds.has(`${documentId}-chunk-${nextIndex.value}`)) nextIndex.value += 1
  const id = `${documentId}-chunk-${nextIndex.value}`
  nextIndex.value += 1
  usedIds.add(id)
  return id
}

export async function reconcileDocumentChunks(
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
  // Match exact text, not the normalized short hash. Buckets keep the original tie order.
  const byContent = new Map<string, Chunk[]>()
  for (const old of oldChunks) {
    const bucket = byContent.get(old.content)
    if (bucket) bucket.push(old)
    else byContent.set(old.content, [old])
  }

  for (let index = 0; index < parsedChunks.length; index += 1) {
    const parsedChunk = parsedChunks[index]
    const candidates = byContent.get(parsedChunk.content)
    let oldChunk: Chunk | undefined
    if (candidates?.length) {
      const title = parsedChunk.titlePath?.join('\0')
      let best = -Infinity
      let match = -1
      for (let i = 0; i < candidates.length; i++) {
        const candidate = candidates[i]
        if (usedOldIds.has(candidate.id)) continue
        const score = (candidate.titlePath?.join('\0') === title ? 4 : 0)
          + (candidate.sourceType === parsedChunk.sourceType ? 2 : 0)
          - Math.abs(candidate.index - parsedChunk.index)
        if (score > best) {
          best = score
          match = i
        }
      }
      if (match >= 0) oldChunk = candidates.splice(match, 1)[0]
    }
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
