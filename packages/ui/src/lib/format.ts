import { EMPTY_VALUE, formatDate } from '@repo/schemas/value-format'

export * from '@repo/schemas/value-format'

export type PartialDate = {
  year: number
  month?: number | null
  day?: number | null
}

const partialDatePattern = /^(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?$/
const timestampPattern = /^\d{4}-\d{2}-\d{2}T/

const pad = (value: number, length = 2) => String(value).padStart(length, '0')

function partialDateParts(value: string | PartialDate) {
  if (typeof value !== 'string')
    return {
      year: value.year,
      month: value.month ?? null,
      day: value.month == null ? null : (value.day ?? null),
    }
  const match = partialDatePattern.exec(value)
  if (!match) return null
  const [, year, month, day] = match
  return {
    year: Number(year),
    month: month ? Number(month) : null,
    day: day ? Number(day) : null,
  }
}

function daysInMonth(year: number, month: number) {
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
  return [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1]
}

const inRange = (value: number, max: number | undefined) =>
  Number.isInteger(value) && value >= 1 && max !== undefined && value <= max

/**
 * A release date that may name only a year or a month: `1997`, `1997-05`,
 * `1997-05-21`. A full timestamp shows its UTC date.
 */
export function formatPartialDate(
  value: string | PartialDate | null | undefined,
) {
  if (value == null) return EMPTY_VALUE
  if (typeof value === 'string' && timestampPattern.test(value))
    return formatDate(value, 'UTC')
  const parts = partialDateParts(value)
  if (!parts || !inRange(parts.year, 9999)) return EMPTY_VALUE
  const year = pad(parts.year, 4)
  if (parts.month === null) return year
  if (!inRange(parts.month, 12)) return EMPTY_VALUE
  const month = `${year}-${pad(parts.month)}`
  if (parts.day === null) return month
  return inRange(parts.day, daysInMonth(parts.year, parts.month))
    ? `${month}-${pad(parts.day)}`
    : EMPTY_VALUE
}

/**
 * A share of a whole as a percentage: `42%`, with one decimal where a whole
 * number would round to 0% or 100% (`0.3%`, `99.7%`), and `0%` and `100%`
 * exactly. `part` of `whole`; 0% when `whole` is 0.
 */
export function formatShare(part: number, whole: number): string {
  const percent = whole > 0 ? (part / whole) * 100 : 0
  if (percent >= 99.5 || percent < 0.5)
    return `${percent.toFixed(percent ? 1 : 0).replace(/\.0$/, '')}%`
  return `${Math.round(percent)}%`
}
