import { describe, expect, it } from 'vitest'
import { formatCompactCount } from '../src/value-format'

describe('formatCompactCount', () => {
  it('keeps counts below a thousand as they are', () => {
    expect(formatCompactCount(0)).toBe('0')
    expect(formatCompactCount(7)).toBe('7')
    expect(formatCompactCount(999)).toBe('999')
  })

  it('shows at most three characters, rounded down', () => {
    expect(formatCompactCount(1_000)).toBe('1K')
    expect(formatCompactCount(1_300)).toBe('1K')
    expect(formatCompactCount(1_999)).toBe('1K')
    expect(formatCompactCount(12_480)).toBe('12K')
    expect(formatCompactCount(99_999)).toBe('99K')
    expect(formatCompactCount(123_456)).toBe('.1M')
    expect(formatCompactCount(999_999)).toBe('.9M')
    expect(formatCompactCount(123_456_789)).toBe('.1B')
    expect(formatCompactCount(1_300_000)).toBe('1M')
    expect(formatCompactCount(2_500_000_000)).toBe('2B')
  })
})
