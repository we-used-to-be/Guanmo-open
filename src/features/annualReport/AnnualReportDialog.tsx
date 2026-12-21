import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { CSSProperties, PointerEvent, ReactNode } from 'react'
import { motion, useReducedMotion } from 'motion/react'
import { ARTIFACT_TYPES, loadAnnualReport } from './annualReportData'
import type { AnnualReport } from './annualReportData'
import { AnnualChart, AnnualIllustration } from './AnnualReportIllustrations'
import type { ReportTone } from './AnnualReportIllustrations'
import './annualReport.css'

const number = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 1 })
const artifactLabels = { summary: '摘要', question_set: '习题集', annotation: 'AI 注释', note: '阅读笔记' } as const
type Stat = { label: string; value: number; unit: string }
type Card = { tone: ReportTone; title: string; value: number | string; unit?: string; caption?: string; deck: string; detail?: ReactNode }

function usageDisplay(seconds: number): Pick<Stat, 'value' | 'unit'> {
  if (seconds < 60) return { value: seconds, unit: '秒' }
  if (seconds < 3600) return { value: Math.floor(seconds / 60), unit: '分钟' }
  return { value: Math.round(seconds / 360) / 10, unit: '小时' }
}

function Numbers({ items }: { items: Stat[] }) {
  return <dl className="dl">{items.map(({ label, value, unit }) => <div key={label}>
    <dt>{label}</dt><dd>{number.format(value)}<span className="subunit">{unit}</span></dd>
  </div>)}</dl>
}

function reportCards(data: AnnualReport): Card[] {
  const cutoffMonth = Number(data.throughDate.slice(5, 7))
  const cards: Card[] = [{ tone: 'cover', title: '字里行间，星河流转', value: String(data.year), caption: '年度报告', deck: '翻开这一年，看看时光在哪一页停过。' }]
  const highlights: Stat[] = []
  if (data.usage) {
    const d = usageDisplay(data.usage.seconds)
    cards.push({ tone: 'usage', title: '与文字相伴的日子', ...d, caption: `${number.format(data.usage.days)} 天里，观墨在前台的累计时长`, deck: '钟表记下了分秒。哪一句让你忘了时间？',
      detail: <AnnualChart monthly={data.usage.months} seconds cutoffMonth={cutoffMonth} /> })
    highlights.push({ label: '前台使用时长', ...d })
  }
  if (data.chat) {
    cards.push({ tone: 'chat', title: '从一句好奇开始', value: data.chat.messages, unit: '条',
      caption: `你在 ${number.format(data.chat.conversations)} 个会话中发给 AI 的消息`, deck: '有时，聊上几句，才发现自己真正想问的是什么。',
      detail: <AnnualChart monthly={data.chat.months} cutoffMonth={cutoffMonth} /> })
    highlights.push({ label: 'AI 用户消息', value: data.chat.messages, unit: '条' })
  }
  if (data.marks !== null) {
    cards.push({ tone: 'marks', title: '在这里停一停', value: data.marks, unit: '处',
      caption: '本年创建的原文标记 · 按当前内容分类', deck: '在字里行间，给重读的自己留一盏灯。',
      detail: <>
        <Numbers items={[
          { label: '高亮', value: data.marks - data.annotatedMarks, unit: '处' },
          { label: '批注', value: data.annotatedMarks, unit: '处' },
        ]} />
        {data.priorMarkNotes > 0 && <p className="caption">另有 {number.format(data.priorMarkNotes)} 处往年标记在本年添加了批注</p>}
      </> })
    highlights.push({ label: '原文标记', value: data.marks, unit: '处' })
  } else if (data.annotations !== null) {
    cards.push({ tone: 'marks', title: '写在页边的话', value: data.annotations, unit: '条', caption: '本年为往年标记添加的批注', deck: '多年后重读，或许最想念的，是页边那个和作者搭话的自己。' })
    highlights.push({ label: '批注', value: data.annotations, unit: '条' })
  }
  if (data.artifacts) {
    const stats = ARTIFACT_TYPES.flatMap(type => {
      const value = data.artifacts?.[type]
      return value ? [{ label: artifactLabels[type], value, unit: '份' }] : []
    })
    const total = stats.reduce((sum, stat) => sum + stat.value, 0)
    cards.push({ tone: 'saved', title: '合上书，还有下文', value: total, unit: '份', caption: '这一年存下的阅读成果，含归档', deck: '书有最后一页。从书里生出的念头，还可以走很远。', detail: <Numbers items={stats} /> })
    highlights.push({ label: '阅读成果', value: total, unit: '份' })
  }
  if (highlights.length === 0) return []
  cards.push({ tone: 'end', title: '写给下一年的你', value: String(data.year + 1),
    deck: '且将这一年的墨香，酿作来年的春风。\n吹开未曾抵达的远方，也吹亮寻常的日子。',
    detail: <Numbers items={highlights} /> })
  return cards
}

