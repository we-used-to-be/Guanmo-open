import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ActionProposal } from '@/services/ai/types'
import {
  buildPendingActionResult,
  createActionProposal,
  decodePendingAction,
  decodeActionProposal,
} from '@/services/agent/actionProposal'
import { decodeAgentStepEvent } from '@/services/agent/session'
import { getTool } from '@/services/agent/toolRegistry'
import { registerBuiltinTools } from '@/services/agent/tools'
import { useChatStore } from '@/stores/chatStore'
import {
  executeActionProposalCommand as executeRegisteredAction,
  registerActionExecutor,
} from '@/services/actionProposalCommand'

const executeActionProposalCommand = vi.fn()
const executeReadingReminderCommand = vi.fn()
const { saveMemory } = vi.hoisted(() => ({ saveMemory: vi.fn(async () => undefined) }))

vi.mock('@/services/memory/memoryService', async importOriginal => ({
  ...await importOriginal<typeof import('@/services/memory/memoryService')>(),
  upsertExplicitMemory: saveMemory,
}))

vi.mock('@/services/database/persistence', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/database/persistence')>()
  return {
    ...actual,
    persistChatSession: vi.fn(),
    persistChatMessage: vi.fn(),
    loadRecentChatTurns: vi.fn().mockResolvedValue([]),
  }
})

function makeProposal(now = Date.now()): ActionProposal {
  const pending = decodePendingAction(JSON.parse(buildPendingActionResult(
    'create_reading_reminder',
    { title: '阅读笔记', dueAt: '2099-08-11T07:00:00Z', timezone:'Asia/Shanghai' },
    { title: '创建阅读提醒', target: '2099', preview: '阅读笔记' },
  )))!
  return createActionProposal(pending, { id: 'action-1', messageId: 'assistant-1', now })
}

