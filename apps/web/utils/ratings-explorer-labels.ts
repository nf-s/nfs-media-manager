import { albumBrowseFields, filmBrowseFields } from '@repo/schemas/browse'
import type {
  RatingsRankingRequest,
  RatingsSource,
} from '@repo/schemas/ratings-explorer'
import { ratingSource } from './provider-ratings'

/** Default order and compact table headings of the built-in Ratings columns. */
export const ratingsSourceHeaders: ReadonlyMap<string, string> = new Map(
  Object.entries({
    ratingImdbPersonal: 'Mine',
    ratingImdbValue: 'IMDb',
    ratingTmdbValue: 'TMDb',
    ratingTrakt: 'Trakt',
    ratingLetterboxd: 'Lbxd',
    ratingRtAudience: 'RT aud',
    ratingMetacriticUser: 'MC users',
    ratingRt: 'RT',
    ratingMetascore: 'Meta',
    ratingRymValue: 'RYM',
    ratingDiscogsValue: 'Discogs',
    ratingMetacriticValue: 'Meta',
  }),
)

/** Use the Browse column label for a known source, including a plugin's own abbreviation. */
export function shortSource(
  source: RatingsSource,
  library: RatingsRankingRequest['library'],
) {
  if (source.shortLabel) return source.shortLabel
  if (source.group === 'personal') return 'Mine'
  const fields = library === 'film' ? filmBrowseFields : albumBrowseFields
  const display = fields.find(({ key }) => key === source.key)?.rating
  return display ? ratingSource(display, source.label) : source.label
}
