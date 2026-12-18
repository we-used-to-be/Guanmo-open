import { render } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { ChatBubble } from '@/components/ai/AiPanel'

describe('AI 消息公式', () => {
  it('渲染行内、独行和多行公式，保留代码中的公式文本', () => {
    const content = ['行内 $x^2$', '', '$$加速比 = \\frac{1}{(1-p) + \\frac{p}{s}}$$', '', '\\[', 'a^2 + b^2 = c^2', '\\]', '', '`$x$`'].join('\n')
    const { container } = render(<ChatBubble role="assistant" content={content} isLast={false} streaming={false} />)

    expect(container.querySelectorAll('.katex')).toHaveLength(3)
    expect(container.querySelectorAll('.katex-display')).toHaveLength(2)
    expect(container.querySelector('code')?.textContent).toBe('$x$')
  })
  it('保留代码块中的方括号定界符', () => {
    const content = ['```latex', '\\[x^2\\]', '```'].join('\n')
    const { container } = render(<ChatBubble role="assistant" content={content} isLast={false} streaming={false} />)
    expect(container.querySelector('code')?.textContent).toContain('\\[x^2\\]')
    expect(container.querySelector('.katex')).toBeNull()
  })
})
