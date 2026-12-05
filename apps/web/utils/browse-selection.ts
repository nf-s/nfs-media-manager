/** An inclusive interval of zero-based positions in one ordered Browse result. */
export type BrowseInterval = [number, number]

export function countBrowsePositions(ranges: readonly BrowseInterval[]) {
  return ranges.reduce((count, [start, end]) => count + end - start + 1, 0)
}

export function hasBrowsePosition(
  ranges: readonly BrowseInterval[],
  index: number,
) {
  return ranges.some(([start, end]) => start <= index && index <= end)
}

/** Add or subtract an interval, keeping the result ordered and disjoint. */
export function setBrowseInterval(
  ranges: readonly BrowseInterval[],
  first: number,
  last: number,
  checked: boolean,
): BrowseInterval[] {
  let start = Math.min(first, last)
  let end = Math.max(first, last)
  const next: BrowseInterval[] = []
  for (const [low, high] of ranges) {
    if (!checked) {
      if (low < start) next.push([low, Math.min(high, start - 1)])
      if (high > end) next.push([Math.max(low, end + 1), high])
    } else if (high < start - 1 || low > end + 1) {
      next.push([low, high])
    } else {
      start = Math.min(start, low)
      end = Math.max(end, high)
    }
  }
  if (checked) next.push([start, end])
  return next.sort(([a], [b]) => a - b)
}
