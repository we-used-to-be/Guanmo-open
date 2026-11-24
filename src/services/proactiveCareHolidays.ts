import type { ProactiveCareRule, ProactiveCareRuleId } from './proactiveCareRules'

type HolidayDate =
  | { kind: 'lunar-day'; month: number; day: number }
  | { kind: 'lunar-new-years-eve' }
  | { kind: 'gregorian-day'; month: number; day: number }
  | { kind: 'annual-map' }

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
  {
    id: 'holiday-qingming',
    priority: 15,
    date: { kind: 'annual-map' },
    messages: [
      '清明时节，春风轻拂。愿思念有所寄托，岁月温柔如初。',
      '又是一年清明，愿故人安息，生者安康，心中常有温暖。',
      '清明春意浓，微风寄思念。愿岁月静好，心中常暖。',
    ],
  },
  {
    id: 'holiday-winter-solstice',
    priority: 15,
    date: { kind: 'annual-map' },
    messages: [
      '冬至到了。过了今天，白昼就会一点点变长。',
      '今天冬至。饺子也好，汤圆也好，趁热吃就好。',
      '冬至安康。天冷的时候，一碗热汤正好。',
    ],
  },
] as const


// 香港天文台公历与农历对照表：https://www.hko.gov.hk/sc/gts/time/conversion.htm
// 每年续表时逐项核对正月、正五月、正八月、正九月、除夕及两个节气。
// 字段顺序为除夕、春节、元宵、端午、中秋、重阳、清明、冬至。
const annualIds = [
  'holiday-lunar-new-years-eve', 'holiday-lunar-new-year', 'holiday-lantern-festival',
  'holiday-dragon-boat', 'holiday-mid-autumn', 'holiday-double-ninth',
  'holiday-qingming', 'holiday-winter-solstice',
] as const

export const HOLIDAY_DATE_MAP: Record<number, readonly string[]> = {
  2025: ['01-28', '01-29', '02-12', '05-31', '10-06', '10-29', '04-04', '12-21'],
  2026: ['02-16', '02-17', '03-03', '06-19', '09-25', '10-18', '04-05', '12-22'],
  2027: ['02-05', '02-06', '02-20', '06-09', '09-15', '10-08', '04-05', '12-22'],
  2028: ['01-25', '01-26', '02-09', '05-28', '10-03', '10-26', '04-04', '12-21'],
  2029: ['02-12', '02-13', '02-27', '06-16', '09-22', '10-16', '04-04', '12-21'],
  2030: ['02-02', '02-03', '02-17', '06-05', '09-12', '10-05', '04-05', '12-22'],
  2031: ['01-22', '01-23', '02-06', '06-24', '10-01', '10-24', '04-05', '12-22'],
}

let warnedExpired = false

export function getHolidayRulesForDateKey(dateKey: string): ProactiveCareHolidayRule[] {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) return []
  const [year, month, day] = dateKey.split('-').map(Number)
  const date = new Date(Date.UTC(year, month - 1, day, 12))
  if (year < 1900 || date.toISOString().slice(0, 10) !== dateKey) return []
  if (year > 2031 && !warnedExpired) {
    warnedExpired = true
    console.warn('[ProactiveCare] 节日日期表已过期，请续表')
  }
  const dates = HOLIDAY_DATE_MAP[year]
  return HOLIDAY_RULES.filter((rule) => {
    if (rule.date.kind === 'gregorian-day') {
      return rule.date.month === month && rule.date.day === day
    }
    const index = annualIds.indexOf(rule.id as typeof annualIds[number])
    return index >= 0 && dates?.[index] === dateKey.slice(5)
  }).sort((a, b) => {
    const fixedOrder = Number(b.date.kind === 'gregorian-day') - Number(a.date.kind === 'gregorian-day')
    return fixedOrder || a.id.localeCompare(b.id, 'en')
  })
}

export function getHolidayRuleForDateKey(dateKey: string): ProactiveCareHolidayRule | null {
  return getHolidayRulesForDateKey(dateKey)[0] ?? null
}
