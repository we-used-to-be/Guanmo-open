// Match the reading center: classification depends on the current trimmed note,
// including older annotations without a note creation timestamp.
export const noteWhitespace = 'char(9,10,11,12,13,32,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288,65279)'
export const hasNote = `NULLIF(trim(note, ${noteWhitespace}), '') IS NOT NULL`
// Use the same effective timestamp before LIMIT and during the merge with AI results.
const markTime = `CASE WHEN ${hasNote} THEN COALESCE(note_created_at,created_at) ELSE created_at END`
export const markTimeMs = `CASE WHEN (${markTime}) < 1000000000000 THEN (${markTime})*1000 ELSE (${markTime}) END`

export function markResultTime(mark: { note?: string; noteCreatedAt?: number; createdAt: number }): number {
  return mark.note?.trim() ? mark.noteCreatedAt ?? mark.createdAt : mark.createdAt
}
