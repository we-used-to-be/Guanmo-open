// Domain errors have fixed local wording. Never construct these from network responses,
// imported document content, model output or raw filesystem paths.

const retry='今日回顾未生成。请稍后重试，或在 AI 设置中切换对话模型。'
export const reduceMaterials='所选内容太多，无法一次生成回顾。请减少文档或只选需要复习的章节后重试。'
export class ReviewRunError extends Error {
  constructor(diagnostic:string,readonly userMessage=retry){super(diagnostic || userMessage)}
}
export function getDailyReviewError(error:unknown):string {
  return error instanceof ReviewRunError ? error.userMessage : retry
}
