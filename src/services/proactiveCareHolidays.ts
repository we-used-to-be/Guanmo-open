import type { ProactiveCareRule, ProactiveCareRuleId } from './proactiveCareRules'

type HolidayDate =
  | { kind: 'lunar-day'; month: number; day: number }
  | { kind: 'lunar-new-years-eve' }
  | { kind: 'gregorian-day'; month: number; day: number }

export interface ProactiveCareHolidayRule extends ProactiveCareRule {
  id: Extract<ProactiveCareRuleId, `holiday-${string}`>
  date: HolidayDate
}

export const HOLIDAY_RULES: readonly ProactiveCareHolidayRule[] = [
  {
    id: 'holiday-new-years-day',
    priority: 15,
    date: { kind: 'gregorian-day', month: 1, day: 1 },
    messages: [
      '新年快乐！愿新的一年，有新的故事，也有值得期待的风景。',
      '新的一年如约而至，愿你所行皆坦途，所遇皆美好。',
      '翻过旧日的篇章，愿新的一年写满欢喜与收获。',
    ],
  },
  {
    id: 'holiday-labor-day',
    priority: 15,
    date: { kind: 'gregorian-day', month: 5, day: 1 },
    messages: [
      '劳动节快乐！认真生活的你，也值得好好休息。',
      '劳动节快乐！愿每一份辛勤付出都有收获，也愿你有时间好好休息。',
      '五一快乐！暂时放下忙碌，去感受生活里的小美好吧。',
    ],
  },
  {
    id: 'holiday-national-day',
    priority: 15,
    date: { kind: 'gregorian-day', month: 10, day: 1 },
    messages: [
      '国庆快乐！山河锦绣，岁月安然，愿你假期愉快。',
      '又是一年国庆时，愿山河无恙，也愿你平安顺遂。',
      '国庆节到了，愿你趁着秋色正好，遇见更多美好。',
    ],
  },
  {
    id: 'holiday-lunar-new-year',
    priority: 15,
    date: { kind: 'lunar-day', month: 1, day: 1 },
    messages: [
      '新春快乐！愿新的一年，所行皆坦途，所遇皆美好。',
      '新的一年，愿你有新的收获，也有属于自己的悠闲时光。',
      '春节快乐！愿新的一年平安顺遂，万事皆有期待。',
    ],
  },
  {
    id: 'holiday-lantern-festival',
    priority: 15,
    date: { kind: 'lunar-day', month: 1, day: 15 },
    messages: [
      '元宵快乐！愿灯火可亲，团圆常在。',
      '又是一年元宵时，愿生活有甜，心中有暖。',
      '灯火映万家，团圆共此时。祝你元宵节快乐！',
    ],
  },
  {
    id: 'holiday-dragon-boat',
    priority: 15,
    date: { kind: 'lunar-day', month: 5, day: 5 },
    messages: [
      '端午安康！愿你平安顺遂，事事顺心。',
      '又是一年粽叶飘香，愿你度过一个轻松愉快的端午。',
      '端午到了，忙碌之余，也别忘了享受节日的闲暇。',
    ],
  },
  {
    id: 'holiday-mid-autumn',
    priority: 15,
    date: { kind: 'lunar-day', month: 8, day: 15 },
    messages: [
      '中秋快乐！愿月圆人团圆，所念皆如愿。',
      '又是一年中秋，愿你有人相伴，也有自在的时光。',
      '今夜月色正好，愿你平安喜乐，生活如意。',
    ],
  },
  {
    id: 'holiday-double-ninth',
    priority: 15,
    date: { kind: 'lunar-day', month: 9, day: 9 },
    messages: [
      '重阳安康！愿岁月从容，平安常伴。',
      '又到重阳，记得抽空问候家人，也照顾好自己。',
      '秋意渐浓，愿你心情明朗，日子安然。',
    ],
  },
  {
    id: 'holiday-lunar-new-years-eve',
    priority: 15,
    date: { kind: 'lunar-new-years-eve' },
    messages: [
      '除夕快乐！这一年辛苦了，愿新的一年有更多值得期待的事。',
      '旧岁将尽，新年将至。愿所有努力都有回响。',
      '又是一年除夕夜，愿你放下忙碌，安心迎接新的一年。',
    ],
  },
] as const

