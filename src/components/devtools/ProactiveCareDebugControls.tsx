import { useCallback, useEffect, useRef, useState } from 'react'

interface CareDebugSnapshot {
  todayUsageMs: number
  continuousMs: number
  continuousActive: boolean
  pausedForMs: number
  dateKey: string | null
  simulatedDate: string | null
  holidays: { id: string; consumed: boolean }[]
  consumedRuleIds: string[]
  lastDurationNoticeAt: number | null
  cooldownRemainingMs: number
}

interface CareDebugLogEntry {
  id: number
  at: string
  message: string
  level: 'info' | 'success' | 'error'
}

const HOLIDAY_LABELS: Record<string, string> = {
  'holiday-new-years-day': '元旦',
  'holiday-labor-day': '劳动节',
  'holiday-national-day': '国庆节',
  'holiday-lunar-new-year': '春节',
  'holiday-lantern-festival': '元宵节',
  'holiday-dragon-boat': '端午节',
  'holiday-mid-autumn': '中秋节',
  'holiday-double-ninth': '重阳节',
  'holiday-lunar-new-years-eve': '除夕',
  'holiday-qingming': '清明',
  'holiday-winter-solstice': '冬至',
}

const RULE_LABELS: Record<string, string> = {
  'usage-duration-60m': '累计 60 分钟',
  'usage-duration-120m': '累计 120 分钟',
  'usage-duration-180m': '累计 180 分钟',
  'continuous-use-50m': '连续使用 50 分钟',
  ...HOLIDAY_LABELS,
}

function localDateKey() {
  const now = new Date()
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
}

function formatDuration(milliseconds: number) {
  const totalSeconds = Math.max(0, Math.floor(milliseconds / 1000))
  const hours = Math.floor(totalSeconds / 3600)
  const minutes = Math.floor((totalSeconds % 3600) / 60)
  const seconds = totalSeconds % 60
  return hours > 0
    ? `${hours} 小时 ${minutes} 分 ${seconds} 秒`
    : `${minutes} 分 ${seconds} 秒`
}

function formatMetric(milliseconds: number) {
  const totalSeconds = Math.max(0, Math.floor(milliseconds / 1000))
  const hours = Math.floor(totalSeconds / 3600)
  const minutes = Math.floor((totalSeconds % 3600) / 60)
  const seconds = totalSeconds % 60
  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
    : `${minutes}:${String(seconds).padStart(2, '0')}`
}

function createRequestId() {
  return `care-ui-${crypto.randomUUID()}`
}

