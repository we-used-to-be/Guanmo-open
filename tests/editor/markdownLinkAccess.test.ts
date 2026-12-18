import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ read: vi.fn(), grant: vi.fn(), info: vi.fn() }))
vi.mock('@/hooks/useTauri', () => ({
  isTauri: () => true, readFile: mocks.read, requestSelectedPathAccess: mocks.grant,
  waitForFileAccessRestore: async () => {}, prepareMarkdownImage: vi.fn(),
}))
vi.mock('@/services/runtimeCapabilities', () => ({ isWebRuntime: () => false }))
vi.mock('@/services/toast', () => ({ toast: { info: mocks.info } }))
vi.mock('@tauri-apps/api/core', () => ({ convertFileSrc: vi.fn() }))
vi.mock('@/services/rag/indexer', () => ({ scheduleMarkdownDocumentIndex: vi.fn() }))

beforeEach(() => {
  vi.resetModules()
  vi.clearAllMocks()
  mocks.read.mockReset().mockRejectedValue(new Error('outside the selected workspace'))
  mocks.grant.mockReset().mockResolvedValue(false)
})

describe('document link authorization hint', () => {
  async function follow(name: string, source = 'E:/docs/guide.md') {
    const { followMarkdownLink } = await import('@/services/markdownLinkActions')
    return followMarkdownLink(name, source, name, vi.fn())
  }

  it('counts authorization failures by source, ignores other errors, and only shows once', async () => {
    mocks.read.mockRejectedValueOnce(new Error('file not found'))
    await expect(follow('missing.md')).rejects.toThrow('file not found')
    await expect(follow('one.md')).rejects.toThrow('重新授权已取消')
    await expect(follow('other.md', 'E:/docs/other.md')).rejects.toThrow('重新授权已取消')
    expect(mocks.info).not.toHaveBeenCalled()
    await expect(follow('two.md', 'e:\\docs\\GUIDE.md')).rejects.toThrow('重新授权已取消')
    expect(mocks.info).toHaveBeenCalledTimes(1)
    await expect(follow('three.md')).rejects.toThrow('重新授权已取消')
    expect(mocks.info).toHaveBeenCalledTimes(1)
    expect(mocks.grant).toHaveBeenCalledTimes(4)
  })

  it('keeps the file selection and retries the original read after authorization', async () => {
    await expect(follow('one.md')).rejects.toThrow('重新授权已取消')
    mocks.grant.mockResolvedValue(true)
    mocks.read.mockRejectedValueOnce(new Error('outside the selected workspace')).mockResolvedValue('content')
    await follow('two.md')
    expect(mocks.grant).toHaveBeenLastCalledWith('E:/docs/two.md')
    expect(mocks.info).toHaveBeenCalledTimes(1)
  })

  it('waits for the file selector to close and preserves selection errors', async () => {
    await expect(follow('one.md')).rejects.toThrow('重新授权已取消')
    let rejectSelection!: (error: Error) => void
    mocks.grant.mockReturnValueOnce(new Promise((_resolve, reject) => { rejectSelection = reject }))
    const result = follow('two.md')
    await vi.waitFor(() => expect(mocks.grant).toHaveBeenCalledTimes(2))
    expect(mocks.info).not.toHaveBeenCalled()
    rejectSelection(new Error('请选择原文件以恢复访问权限'))
    await expect(result).rejects.toThrow('请选择原文件以恢复访问权限')
    expect(mocks.info).toHaveBeenCalledTimes(1)
  })
})
