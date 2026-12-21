// @vitest-environment node
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DB_SCHEMA, DB_POST_MIGRATION_STATEMENTS, splitDatabaseSchemaStatements } from '@/services/database/schema'

const mocks = vi.hoisted(() => ({ web: false, database: null as unknown as { select: <T>(sql: string, params?: unknown[]) => Promise<T[]> }, invoke: vi.fn() }))
vi.mock('@/services/runtimeCapabilities', () => ({ isWebRuntime: () => mocks.web }))
vi.mock('@/services/database/db', () => ({ isDatabaseReady: () => true, getDatabase: () => mocks.database }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }))
import { loadReadingArtifactCenterItemsPage, loadReadingArtifactDocumentSummariesPage, loadReadingArtifactsForRelink, loadWorkspaceRelinkPaths } from '@/services/database/readingArtifactCenter'
import { decodeArtifactOrganization, loadArtifactOrganization, setArtifactOrganization } from '@/services/database/artifactOrganization'

let sqlite: DatabaseSync
beforeEach(() => {
  mocks.web = false
  sqlite = new DatabaseSync(':memory:')
  for (const statement of splitDatabaseSchemaStatements(DB_SCHEMA)) sqlite.exec(statement)
  for (const statement of DB_POST_MIGRATION_STATEMENTS.filter((sql) => sql.includes('organization_delete'))) sqlite.exec(statement)
  mocks.database = { select: async <T,>(sql: string, params: unknown[] = []) => {
    const bindings = Object.fromEntries(params.map((value, index) => [`$${index + 1}`, value]))
    return sqlite.prepare(sql).all(bindings as Record<string, string | number>) as T[]
  } }
  sqlite.exec("INSERT INTO reading_artifact_categories VALUES ('c1', '主题一'), ('c2', '主题二')")
  for (let index = 0; index < 45; index++) {
    sqlite.prepare("INSERT INTO reading_artifacts (id, type, title, content, source_file_path, created_at, updated_at) VALUES (?, 'summary', '匿名摘要', '匿名正文', 'C:/anonymous/note.md', ?, ?)").run(`a${index}`, index, index)
  }
  sqlite.exec("INSERT INTO reading_artifact_organization VALUES ('ai:a0', 1, '[\"c1\",\"c2\"]'), ('ai:a1', 0, '[\"c2\"]')")
  sqlite.exec("INSERT INTO reading_marks (id, document_id, document_path, type, start_block_id, start_block_offset, end_block_id, end_block_offset, start_offset, end_offset, quote, color, created_at, updated_at) VALUES ('m1', 'path:c:/anonymous/note.md', 'C:/anonymous/note.md', 'highlight', 'b1', 0, 'b1', 1, 0, 1, '匿名', 'yellow', 100, 100)")
  sqlite.exec("INSERT INTO reading_artifact_organization VALUES ('mark:m1', 1, '[\"c1\"]')")
})
afterEach(() => sqlite.close())

