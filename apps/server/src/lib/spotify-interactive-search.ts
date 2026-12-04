import { sql } from 'drizzle-orm'
import { DIRECT_PROVIDER_RESPONSE_SOURCE } from '@repo/schemas/provider-response'
import { SPOTIFY_INTERACTIVE_TRACK_SEARCH } from '@repo/schemas/spotify-track-search'
import { providerSnapshot } from '@/schemas/db'
import { createStableId } from './media-utils'

const spotifyInteractiveSupplement =
  'spotify-interactive-track-search-supplement'

export function spotifyInteractiveSearchMetadata(
  userId: string,
  supplemental = false,
) {
  return {
    kind: supplemental
      ? spotifyInteractiveSupplement
      : SPOTIFY_INTERACTIVE_TRACK_SEARCH,
    ownerKey: createStableId(SPOTIFY_INTERACTIVE_TRACK_SEARCH, userId),
  }
}

export const isInteractiveSpotifyTrackSearchResponse = sql`
  ${providerSnapshot.provider} = 'spotify'
  and ${providerSnapshot.source} = ${DIRECT_PROVIDER_RESPONSE_SOURCE}
  and ${providerSnapshot.normalizedData}->>'kind' = ${SPOTIFY_INTERACTIVE_TRACK_SEARCH}
`

/**
 * The kind of a stored Spotify search made by hand for a Last.fm suggestion
 * (SIMILAR-18). It is stored on the track whose Similar tab it was made from,
 * and is not one of that track's own searches or data.
 */
export const LASTFM_SIMILAR_SPOTIFY_SEARCH = 'lastfm-similar-spotify-search'

export const isLastfmSimilarSpotifySearchResponse = sql`
  ${providerSnapshot.provider} = 'spotify'
  and ${providerSnapshot.source} = ${DIRECT_PROVIDER_RESPONSE_SOURCE}
  and ${providerSnapshot.normalizedData}->>'kind' = ${LASTFM_SIMILAR_SPOTIFY_SEARCH}
`

export const isSupplementalSpotifyTrackSearchResponse = sql`
  ${providerSnapshot.provider} = 'spotify'
  and ${providerSnapshot.source} = ${DIRECT_PROVIDER_RESPONSE_SOURCE}
  and ${providerSnapshot.normalizedData}->>'kind' = ${spotifyInteractiveSupplement}
`

/** A search of Spotify's catalog from the Search page, saved with no item. */
export const SPOTIFY_CATALOG_SEARCH = 'spotify-catalog-search'

export function spotifyCatalogSearchOwnerKey(userId: string) {
  return createStableId(SPOTIFY_CATALOG_SEARCH, userId)
}

/**
 * Tags a saved catalog search with its owner and with the text and market it
 * answers. Text that differs only in case or spacing is the same search.
 */
export function spotifyCatalogSearchMetadata(
  userId: string,
  query: string,
  market: string | undefined,
) {
  const text = query.trim().toLowerCase().replace(/\s+/g, ' ')
  return {
    kind: SPOTIFY_CATALOG_SEARCH,
    ownerKey: spotifyCatalogSearchOwnerKey(userId),
    searchKey: createStableId(
      SPOTIFY_CATALOG_SEARCH,
      JSON.stringify([text, market ?? null]),
    ),
  }
}

export const isSpotifyCatalogSearchResponse = sql`
  ${providerSnapshot.provider} = 'spotify'
  and ${providerSnapshot.source} = ${DIRECT_PROVIDER_RESPONSE_SOURCE}
  and ${providerSnapshot.normalizedData}->>'kind' = ${SPOTIFY_CATALOG_SEARCH}
`
