export type ProactiveCareRuleId =
  | 'usage-duration-60m'
  | 'usage-duration-120m'
  | 'usage-duration-180m'
  | 'continuous-use-50m'
  | 'holiday-lunar-new-year'
  | 'holiday-new-years-day'
  | 'holiday-labor-day'
  | 'holiday-national-day'
  | 'holiday-lantern-festival'
  | 'holiday-dragon-boat'
  | 'holiday-mid-autumn'
  | 'holiday-double-ninth'
  | 'holiday-lunar-new-years-eve'
  | 'holiday-qingming'
  | 'holiday-winter-solstice'

export interface ProactiveCareRule {
  id: ProactiveCareRuleId
  priority: number
  messages: readonly string[]
}

export interface ProactiveCareDurationRule extends ProactiveCareRule {
  thresholdSeconds: number
}

export const USAGE_DURATION_RULES: readonly ProactiveCareDurationRule[] = [
  {
    id: 'usage-duration-60m',
    priority: 10,
    thresholdSeconds: 60 * 60,
    messages: [
      '不知不觉，已经过去一小时啦。',
      '今天的使用时间已经累计一小时啦，愿每一刻都有小小的收获。',
      '今天已经陪你度过一小时，希望一切进展顺利。',
    ],
  },
  {
    id: 'usage-duration-120m',
    priority: 20,
    thresholdSeconds: 120 * 60,
    messages: [
      '今天已经使用两小时啦，喝口水，稍微放松一下吧。',
      '两小时的使用时间悄悄攒起来了，希望今天的你有所收获。',
      '两小时过去了，不妨看看窗外，让眼睛休息一会儿。',
    ],
  },
  {
    id: 'usage-duration-180m',
    priority: 30,
    thresholdSeconds: 180 * 60,
    messages: [
      '今天已经使用三小时了，辛苦啦！给自己一点休息时间吧。',
      '三小时的使用时间，不知不觉就积攒起来了。今天也辛苦啦！',
      '已经陪你走过三小时啦。伸个懒腰，去做点喜欢的事吧。',
    ],
  },
] as const

export const CONTINUOUS_USE_RULE: ProactiveCareDurationRule = {
  id: 'continuous-use-50m',
  priority: 40,
  thresholdSeconds: 50 * 60,
  messages: [
    '已经连续使用 50 分钟啦，起来活动一下，看看远处吧。',
    '专注了好一会儿，让眼睛离开屏幕，稍微休息一下吧。',
    '坐了这么久，不妨伸个懒腰，活动一下肩颈。',
  ],
}

export function selectCareMessage(
  rule: ProactiveCareRule,
  previousMessage: string | null,
  random: () => number = Math.random,
): string {
  const choices = rule.messages.length > 1
    ? rule.messages.filter((message) => message !== previousMessage)
    : rule.messages
  if (choices.length === 0) return rule.messages[0] ?? ''
  const value = random()
  const index = Number.isFinite(value)
    ? Math.min(choices.length - 1, Math.max(0, Math.floor(value * choices.length)))
    : 0
  return choices[index] ?? choices[0] ?? ''
}

export function selectHighestPriorityRule(
  rules: readonly ProactiveCareRule[],
): ProactiveCareRule | null {
  return [...rules].sort((left, right) => right.priority - left.priority)[0] ?? null
}

export function getReachedDurationRules(
  totalMs: number,
  consumedRuleIds: readonly ProactiveCareRuleId[],
): ProactiveCareDurationRule[] {
  return USAGE_DURATION_RULES.filter((rule) => (
    totalMs >= rule.thresholdSeconds * 1000 && !consumedRuleIds.includes(rule.id)
  ))
}

export function isContinuousResumeWithinGrace(referenceAt: number | null, now: number): boolean {
  return referenceAt !== null && now >= referenceAt && now - referenceAt <= 3 * 60 * 1000
}
