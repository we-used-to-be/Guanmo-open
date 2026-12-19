// @vitest-environment node
import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'

it('registers and authorizes the native review document access check', () => {
  const rust = readFileSync('src-tauri/src/lib.rs', 'utf8')
  const permission = readFileSync('src-tauri/permissions/main.toml', 'utf8')
  expect(rust).toMatch(/generate_handler!\[[\s\S]*?\breview_document_accessible\s*,/)
  expect(permission).toMatch(/"review_document_accessible"/)
})
