import { describe, expect, it, vi } from 'vitest'
import { getStatusQuotes, normalizeStatusDisplay, parseQuotes, randomQuoteIndex } from '@/services/statusQuotes'

describe('status quotes', () => {
  it('keeps old settings on the filename default and selects a style', () => {
    expect(normalizeStatusDisplay(undefined).mode).toBe('file')
    expect(getStatusQuotes({ mode: 'quotes', style: 'leisurely', customQuotes: [] })).toContain('七八个星天外，两三点雨山前。')
    expect(getStatusQuotes({ mode: 'quotes', style: 'inspiring', customQuotes: [] })).not.toContain('七八个星天外，两三点雨山前。')
  })
  it('imports text literally and rejects oversized or invalid lists', () => {
    expect(parseQuotes('\ufeff<script>alert(1)</script>\n好句\n好句')).toEqual(['<script>alert(1)</script>', '好句'])
    expect(parseQuotes('字'.repeat(39))).toEqual(['字'.repeat(39)])
    expect(() => parseQuotes('字'.repeat(40))).toThrow()
    expect(normalizeStatusDisplay({ customQuotes: ['字'.repeat(40)] }).customQuotes).toEqual([])
    expect(() => parseQuotes(Array(201).fill('句').join('\n'))).toThrow()
    expect(normalizeStatusDisplay({ customQuotes: ['ok', 42] }).customQuotes).toEqual([])
  })
  it('provides 50 distinct quotes per style and a combined pool of 100', () => {
    const base = { mode: 'quotes' as const, customQuotes: [] }
    const inspiring = getStatusQuotes({ ...base, style: 'inspiring' })
    const leisurely = getStatusQuotes({ ...base, style: 'leisurely' })
    const mixed = getStatusQuotes({ ...base, style: 'mixed' })
    expect(inspiring).toHaveLength(50)
    expect(leisurely).toHaveLength(50)
    expect(new Set(mixed).size).toBe(100)
    expect(mixed).toEqual([...inspiring, ...leisurely])
    expect(normalizeStatusDisplay(undefined).style).toBe('mixed')
  })
  it('keeps custom quotes separate from all built-in sources', () => {
    const customQuotes = ['自定义句子']
    const base = { mode: 'quotes' as const, customQuotes }
    for (const style of ['mixed', 'inspiring', 'leisurely'] as const) {
      expect(getStatusQuotes({ ...base, style })).not.toContain(customQuotes[0])
    }
    expect(getStatusQuotes({ ...base, style: 'custom' })).toEqual(customQuotes)
    expect(getStatusQuotes({ ...base, style: 'custom', customQuotes: [] })).toEqual([])
    expect(normalizeStatusDisplay({ style: 'custom', customQuotes }).style).toBe('custom')
  })
  it('selects randomly without repeating the previous quote', () => {
    const random = vi.spyOn(Math, 'random')
    random.mockReturnValue(0)
    expect(randomQuoteIndex(5)).toBe(0)
    expect(randomQuoteIndex(5, 0)).toBe(1)
    random.mockReturnValue(0.99)
    expect(randomQuoteIndex(5, 2)).toBe(4)
    random.mockRestore()
  })
})
