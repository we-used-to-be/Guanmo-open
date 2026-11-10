import { expect, it } from 'vitest'
import { extractToc } from '@/services/markdownToc'

it('目录只在同类、足够长且没有附加文本的围栏处结束代码块', () => {
  const markdown = [
    '  ````js',
    '```',
    '# shorter',
    '~~~~',
    '# different marker',
    '````js',
    '# trailing info',
    '  `````  ',
    '# outside',
  ].join('\n')

  expect(extractToc(markdown)).toEqual([{ id: 'heading-9', text: 'outside', level: 1, line: 9 }])
})
