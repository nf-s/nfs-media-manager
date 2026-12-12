/**
 * The app's value formats. Dates use short month names, times are 24-hour, ages are in
 * words, and a missing value is an en dash.
 */

export const EMPTY_VALUE = '–'

const numberFormat = new Intl.NumberFormat('en')

/** `12,480` */
export function formatCount(value: number): string {
  return numberFormat.format(value)
}

const compactUnits = [
  [1_000_000_000, 'B'],
  [1_000_000, 'M'],
  [1_000, 'K'],
] as const

/**
 * `999`, `1K`, `12K`, `.1M`, `1M`: at most three characters, rounded down,
 * for count badges. From 100K a count is shown in tenths of the next unit
 * (123,456 is `.1M`). Put the full count from `formatCount` in the badge's
 * label.
 */
export function formatCompactCount(value: number): string {
  for (const [index, [size, suffix]] of compactUnits.entries()) {
    if (Math.abs(value) < size) continue
    const whole = Math.trunc(value / size)
    const larger = compactUnits[index - 1]
    if (Math.abs(whole) < 100 || !larger) return formatCount(whole) + suffix
    const tenths = Math.abs(Math.trunc(value / (larger[0] / 10)))
    return (value < 0 ? '-.' : '.') + tenths + larger[1]
  }
  return formatCount(value)
}

/** `128 albums`, `1 album`, and `6 of 128 albums` when filtered. */
export function formatItemCount(
  count: number,
  noun: { one: string; other: string },
  total?: number,
): string {
  const basis = total ?? count
  const label = basis === 1 ? noun.one : noun.other
  return total !== undefined && total !== count
    ? `${formatCount(count)} of ${formatCount(total)} ${label}`
    : `${formatCount(count)} ${label}`
}

function parse(value: string | number | Date): Date | null {
  const date = value instanceof Date ? value : new Date(value)
  return Number.isNaN(date.getTime()) ? null : date
}

const pad = (value: number, length = 2) => String(value).padStart(length, '0')
const months = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
]

function calendarDate(year: number, month: number, day: number) {
  return `${day} ${months[month - 1]} ${pad(year, 4)}`
}

export type PartialDate = {
  year: number
  month?: number | null
  day?: number | null
}

const partialDatePattern = /^(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?$/
const timestampPattern = /^\d{4}-\d{2}-\d{2}T/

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
 * A release date that may name only a year or a month: `1997`, `May 1997`,
 * `21 May 1997`. A full timestamp shows its UTC date.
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
  const month = `${months[parts.month - 1]} ${year}`
  if (parts.day === null) return month
  return inRange(parts.day, daysInMonth(parts.year, parts.month))
    ? calendarDate(parts.year, parts.month, parts.day)
    : EMPTY_VALUE
}

/** Keep calendar dates literal. Show timestamps in local time or the requested zone. */
export function formatDate(
  value: string | number | Date | null | undefined,
  timeZone?: string,
): string {
  if (typeof value === 'string' && partialDatePattern.test(value))
    return formatPartialDate(value)
  const date = value == null ? null : parse(value)
  if (!date) return EMPTY_VALUE
  if (timeZone === 'UTC')
    return calendarDate(
      date.getUTCFullYear(),
      date.getUTCMonth() + 1,
      date.getUTCDate(),
    )
  if (timeZone) {
    const parts = new Intl.DateTimeFormat('en', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: 'numeric',
    }).formatToParts(date)
    const part = (type: 'year' | 'month' | 'day') =>
      parts.find((entry) => entry.type === type)?.value
    return calendarDate(
      Number(part('year')),
      Number(part('month')),
      Number(part('day')),
    )
  }
  return calendarDate(date.getFullYear(), date.getMonth() + 1, date.getDate())
}

/** `14:20` in local 24-hour time. */
export function formatTime(value: string | number | Date | null | undefined) {
  const date = value == null ? null : parse(value)
  if (!date) return EMPTY_VALUE
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/** `16 Nov 2026 14:20` */
export function formatDateTime(
  value: string | number | Date | null | undefined,
) {
  const date = value == null ? null : parse(value)
  if (!date) return EMPTY_VALUE
  return `${formatDate(date)} ${formatTime(date)}`
}

/** `just now`, `5 min ago`, `3 h ago`, `2 days ago`, `4 months ago`, `2 years ago`. */
export function formatAge(
  value: string | number | Date | null | undefined,
  now: Date = new Date(),
) {
  const date = value == null ? null : parse(value)
  if (!date) return EMPTY_VALUE
  const seconds = Math.max(0, (now.getTime() - date.getTime()) / 1000)
  if (seconds < 60) return 'just now'
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes} min ago`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours} h ago`
  const days = Math.floor(hours / 24)
  if (days < 60) return days === 1 ? '1 day ago' : `${days} days ago`
  const months = Math.round(days / 30.44)
  if (months < 24) return `${months} months ago`
  return `${Math.round(days / 365.25)} years ago`
}

/** A wait until a time today or later: `14:20`, or `17 Nov 2026 09:00`. */
export function formatUntil(
  value: string | number | Date | null | undefined,
  now: Date = new Date(),
) {
  const date = value == null ? null : parse(value)
  if (!date) return EMPTY_VALUE
  return formatDate(date) === formatDate(now)
    ? formatTime(date)
    : formatDateTime(date)
}

/** Track length: `4:10`, or `1:02:45`. */
export function formatTrackLength(ms: number | null | undefined) {
  if (ms == null || !Number.isFinite(ms)) return EMPTY_VALUE
  const seconds = Math.round(ms / 1000)
  const hours = Math.floor(seconds / 3600)
  const minutes = Math.floor((seconds % 3600) / 60)
  const rest = pad(seconds % 60)
  return hours ? `${hours}:${pad(minutes)}:${rest}` : `${minutes}:${rest}`
}

/** Running time: `42 min`, or `2h 51m`. */
export function formatRuntime(minutes: number | null | undefined) {
  if (minutes == null || !Number.isFinite(minutes)) return EMPTY_VALUE
  const whole = Math.round(minutes)
  return whole < 60
    ? `${whole} min`
    : `${Math.floor(whole / 60)}h ${whole % 60}m`
}

/** How long a job took: `8s`, `4m 12s`, `1h 05m`. */
export function formatElapsed(ms: number | null | undefined) {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return EMPTY_VALUE
  const seconds = Math.round(ms / 1000)
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m ${pad(seconds % 60)}s`
  return `${Math.floor(minutes / 60)}h ${pad(minutes % 60)}m`
}
