import { chunkMarkdown } from '@/services/rag/chunker'
import { createExactContentHash } from '@/services/rag/contentHash'
import { createEmbeddingInputHash, EMBEDDING_PREPROCESS_VERSION } from '@/services/rag/embeddingInput'
import type { ReconciledDocument } from '@/services/rag/reconciler'
import type { Chunk, Document } from '@/services/rag/types'

export const seed = 20261212
export const clock = 1_800_000_000_000
export const model = 'fixture-a'
export const modes = [null, model, 'fixture-b'] as const
export const changes = ['edit', 'delete-first', 'insert-first', 'repeat', 'retitle', 'clear'] as const
export type Change = typeof changes[number]

export function sizedMarkdown(size: number, unit: 'utf8' | 'utf16' = 'utf8'): string {
  const section = ['## 合成章节 🧪', '测试样本。'.repeat(58), '$$\nx^2+y^2\n$$', '```ts\nconst n = 1\n```', ''].join('\r\n\r\n')
  const width = unit === 'utf8' ? new TextEncoder().encode(section).length : section.length
  // Keep the last section valid and never split a UTF-8 sequence or a surrogate pair.
  return section.repeat(Math.floor(size / width)) + 'x'.repeat(size % width)
}

export function deltaMarkdown(count: number, change: Change): [string, string] {
  const parts = Array.from({ length: count }, (_, i) => {
    const body = i % 11 === 0 ? `$$\r\nx_{${i}}^2\r\n$$`
      : i % 7 === 0 ? `\`\`\`ts\r\nconst n = ${i}\r\n\`\`\`` : `段落 🧪 ${i}`
    return `## 章节 ${i}\r\n\r\n${change === 'repeat' ? '同一段落 🧪' : body}`
  })
  const join = () => parts.join('\r\n\r\n')
  const before = join()
  const middle = Math.floor(count / 2)
  switch (change) {
    case 'edit': parts[middle] += ' changed'; break
    case 'delete-first': parts.shift(); break
    case 'insert-first': parts.unshift('## 前言\r\n\r\n新增'); break
    case 'repeat': parts.unshift('## 新标题\r\n\r\n同一段落 🧪'); break
    case 'retitle': parts[middle] = parts[middle].replace('章节', '移动'); break
    case 'clear': parts.length = 0; break
  }
  return [before, join()]
}

export async function indexed(content: string): Promise<Document> {
  const title = 'sample.md'
  const id = `fixture-${seed}`
  let state = seed
  const chunks = await Promise.all(chunkMarkdown(content, id).map(async (chunk) => ({
    ...chunk,
    createdAt: clock - 1000,
    updatedAt: clock - 500,
    embedding: Array.from({ length: 1024 }, () => {
      state = (Math.imul(1664525, state) + 1013904223) >>> 0
      return (state % 2001 - 1000) / 1000
    }),
    embeddingModel: model,
    embeddingPreprocessVersion: EMBEDDING_PREPROCESS_VERSION,
    embeddingInputHash: await createEmbeddingInputHash(chunk, title),
  })))
  return { id, title, filePath: 'X:/fixture/sample.md', content, chunks,
    contentHash: await createExactContentHash(content), lastModified: clock - 500 }
}

export async function nextVersion(doc: Document, content: string): Promise<Omit<Document, 'chunks'>> {
  return { id: doc.id, title: doc.title, filePath: doc.filePath, content,
    contentHash: await createExactContentHash(content), lastModified: clock }
}

// Experimental control only: exact text keys; stable first-on-tie selection, not a hash match.
// Keep the real reconciler as oracle. Both arms include fresh embedding-input hashes and output construction.
export async function bucketControl(
  existing: Document,
  next: Omit<Document, 'chunks'>,
  parsed: Chunk[],
  target: string | null,
): Promise<ReconciledDocument> {
  const hashes = target === null ? [] : await Promise.all(parsed.map(c => createEmbeddingInputHash(c, next.title)))
  const buckets = new Map<string, Chunk[]>()
  const reserved = new Set(existing.chunks.map(c => c.id))
  for (const c of existing.chunks) {
    let bucket = buckets.get(c.content)
    if (!bucket) buckets.set(c.content, bucket = [])
    bucket.push(c)
  }
  let serial = 0
  const allocate = () => {
    let id: string
    do { id = `${next.id}-chunk-${serial++}` } while (reserved.has(id))
    return id
  }

  const stats = { total: parsed.length, added: 0, deleted: existing.chunks.length, reused: 0, reembedded: 0 }
  const chunks = parsed.map((c, i) => {
    const candidates = buckets.get(c.content) ?? []
    let best = -Infinity
    let match = -1
    const title = c.titlePath?.join('\0')
    for (const [j, prev] of candidates.entries()) {
      const score = 4 * Number(prev.titlePath?.join('\0') === title)
        + 2 * Number(prev.sourceType === c.sourceType) - Math.abs(prev.index - c.index)
      if (score > best) { best = score; match = j }
    }
    const old = match < 0 ? undefined : candidates.splice(match, 1)[0]
    if (old) stats.deleted--
    else stats.added++
    const embeddingInputHash = target === null ? old?.embeddingInputHash : hashes[i]
    const reuse = old?.embedding && (target === null || (
      old.embeddingModel === target && old.embeddingInputHash === embeddingInputHash
      && old.embeddingPreprocessVersion === EMBEDDING_PREPROCESS_VERSION
    ))
    if (reuse) stats.reused++
    else if (target !== null) stats.reembedded++
    return {
      ...c,
      id: old?.id ?? allocate(),
      documentId: next.id,
      embeddingInputHash,
      embeddingModel: reuse ? old.embeddingModel || null : target,
      embeddingPreprocessVersion: reuse ? old.embeddingPreprocessVersion || null : EMBEDDING_PREPROCESS_VERSION,
      embedding: reuse ? old.embedding : undefined,
      createdAt: old?.createdAt || c.createdAt,
      updatedAt: Date.now(),
    }
  })
  return { document: { ...next, chunks }, stats }
}
