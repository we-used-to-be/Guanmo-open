import { recordModelContextOverflow } from '@/services/ai/modelCapabilities'
import './dailyReview.css'
import { reviewRuntimeContext, getReviewContextRevision, subscribeReviewContextChanges } from '@/services/ai/reviewModelContext'
import { getReviewWebEpoch, subscribeReviewWebEpoch } from '@/services/ai/reviewCredentialEpoch'
import { reviewCacheRecipient, sessionReviewSummaryCache } from '@/services/dailyReview/summaryCache'
import type { AiConfig } from '@/services/ai/types'
import { AnimatePresence, motion, useIsPresent, useReducedMotion } from 'motion/react'
import { BookOpen, History, X } from 'lucide-react'
import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import { ReviewMaterialItem } from './ReviewMaterialItem'
import { SegmentedTabs } from '@/components/common/SegmentedTabs'
import {
  getRememberedReviewDialogDraft, rememberReviewDialogDraft, rememberReviewSourceChoices, revalidateReviewSourceChoices,
} from '@/services/dailyReview/dialogDraft'
import { createChatProvider, isLocalApi } from '@/services/ai/aiClient'
import { normalizeRequestTimeoutMs } from '@/services/requestTimeout'
import { hasApiCredential } from '@/services/apiConnection'
import { ensureChatSecretsHydrated } from '@/services/settingsSecrets'
import { isChatCredentialWritePending, subscribeChatCredentialMutation, useSettingsStore } from '@/stores/settingsStore'
import { openFile } from '@/services/fileSystem'
import { formatFileSize, parseFileTooLargeError, readMarkdownFileForOpen } from '@/services/markdownFileOpenPolicy'
import { useEditorStore } from '@/stores/editorStore'
import { isTauri, reviewDocumentAccessible } from '@/hooks/useTauri'
import { currentReviewDay, DEFAULT_REVIEW_CUTOFF, isReviewCutoff, reviewDayRange } from '@/services/dailyReview/date'
import { collectReviewMaterials, recentReviewSuggestions, reviewDocumentPathKey, type ReviewMaterial } from '@/services/dailyReview/collector'
import { groupReviewChats } from '@/services/dailyReview/chatGroups'
import { canDisableReviewReasoning, estimateReviewInput, fitReviewSupplements, getDailyReviewError, runDailyReview } from '@/services/dailyReview/runner'
import { createDailyReviewDraft } from '@/services/dailyReview/draft'
import { isDailyReviewDocument } from '@/services/dailyReview/marker'
import { createReviewDocument, selectedReviewDocumentMaterials, type ReviewDocument } from '@/services/dailyReview/sections'
import type { discoverReviewSupplements } from '@/services/dailyReview/supplement'

