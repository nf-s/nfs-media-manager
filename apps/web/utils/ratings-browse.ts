import type { z } from 'zod'
import { readJsonQuery } from '@repo/schemas/common'
import {
  RatingsBrowseConfigSchema,
  type RatingsRange,
} from '@repo/schemas/ratings-explorer'

export type RatingsBrowseConfig = z.infer<typeof RatingsBrowseConfigSchema>

/** The URL key of a rating range pill's label. */
const rangeLabelKey = (dimension: string) => 'ratingRange.' + dimension

/** The `ratings` URL parameter, or undefined when it is missing or invalid. */
export function readRatingsConfig(
  value: string | null,
): RatingsBrowseConfig | undefined {
  const parsed = RatingsBrowseConfigSchema.safeParse(readJsonQuery(value))
  return parsed.success ? parsed.data : undefined
}

/**
 * The `ratings` value of a results request. Adjusted orders the rows only
 * while they are sorted by a rating source (`adjustable`).
 */
export function ratingsRequestConfig(
  config: RatingsBrowseConfig,
  adjustable: boolean,
): string {
  return JSON.stringify({
    ...config,
    adjustedSort: config.adjustedSort && adjustable,
  })
}

/**
 * The `ratings` value of a Browse request: the rating ranges chosen on
 * Ratings narrow Browse as they narrow Ratings, with the same scoring. Hide
 * without a score and Adjusted belong to Ratings. Without ranges Browse sends
 * none.
 */
export function browseRatingsConfig(value: string | null): string | undefined {
  const config = readRatingsConfig(value)
  return config?.ranges.length
    ? ratingsRequestConfig({ ...config, scoredOnly: false }, false)
    : undefined
}

/** The rating ranges of a URL with their pill labels. */
export function ratingRangePills(
  params: URLSearchParams,
): { dimension: string; label: string }[] {
  return (readRatingsConfig(params.get('ratings'))?.ranges ?? []).map(
    (range) => ({
      dimension: range.dimension,
      label:
        params.get(rangeLabelKey(range.dimension)) ??
        range.dimension + ' ' + range.first + '–' + range.last,
    }),
  )
}

/**
 * Sets the range of one rating `dimension` in `params`, with its pill
 * label, or clears it without `selection`. The other ranges stay, in
 * dimension order.
 */
export function setRatingRange(
  params: URLSearchParams,
  config: RatingsBrowseConfig,
  dimension: string,
  selection?: { range: RatingsRange; label: string },
) {
  const ranges = config.ranges.filter((range) => range.dimension !== dimension)
  if (selection) ranges.push(selection.range)
  params.set(
    'ratings',
    JSON.stringify({
      ...config,
      ranges: ranges.sort((a, b) => a.dimension.localeCompare(b.dimension)),
    }),
  )
  if (selection) params.set(rangeLabelKey(dimension), selection.label)
  else params.delete(rangeLabelKey(dimension))
}

/** Clears one rating range from the `ratings` parameter of `params`. */
export function clearRatingRange(params: URLSearchParams, dimension: string) {
  const config = readRatingsConfig(params.get('ratings'))
  if (config) setRatingRange(params, config, dimension)
  else params.delete(rangeLabelKey(dimension))
}
