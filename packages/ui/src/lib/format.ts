import { EMPTY_VALUE, formatDateTime } from '@repo/schemas/value-format'

export * from '@repo/schemas/value-format'

/** Format the app's retry notices for display. Leave provider evidence and raw logs intact. */
export function formatRetryTimes(message: string) {
  return message.replace(
    /(Retry after |Provider is cooling down until |the schedule resumes the sync after )(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)\b/g,
    (original: string, prefix: string, at: string) => {
      const time = formatDateTime(at)
      return time === EMPTY_VALUE ? original : prefix + time
    },
  )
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