// ICU's Chinese calendar places the 2027 lunar new year and Lantern Festival one
// Gregorian day late in some runtimes. Pin the verified 2027 dates and adjacent
// false positives so holiday reminders remain consistent across WebView versions.
const VERIFIED_GREGORIAN_OVERRIDES: Record<string, ProactiveCareHolidayRule['id'] | null> = {
  '2027-02-05': 'holiday-lunar-new-years-eve',
  '2027-02-06': 'holiday-lunar-new-year',
  '2027-02-07': null,
  '2027-02-20': 'holiday-lantern-festival',
  '2027-02-21': null,
  '2027-06-09': 'holiday-dragon-boat',
  '2027-09-15': 'holiday-mid-autumn',
  '2027-10-08': 'holiday-double-ninth',
}

let chineseCalendarFormatter: Intl.DateTimeFormat | null | undefined

function getChineseCalendarFormatter(): Intl.DateTimeFormat | null {
  if (chineseCalendarFormatter !== undefined) return chineseCalendarFormatter
  try {
    const formatter = new Intl.DateTimeFormat('en-u-ca-chinese', {
      calendar: 'chinese',
      month: 'numeric',
      day: 'numeric',
      timeZone: 'UTC',
    })
    chineseCalendarFormatter = formatter.resolvedOptions().calendar === 'chinese' ? formatter : null
  } catch {
    chineseCalendarFormatter = null
  }
  return chineseCalendarFormatter
}

interface LunarDateParts {
  month: number
  day: number
  isLeapMonth: boolean
}

function parseDateKey(dateKey: string): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateKey)
  if (!match) return null
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  if (year < 1900 || month < 1 || month > 12 || day < 1 || day > 31) return null
  const date = new Date(Date.UTC(year, month - 1, day, 12))
  return date.toISOString().slice(0, 10) === dateKey ? date : null
}

function getLunarDateParts(date: Date): LunarDateParts | null {
  const formatter = getChineseCalendarFormatter()
  if (!formatter) return null
  try {
    const parts = formatter.formatToParts(date)
    const monthValue = parts.find((part) => part.type === 'month')?.value ?? ''
    const dayValue = parts.find((part) => part.type === 'day')?.value ?? ''
    const monthMatch = /^(\d{1,2})(bis)?$/i.exec(monthValue)
    const day = Number(dayValue)
    if (!monthMatch || !Number.isInteger(day) || day < 1 || day > 30) return null
    const month = Number(monthMatch[1])
    if (month < 1 || month > 12) return null
    return { month, day, isLeapMonth: Boolean(monthMatch[2]) }
  } catch {
    return null
  }
}

/** Resolve one holiday from a local Gregorian YYYY-MM-DD key. */
export function getHolidayRuleForDateKey(dateKey: string): ProactiveCareHolidayRule | null {
  if (Object.prototype.hasOwnProperty.call(VERIFIED_GREGORIAN_OVERRIDES, dateKey)) {
    const ruleId = VERIFIED_GREGORIAN_OVERRIDES[dateKey]
    return ruleId ? HOLIDAY_RULES.find((rule) => rule.id === ruleId) ?? null : null
  }

  const date = parseDateKey(dateKey)
  if (!date) return null

  const gregorianMonth = date.getUTCMonth() + 1
  const gregorianDay = date.getUTCDate()
  const gregorianHoliday = HOLIDAY_RULES.find((rule) => (
    rule.date.kind === 'gregorian-day'
    && rule.date.month === gregorianMonth
    && rule.date.day === gregorianDay
  ))
  if (gregorianHoliday) return gregorianHoliday

  const lunarDate = getLunarDateParts(date)
  if (!lunarDate) return null

  for (const rule of HOLIDAY_RULES) {
    if (rule.date.kind === 'gregorian-day') continue
    if (rule.date.kind === 'lunar-new-years-eve') {
      const nextDate = new Date(date.getTime() + 24 * 60 * 60 * 1000)
      const nextLunarDate = getLunarDateParts(nextDate)
      if (
        lunarDate.month === 12
        && nextLunarDate?.month === 1
        && nextLunarDate.day === 1
        && !nextLunarDate.isLeapMonth
      ) return rule
      continue
    }
    if (
      !lunarDate.isLeapMonth
      && lunarDate.month === rule.date.month
      && lunarDate.day === rule.date.day
    ) return rule
  }
  return null
}
