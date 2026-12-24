// Kept independent of the desktop updater so Web builds and review/chat code stay light.
let reviewJobs = 0
export const isReviewBusyForUpdate = () => reviewJobs !== 0
export async function duringReview<T>(work: () => Promise<T>): Promise<T> {
  reviewJobs++
  try { return await work() } finally { reviewJobs-- }
}

// Chat rendering can finish before its SQLite transaction. Count concurrent writes.
let answerSaves = 0
export const hasPendingAnswerSave = () => answerSaves !== 0
export async function duringAnswerSave<T>(pending: Promise<T>): Promise<T> {
  answerSaves++
  try { return await pending } finally { answerSaves-- }
}
