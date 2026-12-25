import { useSyncExternalStore } from 'react'
import { useSettingsStore } from '@/stores/settingsStore'
import type { AiConfig } from '@/services/ai/types'
import { reviewTargetKey } from '@/services/ai/modelCapabilities'
import { getReviewContextRevision, resolveChatModelContext, resolveReviewModelContext, subscribeReviewContextChanges } from '@/services/ai/reviewModelContext'
const presets = [8,16,32,64,128,256]
export function ReviewContextSetting({config}:{config:AiConfig}) {
  const key=reviewTargetKey(config)
  const shared=useSettingsStore(s=>key?s.aiContextOverrides?.[key]:undefined)
  const legacy=useSettingsStore(s=>key?s.reviewContextOverrides?.[key]:undefined)
  const set=useSettingsStore(s=>s.setAiContextWindow)
  useSyncExternalStore(subscribeReviewContextChanges,getReviewContextRevision)
  const ctx=resolveChatModelContext(config)
  const review=resolveReviewModelContext(config)
  const choice=shared ?? (ctx.source==='legacy'?config.maxContextLength:0)
  const old=choice>0&&!presets.includes(choice/1024)
  return <div className="flex flex-col items-end gap-1">
    <select aria-label="上下文窗口" disabled={!key} value={old?'legacy':choice}
      className="rounded border border-gm-border bg-transparent px-2 py-1 text-gm-text"
      onChange={e=>set(config,Number(e.target.value)||null)}>
      {old&&<option value="legacy" disabled>旧配置 {choice} Token</option>}
      <option value={0}>自动（推荐）</option>
      {presets.map(k=><option key={k} value={k*1024}>{k}K</option>)}
    </select>
    {shared===undefined&&legacy!==undefined&&<button className="text-caption text-gm-text-secondary" onClick={()=>set(config,null)}>今日回顾保留旧配置（{review.effectiveWindow}），点击统一为自动</button>}
  </div>
}
