import './dailyReview.css'
import type { AiConfig } from '@/services/ai/types'
import { motion, useReducedMotion } from 'motion/react'
import { History, X } from 'lucide-react'
import { useDeferredValue, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import { ReviewMaterialItem } from './ReviewMaterialItem'
import { createChatProvider, getAiClient, getAiConfig, isAiReady, isLocalApi } from '@/services/ai/aiClient'
import { normalizeRequestTimeoutMs } from '@/services/requestTimeout'
import { hasApiCredential } from '@/services/apiConnection'
import { ensureSettingsSecretsHydrated } from '@/services/settingsSecrets'
import { useSettingsStore } from '@/stores/settingsStore'
import { openFile } from '@/services/fileSystem'
import { formatFileSize, parseFileTooLargeError, readMarkdownFileForOpen } from '@/services/markdownFileOpenPolicy'
import { useEditorStore } from '@/stores/editorStore'
import { isTauri, reviewDocumentAccessible } from '@/hooks/useTauri'
import { currentReviewDay, reviewDayRange } from '@/services/dailyReview/date'
import { collectReviewMaterials, recentReviewSuggestions, reviewDocumentPathKey, type ReviewMaterial } from '@/services/dailyReview/collector'
import { groupReviewChats } from '@/services/dailyReview/chatGroups'
import { canDisableReviewReasoning, estimateReviewInput, fitReviewSupplements, getDailyReviewError, runDailyReview } from '@/services/dailyReview/runner'
import { createDailyReviewDraft } from '@/services/dailyReview/draft'
import { isDailyReviewDocument } from '@/services/dailyReview/marker'
import { createReviewDocument, selectedReviewDocumentMaterials, type ReviewDocument } from '@/services/dailyReview/sections'
import type { discoverReviewSupplements } from '@/services/dailyReview/supplement'

// Use the app's existing modal, typography and form utilities instead of a new style bundle.
const controlClass = 'rounded-md border border-gm-border bg-gm-canvas px-2 py-1 text-caption text-gm-text'
const buttonClass = 'rounded-md border border-gm-border px-3 py-2 text-caption hover:bg-gm-surface-hover disabled:opacity-50'
const sectionClass = 'min-w-0 space-y-3'
const sourceClass = 'rounded-lg border border-gm-border-subtle'
const modalInset = { paddingInline: 6 }
const primaryClass = 'gm-daily-review-submit shrink-0 rounded-md bg-gm-primary px-4 py-2 font-bold text-white disabled:opacity-50'
const rowClass = 'gm-daily-review-row flex flex-wrap items-center gap-2'
const snippetClass = 'max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-md bg-gm-canvas p-2 text-caption'
const PREFS = 'guanmo:daily-review:prefs:v1'
type Mode = 'exam' | 'daily'
type Length = 'short' | 'standard' | 'detailed'
function getPreferences(): { mode: Mode; length: Length; cutoff: string; suggestSupplements: boolean } {
  try {
    const saved = JSON.parse(localStorage.getItem(PREFS) || '{}')
    return {
      mode: saved.mode === 'daily' ? 'daily' : 'exam',
      length: saved.length === 'short' || saved.length === 'detailed' ? saved.length : 'standard',
      cutoff: typeof saved.cutoff === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(saved.cutoff) ? saved.cutoff : '04:00',
      suggestSupplements: saved.suggestSupplements === true,
    }
  } catch { return { mode: 'exam', length: 'standard', cutoff: '04:00', suggestSupplements: false } }
}

function priorCivilDay(day: string) {
  const [y, m, d] = day.split('-').map(Number)
  const date = new Date(Date.UTC(y, m - 1, d - 1, 12))
  return date.toISOString().slice(0, 10)
}
function when(ms: number) {
  return new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short', hourCycle: 'h23' }).format(ms)
}
const EMPTY_MATERIALS: ReviewMaterial[] = []
const KIND = {
  chat: 'AI 对话', artifact: '阅读成果', highlight: '高亮', annotation: '批注', document: '文档', external: '外部学习记录',
}

type Destination = Pick<AiConfig, 'protocol' | 'provider' | 'baseUrl' | 'chatModel'>
type SupplementPreparation = {
  scope: object
  recipient: Destination
  window: number
  result: Awaited<ReturnType<typeof discoverReviewSupplements>>
  checked: ReadonlySet<string>
}
type SupplementApproval = {
  preparation: SupplementPreparation
  materials: readonly ReviewMaterial[]
}

function isReviewMark(item: ReviewMaterial) {
  return item.kind === 'highlight' || item.kind === 'annotation'
}
// The desktop chat singleton may still be cold, or belong to a previous connection.
function desktopReviewConfig(ai: AiConfig | null): AiConfig | null {
  return ai && (hasApiCredential(ai) || isLocalApi(ai.baseUrl)) ? ai : null
}
function reviewConfig(): AiConfig | null {
  return isTauri() ? desktopReviewConfig(getReviewSettingsSnapshot()) : getAiConfig()
}
const subscribeReviewSettings = (notify: () => void) => useSettingsStore.subscribe?.(notify) ?? (() => {})
const getReviewSettingsSnapshot = () => useSettingsStore.getState().ai ?? null

function recipientOf(config: AiConfig | null): Destination | null {
  if (!config?.chatModel || !config.baseUrl) return null
  const { protocol, provider, baseUrl, chatModel } = config
  return { protocol, provider, baseUrl, chatModel }
}
function sameRecipient(a: Destination | null, b: Destination | null): boolean {
  if (a === null || b === null) return a === b
  return a.protocol === b.protocol && a.provider === b.provider
    && a.baseUrl === b.baseUrl && a.chatModel === b.chatModel
}
function visibleEndpoint(destination: Destination | null): string {
  try {
    const url = new URL(destination?.baseUrl || '')
    // Match the native chat endpoint policy; never display credentials or query strings.
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) return ''
    return url.origin + (url.pathname === '/' ? '' : url.pathname)
  } catch { return '' }
}

function MaterialPreview({ text, limit }: { text: string; limit: number }) {
  const [full, setFull] = useState(false)
  if (text.length <= limit) return <pre className={snippetClass}>{text}</pre>
  return <>
    <p className="text-gm-text-secondary">仅预览开头；发送范围以勾选为准。</p>
    <pre className={snippetClass}>{full ? text : `${text.slice(0, limit)}…`}</pre>
    <button className={buttonClass} type="button" onClick={() => setFull(value => !value)}>{full ? '收起全文' : '查看全文以核对'}</button>
  </>
}

