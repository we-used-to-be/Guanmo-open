import { describe, expect, it } from 'vitest'
import {
  CONTINUOUS_USE_RULE,
  getReachedDurationRules,
  isContinuousResumeWithinGrace,
  selectCareMessage,
  selectHighestPriorityRule,
  USAGE_DURATION_RULES,
} from '@/services/proactiveCareRules'

describe('proactive care rules', () => {
  it('returns only unconsumed duration milestones that have been reached', () => {
    expect(getReachedDurationRules(60 * 60 * 1000, [])).toEqual([USAGE_DURATION_RULES[0]])
    expect(getReachedDurationRules(120 * 60 * 1000, ['usage-duration-60m'])).toEqual([USAGE_DURATION_RULES[1]])
  })

  it('chooses the most urgent rule when multiple candidates arrive together', () => {
    expect(selectHighestPriorityRule([...USAGE_DURATION_RULES, CONTINUOUS_USE_RULE])).toBe(CONTINUOUS_USE_RULE)
    expect(selectHighestPriorityRule([])).toBeNull()
  })

  it('randomly chooses a phrase while excluding the previous phrase', () => {
    const rule = USAGE_DURATION_RULES[0]
    const previous = rule.messages[0]
    const next = selectCareMessage(rule, previous, () => 0)
    expect(next).toBe(rule.messages[1])
    expect(selectCareMessage(rule, null, () => 0.99)).toBe(rule.messages[2])
  })

  it('resumes through the three-minute boundary and rejects late or backward clocks', () => {
    const now = 10_000_000
    expect(isContinuousResumeWithinGrace(now - 180_000, now)).toBe(true)
    expect(isContinuousResumeWithinGrace(now - 180_001, now)).toBe(false)
    expect(isContinuousResumeWithinGrace(now + 1, now)).toBe(false)
    expect(isContinuousResumeWithinGrace(null, now)).toBe(false)
  })
})
