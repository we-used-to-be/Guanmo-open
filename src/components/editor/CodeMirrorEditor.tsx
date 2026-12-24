import { useEffect, useLayoutEffect, useRef, useMemo } from 'react'
import { isTauri } from '@/hooks/useTauri'
import { startEditorDrag } from './editorDrag'
import { Annotation, EditorState, type Text, EditorSelection } from '@codemirror/state'
import { EditorView, keymap, lineNumbers, highlightActiveLine, highlightActiveLineGutter } from '@codemirror/view'
import { defaultKeymap, history, historyKeymap, indentWithTab, undoDepth, redoDepth } from '@codemirror/commands'
import { markdown, markdownLanguage } from '@codemirror/lang-markdown'
import { highlightSelectionMatches } from '@codemirror/search'
import { syntaxHighlighting, defaultHighlightStyle, bracketMatching, indentUnit, HighlightStyle } from '@codemirror/language'
import {
  autocompletion,
  closeBrackets,
  closeBracketsKeymap,
  completionKeymap,
  closeCompletion,
} from '@codemirror/autocomplete'
import { tags } from '@lezer/highlight'
import { useEditorStore } from '@/stores/editorStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { setActiveEditorView } from '@/services/editorViewRef'
import { useEditorHistoryStore } from '@/stores/editorHistoryStore'
import { DeferredContentEmitter } from '@/services/editorInputBuffer'
import { editorCodeLanguages } from '@/services/editorCodeLanguages'
import { markdownCompletionSource } from '@/services/markdownCompletion'
import { eventMarker } from '@/services/eventMarker'

const syncFromContentProp = Annotation.define<boolean>()

interface CodeMirrorEditorProps {
  content: string
  onChange: (content: string) => void
  onSave?: () => void
  onImageFiles?: (files: File[], insertAt?: number) => void
  viewRef?: React.MutableRefObject<EditorView | null>
  onViewChange?: (view: EditorView | null, documentKey?: string | null) => void
  documentKey?: string | null
  tabId?: string | null
  initialScrollTop?: number
  initialCursor?: number
  initialSelection?: { anchor: number; head: number }
  initialRanges?: Array<{ anchor: number; head: number }>
  initialMainIndex?: number
  onBeforeDestroy?: (documentKey: string | null | undefined, view: EditorView) => void
  resource?: 'editor'
}

