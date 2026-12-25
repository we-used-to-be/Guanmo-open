// @vitest-environment node
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { DB_SCHEMA, splitDatabaseSchemaStatements } from '@/services/database/schema'
import { persistConversationSession, loadConversationMessages } from '@/services/agent/conversationCommands'
import { loadEarlyChatMessages } from '@/services/database/persistence'
import { prepareCompressedChatHistory } from '@/services/aiChatSummary'
import type { AiProvider, ChatMessage, ChatRequest } from '@/services/ai/types'
import { buildMessagesForModel } from '@/services/aiChatMessages'
import { estimateRequestTokens, modelInputLimit } from '@/services/ai/contextBudget'

const bridge = vi.hoisted(() => ({ get: vi.fn() }))
vi.mock('@/services/database/db', () => ({ isDatabaseReady: () => true, getDatabase: bridge.get }))

describe('conversation recovery from anonymous on-disk SQLite', () => {
  it('rebuilds lost in-memory summary after database reopen, recovers original early correction and leaves persisted turns unchanged', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'guanmo-summary-restart-'))
    const filename = join(dir, 'fixture.sqlite')
    let sqlite = new DatabaseSync(filename)
    const params = (values: SQLInputValue[]) => Object.fromEntries(values.map((value, index) => ['$' + (index + 1), value]))
    bridge.get.mockReturnValue({
      select: async (sql: string, values: SQLInputValue[] = []) => sqlite.prepare(sql).all(params(values)),
      execute: async (sql: string, values: SQLInputValue[] = []) => sqlite.prepare(sql).run(params(values)),
    })
    try {
      for (const statement of splitDatabaseSchemaStatements(DB_SCHEMA)) sqlite.exec(statement)
      const correction = 'User constraint: only red; never blue.'
      const rows = Array.from({ length: 32 }, (_, i) => [
        { id: 'u' + i, sessionId: 'session', role: 'user', content: i === 0 ? correction : 'Historical question ' + i, createdAt: i * 2 + 100, metadata: '{}' },
        { id: 'a' + i, sessionId: 'session', parentId: 'u' + i, role: 'assistant', content: 'Historical answer ' + i + ' ' + 'x'.repeat(1100), createdAt: i * 2 + 101, metadata: '{}' },
      ]).flat()
      await persistConversationSession({ id: 'session', title: 'Synthetic study' }, rows)
      await persistConversationSession({ id: 'foreign', title: 'Other session' }, [
        { id: 'private-u', sessionId: 'foreign', role: 'user', content: 'FOREIGN_PRIVATE_FIXTURE', createdAt: 1 },
        { id: 'private-a', sessionId: 'foreign', parentId: 'private-u', role: 'assistant', content: 'FOREIGN_PRIVATE_REPLY', createdAt: 2 },
      ])
      const original = await loadConversationMessages('session')
      // A new database connection and no previous summary cache model restarting
      // the application; retain only the recent page in memory as the UI does.
      sqlite.close()
      sqlite = new DatabaseSync(filename)
      const restored = await loadConversationMessages('session')
      expect(restored).toEqual(original)
      const messages: ChatMessage[] = restored.slice(-36).map(row => ({
        id: row.id, sessionId: row.session_id, role: row.role as ChatMessage['role'],
        parentId: row.parent_id ?? undefined, content: row.content, timestamp: row.created_at,
      }))
      expect(messages.some(message => message.content === correction)).toBe(false)
      const chat = vi.fn(async (request: ChatRequest) => {
        expect(JSON.stringify(request.messages)).toContain(correction)
        expect(JSON.stringify(request.messages)).not.toContain('FOREIGN_PRIVATE')
        return {
          content: JSON.stringify({ goals: [], constraints: [correction], corrections: [], conclusions: [], pending: [], evidence: [] }),
          finishReason: 'stop',
        }
      })
      const userMessage = { role: 'user', content: 'Current follow-up: what color is permitted?' } satisfies ChatMessage
      const options: Parameters<typeof prepareCompressedChatHistory>[0] = {
        client: { chat, contextWindow: 4096 } as unknown as AiProvider,
        messages, userMessage, sessionId: 'session', loadEarly: () => loadEarlyChatMessages('session'),
        getLiveHistoryVersion: () => messages, isCurrent: () => true, signal: new AbortController().signal,
        cache: { current: null },
      }
      expect(estimateRequestTokens(buildMessagesForModel({ history: messages, userMessage }))).toBeGreaterThan(modelInputLimit(4096))
      const result = await prepareCompressedChatHistory(options)
      expect(chat).toHaveBeenCalledTimes(1)
      expect(result[0].content).toContain(correction)
      expect(result[0].content).toContain('"id":"u0"')
      expect(result.at(-1)?.content).toContain('Historical answer 31')
      expect(estimateRequestTokens(buildMessagesForModel({ history: result, userMessage }))).toBeLessThanOrEqual(modelInputLimit(4096))
      expect(await loadConversationMessages('session')).toEqual(original)
      expect((await loadConversationMessages('foreign')).map(row => row.content)).toEqual(['FOREIGN_PRIVATE_FIXTURE', 'FOREIGN_PRIVATE_REPLY'])
    } finally {
      sqlite.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
