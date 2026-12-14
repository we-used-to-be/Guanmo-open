// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { invoke, isTauri, ready } = vi.hoisted(() => ({
  invoke: vi.fn(), isTauri: vi.fn(), ready: vi.fn(),
}))
vi.mock('@tauri-apps/api/core', () => ({ invoke }))
vi.mock('@/hooks/useTauri', () => ({ isTauri }))
vi.mock('@/services/database/db', () => ({
  isDatabaseReady: ready, getDatabaseRuntimeState: () => ({ status: 'ready' }),
}))

import { UnsupportedCapabilityError } from '@/services/externalHttp'
import { normalizeFilePath } from '@/services/pathIdentity'
import { createExactContentHash } from '@/services/rag/contentHash'
import { EMBEDDING_PREPROCESS_VERSION } from '@/services/rag/embeddingInput'
import { probeRagDocument } from '@/services/rag/nativeIngest'
import { canSkipDocumentIndexMetadata } from '@/services/rag/reconciler'

const input = {
  filePath: 'X:/fixture/sample.md', title: 'sample.md',
  contentHash: 'a'.repeat(64), embeddingModel: 'fixture-a',
}
const counts = { totalChunks: 1, embeddedChunks: 1, compatibleChunks: 1 }
const hit = { documentId: 'fixture-20261212', revision: 'b'.repeat(64), counts, unchanged: true }
const empty = { totalChunks: 0, embeddedChunks: 0, compatibleChunks: 0 }

beforeEach(() => {
  isTauri.mockReturnValue(true)
  ready.mockReset().mockReturnValue(true)
  invoke.mockReset()
})

describe('desktop ingest probe', () => {
  it.each([
    [' \ufeff\\\\?\\UNC\\Server\\Share\\\\a.md ', '/server/share/a.md'],
    ['//SERVER///Share/a.md', '/server/share/a.md'],
    ['\\\\?\\C:\\A\\\\B.md', 'c:/a/b.md'],
    ['É/İ/ΟΣ/🧪.Md', 'é/i\u0307/ος/🧪.md'],
    ['\u0085/A', '\u0085/a'],
  ])('keeps the current path identity for %s and sends only metadata', async (filePath, normalizedPath) => {
    expect(normalizeFilePath(filePath)).toBe(normalizedPath)
    const contentHash = await createExactContentHash('测试\r\n🧪')
    const request = { ...input, contentHash, filePath, content: 'private', sql: 'invalid', dbPath: 'invalid' }
    invoke.mockResolvedValue(hit)
    expect(await probeRagDocument(request)).toEqual(hit)
    expect(invoke).toHaveBeenCalledTimes(1)
    expect(invoke).toHaveBeenCalledWith('probe_rag_document', {
      request: { ...input, contentHash, filePath, normalizedPath,
        preprocessVersion: EMBEDDING_PREPROCESS_VERSION },
    })
  })

  it('matches the existing skip predicate across configured, missing and empty projections', async () => {
    for (const [totalChunks, embeddedChunks, compatibleChunks, model, hash, title, unchanged] of [
      [1, 1, 1, 'fixture-a', input.contentHash, input.title, true],
      [1, 1, 0, 'fixture-b', input.contentHash, input.title, false],
      [1, 0, 1, null, input.contentHash, input.title, true],
      [1, 1, 1, null, undefined, input.title, false],
      [1, 1, 1, null, input.contentHash, 'other', false],
      [0, 0, 0, 'fixture-a', input.contentHash, input.title, true],
    ] as const) {
      const counts = { totalChunks, embeddedChunks, compatibleChunks }
      const metadata = { ...counts, id: hit.documentId, filePath: input.filePath, title, contentHash: hash }
      invoke.mockResolvedValue({ ...hit, unchanged, counts })
      const result = await probeRagDocument({ ...input, embeddingModel: model })
      expect(result.unchanged).toBe(canSkipDocumentIndexMetadata(metadata, input.contentHash, model, input.title))
      expect(result.counts).toEqual(counts)
    }
    const missing = { unchanged: false, counts: empty }
    invoke.mockResolvedValue(missing)
    expect(await probeRagDocument(input)).toEqual(missing)
  })

  it('refuses invalid input, web and unavailable databases before IPC', async () => {
    isTauri.mockReturnValue(false)
    await expect(probeRagDocument(input)).rejects.toBeInstanceOf(UnsupportedCapabilityError)
    isTauri.mockReturnValue(true)
    ready.mockReturnValueOnce(false)
    await expect(probeRagDocument(input)).rejects.toThrow('未就绪')
    for (const patch of [{ filePath: '  ' }, { filePath: 'x\0y' }, { contentHash: '12345678' }, { embeddingModel: '' }]) {
      await expect(probeRagDocument({ ...input, ...patch })).rejects.toThrow()
    }
    expect(invoke).not.toHaveBeenCalled()
  })

  it('never converts an ambiguous path, loss of database or malformed reply to a miss', async () => {
    invoke.mockRejectedValueOnce('rag_probe_ambiguous_path')
    await expect(probeRagDocument(input)).rejects.toBe('rag_probe_ambiguous_path')
    ready.mockReturnValueOnce(true).mockReturnValueOnce(false)
    invoke.mockResolvedValueOnce(hit)
    await expect(probeRagDocument(input)).rejects.toThrow('未就绪')
    for (const bad of [
      null, { ...hit, revision: 'time' }, { ...hit, documentId: undefined },
      { unchanged: true, counts: empty }, { unchanged: false, counts },
      { ...hit, counts: { ...counts, totalChunks: -1 } },
      { ...hit, counts: { ...counts, compatibleChunks: 0 } },
      { ...hit, counts: { ...counts, embeddedChunks: 0 } },
    ]) {
      invoke.mockResolvedValueOnce(bad)
      await expect(probeRagDocument(input)).rejects.toThrow('Invalid')
    }
  })
})