export function buildMarkdownEditorTheme(fontSize: number, lineHeight: number, fontFamily: string) {
  return EditorView.theme({
    '&': {
      backgroundColor: 'var(--gm-editor-bg)',
      color: 'var(--gm-text)',
      fontSize: `${fontSize}px`,
      height: '100%',
    },
    '.cm-content': {
      fontFamily,
      lineHeight: String(lineHeight),
      padding: '12px 0',
      caretColor: 'var(--gm-primary)',
    },
    '.cm-cursor, .cm-dropCursor': {
      borderLeftColor: 'var(--gm-primary)',
      borderLeftWidth: '2px',
    },
    '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, ::selection': {
      backgroundColor: 'var(--gm-editor-selection) !important',
    },
    '.cm-activeLine': {
      backgroundColor: 'var(--gm-editor-line-highlight)',
    },
    '.cm-gutters': {
      backgroundColor: 'var(--gm-canvas)',
      color: 'var(--gm-text-tertiary)',
      border: 'none',
      borderRight: '1px solid var(--gm-border)',
      // Limit gutter width to avoid excessive padding when line numbers or fold gutters grow.
      // CodeMirror measures the actual gutter width and we expose it as --gm-cm-gutter-width;
      // this CSS ensures the visual gutter cannot become unusually wide.
      minWidth: '44px',
      maxWidth: '88px',
    },
    '.cm-activeLineGutter': {
      backgroundColor: 'transparent',
      color: 'var(--gm-text)',
    },
    '.cm-foldGutter': {
      color: 'var(--gm-text-tertiary)',
    },
    '.cm-header': {
      color: 'var(--gm-editor-heading)',
      fontWeight: '700',
    },
    '.cm-header-1': { fontSize: '1.4em' },
    '.cm-header-2': { fontSize: '1.25em' },
    '.cm-header-3': { fontSize: '1.15em' },
    '.cm-emphasis': { fontStyle: 'italic', color: 'var(--gm-text)' },
    '.cm-strong': { fontWeight: '700', color: 'var(--gm-editor-heading)' },
    '.cm-strikethrough': { textDecoration: 'line-through', color: 'var(--gm-text-secondary)' },
    '.cm-url': { color: 'var(--gm-editor-link)', textDecoration: 'underline' },
    '.cm-link': { color: 'var(--gm-editor-link)' },
    '.cm-quote': { color: 'var(--gm-editor-quote)', fontStyle: 'italic' },
    '.cm-list': { color: 'var(--gm-editor-list)', fontWeight: '600' },
    '.cm-hr': { color: 'var(--gm-border)' },
    '.cm-inline-code': {
      backgroundColor: 'var(--gm-surface-elevated)',
      color: 'var(--gm-editor-code)',
      padding: '1px 6px',
      borderRadius: '12px',
      fontSize: '0.9em',
    },
    '.cm-codeblock': { backgroundColor: 'var(--gm-code-bg)', color: 'var(--gm-code-text)' },
    '.cm-tooltip': {
      backgroundColor: 'var(--gm-surface)',
      border: '1px solid var(--gm-border)',
      borderRadius: '16px',
      boxShadow: '0 4px 12px color-mix(in srgb, var(--gm-text) 10%, transparent)',
    },
    '.cm-tooltip.cm-tooltip-autocomplete': {
      fontFamily: 'var(--gm-font-family)',
      fontSize: '13px',
      borderRadius: '12px',
      padding: '4px',
      boxShadow: 'var(--gm-tooltip-shadow, 0 8px 24px rgba(0, 0, 0, 0.16))',
      '& > ul': {
        fontFamily: 'inherit',
        minWidth: '260px',
        maxWidth: 'min(400px, 90vw)',
        maxHeight: '240px',
        padding: '0',
        scrollbarWidth: 'thin',
        scrollbarColor: 'var(--gm-border-hover) transparent',
      },
      '& > ul::-webkit-scrollbar': { width: '4px' },
      '& > ul::-webkit-scrollbar-thumb': { borderRadius: '4px', backgroundColor: 'var(--gm-border-hover)' },
      '& > ul::-webkit-scrollbar-button': { display: 'none' },
      '& > ul > li': {
        boxSizing: 'border-box',
        display: 'flex',
        alignItems: 'center',
        gap: '16px',
        minHeight: '32px',
        padding: '5px 10px',
        margin: '2px 0',
        borderRadius: '8px',
        lineHeight: '20px',
        color: 'var(--gm-text)',
      },
      '& > ul > li:hover': { backgroundColor: 'var(--gm-surface-hover)' },
      '& > ul > li[aria-selected]': { backgroundColor: 'var(--gm-primary-subtle)', color: 'var(--gm-text)' },
      '& .cm-completionLabel': {
        flex: '1', minWidth: '0', overflow: 'hidden', textOverflow: 'ellipsis', fontWeight: '500',
      },
      '& .cm-completionMatchedText': { textDecoration: 'none', color: 'var(--gm-primary)', fontWeight: '700' },
      '& .cm-completionDetail': {
        flexShrink: '0',
        maxWidth: '140px',
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        marginLeft: '0',
        padding: '1px 6px',
        border: '1px solid var(--gm-border-subtle)',
        borderRadius: '6px',
        backgroundColor: 'var(--gm-surface-elevated)',
        color: 'var(--gm-text-secondary)',
        fontFamily: '"Cascadia Code", "JetBrains Mono", monospace',
        fontSize: '11px',
        fontStyle: 'normal',
        lineHeight: '18px',
      },
      '& .cm-completionListIncompleteTop:before, & .cm-completionListIncompleteBottom:after': {
        fontSize: '10px', lineHeight: '12px', color: 'var(--gm-text-tertiary)',
      },
    },
    '.cm-panels': {
      backgroundColor: 'var(--gm-surface)',
      color: 'var(--gm-text)',
      borderTop: '1px solid var(--gm-border)',
    },
    '.cm-panel input': {
      backgroundColor: 'var(--gm-surface-elevated)',
      color: 'var(--gm-text)',
      border: '1px solid var(--gm-border)',
      borderRadius: '12px',
      padding: '4px 8px',
    },
    '.cm-searchMatch': { backgroundColor: 'color-mix(in srgb, var(--gm-warning) 20%, transparent)' },
    '.cm-searchMatch-selected': { backgroundColor: 'color-mix(in srgb, var(--gm-warning) 40%, transparent)' },
  })
}