// Keep the turn short so the illustration can finish drawing on the settled page.
const turnOffsets: Record<ReportTone, [number, number]> = {
  cover: [24, 0], usage: [8, 16], chat: [28, 0],
  marks: [12, -12], saved: [6, 18], end: [0, 8],
}
function turn({ tone, direction }: { tone: ReportTone; direction: number }, sign: number) {
  const [x, y] = turnOffsets[tone]
  return { opacity: 0, x: x * direction * sign, y: y * sign }
}
const variants = {
  enter: (page: Parameters<typeof turn>[0]) => turn(page, 1),
  center: { opacity: 1, x: 0, y: 0 },
  exit: (page: Parameters<typeof turn>[0]) => turn(page, -1),
}
const transition = { duration: .34, ease: [.22, .61, .36, 1] as [number, number, number, number] }

export function AnnualReportStory({ data, onFinish }: { data: AnnualReport; onFinish: () => void }) {
  const cards = reportCards(data)
  const reduced = useReducedMotion() === true
  const [requested, setRequested] = useState(0)
  const [scene, setScene] = useState<{ current: number; outgoing: number | null; direction: number }>({ current: 0, outgoing: null, direction: 1 })
  const root = useRef<HTMLElement>(null)
  const allowPageClick = useRef(false)
  const touch = useRef<{ id: number; x: number; y: number } | null>(null)
  const go = useCallback((next: (current: number) => number) => {
    setRequested(current => Math.max(0, Math.min(cards.length - 1, next(current))))
  }, [cards.length])

  useLayoutEffect(() => {
    setScene(previous => {
      if (previous.current === requested || (previous.outgoing !== null && !reduced)) return previous
      return { current: requested, outgoing: reduced ? null : previous.current, direction: requested > previous.current ? 1 : -1 }
    })
  }, [requested, scene.outgoing, reduced])
  useEffect(() => {
    const surface = root.current?.closest('dialog') ?? root.current
    function keyboard(event: KeyboardEvent) {
      const target = event.target as HTMLElement
      if (root.current?.closest('.letter:not([data-phase="reading"])') || event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey
        || ['INPUT', 'SELECT', 'TEXTAREA'].includes(target.tagName)) return
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
      event.preventDefault()
      go(index => event.key === 'Home' ? 0 : event.key === 'End' ? cards.length - 1 : index + (event.key === 'ArrowRight' ? 1 : -1))
    }
    surface?.addEventListener('keydown', keyboard)
    return () => surface?.removeEventListener('keydown', keyboard)
  }, [cards.length, go])
  function begin(event: PointerEvent<HTMLDivElement>) {
    allowPageClick.current = true
    if (event.pointerType === 'touch' && event.isPrimary) touch.current = { id: event.pointerId, x: event.clientX, y: event.clientY }
  }
  function finish(event: PointerEvent<HTMLDivElement>) {
    const start = touch.current
    touch.current = null
    if (start?.id !== event.pointerId) return
    const x = event.clientX - start.x, y = event.clientY - start.y
    if (Math.abs(x) > 40 && Math.abs(x) > Math.abs(y) * 1.35) {
      allowPageClick.current = false
      go(index => index + (x < 0 ? 1 : -1))
    }
  }
  if (cards.length === 0) return <div className="frame annual-status">
    <h2>还没有可展示的记录</h2>
    <p>当前只统计这台设备已留存的记录，没有记录不等于没有使用。</p>
  </div>
  const slides = scene.outgoing === null ? [scene.current] : [scene.outgoing, scene.current]
  return <section ref={root} tabIndex={0} aria-label="年度报告轮播，可用方向键翻页" className="story">
    <div className="frame" onPointerDown={begin} onPointerUp={finish} onPointerCancel={() => { touch.current = null }}>
      <div className="stage">{slides.map(index => {
        const card = cards[index]
        const leaving = index === scene.outgoing
        const displayValue = typeof card.value === 'number' ? number.format(card.value) : card.value
        const wide = Math.min(1, 4.5 / displayValue.length)
        return <motion.article key={card.tone} className={`scene ${card.tone} ${leaving ? 'leaving' : scene.outgoing === null ? '' : 'entering'}`}
          data-tone={card.tone} aria-hidden={leaving || undefined} aria-label={card.title}
          variants={variants} custom={{ tone: card.tone, direction: scene.direction }} initial={scene.outgoing !== null && !leaving ? 'enter' : false}
          animate={leaving ? 'exit' : 'center'} transition={reduced ? { duration: 0 } : transition}
          onAnimationComplete={state => {
            if (state === 'center' && !leaving) setScene(previous => previous.outgoing === null ? previous : { ...previous, outgoing: null })
          }}
        >
          <div className="copy">
            <h2>{card.title}</h2><div className={`metric ${wide < 1 ? 'wide' : ''}`} style={{ '--metric-scale': wide } as CSSProperties}>
            {displayValue}
            {card.unit && <span className="unit">{card.unit}</span>}
          </div>{card.caption && <p className="caption">{card.caption}</p>}<p className="deck">{card.tone === 'end'
            ? card.deck.split('\n').map(line => <span key={line}>{line}</span>)
            : card.deck}</p></div>
          <figure className={`visual ${card.detail ? '' : 'without-detail'}`}><AnnualIllustration tone={card.tone} />{card.tone === 'end' && <figcaption className="report-year">{data.year}</figcaption>}{card.detail}</figure>
        </motion.article>
      })}
        <nav className="controls" aria-label="报告翻页" onClickCapture={event => {
          if (event.detail && !allowPageClick.current) event.stopPropagation()
          allowPageClick.current = false
        }}>
        <button className="move back" type="button" aria-label="上一步" aria-disabled={requested === 0} onClick={() => go(i => i - 1)} />
        <button className="move next" type="button" aria-label={scene.current === cards.length - 1 ? '完成' : '下一步'} onClick={() => {
          if (scene.current === cards.length - 1 && requested === scene.current) onFinish()
          else go(i => i + 1)
        }} />
        </nav>
      </div>
    </div>
    <div className="sr" aria-live="polite" aria-atomic="true">{`第 ${scene.current + 1} 页，共 ${cards.length} 页。${cards[scene.current].title}`}</div>
  </section>
}