describe('Agent 行动安全底座', () => {
  beforeEach(() => {
    saveMemory.mockClear()
    registerBuiltinTools()
    executeActionProposalCommand.mockReset()
    executeReadingReminderCommand.mockReset()
    registerActionExecutor('create_markdown_note', executeActionProposalCommand)
    registerActionExecutor('create_reading_reminder', executeReadingReminderCommand)
    useChatStore.setState({
      messages: [],
      error: null,
    })
  })

  it('preserves old scopes and requires explicit global scope for a project-category proposal', async () => {
    const pending = decodePendingAction(JSON.parse(buildPendingActionResult('save_memory',
      { content: '项目使用 SQLite', category: 'project' },
      { title: '保存长期记忆', target: '本地记忆', preview: '项目使用 SQLite' })))!
    const scoped = createActionProposal(pending, { id: 'scope-test', memoryScopeKey: 'd:/anonymous/original' })
    expect(decodeActionProposal(scoped)?.memoryScopeKey).toBe('d:/anonymous/original')
    await expect(executeRegisteredAction({ ...scoped, status: 'executing' })).rejects.toThrow('请重新发起保存')
    const legacy = createActionProposal(pending, { id: 'legacy-scope-test' })
    await expect(executeRegisteredAction({ ...legacy, status: 'executing' })).rejects.toThrow('请重新发起保存')
    expect(saveMemory).not.toHaveBeenCalled()
    const global = createActionProposal(pending, { id: 'global-scope-test', memoryScopeKey: null })
    await expect(executeRegisteredAction({ ...global, status: 'executing' })).resolves.toEqual({ status: 'completed' })
    expect(saveMemory).toHaveBeenCalledWith('项目使用 SQLite', 'project', { workspacePath: null })
  })

  it('行动提案消息通过 chatStore action 写入', () => {
    const proposal = makeProposal()
    useChatStore.getState().addMessage({
      id: 'assistant-1',
      role: 'assistant',
      content: '确认',
    })

    useChatStore.getState().updateMessageActionProposal('assistant-1', proposal)

    expect(useChatStore.getState().messages[0].actionProposal).toEqual(proposal)
  })

  it('工具注册表声明 effect、capability、确认策略与撤销说明', () => {
    expect(getTool('search_knowledge')).toMatchObject({ effect: 'read', confirmationPolicy: 'never' })
    expect(getTool('replace_current_tab_text')).toMatchObject({ effect: 'write_local', confirmationPolicy: 'required' })
    expect(getTool('propose_create_reading_reminder')).toMatchObject({
      effect: 'schedule',
      capability: 'reading_reminder',
      confirmationPolicy: 'required',
    })
  })

  it('高层工具只返回待确认提案，不直接执行副作用', async () => {
    expect(getTool('propose_save_reading_artifact')).toBeUndefined()
    expect(getTool('propose_create_markdown_note')).toBeUndefined()
    const raw = await getTool('save_memory')!.execute({ content:'喜欢短文', category:'preference' })
    expect(decodePendingAction(JSON.parse(raw))?.kind).toBe('save_memory')
    expect(saveMemory).not.toHaveBeenCalled()
  })

  it('提醒工具返回需要确认的行动提案', async () => {
    const tool = getTool('propose_create_reading_reminder')!
    expect(tool.parameters.find((parameter) => parameter.name === 'timezone')?.required).toBe(false)
    const raw = await tool.execute({
      title: '继续阅读',
      dueAt: '2099-08-11T15:00:00+08:00',
    })
    expect(decodePendingAction(JSON.parse(raw))).toMatchObject({
      kind: 'create_reading_reminder',
      effect: 'schedule',
      payload: { title: '继续阅读', dueAt: new Date('2099-08-11T15:00:00+08:00').toISOString() },
    })
  })

  it('提醒确认卡可交给已注册执行器执行', async () => {
    const now = Date.now()
    const proposal: ActionProposal = {
      version: 1,
      id: 'reminder-action-1',
      messageId: 'assistant-1',
      kind: 'create_reading_reminder',
      effect: 'schedule',
      capability: 'reading_reminder',
      confirmationPolicy: 'required',
      status: 'executing',
      payload: {
        title: '继续阅读',
        dueAt: '2099-08-11T07:00:00.000Z',
        timezone: 'Asia/Shanghai',
      },
      display: { title: '创建一次性阅读提醒', target: '未来时间', preview: '继续阅读' },
      reversibleDescription: '可在提醒列表中取消',
      createdAt: now,
      updatedAt: now,
      expiresAt: now + 60_000,
    }
    executeReadingReminderCommand.mockResolvedValueOnce({ status: 'completed' })
    await expect(executeRegisteredAction(proposal)).resolves.toEqual({ status: 'completed' })
    expect(executeReadingReminderCommand).toHaveBeenCalledWith(proposal, undefined)
  })

  it('拒绝知识卡片提案', () => {
    expect(() => buildPendingActionResult(
      'save_reading_artifact',
      { artifactType: 'flashcard_set', title: '旧卡片', content: '旧内容' },
      { title: '保存阅读成果', target: '本地阅读成果库', preview: '旧内容' },
    )).toThrow(/成果类型无效/)

  })

  it('拒绝未注册动作和文件提案中的任意路径字段', () => {
    expect(() => decodePendingAction({ __pendingAction: true, kind: 'run_shell' })).toThrow(/未注册/)
    expect(() => buildPendingActionResult(
      'create_markdown_note',
      { title: '笔记', content: '正文', path: 'C:/arbitrary.md' },
      { title: '新建笔记', target: '系统对话框', preview: '正文' },
    )).toThrow(/未注册字段 path/)
  })

  it('外部工具事件必须先通过运行时解码', () => {
    const valid = decodeAgentStepEvent({
      type: 'observation',
      toolName: 'propose_create_markdown_note',
      content: buildPendingActionResult(
        'create_markdown_note',
        { title: '笔记', content: '正文' },
        { title: '新建笔记', target: '系统对话框', preview: '正文' },
      ),
      timestamp: 1,
    })
    expect(valid.type === 'observation' && valid.pendingAction?.kind).toBe('create_markdown_note')

    const invalid = decodeAgentStepEvent({
      type: 'observation',
      content: JSON.stringify({ __pendingAction: true, kind: 'run_shell', payload: {} }),
      timestamp: 2,
    })
    expect(invalid.type === 'observation' && invalid.pendingAction).toBeUndefined()
  })

  it('重复确认只执行一次', async () => {
    const proposal = makeProposal()
    useChatStore.setState({
      messages: [{ id: 'assistant-1', role: 'assistant', content: '确认', actionProposal: proposal }],
    })
    executeReadingReminderCommand.mockResolvedValue({ status: 'completed' })

    const { confirmActionProposalCommand } = await import('@/services/actionProposalCommand')
    await confirmActionProposalCommand(proposal.id)
    await confirmActionProposalCommand(proposal.id)

    expect(executeReadingReminderCommand).toHaveBeenCalledTimes(1)
    expect(useChatStore.getState().messages[0].actionProposal?.status).toBe('completed')
  })

  it('拒绝后即使收到确认也不执行提醒', async () => {
    const proposal = makeProposal()
    useChatStore.setState({
      messages: [{ id: 'assistant-1', role: 'assistant', content: '确认', actionProposal: proposal }],
    })

    const { confirmActionProposalCommand, rejectActionProposalCommand } = await import('@/services/actionProposalCommand')
    rejectActionProposalCommand(proposal.id)
    await confirmActionProposalCommand(proposal.id)

    expect(executeReadingReminderCommand).not.toHaveBeenCalled()
    expect(useChatStore.getState().messages[0].actionProposal?.status).toBe('rejected')
  })

  it('过期提案不会执行', async () => {
    const proposal = { ...makeProposal(1), expiresAt: 2 }
    useChatStore.setState({
      messages: [{ id: 'assistant-1', role: 'assistant', content: '确认', actionProposal: proposal }],
    })

    const { confirmActionProposalCommand } = await import('@/services/actionProposalCommand')
    await confirmActionProposalCommand(proposal.id)

    expect(executeReadingReminderCommand).not.toHaveBeenCalled()
    expect(useChatStore.getState().messages[0].actionProposal).toMatchObject({
      status: 'expired',
      errorCategory: 'expired',
    })
  })

  it('目标变化和执行失败记录匿名错误类别，不记录路径或正文', async () => {
    const proposal = makeProposal()
    useChatStore.setState({
      messages: [{ id: 'assistant-1', role: 'assistant', content: '确认', actionProposal: proposal }],
    })
    executeReadingReminderCommand.mockRejectedValue(new Error('来源消息已变化'))

    const { confirmActionProposalCommand } = await import('@/services/actionProposalCommand')
    await confirmActionProposalCommand(proposal.id)

    const audit = useChatStore.getState().messages[0].actionProposal
    expect(audit).toMatchObject({ status: 'failed', errorCategory: 'target_changed' })
    expect(JSON.stringify({ kind: audit?.kind, status: audit?.status, errorCategory: audit?.errorCategory })).not.toContain('C:/')
  })
})
