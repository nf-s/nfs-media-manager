import { and, eq } from 'drizzle-orm'
import { z } from 'zod'
import { DIRECT_PROVIDER_RESPONSE_SOURCE } from '@repo/schemas/provider-response'
import {
  SPOTIFY_TRACK_SEARCH_LIMIT,
  SpotifyTrackSearchCandidateSchema,
  spotifyTrackSearchQuery,
} from '@repo/schemas/spotify-track-search'
import {
  LastfmSimilarParamsSchema,
  LastfmSimilarSpotifyMatchInputSchema,
  LastfmSimilarSpotifySearchInputSchema,
  LastfmSimilarSpotifySearchResultSchema,
  LastfmSuggestionPathSchema,
  type LastfmSimilar,
  type LastfmSimilarSpotifyMatchInput,
  type LastfmSimilarSpotifySearchInput,
  type LastfmSimilarSpotifySearchResult,
} from '@repo/schemas/tidal'
import { db } from '@/lib/db'
import { ServerError } from '@/lib/error'
import { createStableId } from '@/lib/media-utils'
import { LASTFM_SIMILAR_SPOTIFY_SEARCH } from '@/lib/spotify-interactive-search'
import { providerSnapshot } from '@/schemas/db'
import {
  findStoredLastfmSuggestion,
  getLastfmSimilar,
  recordLastfmSimilarMatch,
} from './lastfm-similar'
import { spotifyCodeMatchFromCandidate } from './lastfm-similar-lookup'
import { searchSpotifyTrackCandidatesInRequest } from './manual-add'
import { matchIdentity, recordMatchDecision } from './match-decisions'
import { storeSpotifyCodeLookup } from './spotify-similar-lookup'
import {
  spotifyMatchCandidates,
  spotifyMatchIdentity,
} from './spotify-track-search-acceptance'

function searchMetadata(userId: string) {
  return {
    kind: LASTFM_SIMILAR_SPOTIFY_SEARCH,
    ownerKey: createStableId(LASTFM_SIMILAR_SPOTIFY_SEARCH, userId),
  }
}

const SavedSearchSchema = z.object({
  kind: z.literal(LASTFM_SIMILAR_SPOTIFY_SEARCH),
  ownerKey: z.string(),
  trackId: LastfmSimilarParamsSchema.shape.id,
  lastfmPath: LastfmSuggestionPathSchema,
  query: z.string().max(200),
  candidates: z
    .array(SpotifyTrackSearchCandidateSchema)
    .max(SPOTIFY_TRACK_SEARCH_LIMIT),
})

async function requireSuggestion(id: string, lastfmPath: string) {
  const suggestion = await findStoredLastfmSuggestion({ id, lastfmPath })
  if (!suggestion)
    throw new ServerError({
      statusCode: 404,
      message: 'Last.fm suggestion not found.',
    })
  return suggestion
}

/**
 * Searches Spotify in the request for one stored Last.fm suggestion of the
 * track (SIMILAR-18), through Spotify's request gate, by its title and first
 * artist unless `query` is given. The response is stored on the track as it
 * arrives, then tagged with the suggestion and the candidates. The results
 * are not recorded as catalog tracks: a search alone changes nothing about
 * how the suggestion plays.
 */
