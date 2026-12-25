import { nativeModalOwnsShortcuts } from '@/services/nativeModalShortcuts'
import ReactMarkdown, { type Components, type Options } from 'react-markdown'
import 'katex/dist/katex.min.css'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import rehypeHighlight from 'rehype-highlight'
import rehypeKatex from 'rehype-katex'
import { Highlighter } from 'lucide-react'
import { animate, AnimatePresence, motion, useMotionValue, useReducedMotion } from 'motion/react'
import { createContext, forwardRef, isValidElement, lazy, memo, Suspense, useCallback, useContext, useEffect, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { MarkdownImage, type ZoomImage } from './MarkdownImage'
import { MORPHING_MOTION_TOKENS } from '@/components/common/useMorphingMotion'
import { rehypeWindowsImagePaths } from '@/services/markdownImagePaths'
import { rehypeLocalLinkPaths } from '@/services/markdownLinks'
import { useEditorStore } from '@/stores/editorStore'
import { aiDropTarget, dropIntoComposer, trackInternalDrag } from '@/services/internalDrag'
import { isTauri } from '@/hooks/useTauri'
import { toast } from '@/services/toast'
import { describeFileOperationError } from '@/services/fileOperationErrors'
import { createHeadingId } from '@/services/markdownToc'
import { remarkStandaloneDisplayMath } from '@/services/markdownMath'
import { useSettingsStore } from '@/stores/settingsStore'
import { createMarkdownPreviewModel, computePreviewBlockLayout, computeVisibleRange, findAnchorTarget, findBlockIndexByLine, findBlockIndexByOffset, findVisiblePreviewRange, getEstimatedPreviewLineForTop, getEstimatedPreviewTopForLine, getSourceOffsetForLine, MARKDOWN_GFM_OPTIONS, searchVisibleText, type FootnoteDefinition, type FootnoteReference, type MarkdownPreviewModel, type PreviewBlock } from '@/services/markdownPreviewModel'
import {
  buildDocumentRangeInfo,
  buildDomRangesForSourceRange,
  indexWholePreviewHighlightLeaves,
  createReadingMarkHitRegionAnnotator,
  createSourceOffsetAnnotator,
  preserveMathPositions,
  domPointToSourceOffset,
  findWordRangeAt,
  getTextForSourceRange,
  previewHighlightRegistry,
} from '@/services/previewHighlight'
import { buildReadingMarkRangeIndex, findReadingMarkConflict, type CreateReadingMarkResult, type ReadingMark, type ReadingMarkColor } from '@/services/readingMarks'
import { eventMarker } from '@/services/eventMarker'
import { startHeadingScroll } from '@/services/headingScroll'
import { PREVIEW_SELECTION_DIAGNOSTICS_ENABLED, PreviewSelectionDiagnostics, type SelectionDiagnosticCause } from '@/services/previewSelectionDiagnostics'
import type {
  MarkdownPreviewHandle,
  MarkdownPreviewProps,
  MarkdownPreviewSourceRevealRequest,
  PreviewSearchState,
  PreviewSelectionSnapshot,
} from './markdownPreviewTypes'
import type { AnnotationHoverAnchor } from './AnnotationHoverOverlay'
import { ReadingMarkToolbarContent } from './ReadingMarkToolbarContent'
import { ReadingMarkToolbarShell, READING_MARK_TOOLBAR_CLOSE_DELAY } from './ReadingMarkToolbarShell'
export type {
  MarkdownBlockCommitRequest,
  MarkdownBlockCommitResult,
  MarkdownPreviewHandle,
  MarkdownPreviewProps,
  MarkdownPreviewSourceRevealRequest,
  PreviewSearchState,
  PreviewSelectionSnapshot,
} from './markdownPreviewTypes'

const LazyInlineMarkdownBlockEditor = lazy(() => import('./InlineMarkdownBlockEditor').then(({ InlineMarkdownBlockEditor }) => ({ default: InlineMarkdownBlockEditor })))
const LazyEChartsBlock = lazy(() => import('./EChartsBlock').then(({ EChartsBlock }) => ({ default: EChartsBlock })))

function InlineMarkdownEditorSuspenseFallback() {
  return <div className="gm-inline-markdown-editor min-h-12" aria-hidden="true" />
}

const MARKDOWN_REMARK_PLUGINS: Options['remarkPlugins'] = [[remarkGfm, MARKDOWN_GFM_OPTIONS], remarkMath, remarkStandaloneDisplayMath]
const SOURCE_REVEAL_DURATION_MS = 1600
const MARKDOWN_REHYPE_PLUGINS = [preserveMathPositions, rehypeKatex, rehypeHighlight]
type RehypePlugins = NonNullable<Options['rehypePlugins']>
let markdownHtmlPluginsPromise: Promise<RehypePlugins> | null = null

const BlockLineBaseContext = createContext<number>(0)
const FootnoteSectionContext = createContext(true)
interface FootnoteRenderContext {
  idPrefix: string
  referencesByOffset: ReadonlyMap<number, FootnoteReference>
  sectionReferences: boolean
  definitionNumbers?: ReadonlyMap<string, number>
  backrefTargets?: ReadonlyMap<string, string>
}
const FootnoteRenderContextProvider = createContext<FootnoteRenderContext | null>(null)
function useBlockLineBase(): number {
  return useContext(BlockLineBaseContext)
}

function loadMarkdownHtmlPlugins(): Promise<RehypePlugins> {
  markdownHtmlPluginsPromise ??= import('@/services/markdownHtml')
    .then(({ MARKDOWN_HTML_REHYPE_PLUGINS }) => MARKDOWN_HTML_REHYPE_PLUGINS)
  return markdownHtmlPluginsPromise
}

interface ActiveBlockEdit {
  block: PreviewBlock
  documentKey: string
  documentVersion: number | string
  contentSnapshot: string
  initialCursor: number
  conflict: boolean
}

interface AltPointerIntent {
  pointerId: number
  startX: number
  startY: number
  blockIndex: number
  target: Element
  moved: boolean
}

interface OptimisticPreviewContent {
  content: string
  acceptedContents: string[]
}

interface PreviewViewportAnchor {
  blockId: string
  blockIndex: number
  sourceOffset?: number
  viewportOffset: number
  fallbackScrollTop: number
}

interface PendingPreviewAnchorRestore extends PreviewViewportAnchor {
  container: HTMLElement
  documentKey?: string
  generation: number
}

interface PendingPreviewPatch {
  previousModel: MarkdownPreviewModel
  nextContent: string
  documentKey?: string
  editedBlockId: string
  replacementStart: number
  replacementEnd: number
  replacementLength: number
  anchor: PreviewViewportAnchor | null
  generation: number
}

const ALT_CLICK_MOVE_THRESHOLD = 6
const USER_SCROLL_ACTIVITY_MS = 240
const RESIZE_ANCHOR_CAPTURE_INTERVAL_MS = 16

function normalizeMeasuredBlockHeight(height: number): number {
  const deviceScale = Math.max(1, window.devicePixelRatio || 1)
  return Math.round(height * deviceScale) / deviceScale
}

function getPreviewViewportWidth(container: HTMLElement, root: HTMLElement | null): number {
  return (container.hasAttribute('data-preview-single') && root?.clientWidth) || container.clientWidth
}

/** 最近一次鼠标按下的预览实例（Ctrl+A / Ctrl+C 仅作用于该实例） */
let activePreviewRoot: HTMLElement | null = null
const DRAG_AUTOSCROLL_EDGE = 48
const DRAG_AUTOSCROLL_MAX_STEP = 14
const DRAG_ENDPOINT_SAME_LINE_TOLERANCE = 12

function formulaAt(root: Element | null, x: number, y: number) {
  const el = document.elementFromPoint?.(x, y)?.closest<HTMLElement>('[data-gm-math-from]')
  if (!el || !root?.contains(el)) return null
  return { from: Number(el.dataset.gmMathFrom), to: Number(el.dataset.gmMathTo) }
}

interface PreviewDragSelection {
  formula?: { from: number; to: number; x: number; y: number }
  anchorOffset: number
  focusOffset: number
  rafId: number
  clientX: number
  clientY: number
  lastResolvedClientX: number
  lastResolvedClientY: number
  codeScroller: HTMLElement | null
}

interface FloatingAnchorRect {
  top: number
  right: number
  bottom: number
  left: number
  triggerPoint?: { x: number; y: number }
}

interface PendingSelectionUi {
  selection: PreviewSelectionSnapshot
  anchorRect: FloatingAnchorRect
  expanded: boolean
  mode: 'colors' | 'text'
  color: ReadingMarkColor
  textDraft: string
  creatingText: boolean
  savingText: boolean
  conflict?: { mark: ReadingMark; kind: 'exact' | 'overlap' }
}

function getRangeClientRects(range: globalThis.Range): FloatingAnchorRect[] {
  const rangeWithGeometry = range as globalThis.Range & {
    getClientRects?: () => DOMRectList
    getBoundingClientRect?: () => DOMRect
  }
  const clientRects = rangeWithGeometry.getClientRects?.() ?? []
  const rects = Array.from(clientRects).map((rect) => ({
    top: rect.top,
    right: rect.right,
    bottom: rect.bottom,
    left: rect.left,
  }))
  if (rects.length > 0) return rects
  const rect = rangeWithGeometry.getBoundingClientRect?.()
  return rect
    ? [{ top: rect.top, right: rect.right, bottom: rect.bottom, left: rect.left }]
    : []
}

function getSourceRangeClientRects(root: Element, from: number, to: number): FloatingAnchorRect[] {
  return buildDomRangesForSourceRange(root, from, to)
    .flatMap(getRangeClientRects)
    .filter((rect) => rect.right > rect.left || rect.bottom > rect.top)
}

function getSourceRangeAnchorRect(root: Element | null, from: number, to: number, fallback: FloatingAnchorRect): FloatingAnchorRect {
  if (!root) return fallback
  const rects = getSourceRangeClientRects(root, from, to)
  if (rects.length === 0) return fallback
  const point = fallback.triggerPoint
  if (!point) return { ...rects[0] }
  const distance = (rect: FloatingAnchorRect) => {
    const dx = Math.max(rect.left - point.x, 0, point.x - rect.right)
    const dy = Math.max(rect.top - point.y, 0, point.y - rect.bottom)
    return dx * dx + dy * dy
  }
  const closest = rects.reduce((best, rect) => distance(rect) < distance(best) ? rect : best)
  return { ...closest, triggerPoint: point }
}

function countLineBreaks(text: string): number {
  let n = 0
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i)
    if (c === 10) n += 1
    else if (c === 13) {
      n += 1
      if (text.charCodeAt(i + 1) === 10) i += 1
    }
  }
  return n
}

function samePreviewBlock(left: PreviewBlock | undefined, right: PreviewBlock | undefined): boolean {
  return Boolean(left && right && left.type === right.type && left.rawSource === right.rawSource)
}

function sameRawSources(left: Array<{ rawSource: string }>, right: Array<{ rawSource: string }>): boolean {
  return left.length === right.length && left.every((item, index) => item.rawSource === right[index]?.rawSource)
}

function mapSourceOffsetThroughReplacement(
  offset: number,
  replacementStart: number,
  replacementEnd: number,
  replacementLength: number,
): number {
  if (offset <= replacementStart) return offset
  const delta = replacementLength - (replacementEnd - replacementStart)
  if (offset >= replacementEnd) return offset + delta
  return replacementStart + Math.min(offset - replacementStart, replacementLength)
}

/**
 * 找出内容更新后仍可复用的前缀/后缀区块。
 * 中间区域可能发生拆分、合并或语义变化，必须让虚拟列表重新测量。
 */
function buildIncrementalBlockMapping(
  previousModel: MarkdownPreviewModel,
  nextModel: MarkdownPreviewModel,
  editedBlockId?: string,
): Map<number, number> | null {
  if (
    previousModel.requiresWholeDocumentRender
    || nextModel.requiresWholeDocumentRender
    || !sameRawSources(previousModel.definitions, nextModel.definitions)
    || !sameRawSources(previousModel.footnoteDefinitions, nextModel.footnoteDefinitions)
  ) return null

  const oldBlocks = previousModel.blocks
  const newBlocks = nextModel.blocks
  const editedIndex = editedBlockId
    ? oldBlocks.findIndex((block) => block.blockId === editedBlockId)
    : oldBlocks.findIndex((block, index) => !samePreviewBlock(block, newBlocks[index]))
  if (editedBlockId && editedIndex < 0) return null
  const prefixEnd = editedIndex < 0 ? oldBlocks.length : editedIndex

  const mapping = new Map<number, number>()
  let oldIndex = 0
  let newIndex = 0
  while (oldIndex < prefixEnd) {
    if (!samePreviewBlock(oldBlocks[oldIndex], newBlocks[newIndex])) return null
    mapping.set(oldIndex, newIndex)
    oldIndex += 1
    newIndex += 1
  }

  let oldTail = oldBlocks.length - 1
  let newTail = newBlocks.length - 1
  while (oldTail >= newIndex && newTail >= newIndex && samePreviewBlock(oldBlocks[oldTail], newBlocks[newTail])) {
    mapping.set(oldTail, newTail)
    oldTail -= 1
    newTail -= 1
  }
  return mapping
}

function readPreviewViewportAnchor(
  model: MarkdownPreviewModel,
  container: HTMLElement | null,
  root: HTMLElement | null,
  blockElements: Map<number, HTMLDivElement | null>,
  heights: Map<string, number>,
  estimate: (block: PreviewBlock) => number,
): PreviewViewportAnchor | null {
  if (!container || model.blocks.length === 0) return null
  const fallbackScrollTop = container.scrollTop
  const visible = computeVisibleRange(model, fallbackScrollTop, fallbackScrollTop + container.clientHeight, heights, estimate, 0)
  const line = getMountedPreviewLineForTop(model, root, container, fallbackScrollTop)
  const sourceOffset = typeof line === 'number' ? getSourceOffsetForLine(model, line) : undefined
  const sourceBlockIndex = typeof sourceOffset === 'number' ? findBlockIndexByOffset(model, sourceOffset) : -1
  const blockIndex = sourceBlockIndex >= 0 ? sourceBlockIndex : visible.startIndex
  const block = model.blocks[blockIndex]
  if (!block) return null
  const element = blockElements.get(blockIndex)
  const blockTop = element
    ? element.getBoundingClientRect().top - container.getBoundingClientRect().top + fallbackScrollTop
    : visible.blockTops[blockIndex]
  const exactTop = element && typeof sourceOffset === 'number'
    ? getMountedSourceRangeTop(element, container, sourceOffset, Math.min(block.endOffset, sourceOffset + 1))
    : undefined
  return {
    blockId: block.blockId, blockIndex, sourceOffset,
    viewportOffset: fallbackScrollTop - (typeof exactTop === 'number' ? exactTop : blockTop),
    fallbackScrollTop,
  }
}

function getContentReplacement(previous: string, next: string) {
  let start = 0
  while (start < previous.length && start < next.length && previous[start] === next[start]) start += 1
  let end = previous.length
  let nextEnd = next.length
  while (end > start && nextEnd > start && previous[end - 1] === next[nextEnd - 1]) { end -= 1; nextEnd -= 1 }
  return { replacementStart: start, replacementEnd: end, replacementLength: nextEnd - start }
}

interface StableMarkdownContentProps {
  markdown: string
  skipHtml: boolean
  rehypePlugins: Options['rehypePlugins']
  components: Partial<Components>
  baseLine: number
  renderFootnoteSection?: boolean
  footnoteRenderContext?: FootnoteRenderContext
  readingMarkRanges?: Array<{ id: string; from: number; to: number }>
}

const StableMarkdownContent = memo(function StableMarkdownContent({
  markdown,
  skipHtml,
  rehypePlugins,
  components,
  baseLine,
  renderFootnoteSection = true,
  footnoteRenderContext,
}: StableMarkdownContentProps) {
  return (
    <BlockLineBaseContext.Provider value={baseLine}>
      <FootnoteSectionContext.Provider value={renderFootnoteSection}>
        <FootnoteRenderContextProvider.Provider value={footnoteRenderContext ?? null}>
          <ReactMarkdown
            skipHtml={skipHtml}
            remarkPlugins={MARKDOWN_REMARK_PLUGINS}
            rehypePlugins={rehypePlugins}
            components={components}
          >
            {markdown}
          </ReactMarkdown>
        </FootnoteRenderContextProvider.Provider>
      </FootnoteSectionContext.Provider>
    </BlockLineBaseContext.Provider>
  )
})

interface StableMarkdownBlockProps extends StableMarkdownContentProps {
  block: PreviewBlock
  globalIndex: number
  top: number
  onElement: (index: number, element: HTMLDivElement | null) => void
}

const StableMarkdownBlock = memo(function StableMarkdownBlock({
  block,
  globalIndex,
  top,
  onElement,
  rehypePlugins,
  readingMarkRanges,
  ...contentProps
}: StableMarkdownBlockProps) {
  const setElement = useCallback((element: HTMLDivElement | null) => {
    onElement(globalIndex, element)
  }, [globalIndex, onElement])
  // 按块注入源码 offset 标注：DOM ↔ 文档模型映射的数据来源
  const blockRehypePlugins = useMemo(
    () => [
      ...(rehypePlugins ?? []),
      createSourceOffsetAnnotator(block.normalizedStartOffset, contentProps.markdown, block.textSegments),
      createReadingMarkHitRegionAnnotator(readingMarkRanges ?? []),
    ],
    [block.textSegments, contentProps.markdown, readingMarkRanges, rehypePlugins, block.normalizedStartOffset],
  )

  return (
    <div
      ref={setElement}
      data-md-block-index={globalIndex}
      data-md-block-key={block.blockId}
      data-md-block-type={block.type}
      data-md-line={block.startLine}
      data-md-end-line={block.endLine}
      style={{ position: 'absolute', top, width: '100%' }}
    >
      <StableMarkdownContent {...contentProps} rehypePlugins={blockRehypePlugins} />
    </div>
  )
})

