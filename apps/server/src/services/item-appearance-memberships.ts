import { sql, type SQL } from 'drizzle-orm'
import type { AppearanceSubject } from '@repo/schemas/appearances'
import { entryItem, listedEntry } from './library-playlist-entries'
import { albumSeriesEntityTypes } from './musicbrainz-series-members'
import {
  latestPublicPlaylistSnapshot,
  playlistTrackAlbums,
  publicPlaylistOnly,
  visiblePlaylists,
} from './playlist-members'
import { activeSimilarMatchDecision } from './similar-match-decisions'
import { soundchartsPlaylistTrackId } from './soundcharts-playlist-track-identity'
import { importedPlaylistsOfTracks } from './track-appearances'

const legacyVisible = (item: SQL) =>
  sql`${item}.metadata->>'legacyHidden' is distinct from 'true'`

/** The artist's visible credits on albums and recordings with detail pages. */
export function artistCreditItems(id: string) {
  return sql`
    select item.id, item.media_type, item.in_library
    from media_credit credit
    join media_item item on item.id = credit.media_item_id
    left join library_track recording on recording.media_item_id = item.id
      and item.media_type = 'track'
    left join album release on release.media_item_id = item.id
      and item.media_type = 'album'
    where credit.role = 'artist' and credit.artist_id = ${id}
      and ${legacyVisible(sql`item`)}
      and (recording.media_item_id is not null or release.media_item_id is not null)
  `
}

/**
 * The item as two relations every membership is read from:
 * `item_tracks (address, track_id, album_id, counted)` holds each address a
 * membership can name for one of the item's tracks (the track, its recording
 * versions and aliases), the track it counts as, the item album it belongs
 * to and whether it is one of the item's own tracks; `item_direct (address,
 * album_id)` holds the item's albums, or the film, held directly.
 */
function subjectRelations(
  kind: AppearanceSubject,
  id: string,
  artistCredits?: SQL,
) {
  const withAliases = (tracks: string) => sql`
    item_tracks as materialized (
      select media_item_id as address, track_id, album_id, counted from ${sql.raw(tracks)}
      union all
      select a.alias_id, t.track_id, t.album_id, t.counted
      from catalog_media_alias a join ${sql.raw(tracks)} t on t.media_item_id = a.media_item_id
    )`
  switch (kind) {
    case 'track':
      // Track memberships follow the track's own Appears in (DETAIL-5):
      // a merge keeps playlist entries on the original recording versions.
      return sql`
        subject as materialized (
          select lt.media_item_id as id, lt.version_group_id from library_track lt
          where lt.media_item_id = ${id}
        ), playlist_tracks as materialized (
          select id as media_item_id from subject
          union
          select v.media_item_id from subject s
          join library_track v on v.version_group_id = s.version_group_id
        ), own_tracks as materialized (
          select t.media_item_id, s.id as track_id, null::text as album_id, true as counted
          from playlist_tracks t cross join subject s
        ), ${withAliases('own_tracks')},
        item_direct as materialized (
          select links.album_id as address, links.album_id
          from subject s cross join lateral (${playlistTrackAlbums(sql`s.id`)}) links
        )`
    case 'album':
      return sql`
        own_tracks as materialized (
          select lt.media_item_id, lt.media_item_id as track_id, ${id}::text as album_id, true as counted
          from library_track lt where lt.album_media_item_id = ${id}
          union
          select t.track_media_item_id, t.track_media_item_id, ${id}::text, true
          from track t where t.album_media_item_id = ${id} and t.track_media_item_id is not null
        ), ${withAliases('own_tracks')},
        item_direct as materialized (select ${id}::text as address, ${id}::text as album_id)`
    case 'artist':
      return sql`
        credited_items as materialized (${artistCredits ?? artistCreditItems(id)}),
        credited_tracks as materialized (
          select id as media_item_id from credited_items where media_type = 'track'
        ), credited_albums as materialized (
          select id as album_id from credited_items where media_type = 'album'
        ), album_tracks as materialized (
          select related.media_item_id, related.album_id
          from (
            select lt.media_item_id, lt.album_media_item_id as album_id
            from library_track lt join credited_albums a on a.album_id = lt.album_media_item_id
            union
            select t.track_media_item_id, t.album_media_item_id
            from track t join credited_albums a on a.album_id = t.album_media_item_id
            where t.track_media_item_id is not null
          ) related
          join media_item linked_item on linked_item.id = related.media_item_id
          where ${legacyVisible(sql`linked_item`)}
        ), own_tracks as materialized (
          select media_item_id, media_item_id as track_id, null::text as album_id, true as counted
          from credited_tracks
          union
          select t.media_item_id, t.media_item_id, t.album_id,
            exists (select 1 from credited_tracks c where c.media_item_id = t.media_item_id)
          from album_tracks t
        ), ${withAliases('own_tracks')},
        item_direct as materialized (select album_id as address, album_id from credited_albums)`
    case 'film':
      return sql`
        item_tracks as materialized (
          select null::text as address, null::text as track_id, null::text as album_id, false as counted
          where false
        ), item_direct as materialized (select ${id}::text as address, ${id}::text as album_id)`
  }
}

