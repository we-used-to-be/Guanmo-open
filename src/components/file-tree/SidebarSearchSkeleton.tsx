export function SidebarSearchSkeleton() {
  return (
    <div aria-hidden="true" className="space-y-3 px-2 py-2 motion-safe:animate-pulse">
      <div className="h-2.5 w-1/3 rounded bg-gm-surface-hover" />
      {['w-4/5', 'w-2/3', 'w-full', 'w-3/4'].map((width) => (
        <div key={width} className="flex items-center gap-2">
          <span className="h-2 w-5 shrink-0 rounded bg-gm-surface-hover" />
          <span className={`h-2.5 ${width} rounded bg-gm-surface-hover`} />
        </div>
      ))}
    </div>
  )
}
