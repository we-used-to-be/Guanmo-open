// Node-only fixture. No application database, model, arbitrary paths or query input.
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { DB_SCHEMA } from '@/services/database/schema'
import { normalizeFilePath } from '@/services/pathIdentity'
import { EMBEDDING_PREPROCESS_VERSION as version } from '@/services/rag/embeddingInput'
import { clock, model } from './ingestCases'

const hash = (s: string) => createHash('sha256').update(s).digest('hex')
const text = '# chapter\r\n\r\nsample'
const title = 'sample.md'
const path = (id: string) => 'X:/fixture/' + id + '.md'
const unc = '//Server/Share/É.md'

/** A single static snapshot. The two raw alias paths are unique but normalize to one key. */
export function edgeDatabase() {
  const db = new DatabaseSync(':memory:')
  db.exec(DB_SCHEMA)
  const add = db.prepare('INSERT INTO documents(id,file_path,title,content,content_hash,last_modified,created_at) VALUES(?,?,?,?,?,?,?)')
  const chunk = db.prepare('INSERT INTO chunks(id,document_id,content,chunk_index,start_line,end_line,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)')
  const vector = db.prepare('INSERT INTO embeddings(chunk_id,embedding,embedding_model,preprocess_version,input_hash) VALUES(?,?,?,?,?)')
  for (const id of ['full', 'partial', 'old', 'empty-input', 'null-input', 'no-hash', 'empty', 'unc', 'alias', 'duplicate']) {
    const filePath = id === 'unc' ? unc : id === 'duplicate' ? 'x:\\FIXTURE\\ALIAS.md' : path(id)
    const body = id === 'empty' ? '' : text
    add.run(id, filePath, title, body, id === 'no-hash' ? null : hash(body), clock, clock)
    if (id === 'empty') continue
    for (let i = 0; i < 2; i++) {
      const key = id + '-' + i
      chunk.run(key, id, i ? 'sample' : '# chapter', i, i ? 3 : 1, i ? 3 : 1, clock, clock)
      if (i && id === 'partial') continue
      const input = id === 'empty-input' ? '' : id === 'null-input' ? null : hash(key)
      vector.run(key, '[0.125,0.25]', model, id === 'old' ? 'previous' : version, input)
    }
  }
  db.exec('PRAGMA query_only=ON')
  return db
}

export function edgeCases() {
  type Options = { filePath?: string; title?: string; contentHash?: string; embeddingModel?: string | null }
  function sample(name: string, id: string, unchanged: boolean, counts: [number, number, number], options: Options = {}) {
    const [totalChunks, embeddedChunks, compatibleChunks] = counts
    const filePath = options.filePath ?? path(id)
    const request = {
      filePath, normalizedPath: normalizeFilePath(filePath), title, contentHash: hash(text),
      embeddingModel: model, preprocessVersion: version, ...options,
    }
    const expected = id === 'alias' ? 'rag_probe_ambiguous_path' as const : {
      unchanged, documentId: id === 'missing' ? undefined : id, counts: { totalChunks, embeddedChunks, compatibleChunks },
    }
    return { name, request, expected }
  }
  return [
    sample('same', 'full', true, [2, 2, 2]),
    sample('partial-no-model', 'partial', true, [2, 1, 2], { embeddingModel: null }),
    sample('partial-with-model', 'partial', false, [2, 1, 1]),
    sample('empty', 'empty', true, [0, 0, 0], { contentHash: hash('') }),
    sample('old-preprocess', 'old', false, [2, 2, 0]),
    sample('empty-input', 'empty-input', false, [2, 2, 0]),
    sample('null-input', 'null-input', false, [2, 2, 0]),
    sample('no-hash', 'no-hash', false, [2, 2, 2]),
    sample('model-change', 'full', false, [2, 2, 0], { embeddingModel: 'fixture-b' }),
    sample('title-change', 'full', false, [2, 2, 2], { title: 'changed.md' }),
    sample('exact-content-change', 'full', false, [2, 2, 2], { contentHash: hash(text.replace(/\r/g, '')) }),
    sample('missing', 'missing', false, [0, 0, 0]),
    sample('drive-alias', 'full', true, [2, 2, 2], { filePath: '\\\\?\\X:\\FIXTURE\\FULL.MD' }),
    sample('unc-alias', 'unc', true, [2, 2, 2], { filePath: '\\\\?\\UNC\\server\\SHARE\\é.md' }),
    sample('double-alias', 'alias', false, [0, 0, 0]),
  ]
}
