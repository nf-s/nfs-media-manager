import type { z } from 'zod'
import { DeviceAlbumItemSchema } from '@repo/schemas/device'
import { libraryPlaylistsKey } from '../library-playlists'
import {
  pageItems,
  property,
  type PlaceholderKind,
} from '../detail-placeholder'

/** An album's list row without the fields that depend on the request. */
export type AlbumPlaceholder = z.infer<typeof DeviceAlbumItemSchema>

/**
 * Where an album's list row is cached: Albums Browse pages (also embedded
 * in an artist's or a person's detail), title suggestions, metadata
 * selection pages, the Last.fm album picker, an artist's overview lists and
 * library playlist entry pages. An imported playlist's album entries and an
 * album's editions are not list rows.
 */
export const albumPlaceholder: PlaceholderKind<AlbumPlaceholder> = {
  resource: 'album',
  schema: DeviceAlbumItemSchema,
  entity: 'album',
  sources: [
    { queryKey: ['albums', 'browse'], rows: pageItems },
    { queryKey: ['albums', 'title-suggestions'], rows: pageItems },
    { queryKey: ['album-selection'], rows: pageItems },
    { queryKey: ['album-picker'], rows: pageItems },
    { queryKey: ['artist-overview'], rows: pageItems },
    {
      queryKey: [...libraryPlaylistsKey, 'entries'],
      rows: (data) => pageItems(data).map((entry) => property(entry, 'item')),
    },
  ],
}