export const markdownHighlightStyle = HighlightStyle.define([
  { tag: tags.heading, color: 'var(--gm-editor-heading)', fontWeight: '700' },
  { tag: tags.quote, color: 'var(--gm-editor-quote)', fontStyle: 'italic' },
  { tag: tags.monospace, color: 'var(--gm-editor-code)' },
  { tag: tags.link, color: 'var(--gm-editor-link)' },
  { tag: tags.url, color: 'var(--gm-editor-link)', textDecoration: 'underline' },
  { tag: tags.list, color: 'var(--gm-editor-list)', fontWeight: '600' },
  { tag: tags.strong, color: 'var(--gm-editor-heading)', fontWeight: '700' },
  { tag: tags.emphasis, fontStyle: 'italic' },
  { tag: tags.strikethrough, color: 'var(--gm-text-secondary)', textDecoration: 'line-through' },
  { tag: tags.processingInstruction, color: 'var(--gm-text-tertiary)' },
])

const saveKeymap = keymap.of([
  {
    key: 'Ctrl-s',
    run: () => {
      window.dispatchEvent(new CustomEvent('cm-save'))
      return true
    },
  },
])

export function CodeMirrorEditor({ content, onChange, onSave, onImageFiles, viewRef: externalViewRef, onViewChange, documentKey, tabId, initialScrollTop, initialCursor, initialSelection, initialRanges, initialMainIndex, onBeforeDestroy, resource = 'editor' }: CodeMirrorEditorProps) {
  const containerRef = useRef<HTMLDivElement>(null)
  const internalViewRef = useRef<EditorView | null>(null)
  const viewRef = externalViewRef || internalViewRef
  const onChangeRef = useRef(onChange)
  const lastEmittedContentRef = useRef(content)
  const previousDocumentKeyRef = useRef(documentKey)
  const inputBufferRef = useRef<DeferredContentEmitter<Text> | null>(null)

  const onSaveRef = useRef(onSave)
  onSaveRef.current = onSave
  const onImageFilesRef = useRef(onImageFiles)
  onImageFilesRef.current = onImageFiles
  const onBeforeDestroyRef = useRef(onBeforeDestroy)
  onBeforeDestroyRef.current = onBeforeDestroy
  const onViewChangeRef = useRef(onViewChange)
  onViewChangeRef.current = onViewChange

  // Read editor settings from store
  const editorSettings = useSettingsStore((s) => s.editor)
  const pendingReveal = useEditorStore((s) => s.pendingReveal)
  const clearPendingReveal = useEditorStore((s) => s.clearPendingReveal)
  const settingsKey = `${editorSettings.fontSize}-${editorSettings.lineHeight}-${editorSettings.fontFamily}-${editorSettings.wordWrap}-${editorSettings.lineNumbers}-${editorSettings.tabSize}`

  const guanmoTheme = useMemo(
    () => buildMarkdownEditorTheme(editorSettings.fontSize, editorSettings.lineHeight, editorSettings.fontFamily),
    [editorSettings.fontSize, editorSettings.lineHeight, editorSettings.fontFamily]
  )

  useEffect(() => {
    const handleSave = () => {
      inputBufferRef.current?.flush()
      onSaveRef.current?.()
    }
    window.addEventListener('cm-save', handleSave)
    return () => {
      window.removeEventListener('cm-save', handleSave)
    }
  }, [])

  // Recreate editor when settings change
  useLayoutEffect(() => {
    if (!containerRef.current) return

    inputBufferRef.current?.flush()

    const replacedDocumentKey = previousDocumentKeyRef.current
    const documentChanged = replacedDocumentKey !== documentKey
    previousDocumentKeyRef.current = documentKey
    const currentDoc = documentChanged
      ? content
      : viewRef.current?.state.doc.toString() ?? content
    lastEmittedContentRef.current = currentDoc
    inputBufferRef.current?.dispose()
    const inputBuffer = new DeferredContentEmitter<Text>(
      (doc) => doc.toString(),
      (nextContent) => {
        lastEmittedContentRef.current = nextContent
        onChangeRef.current(nextContent)
      }
    )
    inputBufferRef.current = inputBuffer

    // Destroy old editor
    if (viewRef.current) {
      onBeforeDestroyRef.current?.(replacedDocumentKey, viewRef.current)
      viewRef.current.destroy()
      eventMarker.mark('model-dispose', { editor: 'codemirror', reason: 'recreate', resource, documentKey: replacedDocumentKey })
      eventMarker.mark('editor-dispose', { editor: 'codemirror', reason: 'recreate', resource, documentKey: replacedDocumentKey })
      viewRef.current = null
    }

    const updateListener = EditorView.updateListener.of((update) => {
      if (update.docChanged && update.transactions.some((transaction) => transaction.docChanged && !transaction.annotation(syncFromContentProp))) {
        inputBuffer.push(update.state.doc, update.state.doc.length)
      }
      // 更新 undo/redo 状态
      const { setCanUndo, setCanRedo } = useEditorHistoryStore.getState()
      setCanUndo(undoDepth(update.state) > 0)
      setCanRedo(redoDepth(update.state) > 0)
    })

    const markdownSupport = markdown({ base: markdownLanguage, codeLanguages: editorCodeLanguages })
    const state = EditorState.create({
      doc: currentDoc,
      extensions: [
        editorSettings.lineNumbers ? lineNumbers() : [],
        highlightActiveLine(),
        highlightActiveLineGutter(),
        history(),
        bracketMatching(),
        closeBrackets(),
        autocompletion({ maxRenderedOptions: Number.POSITIVE_INFINITY, icons: false }),
        highlightSelectionMatches(),
        syntaxHighlighting(markdownHighlightStyle),
        syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
        markdownSupport,
        markdownSupport.language.data.of({ autocomplete: markdownCompletionSource }),
        EditorState.languageData.of(() => [{
          closeBrackets: {
            brackets: ['(', '[', '{', "'", '"', '`'],
          },
        }]),
        indentUnit.of(' '.repeat(editorSettings.tabSize)),
        guanmoTheme,
        saveKeymap,
        updateListener,
        EditorView.domEventHandlers({
          mousedown: (event, view) => startEditorDrag(event, view, tabId),
          compositionstart(_event, view) {
            closeCompletion(view)
            return false
          },
          drop(event, view) {
            // 桌面文件仅由 Rust 落放事件授权并分流，避免 CodeMirror 再插入图片或读取 Markdown 正文。
            if (event.dataTransfer?.files.length && isTauri()) {
              event.preventDefault()
              return true
            }
            const files = Array.from(event.dataTransfer?.files || []).filter(isImageLikeFile)
            if (files.length === 0) return false
            event.preventDefault()
            const pos = view.posAtCoords({ x: event.clientX, y: event.clientY }) ?? view.state.selection.main.from
            onImageFilesRef.current?.(files, pos)
            return true
          },
          paste(event, view) {
            const files = Array.from(event.clipboardData?.files || []).filter(isImageLikeFile)
            if (files.length === 0) return false
            event.preventDefault()
            onImageFilesRef.current?.(files, view.state.selection.main.from)
            return true
          },
        }),
        keymap.of([
          indentWithTab,
          ...defaultKeymap,
          ...historyKeymap,
          ...completionKeymap,
          ...closeBracketsKeymap,
        ]),
        keymap.of([
          { key: 'Ctrl-f', run: () => true },
          { key: 'Ctrl-h', run: () => true },
          { key: 'Ctrl-g', run: () => true },
          { key: 'F3', run: () => true },
        ]),
        editorSettings.wordWrap ? EditorView.lineWrapping : [],
        EditorState.allowMultipleSelections.of(true),
      ],
    })

    const view = new EditorView({
      state,
      parent: containerRef.current,
    })
    eventMarker.mark('editor-create', { editor: 'codemirror', resource, documentKey })
    eventMarker.mark('model-create', { editor: 'codemirror', charCount: state.doc.length, resource, documentKey })

    viewRef.current = view
    if (typeof initialScrollTop === 'number') {
      view.scrollDOM.scrollTop = initialScrollTop
    }
    // Restore cursor/selection if provided, clipped to doc length
    const clipPos = (pos: number, docLen: number) => Math.max(0, Math.min(pos, docLen))
    if (initialRanges && initialRanges.length > 0) {
      const docLen = view.state.doc.length
      const ranges = initialRanges.map((r) => ({
        anchor: clipPos(r.anchor, docLen),
        head: clipPos(r.head, docLen),
      }))
      const mainIndex = typeof initialMainIndex === 'number'
        ? Math.min(initialMainIndex, ranges.length - 1)
        : ranges.length - 1
      view.dispatch({
        selection: EditorSelection.create(
          ranges.map((r) => EditorSelection.range(r.anchor, r.head)),
          mainIndex
        ),
      })
    } else if (initialSelection) {
      const docLen = view.state.doc.length
      view.dispatch({
        selection: {
          anchor: clipPos(initialSelection.anchor, docLen),
          head: clipPos(initialSelection.head, docLen),
        },
      })
    } else if (typeof initialCursor === 'number') {
      const docLen = view.state.doc.length
      view.dispatch({
        selection: { anchor: clipPos(initialCursor, docLen) },
      })
    }
    setActiveEditorView(view)
    const { setCanUndo, setCanRedo } = useEditorHistoryStore.getState()
    setCanUndo(false)
    setCanRedo(false)

    onViewChangeRef.current?.(view, documentKey)

    // 行号槽在 .cm-scroller 布局流中占据宽度，会把正文推向右侧；将其宽度暴露为 CSS 变量，
    // 供全屏分屏布局在外侧留白中扣除，保证编辑栏与预览栏文本列等宽（见 global.css 分屏补偿规则）
    const guttersEl = view.dom.querySelector<HTMLElement>('.cm-gutters')
    const container = containerRef.current
    const syncGutterWidth = () => {
      if (!container) return
      if (guttersEl) {
        container.style.setProperty('--gm-cm-gutter-width', `${guttersEl.getBoundingClientRect().width}px`)
      } else {
        container.style.removeProperty('--gm-cm-gutter-width')
      }
    }
    syncGutterWidth()
    let gutterObserver: ResizeObserver | null = null
    if (guttersEl) {
      gutterObserver = new ResizeObserver(syncGutterWidth)
      gutterObserver.observe(guttersEl)
    }

    return () => {
      gutterObserver?.disconnect()
      inputBuffer.flush()
      inputBuffer.dispose()
      if (inputBufferRef.current === inputBuffer) inputBufferRef.current = null
      onBeforeDestroyRef.current?.(documentKey, view)
      onViewChangeRef.current?.(null, documentKey)
      view.destroy()
      eventMarker.mark('model-dispose', { editor: 'codemirror', resource, documentKey })
      eventMarker.mark('editor-dispose', { editor: 'codemirror', resource, documentKey })
      viewRef.current = null
      setActiveEditorView(null)
      setCanUndo(false)
      setCanRedo(false)
    }
  }, [settingsKey, documentKey]) // eslint-disable-line react-hooks/exhaustive-deps

  useLayoutEffect(() => {
    // Document cleanup must flush through the previous tab's committed callback.
    onChangeRef.current = onChange
  }, [onChange])

  useLayoutEffect(() => {
    const flush = (event: Event) => {
      if (!(event instanceof CustomEvent) || event.detail === tabId) inputBufferRef.current?.flush()
    }
    window.addEventListener('cm-flush', flush)
    return () => window.removeEventListener('cm-flush', flush)
  }, [tabId])

  // Sync content from prop when it changes externally
  useEffect(() => {
    const view = viewRef.current
    if (!view) return
    if (content === lastEmittedContentRef.current) return
    if (inputBufferRef.current?.hasPending) {
      inputBufferRef.current.flush()
      return
    }
    const currentContent = view.state.doc.toString()
    if (content !== currentContent) {
      view.dispatch({
        changes: { from: 0, to: currentContent.length, insert: content },
        annotations: syncFromContentProp.of(true),
      })
      lastEmittedContentRef.current = content
    }
  }, [content])

  useEffect(() => {
    const view = viewRef.current
    if (!view || !pendingReveal || pendingReveal.surface !== 'editor' || !tabId || pendingReveal.tabId !== tabId) return
    const startLine = Math.max(1, Math.min(pendingReveal.startLine, view.state.doc.lines))
    const endLine = Math.max(startLine, Math.min(pendingReveal.endLine ?? pendingReveal.startLine, view.state.doc.lines))
    const line = view.state.doc.line(startLine)
    const match = pendingReveal.match
    const from = line.from + (match?.column ?? 0)
    const to = match ? from + match.text.length : view.state.doc.line(endLine).to
    if (match && (
      (match.content !== undefined && match.content !== content)
      || startLine !== pendingReveal.startLine || to > line.to || view.state.sliceDoc(from, to) !== match.text
    )) {
      clearPendingReveal()
      return
    }
    view.dispatch({
      selection: { anchor: from, head: to },
      effects: EditorView.scrollIntoView(from, { y: 'start' }),
    })
    view.focus()
    clearPendingReveal()
  }, [clearPendingReveal, content, pendingReveal, tabId, viewRef])

  return (
    <div
      ref={containerRef}
      className="h-full overflow-hidden"
    />
  )
}

function isImageLikeFile(file: File): boolean {
  return file.type.startsWith('image/') || /\.(png|jpe?g|gif|webp|bmp|svg)$/i.test(file.name)
}