export function ProactiveCareDebugControls() {
  const [dateKey, setDateKey] = useState(localDateKey)
  const [totalMinutes, setTotalMinutes] = useState('59')
  const [continuousMinutes, setContinuousMinutes] = useState('49')
  const [startWithCooldown, setStartWithCooldown] = useState(false)
  const [snapshot, setSnapshot] = useState<CareDebugSnapshot | null>(null)
  const [message, setMessage] = useState('正在连接主动关怀调试命令…')
  const [busy, setBusy] = useState(false)
  const [logs, setLogs] = useState<CareDebugLogEntry[]>([])
  const refreshInFlight = useRef(false)
  const actionInFlight = useRef(false)
  const snapshotRef = useRef<CareDebugSnapshot | null>(null)
  const snapshotSequence = useRef(0)
  const logId = useRef(0)

  const appendLog = useCallback((logMessage: string, level: CareDebugLogEntry['level'] = 'info') => {
    const now = new Date()
    const entry = {
      id: ++logId.current,
      at: now.toLocaleTimeString('zh-CN', { hour12: false }),
      message: logMessage,
      level,
    }
    setLogs((current) => [entry, ...current].slice(0, 40))
  }, [])

  const publishBackgroundSnapshot = useCallback((next: CareDebugSnapshot) => {
    const previous = snapshotRef.current
    if (!previous) {
      const holiday = next.holidays.map((holiday) => HOLIDAY_LABELS[holiday.id] ?? holiday.id).join('、') || '无节日'
      const cooldown = next.cooldownRemainingMs > 0 ? `冷却 ${formatDuration(next.cooldownRemainingMs)}` : '未冷却'
      appendLog(`调试状态已连接：累计 ${formatDuration(next.todayUsageMs)} · 连续 ${formatDuration(next.continuousMs)} · ${cooldown} · ${next.dateKey ?? '日期未知'} · ${holiday}`)
    } else {
      if (previous.continuousActive !== next.continuousActive) {
        appendLog(next.continuousActive
          ? `窗口已聚焦，连续计时继续；当前 ${formatDuration(next.continuousMs)}`
          : `窗口已失焦，连续计时暂停；已离开 ${formatDuration(next.pausedForMs)}`)
      }

      const newlyConsumed = next.consumedRuleIds.filter((id) => !previous.consumedRuleIds.includes(id))
      if (newlyConsumed.length > 0) {
        appendLog(`提醒状态已处理：${newlyConsumed.map((id) => RULE_LABELS[id] ?? id).join('、')}`, 'success')
      }

      if (previous.cooldownRemainingMs <= 0 && next.cooldownRemainingMs > 0) {
        appendLog('时长提醒冷却已开始')
      } else if (previous.cooldownRemainingMs > 0 && next.cooldownRemainingMs <= 0) {
        appendLog('时长提醒冷却已结束')
      }
    }
    snapshotRef.current = next
    setSnapshot(next)
  }, [appendLog])

  const invoke = useCallback(async (name: string, args: unknown = {}) => {
    const bridge = window.__GUANMO_DEBUG_BRIDGE__
    if (!bridge) throw new Error('调试桥尚未连接')
    const response = await bridge.invoke(createRequestId(), name, args)
    if (response.status !== 'ok') throw new Error(response.error?.message ?? response.error?.code ?? '调试命令失败')
    return response.result as CareDebugSnapshot
  }, [])

  const refresh = useCallback(async () => {
    if (refreshInFlight.current || actionInFlight.current) return
    refreshInFlight.current = true
    const sequence = snapshotSequence.current
    try {
      const next = await invoke('care.snapshot')
      if (sequence === snapshotSequence.current && !actionInFlight.current) publishBackgroundSnapshot(next)
      setMessage('调试桥已连接')
    } catch (error) {
      setMessage(error instanceof Error ? error.message : '读取状态失败')
    } finally {
      refreshInFlight.current = false
    }
  }, [invoke, publishBackgroundSnapshot])

  useEffect(() => {
    void refresh()
    const timer = window.setInterval(() => { void refresh() }, 1000)
    return () => window.clearInterval(timer)
  }, [refresh])

  const run = useCallback(async (name: string, args: unknown, successMessage: string) => {
    if (actionInFlight.current) return
    actionInFlight.current = true
    snapshotSequence.current += 1
    setBusy(true)
    try {
      const next = await invoke(name, args)
      snapshotRef.current = next
      setSnapshot(next)
      setMessage(successMessage)
      const holiday = next.holidays.map((holiday) => HOLIDAY_LABELS[holiday.id] ?? holiday.id).join('、') || '无节日'
      const durationRules = next.consumedRuleIds.filter((id) => id.startsWith('usage-duration-') || id === 'continuous-use-50m')
      const cooldown = next.cooldownRemainingMs > 0 ? `冷却 ${formatDuration(next.cooldownRemainingMs)}` : '未冷却'
      appendLog(`${successMessage} · 累计 ${formatDuration(next.todayUsageMs)} · 连续 ${formatDuration(next.continuousMs)} · ${cooldown} · ${holiday}${durationRules.length > 0 ? ` · 已处理 ${durationRules.map((id) => RULE_LABELS[id] ?? id).join('、')}` : ''}`, 'success')
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : '调试命令失败'
      setMessage(errorMessage)
      appendLog(`${successMessage}失败：${errorMessage}`, 'error')
    } finally {
      actionInFlight.current = false
      setBusy(false)
    }
  }, [appendLog, invoke])

  const simulatedTotalMs = Number(totalMinutes) * 60_000
  const simulatedContinuousMs = Number(continuousMinutes) * 60_000
  const recognizedHoliday = snapshot?.holidays.map((holiday) => `${HOLIDAY_LABELS[holiday.id] ?? holiday.id}（${holiday.consumed ? '已处理' : '尚未处理'}）`).join('、') || null
  const currentDate = snapshot?.dateKey ?? localDateKey()

  return (
    <div className="space-y-4 bg-gm-surface-subtle p-5">
      <div>
        <div className="text-lg font-semibold tracking-tight text-gm-text">主动关怀模拟</div>
        <p className="mt-1 text-[12px] leading-5 text-gm-text-muted">仅用于当前隔离调试实例。模拟日期与时长不会改系统日期或真实使用统计；窗口焦点仍由实际桌面操作决定。</p>
      </div>

      <div className="grid gap-3 sm:grid-cols-3">
        <section className="rounded-2xl border border-gm-border-subtle bg-gm-surface p-4">
          <div className="text-[11px] font-medium text-gm-text-muted">连续使用</div>
          <div className="mt-1 text-3xl font-semibold tabular-nums tracking-tight text-gm-text">{snapshot ? formatMetric(snapshot.continuousMs) : '--:--'}</div>
          <div className={`mt-2 text-[10px] ${snapshot?.continuousActive ? 'text-emerald-600' : 'text-gm-text-muted'}`}>
            {snapshot?.continuousActive ? '窗口聚焦 · 计时继续' : `计时暂停 · 离开 ${formatDuration(snapshot?.pausedForMs ?? 0)}`}
          </div>
        </section>
        <section className="rounded-2xl border border-gm-border-subtle bg-gm-surface p-4">
          <div className="text-[11px] font-medium text-gm-text-muted">今日累计使用</div>
          <div className="mt-1 text-3xl font-semibold tabular-nums tracking-tight text-gm-text">{snapshot ? formatMetric(snapshot.todayUsageMs) : '--:--'}</div>
          <div className="mt-2 text-[10px] text-gm-text-muted">有效使用时间</div>
        </section>
        <section className="rounded-2xl border border-gm-border-subtle bg-gm-surface p-4">
          <div className="text-[11px] font-medium text-gm-text-muted">时长提醒冷却</div>
          <div className="mt-1 text-3xl font-semibold tabular-nums tracking-tight text-gm-text">{snapshot ? formatMetric(snapshot.cooldownRemainingMs) : '--:--'}</div>
          <div className="mt-2 text-[10px] text-gm-text-muted">{snapshot?.cooldownRemainingMs ? '冷却剩余时间' : '当前未冷却'}</div>
        </section>
      </div>
      <div className="text-[11px] text-gm-text-muted" role="status" aria-live="polite">
        当前日期：{currentDate}{snapshot?.simulatedDate ? '（模拟）' : '（系统日期）'}
        <span className="mx-2">·</span>{message}
      </div>

      <section className="space-y-4 rounded-2xl border border-gm-border-subtle bg-gm-surface p-4">
        <div>
          <div className="text-[13px] font-semibold text-gm-text">模拟操作</div>
          <div className="mt-1 text-[11px] text-gm-text-muted">日期、累计时长、连续时长和冷却控制集中在这里。</div>
        </div>
        <div className="grid gap-4 lg:grid-cols-2">
          <div className="space-y-3 rounded-xl border border-gm-border-subtle bg-gm-surface-subtle p-3.5">
            <div>
              <div className="text-[12px] font-medium text-gm-text">节日日期</div>
              <div className="mt-1 text-[10px] text-gm-text-muted">
                {recognizedHoliday ? `识别为${recognizedHoliday}` : '所选日期没有节日祝福'}
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <input aria-label="主动关怀模拟日期" data-testid="care-simulated-date" type="date" value={dateKey} onChange={(event) => setDateKey(event.target.value)} className="min-w-0 rounded-lg border border-gm-border-subtle bg-gm-surface px-2.5 py-1.5 text-[11px] text-gm-text outline-none focus:border-gm-primary" />
              <button type="button" data-testid="care-apply-date" disabled={busy || !dateKey} className="rounded-lg border border-gm-border-subtle bg-gm-surface px-2.5 py-1.5 text-[10px] text-gm-text hover:border-gm-primary disabled:opacity-50" onClick={() => void run('care.setDate', { dateKey }, '模拟日期已应用')}>应用日期</button>
              <button type="button" disabled={busy} className="rounded-lg border border-gm-border-subtle bg-gm-surface px-2.5 py-1.5 text-[10px] text-gm-text-muted hover:text-gm-text disabled:opacity-50" onClick={() => { setDateKey(localDateKey()); void run('care.setDate', { dateKey: null }, '已恢复系统日期') }}>恢复系统日期</button>
            </div>
            <div className="flex flex-wrap gap-2">
              <button type="button" data-testid="care-check-holiday" disabled={busy} className="rounded-lg bg-gm-primary px-2.5 py-1.5 text-[10px] font-medium text-white disabled:opacity-50" onClick={() => void run('care.check', {}, '已检查当前日期提醒')}>检查当前日期提醒</button>
              <button type="button" data-testid="care-reset-holiday" disabled={busy || !recognizedHoliday} className="rounded-lg border border-gm-border-subtle bg-gm-surface px-2.5 py-1.5 text-[10px] text-gm-text hover:border-gm-primary disabled:opacity-50" onClick={() => void run('care.resetHoliday', {}, '节日状态已重置并重新检查')}>重置并重新触发节日祝福</button>
            </div>
          </div>

          <div className="space-y-3 rounded-xl border border-gm-border-subtle bg-gm-surface-subtle p-3.5">
            <div>
              <div className="text-[12px] font-medium text-gm-text">使用时长</div>
              <div className="mt-1 text-[10px] text-gm-text-muted">准备状态不会经过计时器；点击“推进 1 分钟”才会累计模拟时间。</div>
            </div>
            <div className="grid gap-2 sm:grid-cols-2">
              <label className="space-y-1 text-[10px] text-gm-text-muted">今日累计分钟
                <input aria-label="模拟今日累计分钟" type="number" min="0" max="720" step="1" value={totalMinutes} onChange={(event) => setTotalMinutes(event.target.value)} className="w-full rounded-lg border border-gm-border-subtle bg-gm-surface px-2.5 py-1.5 text-[11px] text-gm-text outline-none focus:border-gm-primary" />
              </label>
              <label className="space-y-1 text-[10px] text-gm-text-muted">连续使用分钟（低于 50）
                <input aria-label="模拟连续使用分钟" type="number" min="0" max="49.9" step="0.1" value={continuousMinutes} onChange={(event) => setContinuousMinutes(event.target.value)} className="w-full rounded-lg border border-gm-border-subtle bg-gm-surface px-2.5 py-1.5 text-[11px] text-gm-text outline-none focus:border-gm-primary" />
              </label>
            </div>
            <label className="flex items-center gap-2 text-[10px] text-gm-text-muted">
              <input type="checkbox" checked={startWithCooldown} onChange={(event) => setStartWithCooldown(event.target.checked)} />
              应用时启动 30 分钟时长提醒冷却
            </label>
            <div className="flex flex-wrap gap-2">
              <button type="button" data-testid="care-prepare-duration" disabled={busy || !Number.isFinite(simulatedTotalMs) || simulatedTotalMs < 0 || simulatedTotalMs > 12 * 60 * 60_000 || !Number.isFinite(simulatedContinuousMs) || simulatedContinuousMs < 0 || simulatedContinuousMs >= 50 * 60_000} className="rounded-lg bg-gm-primary px-2.5 py-1.5 text-[10px] font-medium text-white disabled:opacity-50" onClick={() => void run('care.prepare', { totalMs: simulatedTotalMs, continuousMs: simulatedContinuousMs, cooldown: startWithCooldown }, '模拟时长已设置')}>应用模拟时长</button>
              <button type="button" data-testid="care-advance-minute" disabled={busy} className="rounded-lg border border-gm-border-subtle bg-gm-surface px-2.5 py-1.5 text-[10px] text-gm-text hover:border-gm-primary disabled:opacity-50" onClick={() => void run('care.advance', { ms: 60_000 }, '已推进 1 分钟模拟使用时间')}>推进 1 分钟</button>
              <button type="button" data-testid="care-reset-cooldown" disabled={busy} className="rounded-lg border border-gm-border-subtle bg-gm-surface px-2.5 py-1.5 text-[10px] text-gm-text hover:border-gm-primary disabled:opacity-50" onClick={() => void run('care.resetCooldown', {}, '时长提醒冷却已清除')}>重置时长提醒冷却</button>
            </div>
          </div>
        </div>
      </section>

      <section className="space-y-2 rounded-2xl border border-gm-border-subtle bg-gm-surface p-4">
        <div className="flex items-center justify-between">
          <div className="text-[13px] font-semibold text-gm-text">关键日志</div>
          <div className="text-[10px] text-gm-text-muted">最近 {logs.length} 条 · 保留至多 40 条</div>
        </div>
        <div data-testid="care-debug-log" className="max-h-48 space-y-1 overflow-auto rounded-lg bg-gm-surface-subtle p-2.5" aria-live="polite">
          {logs.length === 0
            ? <div className="py-3 text-center text-[11px] text-gm-text-muted">等待调试状态连接…</div>
            : logs.map((entry) => (
              <div key={entry.id} className="flex gap-2 text-[10px] leading-5">
                <time className="shrink-0 font-mono text-gm-text-muted">{entry.at}</time>
                <span className={entry.level === 'error' ? 'text-red-600' : entry.level === 'success' ? 'text-emerald-700' : 'text-gm-text'}>{entry.message}</span>
              </div>
            ))}
        </div>
      </section>
    </div>
  )
}