type LetterPhase = 'sealed' | 'opening' | 'reading' | 'returning'

function ReportLetter({ data, onClose }: { data: AnnualReport; onClose: () => void }) {
  const [phase, setPhase] = useState<LetterPhase>('sealed')
  const reduced = useReducedMotion()
  const envelope = useRef<HTMLButtonElement>(null)
  const drag = useRef<{ id: number; y: number; distance: number } | null>(null)
  const hasPages = reportCards(data).length > 0
  const open = () => setPhase(reduced ? 'reading' : 'opening')

  useLayoutEffect(() => {
    if (!hasPages) return
    if (phase === 'sealed') envelope.current?.focus({ preventScroll: true })
    if (phase === 'reading') envelope.current?.parentElement?.querySelector<HTMLElement>('.story')?.focus({ preventScroll: true })
  }, [phase, hasPages])

  function move(event: PointerEvent<HTMLButtonElement>) {
    const start = drag.current
    if (!start || start.id !== event.pointerId) return
    start.distance = start.y - event.clientY
    if (!reduced) event.currentTarget.style.setProperty('--lift', String(Math.min(.92, Math.max(0, start.distance / 104))))
  }

  function release(event: PointerEvent<HTMLButtonElement>) {
    const start = drag.current
    if (!start || start.id !== event.pointerId) return
    drag.current = null
    event.currentTarget.removeAttribute('data-dragging')
    if (event.type === 'pointerup' && (start.distance >= 38 || Math.abs(start.distance) < 5)) open()
    else event.currentTarget.style.removeProperty('--lift')
  }

  if (!hasPages) return <AnnualReportStory data={data} onFinish={onClose} />
  return <div className="letter" data-phase={phase}>
    {phase !== 'sealed' && <AnnualReportStory data={data} onFinish={() => {
      if (phase !== 'reading') return
      if (reduced) onClose()
      else setPhase('returning')
    }} />}
    <button type="button" ref={envelope} className="envelope" aria-label={data.year + ' 年度来信，向上滑动或点击拆信'}
      disabled={phase !== 'sealed'}
      onPointerDown={event => {
        if (!event.isPrimary || event.button !== 0) return
        event.currentTarget.setPointerCapture(event.pointerId)
        drag.current = { id: event.pointerId, y: event.clientY, distance: 0 }
        event.currentTarget.dataset.dragging = ''
      }}
      onPointerMove={move} onPointerUp={release} onPointerCancel={release} onLostPointerCapture={release}
      onClick={event => { if (event.detail === 0) open() }}
      onAnimationEnd={event => {
        if (event.target !== event.currentTarget) return
        if (phase === 'opening') setPhase('reading')
        if (phase === 'returning') onClose()
      }}>
      <span className="pocket" />
      <span className="flap" />
      <span className="address">{data.year}</span>
      <span className="unseal">向上滑动拆信</span>
    </button>
  </div>
}

