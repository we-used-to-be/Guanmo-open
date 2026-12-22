import { groupReviewChats } from './chatGroups'
import { readReviewMarkProof, type ReviewMarkProof, type ReviewMaterial } from './collector'
import type { ReviewDocument } from './sections'

type SourceSnapshot = Pick<ReviewMaterial,
  'id' | 'kind' | 'text' | 'title' | 'sessionId' | 'sourceMessageId' | 'parentMessageId' | 'speaker' | 'createdAt' | 'sourceLabel'>
  & { markComparison?: ReviewMarkProof }

export interface ReviewSourceChoices {
  rangeKey: string
  selected: SourceSnapshot[]
  chats: Array<{ id: string; messages: SourceSnapshot[] }>
  excluded: SourceSnapshot[]
}

export interface DailyReviewDialogDraft {
  day: string
  documents: ReviewDocument[]
  documentChoices: Set<string>
  removedDocumentPaths: Set<string>
  external: string
  chatSearch: string
  extra: string
  sources?: ReviewSourceChoices
  uncertainExclusionRange?: string
}

// In-memory only for this running app window. No model recipient, grant, generated
// draft, in-flight request or approved supplement is allowed in this snapshot.
let remembered: DailyReviewDialogDraft | undefined
export function rememberReviewDialogDraft(draft: DailyReviewDialogDraft) {
  remembered = draft
}
export function getRememberedReviewDialogDraft() {
  return remembered
}

function snapshotSource(source: ReviewMaterial): SourceSnapshot {
  const {id,kind,text,title,sessionId,sourceMessageId,parentMessageId,speaker,createdAt,sourceLabel} = source
  // Compare against a fresh collector proof on open; this copy is never bound
  // to a material or used as authority to read any document.
  const markComparison = kind === 'highlight' || kind === 'annotation' ? readReviewMarkProof(source) : undefined
  return {id,kind,text,title,sessionId,sourceMessageId,parentMessageId,speaker,createdAt,sourceLabel,markComparison}
}

function sameSource(snapshot: SourceSnapshot, current: ReviewMaterial) {
  const {markComparison, ...identity} = snapshot
  const freshProof = current.kind === 'highlight' || current.kind === 'annotation' ? readReviewMarkProof(current) : undefined
  if (markComparison ? !freshProof || !markComparison.every((field, index) => field === freshProof[index]) : freshProof) return false
  return (Object.keys(identity) as Array<keyof typeof identity>).every(key => identity[key] === current[key])
}

export function rememberReviewSourceChoices(
  rangeKey: string, sources: readonly ReviewMaterial[], selected: ReadonlySet<string>, excluded: ReadonlySet<string>,
): ReviewSourceChoices {
  return {
    rangeKey,
    selected: sources.filter(item => item.kind !== 'chat' && selected.has(item.id)).map(snapshotSource),
    chats: groupReviewChats(sources).filter(group => group.messages.every(item => selected.has(item.id)))
      .map(group => ({id:group.id, messages:group.messages.map(snapshotSource)})),
    excluded: sources.filter(item => excluded.has(item.id)).map(snapshotSource),
  }
}

export function revalidateReviewSourceChoices(saved: ReviewSourceChoices, current: readonly ReviewMaterial[]) {
  const selected = new Set<string>()
  const sourcesById = new Map(current.map(item => [item.id, item]))
  const groupsById = new Map(groupReviewChats(current).map(group => [group.id, group]))
  let omitted = false
  for (const previous of saved.selected) {
    const fresh = sourcesById.get(previous.id)
    if (fresh && sameSource(previous, fresh)) selected.add(fresh.id)
    else omitted = true
  }
  for (const previous of saved.chats) {
    const fresh = groupsById.get(previous.id)
    const freshById = new Map(fresh?.messages.map(item => [item.id,item]))
    if (!fresh || fresh.messages.length !== previous.messages.length || !previous.messages.every(item => {
      const matching = freshById.get(item.id)
      return matching && sameSource(item, matching)
    })) { omitted = true; continue }
    fresh.messages.forEach(item => selected.add(item.id))
  }
  // Keep current exclusions by ID. If a previously excluded mark moved or was
  // deleted, also veto its old file: another mark must not pull that area in.
  const excluded = new Set<string>()
  const excludedPaths = new Set<string>()
  let uncertainExclusion = false
  for (const previous of saved.excluded) {
    const fresh = sourcesById.get(previous.id)
    if (fresh) excluded.add(previous.id)
    if (previous.kind !== 'annotation' && previous.kind !== 'highlight') continue
    if (fresh && sameSource(previous, fresh)) continue
    const previousPath = previous.markComparison?.[1]
    if (previousPath) excludedPaths.add(previousPath)
    else uncertainExclusion = true
  }
  return {selected, excluded, excludedPaths, uncertainExclusion, omitted}
}
