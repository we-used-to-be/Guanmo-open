import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PromptComposer } from '@/components/ai/PromptComposer'
import { useChatStore } from '@/stores/chatStore'
import { useSettingsStore } from '@/stores/settingsStore'

vi.mock('@/components/ai/ManualToolToggle', () => ({ ManualToolToggle: () => null }))
vi.mock('@/services/aiContext', () => ({ addFileContextTag: vi.fn(), addFolderContextTag: vi.fn() }))
const preference = vi.hoisted(() => ({ reduced: true }))
vi.mock('motion/react', async (original) => ({ ...(await original<typeof import('motion/react')>()), useReducedMotion: () => preference.reduced }))

afterEach(() => {
  preference.reduced = true
  act(() => {
    useChatStore.getState().setDraftInput('')
    useChatStore.getState().clearContextTags()
    useSettingsStore.getState().updateAppearanceSettings({ aiAssistantFontSize: 14 })
  })
})

describe('Prompt composer motion preserves immediate functionality', () => {
  it('resizes external draft content with a 120px cap and clears without residual height', () => {
    render(<PromptComposer streaming={false} onSend={vi.fn()} onCancel={vi.fn()} />)
    const textarea = screen.getByPlaceholderText('输入消息... (Enter 发送)') as HTMLTextAreaElement
    Object.defineProperty(textarea, 'scrollHeight', { configurable: true, get: () => textarea.value ? 180 : 20 })
    act(() => useChatStore.getState().setDraftInput('a\nb\nc'))
    expect(textarea.value).toBe('a\nb\nc')
    expect(textarea.style.height).toBe('120px')
    act(() => useChatStore.getState().setDraftInput(''))
    expect(textarea.style.height).toBe('20px')
  })

  it('remeasures the draft after an assistant font size change, even without a width change', () => {
    render(<PromptComposer streaming={false} onSend={vi.fn()} onCancel={vi.fn()} />)
    const textarea = screen.getByPlaceholderText('输入消息... (Enter 发送)') as HTMLTextAreaElement
    Object.defineProperty(textarea, 'scrollHeight', { configurable: true, get: () => useSettingsStore.getState().appearance.aiAssistantFontSize * (textarea.value ? 2 : 1.5) })
    act(() => useSettingsStore.getState().updateAppearanceSettings({ aiAssistantFontSize: 16 }))
    expect(textarea.style.height).toBe('24px')
    fireEvent.change(textarea, { target: { value: 'two lines' } })
    expect(textarea.style.height).toBe('32px')
    act(() => useSettingsStore.getState().updateAppearanceSettings({ aiAssistantFontSize: 14 }))
    expect(textarea.style.height).toBe('28px')
  })

  it('does not submit a composing Enter or defer the draft value', () => {
    const send = vi.fn()
    render(<PromptComposer streaming={false} onSend={send} onCancel={vi.fn()} />)
    const textarea = screen.getByPlaceholderText('输入消息... (Enter 发送)') as HTMLTextAreaElement
    fireEvent.compositionStart(textarea)
    fireEvent.change(textarea, { target: { value: '中文' } })
    fireEvent.keyDown(textarea, { key: 'Enter', isComposing: true })
    expect(useChatStore.getState().draftInput).toBe('中文')
    expect(send).not.toHaveBeenCalled()
    fireEvent.compositionEnd(textarea)
    fireEvent.keyDown(textarea, { key: 'Enter' })
    expect(send).toHaveBeenCalledTimes(1)
  })

  it('animates moderate height changes without delaying text or restarting the full duration', () => {
    preference.reduced = false
    render(<PromptComposer streaming={false} onSend={vi.fn()} onCancel={vi.fn()} />)
    const textarea = screen.getByPlaceholderText('输入消息... (Enter 发送)') as HTMLTextAreaElement
    Object.defineProperty(textarea, 'scrollHeight', { configurable: true, get: () => 40 })
    vi.spyOn(textarea, 'getBoundingClientRect').mockImplementation(() => ({
      height: textarea.getAnimations?.().length ? 20 : Number.parseFloat(textarea.style.height),
    } as DOMRect))
    Object.defineProperty(textarea, 'getAnimations', { value: () => animate.mock.calls.length ? [{}] : [] })
    const cancel = vi.fn()
    const animate = vi.fn(() => ({
      cancel, currentTime: 60, effect: { getTiming: () => ({ duration: 120 }) },
    }))
    Object.defineProperty(textarea, 'animate', { configurable: true, value: animate })
    fireEvent.change(textarea, { target: { value: 'first\nsecond' } })
    expect(textarea.value).toBe('first\nsecond')
    expect(textarea.style.height).toBe('40px')
    expect(animate).toHaveBeenLastCalledWith([{ height: '20px' }, { height: '40px' }], expect.objectContaining({ duration: 120 }))
    fireEvent.change(textarea, { target: { value: 'first\nsecond!' } })
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(animate).toHaveBeenLastCalledWith([{ height: '20px' }, { height: '40px' }], expect.objectContaining({ duration: 60 }))
  })

  it('removes attachments from the actual draft immediately and restores the input focus', () => {
    act(() => {
      for (const title of ['Alpha', 'Beta']) useChatStore.getState().addContextTag({ type: 'file', title, filePath: '/' + title, content: null, preview: title })
    })
    render(<PromptComposer streaming={false} onSend={vi.fn()} onCancel={vi.fn()} />)
    const textarea = screen.getByPlaceholderText('输入消息... (Enter 发送)')
    const remove = screen.getAllByTitle('移除')[0]
    remove.focus()
    fireEvent.click(remove)
    expect(useChatStore.getState().contextTags.map(tag => tag.title)).toEqual(['Beta'])
    expect(textarea).toHaveFocus()
  })
})
