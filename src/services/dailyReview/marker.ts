// The marker contains no paths, message IDs, or material contents.
export const DAILY_REVIEW_MARKER = '[guanmo_workflow]: #guanmo-daily-review-v1\n\n'

export function isDailyReviewDocument(content: string): boolean {
  // Only inspect the leading marker. Recognize the planning candidate's frontmatter for already-generated drafts.
  if (/^\uFEFF?\[guanmo_workflow\]: #guanmo-daily-review-v1[ \t]*(?:\r?\n|$)/.test(content.slice(0, 96))) return true
  if (/^\uFEFF?<!-- guanmo_workflow: daily-review; version: 1 -->[ \t]*(?:\r?\n|$)/.test(content.slice(0, 96))) return true
  const end = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(content.slice(0, 4096))
  return !!end && /^guanmo_workflow:[ \t]*daily-review[ \t]*\r?$/m.test(end[1])
    && /^guanmo_workflow_version:[ \t]*1[ \t]*\r?$/m.test(end[1])
}