export function AnnualReportDialog({ initialYear, onClose }: { initialYear: number; onClose: () => void }) {
  const [closing, setClosing] = useState(false)
  const reduced = useReducedMotion()
  function close() {
    if (reduced) onClose()
    else setClosing(true)
  }
  useEffect(() => {
    if (!closing) return
    const timer = window.setTimeout(onClose, 160)
    return () => window.clearTimeout(timer)
  }, [closing, onClose])
  const dialog = useRef<HTMLDialogElement>(null)
  const year = initialYear
  const [revision, retry] = useState(0)
  const [state, setState] = useState<{ year: number; revision: number; data?: AnnualReport; failed?: boolean }>()
  useLayoutEffect(() => {
    const element = dialog.current
    element?.showModal()
    return () => element?.close()
  }, [])
  useEffect(() => {
    let cancelled = false
    void loadAnnualReport(year).then(
      data => { if (!cancelled) setState({ year, revision, data }) },
      () => { if (!cancelled) setState({ year, revision, failed: true }) },
    )
    return () => { cancelled = true }
  }, [year, revision])
  const current = state?.year === year && state.revision === revision ? state : undefined
  return <dialog data-own-shortcuts="" className={`ar-dialog gm-settings-mask gm-ai-shortcut-dialog-mask ${closing ? 'is-closing' : ''}`}
    onClick={event => { if (event.target === event.currentTarget) close() }}
    ref={dialog} aria-label={year + " 年观墨年度报告"}
    onKeyDown={event => { if (event.key === 'Escape') event.stopPropagation() }}
    onCancel={event => { event.preventDefault(); close() }}>
    <div className={`gm-settings-modal gm-ai-shortcut-dialog-panel ${closing ? 'is-closing' : ''}`}>
      <div className="shell">
        {!current ? <div role="status" className="frame annual-status"><p>正在统计 {year} 年的本机记录…</p></div>
          : current.failed ? <div role="alert" className="frame annual-status"><h2>未能读取年度记录</h2><p>请稍后重试，原有数据不会被修改。</p><button type="button" onClick={() => retry(value => value + 1)}>重试</button></div>
            : current.data && <ReportLetter data={current.data} onClose={close} key={`${year}:${revision}`} />}
      </div>
      <p className="turn-hint">点击卡片左侧或右侧翻页</p>
    </div>
  </dialog>
}