export const MarkdownPreview = memo(forwardRef(function MarkdownPreview({
  content,
  filePath,
  fontSize = 14,
  lineHeight = 1.65,
  fontFamily = "'JetBrains Mono', 'Cascadia Code', monospace",
  wordWrap = true,
  skipHtml = false,
  documentKey,
  documentVersion = 0,
  inlineEditEnabled = false,
  onBlockCommit,
  onTaskToggle,
  onHeadingClick,
  onDraftStateChange,
  initialScrollTop,
  initialTopLine,
  isVisible = true,
  onFirstVisible,
  onRenderComplete,
  onSearchModelChange,
  onPositionIntent,
  resource = 'preview',
  readingMarks = [],
  onCreateReadingMark,
  annotationOverlayRef,
}: MarkdownPreviewProps, ref: React.ForwardedRef<MarkdownPreviewHandle>) {
  const rootRef = useRef<HTMLDivElement>(null)
  const [activeEdit, setActiveEdit] = useState<ActiveBlockEdit | null>(null)
  const [overlayRect, setOverlayRect] = useState<{ top: number; left: number; width: number } | null>(null)
  const overlayRef = useRef<HTMLDivElement>(null)
  const [optimisticContent, setOptimisticContent] = useState<OptimisticPreviewContent | null>(null)
  const activeEditRef = useRef<ActiveBlockEdit | null>(null)
  const optimisticContentRef = useRef<OptimisticPreviewContent | null>(null)
  const submitPromiseRef = useRef<Promise<boolean> | null>(null)
  const documentVersionRef = useRef(documentVersion)
  const draftRef = useRef('')
  const altPointerRef = useRef<AltPointerIntent | null>(null)
  const handledAltClickRef = useRef(false)
  const mountedRef = useRef(true)
  const onBlockCommitRef = useRef(onBlockCommit)
  const onFirstVisibleRef = useRef(onFirstVisible)
  const onRenderCompleteRef = useRef(onRenderComplete)
  const onSearchModelChangeRef = useRef(onSearchModelChange)
  onSearchModelChangeRef.current = onSearchModelChange
  const firstVisibleRef = useRef(false)
  const lifecycleMetadataRef = useRef({ documentKey, resource })
  const previousDisplayedContentRef = useRef<string | null>(null)
  const previousModelRef = useRef<MarkdownPreviewModel | null>(null)
  const pendingPreviewPatchRef = useRef<PendingPreviewPatch | null>(null)
  const pendingAnchorRestoreRef = useRef<PendingPreviewAnchorRestore | null>(null)
  const displayedContent = activeEdit?.contentSnapshot ?? optimisticContent?.content ?? content
  const model = useMemo(() => createMarkdownPreviewModel(displayedContent), [displayedContent])
  const initialScrollIdentity = `${documentKey ?? ''}\u0000${resource}`
  const initialScrollTargetRef = useRef<{ identity: string; top: number } | null>(null)
  if (initialScrollTargetRef.current?.identity !== initialScrollIdentity) {
    initialScrollTargetRef.current = {
      identity: initialScrollIdentity,
      top: resolveInitialPreviewScrollTop(model, initialScrollTop, initialTopLine, fontSize, lineHeight),
    }
  }
  const initialScrollTarget = initialScrollTargetRef.current.top
  const normalizedContent = model.normalizedContent
  const referenceDefinitionSource = useMemo(
    () => model.definitions.map((definition) => definition.rawSource).join('\n'),
    [model.definitions],
  )
  const footnoteIdPrefix = `gm-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`
  const footnoteReferences = model.footnoteReferences
  const footnoteDefinitions = model.footnoteDefinitions
  const footnoteReferencesByBlock = useMemo(() => {
    const referencesByBlock = new Map<string, FootnoteReference[]>()
    for (const reference of footnoteReferences) {
      if (reference.isDefinitionReference) continue
      const references = referencesByBlock.get(reference.blockId) ?? []
      references.push(reference)
      referencesByBlock.set(reference.blockId, references)
    }
    return referencesByBlock
  }, [footnoteReferences])
  const footnoteDefinitionsByIdentifier = useMemo(
    () => {
      const definitions = new Map<string, FootnoteDefinition>()
      for (const definition of footnoteDefinitions) {
        if (!definitions.has(definition.identifier)) definitions.set(definition.identifier, definition)
      }
      return definitions
    },
    [footnoteDefinitions],
  )
  const { standaloneFootnoteMarkdown, standaloneFootnoteRenderContext, wholeDocumentFootnoteRenderContext } = useMemo(() => {
    const bodyReferences = footnoteReferences.filter((reference) => !reference.isDefinitionReference)
    const usedIdentifiers = new Set(model.blocks.flatMap((block) => block.footnoteDefinitionIdentifiers ?? []))
    const seenDefinitions = new Set<string>()
    const definitionOrder = new Map<string, number>()
    for (const reference of footnoteReferences) {
      if (!definitionOrder.has(reference.identifier)) definitionOrder.set(reference.identifier, reference.number)
    }
    const definitions = model.footnoteDefinitions.filter((definition) => {
      if (!usedIdentifiers.has(definition.identifier) || seenDefinitions.has(definition.identifier)) return false
      seenDefinitions.add(definition.identifier)
      return true
    }).sort((left, right) => (definitionOrder.get(left.identifier) ?? Number.MAX_SAFE_INTEGER) - (definitionOrder.get(right.identifier) ?? Number.MAX_SAFE_INTEGER))
    const referencesByOffset = new Map<number, FootnoteReference>()
    const backrefTargets = new Map<string, string>()
    const definitionNumbers = new Map<string, number>()
    for (const definition of definitions) {
      const reference = footnoteReferences.find((item) => item.identifier === definition.identifier)
      if (reference) definitionNumbers.set(`user-content-fn-${definition.identifier}`, reference.number)
    }
    const wholeDocumentReferencesByOffset = new Map(footnoteReferences.map((reference) => [reference.startOffset, reference]))
    const wholeDocumentBackrefTargets = new Map<string, string>()
    for (const reference of footnoteReferences) {
      const generatedId = `user-content-fnref-${reference.identifier}${reference.occurrence > 1 ? `-${reference.occurrence}` : ''}`
      wholeDocumentBackrefTargets.set(`#${generatedId}`, `${footnoteIdPrefix}-ref-${reference.index}`)
    }
    const wholeDocumentFootnoteRenderContext = footnoteReferences.length > 0
      ? {
          idPrefix: footnoteIdPrefix,
          referencesByOffset: wholeDocumentReferencesByOffset,
          sectionReferences: false,
          definitionNumbers,
          backrefTargets: wholeDocumentBackrefTargets,
        } satisfies FootnoteRenderContext
      : undefined
    if (bodyReferences.length === 0 || definitions.length === 0) {
      return { standaloneFootnoteMarkdown: '', standaloneFootnoteRenderContext: undefined, wholeDocumentFootnoteRenderContext }
    }

    let sourceOffset = 0
    for (const reference of bodyReferences) {
      referencesByOffset.set(sourceOffset, reference)
      sourceOffset += reference.source.length + 1
    }
    for (const reference of footnoteReferences) {
      const generatedId = `user-content-fnref-${reference.identifier}${reference.occurrence > 1 ? `-${reference.occurrence}` : ''}`
      backrefTargets.set(
        `#${generatedId}`,
        `${footnoteIdPrefix}-ref-${reference.index}${reference.isDefinitionReference ? '-section' : ''}`,
      )
    }
    const referencesSource = bodyReferences.map((reference) => reference.source).join(' ')
    sourceOffset = referencesSource.length + 2
    for (const definition of definitions) {
      for (const reference of footnoteReferences) {
        if (reference.isDefinitionReference && reference.startOffset >= definition.startOffset && reference.endOffset <= definition.endOffset) {
          referencesByOffset.set(sourceOffset + reference.startOffset - definition.startOffset, reference)
        }
      }
      sourceOffset += definition.rawSource.length + 2
    }

    return {
      standaloneFootnoteMarkdown: `${referencesSource}\n\n${definitions.map((definition) => definition.rawSource).join('\n\n')}`,
      standaloneFootnoteRenderContext: { idPrefix: footnoteIdPrefix, referencesByOffset, sectionReferences: true, definitionNumbers, backrefTargets } satisfies FootnoteRenderContext,
      wholeDocumentFootnoteRenderContext,
    }
  }, [footnoteIdPrefix, footnoteReferences, model])
  const { hasEmbeddedHtml, requiresWholeDocumentRender } = model
  const [htmlRehypePlugins, setHtmlRehypePlugins] = useState<RehypePlugins | null>(null)
  const [zoomImage, setZoomImage] = useState<ZoomImage | null>(null)
  const reducedMotion = useReducedMotion()
  const [pendingSelectionUi, setPendingSelectionUi] = useState<PendingSelectionUi | null>(null)
  const textInputRef = useRef<HTMLTextAreaElement | null>(null)
  const colorActionRef = useRef<HTMLButtonElement | null>(null)
  const markActionRef = useRef<Promise<void> | null>(null)
  const readingMarkCloseTimerRef = useRef<number | null>(null)
  const readingMarkReducedMotionRef = useRef(false)
  // Virtual scrolling state
  const scrollContainerRef = useRef<HTMLElement | null>(null)
  const measuredHeightsRef = useRef<Map<string, number>>(new Map())
  const pendingObservedHeightsRef = useRef<Map<number, { blockId: string; height: number }>>(new Map())
  const lastObservedScrollTopRef = useRef(0)
  const resizeAnchorRef = useRef<{ offset: number; viewportTop: number } | null>(null)
  const resizeAnchorCaptureRef = useRef({ at: Number.NEGATIVE_INFINITY, scrollTop: initialScrollTarget })
  const resizeInProgressRef = useRef(false)
  const userScrollRef = useRef<{ direction: 'up' | 'down' | null; activeUntil: number }>({ direction: null, activeUntil: 0 })
  const scrollAnchorGenerationRef = useRef(0)
  const headingScrollCancelRef = useRef<(() => void) | null>(null)
  const sourceRevealTimerRef = useRef<number | null>(null)
  /** 显式搜索可在测高后有限次补挂，来源定位与批注沿用原有校正流程。 */
  const pendingSearchCorrectionRef = useRef<{ from: number; to: number; blockId: string; kind?: 'search'; remounts?: number; appliedTop?: number; onApplied?: () => void } | null>(null)
  const blockRefs = useRef<Map<number, HTMLDivElement | null>>(new Map())
  const blockResizeObserverRef = useRef<ResizeObserver | null>(null)
  const measurementKeyRef = useRef<{
    content: string
    documentKey?: string
    fontSize: number
    lineHeight: number
    fontFamily: string
    wordWrap: boolean
  } | null>(null)
  const [scrollState, setScrollState] = useState<{ scrollTop: number; viewportHeight: number; viewportWidth: number }>({ scrollTop: initialScrollTarget, viewportHeight: 800, viewportWidth: 0 })
  const [measurementRevision, setMeasurementRevision] = useState(0)
  const scrollStateRef = useRef(scrollState)
  const initialScrollIdentityRef = useRef<string | null>(null)
  const initialScrollReadyRef = useRef(false)
  const overscanBlocks = 5

  const cancelPendingAnchorRestore = useCallback(() => {
    scrollAnchorGenerationRef.current += 1
    pendingAnchorRestoreRef.current = null
    resizeAnchorRef.current = null
    resizeInProgressRef.current = false
  }, [])

  const cancelProgrammaticScroll = useCallback(() => {
    if (pendingSearchCorrectionRef.current?.kind === 'search') pendingSearchCorrectionRef.current = null
    const cancel = headingScrollCancelRef.current
    headingScrollCancelRef.current = null
    cancel?.()
  }, [])

  const cancelUserScroll = useCallback(() => {
    cancelProgrammaticScroll()
  }, [cancelProgrammaticScroll])

  const markUserScroll = useCallback((deltaY: number | null) => {
    resizeAnchorRef.current = null
    resizeInProgressRef.current = false
    userScrollRef.current = {
      direction: deltaY === null ? null : deltaY > 0 ? 'down' : deltaY < 0 ? 'up' : null,
      activeUntil: performance.now() + USER_SCROLL_ACTIVITY_MS,
    }
  }, [])

  const handleWheelCapture = useCallback((event: React.WheelEvent<HTMLDivElement>) => {
    cancelUserScroll()
    markUserScroll(event.deltaY)
  }, [cancelUserScroll, markUserScroll])

  const handleWheel = useCallback((event: WheelEvent) => {
    cancelUserScroll()
    markUserScroll(event.deltaY)
  }, [cancelUserScroll, markUserScroll])

  const handlePointerDown = useCallback(() => {
    cancelUserScroll()
    markUserScroll(null)
  }, [cancelUserScroll, markUserScroll])

  scrollStateRef.current = scrollState

  // ---- 统一 Range 基础设施：搜索 / 选区状态全部 ref 驱动，不触发 React 重渲染 ----
  const modelRef = useRef(model)
  modelRef.current = model
  const searchStateRef = useRef<PreviewSearchState | null>(null)
  const searchTargetIdentityRef = useRef<{ content: string; documentKey?: string; isVisible: boolean } | null>(null)
  /** 搜索结果按 blockId 建立的索引（查询 O(1)，避免块渲染时扫描全部匹配） */
  const searchMatchesByBlockRef = useRef<Map<string, Array<{ from: number; to: number }>> | null>(null)
  /** 归一化选区（from < to，全文源码 offset）；DOM 卸载不影响其存活 */
  const selectionRangeRef = useRef<{ from: number; to: number } | null>(null)
  /** 来源跳转的瞬时高亮（全文源码 offset）；与搜索、选区和 ReadingMark 分层。 */
  const sourceRevealRangeRef = useRef<{ from: number; to: number } | null>(null)
  const selectionAnchorRef = useRef<number | null>(null)
  const dragStateRef = useRef<PreviewDragSelection | null>(null)
  const selectionDiagnosticsRef = useRef<PreviewSelectionDiagnostics | null>(null)
  const selectionDiagnosticPointRef = useRef<{ x: number; y: number } | null>(null)
  const nativeSelectionRecoveryRafRef = useRef<number | null>(null)
  /** 受支持交互 HTML（details 展开/折叠）的瞬时状态：块 ID + 块内序号 → 用户态；仅存本组件实例 ref，不写 Tab、不持久化 */
  const interactiveHtmlStateRef = useRef<Map<string, boolean>>(new Map())
  const interactiveStateKeyRef = useRef<string | null>(null)
  const readingMarksRef = useRef(readingMarks)
  readingMarksRef.current = readingMarks
  const readingMarkIndex = useMemo(() => buildReadingMarkRangeIndex(model, readingMarks), [model, readingMarks])
  const resolvedReadingMarks = readingMarkIndex.byId
  const readingMarkIndexRef = useRef(readingMarkIndex)
  readingMarkIndexRef.current = readingMarkIndex
  const readingMarksById = useMemo(() => new Map(readingMarks.map((mark) => [mark.id, mark])), [readingMarks])
  const readingMarksByIdRef = useRef(readingMarksById)
  readingMarksByIdRef.current = readingMarksById
  const readingMarkHitRangesByBlock = useMemo(() => {
    const result = new Map<string, Array<{ id: string; from: number; to: number }>>()
    for (const [blockId, entries] of readingMarkIndex.byBlockId) {
      result.set(blockId, entries.map(({ mark, from, to }) => ({ id: mark.id, from, to })))
    }
    return result
  }, [readingMarkIndex])
  const readingMarkHitRanges = useMemo(
    () => readingMarkIndex.sorted.map(({ mark, from, to }) => ({ id: mark.id, from, to })),
    [readingMarkIndex],
  )
  const pendingSelectionRef = useRef<PendingSelectionUi | null>(null)
  pendingSelectionRef.current = pendingSelectionUi
  const transientSelectionIdentityRef = useRef({ documentKey, displayedContent, resource })
  const focusedMarkIdRef = useRef<string | null>(null)

  const measurementKey = measurementKeyRef.current
  // 换肤时保留视口上方已卸载块的实测高度，实际尺寸变化由 ResizeObserver 处理。
  const layoutChanged = Boolean(
    !measurementKey
    || measurementKey.documentKey !== documentKey
    || measurementKey.fontSize !== fontSize
    || measurementKey.lineHeight !== lineHeight
    || measurementKey.fontFamily !== fontFamily
    || measurementKey.wordWrap !== wordWrap,
  )
  const contentChanged = measurementKey?.content !== displayedContent
  if (layoutChanged) {
    measuredHeightsRef.current = new Map()
    pendingObservedHeightsRef.current.clear()
    pendingAnchorRestoreRef.current = null
    pendingPreviewPatchRef.current = null
  } else if (contentChanged) {
    pendingObservedHeightsRef.current.clear()
    const previousModel = previousModelRef.current
    const inlinePatch = pendingPreviewPatchRef.current
    const patch = inlinePatch ?? (previousModel ? {
      previousModel,
      nextContent: displayedContent,
      documentKey,
      editedBlockId: undefined,
      ...getContentReplacement(previousModel.rawContent, displayedContent),
      anchor: readPreviewViewportAnchor(previousModel, scrollContainerRef.current, rootRef.current, blockRefs.current,
        measuredHeightsRef.current, (block) => estimatePreviewBlockHeight(block, fontSize, lineHeight)),
      generation: scrollAnchorGenerationRef.current,
    } : null)
    const mapping = previousModel && patch
      && patch.documentKey === documentKey
      && patch.nextContent === displayedContent
      && patch.previousModel.rawContent === previousModel.rawContent
      ? buildIncrementalBlockMapping(previousModel, model, patch.editedBlockId)
      : null
    if (mapping && patch && previousModel) {
      const nextHeights = new Map<string, number>()
      for (const [oldIndex, newIndex] of mapping) {
        const oldBlock = previousModel.blocks[oldIndex]
        const newBlock = model.blocks[newIndex]
        const height = oldBlock ? measuredHeightsRef.current.get(oldBlock.blockId) : undefined
        if (newBlock && typeof height === 'number') nextHeights.set(newBlock.blockId, height)
      }
      measuredHeightsRef.current = nextHeights
      const anchor = patch.anchor
      const mappedSourceOffset = anchor
        ? mapSourceOffsetThroughReplacement(anchor.sourceOffset ?? previousModel.blocks[anchor.blockIndex].startOffset,
          patch.replacementStart, patch.replacementEnd, patch.replacementLength)
        : undefined
      const mappedSourceBlock = typeof mappedSourceOffset === 'number' ? findBlockIndexByOffset(model, mappedSourceOffset) : -1
      const orderedMapping = [...mapping.entries()].sort(([a], [b]) => a - b)
      const anchorNewIndex = anchor
        ? (!inlinePatch && mappedSourceBlock >= 0 ? mappedSourceBlock : mapping.get(anchor.blockIndex))
          ?? orderedMapping.find(([oldIndex]) => oldIndex > anchor.blockIndex)?.[1]
          ?? orderedMapping.reverse().find(([oldIndex]) => oldIndex < anchor.blockIndex)?.[1]
        : undefined
      const anchorBlock = typeof anchorNewIndex === 'number' ? model.blocks[anchorNewIndex] : undefined
      const anchorContainer = scrollContainerRef.current
      pendingAnchorRestoreRef.current = anchor
        && typeof anchorNewIndex === 'number'
        && anchorBlock
        && anchorContainer
        && patch.generation === scrollAnchorGenerationRef.current
        ? {
            ...anchor,
            blockId: anchorBlock.blockId,
            blockIndex: anchorNewIndex,
            sourceOffset: typeof anchor.sourceOffset === 'number' && (!inlinePatch || anchorNewIndex === mapping.get(anchor.blockIndex))
              ? mappedSourceOffset : undefined,
            container: anchorContainer,
            documentKey: patch.documentKey,
            generation: patch.generation,
          }
        : null
    } else {
      measuredHeightsRef.current = new Map()
      pendingAnchorRestoreRef.current = null
    }
    pendingPreviewPatchRef.current = null
  }
  measurementKeyRef.current = { content: displayedContent, documentKey, fontSize, lineHeight, fontFamily, wordWrap }
  previousModelRef.current = model

  // 交互 HTML 瞬时状态失效：文档内容或文档身份变化即整体清除（渲染期执行，
  // 早于本帧块挂载 ref callback，避免"先恢复旧状态、又被清空"的时序倒置）
  const interactiveStateKey = `${documentKey ?? ''}\u0000${displayedContent}`
  if (interactiveStateKeyRef.current !== interactiveStateKey) {
    interactiveStateKeyRef.current = interactiveStateKey
    interactiveHtmlStateRef.current.clear()
  }

  activeEditRef.current = activeEdit
  optimisticContentRef.current = optimisticContent
  documentVersionRef.current = documentVersion
  onBlockCommitRef.current = onBlockCommit
  onFirstVisibleRef.current = onFirstVisible
  onRenderCompleteRef.current = onRenderComplete

  useLayoutEffect(() => {
    if (!isVisible) return
    if (initialScrollIdentityRef.current === initialScrollIdentity) return
    const container = rootRef.current?.parentElement
    if (!container) return

    initialScrollIdentityRef.current = initialScrollIdentity
    scrollContainerRef.current = container
    const hasExplicitInitialPosition = typeof initialScrollTop === 'number'
      || Number.isInteger(initialTopLine)
    const nextInitialScrollTop = hasExplicitInitialPosition
      ? initialScrollTarget
      : Math.max(0, container.scrollTop)
    if (Math.abs(container.scrollTop - nextInitialScrollTop) >= 1) {
      container.scrollTop = nextInitialScrollTop
    }
    lastObservedScrollTopRef.current = container.scrollTop
    initialScrollReadyRef.current = true

    if (Math.abs(scrollStateRef.current.scrollTop - container.scrollTop) >= 1) {
      const nextState = {
        scrollTop: container.scrollTop,
        viewportHeight: container.clientHeight || scrollStateRef.current.viewportHeight,
        viewportWidth: getPreviewViewportWidth(container, rootRef.current),
      }
      scrollStateRef.current = nextState
      setScrollState(nextState)
    }
  }, [initialScrollIdentity, initialScrollTarget, initialScrollTop, initialTopLine, isVisible])

  useLayoutEffect(() => {
    if (!isVisible || !initialScrollReadyRef.current || firstVisibleRef.current || !rootRef.current) return
    firstVisibleRef.current = true
    onFirstVisibleRef.current?.()
  }, [documentKey, isVisible, resource])

  useLayoutEffect(() => {
    if (!isVisible || !rootRef.current) return
    onRenderCompleteRef.current?.()
  }, [displayedContent, documentKey, documentVersion, isVisible, resource])

  useEffect(() => {
    onDraftStateChange?.(activeEdit !== null)
  }, [activeEdit, onDraftStateChange])

  useEffect(() => {
    if (skipHtml || !hasEmbeddedHtml || htmlRehypePlugins) return
    let active = true
    void loadMarkdownHtmlPlugins()
      .then((plugins) => {
        if (active) setHtmlRehypePlugins(plugins)
      })
      .catch(() => {
        // 加载失败时继续跳过原始 HTML，避免退回未过滤渲染。
      })
    return () => {
      active = false
    }
  }, [hasEmbeddedHtml, htmlRehypePlugins, skipHtml])

  useEffect(() => {
    const lifecycleMetadata = lifecycleMetadataRef.current
    const root = rootRef.current
    const overlay = annotationOverlayRef?.current
    mountedRef.current = true
    eventMarker.mark('model-create', lifecycleMetadata)
    return () => {
      cancelProgrammaticScroll()
      if (sourceRevealTimerRef.current !== null) window.clearTimeout(sourceRevealTimerRef.current)
      overlay?.hide()
      eventMarker.mark('model-dispose', lifecycleMetadata)
      previewHighlightRegistry.clearResource(lifecycleMetadata.resource)
      if (activePreviewRoot === root) activePreviewRoot = null
      const edit = activeEditRef.current
      const commit = onBlockCommitRef.current
      if (edit && commit && !submitPromiseRef.current) {
        void commit({
          block: edit.block,
          draft: draftRef.current,
          documentKey: edit.documentKey,
          documentVersion: edit.documentVersion,
        })
      }
      mountedRef.current = false
    }
  }, [annotationOverlayRef, cancelProgrammaticScroll])

  /* ---------------- 统一 Range：块级高亮同步（挂载/卸载时自动恢复） ---------------- */

  const syncBlockHighlights = useCallback((
    index: number,
    element: HTMLElement,
    kinds: { search?: boolean; selection?: boolean; sourceReveal?: boolean; readingMarks?: boolean } = {},
    resolve = (from: number, to: number) => buildDomRangesForSourceRange(element, from, to),
  ) => {
    const block = modelRef.current.blocks[index]
    if (!block) return
    const hasExplicitKinds = kinds.search !== undefined || kinds.selection !== undefined || kinds.sourceReveal !== undefined || kinds.readingMarks !== undefined
    if (!hasExplicitKinds && !searchStateRef.current && !selectionRangeRef.current && !sourceRevealRangeRef.current && readingMarksRef.current.length === 0) return
    const next: { search?: globalThis.Range[]; searchActive?: globalThis.Range[]; selection?: globalThis.Range[]; sourceReveal?: globalThis.Range[]; markYellow?: globalThis.Range[]; markGreen?: globalThis.Range[]; markBlue?: globalThis.Range[]; markPink?: globalThis.Range[]; markFocus?: globalThis.Range[] } = {}
    if (kinds.search !== false) {
      const searchState = searchStateRef.current
      const matches = searchState ? searchMatchesByBlockRef.current?.get(block.blockId) : undefined
      const searchRanges: globalThis.Range[] = []
      let activeRanges: globalThis.Range[] = []
      if (matches && matches.length > 0) {
        const activeOffset = searchState?.activeOffset
        for (const match of matches) {
          const ranges = resolve(match.from, match.to)
          if (activeOffset !== undefined && match.from <= activeOffset && activeOffset < match.to) {
            activeRanges = ranges
          } else {
            searchRanges.push(...ranges)
          }
        }
      }
      next.search = searchRanges
      next.searchActive = activeRanges
    }
    if (kinds.selection !== false) {
      const selection = selectionRangeRef.current
      const from = Math.max(selection?.from ?? 0, block.startOffset)
      const to = Math.min(selection?.to ?? 0, block.endOffset)
      next.selection = selection && to > from
        ? resolve(from, to)
        : []
    }
    if (kinds.sourceReveal !== false) {
      const reveal = sourceRevealRangeRef.current
      const from = Math.max(reveal?.from ?? 0, block.startOffset)
      const to = Math.min(reveal?.to ?? 0, block.endOffset)
      next.sourceReveal = reveal && to > from
        ? resolve(from, to)
        : []
    }
    if (kinds.readingMarks !== false) {
      next.markYellow = []
      next.markGreen = []
      next.markBlue = []
      next.markPink = []
      next.markFocus = []
      for (const entry of readingMarkIndex.byBlockId.get(block.blockId) ?? []) {
        const { mark, from, to } = entry
        const domRanges = resolve(Math.max(from, block.startOffset), Math.min(to, block.endOffset))
        const kind = mark.color === 'green' ? 'markGreen' : mark.color === 'blue' ? 'markBlue' : mark.color === 'pink' ? 'markPink' : 'markYellow'
        next[kind]!.push(...domRanges)
        if (focusedMarkIdRef.current === mark.id) next.markFocus.push(...domRanges)
      }
    }
    previewHighlightRegistry.syncBlock(resource, block.blockId, next)
  }, [readingMarkIndex, resource])

  const syncAllMountedBlocks = useCallback((kinds: { search?: boolean; selection?: boolean; sourceReveal?: boolean; readingMarks?: boolean }) => {
    if (requiresWholeDocumentRender) {
      const root = rootRef.current
      if (!root) return
      const model = modelRef.current
      const covered = new Set<number>()
      for (const element of root.querySelectorAll<HTMLElement>('[data-md-block-index]')) {
        const index = Number(element.dataset.mdBlockIndex)
        if (!Number.isInteger(index)) continue
        covered.add(index)
        syncBlockHighlights(index, element, kinds)
      }
      // Keep ordinary wrapped blocks on the existing fast path. For the
      // unwrapped source blocks inside cross-block HTML, use source offsets.
      // Build only when there is a nonempty range. Reuse for all source blocks in
      // this pass, but never retain detached nodes across a subsequent DOM commit.
      let lookup: ReturnType<typeof indexWholePreviewHighlightLeaves> | undefined
      model.blocks.forEach((_, index) => {
        if (covered.has(index)) return
        syncBlockHighlights(index, root, kinds, (from, to) => {
          lookup ??= indexWholePreviewHighlightLeaves(root, model)
          return lookup(index, from, to)
        })
      })
      return
    }
    for (const [index, element] of blockRefs.current) {
      if (element) syncBlockHighlights(index, element, kinds)
    }
  }, [syncBlockHighlights, requiresWholeDocumentRender])

  // The safe HTML plugins are lazy. Their first commit replaces provisional DOM
  // nodes even when the same document, marks and selection are still in force.
  const lastHtmlPlugins = useRef(htmlRehypePlugins)
  useLayoutEffect(() => {
    if (lastHtmlPlugins.current === htmlRehypePlugins) return
    lastHtmlPlugins.current = htmlRehypePlugins
    syncAllMountedBlocks({})
  }, [htmlRehypePlugins, syncAllMountedBlocks])

  const applySelection = useCallback((range: { from: number; to: number } | null, cause: SelectionDiagnosticCause = 'apply') => {
    const prev = selectionRangeRef.current
    if (range === null || range.from === range.to) {
      if (prev === null) {
        if (PREVIEW_SELECTION_DIAGNOSTICS_ENABLED && cause !== 'drag-frame') selectionDiagnosticsRef.current?.record('selection', cause)
        return
      }
      selectionRangeRef.current = null
    } else {
      const normalized = range.from <= range.to ? range : { from: range.to, to: range.from }
      if (prev && prev.from === normalized.from && prev.to === normalized.to) {
        if (PREVIEW_SELECTION_DIAGNOSTICS_ENABLED && cause !== 'drag-frame') selectionDiagnosticsRef.current?.record('selection', cause)
        return
      }
      selectionRangeRef.current = normalized
    }
    // 只同步选区高亮：ref 驱动 + 块级增量，不触发任何 React 重渲染
    syncAllMountedBlocks({ search: false, selection: true, sourceReveal: false, readingMarks: false })
    if (PREVIEW_SELECTION_DIAGNOSTICS_ENABLED) selectionDiagnosticsRef.current?.record('selection', cause)
  }, [syncAllMountedBlocks])

  const getSelectionSnapshot = useCallback((): PreviewSelectionSnapshot | null => {
    const selection = selectionRangeRef.current
    if (!selection) return null
    const currentModel = modelRef.current
    const info = buildDocumentRangeInfo(currentModel, selection.from, selection.to)
    if (!info) return null
    return {
      range: info.range,
      from: selection.from,
      to: selection.to,
      text: getTextForSourceRange(currentModel, selection.from, selection.to),
      startLine: 1 + countLineBreaks(currentModel.rawContent.slice(0, selection.from)),
      endLine: 1 + countLineBreaks(currentModel.rawContent.slice(0, selection.to)),
    }
  }, [])

  const cancelReadingMarkClose = useCallback(() => {
    if (readingMarkCloseTimerRef.current !== null) {
      window.clearTimeout(readingMarkCloseTimerRef.current)
      readingMarkCloseTimerRef.current = null
    }
  }, [])

  const dismissReadingMarkUi = useCallback(() => {
    cancelReadingMarkClose()
    pendingSelectionRef.current = null
    setPendingSelectionUi(null)
    annotationOverlayRef?.current?.hide()
  }, [annotationOverlayRef, cancelReadingMarkClose])

  const clearNativePreviewSelection = useCallback((root: HTMLElement | null) => {
    if (!root) return
    const selection = window.getSelection()
    if (!selection || selection.rangeCount === 0) return
    const anchorNode = selection.anchorNode
    const focusNode = selection.focusNode
    const editor = overlayRef.current
    if ((anchorNode && editor?.contains(anchorNode)) || (focusNode && editor?.contains(focusNode))) return
    if ((anchorNode && root.contains(anchorNode)) || (focusNode && root.contains(focusNode))) {
      selection.removeAllRanges()
    }
  }, [])

  const clearTransientReadingMarkSelection = useCallback(() => {
    dismissReadingMarkUi()
    selectionAnchorRef.current = null
    applySelection(null, 'transient-clear')
    clearNativePreviewSelection(rootRef.current)
    if (nativeSelectionRecoveryRafRef.current !== null) {
      cancelAnimationFrame(nativeSelectionRecoveryRafRef.current)
      nativeSelectionRecoveryRafRef.current = null
    }
  }, [applySelection, clearNativePreviewSelection, dismissReadingMarkUi])

  const closeReadingMarkUiAfterSave = useCallback(() => {
    cancelReadingMarkClose()
    const current = pendingSelectionRef.current
    if (!current) return
    if (readingMarkReducedMotionRef.current) {
      dismissReadingMarkUi()
      applySelection(null)
      return
    }
    const next = { ...current, mode: 'colors' as const, expanded: false, creatingText: false, savingText: false }
    pendingSelectionRef.current = next
    setPendingSelectionUi(next)
    readingMarkCloseTimerRef.current = window.setTimeout(() => {
      readingMarkCloseTimerRef.current = null
      dismissReadingMarkUi()
      applySelection(null)
    }, READING_MARK_TOOLBAR_CLOSE_DELAY)
  }, [applySelection, cancelReadingMarkClose, dismissReadingMarkUi])

  const updatePendingSelection = useCallback((updater: (current: PendingSelectionUi) => PendingSelectionUi) => {
    const current = pendingSelectionRef.current
    if (!current) return null
    const next = updater(current)
    pendingSelectionRef.current = next
    setPendingSelectionUi(next)
    return next
  }, [])

  const openTextEditor = useCallback((pending: PendingSelectionUi) => {
    const next = { ...pending, mode: 'text' as const, expanded: true, creatingText: false, savingText: false }
    pendingSelectionRef.current = next
    setPendingSelectionUi(next)
    applySelection(null)
  }, [applySelection])

  const createMarkFromSelection = useCallback(async (color: ReadingMarkColor) => {
    if (markActionRef.current) return
    const action = (async () => {
      const pending = pendingSelectionRef.current
      if (!pending || pending.mode === 'text' || !onCreateReadingMark) return
      try {
        const result: CreateReadingMarkResult = await onCreateReadingMark(pending.selection, color, undefined, modelRef.current)
        if (result.status === 'conflict') {
          const next = { ...pending, mode: 'colors' as const, expanded: false, creatingText: false, conflict: { mark: result.mark, kind: result.kind } }
          pendingSelectionRef.current = next
          setPendingSelectionUi(next)
          return
        }
        dismissReadingMarkUi()
        applySelection(null)
      } catch {
        // 父级 Store 会回滚乐观状态并提供错误提示；浮钮保留以便重试。
      }
    })()
    markActionRef.current = action
    try {
      await action
    } finally {
      if (markActionRef.current === action) markActionRef.current = null
    }
  }, [applySelection, dismissReadingMarkUi, onCreateReadingMark])

  const enterTextMode = useCallback(() => {
    const pending = pendingSelectionRef.current
    if (!pending || pending.conflict || pending.mode === 'text' || markActionRef.current) return
    openTextEditor(pending)
  }, [openTextEditor])

  const returnToColorMode = useCallback(() => {
    updatePendingSelection((current) => ({ ...current, mode: 'colors', expanded: true, savingText: false }))
  }, [updatePendingSelection])

  const submitText = useCallback(async () => {
    if (markActionRef.current) return
    const action = (async () => {
      const pending = pendingSelectionRef.current
      if (!pending || pending.mode !== 'text' || !onCreateReadingMark) return
      const draft = pending.textDraft
      if (!draft.trim()) {
        closeReadingMarkUiAfterSave()
        return
      }
      const savingState = { ...pending, creatingText: true, savingText: true }
      pendingSelectionRef.current = savingState
      setPendingSelectionUi(savingState)
      const promise = Promise.resolve().then(() => onCreateReadingMark(pending.selection, pending.color, draft, modelRef.current))
      try {
        const result = await promise
        const current = pendingSelectionRef.current
        if (!current || current.selection !== pending.selection || current.mode !== 'text') return
        if (result.status === 'conflict') {
          const conflictState = { ...current, mode: 'colors' as const, expanded: false, creatingText: false, savingText: false, conflict: { mark: result.mark, kind: result.kind } }
          pendingSelectionRef.current = conflictState
          setPendingSelectionUi(conflictState)
          return
        }
        closeReadingMarkUiAfterSave()
      } catch {
        const current = pendingSelectionRef.current
        if (current?.mode === 'text') {
          const failedState = { ...current, creatingText: false, savingText: false }
          pendingSelectionRef.current = failedState
          setPendingSelectionUi(failedState)
        }
      }
    })()
    markActionRef.current = action
    try {
      await action
    } finally {
      if (markActionRef.current === action) markActionRef.current = null
    }
  }, [closeReadingMarkUiAfterSave, onCreateReadingMark])

  /** SearchOverlay 入口：基于可见文本投影全文搜索一次并按 blockId 建立匹配索引（O(1) 查询） */
  const setSearchStateImpl = useCallback((state: PreviewSearchState | null) => {
    // 关闭/自动刷新同时取消旧匹配的虚拟补定位，保留其他定位意图。
    if (pendingSearchCorrectionRef.current?.kind === 'search') pendingSearchCorrectionRef.current = null
    searchStateRef.current = state && state.query ? state : null
    const query = searchStateRef.current?.query
    const map = new Map<string, Array<{ from: number; to: number }>>()
    if (query) {
      const currentModel = modelRef.current
      for (const hit of searchVisibleText(currentModel, query)) {
        const block = currentModel.blocks[hit.blockIndex]
        if (!block) continue
        const list = map.get(block.blockId)
        if (list) list.push({ from: hit.from, to: hit.to })
        else map.set(block.blockId, [{ from: hit.from, to: hit.to }])
      }
    }
    searchMatchesByBlockRef.current = query ? map : null
    syncAllMountedBlocks({ search: true, selection: false, sourceReveal: false, readingMarks: false })
  }, [syncAllMountedBlocks])

  // 在虚拟块的 layout 补定位之前废弃旧搜索坐标；其他定位/选区仍由原生命周期管理。
  useLayoutEffect(() => {
    const previous = searchTargetIdentityRef.current
    if (previous?.content === displayedContent && previous.documentKey === documentKey && previous.isVisible === isVisible) return
    searchTargetIdentityRef.current = { content: displayedContent, documentKey, isVisible }
    if (pendingSearchCorrectionRef.current?.kind === 'search') pendingSearchCorrectionRef.current = null
    const hadSearch = searchStateRef.current !== null
    searchStateRef.current = null
    searchMatchesByBlockRef.current = null
    if (hadSearch) syncAllMountedBlocks({ search: true, selection: false, sourceReveal: false, readingMarks: false })
  }, [displayedContent, documentKey, isVisible, syncAllMountedBlocks])

  // 文档内容变化：旧 offset 全部失效，清除搜索索引与选区状态
  useEffect(() => {
    const contentChanged = previousDisplayedContentRef.current !== displayedContent
    previousDisplayedContentRef.current = displayedContent
    if (!contentChanged) return
    cancelProgrammaticScroll()
    pendingSearchCorrectionRef.current = null
    searchMatchesByBlockRef.current = null
    const hadSearch = searchStateRef.current !== null
    const hadSelection = selectionRangeRef.current !== null
    const hadSourceReveal = sourceRevealRangeRef.current !== null
    searchStateRef.current = null
    selectionRangeRef.current = null
    if (PREVIEW_SELECTION_DIAGNOSTICS_ENABLED) selectionDiagnosticsRef.current?.record('selection', 'content-change')
    sourceRevealRangeRef.current = null
    if (sourceRevealTimerRef.current !== null) {
      window.clearTimeout(sourceRevealTimerRef.current)
      sourceRevealTimerRef.current = null
    }
    selectionAnchorRef.current = null
    if (hadSearch) syncAllMountedBlocks({ search: true, selection: false, sourceReveal: false, readingMarks: false })
    if (hadSelection) syncAllMountedBlocks({ search: false, selection: true })
    if (hadSourceReveal) syncAllMountedBlocks({ search: false, selection: false, sourceReveal: true, readingMarks: false })
    syncAllMountedBlocks({ search: false, selection: false, readingMarks: true })
  }, [cancelProgrammaticScroll, displayedContent, syncAllMountedBlocks])

  useEffect(() => {
    syncAllMountedBlocks({ search: false, selection: false, readingMarks: true })
  }, [readingMarks, resolvedReadingMarks, syncAllMountedBlocks])

  useEffect(() => {
    if (!optimisticContent) return
    if (content !== optimisticContent.content && optimisticContent.acceptedContents.includes(content)) return
    optimisticContentRef.current = null
    setOptimisticContent(null)
  }, [content, optimisticContent])

  useLayoutEffect(() => {
    if (activeEdit || !pendingAnchorRestoreRef.current) return
    const pending = pendingAnchorRestoreRef.current
    const container = scrollContainerRef.current
    if (
      !container
      || container !== pending.container
      || documentKey !== pending.documentKey
      || pending.generation !== scrollAnchorGenerationRef.current
    ) {
      pendingAnchorRestoreRef.current = null
      return
    }

    const block = model.blocks[pending.blockIndex]
    if (!block || block.blockId !== pending.blockId) {
      pendingAnchorRestoreRef.current = null
      return
    }

    const nextHeights = new Map(measuredHeightsRef.current)
    let measuredChanged = false
    for (const [index, element] of blockRefs.current) {
      const mountedBlock = model.blocks[index]
      if (!element || !mountedBlock) continue
      const height = element.getBoundingClientRect().height
      if (height > 0 && nextHeights.get(mountedBlock.blockId) !== height) {
        nextHeights.set(mountedBlock.blockId, height)
        measuredChanged = true
      }
    }
    if (measuredChanged) measuredHeightsRef.current = nextHeights
    const projected = computeVisibleRange(
      model,
      container.scrollTop,
      container.scrollTop + container.clientHeight,
      nextHeights,
      (candidate) => estimatePreviewBlockHeight(candidate, fontSize, lineHeight),
      0,
    )
    const element = blockRefs.current.get(pending.blockIndex)
    const domBlockTop = element
      ? element.getBoundingClientRect().top - container.getBoundingClientRect().top + container.scrollTop
      : undefined
    const rootRect = rootRef.current?.getBoundingClientRect()
    const rootOffset = rootRect && rootRect.height > 0
      ? rootRect.top - container.getBoundingClientRect().top + container.scrollTop
      : 0
    const projectedTop = projected.blockTops[pending.blockIndex]
    const blockTop = (typeof projectedTop === 'number' ? projectedTop + rootOffset : undefined)
      ?? domBlockTop
      ?? getEstimatedPreviewTopForLine(
          model,
          block.startLine,
          (candidate) => estimatePreviewBlockHeight(candidate, fontSize, lineHeight),
          nextHeights,
        )
    const exactTop = element && typeof pending.sourceOffset === 'number'
      ? getMountedSourceRangeTop(
          element,
          container,
          pending.sourceOffset,
          Math.min(block.endOffset, pending.sourceOffset + 1),
        )
      : undefined
    const localOffset = typeof exactTop === 'number' && typeof domBlockTop === 'number'
      ? exactTop - domBlockTop
      : 0
    const anchorTop = typeof blockTop === 'number'
      ? blockTop + localOffset
      : exactTop
    const desired = typeof anchorTop === 'number'
      ? anchorTop + pending.viewportOffset
      : pending.fallbackScrollTop
    const maxScrollTop = container.scrollHeight > container.clientHeight
      ? container.scrollHeight - container.clientHeight
      : Number.POSITIVE_INFINITY
    const nextScrollTop = Math.max(0, Math.min(desired, maxScrollTop))
    pendingAnchorRestoreRef.current = null
    if (Math.abs(container.scrollTop - nextScrollTop) < 1) {
      if (measuredChanged) setScrollState((state) => ({ ...state }))
      return
    }
    container.scrollTop = nextScrollTop
    setScrollState((state) => ({ ...state, scrollTop: nextScrollTop }))
  }, [activeEdit, documentKey, fontSize, lineHeight, model])

  const remeasureMountedBlocks = useCallback(() => {
    const nextHeights = new Map<string, number>()
    for (const [index, element] of blockRefs.current) {
      const block = model.blocks[index]
      if (!element || !block) continue
      const height = normalizeMeasuredBlockHeight(element.getBoundingClientRect().height)
      if (height > 0) nextHeights.set(block.blockId, height)
    }
    measuredHeightsRef.current = nextHeights
  }, [model.blocks])

  // Observe parent scroll container
  useEffect(() => {
    const el = rootRef.current?.parentElement
    if (!el) return
    const pendingObservedHeights = pendingObservedHeightsRef.current
    let resizeTimer: ReturnType<typeof setTimeout> | undefined
    const captureResizeAnchor = () => {
      const root = rootRef.current
      if (!root || !isVisible) return
      const bounds = el.getBoundingClientRect()
      const doc = el.ownerDocument as Document & { caretRangeFromPoint?: (x: number, y: number) => Range | null }
      const caret = doc.caretRangeFromPoint?.(bounds.left + bounds.width / 2, bounds.top + 1)
      if (!caret || !root.contains(caret.startContainer)) {
        resizeAnchorRef.current = null
        return
      }
      const offset = domPointToSourceOffset(caret.startContainer, caret.startOffset)
      const sourceElement = caret.startContainer instanceof Text ? caret.startContainer.parentElement : null
      const rangeRoot = sourceElement?.hasAttribute('data-gm-src-from') ? sourceElement : root
      const top = offset === null ? undefined : getMountedSourceRangeTop(rangeRoot, el, offset, offset + 1)
      resizeAnchorRef.current = offset !== null && typeof top === 'number'
        ? { offset, viewportTop: top - el.scrollTop }
        : null
    }
    scrollContainerRef.current = el
    lastObservedScrollTopRef.current = el.scrollTop
    const update = () => {
      const previousScrollTop = lastObservedScrollTopRef.current
      lastObservedScrollTopRef.current = el.scrollTop
      const userScroll = userScrollRef.current
      const now = performance.now()
      if (userScroll.activeUntil > now && el.scrollTop !== previousScrollTop) {
        if (userScroll.direction === null) {
          userScroll.direction = el.scrollTop > previousScrollTop ? 'down' : 'up'
        }
        userScroll.activeUntil = now + USER_SCROLL_ACTIVITY_MS
      }
      const viewportWidth = getPreviewViewportWidth(el, rootRef.current)
      const nextState = { scrollTop: el.scrollTop, viewportHeight: el.clientHeight, viewportWidth }
      const currentWidth = scrollStateRef.current.viewportWidth
      if (resizeInProgressRef.current && currentWidth === viewportWidth && el.scrollTop !== previousScrollTop) {
        resizeAnchorRef.current = null
        resizeInProgressRef.current = false
      }
      if (currentWidth !== 0 && currentWidth !== viewportWidth) {
        pendingObservedHeights.clear()
        cancelProgrammaticScroll()
        resizeInProgressRef.current = true
        if (resizeTimer) clearTimeout(resizeTimer)
        const estimateForResize = (block: PreviewBlock) => estimatePreviewBlockHeight(block, fontSize, lineHeight)
        const before = computeVisibleRange(
          model,
          el.scrollTop,
          el.scrollTop + el.clientHeight,
          measuredHeightsRef.current,
          estimateForResize,
          0,
        )
        const sourceIndex = resizeAnchorRef.current ? findBlockIndexByOffset(model, resizeAnchorRef.current.offset) : -1
        const anchorIndex = sourceIndex >= 0 && !requiresWholeDocumentRender ? sourceIndex : before.startIndex
        const anchorOffset = el.scrollTop - (before.blockTops[anchorIndex] ?? 0)
        remeasureMountedBlocks()
        const after = computeVisibleRange(
          model,
          el.scrollTop,
          el.scrollTop + el.clientHeight,
          measuredHeightsRef.current,
          estimateForResize,
          0,
        )
        const blockTop = after.blockTops[anchorIndex] ?? 0
        const blockBottom = after.blockTops[anchorIndex + 1] ?? after.totalHeight
        const safeOffset = sourceIndex >= 0 && !requiresWholeDocumentRender
          ? Math.max(0, Math.min(anchorOffset, Math.max(0, blockBottom - blockTop - 1)))
          : anchorOffset
        const anchoredScrollTop = Math.max(0, blockTop + safeOffset)
        el.scrollTop = anchoredScrollTop
        flushSync(() => setScrollState({ ...nextState, scrollTop: el.scrollTop }))
        const anchor = resizeAnchorRef.current
        const root = rootRef.current
        const index = anchor ? findBlockIndexByOffset(model, anchor.offset) : -1
        const rangeRoot = blockRefs.current.get(index) ?? (requiresWholeDocumentRender ? root : null)
        const top = anchor && rangeRoot ? getMountedSourceRangeTop(rangeRoot, el, anchor.offset, anchor.offset + 1) : undefined
        if (anchor && typeof top === 'number') {
          el.scrollTop = Math.max(0, top - anchor.viewportTop)
          flushSync(() => setScrollState((state) => ({ ...state, scrollTop: el.scrollTop })))
        }
        lastObservedScrollTopRef.current = el.scrollTop
        resizeTimer = setTimeout(() => {
          resizeInProgressRef.current = false
        }, 200)
        return
      }
      if (!resizeInProgressRef.current && (el.scrollTop !== previousScrollTop || !resizeAnchorRef.current)) {
        const anchor = resizeAnchorRef.current
        const lastCapture = resizeAnchorCaptureRef.current
        if (anchor && now - lastCapture.at < RESIZE_ANCHOR_CAPTURE_INTERVAL_MS) {
          anchor.viewportTop -= el.scrollTop - lastCapture.scrollTop
          resizeAnchorCaptureRef.current = { ...lastCapture, scrollTop: el.scrollTop }
        } else {
          captureResizeAnchor()
          resizeAnchorCaptureRef.current = { at: now, scrollTop: el.scrollTop }
        }
      }
      const previousState = scrollStateRef.current
      const viewportChanged = previousState.viewportHeight !== nextState.viewportHeight
        || previousState.viewportWidth !== nextState.viewportWidth
      let visibleRangeChanged = false
      if (
        !viewportChanged
        && !requiresWholeDocumentRender
        && nextState.scrollTop !== previousState.scrollTop
      ) {
        const estimate = (block: PreviewBlock) => estimatePreviewBlockHeight(block, fontSize, lineHeight)
        const previousVisible = computeVisibleRange(
          model,
          previousState.scrollTop,
          previousState.scrollTop + previousState.viewportHeight,
          measuredHeightsRef.current,
          estimate,
          overscanBlocks,
        )
        const nextVisible = computeVisibleRange(
          model,
          nextState.scrollTop,
          nextState.scrollTop + nextState.viewportHeight,
          measuredHeightsRef.current,
          estimate,
          overscanBlocks,
        )
        visibleRangeChanged = previousVisible.startIndex !== nextVisible.startIndex
          || previousVisible.endIndex !== nextVisible.endIndex
      }
      if (viewportChanged || visibleRangeChanged || pendingSearchCorrectionRef.current) {
        setScrollState(nextState)
      }
    }
    update()
    const ro = new ResizeObserver(update)
    let disposed = false
    let measurementFlushQueued = false
    const queueMeasurementFlush = () => {
      if (measurementFlushQueued) return
      measurementFlushQueued = true
      queueMicrotask(() => {
        measurementFlushQueued = false
        if (disposed || pendingObservedHeights.size === 0) return
        flushSync(() => setMeasurementRevision((revision) => revision + 1))
      })
    }
    const blockRo = new ResizeObserver((entries) => {
      const currentWidth = scrollStateRef.current.viewportWidth
      if (currentWidth !== 0 && currentWidth !== getPreviewViewportWidth(el, rootRef.current)) {
        update()
        return
      }
      let changed = false
      for (const entry of entries) {
        const element = entry.target as HTMLElement
        const index = Number(element.dataset.mdBlockIndex)
        const block = model.blocks[index]
        const height = normalizeMeasuredBlockHeight(
          entry.borderBoxSize?.[0]?.blockSize ?? element.getBoundingClientRect().height,
        )
        const pending = pendingObservedHeights.get(index)
        const previousHeight = pending?.blockId === block?.blockId
          ? pending.height
          : block
            ? measuredHeightsRef.current.get(block.blockId)
            : undefined
        if (block && height > 0 && previousHeight !== height) {
          pendingObservedHeights.set(index, { blockId: block.blockId, height })
          changed = true
        }
      }
      if (changed) queueMeasurementFlush()
    })
    blockResizeObserverRef.current = blockRo
    for (const blockElement of blockRefs.current.values()) {
      if (blockElement) blockRo.observe(blockElement)
    }
    ro.observe(el)
    const handleScrollKey = (event: KeyboardEvent) => {
      if (pendingSearchCorrectionRef.current?.kind !== 'search' || event.defaultPrevented || event.isComposing
        || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return
      if (!['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(event.key)) return
      if (event.target instanceof Element && event.target.closest('input, textarea, select, button, [contenteditable]:not([contenteditable="false"]), .cm-editor, .gm-inline-markdown-editor')) return
      pendingSearchCorrectionRef.current = null
    }
    el.addEventListener('keydown', handleScrollKey)
    el.addEventListener('scroll', update, { passive: true })
    el.addEventListener('wheel', handleWheel, { passive: true })
    el.addEventListener('pointerdown', handlePointerDown)
    el.addEventListener('touchstart', handlePointerDown, { passive: true })
    return () => {
      disposed = true
      if (resizeTimer) clearTimeout(resizeTimer)
      resizeAnchorRef.current = null
      resizeInProgressRef.current = false
      pendingObservedHeights.clear()
      cancelProgrammaticScroll()
      ro.disconnect()
      blockRo.disconnect()
      blockResizeObserverRef.current = null
      el.removeEventListener('keydown', handleScrollKey)
      el.removeEventListener('scroll', update)
      el.removeEventListener('wheel', handleWheel)
      el.removeEventListener('pointerdown', handlePointerDown)
      el.removeEventListener('touchstart', handlePointerDown)
    }
  }, [cancelProgrammaticScroll, fontSize, handlePointerDown, handleWheel, isVisible, lineHeight, model, remeasureMountedBlocks, requiresWholeDocumentRender])

  /** 虚拟块（重新）挂载时恢复 details 展开/折叠等受支持交互 HTML 的用户瞬时状态 */
  const restoreInteractiveHtmlState = useCallback((element: HTMLElement) => {
    const state = interactiveHtmlStateRef.current
    if (state.size === 0) return
    const blockKey = element.dataset.mdBlockKey
    if (!blockKey) return
    element.querySelectorAll('details').forEach((details, index) => {
      const open = state.get(`${blockKey}#${index}`)
      if (open !== undefined) details.open = open
    })
  }, [])

  const setBlockElement = useCallback((index: number, element: HTMLDivElement | null) => {
    const previous = blockRefs.current.get(index)
    if (previous && previous !== element) {
      blockResizeObserverRef.current?.unobserve(previous)
      // 虚拟块卸载：仅移除该块的 DOM Range，文档级搜索/选区状态保留
      const previousKey = previous.dataset.mdBlockKey
      if (previousKey) previewHighlightRegistry.removeBlock(resource, previousKey)
    }
    if (element) {
      blockRefs.current.set(index, element)
      blockResizeObserverRef.current?.observe(element)
      // 块（重新）挂载：根据当前搜索/选区状态自动恢复高亮
      syncBlockHighlights(index, element)
      restoreInteractiveHtmlState(element)
    } else {
      blockRefs.current.delete(index)
    }
  }, [resource, syncBlockHighlights, restoreInteractiveHtmlState])

  // details 的 toggle 事件不冒泡，在捕获阶段委托监听；状态仅写入本实例 ref，
  // 块卸载不丢失，重挂载由 restoreInteractiveHtmlState 恢复
  useEffect(() => {
    const root = rootRef.current
    if (!root) return
    const handleToggle = (event: Event) => {
      const target = event.target
      if (!(target instanceof HTMLDetailsElement)) return
      const blockWrapper = target.closest<HTMLElement>('[data-md-block-key]')
      const blockKey = blockWrapper?.dataset.mdBlockKey
      if (!blockWrapper || !blockKey) return
      let index = -1
      blockWrapper.querySelectorAll('details').forEach((details, i) => {
        if (details === target) index = i
      })
      if (index < 0) return
      interactiveHtmlStateRef.current.set(`${blockKey}#${index}`, target.open)
    }
    root.addEventListener('toggle', handleToggle, true)
    return () => root.removeEventListener('toggle', handleToggle, true)
  }, [])

  // 批注 Hover 仅在 Preview Root 做事件委托：高亮片段本身是渲染派生数据，
  // 不为每条 ReadingMark 注册监听器；移动时等待鼠标停稳再切换。
  useEffect(() => {
    const root = rootRef.current
    if (!root || !annotationOverlayRef) return
    const handlePointerOver = (event: PointerEvent) => {
      if (pendingSelectionRef.current || selectionRangeRef.current) return
      const target = event.target
      if (!(target instanceof Element)) return
      const hit = target.closest<HTMLElement>('[data-gm-reading-mark-id]')
      if (!hit || !root.contains(hit)) return
      const related = event.relatedTarget
      if (related instanceof Node && hit.contains(related)) return
      const markId = hit.dataset.gmReadingMarkId?.split(',')[0]
      const mark = markId ? readingMarksByIdRef.current.get(markId) : undefined
      if (!mark) return
      const rects = Array.from(hit.getClientRects())
      const rect = rects.find((item) => event.clientY >= item.top && event.clientY <= item.bottom && event.clientX >= item.left && event.clientX <= item.right) ?? hit.getBoundingClientRect()
      const anchor: AnnotationHoverAnchor = { top: rect.top, right: rect.right, bottom: rect.bottom, left: rect.left, triggerPoint: { x: event.clientX, y: event.clientY } }
      annotationOverlayRef.current?.show(mark, anchor)
    }
    const handlePointerOut = (event: PointerEvent) => {
      const target = event.target
      if (!(target instanceof Element)) return
      const hit = target.closest<HTMLElement>('[data-gm-reading-mark-id]')
      if (!hit || !root.contains(hit)) return
      const related = event.relatedTarget
      if (related instanceof Node && (hit.contains(related) || (related instanceof Element && related.closest('[data-annotation-hover-overlay="true"]')))) return
      annotationOverlayRef.current?.scheduleHide()
    }
    const handlePointerMove = (event: PointerEvent) => handlePointerOver(event)
    root.addEventListener('pointerover', handlePointerOver)
    root.addEventListener('pointermove', handlePointerMove)
    root.addEventListener('pointerout', handlePointerOut)
    return () => {
      root.removeEventListener('pointerover', handlePointerOver)
      root.removeEventListener('pointermove', handlePointerMove)
      root.removeEventListener('pointerout', handlePointerOut)
    }
  }, [annotationOverlayRef])

  // Height estimation
  const estimateBlockHeight = useCallback(
    (block: PreviewBlock): number => estimatePreviewBlockHeight(block, fontSize, lineHeight),
    [fontSize, lineHeight],
  )

  const captureViewportAnchor = useCallback((): PreviewViewportAnchor | null => {
    return readPreviewViewportAnchor(model, scrollContainerRef.current, rootRef.current, blockRefs.current, measuredHeightsRef.current, estimateBlockHeight)
  }, [estimateBlockHeight, model])

  // 编辑与预览共用同一套目录滚动：短距离平滑滚动，长距离渐隐后瞬移并在渐显前校正。
  // 未挂载标题始终由全文模型提供位置，挂载后自动切换为真实 DOM 几何。
  const scrollToLineInternal = useCallback((line: number): boolean => {
    const container = scrollContainerRef.current
    if (!container) return false
    cancelProgrammaticScroll()
    const getTargetTop = () => {
      if (!mountedRef.current || scrollContainerRef.current !== container) return undefined
      const target = rootRef.current?.querySelector<HTMLElement>(`[data-md-line="${line}"]`)
      const top = target
        ? target.getBoundingClientRect().top - container.getBoundingClientRect().top + container.scrollTop
        : getEstimatedPreviewTopForLine(model, line, estimateBlockHeight, measuredHeightsRef.current)
      return typeof top === 'number' ? top - 24 : undefined
    }
    if (typeof getTargetTop() !== 'number') return false
    let cleanup: (() => void) | null = null
    cleanup = startHeadingScroll({
      container,
      fadeElement: rootRef.current,
      getTargetTop,
      onSettled: () => {
        if (cleanup && headingScrollCancelRef.current === cleanup) headingScrollCancelRef.current = null
      },
    })
    if (cleanup) {
      headingScrollCancelRef.current = cleanup
    }
    return true
  }, [cancelProgrammaticScroll, estimateBlockHeight, model])

  const navigateToReadingMarkInternal = useCallback((markId: string): boolean => {
    const range = resolvedReadingMarks.get(markId)
    if (!range) return false
    focusedMarkIdRef.current = markId
    syncAllMountedBlocks({ search: false, selection: false, readingMarks: true })
    const index = findBlockIndexByOffset(model, range.from)
    if (index < 0) return false
    const container = scrollContainerRef.current
    if (!container) return false
    cancelPendingAnchorRestore()
    cancelProgrammaticScroll()
    const element = blockRefs.current.get(index)
    const exactTop = element ? getMountedSourceRangeTop(element, container, range.from, range.to) : undefined
    if (typeof exactTop === 'number') {
      container.scrollTo({ top: Math.max(0, exactTop - 24) })
    } else {
      const block = model.blocks[index]
      const line = block.startLine + countLineBreaks(model.rawContent.slice(block.startOffset, range.from))
      const top = getEstimatedPreviewTopForLine(model, line, estimateBlockHeight, measuredHeightsRef.current)
      if (typeof top !== 'number') return false
      pendingSearchCorrectionRef.current = { from: range.from, to: range.to, blockId: model.blocks[index].blockId }
      container.scrollTo({ top: Math.max(0, top - 24) })
    }
    window.setTimeout(() => {
      if (focusedMarkIdRef.current !== markId) return
      focusedMarkIdRef.current = null
      syncAllMountedBlocks({ search: false, selection: false, readingMarks: true })
    }, 1600)
    return true
  }, [cancelPendingAnchorRestore, cancelProgrammaticScroll, estimateBlockHeight, model, resolvedReadingMarks, syncAllMountedBlocks])

  const scrollToSourceRangeDirect = useCallback((
    from: number,
    to: number,
    options: { kind?: 'search'; onApplied?: () => void } = {},
  ): boolean => {
    const container = scrollContainerRef.current
    if (!container) return false
    cancelPendingAnchorRestore()
    cancelProgrammaticScroll()
    pendingSearchCorrectionRef.current = null
    const index = findBlockIndexByOffset(model, from)
    const block = index >= 0 ? model.blocks[index] : undefined
    if (!block) return false
    const getTargetTop = () => {
      if (!mountedRef.current || scrollContainerRef.current !== container) return undefined
      const element = blockRefs.current.get(index)
      const rangeElement = element ?? (requiresWholeDocumentRender ? rootRef.current : null)
      const exactTop = rangeElement
        ? getMountedSourceRangeTop(rangeElement, container, from, Math.min(block.endOffset, Math.max(from + 1, to)))
        : undefined
      if (typeof exactTop === 'number') return Math.max(0, exactTop - 24)
      if (element) {
        const blockTop = element.getBoundingClientRect().top - container.getBoundingClientRect().top + container.scrollTop
        return Math.max(0, blockTop - 24)
      }
      const localSource = model.rawContent.slice(block.startOffset, Math.max(block.startOffset, from))
      const line = block.startLine + (localSource.match(/\r\n|\r|\n/g)?.length ?? 0)
      const top = getEstimatedPreviewTopForLine(model, line, estimateBlockHeight, measuredHeightsRef.current)
      return typeof top === 'number' ? Math.max(0, top - 24) : undefined
    }
    const targetTop = getTargetTop()
    if (typeof targetTop !== 'number') return false

    const initiallyMounted = Boolean(blockRefs.current.get(index) || (requiresWholeDocumentRender && rootRef.current))
    if (options.kind === 'search') {
      if (!initiallyMounted) pendingSearchCorrectionRef.current = { from, to, blockId: block.blockId, kind: 'search' }
      container.scrollTo({ top: targetTop })
      return true
    }
    let transitionSettled = false
    let correctionReady = initiallyMounted
    let applied = false
    const applyOnce = () => {
      if (applied) return
      if (!transitionSettled) {
        correctionReady = true
        return
      }
      applied = true
      options.onApplied?.()
    }
    if (!initiallyMounted) {
      pendingSearchCorrectionRef.current = {
        from,
        to,
        blockId: block.blockId,
        onApplied: () => {
          correctionReady = true
          applyOnce()
        },
      }
    }

    let cleanup: (() => void) | null = null
    cleanup = startHeadingScroll({
      container,
      fadeElement: rootRef.current,
      forceDirect: true,
      getTargetTop,
      onSettled: () => {
        transitionSettled = true
        if (initiallyMounted || correctionReady) applyOnce()
        if (cleanup && headingScrollCancelRef.current === cleanup) headingScrollCancelRef.current = null
      },
    })
    if (cleanup) headingScrollCancelRef.current = cleanup
    return true
  }, [cancelPendingAnchorRestore, cancelProgrammaticScroll, estimateBlockHeight, model, requiresWholeDocumentRender])

  const revealSourceLinesInternal = useCallback((request: MarkdownPreviewSourceRevealRequest): boolean => {
    if (request.documentKey !== documentKey) return false
    if (request.documentVersion !== undefined && request.documentVersion !== documentVersion) return false
    const { startLine, endLine = startLine } = request
    const currentModel = modelRef.current
    const normalizedStartLine = Math.max(1, Math.min(startLine, endLine))
    const normalizedEndLine = Math.max(normalizedStartLine, Math.max(startLine, endLine))
    const startBlockIndex = findBlockIndexByLine(currentModel, normalizedStartLine)
    const endBlockIndex = findBlockIndexByLine(currentModel, normalizedEndLine)
    if (request.match && currentModel.rawContent !== content) return false
    if (startBlockIndex < 0 || endBlockIndex < 0) {
      if (request.match) request.onUnrenderable?.()
      return false
    }
    let from = getSourceOffsetForLine(currentModel, normalizedStartLine)
      ?? currentModel.blocks[startBlockIndex].startOffset
    let to = getSourceOffsetForLine(currentModel, normalizedEndLine + 1)
      ?? currentModel.blocks[endBlockIndex].endOffset
    if (request.match) {
      const { rawContent } = currentModel
      const lineStart = from === 0 ? 0 : Math.max(rawContent.lastIndexOf('\r', from - 1), rawContent.lastIndexOf('\n', from - 1)) + 1
      from = lineStart + request.match.column
      to = from + request.match.text.length
      if (rawContent.slice(from, to) !== request.match.text) {
        request.onApplied?.()
        return false
      }
      if (findBlockIndexByOffset(currentModel, from) < 0 || !getTextForSourceRange(currentModel, from, to)) {
        request.onUnrenderable?.()
        return false
      }
    }
    if (to <= from) return false

    const reveal = { from, to }
    sourceRevealRangeRef.current = reveal
    syncAllMountedBlocks({ search: false, selection: false, sourceReveal: true, readingMarks: false })
    const finishReveal = () => {
      if (sourceRevealRangeRef.current !== reveal) return
      if (sourceRevealTimerRef.current !== null) window.clearTimeout(sourceRevealTimerRef.current)
      sourceRevealTimerRef.current = window.setTimeout(() => {
        sourceRevealTimerRef.current = null
        if (sourceRevealRangeRef.current !== reveal) return
        sourceRevealRangeRef.current = null
        syncAllMountedBlocks({ search: false, selection: false, sourceReveal: true, readingMarks: false })
      }, SOURCE_REVEAL_DURATION_MS)
      request.onApplied?.()
    }
    const applied = scrollToSourceRangeDirect(from, to, { onApplied: finishReveal })
    if (!applied) {
      sourceRevealRangeRef.current = null
      syncAllMountedBlocks({ search: false, selection: false, sourceReveal: true, readingMarks: false })
    }
    return applied
  }, [content, documentKey, documentVersion, scrollToSourceRangeDirect, syncAllMountedBlocks])

  // Expose scrollToLine for EditorArea to use with TOC jumps
  useImperativeHandle(ref, () => ({
    getTopForLine(line: number) {
      const container = scrollContainerRef.current
      const target = rootRef.current?.querySelector<HTMLElement>(`[data-md-line="${line}"]`)
      if (container && target) {
        return target.getBoundingClientRect().top - container.getBoundingClientRect().top + container.scrollTop
      }
      return getEstimatedPreviewTopForLine(
        model, line, estimateBlockHeight, measuredHeightsRef.current,
      )
    },
    getLineForTop(top: number) {
      const container = scrollContainerRef.current
      if (container) {
        const mountedLine = getMountedPreviewLineForTop(model, rootRef.current, container, top)
        if (typeof mountedLine === 'number') return mountedLine
      }
      return getEstimatedPreviewLineForTop(
        model, top, estimateBlockHeight, measuredHeightsRef.current,
      )
    },
    getViewportOffset() {
      const container = scrollContainerRef.current
      if (!container) return undefined
      const top = container.scrollTop
      const mountedLine = getMountedPreviewLineForTop(model, rootRef.current, container, top)
      const line = typeof mountedLine === 'number'
        ? mountedLine
        : getEstimatedPreviewLineForTop(model, top, estimateBlockHeight, measuredHeightsRef.current)
      if (typeof line !== 'number') return undefined
      return getSourceOffsetForLine(model, line)
    },
    scrollToLine(line: number) {
      onPositionIntent?.()
      cancelPendingAnchorRestore()
      scrollToLineInternal(line)
    },
    revealSourceLines(request) {
      const applied = revealSourceLinesInternal(request)
      if (applied) onPositionIntent?.()
      return applied
    },
    scrollToOffset(offset: number) {
      const index = findBlockIndexByOffset(model, offset)
      const block = index >= 0 ? model.blocks[index] : undefined
      if (!block) return
      const match = searchMatchesByBlockRef.current?.get(block.blockId)?.find((item) => item.from === offset)
      const to = match?.to ?? Math.min(block.endOffset, offset + 1)
      if (scrollToSourceRangeDirect(offset, to, { kind: 'search' })) onPositionIntent?.()
    },
    setSearchState: setSearchStateImpl,
    searchVisible(query: string) {
      return searchVisibleText(modelRef.current, query).map((hit) => ({ from: hit.from, to: hit.to }))
    },
    getSelection() {
      const selection = selectionRangeRef.current
      if (!selection) return null
      const currentModel = modelRef.current
      const info = buildDocumentRangeInfo(currentModel, selection.from, selection.to)
      if (!info) return null
      return {
        range: info.range,
        from: selection.from,
        to: selection.to,
        text: getTextForSourceRange(currentModel, selection.from, selection.to),
        startLine: 1 + countLineBreaks(currentModel.rawContent.slice(0, selection.from)),
        endLine: 1 + countLineBreaks(currentModel.rawContent.slice(0, selection.to)),
      }
    },
    selectAll() {
      const currentModel = modelRef.current
      if (currentModel.blocks.length === 0) return
      const from = currentModel.blocks[0].startOffset
      const to = currentModel.blocks[currentModel.blocks.length - 1].endOffset
      selectionAnchorRef.current = from
      applySelection({ from, to })
    },
    clearSelection() {
      selectionAnchorRef.current = null
      applySelection(null)
    },
    navigateToReadingMark(markId: string) {
      const applied = navigateToReadingMarkInternal(markId)
      if (applied) onPositionIntent?.()
      return applied
    },
  }), [cancelPendingAnchorRestore, estimateBlockHeight, model, revealSourceLinesInternal, scrollToLineInternal, scrollToSourceRangeDirect, setSearchStateImpl, applySelection, navigateToReadingMarkInternal, onPositionIntent])

  // 在旧索引清理 effect 与 handle 安装之后通知搜索框；隐藏实例不提供搜索目标。
  useEffect(() => {
    onSearchModelChangeRef.current?.(isVisible ? { documentKey, content: displayedContent } : null)
    return () => onSearchModelChangeRef.current?.(null)
  }, [displayedContent, documentKey, isVisible, setSearchStateImpl])

  const measuredHeights = measuredHeightsRef.current
  const blockLayout = useMemo(
    () => requiresWholeDocumentRender ? null : computePreviewBlockLayout(model, measuredHeights, estimateBlockHeight),
    [model, measuredHeights, estimateBlockHeight, requiresWholeDocumentRender],
  )
  const visible = useMemo(
    () => blockLayout
      ? findVisiblePreviewRange(blockLayout, scrollState.scrollTop, scrollState.scrollTop + scrollState.viewportHeight, overscanBlocks)
      : { startIndex: 0, endIndex: 0, blockTops: [] as number[], totalHeight: 0 },
    [blockLayout, scrollState.scrollTop, scrollState.viewportHeight],
  )

  // Measure real heights of mounted blocks
  useLayoutEffect(() => {
    const container = scrollContainerRef.current
    const previousHeights = measuredHeightsRef.current
    const nextHeights = new Map(previousHeights)
    const candidateIndices = new Set<number>()
    for (const [index, pending] of pendingObservedHeightsRef.current) {
      const block = model.blocks[index]
      if (!block || block.blockId !== pending.blockId) continue
      nextHeights.set(block.blockId, pending.height)
      candidateIndices.add(index)
    }
    pendingObservedHeightsRef.current.clear()
    for (let i = visible.startIndex; i < visible.endIndex; i += 1) {
      const el = blockRefs.current.get(i)
      const blk = model.blocks[i]
      if (!el || !blk) continue
      if (nextHeights.has(blk.blockId)) continue
      const h = normalizeMeasuredBlockHeight(el.getBoundingClientRect().height)
      if (h > 0 && nextHeights.get(blk.blockId) !== h) {
        nextHeights.set(blk.blockId, h)
        candidateIndices.add(i)
      }
    }
    const changedIndices = Array.from(candidateIndices).filter((index) => {
      const block = model.blocks[index]
      return block && previousHeights.get(block.blockId) !== nextHeights.get(block.blockId)
    })
    if (changedIndices.length === 0) return
    measuredHeightsRef.current = nextHeights
    if (container) {
      const before = computeVisibleRange(
        model,
        container.scrollTop,
        container.scrollTop + container.clientHeight,
        previousHeights,
        estimateBlockHeight,
        0,
      )
      const anchorIndex = before.startIndex
      // Compare model coordinates; DOM coordinates include pane padding and headers.
      const anchorTopBefore = before.blockTops[anchorIndex] ?? 0
      const after = computePreviewBlockLayout(model, nextHeights, estimateBlockHeight)
      const anchorDelta = (after.blockTops[anchorIndex] ?? anchorTopBefore) - anchorTopBefore
      const changedBeforeAnchor = changedIndices.some((index) => index < anchorIndex)
      const userScrollingDown = userScrollRef.current.direction === 'down'
        && userScrollRef.current.activeUntil > performance.now()
      if (changedBeforeAnchor && !headingScrollCancelRef.current && !pendingSearchCorrectionRef.current && !userScrollingDown && anchorDelta !== 0) {
        container.scrollTop = Math.max(0, container.scrollTop + anchorDelta)
      }
      setScrollState({
        scrollTop: container.scrollTop,
        viewportHeight: container.clientHeight,
        viewportWidth: getPreviewViewportWidth(container, rootRef.current),
      })
      return
    }
    setScrollState((state) => ({ ...state }))
  }, [estimateBlockHeight, measurementRevision, model, visible.startIndex, visible.endIndex, scrollState.viewportWidth])

  // 未挂载搜索目标的单次幂等校正：目标块进入虚拟窗口后，优先按真实 DOM Range
  // 对齐关键词；无精确标注时退回块顶部，不重新计算全文估算位置。
  useLayoutEffect(() => {
    const pending = pendingSearchCorrectionRef.current
    if (!pending) return
    const container = scrollContainerRef.current
    if (!container) return
    const index = model.blocks.findIndex((block) => block.blockId === pending.blockId)
    const element = index >= 0 ? blockRefs.current.get(index) : undefined
    if (!element) {
      // 末尾搜索先被浏览器夹到旧的滚动上限；长段落实测增高后，目标可能再次离开虚拟窗口。
      // 仅为还有效的显式搜索按新布局补挂，限制重试，避免不可渲染块持续抢占滚动。
      if (pending.kind !== 'search') return
      const blockTop = visible.blockTops[index]
      const remounts = pending.remounts ?? 0
      if (blockTop === undefined || remounts >= 3) {
        pendingSearchCorrectionRef.current = null
        return
      }
      pendingSearchCorrectionRef.current = { ...pending, remounts: remounts + 1, appliedTop: undefined }
      container.scrollTop = Math.max(0, blockTop - 24)
      return
    }
    const exactTop = getMountedSourceRangeTop(element, container, pending.from, pending.to)
    const targetTop = typeof exactTop === 'number'
      ? exactTop
      : element.getBoundingClientRect().top - container.getBoundingClientRect().top + container.scrollTop
    if (pending.appliedTop !== undefined && Math.abs(pending.appliedTop - targetTop) < 1) {
      pendingSearchCorrectionRef.current = null
      pending.onApplied?.()
      return
    }
    const appliedPending = { ...pending, appliedTop: targetTop, onApplied: undefined }
    pendingSearchCorrectionRef.current = appliedPending
    const desired = Math.max(0, targetTop - 24)
    if (Math.abs(container.scrollTop - desired) >= 1) container.scrollTop = desired
    pending.onApplied?.()
  }, [model, scrollState.scrollTop, visible.blockTops, visible.startIndex, visible.endIndex])

  useEffect(() => {
    if (pendingSelectionUi?.mode !== 'text') return
    const frame = window.requestAnimationFrame(() => textInputRef.current?.focus())
    return () => window.cancelAnimationFrame(frame)
  }, [pendingSelectionUi?.mode])

  const overlayRectRef = useRef<{ top: number; left: number; width: number } | null>(null)

  // 编辑标记与浮层定位：除 activeEdit 变化外，虚拟挂载窗口变化也需重跑——
  // 编辑中的块滚出 overscan 卸载再滚回重挂载后，新 DOM 需要恢复 data-md-editing
  // （否则原正文重新显示，与仍存在的编辑浮层形成双层内容）并按新位置重算浮层矩形
  useLayoutEffect(() => {
    if (!activeEdit) return
    const target = rootRef.current?.querySelector<HTMLElement>(
      `[data-md-block-key="${activeEdit.block.blockId}"]`,
    )
    if (!target) return
    if (!target.hasAttribute('data-md-editing')) {
      target.setAttribute('data-md-editing', '')
    }
    const rootRect = rootRef.current?.getBoundingClientRect()
    if (!rootRect) return
    const bcr = target.getBoundingClientRect()
    const next = {
      top: getInlineEditTop(target, rootRef.current!, activeEdit.block),
      left: bcr.left - rootRect.left,
      width: bcr.width,
    }
    const prev = overlayRectRef.current
    if (prev && prev.top === next.top && prev.left === next.left && prev.width === next.width) return
    overlayRectRef.current = next
    setOverlayRect(next)
  }, [activeEdit, visible.startIndex, visible.endIndex])

  const closeActiveEdit = useCallback((edit: ActiveBlockEdit) => {
    if (!mountedRef.current) return
    if (activeEditRef.current?.documentKey === edit.documentKey && activeEditRef.current.block.blockId === edit.block.blockId) {
      activeEditRef.current = null
    }
    const prevTarget = rootRef.current?.querySelector<HTMLElement>(
      `[data-md-block-key="${edit.block.blockId}"]`,
    )
    prevTarget?.removeAttribute('data-md-editing')
    setOverlayRect(null)
    setActiveEdit((current) => (
      current?.documentKey === edit.documentKey && current.block.blockId === edit.block.blockId
        ? null
        : current
    ))
  }, [])

  const submitEdit = useCallback(async (edit: ActiveBlockEdit): Promise<boolean> => {
    const draft = draftRef.current
    const viewportAnchor = captureViewportAnchor()
    const scrollAnchorGeneration = scrollAnchorGenerationRef.current
    if (!onBlockCommit) {
      closeActiveEdit(edit)
      return true
    }
    const result = await onBlockCommit({
      block: edit.block,
      draft,
      documentKey: edit.documentKey,
      documentVersion: edit.documentVersion,
    })
    if (result.status === 'conflict') {
      if (mountedRef.current) {
        setActiveEdit((current) => (
          current?.documentKey === edit.documentKey && current.block.blockId === edit.block.blockId
            ? { ...current, conflict: true }
            : current
        ))
      }
      return false
    }
    const nextContent = result.content ?? (
      edit.contentSnapshot.slice(0, edit.block.startOffset)
      + draft
      + edit.contentSnapshot.slice(edit.block.endOffset)
    )
    if (
      nextContent !== edit.contentSnapshot
      && modelRef.current.rawContent === edit.contentSnapshot
    ) {
      const originalBlockLength = edit.block.endOffset - edit.block.startOffset
      const replacementLength = Math.max(0, nextContent.length - (edit.contentSnapshot.length - originalBlockLength))
      pendingPreviewPatchRef.current = {
        previousModel: modelRef.current,
        nextContent,
        documentKey: edit.documentKey,
        editedBlockId: edit.block.blockId,
        replacementStart: edit.block.startOffset,
        replacementEnd: edit.block.endOffset,
        replacementLength,
        anchor: viewportAnchor,
        generation: scrollAnchorGeneration,
      }
    }
    const pending = optimisticContentRef.current
    const nextOptimisticContent: OptimisticPreviewContent = {
      content: nextContent,
      acceptedContents: pending?.content === edit.contentSnapshot
        ? [...pending.acceptedContents, edit.contentSnapshot]
        : [edit.contentSnapshot],
    }
    optimisticContentRef.current = nextOptimisticContent
    setOptimisticContent(nextOptimisticContent)
    closeActiveEdit(edit)
    return true
  }, [captureViewportAnchor, closeActiveEdit, onBlockCommit])

  const submitEditRef = useRef(submitEdit)
  submitEditRef.current = submitEdit

  const submitActiveEdit = useCallback(() => {
    if (submitPromiseRef.current) return submitPromiseRef.current
    const edit = activeEditRef.current
    if (!edit) return Promise.resolve(true)
    const promise = submitEditRef.current(edit).finally(() => {
      if (submitPromiseRef.current === promise) submitPromiseRef.current = null
    })
    submitPromiseRef.current = promise
    return promise
  }, [])

  useEffect(() => {
    const edit = activeEditRef.current
    if (edit && documentKey && edit.documentKey !== documentKey) void submitEdit(edit)
  }, [documentKey, submitEdit])

  useEffect(() => {
    if (!activeEdit) return
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target
      if (!(target instanceof Element)) return
      if (target.closest('.gm-inline-markdown-editor')) return
      if (target.closest('.cm-tooltip, [role="dialog"], [role="menu"], [data-context-menu="true"]')) return
      if (event.altKey && rootRef.current?.contains(target.closest('[data-md-block-index]'))) return
      void submitActiveEdit()
    }
    document.addEventListener('pointerdown', handlePointerDown, true)
    return () => document.removeEventListener('pointerdown', handlePointerDown, true)
  }, [activeEdit, submitActiveEdit])

  const beginEditing = useCallback(async (blockIndex: number, target: Element) => {
    if (!inlineEditEnabled || !documentKey || !onBlockCommit) return
    const requestedBlock = model.blocks[blockIndex]
    if (!requestedBlock) return
    const current = activeEditRef.current
    const lineElement = target.closest<HTMLElement>('[data-md-line]')
    const clickedLine = Number(lineElement?.dataset.mdLine)
    if (current?.block.blockId === requestedBlock.blockId && current.documentKey === documentKey) return

    const blockWrapper = target.closest<HTMLElement>('[data-md-block-index]')
    let contentSnapshot = displayedContent
    let block = requestedBlock
    if (current) {
      const currentDraftLength = draftRef.current.length
      if (!(await submitActiveEdit())) return
      contentSnapshot = optimisticContentRef.current?.content ?? content
      const adjustedStartOffset = requestedBlock.startOffset + (
        current.block.endOffset <= requestedBlock.startOffset
          ? currentDraftLength - current.block.rawSource.length
          : 0
      )
      const snapshotModel = createMarkdownPreviewModel(contentSnapshot)
      const adjustedIdx = findBlockIndexByOffset(snapshotModel, adjustedStartOffset)
      block = adjustedIdx >= 0 ? snapshotModel.blocks[adjustedIdx] : requestedBlock
    }
    cancelPendingAnchorRestore()

    const mappedClickedLine = Number.isFinite(clickedLine)
      ? block.startLine + (clickedLine - requestedBlock.startLine)
      : Number.NaN
    const initialCursor = Number.isFinite(mappedClickedLine)
      ? getBlockOffsetForLine(block, mappedClickedLine)
      : block.rawSource.length
    const edit: ActiveBlockEdit = {
      block,
      documentKey,
      documentVersion: documentVersionRef.current,
      contentSnapshot,
      initialCursor,
      conflict: false,
    }
    draftRef.current = block.rawSource
    activeEditRef.current = edit
    setActiveEdit(edit)

    if (blockWrapper) {
      blockWrapper.setAttribute('data-md-editing', '')
      const rootRect = rootRef.current?.getBoundingClientRect()
      if (rootRect) {
        const bcr = blockWrapper.getBoundingClientRect()
        setOverlayRect({
          top: getInlineEditTop(blockWrapper, rootRef.current!, block),
          left: bcr.left - rootRect.left,
          width: bcr.width,
        })
      }
    }
  }, [cancelPendingAnchorRestore, model.blocks, content, displayedContent, documentKey, inlineEditEnabled, onBlockCommit, submitActiveEdit])

  const handlePointerDownCapture = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    cancelProgrammaticScroll()
    cancelPendingAnchorRestore()
    if (!event.altKey || !inlineEditEnabled || activeEditRef.current && (event.target as Element).closest('.gm-inline-markdown-editor')) return
    const target = event.target
    if (!(target instanceof Element)) return
    const wrapper = target.closest<HTMLElement>('[data-md-block-index]')
    if (!wrapper || !rootRef.current?.contains(wrapper)) return
    const blockIndex = Number(wrapper.dataset.mdBlockIndex)
    if (!Number.isInteger(blockIndex)) return
    altPointerRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      blockIndex,
      target,
      moved: false,
    }
  }, [cancelPendingAnchorRestore, cancelProgrammaticScroll, inlineEditEnabled])

  const handlePointerMoveCapture = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    const intent = altPointerRef.current
    if (!intent || intent.pointerId !== event.pointerId) return
    if (Math.hypot(event.clientX - intent.startX, event.clientY - intent.startY) > ALT_CLICK_MOVE_THRESHOLD) {
      intent.moved = true
    }
  }, [])

  const handlePointerUpCapture = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    const intent = altPointerRef.current
    altPointerRef.current = null
    if (!intent || intent.pointerId !== event.pointerId || intent.moved || !event.altKey) return
    event.preventDefault()
    event.stopPropagation()
    handledAltClickRef.current = true
    void beginEditing(intent.blockIndex, intent.target)
  }, [beginEditing])

  const handleClickCapture = useCallback((event: React.MouseEvent<HTMLDivElement>) => {
    if (!event.altKey || !handledAltClickRef.current) return
    handledAltClickRef.current = false
    event.preventDefault()
    event.stopPropagation()
  }, [])

  /* ---------------- 统一 Range：拖选引擎 + 键盘（Ctrl+A/C、双击选词、Shift+点击） ---------------- */

  const resolveCaretOffsetRef = useRef<(clientX: number, clientY: number) => number | null>(() => null)
  resolveCaretOffsetRef.current = (clientX: number, clientY: number) => {
    const doc = document as Document & {
      caretRangeFromPoint?: (x: number, y: number) => Range | null
      caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null
    }
    let node: Node | null = null
    let offset = 0
    if (typeof doc.caretRangeFromPoint === 'function') {
      const hit = doc.caretRangeFromPoint(clientX, clientY)
      if (hit) {
        node = hit.startContainer
        offset = hit.startOffset
      }
    } else if (typeof doc.caretPositionFromPoint === 'function') {
      const hit = doc.caretPositionFromPoint(clientX, clientY)
      if (hit) {
        node = hit.offsetNode
        offset = hit.offset
      }
    }
    if (!node || !rootRef.current?.contains(node)) return null
    return domPointToSourceOffset(node, offset)
  }

  const resolveDragPoint = (drag: PreviewDragSelection, x: number, y: number) => {
    const hit = formulaAt(rootRef.current, x, y)
    const start = drag.formula
    if (start && hit?.from === start.from) {
      drag.anchorOffset = start.from
      return Math.hypot(x - start.x, y - start.y) >= 3 ? start.to : start.from
    }
    const offset = hit ? (hit.from < drag.anchorOffset ? hit.from : hit.to) : resolveCaretOffsetRef.current(x, y)
    if (start && offset !== null) drag.anchorOffset = offset <= start.from ? start.to : start.from
    return offset
  }

  const runDragFrameRef = useRef<() => void>(() => {})
  runDragFrameRef.current = () => {
    const drag = dragStateRef.current
    if (!drag) return
    drag.rafId = 0
    // 边缘自动滚动：长距离拖选跨屏（滚动驱动虚拟化挂载新块，选区自动延伸）
    const container = scrollContainerRef.current
    if (container) {
      const rect = container.getBoundingClientRect()
      let dy = 0
      if (drag.clientY < rect.top + DRAG_AUTOSCROLL_EDGE) {
        dy = -Math.ceil(Math.min(DRAG_AUTOSCROLL_MAX_STEP, (rect.top + DRAG_AUTOSCROLL_EDGE - drag.clientY) / 3))
      } else if (drag.clientY > rect.bottom - DRAG_AUTOSCROLL_EDGE) {
        dy = Math.ceil(Math.min(DRAG_AUTOSCROLL_MAX_STEP, (drag.clientY - rect.bottom + DRAG_AUTOSCROLL_EDGE) / 3))
      }
      if (dy !== 0) container.scrollTop += dy
    }
    // 每帧最多更新一次终点，且只有 offset 真正变化时才写入选区
    let hitX = drag.clientX
    const codeScroller = drag.codeScroller
    if (codeScroller?.isConnected && codeScroller.scrollWidth > codeScroller.clientWidth) {
      const rect = codeScroller.getBoundingClientRect()
      if (drag.clientY >= rect.top && drag.clientY <= rect.bottom) {
        let dx = 0
        if (drag.clientX < rect.left + DRAG_AUTOSCROLL_EDGE) {
          dx = -Math.ceil(Math.min(DRAG_AUTOSCROLL_MAX_STEP, (rect.left + DRAG_AUTOSCROLL_EDGE - drag.clientX) / 3))
        } else if (drag.clientX > rect.right - DRAG_AUTOSCROLL_EDGE) {
          dx = Math.ceil(Math.min(DRAG_AUTOSCROLL_MAX_STEP, (drag.clientX - rect.right + DRAG_AUTOSCROLL_EDGE) / 3))
        }
        codeScroller.scrollLeft += dx
        hitX = Math.max(rect.left + 1, Math.min(rect.right - 1, drag.clientX))
      }
    }
    const offset = resolveDragPoint(drag, hitX, drag.clientY)
    if (offset !== null) {
      drag.lastResolvedClientX = hitX
      drag.lastResolvedClientY = drag.clientY
      if (offset !== drag.focusOffset) {
        drag.focusOffset = offset
        applySelection({ from: drag.anchorOffset, to: offset }, 'drag-frame')
      }
    }
    if (PREVIEW_SELECTION_DIAGNOSTICS_ENABLED) selectionDiagnosticsRef.current?.record('drag-tick')
    drag.rafId = requestAnimationFrame(runDragFrameRef.current)
  }

  useEffect(() => {
    const root = rootRef.current
    if (!root) return

    // 页边距属于滚动容器，不在正文 root 内；仍须通过同一源码映射接管拖选。
    const selectionSurface = root.parentElement ?? root
    const handleMouseDown = (event: MouseEvent) => {
      if (event.button !== 0 || event.altKey) return
      annotationOverlayRef?.current?.hide()
      activePreviewRoot = root
      const formula = formulaAt(root, event.clientX, event.clientY)
      const offset = formula?.from ?? resolveCaretOffsetRef.current(event.clientX, event.clientY)
      if (offset === null) return
      // 命中标注文本：接管选区（阻止原生 DOM Selection 启动）
      event.preventDefault()
      // 接管拖选后同步接管键盘焦点，避免 Ctrl+C 仍发送给此前的编辑器或输入框。
      root.focus({ preventScroll: true })
      const current = selectionRangeRef.current
      if (isTauri() && current && offset >= current.from && offset < current.to && event.detail === 1) {
        const model = modelRef.current
        if (trackInternalDrag(event, root, {
          kind: 'selection',
          click: () => applySelection(null, 'drag-start'),
          drop(target) {
            if (modelRef.current !== model || selectionRangeRef.current !== current) return
            if (!aiDropTarget(target)) return
            const snapshot = getSelectionSnapshot()
            if (!snapshot) return
            const tab = useEditorStore.getState().tabs.find(item => item.id === documentKey)
            const { from, to, startLine, endLine } = snapshot
            dropIntoComposer(target, {
              kind: 'selection',
              selection: {
                title: tab?.title ?? '未命名', filePath: tab?.filePath ?? filePath,
                text: model.rawContent.slice(from, to), startLine, endLine,
                selectionFrom: from, selectionTo: to,
              },
            })
          },
        })) return
      }
      const anchor = event.shiftKey && current
        ? (selectionAnchorRef.current ?? current.from)
        : offset
      dragStateRef.current = {
        formula: formula && !(event.shiftKey && current) ? { ...formula, x: event.clientX, y: event.clientY } : undefined,
        anchorOffset: anchor,
        focusOffset: offset,
        rafId: requestAnimationFrame(runDragFrameRef.current),
        clientX: event.clientX,
        clientY: event.clientY,
        lastResolvedClientX: event.clientX,
        lastResolvedClientY: event.clientY,
        codeScroller: event.target instanceof Element ? event.target.closest<HTMLElement>('.gm-code-block pre') : null,
      }
      applySelection(anchor === offset ? null : { from: anchor, to: offset }, 'drag-start')
    }

    const cancelDragOnSecondaryMouseDown = (event: MouseEvent) => {
      if (event.button === 0) return
      const drag = dragStateRef.current
      if (!drag || (event.buttons & 1) === 0) return
      event.preventDefault()
      dragStateRef.current = null
      if (drag.rafId !== 0) cancelAnimationFrame(drag.rafId)
      selectionAnchorRef.current = null
      applySelection(null, 'secondary-down')
      window.getSelection()?.removeAllRanges()
    }

    const handleMouseMove = (event: MouseEvent) => {
      const drag = dragStateRef.current
      if (!drag || (event.buttons & 1) === 0) return
      drag.clientX = event.clientX
      drag.clientY = event.clientY
    }

    const resolveReleaseOffset = (drag: PreviewDragSelection, event: MouseEvent) => {
      const scroller = drag.codeScroller
      if (scroller?.isConnected) {
        const rect = scroller.getBoundingClientRect()
        if (event.clientY >= rect.top && event.clientY <= rect.bottom && (event.clientX < rect.left || event.clientX > rect.right)) {
          return drag.focusOffset
        }
      }
      const exact = resolveDragPoint(drag, event.clientX, event.clientY)
      if (exact !== null) return exact
      if (Math.abs(event.clientY - drag.lastResolvedClientY) > DRAG_ENDPOINT_SAME_LINE_TOLERANCE) return drag.focusOffset
      if (event.clientX === drag.lastResolvedClientX) return drag.focusOffset

      let resolvedX = drag.lastResolvedClientX
      let unresolvedX = event.clientX
      let resolvedOffset = drag.focusOffset
      for (let i = 0; i < 8; i += 1) {
        const midpoint = (resolvedX + unresolvedX) / 2
        const midpointOffset = resolveCaretOffsetRef.current(midpoint, event.clientY)
        if (midpointOffset === null) {
          unresolvedX = midpoint
        } else {
          resolvedX = midpoint
          resolvedOffset = midpointOffset
        }
      }
      return resolvedOffset
    }

    const resolveNativePreviewSelection = () => {
      const selection = window.getSelection()
      if (!selection || selection.rangeCount === 0) return null
      const range = selection.getRangeAt(0)
      if (range.collapsed) return null
      const anchorNode = selection.anchorNode
      const focusNode = selection.focusNode
      if (!anchorNode || !focusNode || !root.contains(anchorNode) || !root.contains(focusNode)) return null
      const anchor = domPointToSourceOffset(anchorNode, selection.anchorOffset)
      const focus = domPointToSourceOffset(focusNode, selection.focusOffset)
      if (anchor === null || focus === null || anchor === focus) return null
      return { anchor, focus }
    }

    const completeSelection = (anchor: number, focus: number, event: MouseEvent) => {
      selectionAnchorRef.current = anchor
      const normalized = anchor === focus ? null : (anchor <= focus ? { from: anchor, to: focus } : { from: focus, to: anchor })
      applySelection(normalized, 'drag-release')
      if (!normalized) {
        clearTransientReadingMarkSelection()
        return
      }
      const selection = getSelectionSnapshot()
      if (!selection || !selection.text) {
        clearTransientReadingMarkSelection()
        return
      }
      const fallback = { top: event.clientY, right: event.clientX, bottom: event.clientY, left: event.clientX, triggerPoint: { x: event.clientX, y: event.clientY } }
      const anchorRect = getSourceRangeAnchorRect(root, selection.from, selection.to, fallback)
      const conflict = findReadingMarkConflict(readingMarkIndexRef.current, selection.from, selection.to) ?? undefined
      const next = { selection, anchorRect, expanded: false, mode: 'colors' as const, color: 'yellow' as const, textDraft: '', creatingText: false, savingText: false, conflict }
      pendingSelectionRef.current = next
      setPendingSelectionUi(next)
    }

    const handleMouseUp = (event: MouseEvent) => {
      const drag = dragStateRef.current
      if (!drag) {
        if (event.button !== 0) return
        const recover = () => {
          nativeSelectionRecoveryRafRef.current = null
          if (activePreviewRoot !== root || dragStateRef.current) return
          const native = resolveNativePreviewSelection()
          if (!native) return
          completeSelection(native.anchor, native.focus, event)
          clearNativePreviewSelection(root)
        }
        if (!resolveNativePreviewSelection()) {
          nativeSelectionRecoveryRafRef.current = requestAnimationFrame(recover)
          return
        }
        recover()
        return
      }
      if (event.button !== 0 && (event.buttons & 1) !== 0) return
      dragStateRef.current = null
      if (drag.rafId !== 0) cancelAnimationFrame(drag.rafId)
      const focus = resolveReleaseOffset(drag, event)
      completeSelection(drag.anchorOffset, focus, event)
    }

    const handleDoubleClick = (event: MouseEvent) => {
      const formula = formulaAt(root, event.clientX, event.clientY)
      const offset = formula?.from ?? resolveCaretOffsetRef.current(event.clientX, event.clientY)
      if (offset === null) return
      const word = formula ?? findWordRangeAt(modelRef.current, offset)
      if (word) {
        selectionAnchorRef.current = word.from
        applySelection(word)
        const selection = getSelectionSnapshot()
        if (selection && selection.text) {
          const fallback = { top: event.clientY, right: event.clientX, bottom: event.clientY, left: event.clientX, triggerPoint: { x: event.clientX, y: event.clientY } }
          const anchorRect = getSourceRangeAnchorRect(root, selection.from, selection.to, fallback)
          const conflict = findReadingMarkConflict(readingMarkIndexRef.current, selection.from, selection.to) ?? undefined
          const next = { selection, anchorRect, expanded: false, mode: 'colors' as const, color: 'yellow' as const, textDraft: '', creatingText: false, savingText: false, conflict }
          pendingSelectionRef.current = next
          setPendingSelectionUi(next)
        }
      }
    }

    selectionSurface.addEventListener('mousedown', handleMouseDown)
    document.addEventListener('mousedown', cancelDragOnSecondaryMouseDown, true)
    document.addEventListener('mousemove', handleMouseMove, true)
    document.addEventListener('mouseup', handleMouseUp, true)
    root.addEventListener('dblclick', handleDoubleClick)
    return () => {
      if (PREVIEW_SELECTION_DIAGNOSTICS_ENABLED) selectionDiagnosticsRef.current?.record('lifecycle', 'listener-cleanup')
      selectionSurface.removeEventListener('mousedown', handleMouseDown)
      document.removeEventListener('mousedown', cancelDragOnSecondaryMouseDown, true)
      document.removeEventListener('mousemove', handleMouseMove, true)
      document.removeEventListener('mouseup', handleMouseUp, true)
      root.removeEventListener('dblclick', handleDoubleClick)
      const drag = dragStateRef.current
      if (drag && drag.rafId !== 0) cancelAnimationFrame(drag.rafId)
      dragStateRef.current = null
      if (nativeSelectionRecoveryRafRef.current !== null) cancelAnimationFrame(nativeSelectionRecoveryRafRef.current)
      nativeSelectionRecoveryRafRef.current = null
    }
  }, [annotationOverlayRef, applySelection, clearNativePreviewSelection, clearTransientReadingMarkSelection, documentKey, filePath, getSelectionSnapshot])

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (activePreviewRoot !== rootRef.current) return
      const target = event.target
      const key = event.key.toLowerCase()
      const isCopyShortcut = (event.ctrlKey || event.metaKey) && key === 'c'
      const targetElement = target instanceof Element ? target : null
      const editableTarget = targetElement?.closest('input, textarea, select, [contenteditable="true"], .cm-editor, .gm-inline-markdown-editor')
      if (editableTarget) {
        const isSearchField = targetElement instanceof HTMLInputElement
          && Boolean(targetElement.closest('[data-editor-search-overlay][data-search-target="preview"]'))
        const hasNativeSelection = isSearchField
          && typeof targetElement.selectionStart === 'number'
          && typeof targetElement.selectionEnd === 'number'
          && targetElement.selectionStart !== targetElement.selectionEnd
        // 搜索框保持焦点时，预览拖选仍是最近一次文本交互；只有搜索框自身有选中文字时保留原生复制。
        if (!isCopyShortcut || !isSearchField || hasNativeSelection) return
      }
      if (!(event.ctrlKey || event.metaKey)) {
        if (event.key === 'Escape' && selectionRangeRef.current) applySelection(null)
        return
      }
      if (key === 'a') {
        // 逻辑全文选择：selectionRange = 文档开始 → 文档结束，不依赖 DOM
        event.preventDefault()
        const currentModel = modelRef.current
        if (currentModel.blocks.length === 0) return
        const from = currentModel.blocks[0].startOffset
        const to = currentModel.blocks[currentModel.blocks.length - 1].endOffset
        selectionAnchorRef.current = from
        applySelection({ from, to })
      } else if (key === 'c') {
        const selection = selectionRangeRef.current
        if (!selection) return
        // 复制统一走 selectionRange → 文档模型 → 剪贴板，虚拟化下可复制任意超长选区
        event.preventDefault()
        void navigator.clipboard.writeText(getTextForSourceRange(modelRef.current, selection.from, selection.to))
      }
    }
    document.addEventListener('keydown', handleKeyDown, true)
    return () => document.removeEventListener('keydown', handleKeyDown, true)
  }, [applySelection])

  useEffect(() => {
    const closeOnOutside = (event: MouseEvent) => {
      if (event.button !== 0) return
      const target = event.target
      if (target instanceof Element && target.closest('.gm-reading-mark-toolbar, .gm-reading-mark-popover, [data-annotation-hover-overlay="true"]')) return
      // 捕获阶段先收起批注工具栏，选区交给预览面的 mousedown 判断是单击还是拖动。
      const current = selectionRangeRef.current
      const root = rootRef.current
      if (current && root && target instanceof Node && root.contains(target) && isTauri()
        && event.detail === 1 && !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey) {
        const offset = formulaAt(root, event.clientX, event.clientY)?.from
          ?? resolveCaretOffsetRef.current(event.clientX, event.clientY)
        if (offset !== null && offset >= current.from && offset < current.to) {
          dismissReadingMarkUi()
          return
        }
      }
      clearTransientReadingMarkSelection()
    }
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      if (nativeModalOwnsShortcuts()) return
      const pending = pendingSelectionRef.current
      if (pending?.mode === 'text') {
        event.preventDefault()
        if (!pending.creatingText && !pending.savingText) returnToColorMode()
      } else {
        dismissReadingMarkUi()
      }
    }
    document.addEventListener('mousedown', closeOnOutside, true)
    document.addEventListener('keydown', closeOnEscape, true)
    return () => {
      document.removeEventListener('mousedown', closeOnOutside, true)
      document.removeEventListener('keydown', closeOnEscape, true)
    }
  }, [clearTransientReadingMarkSelection, dismissReadingMarkUi, returnToColorMode])

  useEffect(() => () => cancelReadingMarkClose(), [cancelReadingMarkClose])

  useEffect(() => {
    const previous = transientSelectionIdentityRef.current
    const changed = previous.documentKey !== documentKey
      || previous.displayedContent !== displayedContent
      || previous.resource !== resource
    transientSelectionIdentityRef.current = { documentKey, displayedContent, resource }
    if (changed) clearTransientReadingMarkSelection()
  }, [clearTransientReadingMarkSelection, documentKey, displayedContent, resource])

  useEffect(() => {
    const container = scrollContainerRef.current
    if (!container) return
    const close = () => {
      // 拖选中的滚轮/边缘自动滚动不能清除模型选区；端点未变时拖选帧不会重建高亮。
      if (dragStateRef.current) return
      clearTransientReadingMarkSelection()
    }
    container.addEventListener('scroll', close, { passive: true })
    return () => container.removeEventListener('scroll', close)
  }, [clearTransientReadingMarkSelection, scrollState.viewportHeight])

  useEffect(() => {
    if (!PREVIEW_SELECTION_DIAGNOSTICS_ENABLED || !isVisible) return
    const root = rootRef.current
    const container = root?.parentElement
    if (!root || !container) return
    let exporting = false
    const getRecorder = () => {
      if (!selectionDiagnosticsRef.current) {
        selectionDiagnosticsRef.current = new PreviewSelectionDiagnostics(() => {
          const selection = selectionRangeRef.current
          const drag = dragStateRef.current
          const native = window.getSelection()
          const point = selectionDiagnosticPointRef.current
          const hitElement = point ? document.elementFromPoint(point.x, point.y) : null
          const block = hitElement?.closest<HTMLElement>('[data-md-block-index]')
          const blockIndex = block ? Number(block.dataset.mdBlockIndex) : null
          const highlight = typeof CSS !== 'undefined' ? CSS.highlights?.get('preview-selection') : undefined
          let connected = 0
          highlight?.forEach((range) => {
            if (root.contains(range.startContainer) && root.contains(range.endContainer)) connected += 1
          })
          return {
            from: selection?.from ?? null, to: selection?.to ?? null,
            anchor: drag?.anchorOffset ?? null, focus: drag?.focusOffset ?? null,
            hit: point ? resolveCaretOffsetRef.current(point.x, point.y) : null,
            hitTag: hitElement?.tagName ?? null, hitBlock: blockIndex !== null && Number.isFinite(blockIndex) ? blockIndex : null,
            scrollTop: scrollContainerRef.current?.scrollTop ?? 0, viewportHeight: scrollContainerRef.current?.clientHeight ?? 0,
            modelLength: modelRef.current.rawContent.length,
            nativeRangeCount: native?.rangeCount ?? 0, nativeCollapsed: native?.isCollapsed ?? true,
            highlightRanges: highlight?.size ?? 0, connectedHighlightRanges: connected,
          }
        })
        toast.info('选区诊断已开启，异常后按 F8 保存轨迹')
      }
      return selectionDiagnosticsRef.current
    }
    const recordMouse = (event: MouseEvent) => {
      const starting = event.type === 'mousedown' && event.target instanceof Node && container.contains(event.target)
      if (starting) getRecorder()
      const recorder = selectionDiagnosticsRef.current
      if (!recorder || (!starting && activePreviewRoot !== root)) return
      if (event.type === 'mousemove' && !dragStateRef.current && event.buttons === 0) return
      const point = { x: event.clientX, y: event.clientY }
      selectionDiagnosticPointRef.current = point
      recorder.record(event.type as 'mousedown' | 'mousemove' | 'mouseup', undefined, {
        ...point, button: event.button, buttons: event.buttons,
      })
    }
    const recordWheel = (event: WheelEvent) => {
      if (activePreviewRoot !== root || !selectionDiagnosticsRef.current) return
      const point = { x: event.clientX, y: event.clientY }
      selectionDiagnosticPointRef.current = point
      selectionDiagnosticsRef.current.record('wheel', undefined, { ...point, buttons: event.buttons, deltaY: event.deltaY })
    }
    const recordScroll = () => {
      if (activePreviewRoot === root) selectionDiagnosticsRef.current?.record('scroll')
    }
    const capture = (event: KeyboardEvent) => {
      if (event.key !== 'F8' || event.repeat || event.ctrlKey || event.altKey || event.shiftKey || event.metaKey || activePreviewRoot !== root) return
      const recorder = selectionDiagnosticsRef.current
      if (!recorder) return
      event.preventDefault()
      event.stopImmediatePropagation()
      if (exporting) return
      // Freeze before the native dialog changes focus or selection.
      const report = recorder.capture()
      exporting = true
      void import('@/services/previewSelectionDiagnosticsExport')
        .then(({ exportPreviewSelectionDiagnostics }) => exportPreviewSelectionDiagnostics(report))
        .then((saved) => { if (saved) toast.success('选区诊断轨迹已保存') })
        .catch(() => toast.error('选区诊断轨迹保存失败，请重试 F8'))
        .finally(() => { exporting = false })
    }
    document.addEventListener('mousedown', recordMouse, true)
    document.addEventListener('mousemove', recordMouse, true)
    document.addEventListener('mouseup', recordMouse, true)
    container.addEventListener('wheel', recordWheel, { passive: true })
    container.addEventListener('scroll', recordScroll, { passive: true })
    document.addEventListener('keydown', capture, true)
    return () => {
      document.removeEventListener('mousedown', recordMouse, true)
      document.removeEventListener('mousemove', recordMouse, true)
      document.removeEventListener('mouseup', recordMouse, true)
      container.removeEventListener('wheel', recordWheel)
      container.removeEventListener('scroll', recordScroll)
      document.removeEventListener('keydown', capture, true)
    }
  }, [isVisible])

  const rehypePlugins = useMemo(
    () => [
      rehypeWindowsImagePaths,
      rehypeLocalLinkPaths,
      ...(!skipHtml && hasEmbeddedHtml && htmlRehypePlugins ? htmlRehypePlugins : []),
      ...MARKDOWN_REHYPE_PLUGINS,
    ],
    [hasEmbeddedHtml, htmlRehypePlugins, skipHtml],
  )
  const wholeDocumentRehypePlugins = useMemo(
    () => [
      ...rehypePlugins,
      createSourceOffsetAnnotator(0, normalizedContent, model.blocks.flatMap((block) => block.textSegments)),
      createReadingMarkHitRegionAnnotator(readingMarkHitRanges),
      createMarkdownBlockWrapperPlugin(model.blocks),
    ],
    [model.blocks, normalizedContent, readingMarkHitRanges, rehypePlugins],
  )
  // Standalone footnotes use synthetic Markdown without a source annotator.
  const footnoteRehypePlugins = useMemo(
    () => rehypePlugins.filter(plugin => plugin !== preserveMathPositions),
    [rehypePlugins],
  )

  const components = useMemo<Partial<Components>>(() => {
    const headingIds = new Map<string, number>()
    const handleAnchorClick = (href?: string, isFootnoteBackref?: boolean, isFootnoteReference?: boolean) => (event: React.MouseEvent<HTMLAnchorElement>) => {
      if (!href?.startsWith('#')) {
        if (!href || isTauri()) {
          event.preventDefault()
          const label = event.currentTarget.textContent || '图片'
          void import('@/services/markdownLinkActions')
            .then(({ followMarkdownLink }) => followMarkdownLink(href, filePath, label, setZoomImage))
            .catch((error) => toast.error(describeFileOperationError(error, '打开链接失败')))
        }
        return
      }
      event.preventDefault()
      cancelProgrammaticScroll()
      const id = href.slice(1)
      // 仅在预览实例自身范围内查找已挂载目标；不回退 document.getElementById，
      // 避免双栏预览等实例间同 id（如 heading-N）造成的跨实例滚动串扰
      let target: HTMLElement | null | undefined
      let navigated = false
      if (isFootnoteBackref) {
        const footnoteItem = event.currentTarget.closest('li[id]')
        const footnoteItems = footnoteItem?.closest('section[data-footnotes]')?.querySelectorAll('li[id]')
        const footnoteIndex = footnoteItem && footnoteItems ? [...footnoteItems].indexOf(footnoteItem) : -1
        const identifierOrder = [...new Set(footnoteReferences.map((reference) => reference.identifier))]
        const identifier = footnoteIndex >= 0 ? identifierOrder[footnoteIndex] : undefined
        const backrefs = footnoteItem?.querySelectorAll('a[data-footnote-backref]')
        const backrefIndex = backrefs ? [...backrefs].indexOf(event.currentTarget) : -1
        const reference = identifier && backrefIndex >= 0
          ? footnoteReferences.filter((item) => item.identifier === identifier)[backrefIndex]
          : undefined
        const resolvedHref = event.currentTarget.getAttribute('href')
        const nestedTarget = reference?.isDefinitionReference && resolvedHref?.startsWith('#')
          ? rootRef.current?.querySelector<HTMLElement>(`#${CSS.escape(resolvedHref.slice(1))}`)
          : null
        if (nestedTarget) {
          nestedTarget.scrollIntoView({ behavior: 'smooth', block: 'start' })
          nestedTarget.focus({ preventScroll: true })
          navigated = true
        }
        if (reference && !reference.isDefinitionReference) {
          navigated = scrollToLineInternal(reference.startLine)
        }
      } else {
        target ??= rootRef.current?.querySelector<HTMLElement>(`#${CSS.escape(id)}`)
        if (target instanceof HTMLElement) {
          const container = scrollContainerRef.current
          if (isFootnoteReference && container) {
            const footnoteTarget = target
            const getTargetTop = () => {
              if (!mountedRef.current || scrollContainerRef.current !== container || !footnoteTarget.isConnected) return undefined
              return footnoteTarget.getBoundingClientRect().top - container.getBoundingClientRect().top + container.scrollTop - 24
            }
            let cleanup: (() => void) | null = null
            cleanup = startHeadingScroll({
              container,
              fadeElement: rootRef.current,
              getTargetTop,
              onBeforeReveal: () => footnoteTarget.focus({ preventScroll: true }),
              onSettled: () => {
                if (cleanup && headingScrollCancelRef.current === cleanup) headingScrollCancelRef.current = null
              },
            })
            if (cleanup) headingScrollCancelRef.current = cleanup
            navigated = true
          } else {
            target.scrollIntoView({ behavior: 'smooth', block: 'start' })
            target.focus({ preventScroll: true })
            navigated = true
          }
        } else {
          // 模型驱动回退：目标未挂载（虚拟窗口外）或为标题 slug / HTML id 锚点时按全文模型定位
          const anchorTarget = findAnchorTarget(model, id)
          navigated = anchorTarget ? scrollToLineInternal(anchorTarget.line) : false
        }
      }
      // 锚点不存在：安全 no-op——不修改滚动位置，也不更新 URL hash
      if (!navigated) return
      if (typeof history !== 'undefined' && history.replaceState) {
        history.replaceState(null, '', href)
      }
    }

    return {
          section: ({ children, node, ...props }) => {
            // eslint-disable-next-line react-hooks/rules-of-hooks
            const renderFootnotes = useContext(FootnoteSectionContext)
            if ('data-footnotes' in props && !renderFootnotes) return null
            void node
            return <section {...props}>{children}</section>
          },
          div: ({ children, node, ...props }) => {
            void node
            return <div {...props}>{children}</div>
          },
          h1: ({ children, node }) => {
            // eslint-disable-next-line react-hooks/rules-of-hooks
            const base = useBlockLineBase()
            const line = getNodeStartLine(node, base)
            const id = line ? `heading-${line}` : createHeadingId(getText(children), headingIds)
            return (
              <h1 id={id} data-heading-id={id} data-md-line={line} onClick={() => handleHeadingClick(line, onHeadingClick)} className="scroll-mt-6 font-bold mt-8 mb-4 text-gm-text border-b border-gm-border pb-3" style={{ fontSize: '2em' }}>
                {children}
              </h1>
            )
          },
          h2: ({ children, node }) => {
            // eslint-disable-next-line react-hooks/rules-of-hooks
            const base = useBlockLineBase()
            const line = getNodeStartLine(node, base)
            const id = line ? `heading-${line}` : createHeadingId(getText(children), headingIds)
            return (
              <h2 id={id} data-heading-id={id} data-md-line={line} onClick={() => handleHeadingClick(line, onHeadingClick)} className="relative scroll-mt-6 font-bold mt-8 mb-4 text-gm-text" style={{ fontSize: '1.5em', paddingInlineStart: '0.55em' }}>
                {children}
              </h2>
            )
          },
          h3: ({ children, node }) => {
            // eslint-disable-next-line react-hooks/rules-of-hooks
            const base = useBlockLineBase()
            const line = getNodeStartLine(node, base)
            const id = line ? `heading-${line}` : createHeadingId(getText(children), headingIds)
            return (
              <h3 id={id} data-heading-id={id} data-md-line={line} onClick={() => handleHeadingClick(line, onHeadingClick)} className="scroll-mt-6 font-semibold mt-8 mb-1 text-gm-text" style={{ fontSize: '1.25em' }}>
                {children}
              </h3>
            )
          },
          h4: ({ children, node }) => {
            // eslint-disable-next-line react-hooks/rules-of-hooks
            const base = useBlockLineBase()
            const line = getNodeStartLine(node, base)
            const id = line ? `heading-${line}` : createHeadingId(getText(children), headingIds)
            return (
              <h4 id={id} data-heading-id={id} data-md-line={line} onClick={() => handleHeadingClick(line, onHeadingClick)} className="scroll-mt-6 font-bold mt-6 mb-1 text-gm-text" style={{ fontSize: '1.1em' }}>
                {children}
              </h4>
            )
          },
          h5: ({ node: _node, className, ...props }) => (
            <h5 {...props} className={`mt-6 mb-1 font-semibold text-gm-text ${className ?? ''}`} />
          ),
          h6: ({ node: _node, className, ...props }) => (
            <h6 {...props} className={`mt-6 mb-1 font-semibold text-gm-text-secondary ${className ?? ''}`} style={{ fontSize: '0.95em', ...props.style }} />
          ),
          p: ({ children, node, ...props }) => {
            // eslint-disable-next-line react-hooks/rules-of-hooks
            const base = useBlockLineBase()
            const align = (props as { align?: string }).align
            return (
              <p
                {...props}
                className={['my-3', align === 'center' && 'gm-markdown-paragraph--align-center'].filter(Boolean).join(' ')}
                data-md-line={getNodeStartLine(node, base)}
                data-md-end-line={getNodeEndLine(node, base)}
              >
                {children}
              </p>
            )
          },
          strong: ({ children }) => (
            <strong className="font-bold text-gm-text">{children}</strong>
          ),
          em: ({ children }) => (
            <em className="text-gm-text italic">{children}</em>
          ),
          code: ({ children, className, node }) => {
            // eslint-disable-next-line react-hooks/rules-of-hooks
            const base = useBlockLineBase()
            const code = node ? getCodeNodeText(node) : String(children)
            const language = className?.match(/(?:^|\s)language-([^\s]+)/)?.[1]
            const isBlock = Boolean(language) || code.endsWith('\n')
            if (isBlock && language === 'mermaid') {
              return <MermaidBlock code={code.replace(/\n$/, '')} startLine={getNodeStartLine(node, base)} endLine={getNodeEndLine(node, base)} />
            }
            if (isBlock && language === 'echarts') {
              const startLine = getNodeStartLine(node, base)
              const endLine = getNodeEndLine(node, base)
              return (
                <Suspense fallback={<div className="my-4 rounded-xl border border-gm-border bg-gm-surface-elevated p-4 text-caption text-gm-text-tertiary" style={{ height: 392 }} data-md-line={startLine} data-md-end-line={endLine}>正在加载 ECharts…</div>}>
                  <LazyEChartsBlock code={code.replace(/\n$/, '')} startLine={startLine} endLine={endLine} />
                </Suspense>
              )
            }
            if (isBlock) {
              return (
                <CodeBlock code={code.replace(/\n$/, '')} language={language} fontSize={fontSize} startLine={getNodeStartLine(node, base)} endLine={getNodeEndLine(node, base)}>
                  <pre className="p-4 overflow-x-auto m-0">
                    <code className={['font-mono', className].filter(Boolean).join(' ')} style={{ fontSize: '0.9em' }}>
                      {children}
                    </code>
                  </pre>
                </CodeBlock>
              )
            }
            return (
              <code
                className="text-gm-accent"
                style={{
                  fontSize: 'inherit', lineHeight: 'inherit', fontFamily: 'inherit',
                  padding: '0.08em 0.28em', borderRadius: 'var(--gm-radius-compact)',
                  background: 'color-mix(in srgb, currentColor 8%, transparent)',
                }}
              >
                {children}
              </code>
            )
          },
          blockquote: ({ children, node }) => {
            // eslint-disable-next-line react-hooks/rules-of-hooks
            const base = useBlockLineBase()
            return (
              <blockquote className="pl-4 border-l-4 border-gm-primary rounded-r-lg py-3 text-gm-text-secondary my-4" data-md-line={getNodeStartLine(node, base)} data-md-end-line={getNodeEndLine(node, base)}>
                {children}
              </blockquote>
            )
          },
          a: ({ href, children, node, ...props }) => {
            // eslint-disable-next-line react-hooks/rules-of-hooks
            const footnoteContext = useContext(FootnoteRenderContextProvider)
            const isHashLink = href?.startsWith('#')
            const isFootnoteBackref = 'data-footnote-backref' in props
            const isFootnoteReference = 'data-footnote-ref' in props
            const sourceOffset = node?.position?.start.offset
            const footnoteReference = isFootnoteReference && typeof sourceOffset === 'number'
              ? footnoteContext?.referencesByOffset.get(sourceOffset)
              : undefined
            const anchorId = footnoteContext && isFootnoteReference && footnoteReference
              ? `${footnoteContext.idPrefix}-ref-${footnoteReference.index}${footnoteContext.sectionReferences ? '-section' : ''}`
              : footnoteContext && (isFootnoteReference || isFootnoteBackref) && typeof props.id === 'string'
                ? `${footnoteContext.idPrefix}-${props.id}`
                : props.id
            const anchorHref = footnoteContext && isFootnoteBackref && href
              ? `#${footnoteContext.backrefTargets?.get(href) ?? `${footnoteContext.idPrefix}-${href.slice(1)}`}`
              : footnoteContext && isFootnoteReference && href?.startsWith('#')
                ? `#${footnoteContext.idPrefix}-${href.slice(1)}`
                : href
            // 背向跳转（backref→正文）由 handleAnchorClick 按全文引用顺序定位源码行。
            return (
              <a
                {...props}
                id={anchorId}
                href={anchorHref || undefined}
                className="text-gm-primary hover:underline font-bold transition-colors hover:text-gm-primary-hover"
                target={isHashLink || !href || isTauri() ? undefined : '_blank'}
                rel={isHashLink ? undefined : 'noopener noreferrer'}
                onClick={handleAnchorClick(isFootnoteBackref ? href : anchorHref, isFootnoteBackref, isFootnoteReference)}
                onAuxClick={(event) => { if (event.button === 1) handleAnchorClick(isFootnoteBackref ? href : anchorHref, isFootnoteBackref, isFootnoteReference)(event) }}
              >
                {footnoteReference ? footnoteReference.number : isFootnoteBackref ? (children && String(children).trim() ? children : '↩ 返回正文') : children}
              </a>
            )
          },
          ul: ({ children }) => (
            <ul className="my-3 pl-6 space-y-1 list-disc">{children}</ul>
          ),
          ol: ({ children, start }) => (
            <ol start={start} className="my-3 pl-6 space-y-1 list-decimal">{children}</ol>
          ),
          li: ({ children, node, ...liProps }) => {
            // eslint-disable-next-line react-hooks/rules-of-hooks
            const base = useBlockLineBase()
            const localLine = node?.position?.start?.line
            const line = typeof localLine === 'number' ? localLine + base : undefined
            // eslint-disable-next-line react-hooks/rules-of-hooks
            const footnoteContext = useContext(FootnoteRenderContextProvider)
            const id = footnoteContext && typeof liProps.id === 'string' && liProps.id.startsWith('user-content-fn-')
              ? `${footnoteContext.idPrefix}-${liProps.id}`
              : liProps.id
            const footnoteNumber = typeof liProps.id === 'string'
              ? footnoteContext?.definitionNumbers?.get(liProps.id)
              : undefined
            return (
              <li data-md-line={line} {...liProps} id={id} value={footnoteNumber}>
                {children}
              </li>
            )
          },
          hr: ({ node }) => {
            // eslint-disable-next-line react-hooks/rules-of-hooks
            const base = useBlockLineBase()
            return <hr className="my-6 border-gm-border" data-md-line={getNodeStartLine(node, base)} />
          },
          table: ({ children, node, ...props }) => {
            // eslint-disable-next-line react-hooks/rules-of-hooks
            const base = useBlockLineBase()
            return (
              <div className="my-4 overflow-x-auto rounded-xl border border-gm-border" data-md-line={getNodeStartLine(node, base)}>
                <table {...props} className="w-full border-collapse">
                  {children}
                </table>
              </div>
            )
          },
          thead: ({ children }) => (
            <thead className="bg-gm-surface-elevated">{children}</thead>
          ),
          th: ({ children, node: _node, style: _style, ...props }) => (
            <th {...props} className={`px-4 py-2.5 font-bold text-gm-text border-b border-gm-border${props.align ? '' : ' text-left'}`}>
              {children}
            </th>
          ),
          td: ({ children, node: _node, style: _style, ...props }) => (
            <td {...props} className="px-4 py-2 border-b border-gm-border-subtle">
              {children}
            </td>
          ),
          svg: ({ node: _node, className, ...props }) => (
            <svg {...props} className={['gm-markdown-embedded-svg', className].filter(Boolean).join(' ')} />
          ),
          img: ({ src, alt, title, width, height, node }) => {
            // eslint-disable-next-line react-hooks/rules-of-hooks
            const base = useBlockLineBase()
            return (
              <MarkdownImage
                src={src}
                alt={alt}
                title={title}
                width={width}
                height={height}
                filePath={filePath}
                line={getNodeStartLine(node, base)}
                onZoom={setZoomImage}
              />
            )
          },
          del: ({ children }) => (
            <del className="text-gm-text-tertiary line-through">{children}</del>
          ),
          input: ({ checked, node: _node, ...props }) => {
            // 只处理task list的checkbox
            if (props.type !== 'checkbox') {
              return <input {...props} />
            }
            const isChecked = Boolean(checked)
            return (
              <input
                type="checkbox"
                checked={isChecked}
                readOnly={!onTaskToggle}
                disabled={!onTaskToggle}
                onChange={(e) => {
                  e.stopPropagation()
                  if (!onTaskToggle) return
                  // input 节点的 position 在 HAST 中是 undefined，从父级 li 的 data-md-line 获取行号
                  const li = e.currentTarget.closest('[data-md-line]')
                  const lineStr = li?.getAttribute('data-md-line')
                  const line = lineStr ? Number(lineStr) : undefined
                  if (typeof line === 'number' && !Number.isNaN(line)) {
                    onTaskToggle(line, !isChecked)
                  }
                }}
                className={`mr-2 accent-gm-primary ${onTaskToggle ? 'cursor-pointer select-none' : ''}`}
                style={onTaskToggle ? { cursor: 'pointer' } : undefined}
              />
            )
          },
        }
  }, [cancelProgrammaticScroll, filePath, fontSize, footnoteReferences, model, onHeadingClick, onTaskToggle, scrollToLineInternal])

  return (
    <div
      ref={rootRef}
      tabIndex={-1}
      data-md-render-mode={requiresWholeDocumentRender ? 'whole' : 'virtual'}
      className="prose gm-markdown-preview max-w-none min-w-0 text-gm-text"
      style={{ fontSize: `${fontSize}px`, lineHeight, position: 'relative' }}
      onPointerDownCapture={handlePointerDownCapture}
      onPointerMoveCapture={handlePointerMoveCapture}
      onPointerUpCapture={handlePointerUpCapture}
      onClickCapture={handleClickCapture}
      onWheelCapture={handleWheelCapture}
    >
      {requiresWholeDocumentRender ? (
          <StableMarkdownContent
            baseLine={0}
            markdown={normalizedContent}
            footnoteRenderContext={wholeDocumentFootnoteRenderContext}
            readingMarkRanges={readingMarkHitRanges}
          skipHtml={skipHtml || (hasEmbeddedHtml && !htmlRehypePlugins)}
          rehypePlugins={wholeDocumentRehypePlugins}
          components={components}
        />
      ) : (
        <div style={{ position: 'relative', height: visible.totalHeight, minHeight: visible.totalHeight > 0 ? undefined : '100%' }}>
          {model.blocks.slice(visible.startIndex, visible.endIndex).map((block, index) => {
            const globalIndex = visible.startIndex + index
            if (block.type === 'footnoteDefinition') return null
            const blockReferences = footnoteReferencesByBlock.get(block.blockId) ?? []
            const referencesByOffset = new Map(blockReferences.map((reference) => [reference.startOffset - block.normalizedStartOffset, reference]))
            const footnoteDefinitions = (block.footnoteDefinitionIdentifiers ?? [])
              .map((identifier) => footnoteDefinitionsByIdentifier.get(identifier))
              .filter((definition): definition is NonNullable<typeof definition> => Boolean(definition))
            const footnoteDefinitionSource = footnoteDefinitions.map((definition) => definition.rawSource).join('\n\n')
            const blockMarkdown = normalizedContent.slice(block.normalizedStartOffset, block.normalizedEndOffset)
            const isCode = block.type === 'code' || block.type === 'mermaid' || block.type === 'echarts'
            // Code blocks cannot use link definitions, and an open fence would consume them.
            const markdown = isCode
              ? blockMarkdown
              : [blockMarkdown, referenceDefinitionSource, footnoteDefinitionSource].filter(Boolean).join('\n\n')
            return (
              <StableMarkdownBlock
                key={block.blockId}
                block={block}
                globalIndex={globalIndex}
                top={visible.blockTops[globalIndex]}
                onElement={setBlockElement}
                readingMarkRanges={readingMarkHitRangesByBlock.get(block.blockId)}
                baseLine={block.startLine - 1}
                renderFootnoteSection={false}
                footnoteRenderContext={blockReferences.length ? { idPrefix: footnoteIdPrefix, referencesByOffset, sectionReferences: false } : undefined}
                markdown={markdown}
                skipHtml={skipHtml || (hasEmbeddedHtml && !htmlRehypePlugins)}
                rehypePlugins={rehypePlugins}
                components={components}
              />
            )
          })}
        </div>
      )}
      {!requiresWholeDocumentRender && standaloneFootnoteMarkdown && (
        <div className="gm-footnote-section" data-md-footnote-section>
          <StableMarkdownContent
            baseLine={-model.rawContent.length - 2}
            renderFootnoteSection={true}
            footnoteRenderContext={standaloneFootnoteRenderContext}
            markdown={standaloneFootnoteMarkdown}
            skipHtml={skipHtml || (hasEmbeddedHtml && !htmlRehypePlugins)}
            rehypePlugins={footnoteRehypePlugins}
            components={components}
          />
        </div>
      )}
      {pendingSelectionUi && filePath && onCreateReadingMark && (
        <ReadingMarkToolbarShell
          anchor={pendingSelectionUi.anchorRect}
          variant="create"
          mode={pendingSelectionUi.mode}
          expanded={pendingSelectionUi.expanded}
          layoutDeleteConfirm={Boolean(pendingSelectionUi.conflict && pendingSelectionUi.expanded)}
          className={pendingSelectionUi.conflict ? 'is-conflict' : undefined}
          expandOnHover
          onExpandedChange={(expanded) => updatePendingSelection((state) => ({ ...state, expanded }))}
          onReducedMotionChange={(reducedMotion) => { readingMarkReducedMotionRef.current = reducedMotion }}
          renderContent={({ textContentMotion, colorContentMotion, triggerMotion, actionsMotion }) => pendingSelectionUi.conflict ? (
            <motion.div
              className="gm-reading-mark-toolbar-view"
              {...colorContentMotion}
            >
              <motion.button
                type="button"
                className="gm-reading-mark-toolbar-trigger"
                {...triggerMotion}
                style={{ color: 'var(--gm-primary)' }}
                title="添加批注"
                aria-label="添加批注"
                aria-expanded={pendingSelectionUi.expanded}
                aria-hidden={pendingSelectionUi.expanded}
                tabIndex={pendingSelectionUi.expanded ? -1 : 0}
                onClick={() => updatePendingSelection((state) => ({ ...state, expanded: !state.expanded }))}
              >
                <Highlighter aria-hidden="true" size={16} strokeWidth={2} />
              </motion.button>
              <motion.div className={`gm-reading-mark-toolbar-actions ${pendingSelectionUi.expanded ? 'is-expanded' : ''} is-conflict`} {...actionsMotion} aria-hidden={!pendingSelectionUi.expanded}>
                <div className="gm-reading-mark-conflict" role="alert">
                  <span>与已有标记重叠</span>
                  <button
                    type="button"
                    style={{ color: 'var(--gm-primary)' }}
                    tabIndex={pendingSelectionUi.expanded ? 0 : -1}
                    onClick={() => {
                      const conflict = pendingSelectionUi.conflict
                      if (!conflict) return
                      pendingSelectionRef.current = null
                      setPendingSelectionUi(null)
                      applySelection(null)
                      annotationOverlayRef?.current?.open(conflict.mark, pendingSelectionUi.anchorRect)
                    }}
                  >
                    查看已有标记
                  </button>
                </div>
              </motion.div>
            </motion.div>
          ) : (
            <ReadingMarkToolbarContent
              variant="create"
              mode={pendingSelectionUi.mode}
              expanded={pendingSelectionUi.expanded}
              color={pendingSelectionUi.color}
              textDraft={pendingSelectionUi.textDraft}
              saving={pendingSelectionUi.creatingText || pendingSelectionUi.savingText}
              deleteConfirm={false}
              hasNote={false}
              textInputRef={textInputRef}
              colorActionRef={colorActionRef}
              textContentMotion={textContentMotion}
              colorContentMotion={colorContentMotion}
              triggerMotion={triggerMotion}
              actionsMotion={actionsMotion}
              onTriggerClick={() => updatePendingSelection((state) => ({ ...state, expanded: !state.expanded }))}
              onEnterText={enterTextMode}
              onReturnToColors={returnToColorMode}
              onSubmitText={() => void submitText()}
              onTextChange={(value) => updatePendingSelection((state) => ({ ...state, textDraft: value }))}
              onSelectColor={(color) => {
                if (pendingSelectionRef.current?.mode === 'text') {
                  updatePendingSelection((state) => ({ ...state, color }))
                } else {
                  void createMarkFromSelection(color)
                }
              }}
              onDelete={() => undefined}
              onConfirmDelete={() => undefined}
              onCancelDelete={() => undefined}
            />
          )}
        />
      )}
      {activeEdit && overlayRect && (
        <div
          ref={overlayRef}
          className="gm-inline-edit-overlay"
          style={{
            position: 'absolute',
            top: overlayRect.top,
            left: overlayRect.left,
            width: overlayRect.width,
            zIndex: 10,
          }}
        >
          <Suspense fallback={<InlineMarkdownEditorSuspenseFallback />}>
            <LazyInlineMarkdownBlockEditor
              block={activeEdit.block}
              initialCursor={activeEdit.initialCursor}
              fontSize={fontSize}
              lineHeight={lineHeight}
              fontFamily={fontFamily}
              wordWrap={wordWrap}
              conflict={activeEdit.conflict}
              onDraftChange={(draft) => { draftRef.current = draft }}
              onSubmit={(draft) => {
                draftRef.current = draft
                return submitActiveEdit()
              }}
              onCopyDraft={(draft) => void navigator.clipboard.writeText(draft)}
            />
          </Suspense>
        </div>
      )}
      <AnimatePresence>
      {zoomImage && (
        <ImageZoom key="image-zoom" image={zoomImage} onClose={() => setZoomImage(null)} reducedMotion={!!reducedMotion} />
      )}
      </AnimatePresence>
    </div>
  )
}))

