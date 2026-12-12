import { z } from 'zod'
import {
  LibraryPlaylistLibrarySchema,
  LibraryPlaylistViewSchema,
} from './browse'
import { LibraryScopeSchema } from './catalog'
import { PersonRoleSchema } from './common'
import {
  MixStationSchema,
  SubscriptionProviderSchema,
  SubscriptionPublishedPrecisionSchema,
} from './subscriptions'
import { PlaylistSourceSchema } from './tracks'

/** The result groups of the resource search, in their fixed order. */
export const ResourceSearchGroupKindSchema = z.enum([
  'album',
  'track',
  'artist',
  'playlist',
  'collection',
  'film',
  'person',
  'subscription',
  'channel',
  'mix',
  'show',
])
export type ResourceSearchGroupKind = z.infer<
  typeof ResourceSearchGroupKindSchema
>

/** Results of each group in a response that asks for every group. */
export const RESOURCE_SEARCH_GROUP_SIZE = 4

/** The resource search reads library members, or adds what is known outside it. */
export const ResourceSearchScopeSchema = LibraryScopeSchema.extract([
  'library',
  'all',
])
export type ResourceSearchScope = z.infer<typeof ResourceSearchScopeSchema>

/**
 * SEARCH-10: one text box over every kind. Without `kind` the response has
 * the first results of every group that matches; with it, one page of that
 * group. An empty `q` returns no groups.
 */
export const ResourceSearchQuerySchema = z.object({
  q: z.string().trim().max(200).default(''),
  libraryScope: ResourceSearchScopeSchema.default('library'),
  kind: ResourceSearchGroupKindSchema.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).max(10_000).default(0),
})
export type ResourceSearchQuery = z.infer<typeof ResourceSearchQuerySchema>

/** A name on the result's second line; `id` opens it when it has a page. */
export const ResourceSearchCreatorSchema = z.object({
  id: z.string().nullable(),
  name: z.string(),
})

const resultShape = {
  /** The id the kind's detail route uses. */
  id: z.string(),
  title: z.string(),
  /** Artists of albums and tracks, directors of films, the channel or show of a video or mix, the owner of an imported playlist. */
  creators: z.array(ResourceSearchCreatorSchema),
  artworkUrl: z.string().url().nullable(),
  inLibrary: z.boolean(),
  /** The other name that matched, when the title did not. */
  matchedName: z.string().nullable(),
}

export const ResourceSearchResultSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('album'),
    ...resultShape,
    releaseDate: z.string().nullable(),
    trackCount: z.number().int().nonnegative(),
    /** With `links` and `providerReferences`, what `albumSpotifyUri` reads. */
    spotifyUrl: z.string().nullable(),
    links: z.array(z.object({ url: z.string() })),
    providerReferences: z.array(
      z.object({ referenceType: z.string(), externalId: z.string() }),
    ),
  }),
  z.object({
    kind: z.literal('track'),
    ...resultShape,
    artists: z.array(z.string()),
    artistCredits: z.array(z.object({ id: z.string(), name: z.string() })),
    albumName: z.string().nullable(),
    album: z
      .object({ id: z.string(), title: z.string(), inLibrary: z.boolean() })
      .nullable(),
    spotifyTrackId: z.string().nullable(),
    spotifyAlbumId: z.string().nullable(),
    /** The Tracks Browse list row's values: duration, scrobbles and the library date. */
    durationSec: z.number().int().nullable().default(null),
    scrobbles: z.number().int().nonnegative().nullable().default(null),
    dateAdded: z.string().nullable().default(null),
  }),
  z.object({
    kind: z.literal('artist'),
    ...resultShape,
    albumCount: z.number().int().nonnegative(),
    trackCount: z.number().int().nonnegative(),
  }),
  z.object({
    kind: z.literal('playlist'),
    ...resultShape,
    /** Imported from a provider, made in the app, or a saved view. */
    playlistType: z.enum(['imported', 'library', 'smart']),
    /** The library of a library or smart playlist. */
    library: LibraryPlaylistLibrarySchema.nullable(),
    /** The saved view of a smart playlist. */
    view: LibraryPlaylistViewSchema.nullable(),
    ownerName: z.string().nullable(),
    source: PlaylistSourceSchema.nullable(),
    /** Tracks of an imported playlist, entries of a library playlist; null for a smart playlist. */
    itemCount: z.number().int().nonnegative().nullable(),
  }),
  z.object({
    kind: z.literal('collection'),
    ...resultShape,
    mediaType: z.enum(['album', 'film']),
    /** Members counted as the collection's list counts them in the scope. */
    itemCount: z.number().int().nonnegative(),
  }),
  z.object({
    kind: z.literal('film'),
    ...resultShape,
    releaseDate: z.string().nullable(),
  }),
  z.object({
    kind: z.literal('person'),
    ...resultShape,
    /** As the People list: credited as director or actor on a counted film. */
    roles: z.array(PersonRoleSchema),
    /** Films counted as the People list counts them in the scope. */
    filmCount: z.number().int().nonnegative(),
  }),
  z.object({
    kind: z.literal('subscription'),
    ...resultShape,
    type: SubscriptionProviderSchema,
    publishedAt: z.string().datetime(),
    publishedPrecision: SubscriptionPublishedPrecisionSchema.optional(),
  }),
  z.object({
    kind: z.literal('channel'),
    ...resultShape,
    type: SubscriptionProviderSchema,
    handle: z.string().nullable(),
  }),
  z.object({
    kind: z.literal('mix'),
    ...resultShape,
    type: MixStationSchema,
    publishedAt: z.string().datetime(),
    publishedPrecision: SubscriptionPublishedPrecisionSchema.optional(),
  }),
  z.object({
    kind: z.literal('show'),
    ...resultShape,
    type: MixStationSchema,
    handle: z.string().nullable(),
  }),
])
export type ResourceSearchResult = z.infer<typeof ResourceSearchResultSchema>

export const ResourceSearchGroupSchema = z.object({
  kind: ResourceSearchGroupKindSchema,
  /** Every match of the group, beyond the results returned. */
  total: z.number().int().nonnegative(),
  /** The matches of `total` outside the library; 0 in the library scope. */
  outsideTotal: z.number().int().nonnegative(),
  results: z.array(ResourceSearchResultSchema),
})
export type ResourceSearchGroup = z.infer<typeof ResourceSearchGroupSchema>

export const ResourceSearchResponseSchema = z.object({
  query: z.string(),
  libraryScope: ResourceSearchScopeSchema,
  /** The group with the best match first. */
  groups: z.array(ResourceSearchGroupSchema),
  /** The index has not been built completely yet, so results can be missing. */
  indexing: z.boolean(),
})
export type ResourceSearchResponse = z.infer<
  typeof ResourceSearchResponseSchema
>
