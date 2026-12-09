import { z } from 'zod'
import {
  DirectionSchema,
  PaginatedDataSchema,
  PaginationQuerySchema,
} from './common'
import { PlaylistSummarySchema } from './tracks'

/** The kinds whose details have an Appears in tab. */
export const AppearanceSubjectSchema = z.enum([
  'track',
  'album',
  'artist',
  'film',
])
export type AppearanceSubject = z.infer<typeof AppearanceSubjectSchema>

/** The Type a row shows: Playlist, Smart, Collection or Series. */
export const AppearanceTypeSchema = z.enum([
  'playlist',
  'smart',
  'collection',
  'series',
])
export type AppearanceType = z.infer<typeof AppearanceTypeSchema>

/** What a row's `id` names, and so which page opens it. */
export const AppearanceEntitySchema = z.enum([
  /** An imported playlist, or an outside-library playlist read from a public source. */
  'playlist',
  /** A playlist made in the app. */
  'library-playlist',
  /** A saved collection, including a MusicBrainz series collection. */
  'collection',
  /** A MusicBrainz series the library has no collection for. */
  'musicbrainz-series',
])
export type AppearanceEntity = z.infer<typeof AppearanceEntitySchema>

export const AppearanceScopeSchema = z.enum(['library', 'outside'])
export type AppearanceScope = z.infer<typeof AppearanceScopeSchema>

/**
 * One playlist or collection that holds the item, drawn as a Playlists
 * table row. The counts say how much of the item it holds: a track row
 * holding only the track's album has 0 tracks and 1 album.
 */
export const ItemAppearanceSchema = PlaylistSummarySchema.extend({
  inLibrary: z.boolean(),
  entity: AppearanceEntitySchema,
  appearanceType: AppearanceTypeSchema,
  /** The MusicBrainz series of a series row. */
  seriesId: z.string().nullable(),
  /** The item's tracks the row holds; null for a film. */
  itemTrackCount: z.number().int().nonnegative().nullable(),
  /** The item's albums the row holds, directly or through their tracks; null for a film. */
  itemAlbumCount: z.number().int().nonnegative().nullable(),
})
export type ItemAppearance = z.infer<typeof ItemAppearanceSchema>

export const ItemAppearanceSortSchema = z.enum([
  'name',
  'type',
  'trackCount',
  'albumCount',
])
export type ItemAppearanceSort = z.infer<typeof ItemAppearanceSortSchema>

export const ItemAppearanceQuerySchema = PaginationQuerySchema.extend({
  /** In the library, or outside it; both when absent. */
  scope: AppearanceScopeSchema.optional(),
  q: z.string().trim().max(200).optional(),
  sortBy: ItemAppearanceSortSchema.default('name'),
  direction: DirectionSchema.default('asc'),
  size: PaginationQuerySchema.shape.size.default(100),
})
export type ItemAppearanceQuery = z.infer<typeof ItemAppearanceQuerySchema>

export const ItemAppearancePageSchema = PaginatedDataSchema(
  ItemAppearanceSchema,
).extend({
  /** Rows in each scope, matching `q` but before the scope filter. */
  scopeCounts: z.object({
    library: z.number().int().nonnegative(),
    outside: z.number().int().nonnegative(),
  }),
})
export type ItemAppearancePage = z.infer<typeof ItemAppearancePageSchema>