function ImageZoom({ image, onClose, reducedMotion }: {
  image: ZoomImage
  onClose: () => void
  reducedMotion: boolean
}) {
  const [scale, setScale] = useState(1)
  const targetScale = useRef(1)
  const overlayRef = useRef<HTMLDivElement>(null)
  const imageRef = useRef<HTMLImageElement>(null)
  const [svgRatio, setSvgRatio] = useState(() => image.fitSvg && image.origin
    ? image.origin.naturalWidth / image.origin.naturalHeight
    : undefined)
  const imageScale = useMotionValue(1)
  const x = useMotionValue(0)
  const y = useMotionValue(0)
  const changeScale = useCallback((factor: number, point?: { x: number; y: number }) => {
    const next = Math.min(4, Math.max(0.5, targetScale.current * factor))
    if (next === targetScale.current) return
    targetScale.current = next
    setScale(next)
    const transition = reducedMotion ? { duration: 0 } : { type: 'spring' as const, stiffness: 300, damping: 32 }
    const rect = imageRef.current?.getBoundingClientRect()
    // A pointer over the rendered image is the only place that expresses "zoom around
    // this pixel". Compensating around a backdrop point (or the toolbar / close button,
    // which are overlay children too) drags the image off-center, so those wheel events
    // use the same center-based path as the zoom buttons below.
    const anchored = Boolean(point && rect
      && point.x >= rect.left && point.x <= rect.right
      && point.y >= rect.top && point.y <= rect.bottom)
    if (anchored && point && rect) {
      const ratio = next / imageScale.get()
      animate(x, x.get() + (point.x - (rect.left + rect.width / 2)) * (1 - ratio), transition)
      animate(y, y.get() + (point.y - (rect.top + rect.height / 2)) * (1 - ratio), transition)
    }
    animate(imageScale, next, transition)
  }, [imageScale, reducedMotion, x, y])

  useEffect(() => {
    const overlay = overlayRef.current
    if (!overlay) return
    const onWheel = (event: WheelEvent) => {
      event.preventDefault()
      changeScale(Math.exp(-event.deltaY * 0.002), { x: event.clientX, y: event.clientY })
    }
    overlay.addEventListener('wheel', onWheel, { passive: false })
    return () => overlay.removeEventListener('wheel', onWheel)
  }, [changeScale])

  return (
    <motion.div
      ref={overlayRef}
      className="fixed inset-0 z-50 flex items-center justify-center overflow-hidden bg-black/70 p-8"
      initial={{ opacity: reducedMotion ? 1 : 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: reducedMotion ? 1 : 0 }}
      transition={reducedMotion ? { duration: 0 } : { duration: 0.2 }}
      onClick={onClose}
    >
      <button type="button" className="absolute right-5 top-5 z-10 flex h-9 w-9 items-center justify-center rounded-full bg-gm-surface text-gm-text shadow-lg" onClick={onClose} aria-label="关闭图片" title="关闭">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M18 6L6 18M6 6l12 12" /></svg>
      </button>
      <motion.div
        className="flex max-h-full max-w-full items-center justify-center"
        initial={reducedMotion ? false : getImageZoomOrigin(image.origin, svgRatio)}
        animate={{ x: 0, y: 0, scaleX: 1, scaleY: 1 }}
        exit={reducedMotion ? {} : getImageZoomOrigin(image.origin, svgRatio)}
        transition={reducedMotion ? { duration: 0 } : MORPHING_MOTION_TOKENS.surface}
        onClick={(event) => event.stopPropagation()}
      >
        <motion.img
          ref={imageRef} src={image.src} alt={image.alt} referrerPolicy="no-referrer" loading="lazy" decoding="async"
          className="max-h-[calc(100vh-64px)] max-w-[calc(100vw-64px)] rounded-xl bg-gm-surface object-contain shadow-2xl"
          onLoad={({ currentTarget: img }) => {
            // Percentage-sized SVGs can collapse inside the zoom dialog's flex wrapper.
            if (!img.offsetWidth && img.naturalWidth && img.naturalHeight && /\.svg(?:[?#]|$)/i.test(image.src)) {
              setSvgRatio(img.naturalWidth / img.naturalHeight)
            }
          }}
          drag={scale > 1} dragMomentum={false}
          style={{
            x, y, scale: imageScale, cursor: scale > 1 ? 'grab' : 'default',
            width: svgRatio ? `min(100vw - 64px, (100vh - 64px) * ${svgRatio})` : undefined,
          }}
        />
      </motion.div>
      <div className="absolute bottom-5 z-10 flex items-center gap-2 rounded-full bg-gm-surface px-3 py-2 text-gm-text shadow-lg" onClick={(event) => event.stopPropagation()}>
        <button type="button" className="flex h-8 w-8 items-center justify-center rounded-full p-0 leading-none" onClick={() => changeScale(1 / 1.25)} disabled={scale <= 0.5} aria-label="缩小图片">−</button>
        <span className="min-w-12 text-center text-sm" aria-live="polite">{Math.round(scale * 100)}%</span>
        <button type="button" className="flex h-8 w-8 items-center justify-center rounded-full p-0 leading-none" onClick={() => changeScale(1.25)} disabled={scale >= 4} aria-label="放大图片">+</button>
      </div>
    </motion.div>
  )
}

function getImageZoomOrigin(origin: ZoomImage['origin'], svgRatio?: number) {
  if (!origin || !origin.width || !origin.height) return { x: 0, y: 0, scaleX: 1, scaleY: 1 }
  // Match the dialog layout from the first frame, including SVGs without intrinsic dimensions.
  const scale = Math.min(svgRatio ? Infinity : 1, (window.innerWidth - 64) / origin.naturalWidth, (window.innerHeight - 64) / origin.naturalHeight)
  const width = origin.naturalWidth * scale
  const height = origin.naturalHeight * scale
  return {
    x: origin.left + origin.width / 2 - window.innerWidth / 2,
    y: origin.top + origin.height / 2 - window.innerHeight / 2,
    scaleX: origin.width / width,
    scaleY: origin.height / height,
  }
}

function handleHeadingClick(line: number | undefined, onHeadingClick?: (line: number) => void) {
  if (!onHeadingClick || typeof line !== 'number') return
  onHeadingClick(line)
}

function estimatePreviewBlockHeight(block: PreviewBlock, fontSize: number, lineHeight: number): number {
  if (block.type === 'footnoteDefinition') return 0
  const baseLinePx = fontSize * lineHeight
  const lines = Math.max(1, block.endLine - block.startLine + 1)
  switch (block.type) {
    case 'frontmatter':
      return Math.max(48, lines * baseLinePx * 1.15 + 12)
    case 'thematicBreak':
      return 32
    case 'heading': {
      const level = block.heading?.level ?? 2
      const multiplier = level === 1 ? 2 : level === 2 ? 1.6 : level === 3 ? 1.35 : 1.2
      return Math.ceil(baseLinePx * multiplier * 1.4)
    }
    case 'code':
    case 'mermaid': {
      const codeLines = block.codeMeta?.lines ?? lines
      return Math.max(40, codeLines * fontSize * 1.25 + 36)
    }
    case 'echarts':
      return 392
    case 'table': {
      const rows = block.tableMeta?.rows ?? lines
      return Math.max(48, rows * (baseLinePx + 8) + 32)
    }
    case 'list': {
      const items = block.listItemCount ?? Math.max(1, Math.ceil(lines / 2))
      return Math.max(24, items * baseLinePx * 1.2)
    }
    case 'image':
      return 220
    case 'math':
      return Math.max(48, lines * baseLinePx * 1.3 + 24)
    case 'html':
      return Math.max(32, lines * baseLinePx * 1.5)
    case 'definition':
      return Math.max(24, lines * baseLinePx * 1.1 + 8)
    case 'blockquote':
    case 'paragraph':
    case 'unknown':
    default:
      return Math.max(20, lines * baseLinePx * 1.15 + 12)
  }
}

function resolveInitialPreviewScrollTop(
  model: MarkdownPreviewModel,
  scrollTop: number | undefined,
  topLine: number | undefined,
  fontSize: number,
  lineHeight: number,
): number {
  if (typeof scrollTop === 'number' && Number.isFinite(scrollTop)) return Math.max(0, scrollTop)
  if (!Number.isInteger(topLine) || (topLine as number) < 1) return 0
  const estimatedTop = getEstimatedPreviewTopForLine(
    model,
    topLine as number,
    (block) => estimatePreviewBlockHeight(block, fontSize, lineHeight),
    new Map(),
  )
  return Math.max(0, (estimatedTop ?? 0) - 32)
}

function getMountedPreviewLineForTop(
  model: ReturnType<typeof createMarkdownPreviewModel>,
  root: HTMLElement | null,
  container: HTMLElement,
  top: number,
): number | undefined {
  if (!root) return undefined
  const targetViewportTop = container.getBoundingClientRect().top + top - container.scrollTop
  for (const element of root.querySelectorAll<HTMLElement>('[data-md-block-index]')) {
    const index = Number(element.dataset.mdBlockIndex)
    if (!Number.isInteger(index)) continue
    const block = model.blocks[index]
    if (!block) continue
    const rect = element.getBoundingClientRect()
    if (rect.height <= 0) continue
    if (targetViewportTop >= rect.bottom - 1) continue
    if (targetViewportTop <= rect.top) return block.startLine
    if (block.endLine <= block.startLine) return block.startLine
    const progress = Math.max(0, Math.min(1, (targetViewportTop - rect.top) / rect.height))
    return Math.round(block.startLine + (block.endLine - block.startLine) * progress)
  }
  return undefined
}

function getInlineEditTop(element: HTMLElement, root: HTMLElement, block: PreviewBlock): number {
  const textTop = getMountedSourceRangeTop(element, root, block.startOffset, block.endOffset)
  if (textTop !== undefined) return textTop - root.scrollTop
  const contentRect = (element.firstElementChild ?? element).getBoundingClientRect()
  return contentRect.top - root.getBoundingClientRect().top
}

function getMountedSourceRangeTop(
  element: HTMLElement,
  container: HTMLElement,
  from: number,
  to: number,
): number | undefined {
  const ranges = buildDomRangesForSourceRange(element, from, to)
  for (const range of ranges) {
    const rangeWithGeometry = range as globalThis.Range & {
      getClientRects?: () => DOMRectList
      getBoundingClientRect?: () => DOMRect
    }
    const rects = rangeWithGeometry.getClientRects?.() ?? []
    const rect = rects.length > 0 ? rects[0] : rangeWithGeometry.getBoundingClientRect?.()
    if (!rect) continue
    if (rect.width <= 0 && rect.height <= 0) continue
    return rect.top - container.getBoundingClientRect().top + container.scrollTop
  }
  return undefined
}

type CodeTextNode = { type: string; value?: string; children?: CodeTextNode[] }

function getCodeNodeText(node: CodeTextNode): string {
  if (node.type === 'text') return node.value ?? ''
  return node.children?.map(getCodeNodeText).join('') ?? ''
}

function CodeBlock({
  code,
  language,
  fontSize,
  startLine,
  endLine,
  children,
}: {
  code: string
  language?: string
  fontSize: number
  startLine?: number
  endLine?: number
  children: React.ReactNode
}) {
  const [copied, setCopied] = useState(false)

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(code)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1200)
    } catch {
      setCopied(false)
    }
  }

  const plainText = /^(?:text|plaintext)$/i.test(language ?? '')
  const copyButton = (
    <button
      type="button"
      onClick={() => void handleCopy()}
      className={`flex items-center justify-center border-0 bg-transparent text-micro shadow-none transition-opacity hover:text-gm-primary opacity-0 group-hover:opacity-100 focus-visible:opacity-100 ${plainText
        ? 'mt-1 mr-1 h-10 w-10 shrink-0 text-gm-text-secondary'
        : 'h-6 min-w-6 px-1.5 text-gm-text-tertiary'}`}
      title={language ? `复制 ${language} 代码` : '复制代码'}
    >
      {copied ? '已复制' : (
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
          <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
          <path d="M5 15H4a2 2 0 01-2-2V4a2 2 0 012-2h9a2 2 0 012 2v1" />
        </svg>
      )}
    </button>
  )

  return (
    <div
      className="group gm-code-block relative my-4 rounded-lg border border-gm-border overflow-hidden"
      data-md-line={startLine}
      data-md-end-line={endLine}
      style={plainText ? { display: 'flex', flexDirection: 'row-reverse' } : undefined}
    >
      {/* Keep the plain-text action first in the tab order, outside the horizontal scroller. */}
      {plainText ? copyButton : language ? (
        <div className="flex items-center justify-between border-b border-gm-border px-4 py-1.5 text-micro text-gm-text-secondary font-mono">
          <span>{language}</span>
          {copyButton}
        </div>
      ) : (
        <div className="absolute right-3 top-1 z-10">{copyButton}</div>
      )}
      <div className={plainText ? 'min-w-0 flex-1' : undefined} style={{ fontSize }}>
        {children}
      </div>
    </div>
  )
}

