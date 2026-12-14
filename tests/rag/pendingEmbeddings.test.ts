import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Document } from '@/services/rag/types'

const mocks = vi.hoisted(() => ({
  load: vi.fn(),
  write: vi.fn(),
  addDocument: vi.fn(),
  invalidate: vi.fn(),
  refresh: vi.fn(),
  embed: vi.fn(),
  config: vi.fn(),
}))

vi.mock('@/services/database/persistence', () => ({
  loadKnowledgeDocumentSummaries: async () => [{ id: 'old', filePath: 'C:/fixture.md', embeddedChunks: 0, totalChunks: 1 }],
  loadDocumentById: mocks.load,
  persistPendingEmbeddings: mocks.write,
}))
vi.mock('@/services/rag/vectorStore', () => ({
  vectorStore: {
    addDocument: mocks.addDocument,
    flushPersistence: async () => {},
    removeByFilePathFromMemory: mocks.invalidate,
  },
}))
vi.mock('@/services/rag/nativeIndex', () => ({ refreshNativeRagIndexDocument: mocks.refresh }))
vi.mock('@/services/ai/aiClient', () => ({
  isEmbeddingReady: () => true,
  getEmbeddingConfig: mocks.config,
  getEmbeddingClient: () => ({ batchEmbedding: mocks.embed }),
}))

import { embedPendingChunks, runSerializedDocumentOperation } from '@/services/rag/pipeline'

describe('historical embedding backfill', () => {
  const fixture: Document = {
    id: 'old', filePath: 'C:/fixture.md', title: 'Fixture', content: '# Original', lastModified: 1,
    chunks: [{ id: 'chunk', documentId: 'old', content: 'Original', index: 0, startLine: 1, endLine: 1 }],
  }
  let requestStarted: Promise<void>
  let releaseEmbedding: (vectors: number[][]) => void

  beforeEach(() => {
    vi.resetAllMocks()
    mocks.load.mockImplementation(async () => structuredClone(fixture))
    mocks.config.mockReturnValue({ embeddingModel: 'fixture-model' })
    requestStarted = new Promise((started) => {
      mocks.embed.mockImplementation(() => new Promise<number[][]>((resolve) => {
        releaseEmbedding = resolve
        started()
      }))
    })
  })

  it.each(['removed', 'rewritten', 'rebuilt'])('leaves the native index alone when the transaction rejects a %s snapshot', async (change) => {
    let current: Document | undefined = structuredClone(fixture)
    mocks.write.mockImplementation(async (doc: Document) => (
      doc.id === current?.id && doc.lastModified === current.lastModified ? ['chunk'] : []
    ))
    const result = embedPendingChunks()
    await requestStarted
    await runSerializedDocumentOperation('c:\\FIXTURE.md', async () => {
      if (change === 'removed') current = undefined
      if (change === 'rewritten') current = { ...fixture, content: 'New content', lastModified: 2 }
      if (change === 'rebuilt') current = { ...fixture, id: 'new' }
    })
    releaseEmbedding([[1, 0]])
    await expect(result).resolves.toMatchObject({ embedded: 0, failed: 0 })
    expect(mocks.addDocument).not.toHaveBeenCalled()
    expect(mocks.invalidate).not.toHaveBeenCalled()
    expect(mocks.refresh).not.toHaveBeenCalled()
  })

  it('counts committed vectors and refreshes the native index after the write', async () => {
    mocks.write.mockResolvedValue(['chunk'])
    const result = embedPendingChunks()
    await requestStarted
    releaseEmbedding([[1, 0]])
    await expect(result).resolves.toMatchObject({ embedded: 1, failed: 0 })
    expect(mocks.write).toHaveBeenCalledWith(expect.objectContaining({ id: 'old' }), [
      expect.objectContaining({ id: 'chunk', embedding: [1, 0], embeddingModel: 'fixture-model' }),
    ])
    expect(mocks.addDocument).not.toHaveBeenCalled()
    expect(mocks.invalidate).toHaveBeenCalledWith(fixture.filePath)
    expect(mocks.refresh).toHaveBeenCalledExactlyOnceWith(fixture.filePath)
    expect(mocks.write.mock.invocationCallOrder[0]).toBeLessThan(mocks.refresh.mock.invocationCallOrder[0])
  })

  it('discards vectors if the active configuration changes even with the same model name', async () => {
    const result = embedPendingChunks()
    await requestStarted
    mocks.config.mockReturnValue({ embeddingModel: 'fixture-model', baseUrl: 'http://localhost:9999' })
    releaseEmbedding([[1, 0]])
    await expect(result).resolves.toMatchObject({ embedded: 0, failed: 0 })
    expect(mocks.addDocument).not.toHaveBeenCalled()
    expect(mocks.write).not.toHaveBeenCalled()
    expect(mocks.refresh).not.toHaveBeenCalled()
  })

  it('waits for the normalized path lock before submitting generated vectors', async () => {
    mocks.write.mockResolvedValue(['chunk'])
    const result = embedPendingChunks()
    await requestStarted
    let releaseOperation!: () => void
    const gate = new Promise<void>((resolve) => { releaseOperation = resolve })
    const concurrentOperation = runSerializedDocumentOperation('c:\\FIXTURE.md', () => gate)
    try {
      releaseEmbedding([[1, 0]])
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(mocks.write).not.toHaveBeenCalled()
    } finally {
      releaseOperation()
      await concurrentOperation
    }
    await expect(result).resolves.toMatchObject({ embedded: 1, failed: 0 })
    expect(mocks.write).toHaveBeenCalledTimes(1)
  })
})
