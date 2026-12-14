import { describe, expect, it } from 'vitest'
import {
  buildDocumentRangeInfo,
  buildDomRangesForSourceRange,
  createSourceOffsetAnnotator,
  createReadingMarkHitRegionAnnotator,
  collectAnnotatedTextNodes,
  domPointToSourceOffset,
  findWordRangeAt,
  getTextForSourceRange,
} from '@/services/previewHighlight'
import { buildSourceTextBoundaries, createMarkdownPreviewModel, searchVisibleText } from '@/services/markdownPreviewModel'

function renderAnnotated(container: HTMLElement, tree: unknown): void {
  // 最小 HAST → DOM 序列化：仅覆盖测试所需的 element/text 两类节点
  const build = (node: any, parent: Node) => {
    if (node.type === 'text') {
      parent.appendChild(document.createTextNode(node.value))
      return
    }
    const element = document.createElement(node.tagName ?? 'span')
    for (const [key, value] of Object.entries(node.properties ?? {})) {
      element.setAttribute(key.replace(/([A-Z])/g, (c) => `-${c.toLowerCase()}`), String(value))
    }
    for (const child of node.children ?? []) build(child, element)
    parent.appendChild(element)
  }
  build(tree, container)
}

describe('previewHighlight 统一 DocumentRange 基础设施', () => {
  it('buildDocumentRangeInfo：全局 offset → 块 ID + 局部 offset', () => {
    const model = createMarkdownPreviewModel('# 标题\n\n第一段文本\n\n第二段文本')
    const firstParagraph = model.blocks.find((b) => b.rawSource.includes('第一段'))
    const secondParagraph = model.blocks.find((b) => b.rawSource.includes('第二段'))
    if (!firstParagraph || !secondParagraph) throw new Error('fixture 解析失败')

    const info = buildDocumentRangeInfo(
      model,
      firstParagraph.startOffset + 3,
      secondParagraph.startOffset + 5,
    )
    if (!info) throw new Error('range 构建失败')
    expect(info.range.startBlockId).toBe(firstParagraph.blockId)
    expect(info.range.startOffset).toBe(3)
    expect(info.range.endBlockId).toBe(secondParagraph.blockId)
    expect(info.range.endOffset).toBe(5)
  })

  it('getTextForSourceRange：跨块提取渲染可见文本，不受 DOM 挂载影响', () => {
    const model = createMarkdownPreviewModel('# 标题\n\n**加粗**文本\n\n第二段内容')
    const first = model.blocks.find((b) => b.rawSource.includes('加粗'))
    const second = model.blocks.find((b) => b.rawSource.includes('第二段'))
    if (!first || !second) throw new Error('fixture 解析失败')

    // 选区覆盖"加粗文本"的后半 + 整个第二段
    const from = first.startOffset + first.rawSource.indexOf('文本')
    const to = second.endOffset
    const text = getTextForSourceRange(model, from, to)
    expect(text).toContain('文本')
    expect(text).toContain('第二段内容')
    expect(text).not.toContain('**')
  })

  it('findWordRangeAt：Unicode 词边界扩展', () => {
    const model = createMarkdownPreviewModel('Hello 观墨世界 Markdown')
    const offset = model.rawContent.indexOf('观墨')
    const word = findWordRangeAt(model, offset + 1)
    if (!word) throw new Error('选词失败')
    expect(model.rawContent.slice(word.from, word.to)).toBe('观墨世界')
  })

  it('annotator：仅标注携带精确 position 的 text，无 position 子树跳过', () => {
    const tree = {
      type: 'element',
      tagName: 'p',
      children: [
        { type: 'text', value: '精确文本', position: { start: { offset: 10 }, end: { offset: 14 } } },
        { type: 'text', value: '重建文本' },
      ],
    }
    const transform = (createSourceOffsetAnnotator(100) as any)()
    transform(tree)
    const first = tree.children[0]
    expect(first.tagName).toBe('span')
    expect(first.properties.dataGmSrcFrom).toBe(110)
    expect(first.properties.dataGmSrcTo).toBe(114)
    // 无 position 的 text（KaTeX/highlight 重建子树）保持原样
    expect(tree.children[1].type).toBe('text')
  })

  it('代码块语法高亮 token：使用模型 textSegments 恢复源码映射', () => {
    const source = '```ts\r\nconst 😀 = 1\r\nreturn 2\r\n```'
    const model = createMarkdownPreviewModel(source)
    const block = model.blocks.find((item) => item.type === 'code')
    if (!block) throw new Error('代码块解析失败')
    const tree = {
      type: 'element',
      tagName: 'code',
      position: { start: { offset: 0 }, end: { offset: source.length } },
      children: [
        { type: 'element', tagName: 'span', properties: { className: ['hljs-keyword'] }, children: [{ type: 'text', value: 'const' }] },
        { type: 'text', value: ' ' },
        { type: 'element', tagName: 'span', properties: { className: ['hljs-variable'] }, children: [{ type: 'text', value: '😀' }] },
        { type: 'text', value: ' = 1\n' },
        { type: 'element', tagName: 'span', properties: { className: ['hljs-keyword'] }, children: [{ type: 'text', value: 'return' }] },
        { type: 'text', value: ' 2\n' },
      ],
    }
    const transform = (createSourceOffsetAnnotator(0, source, block.textSegments) as any)()
    transform(tree)

    const container = document.createElement('div')
    renderAnnotated(container, tree)
    document.body.appendChild(container)
    const annotated = collectAnnotatedTextNodes(container)
    expect(annotated.map((entry) => entry.node.textContent)).toEqual(['const', ' ', '😀', ' = 1\n', 'return', ' 2'])
    const emoji = annotated.find((entry) => entry.node.textContent === '😀')
    expect(emoji?.from).toBe(source.indexOf('😀'))
    expect(emoji?.to).toBe(source.indexOf('😀') + 2)
    const returnEntry = annotated.find((entry) => entry.node.textContent === 'return')
    expect(returnEntry?.from).toBe(source.indexOf('return'))
    expect(buildDomRangesForSourceRange(container, source.indexOf('😀'), source.indexOf('😀') + 2)).toHaveLength(1)
    document.body.removeChild(container)
  })

  it.each(['\n', '\r', '\r\n'])('高亮代码仅复用同值单叶，批注切片保留类和原始 UTF-16 偏移：%j', (eol) => {
    const fragment = ['~~~ts', '/*😀', '注*/', 'const x = 1', '~~~'].join(eol)
    const prefix = '题目🙂' + eol + eol
    const source = prefix + fragment
    const block = createMarkdownPreviewModel(source).blocks.find((entry) => entry.type === 'code')!
    const token = (value: string, name: string) => ({
      type: 'element', tagName: 'span', properties: { className: [name] }, children: [{ type: 'text', value }],
    })
    const comment = token('/*😀\n注*/', 'hljs-comment')
    const keyword = token('const', 'hljs-keyword')
    const trailing = token(' x = 1\n', 'hljs-string')
    const tree = {
      type: 'element', tagName: 'code', properties: { className: ['hljs', 'language-ts'] },
      position: { start: { offset: 0 }, end: { offset: fragment.length } },
      children: [comment, { type: 'text', value: '\n' }, keyword, trailing],
    }
    createSourceOffsetAnnotator(prefix.length, fragment, block.textSegments)()(tree)
    const start = source.indexOf('const')
    expect(keyword.properties).toMatchObject({ className: ['hljs-keyword'], dataGmSrcFrom: start, dataGmSrcTo: start + 5 })
    expect(trailing.properties).not.toHaveProperty('dataGmSrcFrom')
    if (eol === '\n') expect(comment.children[0].type).toBe('text')
    createReadingMarkHitRegionAnnotator([{ id: 'm1', from: start + 1, to: start + 4 }])()(tree)
    const pieces = tree.children.filter((n) => 'properties' in n && n.properties?.className?.[0] === 'hljs-keyword')
    expect(pieces).toHaveLength(3)
    expect(pieces[1]).toMatchObject({ properties: { dataGmSrcFrom: start + 1, dataGmSrcTo: start + 4, dataGmReadingMarkId: 'm1' }, children: [{ value: 'ons' }] })
    const container = document.createElement('div')
    renderAnnotated(container, tree)
    const entries = collectAnnotatedTextNodes(container)
    expect(entries.map((entry) => entry.node.textContent).join('')).toBe('/*😀\n注*/\nconst x = 1')
    const note = entries.find((entry) => entry.node.textContent?.includes('注'))!
    expect(domPointToSourceOffset(note.node, note.node.textContent!.indexOf('注'))).toBe(source.indexOf('注'))
    expect(buildDomRangesForSourceRange(container, start + 1, start + 4)[0].toString()).toBe('ons')
  })

  it('未验证为独占的高亮叶保留独立映射，不把 id 或原始 HTML 属性提升为多个命中区', () => {
    for (const [raw, name, attrs] of [
      ['~~~ts\nconst\n~~~', 'hljs-keyword', { id: 'source-id' }],
      ['~~~ts\nconst\n~~~', 'custom', {}],
      ['<code>const</code>', 'hljs-keyword', {}],
    ] as const) {
      const start = raw.indexOf('const')
      const token = { type: 'element', tagName: 'span', properties: { className: [name], ...attrs }, children: [{ type: 'text', value: 'const' }] }
      const tree = { type: 'element', tagName: 'code', properties: { className: ['hljs'] }, position: { start: { offset: 0 }, end: { offset: raw.length } }, children: [token] }
      createSourceOffsetAnnotator(0, raw, [{ from: start, to: start + 5, text: 'const' }])()(tree)
      expect(token.properties).not.toHaveProperty('dataGmSrcFrom')
      expect(token.children[0]).toMatchObject({ tagName: 'span', properties: { dataGmSrcFrom: start, dataGmSrcTo: start + 5 } })
    }
  })

  it('代码块可见文本失配时不猜测源码 offset', () => {
    const source = '```ts\nconst x\n```'
    const model = createMarkdownPreviewModel(source)
    const block = model.blocks.find((item) => item.type === 'code')
    if (!block) throw new Error('代码块解析失败')
    const tree = {
      type: 'element',
      tagName: 'code',
      position: { start: { offset: 0 }, end: { offset: source.length } },
      children: [{ type: 'text', value: 'const y\n' }],
    }
    const transform = (createSourceOffsetAnnotator(0, source, block.textSegments) as any)()
    transform(tree)
    expect(JSON.stringify(tree)).not.toContain('dataGmSrcFrom')
  })

  it('缩进代码块：去除缩进后仍映射 Tab 与多行源码位置', () => {
    const source = '    const\t值 = 1\n    return 值\n'
    const model = createMarkdownPreviewModel(source)
    const block = model.blocks.find((item) => item.type === 'code')
    if (!block) throw new Error('缩进代码块解析失败')
    const tree = {
      type: 'element',
      tagName: 'code',
      position: { start: { offset: 0 }, end: { offset: source.length } },
      children: [{ type: 'text', value: 'const\t值 = 1\nreturn 值\n' }],
    }
    const transform = (createSourceOffsetAnnotator(0, source, block.textSegments) as any)()
    transform(tree)
    const container = document.createElement('div')
    renderAnnotated(container, tree)
    document.body.appendChild(container)
    const annotated = collectAnnotatedTextNodes(container)
    expect(annotated.map((entry) => entry.node.textContent).join('')).toBe('const\t值 = 1\nreturn 值')
    expect(annotated[0].from).toBe(source.indexOf('const'))
    expect(annotated.at(-1)?.to).toBe(source.lastIndexOf('值') + 1)
    document.body.removeChild(container)
  })

  it('DOM ↔ 源码 offset：domPointToSourceOffset 与 buildDomRangesForSourceRange 一致', () => {
    const container = document.createElement('div')
    const tree = {
      type: 'element',
      tagName: 'p',
      children: [
        { type: 'text', value: '前文', position: { start: { offset: 0 }, end: { offset: 2 } } },
        { type: 'text', value: '目标文本', position: { start: { offset: 2 }, end: { offset: 6 } } },
        { type: 'text', value: '后文', position: { start: { offset: 6 }, end: { offset: 8 } } },
      ],
    }
    const transform = (createSourceOffsetAnnotator(0) as any)()
    transform(tree)
    renderAnnotated(container, tree)
    document.body.appendChild(container)

    const annotated = collectAnnotatedTextNodes(container)
    expect(annotated).toHaveLength(3)

    // caret → 源码 offset（等长映射）
    const targetNode = annotated[1].node
    expect(domPointToSourceOffset(targetNode, 0)).toBe(2)
    expect(domPointToSourceOffset(targetNode, 4)).toBe(6)
    expect(domPointToSourceOffset(container.firstElementChild!, 0)).toBe(0)

    // 源码区间 → DOM Range（目标区间命中第二段）
    const ranges = buildDomRangesForSourceRange(container, 3, 5)
    expect(ranges).toHaveLength(1)
    expect(ranges[0].startContainer).toBe(targetNode)
    expect(ranges[0].startOffset).toBe(1)
    expect(ranges[0].endOffset).toBe(3)
    document.body.removeChild(container)
  })

  it('inlineCode：DOM caret 使用去反引号后的源码 value 区间', () => {
    const source = '你好呀`openstore`好的'
    const tree = {
      type: 'element',
      tagName: 'p',
      children: [
        { type: 'text', value: '你好呀', position: { start: { offset: 0 }, end: { offset: 3 } } },
        {
          type: 'element',
          tagName: 'code',
          children: [{ type: 'text', value: 'openstore', position: { start: { offset: 3 }, end: { offset: 14 } } }],
        },
        { type: 'text', value: '好的', position: { start: { offset: 14 }, end: { offset: 16 } } },
      ],
    }
    const transform = (createSourceOffsetAnnotator(0, source) as any)()
    transform(tree)

    const container = document.createElement('div')
    renderAnnotated(container, tree)
    document.body.appendChild(container)
    const annotated = collectAnnotatedTextNodes(container)
    const codeNode = annotated[1].node

    expect(annotated[1].from).toBe(4)
    expect(annotated[1].to).toBe(13)
    expect(domPointToSourceOffset(codeNode, 4)).toBe(8)
    expect(domPointToSourceOffset(codeNode, 9)).toBe(13)

    const model = createMarkdownPreviewModel(source)
    expect(getTextForSourceRange(model, 8, 13)).toBe('store')
    expect(getTextForSourceRange(model, 2, 6)).toBe('呀op')
    expect(getTextForSourceRange(model, 11, 15)).toBe('re好')
    document.body.removeChild(container)
  })

  it('连续引用行映射选区、高亮和可见文本', () => {
    const source = '>if (nums[i] > 0) break;\n>数组已经升序排列'
    const visible = 'if (nums[i] > 0) break;\n数组已经升序排列'
    const model = createMarkdownPreviewModel(source)
    const tree = {
      type: 'element', tagName: 'p', children: [
        { type: 'text', value: visible, position: { start: { offset: 1 }, end: { offset: source.length } } },
      ],
    }
    ;(createSourceOffsetAnnotator(0, source, model.blocks[0].textSegments) as any)()(tree)
    const container = document.createElement('div')
    renderAnnotated(container, tree)
    document.body.appendChild(container)
    const annotated = collectAnnotatedTextNodes(container)
    expect(annotated).toHaveLength(1)
    const start = source.indexOf('数组')
    const offset = visible.indexOf('数组')
    expect(domPointToSourceOffset(annotated[0].node, offset)).toBe(start)
    expect(buildDomRangesForSourceRange(container, start, source.length)).toHaveLength(1)
    expect(getTextForSourceRange(model, start, source.length)).toBe('数组已经升序排列')
    document.body.removeChild(container)
  })

  it.each(['\n', '\r', '\r\n'])('跨行引用按本行前缀映射实体、嵌套引用与转义：%j', (eol) => {
    const before = '上文🙂' + eol + '  > > '
    const tail = 'A&amp;' + eol + '> > B\\*'
    const from = before.length
    const next = from + 6 + eol.length + 4
    const source = before + tail
    expect(buildSourceTextBoundaries(source, from, source.length, 'A&' + eol + 'B*'))
      .toEqual([from, from + 1, from + 6, ...(eol.length === 2 ? [from + 7] : []), next, next + 1, next + 3])
    const outside = '> 上文' + eol + '普通 '
    expect(buildSourceTextBoundaries(outside + tail, outside.length, outside.length + tail.length, 'A&' + eol + 'B*'))
      .toBeNull()
  })

  it('非等长文本：转义符与实体使用可见文本边界映射源码 offset', () => {
    const source = 'a\\*openstore\\*z'
    const tree = {
      type: 'element',
      tagName: 'p',
      children: [{ type: 'text', value: 'a*openstore*z', position: { start: { offset: 0 }, end: { offset: source.length } } }],
    }
    const transform = (createSourceOffsetAnnotator(0, source) as any)()
    transform(tree)

    const container = document.createElement('div')
    renderAnnotated(container, tree)
    document.body.appendChild(container)
    const escapedNode = collectAnnotatedTextNodes(container)[0].node
    expect(domPointToSourceOffset(escapedNode, 2)).toBe(3)
    expect(domPointToSourceOffset(escapedNode, 12)).toBe(14)
    document.body.removeChild(container)

    const entitySource = 'a &amp; openstore'
    const entityTree = {
      type: 'element',
      tagName: 'p',
      children: [{ type: 'text', value: 'a & openstore', position: { start: { offset: 0 }, end: { offset: entitySource.length } } }],
    }
    const entityTransform = (createSourceOffsetAnnotator(0, entitySource) as any)()
    entityTransform(entityTree)
    const entityContainer = document.createElement('div')
    renderAnnotated(entityContainer, entityTree)
    document.body.appendChild(entityContainer)
    const entityNode = collectAnnotatedTextNodes(entityContainer)[0].node
    expect(domPointToSourceOffset(entityNode, 3)).toBe(7)
    const entityRanges = buildDomRangesForSourceRange(entityContainer, 2, 7)
    expect(entityRanges).toHaveLength(1)
    expect(entityRanges[0].startOffset).toBe(2)
    expect(entityRanges[0].endOffset).toBe(3)
    document.body.removeChild(entityContainer)

    const model = createMarkdownPreviewModel(entitySource)
    expect(getTextForSourceRange(model, 2, 7)).toBe('&')
    expect(getTextForSourceRange(model, 7, entitySource.length)).toBe(' openstore')
    expect(searchVisibleText(model, '&')).toEqual([{ from: 2, to: 7, blockIndex: 0 }])

    const emojiSource = 'a &#x1F600; openstore'
    const emojiTree = {
      type: 'element',
      tagName: 'p',
      children: [{ type: 'text', value: 'a 😀 openstore', position: { start: { offset: 0 }, end: { offset: emojiSource.length } } }],
    }
    const emojiTransform = (createSourceOffsetAnnotator(0, emojiSource) as any)()
    emojiTransform(emojiTree)
    const emojiContainer = document.createElement('div')
    renderAnnotated(emojiContainer, emojiTree)
    document.body.appendChild(emojiContainer)
    const emojiNode = collectAnnotatedTextNodes(emojiContainer)[0].node
    expect(domPointToSourceOffset(emojiNode, 4)).toBe(11)
    const emojiRanges = buildDomRangesForSourceRange(emojiContainer, 2, 11)
    expect(emojiRanges).toHaveLength(1)
    expect(emojiRanges[0].startOffset).toBe(2)
    expect(emojiRanges[0].endOffset).toBe(4)
    document.body.removeChild(emojiContainer)

    const emojiModel = createMarkdownPreviewModel(emojiSource)
    expect(getTextForSourceRange(emojiModel, 2, 11)).toBe('😀')
    expect(searchVisibleText(emojiModel, '😀')).toEqual([{ from: 2, to: 11, blockIndex: 0 }])

    const htmlSource = 'a <span>&amp; openstore</span> z'
    const htmlModel = createMarkdownPreviewModel(htmlSource)
    const htmlBlock = htmlModel.blocks[0]
    expect(htmlBlock).toBeDefined()
    expect(getTextForSourceRange(htmlModel, htmlBlock.startOffset, htmlBlock.endOffset)).toBe('a & openstore z')
  })

  it('inlineCode：换行规范化后仍保持源码边界映射', () => {
    const source = '`open\nstore`'
    const tree = {
      type: 'element',
      tagName: 'p',
      children: [{
        type: 'element',
        tagName: 'code',
        children: [{ type: 'text', value: 'open store', position: { start: { offset: 0 }, end: { offset: source.length } } }],
      }],
    }
    const transform = (createSourceOffsetAnnotator(0, source) as any)()
    transform(tree)
    const container = document.createElement('div')
    renderAnnotated(container, tree)
    document.body.appendChild(container)
    const codeNode = collectAnnotatedTextNodes(container)[0].node
    expect(domPointToSourceOffset(codeNode, 4)).toBe(5)
    expect(domPointToSourceOffset(codeNode, 5)).toBe(6)
    expect(domPointToSourceOffset(codeNode, 10)).toBe(11)

    const model = createMarkdownPreviewModel(source)
    expect(getTextForSourceRange(model, 1, 11)).toBe('open\nstore')
    document.body.removeChild(container)
  })
})