function getText(node: React.ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(getText).join('')
  if (isValidElement<{ children?: React.ReactNode }>(node)) return getText(node.props.children)
  return ''
}

function getNodeStartLine(node: unknown, base = 0): number | undefined {
  return getNodeLine(node, 'start', base)
}

function getNodeEndLine(node: unknown, base = 0): number | undefined {
  return getNodeLine(node, 'end', base)
}

function getNodeLine(node: unknown, edge: 'start' | 'end', base = 0): number | undefined {
  if (!node || typeof node !== 'object') return undefined
  const position = (node as { position?: { start?: { line?: unknown }; end?: { line?: unknown } } }).position
  const line = position?.[edge]?.line
  return typeof line === 'number' && Number.isFinite(line) ? line + base : undefined
}

interface HastNode {
  type: string
  tagName?: string
  properties?: Record<string, unknown>
  children?: HastNode[]
  position?: {
    start?: { line?: number }
    end?: { line?: number }
  }
}

function createMarkdownBlockWrapperPlugin(blocks: PreviewBlock[]) {
  return () => (tree: HastNode) => {
    if (!tree.children) return
    const output: HastNode[] = []
    let currentIndex: number | null = null
    let currentChildren: HastNode[] = []
    let blockCursor = 0

    const flush = () => {
      if (currentIndex === null || currentChildren.length === 0) return
      const block = blocks[currentIndex]
      output.push({
        type: 'element',
        tagName: 'div',
        properties: {
          className: ['gm-markdown-block'],
          dataMdBlockIndex: currentIndex,
          dataMdBlockKey: block.blockId,
          dataMdBlockType: block.type,
          dataMdLine: block.startLine,
          dataMdEndLine: block.endLine,
        },
        children: currentChildren,
      })
      currentIndex = null
      currentChildren = []
    }

    for (const child of tree.children) {
      const startLine = child.position?.start?.line
      const endLine = child.position?.end?.line
      while (
        typeof startLine === 'number'
        && blockCursor < blocks.length
        && blocks[blockCursor].endLine < startLine
      ) blockCursor += 1
      const candidate = blocks[blockCursor]
      const index = candidate
        && typeof startLine === 'number'
        && typeof endLine === 'number'
        && startLine >= candidate.startLine
        && endLine <= candidate.endLine
        ? blockCursor
        : null
      if (index === null) {
        if (currentIndex !== null && typeof startLine !== 'number' && typeof endLine !== 'number') {
          currentChildren.push(child)
          continue
        }
        flush()
        output.push(child)
        continue
      }
      if (currentIndex !== null && currentIndex !== index) flush()
      currentIndex = index
      currentChildren.push(child)
    }
    flush()
    tree.children = output
  }
}

