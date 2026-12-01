import { z } from 'zod'
import { spotifyIdPattern } from './playback'
import { ResourceSearchScopeSchema } from './resource-search'

/**
 * The providers the app plays music from. Each has its own button and
 * section on the Search page; their catalogues are searched only on request.
 */
export const PlayableSearchProviderSchema = z.enum(['spotify'])
export type PlayableSearchProvider = z.infer<
  typeof PlayableSearchProviderSchema
>

/** The shortest text a provider is asked for. */
export const PROVIDER_SEARCH_MIN_LENGTH = 2

/**
 * SEARCH-26: one live search of a provider's catalogue. `libraryScope` says
 * what the page already lists: `library` leaves out library members, `all`
 * also leaves out items the catalogue knows outside the library.
 */
export const ProviderSearchRequestSchema = z
  .object({
    provider: PlayableSearchProviderSchema,
    q: z.string().trim().min(PROVIDER_SEARCH_MIN_LENGTH).max(200),
    libraryScope: ResourceSearchScopeSchema.default('library'),
  })
  .strict()
export type ProviderSearchRequest = z.infer<typeof ProviderSearchRequestSchema>

export const ProviderSearchKindSchema = z.enum([
  'album',
  'track',
  'artist',
  'playlist',
])
export type ProviderSearchKind = z.infer<typeof ProviderSearchKindSchema>

const spotifyId = z.string().regex(spotifyIdPattern)
const snapshotId = z.string().min(1).max(500)
const artistCredits = z
  .array(z.object({ id: spotifyId.nullable(), name: z.string() }))
  .optional()

const resultShape = {
  /** The provider's own id for the item. */
  id: spotifyId,
  title: z.string(),
  /** The item's page on the provider. */
  url: z.string().url(),
  artworkUrl: z.string().url().nullable(),
}

export const ProviderSearchResultSchema = z.discriminatedUnion('kind', [
  z.object({
    ...resultShape,
    kind: z.literal('album'),
    artists: z.array(z.string()),
    artistCredits,
    /** As the provider gives it: a year, a month or a day. */
    releaseDate: z.string().nullable(),
    trackCount: z.number().int().nonnegative().nullable(),
  }),
  z.object({
    ...resultShape,
    kind: z.literal('track'),
    artists: z.array(z.string()),
    artistCredits,
    albumId: spotifyId.nullable(),
    albumName: z.string().nullable(),
  }),
  z.object({ ...resultShape, kind: z.literal('artist') }),
  z.object({
    ...resultShape,
    kind: z.literal('playlist'),
    trackCount: z.number().int().nonnegative().nullable(),
  }),
])
export type ProviderSearchResult = z.infer<typeof ProviderSearchResultSchema>

/**
 * Why a search has no results to show: the provider has no credentials or
 * account, it needs a market, or its requests are paused until `retryAt`.
 */
export const ProviderSearchStatusSchema = z.enum([
  'ok',
  'not-connected',
  'market-required',
  'cooldown',
])
export type ProviderSearchStatus = z.infer<typeof ProviderSearchStatusSchema>

/**
 * The provider's matches of every kind in one list, best title match first,
 * without the items the page's library results already cover.
 */
export const ProviderSearchResponseSchema = z.object({
  provider: PlayableSearchProviderSchema,
  query: z.string(),
  status: ProviderSearchStatusSchema,
  /** When a paused provider accepts requests again. */
  retryAt: z.string().datetime().nullable(),
  /** The answer came from a saved response, with no request to the provider. */
  cached: z.boolean(),
  /** The retained successful Spotify response that supports links in the app. */
  snapshotId: snapshotId.optional(),
  results: z.array(ProviderSearchResultSchema),
})
export type ProviderSearchResponse = z.infer<
  typeof ProviderSearchResponseSchema
>

const openKind = z.enum(['album', 'artist'])
export const ProviderSearchOpenInputSchema = z.strictObject({
  snapshotId,
  kind: openKind,
  spotifyId,
})
export type ProviderSearchOpenInput = z.infer<
  typeof ProviderSearchOpenInputSchema
>

export const ProviderSearchOpenResultSchema = z.object({
  kind: openKind,
  id: z.string().min(1),
})
export type ProviderSearchOpenResult = z.infer<
  typeof ProviderSearchOpenResultSchema
>
