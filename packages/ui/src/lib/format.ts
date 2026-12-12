export * from '@repo/schemas/value-format'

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