function getBlockOffsetForLine(block: PreviewBlock, clickedLine: number): number {
  if (clickedLine < block.startLine || clickedLine > block.endLine) return block.rawSource.length
  const localLine = clickedLine - block.startLine
  let offset = 0
  for (let index = 0; index < localLine; index += 1) {
    const match = /\r\n|\r|\n/.exec(block.rawSource.slice(offset))
    if (!match) return block.rawSource.length
    offset += match.index + match[0].length
  }
  return offset
}

function resolveMermaidColor(value: string): string {
  if (!value.includes('(') || typeof document === 'undefined') return value

  const probe = document.createElement('span')
  probe.style.color = value
  if (!probe.style.color) return value
  document.body.appendChild(probe)
  const resolved = getComputedStyle(probe).color.trim()
  probe.remove()

  const srgb = resolved.match(/^color\(srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+))?\)$/i)
  if (srgb) {
    const [, red, green, blue, alpha] = srgb
    const channels = [red, green, blue].map((channel) => Math.round(Number(channel) * 255))
    return alpha === undefined
      ? `rgb(${channels.join(', ')})`
      : `rgba(${channels.join(', ')}, ${alpha})`
  }
  return resolved || value
}

function MermaidBlock({ code, startLine, endLine }: { code: string; startLine?: number; endLine?: number }) {
  const [svg, setSvg] = useState('')
  const [error, setError] = useState<string | null>(null)
  const themeId = useSettingsStore((state) => state.appearance.themeId)

  useEffect(() => {
    let cancelled = false
    async function render() {
      const diagnosticStartedAt = performance.now()
      try {
        const mermaid = (await import('mermaid')).default
        const styles = getComputedStyle(document.documentElement)
        const token = (name: string) => resolveMermaidColor(styles.getPropertyValue(name).trim())
        mermaid.initialize({
          startOnLoad: false,
          theme: 'base',
          securityLevel: 'strict',
          themeVariables: {
            background: token('--gm-surface'),
            primaryColor: token('--gm-surface-overlay'),
            primaryTextColor: token('--gm-text'),
            primaryBorderColor: token('--gm-border-hover'),
            secondaryColor: token('--gm-primary-subtle'),
            secondaryTextColor: token('--gm-text'),
            secondaryBorderColor: token('--gm-primary'),
            tertiaryColor: token('--gm-surface-elevated'),
            tertiaryTextColor: token('--gm-text'),
            tertiaryBorderColor: token('--gm-border'),
            lineColor: token('--gm-text-secondary'),
            textColor: token('--gm-text'),
            edgeLabelBackground: token('--gm-surface'),
          },
        })
        const id = `mermaid-${Date.now()}-${Math.random().toString(36).slice(2)}`
        const result = await mermaid.render(id, code)
        if (!cancelled) {
          setSvg(result.svg)
          setError(null)
          const durationMs = performance.now() - diagnosticStartedAt
          if (durationMs >= 500) void import('@/services/productionDiagnostics').then(({ recordDiagnostic }) =>
            recordDiagnostic('markdown.render_slow', 'slow', durationMs)).catch(() => undefined)
        }
      } catch (err) {
        if (!cancelled) {
          void import('@/services/productionDiagnostics').then(({ recordDiagnostic }) =>
            recordDiagnostic('markdown.render_failed', 'error', performance.now() - diagnosticStartedAt)).catch(() => undefined)
          setSvg('')
          setError(err instanceof Error ? err.message : String(err))
        }
      }
    }
    render()
    return () => { cancelled = true }
  }, [code, themeId])

  if (error) {
    return (
      <div className="my-4 rounded-xl border border-gm-error/30 bg-gm-error/5 p-3" data-md-line={startLine} data-md-end-line={endLine}>
        <div className="mb-2 text-caption font-bold text-gm-error">Mermaid 渲染失败</div>
        <pre className="overflow-x-auto text-gm-text-secondary" style={{ fontSize: '0.85em' }}>{code}</pre>
      </div>
    )
  }

  return (
    <div className="my-4 overflow-x-auto rounded-xl border border-gm-border bg-gm-surface-elevated p-4" data-md-line={startLine} data-md-end-line={endLine}>
      {svg ? (
        <div className="mermaid-diagram" dangerouslySetInnerHTML={{ __html: svg }} />
      ) : (
        <div className="text-caption text-gm-text-tertiary">正在渲染 Mermaid...</div>
      )}
    </div>
  )
}
