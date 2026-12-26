/* eslint no-undef: off -- Windows desktop runner uses Node and child process globals. */
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import readline from 'node:readline'
import { connectPage, createEnvironment, getFreePort } from './measure-cold-start.mjs'
import { importTestCredential, saveTestCredential } from './debug-bridge-credential.mjs'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const tauriCli = join(repoRoot, 'node_modules', '@tauri-apps', 'cli', 'tauri.js')
const connectionTimeoutMs = 180_000

async function main() {
  if (process.platform !== 'win32') throw new Error('Debug Bridge currently requires Windows WebView2')
  if (!existsSync(tauriCli)) throw new Error('Tauri CLI is missing')
  const releaseTestMode = process.argv.includes('--release-test')

  const runRoot = mkdtempSync(join(tmpdir(), 'guanmo-debug-bridge-'))
  const sessionId = crypto.randomUUID()
  const applicationIdentifier = `com.guanmo.app.debug-bridge-${sessionId.replaceAll('-', '')}`
  const packageVersion = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')).version
  const sourceCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).trim()
  const sourceTreeDirty = Boolean(execFileSync('git', ['status', '--porcelain'], { cwd: repoRoot, encoding: 'utf8' }).trim())
  const fixturePath = join(runRoot, 'anonymous.md')
  const appDataPath = join(runRoot, 'appdata')
  const webviewPath = join(runRoot, 'webview2')
  const hostAppDataPath = resolve(process.env.APPDATA || join(process.env.USERPROFILE || tmpdir(), 'AppData', 'Roaming'))
  const expectedConfigDirectory = join(hostAppDataPath, applicationIdentifier)
  const vaultPath = join(hostAppDataPath, 'com.guanmo.debug-bridge-credentials', 'deepseek.json')
  if (existsSync(expectedConfigDirectory)) throw new Error('Debug Bridge profile already exists')
  importTestCredential(vaultPath, expectedConfigDirectory)
  mkdirSync(appDataPath, { recursive: true })
  writeFileSync(fixturePath, '# Debug Bridge fixture\n\nInitial value: GLASS-417\n\nA private note stays in this temporary file.\n', 'utf8')

  const port = await getFreePort()
  const devPort = await getFreePort()
  const tauriConfig = JSON.parse(readFileSync(join(repoRoot, 'src-tauri', 'tauri.conf.json'), 'utf8'))
  const environment = {
    ...createEnvironment(runRoot, port),
    VITE_GUANMO_DEBUG_BRIDGE: '1',
    VITE_GUANMO_DEBUG_BRIDGE_SESSION_ID: sessionId,
  }
  environment.WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = [
    environment.WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS,
    '--remote-debugging-address=127.0.0.1',
  ].filter(Boolean).join(' ')
  let child
  let releaseTestPackagePath
  let releaseTestPackageSha256
  if (releaseTestMode) {
    const cargoTargetDir = join(repoRoot, 'src-tauri', 'target', 'debug-bridge-release')
    releaseTestPackagePath = join(cargoTargetDir, 'release', 'guanmo.exe')
    environment.CARGO_TARGET_DIR = cargoTargetDir
    const releaseTestConfig = {
      identifier: applicationIdentifier,
      build: {
        beforeBuildCommand: 'npm run build:desktop:debug-bridge',
        frontendDist: '../dist-debug-bridge',
      },
      bundle: { active: false },
    }
    await runBuildCommand(process.execPath, [
      tauriCli,
      'build',
      '--no-bundle',
      '--config',
      JSON.stringify(releaseTestConfig),
    ], environment)
    if (!existsSync(releaseTestPackagePath)) throw new Error('Release test package was not produced')
    releaseTestPackageSha256 = await hashFile(releaseTestPackagePath)
    child = spawn(releaseTestPackagePath, ['--', fixturePath], {
      cwd: repoRoot,
      env: environment,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
  } else {
    child = spawn(process.execPath, [
      tauriCli,
      'dev',
      '--config',
      JSON.stringify({
        identifier: applicationIdentifier,
        build: {
          devUrl: `http://localhost:${devPort}`,
          beforeDevCommand: `npm run dev:desktop -- --port ${devPort}`,
        },
        app: { security: { devCsp: tauriConfig.app.security.devCsp.replaceAll(':1420', `:${devPort}`) } },
      }),
      '--',
      '--',
      fixturePath,
    ], { cwd: repoRoot, env: environment, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  }
  child.stdout.on('data', (chunk) => process.stderr.write(`[tauri] ${chunk}`))
  child.stderr.on('data', (chunk) => process.stderr.write(`[tauri] ${chunk}`))

  let cdp
  try {
    cdp = await connectPage(port, child, connectionTimeoutMs)
    const ready = await waitUntil(async () => {
      if (child.exitCode !== null) throw new Error(`Tauri process exited with code ${child.exitCode}`)
      const status = await cdp.evaluate(`(() => {
        const bridge = window.__GUANMO_DEBUG_BRIDGE__
        if (!bridge) return null
        return { protocolVersion: bridge.protocolVersion, sessionId: bridge.sessionId }
      })()`)
      if (!status) return null
      if (status.protocolVersion !== 1 || status.sessionId !== sessionId) throw new Error('Bridge session identity mismatch')

      const configDirectory = await cdp.evaluate(`window.__TAURI_INTERNALS__.invoke('plugin:path|resolve_directory', { directory: 13 })`)
      const normalizedConfigDirectory = normalizeWindowsPath(configDirectory)
      if (normalizedConfigDirectory !== normalizeWindowsPath(expectedConfigDirectory)
        || normalizedConfigDirectory === normalizeWindowsPath(join(hostAppDataPath, 'com.guanmo.app'))) {
        throw new StartupInvariantError(`Tauri did not resolve the dedicated debug profile: ${normalizedConfigDirectory}`)
      }
      if (!existsSync(join(webviewPath, 'EBWebView'))) return null

      const snapshot = await invoke(cdp, 'document.snapshot', {}, undefined, sessionId)
      if (snapshot.status === 'error') {
        if (snapshot.error?.code === 'command_not_ready') return null
        throw new Error(snapshot.error?.message || 'Document snapshot failed')
      }
      if (!snapshot.result?.filePath || normalizeWindowsPath(snapshot.result.filePath) !== normalizeWindowsPath(fixturePath)) return null
      return { ...status, configDirectory }
    }, connectionTimeoutMs)

    const model = await invoke(cdp, 'ai.configureDeepSeek', {}, undefined, sessionId)
    if (model.status !== 'ok') throw new Error('DeepSeek test configuration failed')

    process.stdout.write(`${JSON.stringify({
      event: 'ready',
      protocolVersion: ready.protocolVersion,
      packageVersion,
      sourceCommit,
      sourceTreeDirty,
      sessionId,
      applicationIdentifier,
      buildMode: releaseTestMode ? 'release-test' : 'development',
      releaseTestPackagePath,
      releaseTestPackageSha256,
      cdpPort: port,
      deepseekConfigured: model.result.configured,
      configDirectory: ready.configDirectory,
      webviewProfile: webviewPath,
      fixturePath,
      note: 'Temporary files are retained for inspection.',
    })}\n`)

    await runJsonLineCommands(cdp, child, fixturePath, sessionId, runRoot, expectedConfigDirectory, vaultPath)
  } finally {
    cdp?.close()
    await stopProcessTree(child)
  }
}

function runBuildCommand(executable, args, environment) {
  return new Promise((resolvePromise, rejectPromise) => {
    const build = spawn(executable, args, {
      cwd: repoRoot,
      env: environment,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    build.stdout.on('data', (chunk) => process.stderr.write(`[release-test-build] ${chunk}`))
    build.stderr.on('data', (chunk) => process.stderr.write(`[release-test-build] ${chunk}`))
    build.once('error', rejectPromise)
    build.once('exit', (code) => {
      if (code === 0) resolvePromise()
      else rejectPromise(new Error(`Release test build exited with code ${code}`))
    })
  })
}

function hashFile(path) {
  return new Promise((resolvePromise, rejectPromise) => {
    const hash = createHash('sha256')
    const stream = createReadStream(path)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.once('error', rejectPromise)
    stream.once('end', () => resolvePromise(hash.digest('hex')))
  })
}

async function runJsonLineCommands(cdp, child, fixturePath, sessionId, runRoot, configDirectory, vaultPath) {
  const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
  const requestIds = new Set()
  for await (const line of input) {
    if (!line.trim()) continue
    let request
    try {
      request = JSON.parse(line)
      if (!isRecord(request) || typeof request.requestId !== 'string' || typeof request.name !== 'string') {
        throw new Error('Each request must have string requestId and name fields')
      }
      if (!request.requestId.trim()) {
        writeResponse({ requestId: request.requestId, status: 'error', error: { code: 'invalid_request_id', message: 'requestId is required' } })
        continue
      }
      if (requestIds.has(request.requestId)) {
        writeResponse({ requestId: request.requestId, status: 'error', error: { code: 'duplicate_request_id', message: 'requestId was already used in this session' } })
        continue
      }
      requestIds.add(request.requestId)
      if (request.name === 'credential.saveDeepSeek') {
        await assertSession(cdp, sessionId)
        const status = await invoke(cdp, 'ai.configureDeepSeek', {}, undefined, sessionId)
        if (status.status !== 'ok' || !status.result?.configured) throw new Error('DeepSeek test credential is not configured')
        saveTestCredential(configDirectory, vaultPath)
        writeResponse({ requestId: request.requestId, status: 'ok', result: { saved: true } })
        continue
      }
      if (request.name === 'bridge.close') {
        input.close()
        try {
          await closeDesktop(cdp, child, sessionId)
          writeResponse({ requestId: request.requestId, status: 'ok', result: { closed: true } })
        } catch (error) {
          writeResponse({ requestId: request.requestId, status: 'error', error: { code: 'graceful_close_failed', message: error.message } })
          process.exitCode = 1
        }
        break
      }

      const response = request.name === 'ui.screenshot'
        ? await captureScreenshot(cdp, request.requestId, sessionId, runRoot)
        : request.name === 'ui.click'
          ? await clickElement(cdp, request.requestId, request.args, sessionId)
          : request.name === 'document.waitSurface'
            ? await waitForSurface(cdp, request.requestId, request.args, sessionId)
            : request.name === 'document.diskSnapshot'
              ? readFixtureDisk(request.requestId, request.args, fixturePath)
              : await invoke(cdp, request.name, request.args, request.requestId, sessionId)
      writeResponse(response)
    } catch (error) {
      writeResponse({
        requestId: typeof request?.requestId === 'string' ? request.requestId : 'invalid-request',
        status: 'error',
        error: { code: error?.code || 'invalid_or_failed_request', message: error instanceof Error ? error.message : 'Request failed' },
      })
      if (['cdp_timeout', 'cdp_disconnected', 'bridge_unavailable'].includes(error?.code)) {
        input.close()
        break
      }
    }
  }
}

async function captureScreenshot(cdp, requestId, sessionId, runRoot) {
  await assertSession(cdp, sessionId)
  const shot = await cdp.call('Page.captureScreenshot', { format: 'png' })
  const bytes = Buffer.from(shot.data, 'base64')
  if (bytes.length < 24 || bytes.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') {
    throw new Error('Invalid screenshot returned by WebView2')
  }
  const path = join(runRoot, `screenshot-${crypto.randomUUID()}.png`)
  writeFileSync(path, bytes, { flag: 'wx' })
  return { requestId, status: 'ok', result: { path, width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) } }
}

async function assertSession(cdp, sessionId) {
  const valid = await cdp.evaluate(`window.__GUANMO_DEBUG_BRIDGE__?.sessionId === ${JSON.stringify(sessionId)}`)
  if (!valid) throw Object.assign(new Error('The isolated Bridge is unavailable'), { code: 'bridge_unavailable' })
}

async function clickElement(cdp, requestId, args, sessionId) {
  if (!isRecord(args) || typeof args.selector !== 'string' || !args.selector.trim() || args.selector.length > 1024) {
    return { requestId, status: 'error', error: { code: 'invalid_selector', message: 'A non-empty CSS selector is required' } }
  }
  const target = await cdp.evaluate(`(() => {
    if (window.__GUANMO_DEBUG_BRIDGE__?.sessionId !== ${JSON.stringify(sessionId)}) return { error: 'bridge_unavailable' }
    let matches
    try { matches = document.querySelectorAll(${JSON.stringify(args.selector)}) } catch { return { error: 'invalid_selector' } }
    if (matches.length !== 1) return { error: matches.length ? 'multiple_matches' : 'element_not_found' }
    const element = matches[0]
    if (${args.scrollIntoView === true}) {
      element.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'nearest' })
    }
    const style = getComputedStyle(element)
    const rect = element.getBoundingClientRect()
    if (style.visibility !== 'visible' || style.display === 'none' || Number(style.opacity) === 0 || rect.width <= 0 || rect.height <= 0 || element.closest('[inert], [hidden], [aria-hidden="true"]')) return { error: 'element_not_visible' }
    for (let parent = element.parentElement; parent; parent = parent.parentElement) {
      if (Number(getComputedStyle(parent).opacity) === 0) return { error: 'element_not_visible' }
    }
    if (element.closest(':disabled, [aria-disabled="true"]')) return { error: 'element_disabled' }
    const left = Math.max(rect.left, 0), right = Math.min(rect.right, innerWidth)
    const top = Math.max(rect.top, 0), bottom = Math.min(rect.bottom, innerHeight)
    if (right <= left || bottom <= top) return { error: 'element_not_visible' }
    const x = (left + right) / 2, y = (top + bottom) / 2
    const hit = document.elementFromPoint(x, y)
    if (!hit || (hit !== element && !element.contains(hit))) return { error: 'element_obscured' }
    return { x, y }
  })()`)
  if (target?.error) {
    if (target.error === 'bridge_unavailable') throw Object.assign(new Error('The isolated Bridge is unavailable'), { code: target.error })
    return { requestId, status: 'error', error: { code: target.error, message: 'The requested element cannot be clicked' } }
  }
  await cdp.call('Input.dispatchMouseEvent', { type: 'mousePressed', x: target.x, y: target.y, button: 'left', clickCount: 1 })
  await cdp.call('Input.dispatchMouseEvent', { type: 'mouseReleased', x: target.x, y: target.y, button: 'left', clickCount: 1 })
  return { requestId, status: 'ok', result: { dispatched: true } }
}

async function closeDesktop(cdp, child, sessionId) {
  if (child.exitCode !== null) return
  try {
    await cdp.evaluate(`(() => {
      if (window.__GUANMO_DEBUG_BRIDGE__?.sessionId !== ${JSON.stringify(sessionId)}) throw new Error('Bridge session identity mismatch')
      return window.__TAURI_INTERNALS__.invoke('plugin:window|close', { label: window.__TAURI_INTERNALS__.metadata.currentWindow.label })
    })()`)
  } catch (error) {
    if (error?.code !== 'cdp_disconnected') throw error
  }
  await waitUntil(() => child.exitCode !== null, 10_000)
}

async function invoke(cdp, name, args, requestId = crypto.randomUUID(), sessionId) {
  const response = await cdp.evaluate(`(() => {
    const bridge = window.__GUANMO_DEBUG_BRIDGE__
    if (!bridge || (${JSON.stringify(sessionId ?? null)} && bridge.sessionId !== ${JSON.stringify(sessionId ?? null)})) return null
    return bridge.invoke(${JSON.stringify(requestId)}, ${JSON.stringify(name)}, ${JSON.stringify(args ?? {})})
  })()`, name === 'ai.wait' ? 190_000 : 15_000)
  if (!response) throw Object.assign(new Error('The isolated Bridge is unavailable'), { code: 'bridge_unavailable' })
  return response
}

function readFixtureDisk(requestId, value, fixturePath) {
  const options = isRecord(value) ? value : {}
  const content = readFileSync(fixturePath, 'utf8')
  return {
    requestId,
    status: 'ok',
    result: {
      filePath: fixturePath,
      contentLength: content.length,
      content: options.includeContent === true ? content.slice(0, 16_000) : undefined,
      contentTruncated: options.includeContent === true && content.length > 16_000,
    },
  }
}

async function waitForSurface(cdp, requestId, value, sessionId) {
  if (!isRecord(value) || !['edit', 'preview'].includes(value.surface) || typeof value.tabId !== 'string') {
    return { requestId, status: 'error', error: { code: 'invalid_surface_request', message: 'surface and tabId are required' } }
  }
  const timeoutMs = Number.isInteger(value.timeoutMs) ? Math.min(Math.max(value.timeoutMs, 100), 60_000) : 15_000
  const text = typeof value.contains === 'string' ? value.contains : ''
  const deadline = Date.now() + timeoutMs
  let lastSnapshot
  while (Date.now() < deadline) {
    const snapshot = await invoke(cdp, 'document.snapshot', {}, undefined, sessionId)
    if (snapshot.status === 'ok' && snapshot.result?.activeTabId === value.tabId) {
      lastSnapshot = snapshot.result
      const surfaceReady = value.surface === 'edit' ? lastSnapshot.surfaces?.editorVisible : lastSnapshot.surfaces?.previewVisible
      const containsText = value.surface === 'edit' ? lastSnapshot.surfaces?.editorContains : lastSnapshot.surfaces?.previewContains
      if (lastSnapshot.viewMode !== 'edit' && value.surface === 'preview' && surfaceReady && (!text || containsText?.includes(text))) {
        return { requestId, status: 'ok', result: { surface: value.surface, snapshot: lastSnapshot } }
      }
      if (value.surface === 'edit' && surfaceReady && (!text || containsText?.includes(text))) {
        return { requestId, status: 'ok', result: { surface: value.surface, snapshot: lastSnapshot } }
      }
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 50))
  }
  return { requestId, status: 'error', error: { code: 'surface_timeout', message: 'The requested document surface did not become ready before the deadline' }, result: lastSnapshot }
}

async function waitUntil(check, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  let lastError
  while (Date.now() < deadline) {
    try {
      const value = await check()
      if (value) return value
    } catch (error) {
      if (error instanceof StartupInvariantError) throw error
      lastError = error
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 100))
  }
  throw new Error(lastError instanceof Error ? lastError.message : 'Timed out waiting for the isolated application')
}

class StartupInvariantError extends Error {}

function writeResponse(response) {
  process.stdout.write(`${JSON.stringify(response)}\n`)
}

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function normalizeWindowsPath(value) {
  return resolve(value).replace(/^\\\\\?\\/, '').replace(/\//g, '\\').toLowerCase()
}

async function stopProcessTree(child) {
  if (child.exitCode !== null) return
  await new Promise((resolvePromise) => {
    const killer = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
    killer.once('error', resolvePromise)
    killer.once('exit', resolvePromise)
  })
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(`[debug-bridge] ${error instanceof Error ? error.message : 'Startup failed'}\n`)
    process.exitCode = 1
  })
}
