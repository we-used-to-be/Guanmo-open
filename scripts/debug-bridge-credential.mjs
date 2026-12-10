import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { Buffer } from 'node:buffer'

const connectionId = `connection:${Buffer.from('chat\nopenai-chat\nhttps://api.deepseek.com').toString('hex')}`

function readCredential(path) {
  const file = readFileSync(path)
  if (file.length > 100_000) throw new Error('Invalid test credential file')
  const entry = JSON.parse(file.toString('utf8'))[connectionId]
  if (!Array.isArray(entry) || entry.length < 1 || entry.length > 50_000 || !entry.every((byte) => Number.isInteger(byte) && byte >= 0 && byte <= 255)) {
    throw new Error('DeepSeek test credential is not configured')
  }
  return { [connectionId]: entry }
}

export function importTestCredential(vaultPath, configDirectory) {
  if (!existsSync(vaultPath)) return false
  try {
    const credential = readCredential(vaultPath)
    mkdirSync(configDirectory, { recursive: true })
    writeFileSync(join(configDirectory, 'secrets.json'), JSON.stringify(credential), { flag: 'wx' })
    return true
  } catch {
    throw new Error('Unable to import the DeepSeek test credential')
  }
}

export function saveTestCredential(configDirectory, vaultPath) {
  try {
    const credential = readCredential(join(configDirectory, 'secrets.json'))
    mkdirSync(dirname(vaultPath), { recursive: true })
    const temporary = `${vaultPath}.${randomUUID()}.tmp`
    writeFileSync(temporary, JSON.stringify(credential), { flag: 'wx' })
    renameSync(temporary, vaultPath)
  } catch {
    throw new Error('Unable to save the DeepSeek test credential')
  }
}
