import { sql, type SQL, type SQLWrapper } from 'drizzle-orm'
import { db } from '@/lib/db'
import { playlist } from '@/schemas/db'
import {
  latestPublicPlaylistSnapshot,
  playlistTrackAlbums,
  publicPlaylistEntries,
  publicPlaylistOnly,
} from './playlist-members'

// Match the playlists accessible from the existing playlist workspace.
export const visiblePlaylist = sql`${playlist.kind} = 'playlist' and (
  ${playlist.source} is not null or exists (
    select 1 from playlist_item member
    left join album a on a.media_item_id = member.media_item_id
    left join library_track t on t.media_item_id = member.media_item_id
    where member.playlist_id = ${playlist.id}
      and (a.media_item_id is not null or t.album_media_item_id is not null
        or exists (select 1 from track entry where entry.track_media_item_id = member.media_item_id))
  )
)`

export function artistPlaylistCredits(
  artistId?: string | SQLWrapper,
  playlistFilter?: SQL,
) {
  const selectedArtist =
    artistId === undefined ? sql`` : sql`and credit.artist_id = ${artistId}`
  // Apply selection in each branch so it narrows the membership index reads.
  const selectedPlaylists = playlistFilter
    ? sql`and member.playlist_id in (
      select ${playlist.id} from ${playlist} where ${visiblePlaylist} and (${playlistFilter})
    )`
    : sql``
  return sql`
    select credit.artist_id, member.playlist_id, recording.media_item_id, 'track' as kind
    from media_credit credit
    join library_track recording on recording.media_item_id = credit.media_item_id
    join media_item item on item.id = recording.media_item_id
    join playlist_item member on member.media_item_id = recording.media_item_id
    where credit.role = 'artist' ${selectedArtist} ${selectedPlaylists}
      and item.media_type = 'track' and item.metadata->>'legacyHidden' is distinct from 'true'
    union all
    select credit.artist_id, member.playlist_id, release.media_item_id, 'album' as kind
    from media_credit credit
    join album release on release.media_item_id = credit.media_item_id
    join media_item item on item.id = release.media_item_id
    join (
      select media_item_id as album_id, media_item_id from album
      union all
      select album_media_item_id as album_id, media_item_id from library_track
      where album_media_item_id is not null
      union all
      select album_media_item_id as album_id, track_media_item_id as media_item_id from track
      where track_media_item_id is not null
    ) related on related.album_id = release.media_item_id
    join playlist_item member on member.media_item_id = related.media_item_id
    join media_item linked_item on linked_item.id = member.media_item_id
    where credit.role = 'artist' ${selectedArtist} ${selectedPlaylists}
      and item.media_type = 'album' and item.metadata->>'legacyHidden' is distinct from 'true'
      and linked_item.metadata->>'legacyHidden' is distinct from 'true'`
}

export function publicPlaylistArtistCredits(entries: SQL) {
  return sql`
    with recordings as materialized (
      select distinct item.id from (${entries}) entries
      join media_item item on item.id = entries.media_item_id
      where item.metadata->>'legacyHidden' is distinct from 'true'
    ), credited_items as (
      select id from recordings
      union
      select album_item.id from recordings
      cross join lateral (${playlistTrackAlbums(sql`recordings.id`)}) related
      join media_item album_item on album_item.id = related.album_id
      where album_item.metadata->>'legacyHidden' is distinct from 'true'
    )
    select distinct credit.artist_id from credited_items
    join media_credit credit on credit.media_item_id = credited_items.id
    where credit.role = 'artist'
  `
}

/** Explicit playlist filters can inspect a public snapshot without listing it as library membership. */
export function selectedPlaylistArtistIds(ids: string[]) {
  const selection = sql`any(${sql.param(ids)}::text[])`
  const publicEntries = publicPlaylistEntries(sql`p.id`, sql`snapshot.version`)
  return sql`
    select artist_id from (${artistPlaylistCredits(undefined, sql`playlist.id = ${selection}`)}) memberships
    union
    select public_credits.artist_id from playlist p
    cross join lateral (${latestPublicPlaylistSnapshot(sql`p.id`, publicPlaylistOnly)}) snapshot
    cross join lateral (${publicPlaylistArtistCredits(publicEntries)}) public_credits
    where p.id = ${selection}
  `
}

export function artistPlaylistMembership(artistId: string | SQLWrapper) {
  return db
    .select({
      id: playlist.id,
      name: playlist.name,
      artworkUrl: playlist.artworkUrl,
      spotifyUrl: playlist.spotifyUrl,
      createdAt: playlist.createdAt,
      albumCount:
        sql<number>`count(distinct memberships.media_item_id) filter (where memberships.kind = 'album')::int`.as(
          'album_count',
        ),
      trackCount:
        sql<number>`count(distinct memberships.media_item_id) filter (where memberships.kind = 'track')::int`.as(
          'track_count',
        ),
    })
    .from(playlist)
    .innerJoin(
      sql`(${artistPlaylistCredits(artistId)}) as memberships`,
      sql`memberships.playlist_id = ${playlist.id}`,
    )
    .where(visiblePlaylist)
    .groupBy(playlist.id)
}

export function artistArtwork(id: SQLWrapper) {
  return sql<string | null>`(
    select s.normalized_data->>'artworkUrl'
    from artist_provider_current_state state
    join artist_provider_snapshot s on s.id = state.latest_snapshot_id
    where state.artist_id = ${id} and s.normalized_data->>'artworkUrl' is not null
    order by s.created_at desc, s.id desc limit 1
  )`
}

export function artistPlaylistCount(id: SQLWrapper) {
  return sql<number>`(select count(*)::int from (${artistPlaylistMembership(id)}) memberships)`
}

/** Sorting by playlist count needs every count, so build them in one pass. */
export function artistPlaylistCounts() {
  return sql`select membership.artist_id, count(*)::int as playlist_count
    from (
      select distinct artist_id, playlist_id
      from (${artistPlaylistCredits()}) credits
    ) membership
    join ${playlist} on ${playlist.id} = membership.playlist_id
    where ${visiblePlaylist}
    group by membership.artist_id`
}