export function DailyReviewDialog({ onClose }: { onClose: () => void }) {
  const dlg = useRef<HTMLDialogElement>(null)
  const control = useRef<AbortController | null>(null)
  const supplementControl = useRef<AbortController | null>(null)
  const mounted = useRef(false)
  const [initial] = useState(getPreferences)
  const [mode, setMode] = useState<Mode>(initial.mode)
  const [length, setLength] = useState<Length>(initial.length)
  const [deep, setDeep] = useState(true)
  const [cutoff, setCutoff] = useState(initial.cutoff)
  const [day, setDay] = useState(() => currentReviewDay(initial.cutoff))
  const [loading, setLoading] = useState(true)
  const [loadedRange, setLoadedRange] = useState('')
  const [warning, setWarning] = useState<string[]>([])
  const [error, setError] = useState('')
  const [sources, setSources] = useState<ReviewMaterial[]>([])
  const [sourceSelected, setSourceSelected] = useState<Set<string>>(() => new Set())
  const [sourceExcluded, setSourceExcluded] = useState<Set<string>>(() => new Set())
  const [removedDocumentPaths, setRemovedDocumentPaths] = useState<Set<string>>(() => new Set())
  const [suggestSupplements, setSuggestSupplements] = useState(initial.suggestSupplements)
  const [supplementPreparation, setSupplementPreparation] = useState<SupplementPreparation | null>(null)
  const [supplementApproval, setSupplementApproval] = useState<SupplementApproval | null>(null)
  const [preparingScope, setPreparingScope] = useState<object | null>(null)
  const [supplementFeedback, setSupplementFeedback] = useState('')
  const [docs, setDocs] = useState<ReviewDocument[]>([])
  const [docSelected, setDocSelected] = useState<Set<string>>(() => new Set())
  const [external, setExternal] = useState('')
  const [chatSearch, setChatSearch] = useState('')
  const [extra, setExtra] = useState('')
  const [pendingFile, setPendingFile] = useState(false)
  const pendingFileRef = useRef(false)
  const [running, setRunning] = useState(false)
  const [status, setStatus] = useState('')
  const [reasoningNote, setReasoningNote] = useState('')
  const [draftId, setDraftId] = useState('')
  const [finishing, setFinishing] = useState(false)
  const [displayConfig, setDisplayConfig] = useState(() => {
    const config = reviewConfig()
    return { recipient: recipientOf(config), window: config?.maxContextLength }
  })
  const { recipient, window: shownWindow } = displayConfig
  const liveSettings = useSyncExternalStore(subscribeReviewSettings, getReviewSettingsSnapshot)
  const liveConfig = isTauri() ? desktopReviewConfig(liveSettings) : getAiConfig()
  const staleDestination = !sameRecipient(recipient, recipientOf(liveConfig)) || !Object.is(shownWindow, liveConfig?.maxContextLength)
  const recent = useEditorStore(state => state.recentFiles)
  const range = useMemo(() => {
    try { return reviewDayRange(day, cutoff) } catch { return null }
  }, [day, cutoff])
  const rangeKey = range ? `${range.startMs}:${range.endMs}` : ''
  const activeSources = loadedRange === rangeKey ? sources : EMPTY_MATERIALS
  const recentCandidates = useMemo(() => range ? recentReviewSuggestions(range, recent) : [], [range, recent])
  // UNC/device paths require the explicit file picker; a passive list check
  // should not initiate a remote share request or ask for a new grant.
  const candidates = useMemo(() => recentCandidates.filter(item =>
    !item.path.replace(/\\/g, '/').startsWith('//') || /^[A-Za-z]:\//.test(reviewDocumentPathKey(item.path))), [recentCandidates])
  const [accessible, setAccessible] = useState<Set<string>>(() => new Set())
  const [checkingFiles, setCheckingFiles] = useState(false)
  const [fileCheckFailed, setFileCheckFailed] = useState(false)
  const suggestions = useMemo(() => candidates.filter(item => accessible.has(reviewDocumentPathKey(item.path))), [candidates, accessible])
  useEffect(() => {
    let active = true
    setAccessible(previous => previous.size ? new Set() : previous)
    setFileCheckFailed(false)
    if (isTauri() && candidates.length) {
      setCheckingFiles(true)
      let index = 0
      const worker = async () => {
        while (active && index < candidates.length) {
          const item = candidates[index++]
          let ok = false
          try { ok = await reviewDocumentAccessible(item.path) } catch { if (active) setFileCheckFailed(true) }
          if (active && ok) setAccessible(previous => new Set(previous).add(reviewDocumentPathKey(item.path)))
        }
      }
      void Promise.all(Array.from({length:Math.min(4,candidates.length)},worker)).then(() => {
        if (active) setCheckingFiles(false)
      })
    } else setCheckingFiles(false)
    return () => { active = false }
  }, [candidates])
  const groups = useMemo(() => {
    const grouped = new Map<string, ReviewMaterial[]>()
    for (const material of activeSources) {
      const key = material.kind === 'chat' ? 'chat' : 'reading'
      const stack = grouped.get(key) ?? []
      stack.push(material)
      grouped.set(key, stack)
    }
    return [...grouped.entries()]
      .sort(([a], [b]) => (a === 'chat' ? 0 : 1) - (b === 'chat' ? 0 : 1))
      .map(([, items]) => items)
  }, [activeSources])
  const chatGroups = useMemo(() => groupReviewChats(activeSources), [activeSources])
  const chatQuery = chatSearch.trim().toLocaleLowerCase()
  const visibleChats = useMemo(() => chatGroups.filter(group => !chatQuery
    || (group.question?.text ?? '').toLocaleLowerCase().includes(chatQuery)), [chatGroups, chatQuery])
  const selectedChats = chatGroups.filter(group => group.messages.every(item => sourceSelected.has(item.id))).length
  const hiddenSelectedChats = selectedChats - visibleChats.filter(group => group.messages.every(item => sourceSelected.has(item.id))).length
  const materials = useMemo(() => {
    const results = [...activeSources.filter(item => item.kind !== 'chat' && sourceSelected.has(item.id)),
      ...chatGroups.flatMap(group => group.messages.filter(item => sourceSelected.has(item.id))),
      ...docs.flatMap(doc => selectedReviewDocumentMaterials(doc, docSelected))]
    if (external.trim()) results.push({ id: 'external:paste', kind: 'external', title: '粘贴的学习记录', text: external })
    return results.filter(item => item.text.trim())
  }, [activeSources, chatGroups, sourceSelected, docs, docSelected, external])
  const selectedMarks = useMemo(() => materials.filter(isReviewMark), [materials])
  const excludedMarks = useMemo(() => activeSources.filter(item => isReviewMark(item) && sourceExcluded.has(item.id)), [activeSources, sourceExcluded])
  const supplementOptions = useMemo(() => ({ date: day, mode, length, deep, extra }), [day, mode, length, deep, extra])
  // Identity is local and ephemeral: a date, source, document selection, or budget option
  // change makes an async result or an earlier confirmation unusable immediately.
  const supplementScope = useMemo(() => ({
    rangeKey, materials, selectedMarks, excludedMarks, docs, docSelected, removedDocumentPaths, supplementOptions, suggestSupplements,
  }), [rangeKey, materials, selectedMarks, excludedMarks, docs, docSelected, removedDocumentPaths, supplementOptions, suggestSupplements])
  const activePreparation = supplementPreparation?.scope === supplementScope ? supplementPreparation : null
  const preparingSupplements = preparingScope === supplementScope
  const activeFit = useMemo(() => activePreparation?.checked.size ? fitReviewSupplements(
    materials,
    activePreparation.result.candidates.map(candidate => candidate.material).filter(item => activePreparation.checked.has(item.id)),
    supplementOptions, activePreparation.window,
  ) : null, [activePreparation, materials, supplementOptions])
  const approvedSupplements = supplementApproval?.preparation === activePreparation ? supplementApproval : null
  const deferredMaterials = useDeferredValue(materials)
  const deferredOptions = useDeferredValue(supplementOptions)
  const budgetPending = deferredMaterials !== materials || deferredOptions !== supplementOptions
  const budgetError = useMemo(() => {
    // Never validate against a changed configuration until it has been acknowledged.
    if (!recipient || shownWindow === undefined || staleDestination || !range || !deferredMaterials.length || budgetPending) return null
    try {
      estimateReviewInput([...deferredMaterials, ...(approvedSupplements?.materials ?? [])], deferredOptions, shownWindow)
      return ''
    } catch (cause) { return getDailyReviewError(cause) }
  }, [recipient, shownWindow, staleDestination, deferredMaterials, approvedSupplements, deferredOptions, range, budgetPending])

  useEffect(() => {
    return () => { supplementControl.current?.abort() }
  }, [supplementScope])

  useEffect(() => {
    mounted.current = true
    dlg.current?.showModal()
    if (isTauri()) {
      void ensureSettingsSecretsHydrated().then(() => {
        if (mounted.current) setDisplayConfig(previous => {
          if (previous.recipient) return previous
          const config = reviewConfig()
          return { recipient: recipientOf(config), window: config?.maxContextLength }
        })
      }).catch(() => {
        if (mounted.current) setError('无法加载 AI 配置，请检查设置后重试。')
      })
    }
    return () => {
      mounted.current = false
      control.current?.abort()
      supplementControl.current?.abort()
    }
  }, [])
  useEffect(() => {
    try { localStorage.setItem(PREFS, JSON.stringify({ mode, length, cutoff, suggestSupplements })) } catch { /* preferences are optional */ }
  }, [mode, length, cutoff, suggestSupplements])
  useEffect(() => {
    setSources([])
    setWarning([])
    setSourceSelected(new Set())
    setSourceExcluded(new Set())
    setChatSearch('')
    if (!range || !isTauri()) { setLoading(false); return }
    const controller = new AbortController()
    setLoading(true)
    void collectReviewMaterials(range, controller.signal).then(
      result => {
        if (controller.signal.aborted) return
        setSources(result.materials)
        setLoadedRange(rangeKey)
        setWarning(result.warnings)
        setLoading(false)
      },
      () => {
        if (controller.signal.aborted) return
        setWarning(['读取本地学习记录失败；仍可使用文档或外部记录。'])
        setLoading(false)
      },
    )
    return () => controller.abort()
  }, [range, rangeKey])

  function selectSources(ids: readonly string[], checked: boolean) {
    setSupplementFeedback('')
    setSourceSelected(prev => {
      const next = new Set(prev)
      for (const id of ids) if (checked) next.add(id); else next.delete(id)
      return next
    })
    // Only an explicit deselection is a prohibition on adding the same raw region
    // via another selected mark; untouched source-note rows are never sent or read here.
    setSourceExcluded(prev => {
      const next = new Set(prev)
      for (const id of ids) if (checked) next.delete(id); else next.add(id)
      return next
    })
  }
  function selectAllDocumentSections(doc: ReviewDocument, checked: boolean) {
    setDocSelected(previous => {
      const next = new Set(previous)
      next.delete(doc.id)
      for (const section of doc.sections) next.delete(section.id)
      if (checked) {
        // With headings, the selection consists exclusively of explicit slices.
        // A standalone document with no headings still has one selectable body.
        if (!doc.sections.length) next.add(doc.id)
        for (const section of doc.sections) next.add(section.id)
      }
      return next
    })
  }
  function selectDocumentSection(doc: ReviewDocument, sectionId: string, checked: boolean) {
    setDocSelected(previous => {
      const next = new Set(previous)
      next.delete(doc.id)
      if (checked) next.add(sectionId)
      else next.delete(sectionId)
      return next
    })
  }
  function addDocument(name: string, text: string, path?: string) {
    if (isDailyReviewDocument(text)) {
      setError('这是一份已生成的今日回顾。请先另选原始学习材料。')
      return
    }
    if (!text.trim()) { setError('所选文件没有可用正文。'); return }
    const existing = path && docs.find(item => item.sourcePath && reviewDocumentPathKey(item.sourcePath) === reviewDocumentPathKey(path))
    if (existing) {
      setStatus(existing.text === text
        ? '这份文档已添加，原有章节选择未变化。'
        : '这份文档已更新；原选材仍是此前预览的版本。若要换成新版，请先移除此文档，再重新添加。')
      return
    }
    const doc = createReviewDocument(crypto.randomUUID(), name, text, path)
    if (path) setRemovedDocumentPaths(prev => new Set([...prev]
      .filter(removed => reviewDocumentPathKey(removed) !== reviewDocumentPathKey(path))))
    setDocs(items => [...items, doc])
    selectAllDocumentSections(doc, true)
  }
  async function loadDocument(path?: string, name?: string) {
    if (pendingFileRef.current) return
    const existing = path && docs.find(item => item.sourcePath && reviewDocumentPathKey(item.sourcePath) === reviewDocumentPathKey(path))
    if (existing) { removeDocument(existing); return }
    pendingFileRef.current = true
    setPendingFile(true)
    setError('')
    try {
      if (path) {
        const text = await readMarkdownFileForOpen(path)
        if (mounted.current) addDocument(name ?? '已选文档', text, path)
      } else {
        const file = await openFile()
        if (file && mounted.current) addDocument(file.name, file.content, file.path)
      }
    } catch (cause) {
      if (!mounted.current) return
      const tooLarge = parseFileTooLargeError(cause)
      if (path && !tooLarge) setAccessible(previous => {
        const next = new Set(previous)
        next.delete(reviewDocumentPathKey(path))
        return next
      })
      setError(tooLarge
        ? `文件超过 ${formatFileSize(tooLarge.limitBytes)} 的打开上限。可在原应用分段，再粘贴本次复习的章节。`
        : '无法读取该文件，可能已移动或授权失效，请通过文件选择器重新添加。')
    }
    finally { pendingFileRef.current = false; if (mounted.current) setPendingFile(false) }
  }
  function removeDocument(doc: ReviewDocument) {
    setDocs(items => items.filter(item => item !== doc))
    setDocSelected(prev => {
      const next = new Set(prev)
      next.delete(doc.id)
      for (const section of doc.sections) next.delete(section.id)
      return next
    })
    const path = doc.sourcePath
    if (path) setRemovedDocumentPaths(prev => new Set(prev).add(path))
  }

  function clearSupplementPreparation() {
    supplementControl.current?.abort()
    supplementControl.current = null
    setPreparingScope(null)
    setSupplementPreparation(null)
    setSupplementApproval(null)
  }

  async function prepareSupplements() {
    if (!suggestSupplements || !selectedMarks.length || preparingSupplements || pendingFile || running || !isTauri()) return
    setSupplementFeedback('')
    const config = reviewConfig()
    const target = recipientOf(config)
    if (!config || !target || target.protocol !== 'openai-chat' || !visibleEndpoint(target) || (!isTauri() && !isAiReady())) {
      setSupplementFeedback('请先配置 AI 模型，以核对可加入的篇幅。没有读取原文。')
      return
    }
    if (!sameRecipient(recipient, target) || !Object.is(shownWindow, config.maxContextLength)) {
      clearSupplementPreparation()
      setDisplayConfig({ recipient: target, window: config.maxContextLength })
      setSupplementFeedback('AI 连接设置已变更，没有读取原文。请核对 AI 设置后重新预览。')
      return
    }
    const preflight = fitReviewSupplements(materials, EMPTY_MATERIALS, supplementOptions, config.maxContextLength)
    if (preflight.reason) {
      clearSupplementPreparation()
      setSupplementFeedback(preflight.reason === 'base-compaction'
        ? '原材料已需分批提炼，本次不额外补入原文。没有读取原文。'
        : preflight.reason === 'base-invalid'
          ? '当前原材料超出处理范围，本次不额外补入原文。没有读取原文。'
          : '当前模型上下文没有补读余量。没有读取原文。')
      return
    }
    // A separate local-only action; even when the preference is remembered, mounting
    // this dialog or merely switching dates must never auto-read source documents.
    clearSupplementPreparation()
    const consultation = new AbortController()
    supplementControl.current = consultation
    setPreparingScope(supplementScope)
    try {
      const { discoverReviewSupplements: discover } = await import('@/services/dailyReview/supplement')
      if (consultation.signal.aborted) return
      const result = await discover({
        selectedMarks, excludedMarks, documents: docs,
        selectedDocumentIds: docSelected, excludedDocumentPaths: [...removedDocumentPaths], signal: consultation.signal,
      })
      if (!consultation.signal.aborted && mounted.current && supplementControl.current === consultation) {
        setSupplementPreparation({
          scope: supplementScope, recipient: target, window: config.maxContextLength, result,
          checked: new Set(result.candidates.map(candidate => candidate.material.id)),
        })
      }
    } catch {
      if (!consultation.signal.aborted && mounted.current) {
        setSupplementFeedback('未能准备补读，仍可使用原来的材料生成。')
      }
    } finally {
      if (supplementControl.current === consultation) {
        supplementControl.current = null
        if (mounted.current) setPreparingScope(null)
      }
    }
  }

  function confirmSupplements() {
    if (!activePreparation || !activeFit?.included.length) return
    const config = reviewConfig()
    const target = recipientOf(config)
    if (!config || !sameRecipient(activePreparation.recipient, target) || !Object.is(activePreparation.window, config.maxContextLength)) {
      clearSupplementPreparation()
      setDisplayConfig({ recipient: target, window: config?.maxContextLength })
      setSupplementFeedback('AI 连接设置已变更，未发送资料。请核对 AI 设置后重新预览补读。')
      return
    }
    // This list references the exact shown local snapshot, not mutable file paths.
    setSupplementApproval({ preparation: activePreparation, materials: activeFit.included.slice() })
    setSupplementFeedback('')
  }

  async function generate() {
    if (control.current || running || finishing || preparingSupplements || !range || !materials.length) return
    setError('')
    const config = reviewConfig()
    const currentRecipient = recipientOf(config)
    if (!sameRecipient(recipient, currentRecipient) || !Object.is(shownWindow, config?.maxContextLength)) {
      clearSupplementPreparation()
      setDisplayConfig({ recipient: currentRecipient, window: config?.maxContextLength })
      setStatus('AI 配置已变更，资料尚未发送。请先核对 AI 设置，再次点击生成。')
      return
    }
    if (budgetPending || budgetError) {
      setError(budgetError || '正在核对材料篇幅，请稍后再生成。')
      return
    }
    const host = dlg.current
    if (!config || !currentRecipient || (!isTauri() && !isAiReady()) || config.protocol !== 'openai-chat' || !visibleEndpoint(recipient) || !host?.open) {
      setError('请先在设置中配置并启用 AI 对话模型。')
      return
    }
    if (approvedSupplements && (!sameRecipient(approvedSupplements.preparation.recipient, currentRecipient)
      || !Object.is(approvedSupplements.preparation.window, config.maxContextLength))) {
      clearSupplementPreparation()
      setStatus('模型或上下文预算已变更，请重新确认补读，或仅使用原材料生成。所选材料未发送。')
      return
    }
    const approvedForRun = approvedSupplements?.materials ?? EMPTY_MATERIALS
    const materialsForRun = approvedForRun.length ? [...materials, ...approvedForRun] : materials
    // A fresh click and confirmation of supplements is needed for each generation.
    setSupplementApproval(null)
    // Capture the matching provider synchronously; every batch and retry uses this
    // instance even if settings change while generation is in progress.
    let client: ReturnType<typeof getAiClient>
    try {
      client = isTauri()
        ? createChatProvider({ ...config, timeout: normalizeRequestTimeoutMs(config.timeout) })
        : getAiClient()
    } catch {
      setError('无法初始化所选模型，请检查模型和接口设置。尚未发送材料。')
      return
    }
    const runtime = { client, window: config.maxContextLength, stream: config.streamEnabled, authorizationHost: host,
      canDisableReasoning: canDisableReviewReasoning(config) }
    const controller = new AbortController()
    control.current = controller
    setRunning(true)
    setStatus('正在整理已选材料…')
    setReasoningNote('')
    setDraftId('')
    let draft: ReturnType<typeof createDailyReviewDraft> | undefined
    try {
      const write = (markdown: string) => {
        if (controller.signal.aborted || control.current !== controller) return
        if (!draft) {
          draft = createDailyReviewDraft(day, controller)
          setDraftId(draft.tabId)
        }
        if (!draft.update(markdown)) { controller.abort(); return }
      }
      const result = await runDailyReview({
        materials: materialsForRun, hasApprovedSupplements: approvedForRun.length > 0, date: day, mode, length, deep, extra, signal: controller.signal,
        onUpdate: markdown => write(markdown),
        onStatus: message => {
          if (control.current === controller && !controller.signal.aborted) {
            if (message.includes('深度思考')) setReasoningNote(message)
            else setStatus(message)
          }
        },
      }, runtime)
      if (controller.signal.aborted) { setStatus('已停止，保留已生成的草稿。'); return }
      write(result)
      if (controller.signal.aborted) { setStatus('已停止生成。'); return }
      if (!reducedMotion) setFinishing(true)
      setStatus('回顾已生成，可在新标签页中继续编辑。')
    } catch (cause) {
      if (!mounted.current) return
      if (controller.signal.aborted) setStatus(draft ? '已停止，保留已生成的草稿。' : '已停止，尚未生成草稿。')
      else {
        setError(getDailyReviewError(cause))
        setStatus(draft ? '已保留未完成的草稿。重试会创建新标签页。' : '')
      }
    } finally {
      draft?.finish()
      if (control.current === controller) {
        control.current = null
        if (mounted.current) setRunning(false)
      }
    }
  }
  const disabled = pendingFile || running
  const today = currentReviewDay(cutoff)
  const yesterday = priorCivilDay(today)
  const reducedMotion = useReducedMotion()
  const segments = 'flex rounded-lg bg-gm-canvas p-1'
  const choice = (active: boolean) => 'flex-1 rounded-md py-2 font-medium ' + (active
    ? 'bg-gm-surface text-gm-primary shadow-sm' : 'text-gm-text-secondary hover:text-gm-text')
  const webOnly = !isTauri()
  return createPortal(
    <dialog ref={dlg} data-daily-review-authorization-host className="gm-daily-review gm-settings-mask gm-ai-shortcut-dialog-mask fixed inset-0 m-auto border-0 p-0" style={{ width: '100vw', height: '100dvh', maxWidth: 'none', maxHeight: 'none' }} aria-labelledby="gm-daily-review-title"
      onClose={onClose} onCancel={event => { event.preventDefault(); control.current?.abort(); onClose() }}>
      <div className="gm-settings-modal gm-ai-shortcut-dialog-panel absolute inset-0 m-auto" style={{ width: 'min(880px, calc(100vw - 24px))', height: 'fit-content' }}>
      <div className="gm-daily-review-shell flex flex-col overflow-hidden" style={{ height: 'min(640px, calc(100dvh - 28px))' }}>
        <header className="flex shrink-0 items-center justify-between gap-3 border-b border-gm-border-subtle pb-3" style={modalInset}>
          <h2 className="flex items-center gap-2 font-semibold" style={{ fontSize: 20, lineHeight: 1.3 }} id="gm-daily-review-title"><History size={20} className="text-gm-primary" aria-hidden="true" />今日回顾</h2>
          <button className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-gm-text-secondary hover:bg-gm-surface-hover" type="button" aria-label="关闭今日回顾" onClick={() => { control.current?.abort(); onClose() }}>
            <X size={17} aria-hidden="true" />
          </button>
        </header>
        <div className="relative min-h-0 flex-1">
          <div ref={node => { if (node) node.inert = running || finishing }} className="gm-daily-review-scroll h-full overflow-y-auto text-caption md:flex md:overflow-hidden">
          <div className="min-w-0 flex-1 space-y-6 py-5 md:overflow-y-auto" style={{ paddingLeft: 6, paddingRight: 'clamp(6px, 2vw, 24px)' }}>
          <fieldset className={sectionClass} disabled={disabled}>
            <legend className="font-semibold text-body">学习日期</legend>
            <div className={rowClass}>
              <button className={`${buttonClass} ${day === today ? 'bg-gm-primary-subtle text-gm-primary' : ''}`} type="button" aria-pressed={day === today} onClick={() => setDay(today)}>今天</button>
              <button className={`${buttonClass} ${day === yesterday ? 'bg-gm-primary-subtle text-gm-primary' : ''}`} type="button" aria-pressed={day === yesterday} onClick={() => setDay(yesterday)}>昨天</button>
              <input className={controlClass} type="date" aria-label="学习日期" value={day} onChange={event => setDay(event.target.value)} />
            </div>
            {!range && <p role="alert" className="text-gm-error">请选择有效的日期和分界时间。</p>}
          </fieldset>

          <fieldset className={sectionClass} disabled={disabled}>
            <legend className="font-semibold text-body">文档</legend>
            <div className={rowClass}>
              <button className={buttonClass} type="button" onClick={() => void loadDocument()}>{pendingFile ? '正在读取…' : '添加文档'}</button>
            </div>
            {webOnly && !docs.length && !external.trim() && <p className="text-gm-text-secondary">网页版不能读取本机学习记录。</p>}
            {checkingFiles && <p role="status" className="text-gm-text-secondary">正在检查文档可访问性…</p>}
            {fileCheckFailed && <p role="status" className="text-gm-text-secondary">部分文档无法检查访问权限，可通过文件选择器添加。</p>}
            {!webOnly && recentCandidates.length !== candidates.length && <p className="text-gm-text-secondary">网络共享文档请通过文件选择器添加。</p>}
            <div className="flex flex-wrap gap-2" aria-label="文档选择">
              {suggestions.map(item => {
                const selected = docs.some(doc => doc.sourcePath && reviewDocumentPathKey(doc.sourcePath) === reviewDocumentPathKey(item.path))
                return <button key={item.path} title={item.path} aria-pressed={selected} disabled={pendingFile} className={`${buttonClass} ${selected ? 'bg-gm-primary-subtle text-gm-primary' : ''}`} type="button" onClick={() => void loadDocument(item.path, item.name)}>{item.name}</button>
              })}
              {docs.filter(doc => !suggestions.some(item => doc.sourcePath && reviewDocumentPathKey(item.path) === reviewDocumentPathKey(doc.sourcePath))).map(doc =>
                <button key={doc.id} title={doc.sourcePath || doc.name} aria-pressed="true" type="button" className={`${buttonClass} bg-gm-primary-subtle text-gm-primary`} onClick={() => removeDocument(doc)}>{doc.name}</button>
              )}
            </div>
            {docs.map(doc => {
              const allBody = !doc.sections.length && docSelected.has(doc.id)
              const selectedCount = doc.sections.filter(section => docSelected.has(section.id)).length
              const all = allBody || (doc.sections.length > 0 && selectedCount === doc.sections.length)
              const mixed = selectedCount > 0 && !all
              return <ReviewMaterialItem key={doc.id} title={doc.sourcePath || doc.name} label={<>
                  <span className="font-medium">{doc.name}</span>
                  <span className="text-gm-text-secondary"> · {allBody ? '正文已选' : selectedCount ? `已选 ${selectedCount} 节` : '未选'}</span>
                </>}>
                  <section className="space-y-2" aria-label={`${doc.name} 章节选择`}>
                    <label className="flex items-center gap-2">
                      <input type="checkbox" checked={all}
                        aria-checked={mixed ? 'mixed' : all}
                        ref={node => { if (node) node.indeterminate = mixed }}
                        onChange={event => selectAllDocumentSections(doc, event.currentTarget.checked)} />全选
                    </label>
                    <p className="text-micro text-gm-text-secondary">{doc.sections.length
                      ? '只包含勾选的章节，子章节可单独选择；首个标题前的文字不纳入。'
                      : '没有可单独选择的标题，勾选后纳入全文。'}</p>
                    {doc.sections.map(section => <label className="flex items-start gap-2 ps-4" key={section.id}>
                      <input className="mt-1 shrink-0" type="checkbox" aria-label={section.title} checked={docSelected.has(section.id)} onChange={event => selectDocumentSection(doc, section.id, event.target.checked)} />
                      <span className="min-w-0 flex-1 break-words">{section.title}</span>
                      <span className="shrink-0 text-micro text-gm-text-secondary">{section.from + 1}–{section.to} 行</span>
                    </label>)}
                  </section>
                  <details>
                    <summary className="cursor-pointer text-gm-text-secondary">预览原文</summary>
                    <MaterialPreview text={doc.text} limit={450} />
                  </details>
              </ReviewMaterialItem>
            })}
            {!webOnly && <>
              {loading && <p role="status" className="text-gm-text-secondary">正在读取学习记录…</p>}
              {!loading && !groups.length && !docs.length && !external.trim() && <p className="text-gm-text-secondary">这一天没有本机学习记录，可以添加文档或粘贴记录。</p>}
              {warning.map((message, index) => <p key={index} role="status" className="text-gm-text-secondary">{message}</p>)}
              {groups.map((items) => {
                const selectedCount = items.filter(item => sourceSelected.has(item.id)).length
                const all = selectedCount === items.length
                if (items[0].kind === 'chat') return <section key="chat" className="space-y-2 border-t border-gm-border-subtle pt-4" aria-label="AI 对话">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h3 className="font-semibold">AI 对话 · 已选 {selectedChats}/{chatGroups.length} 组</h3>
                    <button type="button" className={buttonClass} disabled={!visibleChats.length} onClick={() => {
                      const visibleMessages = visibleChats.flatMap(group => group.messages)
                      selectSources(visibleMessages.map(item => item.id), !visibleMessages.every(item => sourceSelected.has(item.id)))
                    }}>{visibleChats.length && visibleChats.every(group => group.messages.every(item => sourceSelected.has(item.id)))
                      ? (chatQuery ? '取消选择搜索结果' : '取消全选')
                      : (chatQuery ? '全选搜索结果' : '全选')}</button>
                  </div>
                  {(chatGroups.length > 8 || !!chatSearch) && <input className={`w-full ${controlClass}`} aria-label="搜索对话提问" value={chatSearch} onChange={event => setChatSearch(event.target.value)} placeholder="搜索提问" />}
                  {!!chatQuery && !visibleChats.length && <p className="text-gm-text-secondary">没有匹配的提问。</p>}
                  {!!chatQuery && hiddenSelectedChats > 0 && <p className="text-gm-text-secondary">仍选中 {hiddenSelectedChats} 组不在当前搜索结果里的对话。</p>}
                  {visibleChats.map(group => {
                    const selected = group.messages.every(item => sourceSelected.has(item.id))
                    const title = group.question?.text.trim() || '未关联的 AI 回复'
                    const titleChars = Array.from(title)
                    return <ReviewMaterialItem key={group.id} title={title} checked={selected} onChange={checked => selectSources(group.messages.map(item => item.id), checked)}
                      label={<>{titleChars.slice(0, 36).join('')}{titleChars.length > 36 ? '…' : ''}{group.messages[0].createdAt ? ` · ${when(group.messages[0].createdAt)}` : ''}</>}>
                        {group.question && <><p className="mt-3 font-medium">我的提问</p><MaterialPreview text={group.question.text} limit={800} /></>}
                        {group.answers.map(answer => <div key={answer.id}><p className="mt-3 font-medium">AI 回复</p><MaterialPreview text={answer.text} limit={800} /></div>)}
                    </ReviewMaterialItem>
                  })}
                </section>
                return <section key="reading" className="space-y-2 border-t border-gm-border-subtle pt-4" aria-label="阅读成果">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h3 className="font-semibold">阅读成果 · 已选 {selectedCount}/{items.length} 项</h3>
                    <button className={buttonClass} type="button" onClick={() => selectSources(items.map(item => item.id), !all)}>{all ? '取消全选' : '全选'}</button>
                  </div>
                    {items.map(item => <ReviewMaterialItem key={item.id} title={`${item.kind === 'annotation' ? item.title : KIND[item.kind]} ${Array.from(item.text.trim()).slice(0, 36).join('')}`} checked={sourceSelected.has(item.id)}
                      onChange={checked => selectSources([item.id], checked)}
                      label={<>{item.kind === 'annotation' ? item.title : KIND[item.kind]} · {item.text.trim().slice(0, 28)}{item.text.trim().length > 28 ? '…' : ''}{item.sourceLabel ? ` · ${item.sourceLabel}` : ''}{item.createdAt ? ` · ${when(item.createdAt)}` : ''}</>}>
                        <MaterialPreview text={item.text} limit={800} />
                    </ReviewMaterialItem>)}
                </section>
              })}
            </>}
            {!webOnly && selectedMarks.length > 0 && <section className="space-y-2" aria-label="补读标注原文">
              <label className="flex items-center gap-2">
                <input type="checkbox" checked={suggestSupplements} onChange={event => {
                  clearSupplementPreparation()
                  setSupplementFeedback('')
                  setSuggestSupplements(event.target.checked)
                }} />
                建议补足标注上下文
              </label>
              {suggestSupplements && <>
                <p className="text-gm-text-secondary">只针对已选标注在本地定位原文。你可以预览并排除片段，确认后才会随本次回顾发送。</p>
                <button className={buttonClass} type="button" disabled={preparingSupplements} onClick={() => void prepareSupplements()}>
                  {preparingSupplements ? '正在本地核对…' : activePreparation ? '重新预览补读' : '预览补读建议'}
                </button>
                {supplementFeedback && <p role="status" className="text-gm-text-secondary">{supplementFeedback}</p>}
                {!!supplementPreparation && !activePreparation && !preparingSupplements
                  && <p className="text-gm-text-secondary">选材或回顾选项已变化，请重新预览补读。</p>}
                {activePreparation && <>
                  {activePreparation.result.covered > 0 && <p className="text-gm-text-secondary">已有原文覆盖 {activePreparation.result.covered} 条标注，无需重复补入。</p>}
                  {activePreparation.result.notices.map(notice => <p key={notice} className="text-gm-text-secondary">{notice}</p>)}
                  {!activePreparation.result.candidates.length && <p className="text-gm-text-secondary">没有适合自动补入的原文。原来的标注仍会保留。</p>}
                  {activePreparation.result.candidates.map(candidate => {
                    const id = candidate.material.id
                    const fit = activeFit?.included.some(item => item.id === id)
                    return <div className={`${sourceClass} space-y-2 p-3`} key={id}>
                      <label className="flex items-start gap-2">
                        <input className="mt-1 shrink-0" type="checkbox" checked={activePreparation.checked.has(id)} onChange={event => {
                          const next = new Set(activePreparation.checked)
                          if (event.target.checked) next.add(id); else next.delete(id)
                          setSupplementApproval(null)
                          setSupplementPreparation({ ...activePreparation, checked: next })
                        }} />
                        <span className="min-w-0 break-words">{candidate.fileName}{candidate.sectionTitle && ` · ${candidate.sectionTitle}`} · {candidate.fromLine === candidate.toLine ? candidate.fromLine : `${candidate.fromLine}–${candidate.toLine}`} 行
                          {!fit && activePreparation.checked.has(id) && <span className="block text-micro text-gm-text-secondary">本次不发送</span>}</span>
                      </label>
                      <details>
                        <summary className="cursor-pointer text-gm-text-secondary">查看本次正文</summary>
                        <pre className={snippetClass}>{candidate.material.text}</pre>
                      </details>
                    </div>
                  })}
                  {!!activeFit?.omitted && <p role="status" className="text-gm-text-secondary">
                    {activeFit.reason === 'base-compaction'
                      ? '原材料已需分批提炼，本次不额外补入原文。'
                      : activeFit.reason === 'base-invalid'
                        ? '当前原材料或补充要求超出处理范围，本次不额外补入原文。'
                        : `${activeFit.omitted} 段未通过完整片段或篇幅限制，原材料不受影响。`}
                  </p>}
                  {!!activeFit?.included.length && <div className={rowClass}>
                    {approvedSupplements
                      ? <><span role="status">已确认本次补入 {approvedSupplements.materials.length} 段</span>
                        <button type="button" className={buttonClass} onClick={() => setSupplementApproval(null)}>撤销确认</button></>
                      : <button type="button" className={buttonClass} onClick={confirmSupplements}>确认补入 {activeFit.included.length} 段</button>}
                  </div>}
                </>}
              </>}
            </section>}
            <div className="space-y-2 border-t border-gm-border-subtle pt-4">
              <label htmlFor="gm-daily-review-paste" className="font-semibold">粘贴记录</label>
              <textarea id="gm-daily-review-paste" className={`block w-full resize-y ${controlClass}`} rows={3} aria-label="粘贴学习记录" value={external} onChange={event => setExternal(event.target.value)} placeholder="粘贴你想放进回顾的学习记录" />
              {external.trim() && <button className={buttonClass} type="button" onClick={() => setExternal('')}>清空记录</button>}
            </div>
          </fieldset>

          </div>
          <fieldset className="gm-dr-options min-w-0 space-y-4 border-gm-border-subtle py-5 md:border-l md:pl-6" style={{ flexBasis: '38%', paddingRight: 6 }} disabled={disabled} aria-label="回顾选项">
            <div className="space-y-4">
            <h3 className="text-body font-semibold">回顾选项</h3>
            <div className="space-y-2">
              <p>回顾模式</p>
              <div className={segments} role="group" aria-label="回顾模式">
                {(['daily','exam'] as const).map(value => <button type="button" key={value} aria-pressed={mode === value} className={choice(mode === value)} onClick={() => setMode(value)}>{value === 'daily' ? '日常' : '备考'}</button>)}
              </div>
            </div>
            <div className="space-y-2">
              <p>内容篇幅</p>
              <div className={segments} role="group" aria-label="内容篇幅">
                {(['short','standard','detailed'] as const).map(value => <button type="button" key={value} aria-pressed={length === value} className={choice(length === value)} onClick={() => setLength(value)}>{{short:'精简',standard:'标准',detailed:'详细'}[value]}</button>)}
              </div>
            </div>
            <label className="flex items-center justify-between">深度思考<input type="checkbox" role="switch" checked={deep} onChange={event => setDeep(event.target.checked)} style={{
              appearance: 'none', width: 34, height: 20, borderRadius: 10, cursor: 'pointer',
              background: `radial-gradient(circle at ${deep ? 24 : 10}px 50%, #fff 7px, transparent 7.5px) var(${deep ? '--gm-primary' : '--gm-border'})`,
            }} /></label>
            <label className="block">补充要求<textarea className={`mt-2 block w-full resize-y ${controlClass}`} rows={3} value={extra} onChange={event => setExtra(event.target.value)} placeholder="例如：多出两道自测题" /></label>
            <details>
              <summary className="cursor-pointer text-gm-text-secondary">学习日分界 · {cutoff}</summary>
              <input aria-label="学习日分界" className={controlClass} type="time" value={cutoff} onChange={event => setCutoff(event.target.value)} />
              {range && <p className="text-micro text-gm-text-secondary">{when(range.startMs)} 至 {when(range.endMs)}，不含结束时刻（{Intl.DateTimeFormat().resolvedOptions().timeZone}）</p>}
            </details>
            </div>
            <section className="space-y-3 border-t border-gm-border-subtle pt-4" aria-label="本次回顾">
              <h3 className="text-body font-semibold">本次回顾</h3>
              <dl className="gm-dr-summary text-gm-text-secondary">
                <div><dt>文档</dt>{' '}<dd>{docs.filter(doc => docSelected.has(doc.id) || doc.sections.some(section => docSelected.has(section.id))).length} 篇 · {docs.reduce((count, doc) => count + doc.sections.filter(section => docSelected.has(section.id)).length, 0)} 节</dd></div>
                <div><dt>AI 对话</dt>{' '}<dd>{selectedChats} 组</dd></div>
                <div><dt>阅读成果</dt>{' '}<dd>{activeSources.filter(item => item.kind !== 'chat' && sourceSelected.has(item.id)).length} 项</dd></div>
                {external.trim() && <div><dt>粘贴记录</dt>{' '}<dd>{external.length} 字</dd></div>}
                {!!approvedSupplements?.materials.length && <div><dt>补读</dt>{' '}<dd>{approvedSupplements.materials.length} 段</dd></div>}
              </dl>
              {!running && !finishing && <>
                {status && <p role="status" className="break-words">{status}</p>}
                {reasoningNote && <p className="text-gm-text-secondary">{reasoningNote}</p>}
                {(error || budgetError) && <p role="alert" className="gm-daily-review-error text-gm-error">{error || budgetError}</p>}
                <div className="flex flex-wrap items-center gap-2">
                  <button type="button" className={primaryClass} disabled={!range || !materials.length || loading || pendingFile || preparingSupplements || (!staleDestination && budgetPending)} onClick={() => void generate()}>{draftId || error ? '重新生成' : '生成回顾'}</button>
                  {draftId && <button className={buttonClass} type="button" onClick={() => { useEditorStore.getState().setActiveTab(draftId); onClose() }}>查看草稿</button>}
                </div>
              </>}
            </section>
          </fieldset>
          </div>
          {(running || finishing) && <div className="absolute inset-0 flex flex-col items-center justify-center gap-4 text-center" style={{ backdropFilter: 'blur(8px)', background: 'color-mix(in srgb, var(--gm-settings-modal-bg) 70%, transparent)' }}>
            <History size={28} className="text-gm-primary" aria-hidden="true" />
            <strong className="text-lg">{finishing ? '回顾已生成' : '正在生成今日回顾'}</strong>
            <div role="progressbar" aria-label="今日回顾生成进度" className="overflow-hidden rounded-full bg-gm-primary-subtle" style={{ width: 'min(280px, 80%)', height: 5 }}>
              {finishing
                ? <motion.div key="complete" className="h-full rounded-full bg-gm-primary" style={{ transformOrigin: 'left' }}
                    initial={{ scaleX: 0 }} animate={{ scaleX: 1 }} transition={{ duration: 0.32 }} onAnimationComplete={() => setFinishing(false)} />
                : <motion.div key="pending" className="h-full rounded-full" style={{ width: '42%', background: 'linear-gradient(90deg, transparent, var(--gm-primary) 35% 65%, transparent)' }}
                    animate={{ x: reducedMotion ? '70%' : ['-22%', '160%', '-22%'] }} transition={{ duration: 2.4, repeat: Infinity, ease: 'easeInOut' }} />}
            </div>
            <p role="status" className="text-caption text-gm-text-secondary">{status === '正在生成回顾' ? (draftId ? '正在撰写回顾' : '正在等待模型回复') : status}</p>
            {reasoningNote && <p role="status" className="max-w-[32rem] px-4 text-caption text-gm-text-secondary">{reasoningNote}</p>}
            <button disabled={finishing} type="button" className="rounded-md px-3 py-2 text-caption text-gm-text-secondary hover:bg-gm-surface-hover disabled:invisible" onClick={() => control.current?.abort()}>停止生成</button>
          </div>}
        </div>
      </div>
      </div>
    </dialog>, document.body,
  )
}