// Use the app's existing modal, typography and form utilities instead of a new style bundle.
const controlClass = 'rounded-md border border-gm-border bg-gm-canvas px-2 py-1 text-caption text-gm-text'
const buttonClass = 'rounded-md border border-gm-border px-3 py-2 text-caption enabled:hover:bg-gm-surface-hover enabled:active:bg-gm-surface-overlay disabled:opacity-50'
const sectionClass = 'min-w-0 space-y-3'
const sourceClass = 'rounded-lg border border-gm-border-subtle'
const modalInset = { paddingInline: 6 }
const primaryClass = 'gm-daily-review-submit shrink-0 rounded-md px-4 py-2 font-bold gm-primary-action disabled:opacity-50'
const rowClass = 'gm-daily-review-row flex flex-wrap items-center gap-2'
const settingRowClass = 'gm-setting-field flex min-h-[42px] flex-wrap items-center justify-between gap-2'
const settingChoiceClass = 'ml-auto w-[168px]'
const snippetClass = 'max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-md bg-gm-canvas p-2 text-caption'
const PREFS = 'guanmo:daily-review:prefs:v1'
const MODE_CHOICES = [{value:'daily',label:'日常'}, {value:'exam',label:'备考'}] as const
const LENGTH_CHOICES = [{value:'short',label:'精简'}, {value:'standard',label:'标准'}, {value:'detailed',label:'详细'}] as const
type Mode = 'exam' | 'daily'
type Length = 'short' | 'standard' | 'detailed'
function getPreferences(): { mode: Mode; length: Length; cutoff?: string; suggestSupplements: boolean } {
  try {
    const saved = JSON.parse(localStorage.getItem(PREFS) || '{}')
    return {
      mode: saved.mode === 'daily' ? 'daily' : 'exam',
      length: saved.length === 'short' || saved.length === 'detailed' ? saved.length : 'standard',
      cutoff: isReviewCutoff(saved.cutoff) ? saved.cutoff : undefined,
      suggestSupplements: saved.suggestSupplements === true,
    }
  } catch { return { mode: 'exam', length: 'standard', suggestSupplements: false } }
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

type Destination = Pick<AiConfig, 'protocol' | 'provider' | 'baseUrl' | 'chatModel' | 'credentialVersion'>
type SupplementPreparation = {
  scope: object
  budget: ReviewDestinationSnapshot
  result: Awaited<ReturnType<typeof discoverReviewSupplements>>
  checked: ReadonlySet<string>
}
type SupplementApproval = {
  preparation: SupplementPreparation
  materials: readonly ReviewMaterial[]
}

function canPassivelyCheckPath(path: string) {
  // UNC/device paths must still be explicitly opened by the user.
  return !path.replace(/\\/g, '/').startsWith('//') || /^[A-Za-z]:\//.test(reviewDocumentPathKey(path))
}

function isReviewMark(item: ReviewMaterial) {
  return item.kind === 'highlight' || item.kind === 'annotation'
}
// An ordinary chat singleton can be cold or stale on either platform.
function availableReviewConfig(ai: AiConfig | null): AiConfig | null {
  return ai && (hasApiCredential(ai) || isLocalApi(ai.baseUrl)) ? ai : null
}
function reviewConfig(): AiConfig | null {
  return availableReviewConfig(getReviewSettingsSnapshot())
}
const subscribeReviewSettings = (notify: () => void) => {
  const unsubscribe = useSettingsStore.subscribe?.(notify)
  const unsubscribeCredential = subscribeChatCredentialMutation(notify)
  return () => { unsubscribe?.(); unsubscribeCredential() }
}
// Native requests resolve the current stored Key at dispatch time; even a
// no-Key loopback destination must wait for a pending credential mutation.
const getReviewSettingsSnapshot = () => isTauri() && isChatCredentialWritePending()
  ? null : useSettingsStore.getState().ai ?? null

function recipientOf(config: AiConfig | null): Destination | null {
  if (!config?.chatModel || !config.baseUrl) return null
  const { protocol, provider, baseUrl, chatModel } = config
  return { protocol, provider, baseUrl, chatModel, credentialVersion: config.credentialVersion }
}
function sameRecipient(a: Destination | null, b: Destination | null): boolean {
  if (a === null || b === null) return a === b
  return a.protocol === b.protocol && a.provider === b.provider
    && a.baseUrl === b.baseUrl && a.chatModel === b.chatModel && a.credentialVersion === b.credentialVersion
}
function reviewDestination(config: AiConfig | null) {
  const limits = reviewRuntimeContext(config)
  return { recipient: recipientOf(config), window: config ? limits.effectiveWindow : undefined,
    modelWindow: limits.modelWindow, maxOutputTokens: limits.maxOutputTokens,
    webEpoch: isTauri() ? undefined : getReviewWebEpoch() }
}
type ReviewDestinationSnapshot = ReturnType<typeof reviewDestination>
function sameDestination(a: ReviewDestinationSnapshot, b: ReviewDestinationSnapshot) {
  return sameRecipient(a.recipient, b.recipient) && a.window === b.window &&
    a.maxOutputTokens === b.maxOutputTokens && a.modelWindow === b.modelWindow && a.webEpoch === b.webEpoch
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

const designReferences = [
  ['主动回忆与反馈', 'Yang 等（2021） · 课堂测验元分析', 'https://pubmed.ncbi.nlm.nih.gov/33683913/'],
  ['理解变化与未解疑问', '普渡大学 · 一分钟反思', 'https://www.purdue.edu/activelearning/Need%20Help/ALCOP%20-%20Minute%20Paper%20Handout.pdf'],
  ['间隔复习与深入解释', '美国教育科学研究院 · 学习实践指南', 'https://ies.ed.gov/ncee/WWC/Docs/PracticeGuide/20072004.pdf'],
] as const

function DesignReferences() {
  const [open, setOpen] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  return (
    <div className="relative ml-auto" onMouseEnter={() => setOpen(true)}
      onMouseLeave={event => {
        if (!event.currentTarget.contains(document.activeElement)) setOpen(false)
      }}
      onBlur={event => {
        if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false)
      }}
      onKeyDown={event => {
        if (open && event.key === 'Escape') {
          event.preventDefault()
          event.stopPropagation()
          trigger.current?.focus()
          setOpen(false)
        }
      }}>
      <button ref={trigger} type="button" aria-expanded={open} aria-controls="gm-review-references"
        className="inline-flex h-8 items-center gap-1 rounded-md px-2 text-caption text-gm-text-secondary hover:bg-gm-surface-hover"
        onFocus={() => setOpen(true)} onClick={() => setOpen(true)}>
        <BookOpen size={15} aria-hidden="true" />设计参考
      </button>
      <div hidden={!open} id="gm-review-references" className="absolute right-0 top-full z-50 w-[min(300px,calc(100vw-112px))] pt-1">
        <div className="max-h-[60dvh] overflow-auto rounded-xl border border-gm-border bg-gm-surface p-2 text-caption shadow-lg">
          {designReferences.map(([topic, source, href]) => (
            <a key={href} href={href} target="_blank" rel="noopener noreferrer"
              className="block rounded-md p-2 text-gm-text hover:bg-gm-surface-hover">
              <span className="block font-medium">{topic}</span>
              <span className="text-gm-primary underline underline-offset-2">{source}</span>
            </a>
          ))}
        </div>
      </div>
    </div>
  )
}

export function DailyReviewDialog({ onClose }: { onClose: () => void }) {
  const dlg = useRef<HTMLDialogElement>(null)
  const returnFocus = useRef<HTMLElement | null>(null)
  const closeTimer = useRef<number | null>(null)
  const [closing, setClosing] = useState(false)
  const control = useRef<AbortController | null>(null)
  const supplementControl = useRef<AbortController | null>(null)
  const mounted = useRef(false)
  const credentialHydration = useRef<'pending' | 'ready' | 'failed'>('pending')
  const [initial] = useState(getPreferences)
  const [initialDraft] = useState(getRememberedReviewDialogDraft)
  const sourceChoicesToRestore = useRef(initialDraft?.sources)
  const [restoringDocuments, setRestoringDocuments] = useState(() => Boolean(initialDraft?.documents.length))
  const [restorationNotice, setRestorationNotice] = useState('')
  const [restoredSourcesChanged, setRestoredSourcesChanged] = useState(false)
  const [uncertainExclusionRange, setUncertainExclusionRange] = useState(initialDraft?.uncertainExclusionRange)
  const [mode, setMode] = useState<Mode>(initial.mode)
  const [length, setLength] = useState<Length>(initial.length)
  const [savedCutoff, setSavedCutoff] = useState(initial.cutoff)
  const cutoff = savedCutoff ?? DEFAULT_REVIEW_CUTOFF
  const [day, setDay] = useState(() => initialDraft?.day || currentReviewDay(cutoff))
  const [loading, setLoading] = useState(true)
  const [loadedRange, setLoadedRange] = useState('')
  const [warning, setWarning] = useState<string[]>([])
  const [error, setError] = useState('')
  const [sources, setSources] = useState<ReviewMaterial[]>([])
  const [sourceSelected, setSourceSelected] = useState<Set<string>>(() => new Set())
  const [sourceExcluded, setSourceExcluded] = useState<Set<string>>(() => new Set())
  const [removedDocumentPaths, setRemovedDocumentPaths] = useState(() => initialDraft?.removedDocumentPaths ?? new Set<string>())
  const [suggestSupplements, setSuggestSupplements] = useState(initial.suggestSupplements)
  const [supplementPreparation, setSupplementPreparation] = useState<SupplementPreparation | null>(null)
  const [supplementApproval, setSupplementApproval] = useState<SupplementApproval | null>(null)
  const [preparingScope, setPreparingScope] = useState<object | null>(null)
  const [supplementFeedback, setSupplementFeedback] = useState('')
  const [docs, setDocs] = useState<ReviewDocument[]>([])
  const [docSelected, setDocSelected] = useState<Set<string>>(() => new Set())
  const [external, setExternal] = useState(initialDraft?.external ?? '')
  const [chatSearch, setChatSearch] = useState(initialDraft?.chatSearch ?? '')
  const [extra, setExtra] = useState(initialDraft?.extra ?? '')
  const [pendingFile, setPendingFile] = useState(false)
  const pendingFileRef = useRef(false)
  const [running, setRunning] = useState(false)
  const [status, setStatus] = useState('')
  const [draftId, setDraftId] = useState('')
  const [displayConfig, setDisplayConfig] = useState(() => reviewDestination(reviewConfig()))
  const { recipient, window: shownWindow, maxOutputTokens: shownOutput } = displayConfig
  const liveSettings = useSyncExternalStore(subscribeReviewSettings, getReviewSettingsSnapshot)
  useSyncExternalStore(subscribeReviewContextChanges, getReviewContextRevision)
  useSyncExternalStore(subscribeReviewWebEpoch, getReviewWebEpoch)
  const liveConfig = availableReviewConfig(liveSettings)
  const staleDestination = !sameDestination(displayConfig, reviewDestination(liveConfig))
  const recent = useEditorStore(state => state.recentFiles)
  const range = useMemo(() => {
    try { return reviewDayRange(day, cutoff) } catch { return null }
  }, [day, cutoff])
  const rangeKey = range ? `${range.startMs}:${range.endMs}` : ''
  const activeSources = loadedRange === rangeKey ? sources : EMPTY_MATERIALS
  const uncertainExclusion = Boolean(rangeKey && uncertainExclusionRange === rangeKey)
  const recentCandidates = useMemo(() => range ? recentReviewSuggestions(range, recent) : [], [range, recent])
  const candidates = useMemo(() => recentCandidates.filter(item => canPassivelyCheckPath(item.path)), [recentCandidates])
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
  // The runner decides whether the configured adapter and output room can use reasoning.
  const supplementOptions = useMemo(() => ({ date: day, mode, length, deep: true, extra }), [day, mode, length, extra])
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
    supplementOptions, activePreparation.budget.window!, activePreparation.budget.maxOutputTokens,
  ) : null, [activePreparation, materials, supplementOptions])
  const approvedSupplements = supplementApproval?.preparation === activePreparation ? supplementApproval : null
  const deferredMaterials = useDeferredValue(materials)
  const deferredOptions = useDeferredValue(supplementOptions)
  const budgetPending = deferredMaterials !== materials || deferredOptions !== supplementOptions
  const budgetError = useMemo(() => {
    // Never validate against a changed configuration until it has been acknowledged.
    if (!recipient || shownWindow === undefined || staleDestination || !range || !deferredMaterials.length || budgetPending) return null
    try {
      estimateReviewInput([...deferredMaterials, ...(approvedSupplements?.materials ?? [])], deferredOptions, shownWindow, shownOutput)
      return ''
    } catch (cause) { return getDailyReviewError(cause) }
  }, [recipient, shownWindow, shownOutput, staleDestination, deferredMaterials, approvedSupplements, deferredOptions, range, budgetPending])

  useEffect(() => {
    return () => { supplementControl.current?.abort() }
  }, [supplementScope])

  const hydrateReviewConfig = useCallback(() => {
    credentialHydration.current = 'pending'
    void ensureChatSecretsHydrated().then(() => {
      if (!mounted.current) return
      credentialHydration.current = 'ready'
      setDisplayConfig(previous => previous.recipient ? previous : reviewDestination(reviewConfig()))
      setStatus(previous => previous === '正在核对 AI 配置，请稍后再生成。' ? 'AI 配置已核对，请再次点击生成。' : previous)
    }).catch(() => {
      if (!mounted.current) return
      credentialHydration.current = 'failed'
      setStatus(previous => previous === '正在核对 AI 配置，请稍后再生成。' ? '' : previous)
      setError('无法加载 AI 配置，请检查设置后重试。')
    })
  }, [])
  useEffect(() => {
    mounted.current = true
    const dialog = dlg.current
    const active = document.activeElement
    if (active instanceof HTMLElement && !dialog?.contains(active)) returnFocus.current = active
    dialog?.showModal()
    if (isTauri()) hydrateReviewConfig()
    return () => {
      mounted.current = false
      if (closeTimer.current !== null) window.clearTimeout(closeTimer.current)
      control.current?.abort()
      supplementControl.current?.abort()
      const target = returnFocus.current
      if (!dialog?.isConnected && target?.isConnected && document.activeElement === document.body &&
          !document.querySelector('dialog[open]')) target.focus({ preventScroll: true })
    }
  }, [hydrateReviewConfig])
  useEffect(() => {
    try { localStorage.setItem(PREFS, JSON.stringify({ mode, length, cutoff: savedCutoff, suggestSupplements })) } catch { /* preferences are optional */ }
  }, [mode, length, savedCutoff, suggestSupplements])
  useEffect(() => {
    setSources([])
    setLoadedRange('')
    setWarning([])
    setSourceSelected(new Set())
    setSourceExcluded(new Set())
    setRestoredSourcesChanged(false)
    if (sourceChoicesToRestore.current?.rangeKey !== rangeKey) sourceChoicesToRestore.current = undefined
    if (!range || !isTauri()) { setLoading(false); return }
    const controller = new AbortController()
    setLoading(true)
    void collectReviewMaterials(range, controller.signal).then(
      result => {
        if (controller.signal.aborted) return
        const remembered = sourceChoicesToRestore.current
        if (remembered?.rangeKey === rangeKey) {
          const restored = revalidateReviewSourceChoices(remembered, result.materials)
          sourceChoicesToRestore.current = undefined
          setSourceSelected(restored.selected)
          setSourceExcluded(restored.excluded)
          setRestoredSourcesChanged(restored.omitted)
          if (restored.excludedPaths.size) setRemovedDocumentPaths(previous => new Set([...previous,...restored.excludedPaths]))
          if (restored.uncertainExclusion) setUncertainExclusionRange(rangeKey)
        }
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
  useEffect(() => {
    if (!initialDraft?.documents.length) return
    const controller = new AbortController()
    void (async () => {
      const restored: ReviewDocument[] = []
      const choices = new Set<string>()
      let omitted = 0
      const omittedPaths = new Set<string>()
      const omit = (document: ReviewDocument) => {
        omitted++
        if (document.sourcePath) omittedPaths.add(document.sourcePath)
      }
      for (const doc of initialDraft.documents) {
        if (controller.signal.aborted) return
        try {
          if (doc.sourcePath) {
            // Only paths explicitly chosen in this draft, only via the normal
            // read path. No regrant, network-share probe, or background reader.
            if (isTauri() && !canPassivelyCheckPath(doc.sourcePath)) { omit(doc); continue }
            if (await readMarkdownFileForOpen(doc.sourcePath) !== doc.text) { omit(doc); continue }
          }
          if (controller.signal.aborted) return
          if (!doc.text.trim() || isDailyReviewDocument(doc.text)) { omit(doc); continue }
          restored.push(doc)
          for (const id of doc.sections.length ? doc.sections.map(section => section.id) : [doc.id]) {
            if (initialDraft.documentChoices.has(id)) choices.add(id)
          }
        } catch {
          if (controller.signal.aborted) return
          omit(doc)
        }
      }
      if (controller.signal.aborted) return
      setDocs(restored)
      setDocSelected(choices)
      if (omittedPaths.size) setRemovedDocumentPaths(previous => new Set([...previous, ...omittedPaths]))
      if (omitted) setRestorationNotice(`${omitted} 篇文档已变更或无法重新读取，未恢复其选材。可重新添加并选取章节。`)
      setRestoringDocuments(false)
    })()
    return () => controller.abort()
  }, [initialDraft])

  function chooseDay(value: string) {
    if (value === day) return
    sourceChoicesToRestore.current = undefined
    setChatSearch('')
    setUncertainExclusionRange(undefined)
    setDay(value)
  }

  function closeReview() {
    if (closeTimer.current !== null) return
    const validDay = range ? day : (initialDraft?.day ?? currentReviewDay(cutoff))
    rememberReviewDialogDraft({
      day: validDay, external, chatSearch, extra,
      documents: restoringDocuments ? initialDraft?.documents ?? [] : docs,
      documentChoices: new Set(restoringDocuments ? initialDraft?.documentChoices : docSelected),
      removedDocumentPaths: new Set(removedDocumentPaths),
      uncertainExclusionRange,
      sources: rangeKey && loadedRange === rangeKey
        ? rememberReviewSourceChoices(rangeKey, activeSources, sourceSelected, sourceExcluded)
        : sourceChoicesToRestore.current,
    })
    control.current?.abort()
    supplementControl.current?.abort()
    dlg.current?.firstElementChild?.setAttribute('inert', '')
    setClosing(true)
    closeTimer.current = window.setTimeout(onClose, reducedMotion ? 0 : 200)
  }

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
    if (!suggestSupplements || !selectedMarks.length || preparingSupplements || restoringDocuments || uncertainExclusion || loading || pendingFile || running || !isTauri()) return
    setSupplementFeedback('')
    const config = reviewConfig()
    const budget = reviewDestination(config)
    const target = budget.recipient
    if (!config || !target || target.protocol !== 'openai-chat' || !visibleEndpoint(target)) {
      setSupplementFeedback('请先配置 AI 模型，以核对可加入的篇幅。没有读取原文。')
      return
    }
    if (!sameDestination(displayConfig, budget)) {
      clearSupplementPreparation()
      setDisplayConfig(budget)
      setSupplementFeedback('AI 连接设置已变更，没有读取原文。请核对 AI 设置后重新预览。')
      return
    }
    const preflight = fitReviewSupplements(materials, EMPTY_MATERIALS, supplementOptions, budget.window!, budget.maxOutputTokens)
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
          scope: supplementScope, budget, result,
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
    const budget = reviewDestination(config)
    if (!config || !sameDestination(activePreparation.budget, budget)) {
      clearSupplementPreparation()
      setDisplayConfig(budget)
      setSupplementFeedback('AI 连接设置已变更，未发送资料。请核对 AI 设置后重新预览补读。')
      return
    }
    // This list references the exact shown local snapshot, not mutable file paths.
    setSupplementApproval({ preparation: activePreparation, materials: activeFit.included.slice() })
    setSupplementFeedback('')
  }

  async function generate() {
    if (control.current || running || loading || restoringDocuments || pendingFile || preparingSupplements || !range || !materials.length) return
    setError('')
    if (isTauri() && isChatCredentialWritePending()) {
      setError('AI 凭据正在更新，请稍后重试。')
      return
    }
    if (isTauri() && credentialHydration.current !== 'ready') {
      if (credentialHydration.current === 'failed') hydrateReviewConfig()
      setStatus('正在核对 AI 配置，请稍后再生成。')
      return
    }
    const config = reviewConfig()
    const budget = reviewDestination(config)
    const currentRecipient = budget.recipient
    if (!sameDestination(displayConfig, budget)) {
      clearSupplementPreparation()
      setDisplayConfig(budget)
      setStatus('AI 配置已变更，资料尚未发送。请先核对 AI 设置，再次点击生成。')
      return
    }
    if (budgetPending || budgetError) {
      setError(budgetError || '正在核对材料篇幅，请稍后再生成。')
      return
    }
    const host = dlg.current
    if (!config || !currentRecipient || config.protocol !== 'openai-chat' || !visibleEndpoint(recipient) || !host?.open) {
      setError('请先在设置中配置并启用 AI 对话模型。')
      return
    }
    if (approvedSupplements && !sameDestination(approvedSupplements.preparation.budget, budget)) {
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
    let client: ReturnType<typeof createChatProvider>
    try {
      client = createChatProvider({ ...config, timeout: normalizeRequestTimeoutMs(config.timeout) })
    } catch {
      setError('无法初始化所选模型，请检查模型和接口设置。尚未发送材料。')
      return
    }
    let reportedWindow: number | undefined
    const runtime = { client, window: budget.window!, modelWindow: budget.modelWindow, maxOutputTokens: budget.maxOutputTokens,
      summaryReuse: { cache: sessionReviewSummaryCache, recipient: reviewCacheRecipient(config, budget.webEpoch) },
      stream: config.streamEnabled, authorizationHost: host,
      canDisableReasoning: canDisableReviewReasoning(config),
      resizeOnFirstOverflow:isTauri(), observeOverflow: (reported?: number) => {
        if (reported !== undefined) reportedWindow = Math.min(reportedWindow ?? reported, reported)
      } }
    const controller = new AbortController()
    control.current = controller
    // Credentials can rotate while a batch is in flight: never dispatch the next
    // batch against a new identity just because the endpoint string is unchanged.
    const checkDestination = () => {
      if (!sameDestination(budget, reviewDestination(reviewConfig()))) controller.abort()
    }
    const unsub = [subscribeReviewSettings(checkDestination), subscribeReviewContextChanges(checkDestination), subscribeReviewWebEpoch(checkDestination)]
    controller.signal.addEventListener('abort', () => {
      if (control.current !== controller) return
      control.current = null
      if (!mounted.current) return
      setRunning(false)
      setStatus(draft ? '已停止，保留已生成的草稿。' : '已停止，尚未生成草稿。')
    }, { once: true })
    setRunning(true)
    setStatus('正在整理已选材料…')
    setDraftId('')
    let draft: ReturnType<typeof createDailyReviewDraft> | undefined
    try {
      if (!isTauri()) {
        // Load Web authorization lazily: desktop builds must not load the Web
        // credential storage module. No material is sent until it has passed.
        // A desktop binary without its Tauri bridge is not a Web deployment.
        // Fail closed; the compile-time guard also removes Web storage code
        // from production desktop bundles, rather than merely deferring it.
        let permitted = false
        if (import.meta.env.MODE === 'web' || import.meta.env.DEV) {
          const { canUseWebReviewConnection } = await import('@/web/webAiClient')
          permitted = canUseWebReviewConnection(config)
        }
        checkDestination()
        if (controller.signal.aborted) return
        if (!permitted) {
          setError('请检查 Web 模型地址或绑定的 API Key。尚未发送材料。')
          setStatus('')
          return
        }
      }
      const write = (markdown: string) => {
        if (controller.signal.aborted || control.current !== controller) return
        if (!draft) {
          draft = createDailyReviewDraft(day, controller)
          setDraftId(draft.tabId)
        }
        if (!draft.update(markdown)) { controller.abort(); return }
      }
      const result = await runDailyReview({
        materials: materialsForRun, hasApprovedSupplements: approvedForRun.length > 0, ...supplementOptions, signal: controller.signal,
        onUpdate: markdown => write(markdown),
        onStatus: message => {
          if (control.current === controller && !controller.signal.aborted) setStatus(message)
        },
      }, runtime)
      if (control.current !== controller) return
      write(result)
      if (control.current !== controller) return
      setStatus('回顾已生成，可在新标签页中继续编辑。')
    } catch (cause) {
      if (!mounted.current || control.current !== controller) return
      if (draft) setStatus('回顾未完成，已保留收到的草稿。' + getDailyReviewError(cause))
      else {
        setError(getDailyReviewError(cause))
        setStatus('')
      }
    } finally {
      unsub.forEach(stop => stop())
      // This run already has frozen recipient + budget and its own bounded
      // split/recovery. Record only after it finishes, for subsequent runs.
      if (reportedWindow !== undefined && isTauri() && !controller.signal.aborted &&
        sameDestination(budget, reviewDestination(reviewConfig()))) {
        recordModelContextOverflow(config, budget.window!, reportedWindow)
        if (mounted.current) setDisplayConfig(reviewDestination(config))
      }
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
  const regionMotion = (delay: number) => ({
    initial: reducedMotion ? false as const : { opacity: 0.35, y: 10 },
    animate: { opacity: 1, y: 0 },
    transition: { duration: reducedMotion ? 0 : 0.22, delay: reducedMotion ? 0 : delay, ease: [0.23, 1, 0.32, 1] as const },
  })
  const webOnly = !isTauri()
  return createPortal(
    <dialog ref={dlg} data-own-shortcuts="" data-daily-review-authorization-host className={`gm-daily-review gm-settings-mask gm-ai-shortcut-dialog-mask gm-modal-scrim fixed inset-0 m-auto border-0 p-0 motion-reduce:!animate-none ${closing ? 'is-closing' : ''}`} style={{ width: '100vw', height: '100dvh', maxWidth: 'none', maxHeight: 'none' }} aria-labelledby="gm-daily-review-title"
      onKeyDownCapture={event => { if (closing) { event.preventDefault(); event.stopPropagation() } }}
      onClose={closeReview} onCancel={event => { event.preventDefault(); closeReview() }}
      onMouseDown={event => { if (event.target === event.currentTarget) closeReview() }}>
      <div className={`gm-settings-modal gm-ai-shortcut-dialog-panel gm-modal-panel absolute inset-0 m-auto motion-reduce:!animate-none ${closing ? 'is-closing' : ''}`} style={{ width: 'min(880px, calc(100vw - 24px))', height: 'fit-content', maxHeight: 'none' }}>
      <div className="gm-daily-review-shell flex flex-col overflow-hidden" style={{ height: 'min(640px, calc(100dvh - 28px))' }}>
        <header className="flex shrink-0 items-center justify-between gap-3 border-b border-gm-border-subtle pb-3" style={modalInset}>
          <h2 className="flex items-center gap-2 font-semibold" style={{ fontSize: 20, lineHeight: 1.3 }} id="gm-daily-review-title"><History size={20} className="text-gm-primary" aria-hidden="true" />今日回顾</h2>
          <button className="order-last gm-icon-action h-8 w-8 shrink-0" type="button" aria-label="关闭今日回顾" onClick={closeReview}>
            <X size={17} aria-hidden="true" />
          </button>
          <DesignReferences />
        </header>
        <div className="relative min-h-0 flex-1">
          <div ref={node => { if (node) node.inert = running }} className="gm-daily-review-scroll h-full overflow-y-auto text-caption md:flex md:overflow-hidden">
          <motion.div {...regionMotion(0.14)} className="min-w-0 flex-1 space-y-6 py-5 md:overflow-y-auto" style={{ paddingLeft: 6, paddingRight: 'clamp(6px, 2vw, 24px)' }}>
          <fieldset className={sectionClass} disabled={disabled}>
            <legend className="font-semibold text-body">学习日期</legend>
            <div className={rowClass}>
              <button className={`${buttonClass} ${day === today ? 'bg-gm-primary-subtle text-gm-primary' : ''}`} type="button" aria-pressed={day === today} onClick={() => chooseDay(today)}>今天</button>
              <button className={`${buttonClass} ${day === yesterday ? 'bg-gm-primary-subtle text-gm-primary' : ''}`} type="button" aria-pressed={day === yesterday} onClick={() => chooseDay(yesterday)}>昨天</button>
              <input className={controlClass} type="date" aria-label="学习日期" value={day} onChange={event => chooseDay(event.target.value)} />
            </div>
            {!range && <p role="alert" className="text-gm-error">请选择有效的日期和分界时间。</p>}
          </fieldset>

          <fieldset className={sectionClass} disabled={disabled}>
            <legend className="font-semibold text-body">文档</legend>
            <div className={rowClass}>
              <button className={buttonClass} type="button" disabled={restoringDocuments} onClick={() => void loadDocument()}>{pendingFile ? '正在读取…' : '添加文档'}</button>
            </div>
            {webOnly && !docs.length && !external.trim() && <p className="text-gm-text-secondary">网页版不能读取本机学习记录。</p>}
            {restoringDocuments && <p role="status" className="text-gm-text-secondary">正在核对上次选取的文档…</p>}
            {restorationNotice && <p role="status" className="text-gm-text-secondary">{restorationNotice}</p>}
            {checkingFiles && <p role="status" className="text-gm-text-secondary">正在检查文档可访问性…</p>}
            {fileCheckFailed && <p role="status" className="text-gm-text-secondary">部分文档无法检查访问权限，可通过文件选择器添加。</p>}
            {!webOnly && recentCandidates.length !== candidates.length && <p className="text-gm-text-secondary">网络共享文档请通过文件选择器添加。</p>}
            <div className="flex flex-wrap gap-2" aria-label="文档选择">
              {suggestions.map(item => {
                const selected = docs.some(doc => doc.sourcePath && reviewDocumentPathKey(doc.sourcePath) === reviewDocumentPathKey(item.path))
                return <button key={item.path} title={item.path} aria-pressed={selected} disabled={pendingFile || restoringDocuments} className={`${buttonClass} ${selected ? 'bg-gm-primary-subtle text-gm-primary' : ''}`} type="button" onClick={() => void loadDocument(item.path, item.name)}>{item.name}</button>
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
              {restoredSourcesChanged && <p role="status" className="text-gm-text-secondary">部分学习记录已变更或不可用，未恢复其选择。</p>}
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
                <button className={buttonClass} type="button" disabled={preparingSupplements || restoringDocuments || loading || uncertainExclusion} onClick={() => void prepareSupplements()}>
                  {preparingSupplements ? '正在本地核对…' : activePreparation ? '重新预览补读' : '预览补读建议'}
                </button>
                {uncertainExclusion && <p role="status" className="text-gm-text-secondary">有先前排除的标注已变更，无法确认原位置。本次仍可使用已选材料，不自动补入原文。</p>}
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

          </motion.div>
          <motion.fieldset {...regionMotion(0.21)} className="gm-dr-options min-w-0 space-y-4 border-gm-border-subtle py-5 md:border-l md:pl-6" style={{ flexBasis: '38%', paddingRight: 6 }} disabled={disabled} aria-label="设置">
            <div className="space-y-3">
              <h3 className="text-body font-semibold">设置</h3>
              <div className={settingRowClass}>
                <span className="text-body font-medium">回顾模式</span>
                <SegmentedTabs ariaLabel="回顾模式" className={settingChoiceClass} items={MODE_CHOICES} value={mode} onChange={setMode} disabled={disabled} />
              </div>
              <div className={settingRowClass}>
                <span className="text-body font-medium">内容篇幅</span>
                <SegmentedTabs ariaLabel="内容篇幅" className={settingChoiceClass} items={LENGTH_CHOICES} value={length} onChange={setLength} disabled={disabled} />
              </div>
              <label className={`${settingRowClass} text-body font-medium`} htmlFor="gm-daily-review-cutoff">学习日分界
                <input id="gm-daily-review-cutoff" className={`${controlClass} gm-dr-cutoff ml-auto h-8 font-normal tabular-nums`} type="time" lang="zh-CN" value={cutoff} onChange={event => {
                  if (isReviewCutoff(event.target.value)) {
                    sourceChoicesToRestore.current = undefined
                    setChatSearch('')
                    setUncertainExclusionRange(undefined)
                    setSavedCutoff(event.target.value)
                  }
                }} />
              </label>
              <label className="block">补充要求<textarea className={`mt-2 block w-full resize-y ${controlClass}`} rows={3} value={extra} onChange={event => setExtra(event.target.value)} placeholder="例如：多出两道自测题" /></label>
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
              {!running && <>
                {status && <p role="status" className="break-words">{status}</p>}
                {(error || budgetError) && <p role="alert" className="gm-daily-review-error text-gm-error">{error || budgetError}</p>}
                <div className="flex flex-wrap items-center gap-2">
                  <button type="button" className={primaryClass} disabled={!range || !materials.length || loading || restoringDocuments || pendingFile || preparingSupplements || (!staleDestination && budgetPending)} onClick={() => void generate()}>{draftId || error ? '重新生成' : '生成回顾'}</button>
                  {draftId && <button className={buttonClass} type="button" onClick={() => { useEditorStore.getState().setActiveTab(draftId); closeReview() }}>查看草稿</button>}
                </div>
              </>}
            </section>
          </motion.fieldset>
          </div>
          <AnimatePresence>
            {running && <GenerationOverlay status={status} draftId={draftId} onStop={() => control.current?.abort()} />}
          </AnimatePresence>
        </div>
      </div>
      </div>
    </dialog>, document.body,
  )
}

function GenerationOverlay({ status, draftId, onStop }: { status: string; draftId: string; onStop: () => void }) {
  const present = useIsPresent()
  const reducedMotion = useReducedMotion()
  return (
    <motion.div aria-hidden={!present} className="absolute inset-0 flex flex-col items-center justify-center gap-4 text-center"
      style={{ pointerEvents: present ? 'auto' : 'none', backdropFilter: 'blur(8px)', background: 'color-mix(in srgb, var(--gm-settings-modal-bg) 70%, transparent)' }}
      initial={reducedMotion ? false : { opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
      transition={{ duration: reducedMotion ? 0 : 0.16 }}>
      <History size={28} className="text-gm-primary" aria-hidden="true" />
      <strong className="text-lg">正在生成今日回顾</strong>
      <div role="progressbar" aria-label="今日回顾生成进度" className="overflow-hidden rounded-full bg-gm-primary-subtle" style={{ width: 'min(280px, 80%)', height: 5 }}>
        <motion.div className="h-full rounded-full" style={{ width: '42%', background: 'linear-gradient(90deg, transparent, var(--gm-primary) 35% 65%, transparent)' }}
          animate={{ x: reducedMotion ? '70%' : ['-22%', '160%', '-22%'] }}
          transition={reducedMotion ? { duration: 0 } : { duration: 2.4, repeat: Infinity, ease: 'easeInOut' }} />
      </div>
      <p role="status" className="text-caption text-gm-text-secondary">{status === '正在生成回顾' ? (draftId ? '正在撰写回顾' : '正在等待模型回复') : status}</p>
      <button type="button" className="rounded-md px-3 py-2 text-caption text-gm-text-secondary enabled:hover:bg-gm-surface-hover enabled:active:bg-gm-surface-overlay disabled:opacity-50" disabled={!present} onClick={onStop}>停止生成</button>
    </motion.div>
  )
}
