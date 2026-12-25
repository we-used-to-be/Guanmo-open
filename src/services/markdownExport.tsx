import ReactMarkdown, { type Options } from 'react-markdown'
import type { Root, RootContent } from 'hast'
import { createHeadingId } from '@/services/markdownToc'
import { renderToStaticMarkup } from 'react-dom/server'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import rehypeKatex from 'rehype-katex'
import { dirnamePath, isTauri, joinPath, readBinaryFile, saveFileDialog, writeFile } from '@/hooks/useTauri'
import { isDailyReviewDocument } from '@/services/dailyReview/marker'
import { inertMarkdown } from '@/services/dailyReview/output'
import { isSameFilePath } from '@/services/pathIdentity'
import { normalizeLatexBlockDelimiters, remarkStandaloneDisplayMath } from '@/services/markdownMath'

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

type ExportPlugins = NonNullable<Options['rehypePlugins']>

function exportHeadingIds() {
  return (tree: Root) => {
    const used = new Map<string, number>()
    function text(node: RootContent): string {
      if (node.type === 'text') return node.value
      return node.type === 'element' ? node.children.map(text).join('') : ''
    }
    for (const node of tree.children) {
      if (node.type === 'element' && /^h[1-6]$/.test(node.tagName)) {
        node.properties.id = createHeadingId(text(node), used)
      }
    }
  }
}

function renderBody(markdown: string, offlineReview: boolean, plugins: ExportPlugins): string {
  return renderToStaticMarkup(
    <ReactMarkdown
      remarkPlugins={[remarkGfm, remarkMath, remarkStandaloneDisplayMath]}
      rehypePlugins={offlineReview
        ? [[rehypeKatex, { output: 'mathml', trust: false }]]
        : [...plugins, exportHeadingIds, rehypeKatex]}
      skipHtml={offlineReview}
      components={{
        ...(offlineReview && {
          a: ({ children }) => <span>{children}</span>,
          img: ({ alt }) => alt ? <span>{alt}</span> : null,
        }),
        code: ({ children, className }) => {
          const language = className?.replace('language-', '')
          if (!offlineReview && language === 'mermaid') {
            return <pre className="mermaid">{String(children)}</pre>
          }
          return <code className={className}>{children}</code>
        },
      }}
    >
      {normalizeLatexBlockDelimiters(markdown)}
    </ReactMarkdown>
  )
}

function stripMarkdownExtension(name: string): string {
  return name.replace(/\.(md|markdown|mdx)$/i, '')
}

