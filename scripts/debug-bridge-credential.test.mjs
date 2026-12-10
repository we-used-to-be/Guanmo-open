import { test } from 'node:test'
import { Buffer } from 'node:buffer'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { importTestCredential, saveTestCredential } from './debug-bridge-credential.mjs'

test('copies only the DeepSeek ciphertext and preserves an existing vault on failure', () => {
  const root = mkdtempSync(join(tmpdir(), 'guanmo-credential-test-'))
  const source = join(root, 'source')
  const destination = join(root, 'destination')
  const vault = join(root, 'vault', 'deepseek.json')
  const id = `connection:${Buffer.from('chat\nopenai-chat\nhttps://api.deepseek.com').toString('hex')}`
  mkdirSync(source)
  assert.equal(importTestCredential(vault, destination), false)
  writeFileSync(join(source, 'secrets.json'), JSON.stringify({ [id]: [1, 2, 3], other: [4] }))
  saveTestCredential(source, vault)
  assert.deepEqual(JSON.parse(readFileSync(vault, 'utf8')), { [id]: [1, 2, 3] })
  assert.equal(importTestCredential(vault, destination), true)
  assert.deepEqual(JSON.parse(readFileSync(join(destination, 'secrets.json'), 'utf8')), { [id]: [1, 2, 3] })
  assert.throws(() => importTestCredential(vault, destination))
  writeFileSync(join(source, 'secrets.json'), '{}')
  assert.throws(() => saveTestCredential(source, vault))
  assert.deepEqual(JSON.parse(readFileSync(vault, 'utf8')), { [id]: [1, 2, 3] })
})
