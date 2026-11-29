import type { z } from 'zod'
import { DeviceTrackItemSchema } from '@repo/schemas/device'
import { libraryPlaylistsKey } from '../library-playlists'
import {
  listAt,
  pageItems,
  property,
  type PlaceholderKind,
} from '../detail-placeholder'

/** A track's list row without the fields that depend on the request. */
export type TrackPlaceholder = z.infer<typeof DeviceTrackItemSchema>

/**
 * Where a track's list row is cached: Tracks Browse pages (also embedded in
 * a detail), a grouped row's versions, an album's tracks, imported playlist
 * entry pages and details, an artist's overview lists and library playlist
 * entry pages.
 */
export const trackPlaceholder: PlaceholderKind<TrackPlaceholder> = {
  resource: 'track',
  schema: DeviceTrackItemSchema,
  entity: 'track',
  // A grouped row carries the group's scrobbles, last listened and date added.
  usable: (raw) => property(raw, 'recordingGroup') === undefined,
  sources: [
    { queryKey: ['tracks', 'browse'], rows: pageItems },
    { queryKey: ['tracks', 'recording-versions'], rows: pageItems },
    {
      queryKey: ['album'],
      rows: (data) =>
        listAt(data, 'tracks').map((entry) => property(entry, 'track')),
    },
    {
      queryKey: ['playlist'],
      rows: (data) => [
        ...pageItems(data).map((row) =>
          property(property(row, 'entry'), 'track'),
        ),
        ...pageItems(property(data, 'items')).map((entry) =>
          property(entry, 'track'),
        ),
      ],
    },
    { queryKey: ['artist-overview'], rows: pageItems },
    {
      queryKey: [...libraryPlaylistsKey, 'entries'],
      rows: (data) => pageItems(data).map((entry) => property(entry, 'item')),
    },
  ],
}