function getExportBaseName(title: string, sourcePath?: string | null): string {
  const pathName = sourcePath?.split(/[\\/]/).pop()
  const baseName = stripMarkdownExtension(pathName || title).trim()
  return baseName.replace(/[\\/:*?"<>|]/g, '_') || 'markdown-export'
}

function getDefaultExportPath(title: string, extension: string, sourcePath?: string | null): string {
  const fileName = `${getExportBaseName(title, sourcePath)}.${extension}`
  if (!sourcePath) return fileName
  const separatorIndex = Math.max(sourcePath.lastIndexOf('\\'), sourcePath.lastIndexOf('/'))
  if (separatorIndex < 0) return fileName
  return `${sourcePath.slice(0, separatorIndex + 1)}${fileName}`
}

export function buildMarkdownHtml(markdown: string, title: string, plugins: ExportPlugins = [], printMathCss?: string): string {
  const safeTitle = escapeHtml(title || 'Markdown Export')
  const offlineReview = isDailyReviewDocument(markdown)
  const body = renderBody(offlineReview ? inertMarkdown(markdown) : markdown, offlineReview, plugins)
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${safeTitle}</title>
  ${offlineReview
    ? `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; base-uri 'none'; form-action 'none'; style-src 'unsafe-inline'" />`
    : printMathCss !== undefined
      ? `<style>${printMathCss}</style>`
      : '<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/katex@0.16.22/dist/katex.min.css" />'}
  <style>
    body { margin: 0; background: #fbfaf6; color: #4f3520; font: 16px/1.75 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
    main { max-width: 860px; margin: 0 auto; padding: 48px 28px; background: #fffdf8; min-height: 100vh; }
    h1, h2, h3, h4 { color: #4f3520; line-height: 1.35; margin-top: 1.8em; }
    h1 { border-bottom: 1px solid #e8e2d6; padding-bottom: 12px; }
    p, li { white-space: pre-wrap; overflow-wrap: anywhere; }
    a { color: #128b82; }
    code { background: #f0e8d8; border-radius: 6px; padding: 2px 5px; }
    pre { overflow-x: auto; border: 1px solid #e8e2d6; border-radius: 12px; background: #f8f3e9; padding: 16px; }
    pre code { background: transparent; padding: 0; }
    blockquote { border-left: 4px solid #19c8b9; margin-left: 0; padding: 10px 16px; background: #e6f9f6; color: #6f5d4a; border-radius: 0 10px 10px 0; }
    table { width: 100%; border-collapse: collapse; }
    th, td { border: 1px solid #e8e2d6; padding: 8px 10px; }
    img { max-width: 100%; border-radius: 12px; }
    .mermaid { background: #fff; }
    .print-preparing main { box-sizing: border-box; width: 174mm; max-width: 174mm; padding: 0; }
    @media print {
      @page {
        margin: 12mm 18mm 16mm;
        @top-center {
          content: "";
        }
        @bottom-center {
          content: counter(page);
          color: #8a7564;
          font: 10px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
        }
      }
      body { background: #fff; }
      main { max-width: none; padding: 0; background: #fff; min-height: auto; }
      main > :first-child { margin-top: 0; }
      *, *::before, *::after { box-sizing: border-box; }
      pre { overflow: visible !important; white-space: pre-wrap; overflow-wrap: anywhere; word-break: break-word; }
      pre code { white-space: inherit; overflow-wrap: inherit; word-break: inherit; }
      table { width: 100%; table-layout: fixed; }
      h1, h2, h3, h4, h5, h6 { break-after: avoid; }
      tr, main > svg { break-inside: avoid; }
      th, td { overflow-wrap: anywhere; word-break: break-word; }
      img, svg:not(.katex svg), canvas { max-width: 100% !important; height: auto !important; }
      .katex-display { break-inside: avoid; }
      .katex-display > .katex { text-align: left; }
      .mermaid, .katex-display { max-width: 100%; overflow: visible !important; }
      .print-preparing main > h1:first-of-type { text-align: center; }
      .print-preparing .katex-display { margin-block: 1.4em; }
      .print-preparing .katex-display > .katex { text-align: center; }
      .print-preparing main > svg, .print-preparing .mermaid svg, .print-preparing table {
        margin: 1.25rem auto !important;
      }
      .print-preparing .mermaid svg { display: block; }
      .print-preparing table { table-layout: auto; }
      .print-preparing :is(th, td) { text-align: center; vertical-align: middle; }
      .print-preparing td.print-prose { text-align: left; }
    }
  </style>
</head>
<body>
  <main>${body}</main>
  ${offlineReview ? '' : `<script type="module">
    window.__guanmoExportReady = import('https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.esm.min.mjs')
      .then(({ default: mermaid }) => {
        mermaid.initialize({ startOnLoad: false, theme: 'base', securityLevel: 'strict' });
        return mermaid.run({ querySelector: '.mermaid' });
      })
      .catch(() => undefined);
  </script>`}
</body>
</html>`
}

function isHtmlPath(path: string): boolean {
  return /\.(html|htm)$/i.test(path)
}

export async function exportMarkdownAsHtml(markdown: string, title: string, sourcePath?: string | null): Promise<string | null> {
  const exportBaseName = getExportBaseName(title, sourcePath)
  const html = await buildExportHtml(markdown, exportBaseName, sourcePath)
  const fallbackName = getDefaultExportPath(title, 'html', sourcePath)

  if (isTauri()) {
    const path = await saveFileDialog(fallbackName, [
      { name: 'HTML', extensions: ['html'] },
      { name: 'All Files', extensions: ['*'] },
    ])
    if (!path) return null
    if (sourcePath && isSameFilePath(path, sourcePath)) {
      throw new Error('导出已取消：不能把 HTML 写回当前 Markdown 原文。请选择 .html 文件。')
    }
    if (!isHtmlPath(path)) {
      throw new Error('导出已取消：HTML 导出只能保存为 .html 或 .htm 文件。')
    }
    await writeFile(path, html)
    return path
  }

  const blob = new Blob([html], { type: 'text/html;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = fallbackName
  a.click()
  URL.revokeObjectURL(url)
  return fallbackName
}

export async function exportMarkdownAsPdf(markdown: string, title: string, sourcePath?: string | null): Promise<void> {
  const exportBaseName = getExportBaseName(title, sourcePath)
  // srcdoc inherits the app's CSP. Use the bundled KaTeX styles and fonts
  // so the MathML accessibility layer stays hidden even when offline.
  const printMathCss = isDailyReviewDocument(markdown)
    ? undefined
    : (await import('katex/dist/katex.min.css?inline')).default
  const html = await buildExportHtml(markdown, exportBaseName, sourcePath, printMathCss)
  const iframe = document.createElement('iframe')

  iframe.style.position = 'fixed'
  iframe.style.left = '-10000px'
  iframe.style.top = '0'
  iframe.style.width = '210mm'
  iframe.style.height = '297mm'
  iframe.style.border = '0'
  iframe.style.opacity = '0'
  iframe.style.pointerEvents = 'none'
  iframe.setAttribute('aria-hidden', 'true')

  document.body.appendChild(iframe)

  await new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      window.setTimeout(() => iframe.remove(), 30_000)
    }

    const printFrame = async () => {
      const printWindow = iframe.contentWindow
      if (!printWindow) {
        cleanup()
        reject(new Error('无法打开 PDF 导出内容，请稍后重试。'))
        return
      }

      const originalTitle = document.title
      document.title = exportBaseName
      printWindow.document.title = exportBaseName
      const restoreTitle = () => {
        document.title = originalTitle
      }
      printWindow.addEventListener('afterprint', restoreTitle, { once: true })
      window.setTimeout(restoreTitle, 30_000)

      try {
        await waitForExportContent(printWindow)
        fitWidePrintContent(printWindow.document)
        printWindow.focus()
        printWindow.print()
        cleanup()
        resolve()
      } catch (error) {
        restoreTitle()
        cleanup()
        reject(error)
      }
    }

    iframe.addEventListener('load', () => {
      window.setTimeout(() => void printFrame(), 0)
    }, { once: true })

    iframe.srcdoc = html
  })
}

async function buildExportHtml(markdown: string, title: string, sourcePath?: string | null, printMathCss?: string): Promise<string> {
  // Keep the preview sanitizer lazy and leave unrelated raw HTML escaped.
  const plugins: ExportPlugins = !isDailyReviewDocument(markdown) && /<svg[\s>]/i.test(markdown)
    ? [(await import('@/services/markdownHtml')).assistantSvg]
    : []
  const html = buildMarkdownHtml(markdown, title, plugins, printMathCss)
  // Review export must not open local image paths or contact external font/script hosts.
  if (isDailyReviewDocument(markdown) || !sourcePath || !isTauri()) return html

  const document = new DOMParser().parseFromString(html, 'text/html')
  const sourceDir = await dirnamePath(sourcePath)
  const failures: string[] = []

  await Promise.all(Array.from(document.querySelectorAll('img')).map(async (image) => {
    const src = image.getAttribute('src')?.trim()
    if (!src || /^(https?:|data:|blob:)/i.test(src) || src.startsWith('#')) return

    try {
      const path = await resolveExportImagePath(src, sourceDir)
      const bytes = await readBinaryFile(path)
      image.setAttribute('src', bytesToDataUrl(bytes, mimeTypeForImage(path)))
    } catch {
      failures.push(src)
    }
  }))

  if (failures.length > 0) {
    throw new Error(`以下本地图片无法读取，已取消导出：${failures.join('、')}`)
  }

  return `<!doctype html>\n${document.documentElement.outerHTML}`
}

async function resolveExportImagePath(src: string, sourceDir: string): Promise<string> {
  const cleanSrc = decodeURIComponent(src.replace(/[?#].*$/, ''))
  if (/^file:/i.test(cleanSrc)) {
    const url = new URL(cleanSrc)
    const pathname = decodeURIComponent(url.pathname)
    if (url.host) return `\\\\${url.host}${pathname.replace(/\//g, '\\')}`
    return pathname.replace(/^\/([a-zA-Z]:\/)/, '$1')
  }
  if (/^asset:/i.test(cleanSrc)) {
    const url = new URL(cleanSrc)
    return decodeURIComponent(url.pathname).replace(/^\/([a-zA-Z]:\/)/, '$1')
  }
  if (/^[a-zA-Z]:[\\/]/.test(cleanSrc) || /^\\\\/.test(cleanSrc) || /^\/\//.test(cleanSrc)) {
    return cleanSrc
  }
  return joinPath(sourceDir, cleanSrc.replace(/\\/g, '/'))
}

function mimeTypeForImage(path: string): string {
  const extension = path.split(/[?#]/, 1)[0].split('.').pop()?.toLowerCase()
  if (extension === 'jpg' || extension === 'jpeg') return 'image/jpeg'
  if (extension === 'gif') return 'image/gif'
  if (extension === 'webp') return 'image/webp'
  if (extension === 'bmp') return 'image/bmp'
  if (extension === 'svg') return 'image/svg+xml'
  return 'image/png'
}

function bytesToDataUrl(bytes: Uint8Array, mimeType: string): string {
  const chunkSize = 0x8000
  let binary = ''
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize))
  }
  return `data:${mimeType};base64,${btoa(binary)}`
}

async function waitForExportContent(printWindow: Window): Promise<void> {
  const document = printWindow.document
  const fontsReady = document.fonts?.ready ?? Promise.resolve()
  const imagesReady = Promise.all(Array.from(document.images).map((image) => {
    if (image.complete) return image.naturalWidth > 0 ? Promise.resolve() : Promise.reject(new Error(image.src))
    return new Promise<void>((resolve, reject) => {
      image.addEventListener('load', () => resolve(), { once: true })
      image.addEventListener('error', () => reject(new Error(image.src)), { once: true })
    })
  }))
  const exportReady = (printWindow as Window & { __guanmoExportReady?: Promise<unknown> }).__guanmoExportReady

  try {
    await withTimeout(Promise.all([fontsReady, imagesReady, exportReady ?? Promise.resolve()]), 15_000)
  } catch {
    throw new Error('图片、字体或图表未能完成渲染，已取消 PDF 导出。')
  }
}

function fitWidePrintContent(document: Document): void {
  document.documentElement.classList.add('print-preparing')
  const main = document.querySelector<HTMLElement>('main')
  if (!main) return
  // KaTeX includes both MathML and visual text. Count only surrounding prose.
  for (const cell of main.querySelectorAll('td')) {
    const copy = cell.cloneNode(true) as HTMLTableCellElement
    copy.querySelectorAll('.katex, math').forEach(math => math.remove())
    if (copy.textContent.trim().length > 16) cell.classList.add('print-prose')
  }
  const availableWidth = main.clientWidth
  if (availableWidth <= 0) return

  for (const element of main.querySelectorAll<HTMLElement>('.mermaid, .katex-display')) {
    if (element.scrollWidth <= availableWidth) continue
    element.style.zoom = String(Math.max(0.45, availableWidth / element.scrollWidth))
  }
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timeoutId: number | undefined
  const timeout = new Promise<never>((_, reject) => {
    timeoutId = window.setTimeout(() => reject(new Error('timeout')), timeoutMs)
  })
  try {
    return await Promise.race([promise, timeout])
  } finally {
    if (timeoutId !== undefined) window.clearTimeout(timeoutId)
  }
}
