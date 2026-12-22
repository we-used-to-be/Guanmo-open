// Two adjacent local calendar boundaries, not a fixed twenty-four hours.
// Date chooses the earlier repeated wall-clock time and advances through DST gaps.
export interface ReviewRange { startMs: number; endMs: number }
export const DEFAULT_REVIEW_CUTOFF = '00:00'
export function isReviewCutoff(value: unknown): value is string {
  return typeof value === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value)
}
function clock(value: string): [number, number] {
  if (!isReviewCutoff(value)) throw new Error('学习日分界时间无效')
  return [Number(value.slice(0, 2)), Number(value.slice(3))]
}
function key(date: Date): string {
  return [date.getFullYear(), String(date.getMonth()+1).padStart(2,'0'), String(date.getDate()).padStart(2,'0')].join('-')
}
export function reviewDayRange(day: string, cutoff = DEFAULT_REVIEW_CUTOFF): ReviewRange {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error('学习日期无效')
  const [y,m,d] = day.split('-').map(Number), [h,i] = clock(cutoff)
  if (key(new Date(y,m-1,d,12)) !== day) throw new Error('学习日期不存在')
  return {startMs: new Date(y,m-1,d,h,i).getTime(), endMs:new Date(y,m-1,d+1,h,i).getTime()}
}
export function currentReviewDay(cutoff = DEFAULT_REVIEW_CUTOFF, now = new Date()): string {
  const today = key(now)
  if (now.getTime() >= reviewDayRange(today, cutoff).startMs) return today
  return key(new Date(now.getFullYear(), now.getMonth(), now.getDate()-1,12))
}
