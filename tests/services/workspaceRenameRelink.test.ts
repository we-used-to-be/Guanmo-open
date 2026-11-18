import { beforeEach, expect, it, vi } from 'vitest'
import type { FileNode } from '@/services/fileTree'
import { relinkWorkspaceRenames } from '@/services/workspaceRenameRelink'

const mocks = vi.hoisted(() => ({
  paths: vi.fn(),
  exists: vi.fn(),
  inspect: vi.fn(),
  prepare: vi.fn(),
  commit: vi.fn(),
  apply: vi.fn(),
  tabs: vi.fn(),
}))
vi.mock('@/hooks/useTauri', () => ({ fileExists: mocks.exists, inspectWorkspaceRelinkCandidate: mocks.inspect }))
vi.mock('@/services/database/readingArtifactCenter', () => ({ loadWorkspaceRelinkPaths: mocks.paths }))
vi.mock('@/services/readingArtifactCenter', () => ({
  prepareReadingRelinkBatchForCandidate: mocks.prepare,
  commitReadingRelinkBatch: mocks.commit,
}))
vi.mock('@/stores/editorStore', () => ({ useEditorStore: { getState: () => ({ tabs: mocks.tabs() }) } }))
vi.mock('@/stores/readingMarksStore', () => ({ useReadingMarksStore: { getState: () => ({ applyRelink: mocks.apply }) } }))
vi.mock('@/stores/readingArtifactsStore', () => ({ useReadingArtifactsStore: { getState: () => ({ applyRelink: vi.fn() }) } }))

const root = 'D:/workspace'
function file(name: string, fileIdentity?: string): FileNode {
  return { name, path: `${root}/${name}`, type: 'file', fileIdentity }
}
const original = file('before.md', 'same-file')
const renamed = file('after.md', 'same-file')
const candidate = { displayPath: renamed.path }
const groups = [{ locations: [{ anchor: {} }] }]
const mark = { id: 'mark-a' }

beforeEach(() => {
  vi.resetAllMocks()
  mocks.paths.mockResolvedValue([original.path])
  mocks.exists.mockResolvedValue(false)
  mocks.tabs.mockReturnValue([])
  mocks.inspect.mockResolvedValue(candidate)
  mocks.prepare.mockResolvedValue(groups)
  mocks.commit.mockResolvedValue([{ kind: 'mark', mark }])
})

it('matches an observed rename by identity, verifies the source, and applies the saved batch', async () => {
  await relinkWorkspaceRenames(root, [original], [renamed, file('copy.md', 'different-file')], () => true)
  expect(mocks.inspect).toHaveBeenCalledWith(root, renamed.name)
  expect(mocks.prepare).toHaveBeenCalledWith(original.path, renamed.path, candidate)
  expect(mocks.commit).toHaveBeenCalledWith(groups, original.fileIdentity)
  expect(mocks.apply).toHaveBeenCalledWith(original.path, mark)
})

it('skips ambiguous identities, copies, and reused paths', async () => {
  await relinkWorkspaceRenames(root, [original], [renamed, file('other.md', 'same-file')], () => true)
  await relinkWorkspaceRenames(root, [original], [file('copy.md', 'different-file')], () => true)
  await relinkWorkspaceRenames(root, [original], [renamed, file(original.name, 'reused')], () => true)
  expect(mocks.paths).not.toHaveBeenCalled()
})

it('keeps the original source if a draft appears before commit or no anchor matches', async () => {
  mocks.tabs.mockReturnValueOnce([]).mockReturnValueOnce([{ modified: true, filePath: renamed.path }])
  await relinkWorkspaceRenames(root, [original], [renamed], () => true)
  mocks.prepare.mockResolvedValueOnce([{ locations: [{ anchor: null }] }])
  await relinkWorkspaceRenames(root, [original], [renamed], () => true)
  expect(mocks.commit).not.toHaveBeenCalled()
})