const options = { view: 'recent' as const, types: ['summary', 'highlight'], limit: 40, offset: 0 }
describe('阅读成果收藏与分类 SQLite 查询', () => {
  it('按来源跨页时仅引用的成果与直接来源使用同一行号排序', async () => {
    const documentPath = 'C:/anonymous/note.md'
    const references = [{ kind: 'local', filePath: documentPath, fileName: 'note.md', startLine: 5, endLine: 5 }]
    sqlite.prepare("UPDATE reading_artifacts SET source_file_path=NULL, structured_content=?, created_at=1600000000000 WHERE id='a0'")
      .run(JSON.stringify({ references }))
    sqlite.exec("UPDATE reading_artifacts SET source_start_line=5, source_end_line=5, created_at=1700000000 WHERE id='a1'")
    for (const offset of [0, 1]) {
      const page = await loadReadingArtifactCenterItemsPage({
        ...options, view: 'detail', documentPath, categoryId: 'c2', sort: 'source', limit: 1, offset,
      })
      expect(page.artifacts.map(item => item.id)).toEqual([offset === 0 ? 'a0' : 'a1'])
      expect(page.hasMore).toBe(offset === 0)
    }
  })

  it.each(['time', 'source'] as const)('AI 成果混合秒和毫秒时按 %s 稳定分页', async (sort) => {
    sqlite.exec(`
      UPDATE reading_artifacts SET created_at=1700000000 WHERE id='a0';
      UPDATE reading_artifacts SET created_at=1600000000000 WHERE id='a1';
    `)
    const ids = []
    for (const offset of [0, 1]) {
      const page = await loadReadingArtifactCenterItemsPage({ ...options, categoryId: 'c2', sort, offset, limit: 1 })
      ids.push(...page.artifacts.map(item => item.id))
    }
    expect(ids).toEqual(sort === 'time' ? ['a0', 'a1'] : ['a1', 'a0'])
  })

  it('文档汇总在取最大值前统一直接来源、引用和独立成果的时间单位', async () => {
    sqlite.exec(`
      UPDATE reading_artifacts SET created_at=1700000000 WHERE id='a0';
      UPDATE reading_artifacts SET created_at=1600000000000 WHERE id='a1';
      UPDATE reading_artifacts SET source_file_path=NULL, created_at=1650000000 WHERE id='a2';
    `)
    const references = [{ kind: 'local', filePath: 'C:/anonymous/ref.md', fileName: 'ref.md', startLine: 1, endLine: 1 }]
    sqlite.prepare("UPDATE reading_artifacts SET structured_content=? WHERE id='a0'").run(JSON.stringify({ references }))
    const { documents } = await loadReadingArtifactDocumentSummariesPage(options)
    expect(documents.map(doc => [doc.documentId, doc.latestCreatedAt])).toEqual([
      ['c:/anonymous/note.md', 1700000000000],
      ['c:/anonymous/ref.md', 1700000000000],
      ['__independent__', 1650000000000],
    ])
  })

  it('相同时间的批注和 AI 成果跨页不重复也不遗漏', async () => {
    sqlite.exec(`
      UPDATE reading_marks SET note='first', note_created_at=1700000000000;
      INSERT INTO reading_marks(id,document_id,document_path,type,start_block_id,start_block_offset,end_block_id,end_block_offset,start_offset,end_offset,quote,color,note,created_at,updated_at,note_created_at)
      SELECT 'M2',document_id,document_path,type,start_block_id,0,end_block_id,1,0,1,quote,color,'second',101,101,note_created_at FROM reading_marks;
      UPDATE reading_artifacts SET created_at=1700000000000 WHERE id IN ('a0','a1');
    `)
    const ids = []
    for (let offset = 0; offset < 4; offset++) {
      const page = await loadReadingArtifactCenterItemsPage({ ...options, types: ['annotation', 'summary'], offset, limit: 1 })
      ids.push(...page.artifacts.map(a => a.id), ...page.marks.map(m => m.id))
    }
    expect(ids).toEqual(['a0', 'a1', 'M2', 'm1'])
  })

  it('按批注首次添加时间分页、合并与汇总，后续编辑不改变排序', async () => {
    sqlite.exec(`
      UPDATE reading_marks SET note='first', note_created_at=1700000000 WHERE id='m1';
      INSERT INTO reading_marks(id,document_id,document_path,type,start_block_id,start_block_offset,end_block_id,end_block_offset,start_offset,end_offset,quote,color,note,created_at,updated_at)
      SELECT 'm2',document_id,document_path,type,start_block_id,0,end_block_id,1,0,1,quote,color,'legacy',1600000000000,1800000000000 FROM reading_marks;
      INSERT INTO reading_mark_events VALUES ('m2',1800000000000);
    `)
    const page = { ...options, types: ['annotation'], limit: 1 }
    expect((await loadReadingArtifactCenterItemsPage(page)).marks[0].id).toBe('m1')
    const older = await loadReadingArtifactCenterItemsPage({ ...page, offset: 1 })
    expect(older.marks[0]).toMatchObject({ id: 'm2', noteUpdatedAt: 1800000000000 })
    const summaries = await loadReadingArtifactDocumentSummariesPage(page)
    expect(summaries.documents[0].latestCreatedAt).toBe(1700000000000)
  })
  it('批量重关联按完整旧路径查询全部成果，覆盖选区并排除仅文件名和失效投影', async () => {
    const selection = { title: '选区', text: '匿名', filePath: 'C:/anonymous/note.md', startLine: 1, endLine: 1, truncated: false, previewOnly: false }
    sqlite.prepare("UPDATE reading_artifacts SET source_file_path=NULL, structured_content=? WHERE id='a0'").run(JSON.stringify({ originalSelections: [selection] }))
    sqlite.prepare("UPDATE reading_artifacts SET source_file_path=NULL, source_file_name='note.md', structured_content=NULL WHERE id='a1'").run()
    sqlite.prepare("UPDATE reading_artifacts SET structured_content=? WHERE id='a2'").run(JSON.stringify({ sourceRelinkProjection: { source: { filePath: 'C:/other/note.md', fileName: 'note.md' }, references: [], citedReferences: [], proofs: [] } }))
    const result = await loadReadingArtifactsForRelink('c:\\ANONYMOUS\\note.md')
    expect(result.marks.map((mark) => mark.id)).toEqual(['m1'])
    expect(result.artifacts).toHaveLength(43)
    expect(result.artifacts.some((artifact) => artifact.id === 'a0')).toBe(true)
    expect(result.artifacts.some((artifact) => artifact.id === 'a1' || artifact.id === 'a2')).toBe(false)
    expect((await loadReadingArtifactsForRelink('C:/other/note.md')).artifacts.map((artifact) => artifact.id)).toEqual(['a2'])
    expect((await loadReadingArtifactsForRelink('\\\\?\\C:\\anonymous\\note.md')).artifacts).toHaveLength(43)
    sqlite.exec("UPDATE reading_artifacts SET source_file_path='C:/École/100%_note.md' WHERE id='a3'")
    sqlite.exec("UPDATE reading_artifacts SET source_file_path='C:/École/100xxnote.md' WHERE id='a4'")
    expect((await loadReadingArtifactsForRelink('c:/école/100%_note.md')).artifacts.map((artifact) => artifact.id)).toEqual(['a3'])
    sqlite.exec("UPDATE reading_artifacts SET source_file_path='C:/İstanbul/note.md' WHERE id='a5'")
    expect((await loadReadingArtifactsForRelink('C:/i̇stanbul/note.md')).artifacts.map((artifact) => artifact.id)).toEqual(['a5'])
    await expect(loadReadingArtifactsForRelink(' ')).rejects.toThrow()
  })
  it('工作区迁移从数据库读取根内去重路径并包含历史选区', async () => {
    const selection = { title: '选区', text: '匿名', filePath: 'C:/anonymous/nested/selection.md', startLine: 1, endLine: 1, truncated: false, previewOnly: false }
    sqlite.prepare("UPDATE reading_artifacts SET source_file_path=NULL, structured_content=? WHERE id='a0'").run(JSON.stringify({ originalSelections: [selection] }))
    sqlite.exec("UPDATE reading_artifacts SET source_file_path='C:/anonymous-other/note.md' WHERE id='a1'")
    const paths = await loadWorkspaceRelinkPaths('C:/anonymous')
    expect(paths.sort()).toEqual(['C:/anonymous/nested/selection.md', 'C:/anonymous/note.md'])
  })
  it('重关联投影用于文档统计和分页筛选，历史选区不会恢复旧来源', async () => {
    const local = { kind: 'local', filePath: 'C:\\moved.md', fileName: 'moved.md', startLine: 3, endLine: 3 }
    const structured = {
      references: [{ ...local, filePath: 'C:/lost.md', fileName: 'lost.md', startLine: 1, endLine: 1 }],
      originalSelections: [{ title: '选区', text: '匿名', filePath: 'C:/lost.md', startLine: 1, endLine: 1, truncated: false, previewOnly: false }],
      sourceRelinkProjection: { source: { filePath: local.filePath, fileName: local.fileName, startLine: 3, endLine: 3 }, references: [local], citedReferences: [local], proofs: [] },
    }
    sqlite.prepare("UPDATE reading_artifacts SET source_file_path='C:/lost.md', source_file_name='lost.md', structured_content=? WHERE id='a0'").run(JSON.stringify(structured))
    const newPage = await loadReadingArtifactCenterItemsPage({ ...options, view: 'detail', documentPath: 'c:/moved.md', collection: 'favorites' })
    expect(newPage.total).toBe(1)
    expect(newPage.artifacts[0].id).toBe('a0')
    const oldPage = await loadReadingArtifactCenterItemsPage({ ...options, view: 'detail', documentPath: 'C:/lost.md' })
    expect(oldPage.total).toBe(0)
    const summaries = await loadReadingArtifactDocumentSummariesPage({ ...options, collection: 'favorites' })
    expect(summaries.documents.some((entry) => entry.filePath === 'C:\\moved.md' && entry.total === 1)).toBe(true)
    expect(summaries.documents.some((entry) => entry.filePath === 'C:/lost.md')).toBe(false)
  })
  it('旧成果仅从可解码选区投影文档，并忽略损坏引用', async () => {
    const metadata = { references: ['损坏', null], originalSelections: [
      { title: '选区', text: '匿名', filePath: 'C:/selection.md', startLine: 1, endLine: 1, truncated: false, previewOnly: false },
      { title: '损坏', filePath: 'C:/invalid.md', startLine: 1, endLine: 1 },
    ] }
    sqlite.prepare("UPDATE reading_artifacts SET source_file_path=NULL, source_file_name=NULL, structured_content=? WHERE id='a0'").run(JSON.stringify(metadata))
    expect((await loadReadingArtifactCenterItemsPage({ ...options, view: 'detail', documentPath: 'C:/selection.md' })).total).toBe(1)
    expect((await loadReadingArtifactCenterItemsPage({ ...options, view: 'detail', documentPath: 'C:/invalid.md' })).total).toBe(0)
    const summaries = await loadReadingArtifactDocumentSummariesPage(options)
    expect(summaries.documents.some((entry) => entry.filePath === 'C:/selection.md')).toBe(true)
    expect(summaries.documents.some((entry) => entry.filePath === 'C:/invalid.md')).toBe(false)
  })
  it('筛选先于分页，能找到首屏之外的 AI 成果和人工成果', async () => {
    const all = await loadReadingArtifactCenterItemsPage(options)
    expect(all.artifacts.some((artifact) => artifact.id === 'a0')).toBe(false)
    const page = await loadReadingArtifactCenterItemsPage({ ...options, collection: 'favorites', categoryId: 'c1' })
    expect(page.total).toBe(2)
    expect(page.artifacts.map((artifact) => artifact.id)).toEqual(['a0'])
    expect(page.marks.map((mark) => mark.id)).toEqual(['m1'])
    const documents = await loadReadingArtifactDocumentSummariesPage({ ...options, collection: 'favorites', categoryId: 'c1' })
    expect(documents.documents[0]).toMatchObject({ total: 2, highlights: 1, aiArtifacts: 1 })
  })
  it('未分类包含没有整理记录的旧成果；分类可与搜索和文档筛选叠加', async () => {
    const unclassified = await loadReadingArtifactCenterItemsPage({ ...options, collection: 'unclassified' })
    expect(unclassified.total).toBe(43)
    const page = await loadReadingArtifactCenterItemsPage({ ...options, view: 'detail', documentPath: 'C:/anonymous/note.md', query: '匿名', categoryId: 'c2' })
    expect(page.total).toBe(2)
    expect(page.artifacts.map((artifact) => artifact.id)).toEqual(['a1', 'a0'])
    const injection = await loadReadingArtifactCenterItemsPage({ ...options, categoryId: "c1' OR 1=1 --" })
    expect(injection.total).toBe(0)
  })
  it('删除源成果仅清理对应整理信息，保留其他成果及分类', async () => {
    sqlite.exec("DELETE FROM reading_artifacts WHERE id = 'a0'; DELETE FROM reading_marks WHERE id = 'm1'")
    const snapshot = await loadArtifactOrganization()
    expect(snapshot.entries.map((entry) => entry.artifactKey)).toEqual(['ai:a1'])
    expect(snapshot.categories).toHaveLength(2)
  })
  it('拒绝损坏的整理数据，收藏命令只修改指定字段', async () => {
    expect(() => decodeArtifactOrganization({ artifact_key: 'ai:a0', favorite: 1, category_ids: '[1]' })).toThrow()
    await setArtifactOrganization('ai:a0', { favorite: false })
    expect(mocks.invoke).toHaveBeenCalledWith('set_reading_artifact_organization', { artifactKey: 'ai:a0', favorite: false, categoryIds: null })
  })
  it('Web 误调用拒绝整理能力，不发送原生写入', async () => {
    mocks.web = true
    await expect(setArtifactOrganization('ai:a0', { favorite: true })).rejects.toMatchObject({ name: 'UnsupportedCapabilityError' })
    await expect(loadArtifactOrganization()).rejects.toMatchObject({ name: 'UnsupportedCapabilityError' })
    expect(mocks.invoke).not.toHaveBeenCalled()
  })
})
