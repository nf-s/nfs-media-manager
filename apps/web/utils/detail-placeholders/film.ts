import type { z } from 'zod'
import { DeviceFilmItemSchema } from '@repo/schemas/device'
import { libraryPlaylistsKey } from '../library-playlists'
import {
  pageItems,
  property,
  type PlaceholderKind,
} from '../detail-placeholder'

/** A film's list row; no field of it depends on the request. */
export type FilmPlaceholder = z.infer<typeof DeviceFilmItemSchema>

/**
 * Where a film's list row is cached: Films Browse pages (also embedded in a
 * person's detail), title suggestions, metadata selection pages and library
 * playlist entry pages.
 */
export const filmPlaceholder: PlaceholderKind<FilmPlaceholder> = {
  resource: 'film',
  schema: DeviceFilmItemSchema,
  entity: 'film',
  sources: [
    { queryKey: ['films', 'browse'], rows: pageItems },
    { queryKey: ['films', 'title-suggestions'], rows: pageItems },
    { queryKey: ['film-selection'], rows: pageItems },
    {
      queryKey: [...libraryPlaylistsKey, 'entries'],
      rows: (data) => pageItems(data).map((entry) => property(entry, 'item')),
    },
  ],
}
