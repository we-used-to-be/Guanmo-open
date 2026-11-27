import assert from 'node:assert/strict'
import { buildSelectionContextWindow } from '../src/services/agent/selectionContext'
import { estimateSemanticTokens } from '../src/services/rag/semanticChunker'

function rangeOf(content: string, selected: string) {
  const from = content.indexOf(selected)
  assert.notEqual(from, -1, `未找到测试选区：${selected}`)
  return { from, to: from + selected.length }
}

function chunkContents(content: string, selected: string) {
  const result = buildSelectionContextWindow(content, rangeOf(content, selected), true, 1)
  assert.ok(result, '应当生成选区上下文')
  return result.chunks.map((chunk) => chunk.content)
}

function directionalChunks(
  content: string,
  selected: string,
  direction: 'before' | 'after' | 'both',
  level: 1 | 2 = 1,
) {
  const result = buildSelectionContextWindow(content, rangeOf(content, selected), true, level, direction)
  assert.ok(result, '应当生成定向选区上下文')
  return result.chunks.map((chunk) => ({ role: chunk.role, content: chunk.content }))
}

{
  const content = [
    '# 上一个标题',
    '',
    '上一个标题的正文。',
    '',
    '# 目标标题',
    '',
    '目标标题的第一段正文。',
    '',
    '目标标题的第二段正文。',
  ].join('\n')
  const chunks = chunkContents(content, '# 目标标题')
  assert.deepEqual(chunks, ['目标标题的第一段正文。', '目标标题的第二段正文。'])
}


{
  const content = [
    '# 上一个标题',
    '',
    '与选区高度相关的上文。',
    '',
    '当前选区讨论苹果。',
    '',
    '# 下一个标题',
    '',
    '答案位于语义无关的斑马段落。',
  ].join('\n')
  assert.deepEqual(directionalChunks(content, '当前选区讨论苹果。', 'after'), [
    { role: 'current', content: '当前选区讨论苹果。' },
    { role: 'after', content: '答案位于语义无关的斑马段落。' },
  ])
}

{
  const content = [
    '# 目标标题',
    '',
    '直属正文。',
    '',
    '## 子标题',
    '',
    '子标题正文。',
    '',
    '# 后续标题',
    '',
    '不属于目标标题的正文。',
  ].join('\n')
  assert.deepEqual(directionalChunks(content, '# 目标标题', 'after'), [
    { role: 'current', content: '直属正文。' },
    { role: 'after', content: '子标题正文。' },
  ])
}

{
  const content = ['前文。', '', '当前段落。', '', '后文。'].join('\n')
  assert.deepEqual(directionalChunks(content, '当前段落。', 'before'), [
    { role: 'before', content: '前文。' },
    { role: 'current', content: '当前段落。' },
  ])
}

{
  const first = `第一段${'甲'.repeat(350)}`
  const second = `第二段${'乙'.repeat(350)}`
  const third = `第三段${'丙'.repeat(350)}`
  const content = ['# 标题', '', '当前段落。', '', first, '', second, '', third].join('\n')
  assert.deepEqual(directionalChunks(content, '当前段落。', 'after', 1), [
    { role: 'current', content: '当前段落。' },
    { role: 'after', content: first },
  ])
  assert.deepEqual(directionalChunks(content, '当前段落。', 'after', 2), [
    { role: 'after', content: second },
    { role: 'after', content: third },
  ])
}

{
  const content = ['# 空标题', '', '# 后续标题', '', '后续正文。'].join('\n')
  const result = buildSelectionContextWindow(content, rangeOf(content, '# 空标题'), true, 1, 'after')
  assert.equal(result?.diagnostics.emptyReason, 'heading-without-content')
  assert.deepEqual(result?.chunks, [])
}

{
  const content = [
    '# 上一个标题',
    '',
    '上一个标题的正文。',
    '',
    '# 目标标题',
    '',
    '目标标题的正文。',
  ].join('\n')
  const chunks = chunkContents(content, '目标标题')
  assert.deepEqual(chunks, ['目标标题的正文。'])
}

{
  const paragraphs = Array.from({ length: 16 }, (_, i) => `苹果上下文${i}：${'苹果关系'.repeat(38)}`)
  const current = '苹果关系当前结论。'
  const content = ['# 标题', '', ...paragraphs.slice(0, 8).flatMap(p => [p, '']), current, '', ...paragraphs.slice(8).flatMap(p => [p, ''])].join('\n')
  const range = rangeOf(content, current)
  const first = buildSelectionContextWindow(content, range, true, 1, 'auto')!
  const second = buildSelectionContextWindow(content, range, true, 2, 'auto')!
  const firstIds = new Set(first.chunks.map(chunk => `${chunk.startLine}:${chunk.endLine}`))
  assert.ok(second.chunks.every(chunk => !firstIds.has(`${chunk.startLine}:${chunk.endLine}`)))
  const deliveredTokens = [...first.chunks, ...second.chunks].reduce((total, chunk) => total + estimateSemanticTokens(chunk.content), 0)
  assert.ok(deliveredTokens <= 1400, `累计预算超限：${deliveredTokens}`)
  assert.equal(second.diagnostics.totalTokens, deliveredTokens)
}

{
  const paragraphs = Array.from({ length: 10 }, (_, i) => `段落${i}${'甲'.repeat(190)}`)
  const current = '当前选择。'
  const content = [...paragraphs.slice(0, 5).flatMap(p => [p, '']), current, '', ...paragraphs.slice(5).flatMap(p => [p, ''])].join('\n')
  for (const direction of ['before', 'after', 'both'] as const) {
    const first = buildSelectionContextWindow(content, rangeOf(content, current), true, 1, direction)!
    const second = buildSelectionContextWindow(content, rangeOf(content, current), true, 2, direction)!
    const ids = new Set(first.chunks.map(chunk => `${chunk.startLine}:${chunk.endLine}`))
    assert.ok(second.chunks.every(chunk => !ids.has(`${chunk.startLine}:${chunk.endLine}`)))
    const total = [...first.chunks, ...second.chunks].reduce((sum, chunk) => sum + estimateSemanticTokens(chunk.content), 0)
    assert.ok(total <= 1400, `${direction} 累计预算超限：${total}`)
    assert.equal(second.diagnostics.totalTokens, total)
  }
}

console.log('selection context checks passed')
