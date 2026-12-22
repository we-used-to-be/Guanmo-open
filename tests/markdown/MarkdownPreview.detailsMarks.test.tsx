import { createRef } from 'react'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, beforeAll, afterAll, describe, expect, it, vi } from 'vitest'
import { MarkdownPreview } from '@/components/editor/MarkdownPreview'
import type { MarkdownPreviewHandle } from '@/components/editor/markdownPreviewTypes'
import { createMarkdownPreviewModel } from '@/services/markdownPreviewModel'
import { buildDocumentRangeInfo, domPointToSourceOffset, getTextForSourceRange } from '@/services/previewHighlight'
import { createReadingMarkAnchor, readingDocumentId, type ReadingMark } from '@/services/readingMarks'

const path = 'D:/synthetic.md'
const cssHighlights = new Map<string, Set<Range>>()
beforeAll(() => {
  vi.stubGlobal('CSS', { highlights: cssHighlights })
  vi.stubGlobal('Highlight', class extends Set<Range> {})
})
afterEach(cleanup)
afterAll(() => vi.unstubAllGlobals())

function markAt(source: string, from: number, to: number, note: boolean): ReadingMark {
  const model = createMarkdownPreviewModel(source)
  const info = buildDocumentRangeInfo(model, from, to)!
  return {
    id: 'saved', type: note ? 'annotation' : 'highlight', note: note ? '重点' : '', color: 'blue',
    documentId: readingDocumentId(path), documentPath: path, createdAt: 1, updatedAt: 1,
    anchor: createReadingMarkAnchor(model, { ...info, from, to, text: getTextForSourceRange(model, from, to) }),
  }
}

function painted(kind: string) {
  return [...(cssHighlights.get(kind) ?? [])].filter(r => r.startContainer.isConnected && r.toString())
}

describe('展开答案中的选区与阅读标注', () => {
  it.each([false, true])('恢复已有标注，精准定位同名文字；nested=%s', async nested => {
    const needle = '不必然。'
    const answer = nested
      ? '<details><summary>内层</summary>\n\n**不必然。** 与普通文字\n\n</details>'
      : '不必然。** 流水线提高的是吞吐率，即单位时间完成的任务数；单任务仍须依次经过各段。'
    const input = needle + '\n\n<details>\n<summary>展开查看参考答案</summary>\n\n' + answer + '\n\n</details>\n\n' + needle
    const source = nested ? input.replace(/\n/g, '\r\n') : input
    const from = source.indexOf(needle, source.indexOf('<summary>'))
    const mark = markAt(source, from, from + needle.length, nested)
    const ui = render(<MarkdownPreview content={source} documentKey="details" documentVersion={1} filePath={path} readingMarks={[mark]} />)
    await waitFor(() => expect(ui.container.querySelector('details p')).toBeTruthy())
    const panels = [...ui.container.querySelectorAll('details')]
    expect(panels).toHaveLength(nested ? 2 : 1)
    for (const panel of panels) { panel.open = true; fireEvent(panel, new Event('toggle')) }
    const target = panels[panels.length - 1].querySelector('[data-gm-reading-mark-id="saved"]')!
    expect(target?.textContent).toBe(needle)
    expect(domPointToSourceOffset(target.firstChild!, 0)).toBe(from)
    await waitFor(() => expect(painted('reading-mark-blue').map(r => r.toString())).toEqual([needle]))
    expect(painted('reading-mark-blue').every(r => target.contains(r.startContainer))).toBe(true)
    panels[0].open = false; fireEvent(panels[0], new Event('toggle'))
    panels[0].open = true; fireEvent(panels[0], new Event('toggle'))
    expect(painted('reading-mark-blue').map(r => r.toString())).toEqual([needle])
  })

  it('原生拖选已转成源码选区后，有对应临时颜色，而非只保存了 offset', async () => {
    const source = '<details><summary>展开</summary>\n\n答案 **吞吐率** 提高。\n\n</details>'
    const ref = createRef<MarkdownPreviewHandle>()
    const ui = render(<MarkdownPreview ref={ref} content={source} documentKey="select-details" documentVersion={1} filePath={path} />)
    await waitFor(() => expect(ui.container.querySelector('details strong span')).toBeTruthy())
    const panel = ui.container.querySelector('details')!; panel.open = true
    const leaf = panel.querySelector('strong span')!.firstChild!
    fireEvent.mouseDown(leaf.parentElement!, { button: 0, clientX: 5, clientY: 50 })
    const range = document.createRange(); range.selectNodeContents(leaf)
    window.getSelection()!.removeAllRanges(); window.getSelection()!.addRange(range)
    fireEvent.mouseUp(document, { button: 0, clientX: 100, clientY: 50 })
    await waitFor(() => expect(ref.current?.getSelection()?.text).toBe('吞吐率'))
    expect(painted('preview-selection').map(r => r.toString())).toEqual(['吞吐率'])
  })
})
