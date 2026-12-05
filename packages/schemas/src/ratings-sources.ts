import type { BrowseField } from './browse'
import type { RatingsSource } from './ratings-explorer'

const audience = new Set([
  'ratingImdbValue',
  'ratingTmdbValue',
  'ratingTrakt',
  'ratingLetterboxd',
  'ratingMetacriticUser',
  'ratingRymValue',
  'ratingDiscogsValue',
  'ratingRtAudience',
])
const critics = new Set([
  'ratingMetascore',
  'ratingRt',
  'ratingMetacriticValue',
])

/** Source definitions shared by the query and the Browse column picker. */
export function ratingSourcesForFields(
  library: 'album' | 'film',
  fields: readonly BrowseField[],
): RatingsSource[] {
  const sources = new Map<string, RatingsSource>()
  for (const field of fields) {
    if (field.type !== 'number' || sources.has(field.key)) continue
    const personal = library === 'film' && field.key === 'ratingImdbPersonal'
    const scale = field.rating?.scale ?? (personal ? 10 : undefined)
    if (!scale) continue
    sources.set(field.key, {
      key: field.key,
      label: field.label,
      shortLabel: field.rating?.shortLabel,
      scale,
      votesKey: field.rating?.votesKey,
      hasVotes: Boolean(field.rating?.votesKey),
      group: personal
        ? 'personal'
        : critics.has(field.key)
          ? 'critics'
          : audience.has(field.key)
            ? 'audience'
            : 'other',
    })
  }
  return [...sources.values()]
}
