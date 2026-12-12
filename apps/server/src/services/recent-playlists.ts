import { and, asc, desc, eq, sql, type SQL } from 'drizzle-orm'
import {
  RECENT_PLAYLISTS_MAX,
  type RecentPlaylists,
  type RecentPlaylistsQuery,
} from '@repo/schemas/library-playlists'
import { SPOTIFY_PLAYLIST_ADD_TRACK_TASK } from '@repo/schemas/track-playlist-additions'
import { SPOTIFY_PLAYLIST_ADD_ALBUM_TASK } from '@repo/schemas/tracks'
import { db } from '@/lib/db'
import { libraryPlaylist, playlist } from '@/schemas/db'
import { listedEntry, listedEntryOf } from './library-playlist-entries'
import { listsImportedPlaylists } from './library-playlist-names'
import { summary, summaryColumns } from './library-playlists'
import {
  listedImportedPlaylist,
  playlistCanAcceptAdditions,
} from './playlist-directory'

function excludedDestination(id: string | undefined, column: SQL) {
  return id === undefined ? sql`` : sql`and ${column} <> ${id}`
}

/** The last active addition to each writable playlist, shared across devices. */
export async function listRecentPlaylists(
  { library, itemId, excludePlaylistId, scope }: RecentPlaylistsQuery,
  userId: string,
): Promise<RecentPlaylists> {
  const sources = []
  if (scope !== 'spotify')
    sources.push(sql`
      select 'library' as destination_source, lp.id as destination_id,
        max(e.added_at) as destination_added_at
      from library_playlist lp
      join library_playlist_entry e on ${listedEntry(sql`lp.id`)}
      where lp.library = ${library} and lp.type = 'playlist' and lp.deleted_at is null
        ${excludedDestination(excludePlaylistId, sql`lp.id`)}
      group by lp.id`)
  if (scope !== 'library' && listsImportedPlaylists(library))
    sources.push(sql`
      select 'spotify' as destination_source, p.id as destination_id,
        max(a.added_at) as destination_added_at
      from (
        select playlist_id, added_at
        from playlist_pending_addition
        where added_by_user_id = ${userId} and state in ('pending', 'sent')
        union all
        select prior.id, j.created_at
        from scrape_job j
        join playlist prior on prior.id = j.options->>'playlistId'
          and prior.spotify_id = j.options->>'spotifyPlaylistId'
        where j.provider = 'spotify' and j.requested_by_user_id = ${userId}
          and j.options->>'task' in (${SPOTIFY_PLAYLIST_ADD_ALBUM_TASK}, ${SPOTIFY_PLAYLIST_ADD_TRACK_TASK})
          and j.status in ('queued', 'running', 'succeeded')
      ) a
      join playlist p on p.id = a.playlist_id
      where ${listedImportedPlaylist} and ${playlistCanAcceptAdditions}
        ${excludedDestination(excludePlaylistId, sql`p.id`)}
      group by p.id`)
  if (!sources.length) return { items: [] }

  // Limit destinations before hydrating their picker rows and entry counts.
  const recent = db.$with('recent_destinations', {
    source: sql<'library' | 'spotify'>`destination_source`.as(
      'destination_source',
    ),
    id: sql<string>`destination_id`.as('destination_id'),
    addedAt: sql`destination_added_at`.as('destination_added_at'),
  }).as(sql`
      ${sql.join(sources, sql` union all `)}
      order by destination_added_at desc, destination_source, destination_id
      limit ${RECENT_PLAYLISTS_MAX}`)
  const rows = await db
    .with(recent)
    .select({
      library: {
        ...summaryColumns,
        containsItem:
          itemId === undefined
            ? sql<null>`null`
            : sql<boolean>`${listedEntryOf(library, sql`${libraryPlaylist.id}`, itemId)}`,
      },
      spotify: { id: playlist.id, name: playlist.name },
    })
    .from(recent)
    .leftJoin(
      libraryPlaylist,
      and(eq(recent.source, 'library'), eq(recent.id, libraryPlaylist.id)),
    )
    .leftJoin(
      playlist,
      and(eq(recent.source, 'spotify'), eq(recent.id, playlist.id)),
    )
    .orderBy(desc(recent.addedAt), asc(recent.source), asc(recent.id))

  const items: RecentPlaylists['items'] = []
  for (const row of rows) {
    if (row.library)
      items.push({ source: 'library', playlist: summary(row.library) })
    if (row.spotify) items.push({ source: 'spotify', playlist: row.spotify })
  }
  return { items }
}
