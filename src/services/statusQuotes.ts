export type QuoteStyle = 'inspiring' | 'leisurely' | 'mixed' | 'custom'
export interface StatusDisplay {
  mode: 'file' | 'quotes'
  style: QuoteStyle
  customQuotes: string[]
}

export const DEFAULT_STATUS_DISPLAY: StatusDisplay = { mode: 'file', style: 'mixed', customQuotes: [] }
export const MAX_QUOTE_FILE_BYTES = 64 * 1024
export const MAX_QUOTES = 200
export const MAX_QUOTE_LENGTH = 39

export function parseQuotes(text: string): string[] {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
  if (!lines.length || lines.length > MAX_QUOTES || lines.some((line) => line.length > MAX_QUOTE_LENGTH || Array.from(line).some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127))) {
    throw new Error(`请提供 1 至 200 条名言，每行一条，每条不超过 ${MAX_QUOTE_LENGTH} 字。`)
  }
  return [...new Set(lines)]
}

export function normalizeStatusDisplay(value: unknown): StatusDisplay {
  const item = value && typeof value === 'object' ? value as Partial<StatusDisplay> : {}
  let customQuotes: string[] = []
  if (Array.isArray(item.customQuotes) && item.customQuotes.every((quote) => typeof quote === 'string')) {
    try { customQuotes = parseQuotes(item.customQuotes.join('\n')) } catch { /* ignore invalid persisted input */ }
  }
  return {
    mode: item.mode === 'quotes' ? 'quotes' : 'file',
    style: item.style === 'inspiring' || item.style === 'leisurely' || item.style === 'custom' ? item.style : 'mixed',
    customQuotes,
  }
}

const inspiring = [
  '不畏浮云遮望眼，只缘身在最高层。', '长风破浪会有时，直挂云帆济沧海。',
  '千磨万击还坚劲，任尔东西南北风。', '山重水复疑无路，柳暗花明又一村。',
  '会当凌绝顶，一览众山小。', '莫愁前路无知己，天下谁人不识君。',
  '路漫漫其修远兮，吾将上下而求索。', '苔花如米小，也学牡丹开。',
  '天行健，君子以自强不息。', '千里之行，始于足下。',
  '锲而不舍，金石可镂。', '不积跬步，无以至千里。',
  '穷且益坚，不坠青云之志。', '海阔凭鱼跃，天高任鸟飞。',
  '欲穷千里目，更上一层楼。', '沉舟侧畔千帆过，病树前头万木春。',
  '雄关漫道真如铁，而今迈步从头越。', '纸上得来终觉浅，绝知此事要躬行。',
  '读书破万卷，下笔如有神。', '少壮工夫老始成。',
  '业精于勤，荒于嬉。', '学而不思则罔，思而不学则殆。',
  '温故而知新，可以为师矣。', '知之者不如好之者，好之者不如乐之者。',
  '三人行，必有我师焉。', '敏而好学，不耻下问。',
  '学如不及，犹恐失之。', '博观而约取，厚积而薄发。',
  '天生我材必有用。', '宝剑锋从磨砺出，梅花香自苦寒来。',
  '江山代有才人出，各领风骚数百年。', '青山一道同云雨，明月何曾是两乡。',
  '行百里者半九十。', '志不强者智不达。',
  '志当存高远。', '精诚所至，金石为开。',
  '知不足，然后能自反也。', '学而时习之，不亦说乎。',
  '见贤思齐焉，见不贤而内自省也。', '玉不琢，不成器。',
  '问渠那得清如许？为有源头活水来。', '等闲识得东风面，万紫千红总是春。',
  '芳林新叶催陈叶，流水前波让后波。', '草木蔓发，春山可望。',
  '青春须早为，岂能长少年。', '少年易学老难成，一寸光阴不可轻。',
  '人勤春来早。', '功崇惟志，业广惟勤。',
  '为者常成，行者常至。', '日日行，不怕千万里。',
]
const leisurely = [
  '七八个星天外，两三点雨山前。', '采菊东篱下，悠然见南山。',
  '明月松间照，清泉石上流。', '行到水穷处，坐看云起时。',
  '竹杖芒鞋轻胜马，谁怕？一蓑烟雨任平生。', '绿蚁新醅酒，红泥小火炉。',
  '小荷才露尖尖角，早有蜻蜓立上头。', '春水碧于天，画船听雨眠。',
  '大漠孤烟直，长河落日圆。', '江流天地外，山色有无中。',
  '空山新雨后，天气晚来秋。', '稻花香里说丰年，听取蛙声一片。',
  '接天莲叶无穷碧，映日荷花别样红。', '迟日江山丽，春风花草香。',
  '泥融飞燕子，沙暖睡鸳鸯。', '两个黄鹂鸣翠柳，一行白鹭上青天。',
  '留连戏蝶时时舞，自在娇莺恰恰啼。', '日出江花红胜火，春来江水绿如蓝。',
  '几处早莺争暖树，谁家新燕啄春泥。', '乱花渐欲迷人眼，浅草才能没马蹄。',
  '竹外桃花三两枝，春江水暖鸭先知。', '蒌蒿满地芦芽短，正是河豚欲上时。',
  '梅子黄时日日晴，小溪泛尽却山行。', '绿阴不减来时路，添得黄鹂四五声。',
  '水光潋滟晴方好，山色空蒙雨亦奇。', '欲把西湖比西子，淡妆浓抹总相宜。',
  '沾衣欲湿杏花雨，吹面不寒杨柳风。', '春风又绿江南岸，明月何时照我还。',
  '小楼一夜听春雨，深巷明朝卖杏花。', '人闲桂花落，夜静春山空。',
  '月出惊山鸟，时鸣春涧中。', '山中何所有？岭上多白云。',
  '绿树村边合，青山郭外斜。', '开轩面场圃，把酒话桑麻。',
  '白日依山尽，黄河入海流。', '日长睡起无情思，闲看儿童捉柳花。',
  '最喜小儿亡赖，溪头卧剥莲蓬。', '千里莺啼绿映红，水村山郭酒旗风。',
  '春潮带雨晚来急，野渡无人舟自横。', '停车坐爱枫林晚，霜叶红于二月花。',
  '一年好景君须记，最是橙黄橘绿时。', '晴空一鹤排云上，便引诗情到碧霄。',
  '荷风送香气，竹露滴清响。', '微雨过，小荷翻，榴花开欲然。',
  '云青青兮欲雨，水澹澹兮生烟。', '山光悦鸟性，潭影空人心。',
  '深林人不知，明月来相照。', '晚来天欲雪，能饮一杯无？',
  '荷尽已无擎雨盖，菊残犹有傲霜枝。', '江南无所有，聊赠一枝春。',
]

export function randomQuoteIndex(length: number, previous = -1): number {
  if (length <= 1) return 0
  if (previous < 0 || previous >= length) return Math.floor(Math.random() * length)
  const index = Math.floor(Math.random() * (length - 1))
  return index >= previous ? index + 1 : index
}
export function getStatusQuotes(settings: StatusDisplay): string[] {
  if (settings.style === 'custom') return settings.customQuotes
  return settings.style === 'inspiring' ? inspiring : settings.style === 'leisurely' ? leisurely : [...inspiring, ...leisurely]
}
