import { and, eq, isNull, sql, type SQL } from 'drizzle-orm'
import { db } from '@/lib/db'
import { ServerError } from '@/lib/error'
import { libraryPlaylist } from '@/schemas/db'
import {
  queryBrowsePlaylistViewItems,
  queryOrderedPlaylistViewItems,
} from './browse'
import { listedEntry } from './library-playlist-entries'
import { parseLibraryPlaylistView } from './library-playlist-selection'

/** Only track comparisons need positions. Listening and list aggregation
 * use the same membership query as folders, without ranking every result. */
export async function musicPlaylistMembers(id: string, positions = false) {
  const [playlist] = await db
    .select({
      id: libraryPlaylist.id,
      name: libraryPlaylist.name,
      library: libraryPlaylist.library,
      view: libraryPlaylist.view,
    })
    .from(libraryPlaylist)
    .where(and(eq(libraryPlaylist.id, id), isNull(libraryPlaylist.deletedAt)))
  if (!playlist)
    throw new ServerError({ statusCode: 404, message: 'Playlist not found.' })
  const { library, name, view } = playlist
  if (library !== 'albums' && library !== 'tracks')
    throw new ServerError({
      statusCode: 422,
      message: 'Choose an album or track playlist.',
    })
  const saved = view && parseLibraryPlaylistView(library, view)
  let members: SQL
  if (saved && (saved.library === 'albums' || saved.library === 'tracks')) {
    const type = saved.library === 'albums' ? 'album' : 'track'
    members = positions
      ? await queryOrderedPlaylistViewItems(type, saved.query)
      : await queryBrowsePlaylistViewItems(type, saved.query, [], true)
  } else {
    members = sql`select e.media_item_id as id, e.position
      from library_playlist_entry e where ${listedEntry(id)}`
  }
  return { id, name, library, members }
}
