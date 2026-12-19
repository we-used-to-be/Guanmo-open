/**
 * Tauri API integration layer.
 * Uses policy-checked Rust commands and @tauri-apps/plugin-dialog in Tauri.
 * Falls back gracefully when running in web browser.
 */

let _isTauri = false

export function isTauri(): boolean {
  _isTauri =
    typeof window !== 'undefined' &&
    (typeof (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ !== 'undefined' ||
      typeof (window as unknown as Record<string, unknown>).__TAURI__ !== 'undefined')
  return _isTauri
}

// --- File System ---

function toNativeFilePath(path: string): string {
  if (/^[a-zA-Z]:[\\/]/.test(path) || /^\\\\/.test(path) || /^\/\//.test(path)) {
    return path.replace(/\//g, '\\')
  }
  return path
}

export interface FileAccessRestoreStatus {
  restoreSucceeded: boolean
  legacyMigrationCompleted: boolean
  workspaceCount: number
  selectedFileCount: number
  pendingCount: number
}

const WEB_FILE_ACCESS_RESTORE_STATUS: FileAccessRestoreStatus = {
  restoreSucceeded: true,
  legacyMigrationCompleted: true,
  workspaceCount: 0,
  selectedFileCount: 0,
  pendingCount: 0,
}

let fileAccessRestorePromise: Promise<FileAccessRestoreStatus> | null = null

export function waitForFileAccessRestore(): Promise<FileAccessRestoreStatus> {
  if (!isTauri()) return Promise.resolve(WEB_FILE_ACCESS_RESTORE_STATUS)
  if (!fileAccessRestorePromise) {
    fileAccessRestorePromise = import('@tauri-apps/api/core').then(({ invoke }) =>
      invoke<FileAccessRestoreStatus>('wait_for_file_access_restore')
    )
  }
  return fileAccessRestorePromise
}

export interface ReadFileOptions {
  maxBytes?: number
}

export interface ReadingRelinkCandidate {
  canonicalPath: string
  displayPath: string
  content: string
  contentHash: string
}

/** 仅检查系统选择器授权的 Markdown 文件，不打开或修改标签页。 */
export async function inspectReadingRelinkCandidate(path: string): Promise<ReadingRelinkCandidate> {
  if (!isTauri()) {
    const { UnsupportedCapabilityError } = await import('@/services/externalHttp')
    throw new UnsupportedCapabilityError('文件相关能力')
  }
  await waitForFileAccessRestore()
  const { invoke } = await import('@tauri-apps/api/core')
  return invoke('inspect_reading_relink_candidate', { path: toNativeFilePath(path) })
}

export async function inspectLegacyMarkCandidate(path: string): Promise<[ReadingRelinkCandidate, string]> {
  if (!isTauri()) {
    const { UnsupportedCapabilityError } = await import('@/services/externalHttp')
    throw new UnsupportedCapabilityError('文件相关能力')
  }
  await waitForFileAccessRestore()
  const { invoke } = await import('@tauri-apps/api/core')
  return invoke('inspect_legacy_mark_candidate', { path: toNativeFilePath(path) })
}

export async function commitLegacyMarkMigration(
  path: string,
  candidate: ReadingRelinkCandidate,
  fileIdentity: string,
  requests: Array<{ id: string; expectedSnapshot: string; anchor: import('@/services/readingMarks').ReadingMarkAnchor }>,
  expectedMarkSnapshots: string[],
): Promise<number> {
  if (!isTauri()) {
    const { UnsupportedCapabilityError } = await import('@/services/externalHttp')
    throw new UnsupportedCapabilityError('文件相关能力')
  }
  await waitForFileAccessRestore()
  const { invoke } = await import('@tauri-apps/api/core')
  return invoke('commit_legacy_mark_migration', {
    path: toNativeFilePath(path), canonicalPath: candidate.canonicalPath, contentHash: candidate.contentHash, fileIdentity, requests, expectedMarkSnapshots,
  })
}

export async function inspectWorkspaceRelinkCandidate(root: string, relativePath: string): Promise<ReadingRelinkCandidate> {
  if (!isTauri()) {
    const { UnsupportedCapabilityError } = await import('@/services/externalHttp')
    throw new UnsupportedCapabilityError('文件相关能力')
  }
  await waitForFileAccessRestore()
  const { invoke } = await import('@tauri-apps/api/core')
  return invoke('inspect_workspace_relink_candidate', { root: toNativeFilePath(root), relativePath })
}

export interface SourceSearchMatch {
  line: number
  column: number
  before: string
  matched: string
  after: string
}

export interface WorkspaceSearchResult {
  files: { relativePath: string; version: string; matches: SourceSearchMatch[] }[]
  tooLarge: number
  unreadable: number
  invalidUtf8: number
  scanLimited: boolean
  resultsLimited: boolean
  timedOut: boolean
}

export async function searchRelinkCandidates(rootPath: string, contentHash: string, requestId: string, signal: AbortSignal) {
  const invoke = await workspaceSearchInvoke()
  await waitForFileAccessRestore()
  signal.throwIfAborted()
  const cancel = () => { void invoke('cancel_relink_search', { requestId }).catch(() => {}) }
  signal.addEventListener('abort', cancel, { once: true })
  try {
    const result = await invoke<WorkspaceSearchResult>('search_relink_candidates', {
      rootPath: toNativeFilePath(rootPath), contentHash, requestId,
    })
    signal.throwIfAborted()
    return result
  } finally {
    signal.removeEventListener('abort', cancel)
  }
}

async function workspaceSearchInvoke() {
  if (!isTauri()) {
    const { UnsupportedCapabilityError } = await import('@/services/externalHttp')
    throw new UnsupportedCapabilityError('workspace-search')
  }
  const { invoke } = await import('@tauri-apps/api/core')
  return invoke
}

export async function searchWorkspace(rootPath: string, query: string, requestId: string, signal: AbortSignal) {
  const invoke = await workspaceSearchInvoke()
  await waitForFileAccessRestore()
  signal.throwIfAborted()
  const cancel = () => { void invoke('cancel_workspace_search', { requestId }).catch(() => {}) }
  signal.addEventListener('abort', cancel, { once: true })
  try {
    return await invoke<WorkspaceSearchResult>('search_workspace', {
      rootPath: toNativeFilePath(rootPath), query, requestId,
    })
  } finally {
    signal.removeEventListener('abort', cancel)
  }
}

export async function readWorkspaceSearchMatch(rootPath: string, relativePath: string) {
  const invoke = await workspaceSearchInvoke()
  await waitForFileAccessRestore()
  return invoke<{ path: string; content: string; version: string }>('read_workspace_search_match', {
    rootPath: toNativeFilePath(rootPath), relativePath,
  })
}

export async function readFile(path: string, options: ReadFileOptions = {}): Promise<string> {
  if (!isTauri()) throw new Error('Not running in Tauri')
  await waitForFileAccessRestore()
  const nativePath = toNativeFilePath(path)
  const { invoke } = await import('@tauri-apps/api/core')
  const payload: { path: string; maxBytes?: number } = { path: nativePath }
  if (options.maxBytes !== undefined) payload.maxBytes = options.maxBytes
  const startedAt = performance.now()
  try {
    const content = await invoke<string>('read_text_file_by_path', payload)
    const durationMs = performance.now() - startedAt
    if (durationMs >= 200) {
      void import('@/services/productionDiagnostics').then(({ recordDiagnostic }) =>
        recordDiagnostic('file.read_slow', 'slow', durationMs)).catch(() => undefined)
    }
    return content
  } catch (error) {
    void import('@/services/productionDiagnostics').then(({ recordDiagnostic }) =>
      recordDiagnostic('file.read_failed', 'error', performance.now() - startedAt)).catch(() => undefined)
    throw error
  }
}

export interface LegacyFileAccessMigrationResult {
  status: 'migrated' | 'already_migrated'
  workspaceCount: number
  fileCount: number
  ignoredCount: number
  pendingCount: number
}

export async function migrateLegacyFileAccessPaths(
  workspacePaths: string[],
  filePaths: string[]
): Promise<LegacyFileAccessMigrationResult> {
  if (!isTauri()) throw new Error('Not running in Tauri')
  await waitForFileAccessRestore()
  const { invoke } = await import('@tauri-apps/api/core')
  return invoke<LegacyFileAccessMigrationResult>('migrate_legacy_file_access', {
    workspacePaths: workspacePaths.map(toNativeFilePath),
    filePaths: filePaths.map(toNativeFilePath),
  })
}

async function authorizeSelectedPath(path: string): Promise<void> {
  if (!isTauri()) throw new Error('Not running in Tauri')
  await waitForFileAccessRestore()
  const nativePath = toNativeFilePath(path)
  const { invoke } = await import('@tauri-apps/api/core')
  await invoke<void>('authorize_selected_path', { path: nativePath })
}

export async function authorizeDroppedPaths(paths: string[]): Promise<void> {
  for (const path of paths) {
    await authorizeSelectedPath(path)
  }
}

async function authorizeWorkspacePath(path: string): Promise<void> {
  if (!isTauri()) throw new Error('Not running in Tauri')
  await waitForFileAccessRestore()
  const nativePath = toNativeFilePath(path)
  const { invoke } = await import('@tauri-apps/api/core')
  await invoke<void>('authorize_workspace_path', { path: nativePath })
}

export async function prepareMarkdownAssetsDir(markdownPath: string): Promise<void> {
  if (!isTauri()) throw new Error('Not running in Tauri')
  await waitForFileAccessRestore()
  const nativePath = toNativeFilePath(markdownPath)
  const { invoke } = await import('@tauri-apps/api/core')
  await invoke<void>('prepare_markdown_assets_dir', { markdownPath: nativePath })
}

export async function prepareMarkdownImage(markdownPath: string, imagePath: string): Promise<string> {
  if (!isTauri()) throw new Error('Not running in Tauri')
  await waitForFileAccessRestore()
  const { invoke } = await import('@tauri-apps/api/core')
  return invoke<string>('prepare_markdown_image', {
    markdownPath: toNativeFilePath(markdownPath),
    imagePath: toNativeFilePath(imagePath),
  })
}

export async function writeFile(path: string, content: string): Promise<void> {
  if (!isTauri()) throw new Error('Not running in Tauri')
  await waitForFileAccessRestore()
  const nativePath = toNativeFilePath(path)
  const { invoke } = await import('@tauri-apps/api/core')
  try {
    return await invoke<void>('write_text_file_by_path', { path: nativePath, content })
  } catch (error) {
    void import('@/services/productionDiagnostics').then(({ recordDiagnostic }) =>
      recordDiagnostic('file.write_failed', 'error')).catch(() => undefined)
    throw error
  }
}

export async function readBinaryFile(path: string, options: ReadFileOptions = {}): Promise<Uint8Array> {
  if (!isTauri()) throw new Error('Not running in Tauri')
  await waitForFileAccessRestore()
  const nativePath = toNativeFilePath(path)
  const { invoke } = await import('@tauri-apps/api/core')
  const bytes = await invoke<number[]>('read_binary_file_by_path', { path: nativePath, maxBytes: options.maxBytes })
  return new Uint8Array(bytes)
}

export async function writeBinaryFile(path: string, content: Uint8Array): Promise<void> {
  if (!isTauri()) throw new Error('Not running in Tauri')
  await waitForFileAccessRestore()
  const nativePath = toNativeFilePath(path)
  const { invoke } = await import('@tauri-apps/api/core')
  return invoke<void>('write_binary_file_by_path', { path: nativePath, content: Array.from(content) })
}

export interface LocalBackgroundRecord {
  id: string
  label: string
  extension: string
}

export interface BackgroundLibraryRecord {
  downloadedOfficialIds: string[]
  localBackgrounds: LocalBackgroundRecord[]
}

export async function listReadingBackgrounds(): Promise<BackgroundLibraryRecord> {
  if (!isTauri()) throw new Error('Not running in Tauri')
  const { invoke } = await import('@tauri-apps/api/core')
  return invoke<BackgroundLibraryRecord>('list_reading_backgrounds')
}

const MAX_BACKGROUND_BYTES = 20 * 1024 * 1024
const backgroundReads = new Map<string, Promise<ArrayBuffer>>()
const thumbnailReads = new Map<string, Promise<ArrayBuffer>>()

function invalidateBackgroundReads(id: string): void {
  backgroundReads.delete(id)
  thumbnailReads.delete(id)
}

function backgroundBuffer(bytes: unknown): ArrayBuffer {
  if (bytes instanceof ArrayBuffer && bytes.byteLength > 0 && bytes.byteLength <= MAX_BACKGROUND_BYTES) {
    return bytes
  }
  // Tauri can serialize Raw as a byte array in its postMessage fallback.
  if (Array.isArray(bytes) && bytes.length > 0 && bytes.length <= MAX_BACKGROUND_BYTES) {
    const result = new Uint8Array(bytes.length)
    for (let i = 0; i < result.length; i++) {
      const byte = bytes[i]
      if (!Object.prototype.hasOwnProperty.call(bytes, i) || !Number.isInteger(byte) || byte < 0 || byte > 255) {
        throw new Error('无效的背景图片数据')
      }
      result[i] = byte
    }
    return result.buffer
  }
  throw new Error('无效的背景图片数据')
}

export async function readReadingBackground(id: string, thumbnail = false): Promise<ArrayBuffer> {
  if (!isTauri()) {
    const { UnsupportedCapabilityError } = await import('@/services/externalHttp')
    throw new UnsupportedCapabilityError('阅读背景库')
  }
  const { invoke } = await import('@tauri-apps/api/core')
  // Protection changes supersede the visual revision, not the pending file read.
  const reads = thumbnail ? thumbnailReads : backgroundReads
  const pending = reads.get(id)
  if (pending) return pending
  const read = invoke<unknown>('read_reading_background', { id, thumbnail }).then(backgroundBuffer)
  reads.set(id, read)
  try {
    return await read
  } finally {
    if (reads.get(id) === read) reads.delete(id)
  }
}

export async function importReadingBackgroundFile(path: string, id: string, thumbnail: number[]): Promise<LocalBackgroundRecord> {
  if (!isTauri()) throw new Error('Not running in Tauri')
  await waitForFileAccessRestore()
  const { invoke } = await import('@tauri-apps/api/core')
  const record = await invoke<LocalBackgroundRecord>('import_reading_background', { path: toNativeFilePath(path), id, thumbnail })
  invalidateBackgroundReads(record.id)
  return record
}

export async function deleteReadingBackground(id: string): Promise<void> {
  if (!isTauri()) throw new Error('Not running in Tauri')
  const { invoke } = await import('@tauri-apps/api/core')
  await invoke<void>('delete_reading_background', { id })
  invalidateBackgroundReads(id)
}

export async function downloadReadingBackground(id: string, onProgress: (percent: number) => void): Promise<void> {
  if (!isTauri()) throw new Error('Not running in Tauri')
  const { Channel, invoke } = await import('@tauri-apps/api/core')
  const progress = new Channel<number>()
  progress.onmessage = onProgress
  await invoke<void>('download_reading_background', { id, progress })
  invalidateBackgroundReads(id)
}

export async function createTextFile(path: string): Promise<void> {
  if (!isTauri()) throw new Error('Not running in Tauri')
  await waitForFileAccessRestore()
  const nativePath = toNativeFilePath(path)
  const { invoke } = await import('@tauri-apps/api/core')
  return invoke<void>('create_text_file_by_path', { path: nativePath })
}

export interface DirEntry {
  name: string
  isDirectory: boolean
  isFile: boolean
  fileIdentity?: string
  childPrefix?: string
}

export async function readDir(path: string, includeFileIdentity = false, includeChildPrefix = false): Promise<DirEntry[]> {
  if (!isTauri()) throw new Error('Not running in Tauri')
  await waitForFileAccessRestore()
  const nativePath = toNativeFilePath(path)
  const { invoke } = await import('@tauri-apps/api/core')
  const listing = await invoke<DirEntry[] | { entries: DirEntry[]; childPrefix: string }>('read_dir_by_path', {
    path: nativePath,
    ...(includeFileIdentity ? { includeFileIdentity } : {}),
    ...(includeChildPrefix ? { includeChildPrefix } : {}),
  })
  const entries = Array.isArray(listing) ? listing : listing.entries
  const prefix = includeChildPrefix && !Array.isArray(listing) ? listing.childPrefix : undefined
  const expected = nativePath.endsWith('/') || nativePath.endsWith('\\')
    ? nativePath : nativePath + (nativePath.startsWith('/') ? '/' : '\\')
  return entries.map((e) => ({
    name: e.name,
    isDirectory: e.isDirectory,
    isFile: e.isFile,
    ...(e.fileIdentity ? { fileIdentity: e.fileIdentity } : {}),
    // Unusual names and long Windows paths retain the platform join fallback.
    ...(prefix && prefix === expected && e.name && !/[\\/:\uFFFD]|[. ]$/.test(e.name)
      && (!prefix.endsWith('\\') || prefix.length + e.name.length < 260)
      ? { childPrefix: prefix } : {}),
  }))
}

export async function fileExists(path: string): Promise<boolean> {
  if (!isTauri()) return false
  await waitForFileAccessRestore()
  const nativePath = toNativeFilePath(path)
  const { invoke } = await import('@tauri-apps/api/core')
  return invoke<boolean>('path_exists', { path: nativePath })
}

export async function reviewDocumentAccessible(path: string): Promise<boolean> {
  if (!isTauri()) return false
  await waitForFileAccessRestore()
  const { invoke } = await import('@tauri-apps/api/core')
  return invoke<boolean>('review_document_accessible', { path: toNativeFilePath(path) })
}

export async function revealFileInFolder(path: string): Promise<void> {
  if (!isTauri()) throw new Error('Not running in Tauri')
  await waitForFileAccessRestore()
  const nativePath = toNativeFilePath(path)
  const { invoke } = await import('@tauri-apps/api/core')
  await invoke<void>('reveal_file_in_folder', { path: nativePath })
}

export async function createDir(path: string): Promise<void> {
  if (!isTauri()) throw new Error('Not running in Tauri')
  await waitForFileAccessRestore()
  const nativePath = toNativeFilePath(path)
  const { invoke } = await import('@tauri-apps/api/core')
  return invoke<void>('create_dir_by_path', { path: nativePath })
}

export async function removeFile(path: string): Promise<void> {
  if (!isTauri()) throw new Error('Not running in Tauri')
  await waitForFileAccessRestore()
  const nativePath = toNativeFilePath(path)
  const { invoke } = await import('@tauri-apps/api/core')
  return invoke<void>('remove_file_by_path', { path: nativePath })
}

export async function renameFile(oldPath: string, newPath: string): Promise<void> {
  if (!isTauri()) throw new Error('Not running in Tauri')
  await waitForFileAccessRestore()
  const nativeOldPath = toNativeFilePath(oldPath)
  const nativeNewPath = toNativeFilePath(newPath)
  const { invoke } = await import('@tauri-apps/api/core')
  return invoke<void>('rename_text_file_by_path', { oldPath: nativeOldPath, newPath: nativeNewPath })
}

// --- Dialogs ---

export interface DialogFilter {
  name: string
  extensions: string[]
}

function normalizeSelectedPath(path: string): string {
  const normalized = toNativeFilePath(path).replace(/[\\/]+$/, '')
  return /^[a-zA-Z]:\\|^\\\\/.test(normalized) ? normalized.toLowerCase() : normalized
}

function isSameSelectedPath(expected: string, selected: string): boolean {
  return normalizeSelectedPath(expected) === normalizeSelectedPath(selected)
}

export async function requestSelectedPathAccess(
  path: string,
  filters?: DialogFilter[]
): Promise<boolean> {
  if (!isTauri()) throw new Error('Not running in Tauri')
  const { open } = await import('@tauri-apps/plugin-dialog')
  const selected = await open({
    multiple: false,
    defaultPath: toNativeFilePath(path),
    filters: filters ?? [{ name: 'Markdown', extensions: ['md'] }],
  })
  if (typeof selected !== 'string') return false
  if (!isSameSelectedPath(path, selected)) {
    throw new Error('请选择原文件以恢复访问权限')
  }
  await authorizeSelectedPath(selected)
  return true
}

export async function requestWorkspacePathAccess(path: string): Promise<boolean> {
  if (!isTauri()) throw new Error('Not running in Tauri')
  const { open } = await import('@tauri-apps/plugin-dialog')
  const selected = await open({
    directory: true,
    multiple: false,
    defaultPath: toNativeFilePath(path),
  })
  if (typeof selected !== 'string') return false
  if (!isSameSelectedPath(path, selected)) {
    throw new Error('请选择原工作区以恢复访问权限')
  }
  await authorizeWorkspacePath(selected)
  return true
}

export async function openFileDialog(
  filters?: DialogFilter[]
): Promise<string | string[] | null> {
  if (!isTauri()) throw new Error('Not running in Tauri')
  const { open } = await import('@tauri-apps/plugin-dialog')
  const result = await open({
    multiple: false,
    filters: filters ?? [{ name: 'Markdown', extensions: ['md'] }],
  })
  if (typeof result === 'string') {
    await authorizeSelectedPath(result)
  }
  return result
}

export async function saveFileDialog(
  defaultPath?: string,
  filters?: DialogFilter[]
): Promise<string | null> {
  if (!isTauri()) throw new Error('Not running in Tauri')
  const { save } = await import('@tauri-apps/plugin-dialog')
  const result = await save({
    defaultPath,
    filters: filters ?? [{ name: 'Markdown', extensions: ['md'] }],
  })
  if (result) await authorizeSelectedPath(result)
  return result
}

export async function openDirectoryDialog(): Promise<string | null> {
  if (!isTauri()) throw new Error('Not running in Tauri')
  const { open } = await import('@tauri-apps/plugin-dialog')
  const result = await open({
    directory: true,
    multiple: false,
  })
  const path = typeof result === 'string' ? result : null
  if (path) await authorizeWorkspacePath(path)
  return path
}

// --- Path utilities (Tauri v2 path API) ---

export async function joinPath(...paths: string[]): Promise<string> {
  if (!isTauri()) return paths.join('/')
  const { join } = await import('@tauri-apps/api/path')
  return join(...paths)
}

export async function dirnamePath(path: string): Promise<string> {
  if (!isTauri()) {
    const idx = path.lastIndexOf('/')
    return idx > 0 ? path.slice(0, idx) : '.'
  }
  const { dirname } = await import('@tauri-apps/api/path')
  return dirname(path)
}

export async function basenamePath(path: string): Promise<string> {
  if (!isTauri()) {
    const idx = path.lastIndexOf('/')
    return idx >= 0 ? path.slice(idx + 1) : path
  }
  const { basename } = await import('@tauri-apps/api/path')
  return basename(path)
}
