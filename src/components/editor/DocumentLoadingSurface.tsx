import { Component, useEffect, useState, type ReactNode } from 'react'

/** A theme-aware placeholder, not a rendering of the document or a readiness signal. */
export function DocumentLoadingSurface({ onDismiss }: { onDismiss?: () => void }) {
  const [slow, setSlow] = useState(false)
  useEffect(() => {
    const timer = window.setTimeout(() => setSlow(true), 6000)
    return () => window.clearTimeout(timer)
  }, [onDismiss])

  return (
    <div role="status" aria-label="正在加载文档" className="h-full min-h-0 w-full overflow-hidden bg-gm-surface px-8 py-6">
      <div aria-hidden="true" className="max-w-3xl space-y-3">
        {[36, 83, 72, 58].map(width => (
          <div key={width} style={{ width: width + '%' }} className="h-3 rounded bg-gm-surface-hover first:mb-5 first:h-5" />
        ))}
      </div>
      {slow && !onDismiss && <p className="mt-5 text-caption text-gm-text-secondary">文档组件仍在加载，可先使用侧栏。</p>}
      {slow && onDismiss && (
        <button type="button" className="mt-5 text-caption text-gm-text-secondary" onClick={onDismiss}>显示当前视图</button>
      )}
    </div>
  )
}

/** Isolate a failed chunk/render from the rest of the window; never auto-reload unsaved tabs. */
export class DocumentSurfaceBoundary extends Component<{ children: ReactNode; documentId: string | null }, { failed: boolean }> {
  state = { failed: false }
  static getDerivedStateFromError() { return { failed: true } }
  componentDidUpdate(previous: Readonly<{ documentId: string | null }>) {
    if (this.state.failed && previous.documentId !== this.props.documentId) this.setState({ failed: false })
  }
  render() {
    if (!this.state.failed) return this.props.children
    return (
      <div role="alert" className="flex-1 bg-gm-surface px-8 py-6 text-body text-gm-text-secondary">
        文档视图加载失败。可从侧栏切换其他文档；若仍失败，请保存可编辑的内容后重新打开观墨。
      </div>
    )
  }
}
