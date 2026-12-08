import { useState } from 'react'
import { Button } from 'animal-island-ui'
import { invoke } from '@tauri-apps/api/core'
import { commitLegacyMarkMigration, inspectLegacyMarkCandidate, openFileDialog, type ReadingRelinkCandidate } from '@/hooks/useTauri'
import { decodeReadingMarkRow, loadReadingMarks, type ReadingMark } from '@/services/readingMarks'
import { prepareLegacyMarkMigration, type LegacyMarkResult } from '@/services/legacyMarkMigration'
import { useReadingMarksStore } from '@/stores/readingMarksStore'

interface Preview {
  path: string
  candidate: ReadingRelinkCandidate
  identity: string
  marks: ReadingMark[]
  snapshots: string[]
  results: LegacyMarkResult[]
}

export function LegacyMarkMigrationEntry() {
  const [preview, setPreview] = useState<Preview | null>(null)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')

  async function selectFile() {
    setBusy(true)
    setPreview(null)
    setMessage('')
    try {
      const path = await openFileDialog()
      if (typeof path !== 'string') return
      const [candidate, identity] = await inspectLegacyMarkCandidate(path)
      const existing = await loadReadingMarks(candidate.displayPath)
      const snapshots: string[] = []
      for (let offset = 0; offset < existing.length; offset += 100) {
        const batch = existing.slice(offset, offset + 100)
        snapshots.push(...await Promise.all(batch.map((mark) => invoke<string>('read_relink_snapshot', { kind: 'mark', id: mark.id }))))
      }
      const marks = snapshots.map((snapshot) => decodeReadingMarkRow(JSON.parse(snapshot)))
      setPreview({ path, candidate, identity, marks, snapshots, results: prepareLegacyMarkMigration(candidate.content, marks) })
    } catch {
      setMessage('核对失败，请确认文件可读取后重试。')
    } finally {
      setBusy(false)
    }
  }

  async function migrate() {
    if (!preview) return
    setBusy(true)
    try {
      const requests = preview.results.flatMap((result, index) => result.status === 'migrate'
        ? [{ id: preview.marks[index].id, expectedSnapshot: preview.snapshots[index], anchor: result.anchor }] : [])
      const count = await commitLegacyMarkMigration(preview.path, preview.candidate, preview.identity, requests, preview.snapshots)
      setPreview(null)
      try {
        const updated = await loadReadingMarks(preview.candidate.displayPath)
        for (const mark of updated) useReadingMarksStore.getState().applyRelink(preview.candidate.displayPath, mark)
        setMessage(`已迁移 ${count} 条批注。`)
      } catch {
        setMessage(`已迁移 ${count} 条批注，刷新失败，请重新打开文档。`)
      }
    } catch {
      setPreview(null)
      setMessage('迁移未完成，请重新选择文件并核对。')
    } finally {
      setBusy(false)
    }
  }

  const count = preview?.results.filter((result) => result.status === 'migrate').length ?? 0
  const skipped = preview?.results.filter((result) => result.status === 'unresolved').length ?? 0
  const unchanged = preview?.results.filter((result) => result.status === 'unchanged').length ?? 0
  return (
    <div className="py-2 space-y-2">
      <div className="flex items-center justify-between gap-4">
        <div><p className="text-body text-gm-text">迁移 v1.13.0 批注</p><p className="text-caption text-gm-text-tertiary">选择 Markdown 文件，核对受影响的旧批注。正常情况下无需理会。</p></div>
        <Button type="default" size="small" loading={busy} onClick={selectFile}>选择文件</Button>
      </div>
      {preview && <div className="text-caption text-gm-text-secondary space-y-2">
        <p>{preview.candidate.displayPath}</p>
        <p>可迁移 {count} 条，无需迁移 {unchanged} 条，无法确认 {skipped} 条。</p>
        {skipped > 0 && <ul className="list-disc pl-5">
          {preview.results.map((result, index) => result.status === 'unresolved' && (
            <li key={preview.marks[index].id}>第 {preview.marks[index].anchor.startOffset} 位附近：旧位置或上下文无法可靠核对，已跳过。</li>
          ))}
        </ul>}
        <Button type="default" size="small" disabled={!count || busy} loading={busy} onClick={migrate}>确认迁移</Button>
        <Button type="default" size="small" disabled={busy} onClick={() => setPreview(null)}>取消</Button>
      </div>}
      {message && <p role="status" className="text-caption text-gm-text-secondary">{message}</p>}
    </div>
  )
}
