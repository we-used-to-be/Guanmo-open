import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ rename: vi.fn(), renamePath: vi.fn(), prepare: vi.fn(), commit: vi.fn(), warning: vi.fn(), applyMark: vi.fn(), applyAi: vi.fn(), tabs: [] as Array<{ filePath: string; modified: boolean }> }))
vi.mock('@/stores/editorStore', () => ({ useEditorStore: { getState: () => ({ tabs: mocks.tabs, renameFilePath: mocks.renamePath }) } }))
vi.mock('@/services/fileSystem', () => ({ fileExistsEntry: vi.fn().mockResolvedValue(false), renameFileEntryInFileSystem: mocks.rename }))
vi.mock('@/hooks/useTauri', () => ({ basenamePath: async (path: string) => path.split('/').pop(), dirnamePath: async () => 'C:/work', joinPath: async (dir: string, name: string) => `${dir}/${name}` }))
vi.mock('@/services/readingArtifactCenter', () => ({ prepareReadingRelinkBatch: mocks.prepare, commitReadingRelinkBatch: mocks.commit }))
vi.mock('@/stores/readingMarksStore', () => ({ useReadingMarksStore: { getState: () => ({ applyRelink: mocks.applyMark }) } }))
vi.mock('@/stores/readingArtifactsStore', () => ({ useReadingArtifactsStore: { getState: () => ({ applyRelink: mocks.applyAi }) } }))
vi.mock('@/services/toast', () => ({ toast: { warning: mocks.warning } }))
vi.mock('@/services/documentSave', () => ({ saveDocumentAs: vi.fn(), saveDocumentCopy: vi.fn() }))
vi.mock('@/services/persistedFileAccess', () => ({ readRememberedFile: vi.fn() }))
import { renameFileEntry } from '@/services/fileEntryActions'

describe('文件重命名后同步阅读来源', () => {
  beforeEach(() => { vi.clearAllMocks(); mocks.tabs = []; mocks.rename.mockResolvedValue(undefined) })
  it('改名成功后只提交核验通过的成果', async () => {
    const groups = [{ locations: [{ anchor: {} }] }, { locations: [{ anchor: null }] }]
    mocks.prepare.mockResolvedValue(groups)
    mocks.commit.mockResolvedValue([{ kind: 'mark', mark: { id: 'm' } }])
    expect(await renameFileEntry('C:/work/old.md', 'new.md')).toBe('C:/work/new.md')
    expect(mocks.renamePath).toHaveBeenCalledWith('C:/work/old.md', 'C:/work/new.md', 'new.md')
    expect(mocks.commit).toHaveBeenCalledWith([groups[0]])
    expect(mocks.applyMark).toHaveBeenCalledWith('C:/work/old.md', { id: 'm' })
    expect(mocks.warning).toHaveBeenCalledWith(expect.stringContaining('部分来源无法定位'))
  })
  it('关联失败后保留已完成的文件改名并提示旧新路径', async () => {
    mocks.prepare.mockRejectedValue(new Error('数据库暂不可用'))
    expect(await renameFileEntry('C:/work/old.md', 'new.md')).toBe('C:/work/new.md')
    expect(mocks.rename).toHaveBeenCalledTimes(1)
    expect(mocks.renamePath).toHaveBeenCalledTimes(1)
    expect(mocks.warning).toHaveBeenCalledWith(expect.stringContaining('C:/work/old.md → C:/work/new.md'))
  })
})
