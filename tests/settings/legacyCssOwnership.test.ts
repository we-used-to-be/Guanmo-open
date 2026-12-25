// @vitest-environment node
import { readFileSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import postcss from 'postcss'
import createViteConfig from '../../vite.config'
import type { ConfigEnv, UserConfig } from 'vite'

const source = (file: string) => readFileSync(resolve(process.cwd(), file), 'utf8')
const legacyPath = 'src/vendor/animal-island-ui/styles/legacy-widget-tokens.css'
const sharedThemes = [
  'src/styles/global.css',
  'src/styles/tokens/light.css',
  'src/styles/tokens/dark.css',
  'src/styles/tokens/animal-dark.css',
  'src/styles/tokens/official-light.css',
  'src/vendor/animal-island-ui/styles/index.css',
]
const isLegacy = /^--animal-(?:table-[\w-]+|button-primary-(?:text|border|bg|shadow)|button-text-active-bg|shadow-(?:base|lg|sm)|success-color(?:-active|-hover)?|border-radius-(?:sm|lg)|motion-duration-slow)$/

function walkFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = dir + '/' + entry.name
    return entry.isDirectory() ? walkFiles(path) : [path]
  })
}

describe('CSS ownership boundaries', () => {
  it('keeps obsolete vendor tokens out of shared themes but preserves the opt-in Table theme', () => {
    for (const file of sharedThemes) {
      postcss.parse(source(file)).walkDecls(declaration => {
        expect(isLegacy.test(declaration.prop), declaration.prop).toBe(false)
      })
    }
    const tokens = postcss.parse(source(legacyPath))
    const declarations = new Set<string>()
    tokens.walkDecls(declaration => { declarations.add(declaration.prop) })
    expect(declarations.has('--animal-table-bg')).toBe(true)
    expect(declarations.has('--animal-button-primary-bg')).toBe(true)
    for (const theme of ["[data-theme='dark']", "[data-theme-id='light']", "[data-theme-kind='custom']", "[data-theme-id='paper']", "[data-theme-id='github-light']"]) {
      expect(tokens.toString()).toContain(theme)
    }
    expect(source('src/vendor/animal-island-ui/components/Table/Table.tsx')).toContain('legacy-widget-tokens.css')
    expect(source('src/vendor/animal-island-ui/index.ts')).not.toMatch(/export \{[^}]*\bTable\b/)
    expect(source('src/vendor/animal-island-ui/index.ts')).not.toContain('legacy-widget-tokens.css')

    // Legacy declarations have no active CSS/TS consumers outside the opt-in Table.
    const legacyReference = new RegExp('var\\(\\s*(?:' + Array.from(declarations).join('|') + ')(?:[,\\s)]|$)')
    for (const path of walkFiles('src').filter(file => /\.(?:css|tsx?)$/.test(file))) {
      if (path === legacyPath || path.endsWith('/Table/table.module.css')) continue
      expect(source(path), path).not.toMatch(legacyReference)
    }
    expect(source('src/vendor/animal-island-ui/components/Button/button.module.css')).toContain('--gm-primary')
  })

  it('strips only the desktop custom cursor from Web and leaves shared system cursor styling', async () => {
    type CssPlugin = { name: string; transform(code: string, id: string): { code: string } | undefined }
    const getPlugin = async (mode: string) => {
      const config = await (createViteConfig as (env: ConfigEnv) => UserConfig)({ mode, command: 'build' })
      return (config.plugins as unknown as CssPlugin[]).find(entry => entry.name === 'guanmo-web-desktop-settings-css')!
    }
    const plugin = await getPlugin('web')
    const css = source('src/styles/global.css')
    const transformed = plugin.transform(css, '/src/styles/global.css')!.code
    expect(transformed).not.toContain('.gm-custom-cursor-frame')
    expect(transformed).not.toContain('gmCursorFadeIn')
    expect(transformed).not.toContain('gmCursorFadeOut')
    expect(transformed).toContain('.gm-system-cursor')
    expect(transformed).toContain('.gm-tooltip')
    expect((await getPlugin('desktop')).transform(css, '/src/styles/global.css')).toBeUndefined()
  })
})