export async function searchLastfmSimilarSpotify(
  { id, ...body }: LastfmSimilarSpotifySearchInput & { id: string },
  userId: string,
): Promise<LastfmSimilarSpotifySearchResult> {
  const trackId = LastfmSimilarParamsSchema.shape.id.parse(id)
  const input = LastfmSimilarSpotifySearchInputSchema.parse(body)
  const suggestion = await requireSuggestion(trackId, input.lastfmPath)
  const query =
    input.query ??
    spotifyTrackSearchQuery(suggestion.title, suggestion.artists[0] ?? '')
  if (!query)
    throw new ServerError({
      statusCode: 409,
      message: 'The suggestion has no title to search for.',
    })
  const search = await searchSpotifyTrackCandidatesInRequest(
    trackId,
    query,
    userId,
    input.market,
    undefined,
    searchMetadata(userId),
  )
  const saved = SavedSearchSchema.parse({
    ...searchMetadata(userId),
    trackId,
    lastfmPath: input.lastfmPath,
    query,
    candidates: search.items,
  })
  await db
    .update(providerSnapshot)
    .set({ normalizedData: saved })
    .where(eq(providerSnapshot.id, search.evidence.snapshotId))
  return LastfmSimilarSpotifySearchResultSchema.parse({
    query,
    lastfmPath: input.lastfmPath,
    searchId: search.evidence.snapshotId,
    searchedAt: search.evidence.observedAt.toISOString(),
    candidates: saved.candidates,
  })
}

/**
 * Saves the owner's choice of Spotify track for one Last.fm suggestion of the
 * track (SIMILAR-18): a candidate of a search stored for that suggestion,
 * with the search's response as evidence. It replaces an earlier choice, no
 * lookup replaces it, and the track's list is answered read again.
 */
export async function matchLastfmSimilarSpotify(
  { id, ...body }: LastfmSimilarSpotifyMatchInput & { id: string },
  userId: string,
): Promise<LastfmSimilar> {
  const trackId = LastfmSimilarParamsSchema.shape.id.parse(id)
  const input = LastfmSimilarSpotifyMatchInputSchema.parse(body)
  const suggestion = await requireSuggestion(trackId, input.lastfmPath)
  const [row] = await db
    .select({ data: providerSnapshot.normalizedData })
    .from(providerSnapshot)
    .where(
      and(
        eq(providerSnapshot.id, input.searchId),
        eq(providerSnapshot.mediaItemId, trackId),
        eq(providerSnapshot.provider, 'spotify'),
        eq(providerSnapshot.source, DIRECT_PROVIDER_RESPONSE_SOURCE),
      ),
    )
  const saved = SavedSearchSchema.safeParse(row?.data)
  if (
    !saved.success ||
    saved.data.trackId !== trackId ||
    saved.data.ownerKey !== searchMetadata(userId).ownerKey
  )
    throw new ServerError({
      statusCode: 404,
      message: 'Saved Spotify search not found.',
    })
  if (saved.data.lastfmPath !== input.lastfmPath)
    throw new ServerError({
      statusCode: 409,
      message: 'The Spotify search was made for another suggestion.',
    })
  const candidate = saved.data.candidates.find(
    (item) => item.spotifyTrackId === input.spotifyTrackId,
  )
  if (!candidate)
    throw new ServerError({
      statusCode: 404,
      message: 'Spotify candidate was not found in the stored search.',
    })
  const match = spotifyCodeMatchFromCandidate(candidate)
  if (!match)
    throw new ServerError({
      statusCode: 409,
      message: 'The Spotify candidate cannot be saved as a match.',
    })
  await db.transaction(async (tx) => {
    await storeSpotifyCodeLookup(
      {
        kind: 'lastfm',
        key: input.lastfmPath,
        match,
        jobId: null,
        manual: { responseId: input.searchId },
      },
      tx,
    )
    await recordMatchDecision(tx, {
      subject: {
        kind: 'similar-suggestion',
        id: JSON.stringify(['lastfm', trackId, input.lastfmPath]),
        identity: matchIdentity({
          title: suggestion.title,
          credits: suggestion.artists,
        }),
      },
      provider: 'spotify',
      step: 'similar-spotify-match',
      action: 'choose-candidate',
      chosen: {
        referenceType: 'track',
        externalId: candidate.spotifyTrackId,
        identity: spotifyMatchIdentity(candidate),
      },
      origin: 'search',
      matcher: { candidates: spotifyMatchCandidates(saved.data.candidates) },
      details: { searchId: input.searchId, responseId: input.searchId },
      userId,
    })
  })
  await recordLastfmSimilarMatch(trackId, input.lastfmPath)
  return getLastfmSimilar({ id: trackId })
}
