import { z } from 'zod'
import { DeviceLibraryPlaylistSummarySchema } from '@repo/schemas/device'
import { PlaylistSummarySchema } from '@repo/schemas/tracks'
import { libraryPlaylistsKey } from '../library-playlists'
import { pageItems, type PlaceholderKind } from '../detail-placeholder'

/** A library playlist's list row, without `containsItem`, which answers the request's item. */
export type LibraryPlaylistPlaceholder = z.infer<
  typeof DeviceLibraryPlaylistSummarySchema
>

/**
 * A library playlist as the Playlists directory lists it (`librarySummary`,
 * playlist-directory.ts), as the library playlist list's row. `itemCount` is
 * the listed entries of a playlist; a smart playlist's is a count the
 * directory may have been asked for, and its entry count is null. A row
 * without its library, type, view or update time does not parse.
 */
const DirectoryRowSchema = PlaylistSummarySchema.extend({
  origin: z.literal('library'),
})
  .transform((row) => ({
    id: row.id,
    library: row.library,
    type: row.type,
    name: row.name,
    entryCount: row.type === 'smart' ? null : row.itemCount,
    view: row.type === 'smart' ? row.view : null,
    updatedAt: row.updatedAt,
  }))
  .pipe(DeviceLibraryPlaylistSummarySchema)

const LibraryPlaylistPlaceholderSchema = z.union([
  DeviceLibraryPlaylistSummarySchema,
  DirectoryRowSchema,
])

function listItems(data: unknown): readonly unknown[] {
  return Array.isArray(data) ? data : []
}

/**
 * Where a library playlist's list row is cached: an item's playlists, the
 * Add to playlist picker pages, the smart playlist suggestions and the
 * Playlists directory pages.
 */
export const libraryPlaylistPlaceholder: PlaceholderKind<LibraryPlaylistPlaceholder> =
  {
    resource: 'library-playlist',
    schema: LibraryPlaylistPlaceholderSchema,
    entity: 'library_playlist',
    sources: [
      { queryKey: [...libraryPlaylistsKey, 'memberships'], rows: listItems },
      { queryKey: [...libraryPlaylistsKey, 'picker'], rows: pageItems },
      { queryKey: [...libraryPlaylistsKey, 'suggestions'], rows: listItems },
      // Imported rows do not parse: they have no entry count or `origin: 'library'`.
      { queryKey: ['playlists', 'browse'], rows: pageItems },
    ],
  }
