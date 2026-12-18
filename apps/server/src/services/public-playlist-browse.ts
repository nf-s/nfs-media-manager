import { sql, type SQL } from 'drizzle-orm'
import {
  latestPublicPlaylistSnapshot,
  publicPlaylistAlbumMembers,
  publicPlaylistEntries,
  publicPlaylistOnly,
} from './playlist-members'

export const savedPublicPlaylist = sql`p.added_to_library and ${publicPlaylistOnly}`

/** Browse has no account parameter. Prefer the owner's most recent explicit choice. */
export const savedReader = sql`(select reader.id from catalog_observation reader
  where reader.target_kind = 'playlist-reader' and reader.target_id = p.id
    and reader.operation = 'playlist-listing-choice'
  order by (reader.details->'explicit' is distinct from 'false'::jsonb) desc,
    reader.observed_at desc, reader.id desc limit 1)`

/** The current snapshot's stored recording addresses, resolved exactly as in playlist detail. */
export function publicPlaylistBrowseMembers(library: 'album' | 'track') {
  const snapshot = latestPublicPlaylistSnapshot(
    sql`p.id`,
    publicPlaylistOnly,
    savedReader,
    true,
  )
  const entries = publicPlaylistEntries(
    sql`p.id`,
    sql`(select version from snapshot)`,
  )
  return sql`with snapshot as materialized (${snapshot})
    ${
      library === 'album'
        ? sql`select album_id as id from (${publicPlaylistAlbumMembers(entries, true)}) albums`
        : sql`select media_item_id as id from (${entries}) tracks where media_item_id is not null`
    }`
}

/** Apply the name restriction before expanding a playlist's contents. */
export function publicPlaylistBrowseRows(
  library: 'album' | 'track',
  condition = sql`true`,
) {
  return sql`select member.id, p.name as value from playlist p
    cross join lateral (${publicPlaylistBrowseMembers(library)}) member
    where ${savedPublicPlaylist} and ${condition}`
}
