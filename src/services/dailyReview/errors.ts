// Domain errors have fixed local wording. Never construct these from network responses,
// imported document content, model output or raw filesystem paths.
export class ReviewRunError extends Error {}
export function getDailyReviewError(error:unknown):string {
  return error instanceof ReviewRunError ? error.message
    : '无法完成回顾，请检查模型配置或缩小材料范围后重试。'
}
