import { describe, expect, it } from 'vitest'
import { getHolidayRuleForDateKey, getHolidayRulesForDateKey, HOLIDAY_DATE_MAP } from '@/services/proactiveCareHolidays'

describe('proactive care holiday rules', () => {
  it.each([
    ['2026-01-01', 'holiday-new-years-day'],
    ['2026-05-01', 'holiday-labor-day'],
    ['2026-10-01', 'holiday-national-day'],
    ['2025-01-28', 'holiday-lunar-new-years-eve'],
    ['2025-01-29', 'holiday-lunar-new-year'],
    ['2025-02-12', 'holiday-lantern-festival'],
    ['2025-05-31', 'holiday-dragon-boat'],
    ['2025-10-06', 'holiday-mid-autumn'],
    ['2025-10-29', 'holiday-double-ninth'],
    ['2026-02-16', 'holiday-lunar-new-years-eve'],
    ['2026-02-17', 'holiday-lunar-new-year'],
    ['2026-03-03', 'holiday-lantern-festival'],
    ['2026-06-19', 'holiday-dragon-boat'],
    ['2026-09-25', 'holiday-mid-autumn'],
    ['2026-10-18', 'holiday-double-ninth'],
    ['2027-02-05', 'holiday-lunar-new-years-eve'],
    ['2027-02-06', 'holiday-lunar-new-year'],
    ['2027-02-20', 'holiday-lantern-festival'],
    ['2027-06-09', 'holiday-dragon-boat'],
    ['2027-09-15', 'holiday-mid-autumn'],
    ['2027-10-08', 'holiday-double-ninth'],
  ])('resolves %s to %s', (dateKey, ruleId) => {
    expect(getHolidayRuleForDateKey(dateKey)?.id).toBe(ruleId)
  })

  it('ignores ordinary dates and leap months', () => {
    expect(getHolidayRuleForDateKey('2025-12-31')).toBeNull()
    expect(getHolidayRuleForDateKey('2026-01-02')).toBeNull()
    expect(getHolidayRuleForDateKey('2026-04-30')).toBeNull()
    expect(getHolidayRuleForDateKey('2026-05-02')).toBeNull()
    expect(getHolidayRuleForDateKey('2026-09-30')).toBeNull()
    expect(getHolidayRuleForDateKey('2026-10-02')).toBeNull()
    expect(getHolidayRuleForDateKey('2027-02-04')).toBeNull()
    expect(getHolidayRuleForDateKey('2027-02-07')).toBeNull()
    expect(getHolidayRuleForDateKey('2027-02-21')).toBeNull()
    expect(getHolidayRuleForDateKey('2027-06-08')).toBeNull()
    expect(getHolidayRuleForDateKey('2027-06-10')).toBeNull()
    expect(getHolidayRuleForDateKey('2027-09-14')).toBeNull()
    expect(getHolidayRuleForDateKey('2027-09-16')).toBeNull()
    expect(getHolidayRuleForDateKey('2027-10-07')).toBeNull()
    expect(getHolidayRuleForDateKey('2027-10-09')).toBeNull()
    expect(getHolidayRuleForDateKey('2026-10-19')).toBeNull()
    expect(getHolidayRuleForDateKey('2025-07-29')).toBeNull()
    expect(getHolidayRuleForDateKey('1903-06-29')).toBeNull()
  })

  it('covers every maintained year and reports collisions in stable order', () => {
    expect(new Date().getFullYear(), '节日日期表即将到期，请续表').toBeLessThan(2031)
    for (let year = 2025; year <= 2031; year++) {
      expect(HOLIDAY_DATE_MAP[year]).toHaveLength(8)
      for (const date of HOLIDAY_DATE_MAP[year]) {
        expect(getHolidayRulesForDateKey(`${year}-${date}`).length).toBeGreaterThan(0)
      }
    }
    expect(getHolidayRulesForDateKey('2031-10-01').map((rule) => rule.id))
      .toEqual(['holiday-national-day', 'holiday-mid-autumn'])
    expect(getHolidayRuleForDateKey('2028-05-28')?.id).toBe('holiday-dragon-boat')
    expect(getHolidayRuleForDateKey('2028-06-27')).toBeNull()
    expect(getHolidayRuleForDateKey('2032-01-01')?.id).toBe('holiday-new-years-day')
  })

  it('fails closed for invalid local date keys', () => {
    expect(getHolidayRuleForDateKey('2026-02-30')).toBeNull()
    expect(getHolidayRuleForDateKey('2026/02/17')).toBeNull()
  })
})
