import type { ReactNode } from 'react'

export function ReviewMaterialItem({ title, label, checked, onChange, children }: {
  title: string
  label: ReactNode
  checked?: boolean
  onChange?: (checked: boolean) => void
  children: ReactNode
}) {
  return <div className="flex items-start gap-2 rounded-lg border border-gm-border-subtle p-3">
    {onChange && <input type="checkbox" className="mt-1 shrink-0" aria-label={`选用 ${title}`} checked={checked} onChange={event => onChange(event.target.checked)} />}
    <details className="min-w-0 flex-1">
      <summary title={title} className="cursor-pointer truncate">{label}</summary>
      <div className="mt-3 space-y-2 border-t border-gm-border-subtle pt-3">{children}</div>
    </details>
  </div>
}
