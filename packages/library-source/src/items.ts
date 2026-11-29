import { z } from 'zod'
import { CreatorIdSchema } from '@repo/schemas/common'
import {
  DeviceAlbumItemSchema,
  DeviceArtistItemSchema,
  DeviceFilmItemSchema,
  DeviceLibraryPlaylistSummarySchema,
  DevicePlaylistItemSchema,
  DeviceTrackItemSchema,
} from '@repo/schemas/device'

/**
 * The item read (DEVICE-35): the stored list item of one item, by its ID,
 * as a placeholder for a detail view until the API answers. It is a read of
 * the device only; the API has no route for it.
 */

/** The entities whose stored list item the read returns. */
export const LIBRARY_ITEM_ENTITIES = [
  'track',
  'album',
  'film',
  'artist',
  'playlist',
  'library_playlist',
] as const

export const LibraryItemEntitySchema = z.enum(LIBRARY_ITEM_ENTITIES)
export type LibraryItemEntity = z.infer<typeof LibraryItemEntitySchema>

/** One item: its entity and ID, the ID as the detail routes accept it. */
export const LibraryItemQuerySchema = z.object({
  entity: LibraryItemEntitySchema,
  id: CreatorIdSchema,
})
export type LibraryItemQuery = z.infer<typeof LibraryItemQuerySchema>

/**
 * The stored list item: for tracks, albums, films, artists and playlists the
 * row's `item`, without the request-dependent fields; for a library
 * playlist its `summary`, the library playlist list's row without
 * `containsItem`.
 */
export const LibraryItemSchema = z.discriminatedUnion('entity', [
  z.object({ entity: z.literal('track'), item: DeviceTrackItemSchema }),
  z.object({ entity: z.literal('album'), item: DeviceAlbumItemSchema }),
  z.object({ entity: z.literal('film'), item: DeviceFilmItemSchema }),
  z.object({ entity: z.literal('artist'), item: DeviceArtistItemSchema }),
  z.object({ entity: z.literal('playlist'), item: DevicePlaylistItemSchema }),
  z.object({
    entity: z.literal('library_playlist'),
    item: DeviceLibraryPlaylistSummarySchema,
  }),
])
export type LibraryItem = z.infer<typeof LibraryItemSchema>
