import type { ChatMessageTag } from './ai/types'
import { createExactContentHash } from './rag/contentHash'
import { readMarkdownFileForOpen } from './markdownFileOpenPolicy'
import { isSameFilePath } from './pathIdentity'
import { MAX_SELECTION_CHARS } from '@/types/contextTag'

type OpenDocument = { filePath: string | null; content: string }
export type ReadOpenDocuments = () => readonly OpenDocument[]

function matchSelection(tag: Partial<ChatMessageTag>, documents: readonly OpenDocument[]) {
  const { filePath, selectionFrom: from, selectionTo: to } = tag
  if (tag.type !== 'selection' || typeof filePath !== 'string' || !/\.md$/i.test(filePath)
    || typeof from !== 'number' || typeof to !== 'number'
    || !Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 0 || from >= to
    || to - from > MAX_SELECTION_CHARS || typeof tag.content !== 'string' || !tag.content.trim()) return
  const document = documents.find(candidate => isSameFilePath(candidate.filePath, filePath))
  if (!document || to > document.content.length || document.content.slice(from, to) !== tag.content) return
  return { filePath, from, to, document, quote: tag.content }
}

export async function captureDocumentAnchors(
  tags: ChatMessageTag[] | undefined, readDocuments: ReadOpenDocuments,
): Promise<ChatMessageTag[] | undefined> {
  if (!tags?.some(tag => tag.type === 'selection' && tag.filePath)) return tags
  const documents = readDocuments()
  const versions = new Map<OpenDocument, Promise<string>>()
  return Promise.all(tags.map(async tag => {
    const match = matchSelection(tag, documents)
    if (!match) return tag
    try {
      let version = versions.get(match.document)
      if (!version) {
        version = createExactContentHash(match.document.content)
        versions.set(match.document, version)
      }
      return { ...tag, documentVersion: await version }
    } catch {
      return tag
    }
  }))
}

export async function verifyDocumentAnchors(
  sources: { id: string; tags?: unknown }[], readDocuments: ReadOpenDocuments,
) {
  const documents = readDocuments()
  const versions = new Map<OpenDocument, Promise<string>>()
  const permissions = new Map<OpenDocument, Promise<unknown>>()
  const verified = []
  const candidates = sources.flatMap(source => Array.isArray(source.tags)
    ? source.tags.flatMap(tag => tag && typeof tag === 'object'
      && typeof tag.documentVersion === 'string' && /^[a-f0-9]{64}$/.test(tag.documentVersion) ? [{ id: source.id, tag }] : [])
    : []).slice(0, 4)
  for (const { id, tag } of candidates) {
    const match = matchSelection(tag, documents)
    if (!match) continue
    try {
      let version = versions.get(match.document)
      if (!version) {
        version = createExactContentHash(match.document.content)
        versions.set(match.document, version)
      }
      if (await version !== tag.documentVersion) continue
      let permission = permissions.get(match.document)
      if (!permission) {
        permission = readMarkdownFileForOpen(match.filePath)
        permissions.set(match.document, permission)
      }
      await permission
      verified.push({ id, ...match, version: tag.documentVersion as string })
    } catch {
      // 未能核对版本的摘录只保留聊天来源。
    }
  }
  const live = readDocuments()
  return verified.flatMap(({ document, ...anchor }) => {
    if (!live.some(candidate => isSameFilePath(candidate.filePath, anchor.filePath)
      && candidate.content === document.content)) return []
    return [{
      ...anchor,
      startLine: document.content.slice(0, anchor.from).split(/\r\n|\r|\n/).length,
      endLine: document.content.slice(0, anchor.to).split(/\r\n|\r|\n/).length,
    }]
  })
}
