import { useState } from 'react'
import { Button } from 'animal-island-ui'
import { SegmentedTabs } from '@/components/common/SegmentedTabs'
import { openFileDialog, readFile } from '@/hooks/useTauri'
import { MAX_QUOTE_FILE_BYTES, parseQuotes } from '@/services/statusQuotes'
import { useSettingsStore } from '@/stores/settingsStore'
import { toast } from '@/services/toast'

export function StatusDisplaySettings() {
  const settings = useSettingsStore((state) => state.statusDisplay)
  const update = useSettingsStore((state) => state.updateStatusDisplay)
  const [message, setMessage] = useState('')
  const [busy, setBusy] = useState(false)
  const [hasError, setHasError] = useState(false)
  const importQuotes = async () => {
    setBusy(true)
    setMessage('')
    setHasError(false)
    try {
      const path = await openFileDialog([{ name: '文本文件', extensions: ['txt'] }])
      if (typeof path !== 'string') return
      const quotes = parseQuotes(await readFile(path, { maxBytes: MAX_QUOTE_FILE_BYTES }))
      update({ customQuotes: quotes })
      setMessage(`已导入 ${quotes.length} 条，替换原有自定义内容。`)
    } catch (error) {
      const detail = error instanceof Error && error.message.startsWith('请提供') ? error.message : '请检查文件是否为 UTF-8 文本且不超过 64 KB。'
      const failure = `导入失败：${detail}`
      setHasError(true)
      setMessage(failure)
      toast.error(failure)
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="py-1.5">
      <div className="gm-setting-field flex min-h-[42px] items-center justify-between py-1.5">
        <div className="pr-6" style={{ width: 260, flexShrink: 0 }}><span className="text-body text-gm-text">左下角显示</span><p className="mt-0.5 text-caption text-gm-text-tertiary">选择状态栏显示的内容</p></div>
        <div className="flex min-w-0 flex-1 justify-end"><SegmentedTabs ariaLabel="左下角显示" items={[{ value: 'file', label: '文件名' }, { value: 'quotes', label: '名言' }]} value={settings.mode} onChange={(mode) => update({ mode })} /></div>
      </div>
      {settings.mode === 'quotes' && <div className="ml-2 border-l border-gm-border-subtle pl-4">
        <div className="gm-setting-field flex min-h-[42px] items-center justify-between py-1.5">
          <div className="pr-6" style={{ width: 236, flexShrink: 0 }}><span className="text-body text-gm-text">名言来源</span><p className="mt-0.5 text-caption text-gm-text-tertiary">每 15 秒切换；混合包含系统提供的两种风格</p></div>
          <div className="flex min-w-0 flex-1 justify-end"><SegmentedTabs ariaLabel="名言来源" items={[{ value: 'mixed', label: '混合' }, { value: 'inspiring', label: '励志' }, { value: 'leisurely', label: '休闲' }, { value: 'custom', label: '自定义' }]} value={settings.style} onChange={(style) => update({ style })} /></div>
        </div>
        {settings.style === 'custom' && <>
        <div className="gm-setting-field flex min-h-[42px] items-center justify-between py-1.5">
          <div className="pr-6" style={{ width: 236, flexShrink: 0 }}><span className="text-body text-gm-text">导入自定义名言</span><p className="mt-0.5 text-caption text-gm-text-tertiary">UTF-8 TXT，每行一条，最多 200 条，每条不超过 39 字；重新导入将替换原有内容</p></div>
          <div className="flex flex-1 justify-end gap-2"><Button type="default" size="small" loading={busy} onClick={() => void importQuotes()}>导入 TXT</Button>{settings.customQuotes.length > 0 && <Button type="default" size="small" disabled={busy} onClick={() => { update({ customQuotes: [] }); setHasError(false); setMessage('已清除自定义名言。') }}>清除</Button>}</div>
        </div>
        <p className={`text-caption ${hasError ? 'text-gm-error' : 'text-gm-text-tertiary'}`} role={hasError ? 'alert' : 'status'}>{message || `已保存 ${settings.customQuotes.length} 条自定义名言`}</p>
        </>}
      </div>}
    </div>
  )
}