const trackOf = sql`case when t.counted then t.track_id end`

/** Library rows and their item counts. `p` is a playlist or collection. */
function libraryMemberships(kind: AppearanceSubject, playlistsOnly: boolean) {
  const directLibrary = kind === 'film' ? 'films' : 'albums'
  const playlistOrCollection = playlistsOnly
    ? visiblePlaylists
    : sql`(p.kind = 'collection' or ${visiblePlaylists})`
  const entity = playlistsOnly
    ? sql`'playlist'`
    : sql`case when p.kind = 'collection' then 'collection' else 'playlist' end`
  return sql`
    -- Imported playlists and collections holding one of the item's tracks.
    select ${entity} as entity, p.id, ${trackOf} as track_id, t.album_id
    from item_tracks t
    join playlist_item pi on pi.media_item_id = t.address
    join playlist p on p.id = pi.playlist_id
    where ${kind === 'track' ? sql`p.kind = 'collection'` : playlistOrCollection}
    ${
      kind === 'track'
        ? sql`union all
    select 'playlist', imported.id, (select id from subject), null
    from (${importedPlaylistsOfTracks(sql`playlist_tracks`)}) imported`
        : sql``
    }
    union all
    -- Imported playlists and collections holding one of the item's albums, or the film.
    select ${entity}, p.id, null, d.album_id
    from item_direct d
    join playlist_item pi on pi.media_item_id = d.address
    join playlist p on p.id = pi.playlist_id
    where ${playlistOrCollection}
    union all
    -- Playlists made in the app; a smart playlist stores no membership.
    select 'library-playlist', e.playlist_id, ${trackOf}, t.album_id
    from item_tracks t
    join library_playlist_entry e on ${entryItem('tracks')} = t.address
    join library_playlist lp on ${listedEntry(sql`lp.id`)} and lp.library = 'tracks'
      and lp.type = 'playlist' and lp.deleted_at is null
    union all
    select 'library-playlist', e.playlist_id, null, d.album_id
    from item_direct d
    join library_playlist_entry e on ${entryItem(directLibrary)} = d.address
    join library_playlist lp on ${listedEntry(sql`lp.id`)} and lp.library = ${directLibrary}
      and lp.type = 'playlist' and lp.deleted_at is null
    ${
      kind === 'film' || playlistsOnly
        ? sql``
        : sql`union all
    -- MusicBrainz series of the item's albums and recordings: their collection, or the series.
    select case when c.id is null then 'musicbrainz-series' else 'collection' end,
      coalesce(c.id, s.series_id), null, d.album_id
    from item_direct d
    join typed_series_member s on s.album_id = d.address
      and s.entity_type = any(${sql.param(albumSeriesEntityTypes)}::text[])
    left join playlist c on c.kind = 'collection' and c.catalog_provider = 'musicbrainz'
      and c.catalog_external_id = s.series_id
    union all
    select case when c.id is null then 'musicbrainz-series' else 'collection' end,
      coalesce(c.id, s.series_id), ${trackOf}, t.album_id
    from item_tracks t
    join typed_series_member s on s.local_track_id = t.address
    left join playlist c on c.kind = 'collection' and c.catalog_provider = 'musicbrainz'
      and c.catalog_external_id = s.series_id`
    }`
}

const publicProviders = sql`('soundcharts', 'social-fetch', 'groundsocial')`

/**
 * Outside-library playlists from stored data only: the latest complete
 * public snapshot of each playlist, read as `publicPlaylistEntries` reads it
 * but from the item's tracks, and the stored Soundcharts placements of the
 * item's tracks. Nothing here asks a provider.
 */
