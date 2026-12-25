import { Buffer } from 'node:buffer'
import { build } from 'esbuild'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)

const result = await build({
  entryPoints: ['scripts/markdown-export-check.tsx'],
  bundle: true,
  platform: 'node',
  format: 'esm',
  plugins: [{
    name: 'vite-inline-css',
    setup(builder) {
      builder.onResolve({ filter: /^katex\/dist\/katex\.min\.css\?inline$/ }, () => ({
        path: require.resolve('katex/dist/katex.min.css'),
        namespace: 'inline-css',
      }))
      builder.onLoad({ filter: /.*/, namespace: 'inline-css' }, async ({ path }) => ({
        contents: `export default ${JSON.stringify(await readFile(path, 'utf8'))}`,
        loader: 'js',
      }))
    },
  }],
  alias: {
    '@': './src',
  },
  banner: {
    js: "import { createRequire } from 'node:module'; const require = createRequire(process.cwd() + '/scripts/markdown-export-check.cjs');",
  },
  write: false,
  logLevel: 'silent',
})

const code = result.outputFiles[0].text
const encoded = Buffer.from(code, 'utf8').toString('base64')
try {
  await import(`data:text/javascript;base64,${encoded}`)
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
}
