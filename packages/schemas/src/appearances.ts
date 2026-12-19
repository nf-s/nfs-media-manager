import { z } from 'zod'
import {
  DirectionSchema,
  PaginatedDataSchema,
  PaginationQuerySchema,
} from './common'
import { LibraryScopeSchema } from './catalog'
import { PlaylistSummarySchema } from './tracks'
import { SoundchartsPlatformSchema } from './soundcharts'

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
  /**
   * The playlist's tracks as stored: an outside playlist's latest complete
   * public snapshot, else the total its source last reported; null when none
   * is stored and for a smart playlist or series.
   */
  playlistTrackCount: z.number().int().nonnegative().nullable(),
  /** Subscribers as the playlist's public source last reported them; null when not stored. */
  subscriberCount: z.number().int().nonnegative().nullable(),
  /** A track row's position in its latest stored public placement. */
  position: z.number().int().positive().nullable(),
  /** When the track entered the playlist, from its latest stored public placement. */
  enteredAt: z.string().datetime().nullable(),
  /** The date of that position, as the placement reported it. */
  positionAt: z.string().datetime().nullable(),
})
export type ItemAppearance = z.infer<typeof ItemAppearanceSchema>

export const ItemAppearanceSortSchema = z.enum([
  'name',
  'type',
  'trackCount',
  'albumCount',
  'playlistTracks',
  'subscribers',
  'position',
  'enteredAt',
  'positionAt',
])
export type ItemAppearanceSort = z.infer<typeof ItemAppearanceSortSchema>

export const ItemAppearanceQuerySchema = PaginationQuerySchema.extend({
  /** As in Browse: `library` when absent, `outside`, or `all` for both. */
  libraryScope: LibraryScopeSchema.optional(),
  q: z.string().trim().max(200).optional(),
  revealPlaylistId: z.string().min(1).max(500).optional(),
  sortBy: ItemAppearanceSortSchema.default('name'),
  direction: DirectionSchema.default('asc'),
  size: PaginationQuerySchema.shape.size.default(100),
})
export type ItemAppearanceQuery = z.infer<typeof ItemAppearanceQuerySchema>

/** Progress of the item's saved public playlist lookup. */
export const PlaylistLookupSchema = z.object({
  platform: SoundchartsPlatformSchema,
  observedAt: z.iso.datetime(),
  total: z.number().int().nonnegative(),
  nextOffset: z.number().int().nonnegative().nullable(),
  legacyOrder: z.boolean().optional(),
})
export type PlaylistLookup = z.infer<typeof PlaylistLookupSchema>

export const ItemAppearancePageSchema = PaginatedDataSchema(
  ItemAppearanceSchema,
).extend({
  /** Rows in each scope, matching `q` but before `libraryScope`. */
  scopeCounts: z.object({
    library: z.number().int().nonnegative(),
    outside: z.number().int().nonnegative(),
  }),
  /** First track page only, independent of the name search and library scope. */
  playlistLookups: z.array(PlaylistLookupSchema).optional(),
  activePlaylistLookups: z
    .array(
      z.object({
        platform: SoundchartsPlatformSchema,
        offset: z.number().int().nonnegative(),
      }),
    )
    .optional(),
  /** Index of the requested playlist in the first track page's sorted scope. */
  revealIndex: z.number().int().nonnegative().nullable().optional(),
})
export type ItemAppearancePage = z.infer<typeof ItemAppearancePageSchema>
