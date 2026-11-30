import { afterEach, describe, expect, it, vi } from 'vitest'
import { saveDocument } from '@/services/documentSave'
import { useEditorStore } from '@/stores/editorStore'
import {
  browserFileExists,
  clearBrowserFileSession,
  createBrowserFile,
  createBrowserFolder,
  listBrowserDirectory,
  openBrowserFile,
  readBrowserFile,
  registerBrowserDirectoryHandle,
  registerBrowserFile,
  registerBrowserFileHandle,
  requestBrowserFileWritePermission,
  removeBrowserEntry,
  renameBrowserFile,
  supportsBrowserFileRename,
  writeBrowserBinaryFile,
  writeBrowserFile,
  selectBrowserSaveTarget,
} from '@/services/browserFileSystem'

type FakeFileHandle = {
  kind: 'file'
  name: string
  text: string
  getFile: () => Promise<File>
  createWritable: () => Promise<{ write: (value: string) => Promise<void>; close: () => Promise<void> }>
  queryPermission?: (descriptor: { mode: 'readwrite' }) => Promise<PermissionState>
  requestPermission?: (descriptor: { mode: 'readwrite' }) => Promise<PermissionState>
  move?: (nextName: string) => Promise<void>
}

type FakeDirectoryHandle = {
  kind: 'directory'
  name: string
  entriesMap: Map<string, FakeFileHandle | FakeDirectoryHandle>
  getFileHandle: (name: string, options?: { create?: boolean }) => Promise<FakeFileHandle>
  getDirectoryHandle: (name: string, options?: { create?: boolean }) => Promise<FakeDirectoryHandle>
  removeEntry: (name: string) => Promise<void>
  entries: () => AsyncIterableIterator<[string, FakeFileHandle | FakeDirectoryHandle]>
}

function makeFile(name: string, text = ''): FakeFileHandle {
  const handle: FakeFileHandle = {
    kind: 'file',
    name,
    text,
    getFile: async () => new File([handle.text], name, { type: 'text/markdown' }),
    createWritable: async () => ({
      write: async (value: string) => { handle.text = value },
      close: async () => undefined,
    }),
  }
  return handle
}

function makeDirectory(name: string, entriesMap = new Map<string, FakeFileHandle | FakeDirectoryHandle>()): FakeDirectoryHandle {
  const directory: FakeDirectoryHandle = {
    kind: 'directory',
    name,
    entriesMap,
    getFileHandle: async (entryName, options) => {
      const existing = directory.entriesMap.get(entryName)
      if (existing?.kind === 'file') return existing
      if (!options?.create) throw new Error('not found')
      const file = makeFile(entryName)
      directory.entriesMap.set(entryName, file)
      return file
    },
    getDirectoryHandle: async (entryName, options) => {
      const existing = directory.entriesMap.get(entryName)
      if (existing?.kind === 'directory') return existing
      if (!options?.create) throw new Error('not found')
      const child = makeDirectory(entryName)
      directory.entriesMap.set(entryName, child)
      return child
    },
    removeEntry: async (entryName) => {
      if (!directory.entriesMap.delete(entryName)) throw new Error('not found')
    },
    async *entries() {
      yield* directory.entriesMap.entries()
    },
  }
  return directory
}

afterEach(() => {
  clearBrowserFileSession()
  vi.unstubAllGlobals()
})

