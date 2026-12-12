import type { z } from 'zod'
import { DevicePlaylistItemSchema } from '@repo/schemas/device'
import {
  pageItems,
  property,
  type PlaceholderKind,
} from '../detail-placeholder'

/**
 * An imported playlist's list row without `sync.job` and without
 * `itemCount`, which counts in the library the directory was read for.
 */
const PlaylistPlaceholderSchema = DevicePlaylistItemSchema.omit({
  itemCount: true,
})

export type PlaylistPlaceholder = z.infer<typeof PlaylistPlaceholderSchema>

/**
 * Where an imported playlist's list row is cached: the Playlists directory
 * pages and the Spotify playlist picker pages, both read from the directory.
 */
export const playlistPlaceholder: PlaceholderKind<PlaylistPlaceholder> = {
  resource: 'playlist',
  schema: PlaylistPlaceholderSchema,
  entity: 'playlist',
  // The directory lists a library's own playlists beside the imported ones.
  usable: (raw) =>
    property(raw, 'origin') !== 'library' &&
    property(raw, 'origin') !== 'collection',
  sources: [
    { queryKey: ['playlists', 'browse'], rows: pageItems },
    { queryKey: ['playlists', 'picker'], rows: pageItems },
  ],
}