function outsideRelations(kind: AppearanceSubject) {
  // A track observation needs a retained playlist occurrence to prove membership.
  const retainedEntries =
    kind === 'artist'
      ? sql`and exists (
        select 1 from catalog_observation entry where entry.target_kind = 'playlist-entry'
          and entry.operation = 'playlist-contents' and entry.provider in ${publicProviders}
          and entry.relationship_role = 'playlist_entry'
      )`
      : sql``
  return sql`
  matched_sources as materialized (
    -- Soundcharts recordings an owner matched to a library track by Spotify ID.
    select source.id, source.metadata->'soundchartsSpotifyMatch'->>'targetId' as target_id
    from media_item source
    where not source.in_library and source.media_type = 'track'
      and source.metadata ? 'soundchartsSpotifyMatch'
  ), accepted as materialized (
    select similar_match_decision.seed_track_id, similar_match_decision.suggestion_key,
      similar_match_decision.target_id
    from similar_match_decision
    left join library_change on library_change.id = similar_match_decision.merge_change_id
    where similar_match_decision.source = 'soundcharts' and ${activeSimilarMatchDecision()}
  ), public_addresses as materialized (
    select address from item_tracks
    union
    select m.id from matched_sources m join item_tracks t on t.address = m.target_id
  ), entry_candidates as materialized (
    select candidate.* from (
      select o.subject_id as playlist_id, o.details->>'version' as version, o.position
      from public_addresses a
      join catalog_observation o on o.media_item_id = a.address and o.operation = 'playlist-contents'
      where o.provider in ${publicProviders} and o.target_kind = 'track'
        and o.subject_kind = 'playlist' and o.relationship_role = 'playlist_entry'
        and o.position is not null
      union
      select accepted.seed_track_id, entry.details->>'version', entry.position
      from accepted
      join item_tracks t on t.address = accepted.target_id
      join catalog_observation entry on entry.target_kind = 'playlist-entry'
        and entry.target_id = accepted.suggestion_key and entry.operation = 'playlist-contents'
      where entry.provider in ${publicProviders} and entry.subject_id = accepted.seed_track_id
    ) candidate
    where candidate.version is not null ${retainedEntries}
  ), public_snapshots as materialized (
    select p.id as playlist_id, snapshot.version
    from (select distinct playlist_id from entry_candidates) candidate
    join playlist p on p.id = candidate.playlist_id
    cross join lateral (${latestPublicPlaylistSnapshot(sql`p.id`, publicPlaylistOnly)}) snapshot
  ), matched_entries as materialized (
    -- Restrict the occurrence read to the candidate playlists and check their exact positions as a set.
    select distinct entry.subject_id as playlist_id,
      coalesce(accepted.target_id, entry.details->>'trackId') as address
    from catalog_observation entry
    left join accepted on accepted.seed_track_id = entry.subject_id
      and accepted.suggestion_key = entry.target_id
    where entry.subject_kind = 'playlist'
      and entry.subject_id = any(array(select playlist_id from public_snapshots))
      and entry.operation = 'playlist-contents'
      and entry.target_kind = 'playlist-entry' and entry.relationship_role = 'playlist_entry'
      and entry.provider in ${publicProviders}
      and coalesce((entry.subject_id, entry.details->>'version', entry.position) in (
        select candidate.playlist_id, candidate.version, candidate.position
        from entry_candidates candidate join public_snapshots using (playlist_id, version)
      ), false)
  ), resolved_public_tracks as materialized (
    select track.address, ${soundchartsPlaylistTrackId(sql`track.address`)} as track_address
    from (select distinct address from matched_entries where address is not null) track
  ), public_entries as (
    select e.playlist_id, t.track_address from matched_entries e
    join resolved_public_tracks t using (address)
  )`
}

const outsideMemberships = sql`
  select 'playlist', e.playlist_id, ${trackOf}, t.album_id
  from public_entries e join item_tracks t on t.address = e.track_address
  union all
  select 'playlist', p.id, ${trackOf}, t.album_id
  from item_tracks t
  join catalog_observation o on o.subject_kind = 'track' and o.subject_id = t.address
    and o.operation = 'soundcharts-placement'
  join playlist p on p.id = o.target_id
  where o.provider = 'soundcharts' and o.relationship_role = 'playlist_placement'
    and o.target_kind = 'playlist' and ${publicPlaylistOnly}`

/** The distinct item relationships read by both the list and headline count. */
export function appearanceMemberships(
  kind: AppearanceSubject,
  id: string,
  {
    playlistsOnly = false,
    artistCredits,
  }: { playlistsOnly?: boolean; artistCredits?: SQL } = {},
) {
  const outside = kind !== 'film'
  return sql`
    ${subjectRelations(kind, id, artistCredits)},
    ${outside ? sql`${outsideRelations(kind)},` : sql``}
    memberships (entity, id, track_id, album_id) as (
      ${libraryMemberships(kind, playlistsOnly)}
      ${outside ? sql`union all ${outsideMemberships}` : sql``}
    )`
}

/** Playlist rows of the membership relation `g` must be visible in the directory. */
export const visibleAppearance = sql`(g.entity <> 'playlist' or ${visiblePlaylists})`

/** Count each playlist in the artist's Appears in once, across both scopes. */
export function artistAppearancePlaylistCount(id: string, artistCredits: SQL) {
  return sql<number>`(
    with ${appearanceMemberships('artist', id, { playlistsOnly: true, artistCredits })},
    playlist_memberships as (
      select distinct entity, id from memberships
      where entity in ('playlist', 'library-playlist')
    )
    select count(*)::int
    from playlist_memberships g
    left join playlist p on g.entity = 'playlist' and p.id = g.id
    where ${visibleAppearance}
  )`
}
