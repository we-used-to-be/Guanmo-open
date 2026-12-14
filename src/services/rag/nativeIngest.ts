import { invoke } from '@tauri-apps/api/core'
import { isTauri } from '@/hooks/useTauri'
import { getDatabaseRuntimeState, isDatabaseReady } from '@/services/database/db'
import { UnsupportedCapabilityError } from '@/services/externalHttp'
import { normalizeFilePath } from '@/services/pathIdentity'
import { EMBEDDING_PREPROCESS_VERSION } from './embeddingInput'

export interface RagProbeRequest {
  filePath: string
  title: string
  /** Exact SHA-256 of the input, not the short normalized chunk hash. */
  contentHash: string
  embeddingModel: string | null
}

interface Counts {
  totalChunks: number
  embeddedChunks: number
  compatibleChunks: number
}

export type RagProbeResult = { counts: Counts } & (
  | { unchanged: false; documentId?: undefined; revision?: undefined }
  | { unchanged: boolean; documentId: string; revision: string }
)

const sha256 = /^[a-f0-9]{64}$/
const encoder = new TextEncoder()

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function decodeProbe(value: unknown, configured: boolean): RagProbeResult {
  const invalid = new Error('Invalid RAG document probe response')
  if (!record(value) || typeof value.unchanged !== 'boolean' || !record(value.counts)) throw invalid
  const { unchanged, documentId, revision } = value
  const { totalChunks, embeddedChunks, compatibleChunks } = value.counts
  if (!count(totalChunks) || !count(embeddedChunks) || !count(compatibleChunks)
    || embeddedChunks > totalChunks
    || (configured ? compatibleChunks > embeddedChunks : compatibleChunks !== totalChunks)
    || (unchanged && compatibleChunks !== totalChunks)) throw invalid
  const counts = { totalChunks, embeddedChunks, compatibleChunks }
  if (documentId === undefined && revision === undefined && !unchanged && !totalChunks) {
    return { unchanged, counts }
  }
  if (typeof documentId !== 'string' || !documentId || encoder.encode(documentId).length > 4096
    || typeof revision !== 'string' || !sha256.test(revision)) throw invalid
  return { unchanged, documentId, revision, counts }
}

function assertReady(): void {
  if (!isDatabaseReady() || getDatabaseRuntimeState().status !== 'ready') throw new Error('数据库尚未就绪')
}

/** Desktop only. Never forward arbitrary caller fields, document content or credentials. */
export async function probeRagDocument(input: RagProbeRequest): Promise<RagProbeResult> {
  if (!isTauri()) throw new UnsupportedCapabilityError('RAG 索引')
  assertReady()
  const { filePath, title, contentHash, embeddingModel } = input
  if (typeof filePath !== 'string' || filePath.includes('\0') || filePath.length > 131072
    || typeof title !== 'string' || title.length > 131072
    || typeof contentHash !== 'string' || !sha256.test(contentHash)
    || (embeddingModel !== null && (typeof embeddingModel !== 'string' || !embeddingModel
      || embeddingModel.length > 4096))) throw new Error('Invalid RAG document probe request')
  const normalizedPath = normalizeFilePath(filePath)
  if (!normalizedPath) throw new Error('Invalid RAG document path')
  const response = await invoke<unknown>('probe_rag_document', {
    request: { filePath, normalizedPath, title, contentHash, embeddingModel,
      preprocessVersion: EMBEDDING_PREPROCESS_VERSION },
  })
  assertReady()
  return decodeProbe(response, embeddingModel !== null)
}