describe('browser file system session adapter', () => {
  it('选择另存为目标不提前写入，重复句柄保持同一虚拟身份', async () => {
    const file = makeFile('target.md', 'old')
    const createWritable = vi.spyOn(file, 'createWritable')
    vi.stubGlobal('showSaveFilePicker', vi.fn().mockResolvedValue(file))
    const first = await selectBrowserSaveTarget()
    const second = await selectBrowserSaveTarget()
    expect(first?.path).toBe(second?.path)
    expect(createWritable).not.toHaveBeenCalled()
    await writeBrowserFile(first!.path, 'new')
    expect(file.text).toBe('new')
  })

  it('对文件选择器打开的文件请求原位写入权限', async () => {
    const file = makeFile('source.md', '# old')
    const requestPermission = vi.fn().mockResolvedValue('granted')
    file.requestPermission = requestPermission
    vi.stubGlobal('showOpenFilePicker', vi.fn().mockResolvedValue([file]))

    const opened = await openBrowserFile()
    const permission = requestBrowserFileWritePermission(opened!.path)

    expect(requestPermission).toHaveBeenCalledWith({ mode: 'readwrite' })
    await expect(permission).resolves.toBe('granted')
    await writeBrowserFile(opened!.path, '# changed')
    expect(file.text).toBe('# changed')
  })

  it.each(['prompt', 'denied', 'no-handle', 'granted', 'write-failed'] as const)('自动保存只写入已有权限的文件 (%s)', async (scenario) => {
    const file = makeFile('autosave.md', '# old')
    const createWritable = vi.spyOn(file, 'createWritable')
    const queryPermission = vi.fn().mockResolvedValue(scenario === 'write-failed' ? 'granted' : scenario)
    if (scenario === 'write-failed') createWritable.mockRejectedValue(new DOMException('Permission revoked', 'NotAllowedError'))
    const requestPermission = vi.fn()
    file.queryPermission = queryPermission
    file.requestPermission = requestPermission
    const download = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    vi.stubGlobal('showOpenFilePicker', vi.fn())
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL() { return 'blob:anonymous' }
      static revokeObjectURL() {}
    })
    const opened = scenario === 'no-handle'
      ? await registerBrowserFile(await file.getFile())
      : await registerBrowserFileHandle(file)
    const editor = useEditorStore.getState()
    editor.addTab(opened.path, opened.name, opened.content)
    const id = useEditorStore.getState().activeTabId!
    editor.updateTabContent(id, '# changed')

    try {
      const result = saveDocument(id, 'auto')
      const written = scenario === 'granted'
      if (scenario === 'write-failed') await expect(result).rejects.toMatchObject({ name: 'NotAllowedError' })
      else await expect(result).resolves.toMatchObject({ status: written ? 'written' : 'cancelled', currentSaved: written })
      if (scenario !== 'no-handle') expect(queryPermission).toHaveBeenCalledWith({ mode: 'readwrite' })
      expect(createWritable).toHaveBeenCalledTimes(written || scenario === 'write-failed' ? 1 : 0)
      expect(requestPermission).not.toHaveBeenCalled()
      expect(download).not.toHaveBeenCalled()
      expect(useEditorStore.getState().tabs.find((tab) => tab.id === id)).toMatchObject({ content: '# changed', modified: !written })
      if (scenario === 'no-handle') {
        await expect(saveDocument(id)).resolves.toMatchObject({ status: 'downloaded', currentSaved: false })
        expect(download).toHaveBeenCalledOnce()
      }
    } finally {
      editor.closeTab(id)
      download.mockRestore()
    }
  })

  it('同一磁盘文件的不同句柄通过 isSameEntry 共享身份', async () => {
    const first = makeFile('target.md')
    const second = { ...makeFile('target.md'), isSameEntry: async () => true }
    vi.stubGlobal('showSaveFilePicker', vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(second))
    expect((await selectBrowserSaveTarget())?.path).toBe((await selectBrowserSaveTarget())?.path)
  })
  it('lists, reads, writes, creates and removes entries without persisting handles', async () => {
    const rootHandle = makeDirectory('workspace', new Map([
      ['notes.md', makeFile('notes.md', '# old')],
      ['assets', makeDirectory('assets')],
    ]))
    const root = registerBrowserDirectoryHandle(rootHandle)
    const workspaceRootPath = root.path.replace(/\/$/, '')

    await expect(listBrowserDirectory(workspaceRootPath)).resolves.toEqual([
      { name: 'notes.md', isDirectory: false, isFile: true },
      { name: 'assets', isDirectory: true, isFile: false },
    ])
    const filePath = `${root.path}notes.md`
    await expect(readBrowserFile(filePath)).resolves.toBe('# old')
    await writeBrowserFile(filePath, '# new')
    await expect(readBrowserFile(filePath)).resolves.toBe('# new')

    const folderPath = await createBrowserFolder(root.path, 'drafts')
    const createdPath = await createBrowserFile(folderPath, 'todo.md')
    await writeBrowserFile(createdPath, '- item')
    await expect(browserFileExists(createdPath)).resolves.toBe(true)
    await writeBrowserBinaryFile(createdPath, new Uint8Array([35, 32, 98, 105, 110]))
    await expect(readBrowserFile(createdPath)).resolves.toContain('# bin')
    await removeBrowserEntry(createdPath)
    await expect(browserFileExists(createdPath)).resolves.toBe(false)
  })

  it('only renames when the browser exposes FileSystemHandle.move', async () => {
    const rootEntries = new Map<string, FakeFileHandle | FakeDirectoryHandle>()
    const file = makeFile('before.md', 'content')
    rootEntries.set(file.name, file)
    const rootHandle = makeDirectory('workspace', rootEntries)
    file.move = async (nextName) => {
      rootEntries.delete(file.name)
      file.name = nextName
      rootEntries.set(nextName, file)
    }
    vi.stubGlobal('FileSystemHandle', { prototype: { move: vi.fn() } })
    const root = registerBrowserDirectoryHandle(rootHandle)
    const nextPath = await renameBrowserFile(`${root.path}before.md`, 'after.md')
    expect(supportsBrowserFileRename()).toBe(true)
    expect(nextPath).toBe(`${root.path}after.md`)
    await expect(readBrowserFile(nextPath)).resolves.toBe('content')

    vi.stubGlobal('FileSystemHandle', undefined)
    await expect(renameBrowserFile(nextPath, 'final.md')).rejects.toThrow('不支持安全重命名')
  })

  it('clears all virtual paths and handles at session end', async () => {
    const root = registerBrowserDirectoryHandle(makeDirectory('workspace'))
    clearBrowserFileSession()
    await expect(listBrowserDirectory(root.path)).rejects.toThrow('工作区已失效')
  })

  it('falls back to a single-file picker when File System Access is unavailable', async () => {
    Object.defineProperty(window, 'showOpenFilePicker', { configurable: true, value: undefined })
    const file = new File(['# fallback'], 'fallback.md', { type: 'text/markdown' })
    vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(function (this: HTMLInputElement) {
      Object.defineProperty(this, 'files', { configurable: true, value: [file] })
      this.onchange?.(new Event('change'))
    })

    await expect(openBrowserFile()).resolves.toMatchObject({ name: 'fallback.md', content: '# fallback' })
  })
})
