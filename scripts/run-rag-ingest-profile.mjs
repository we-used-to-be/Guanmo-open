// From the repository root, Node >=22.13 (built-in node:sqlite):
// node scripts/run-rag-ingest-profile.mjs > ingest.json
// Cold read-only profile + synthetic SQLite snapshots (tested on Node 24.24 with node:sqlite backup):
// node scripts/run-rag-ingest-profile.mjs --cold-fixtures NEW_DIRECTORY > cold.json
import { Buffer } from 'node:buffer'
import console from 'node:console'
import process from 'node:process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { build, version } from 'esbuild'

const entry = 'scripts/rag-ingest-profile.ts'
const result = await build({
  entryPoints: [entry],
  bundle: true,
  platform: 'node',
  format: 'esm',
  write: false,
  alias: { '@': resolve('src') },
  plugins: [{
    name: 'offline-sql-only',
    setup(builder) {
      // Bind the production read helpers to a disposable, select-only adapter in this bundle only.
      builder.onResolve({ filter: /^\.\/db$/ }, ({ importer }) => {
        if (importer === resolve('src/services/database/persistence.ts')) return { path: resolve(entry) }
      })
    },
  }],
})

const sha = path => createHash('sha256').update(readFileSync(path)).digest('hex')
const encoded = Buffer.from(result.outputFiles[0].contents).toString('base64')
try {
  const { runProfile, exportColdFixtures } = await import(`data:text/javascript;base64,${encoded}`)
  const [mode, directory, extra] = process.argv.slice(2)
  if (extra !== undefined || (mode !== undefined && !(mode === '--cold-fixtures' && directory))) {
    throw new TypeError('Invalid profile options')
  }
  const report = mode ? await exportColdFixtures(directory) : await runProfile()
  console.log(JSON.stringify({
    ...report,
    esbuild: version,
    ...(mode && { edgeSHA256: sha('tests/rag/fixtures/coldProbeCases.ts') }),
    generatorSHA256: sha('tests/rag/fixtures/ingestCases.ts'),
    profileSHA256: sha(entry),
    runnerSHA256: sha('scripts/run-rag-ingest-profile.mjs'),
    lockSHA256: sha('package-lock.json'),
  }, null, 2))
} catch (error) {
  // In particular, don't print the data: URL, fixture, returned rows or document on mismatches.
  console.error(error?.code ?? error?.name ?? 'profile failed')
  process.exitCode = 1
}
