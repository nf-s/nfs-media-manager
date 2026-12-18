import { sql, type SQL } from 'drizzle-orm'
import { spotifyIdPattern } from '@repo/schemas/playback'
import { DEFAULT_PUBLIC_SPOTIFY_PLAYLIST_PROVIDER } from '@repo/schemas/soundcharts'
import { activeSimilarMatchDecision } from './similar-match-decisions'
import { soundchartsPlaylistTrackId } from './soundcharts-playlist-track-identity'

export const playlistAlbumMembers = sql`
  select pi.media_item_id as album_id, pi.position, pi.added_at from playlist_item pi
  join album a on a.media_item_id = pi.media_item_id
  join media_item mi on mi.id = a.media_item_id and mi.in_library
  where pi.playlist_id = p.id
  union all
  select lt.album_media_item_id, pi.position, pi.added_at from playlist_item pi
  join library_track lt on lt.media_item_id = pi.media_item_id
  join media_item mi on mi.id = lt.album_media_item_id and mi.in_library
  where pi.playlist_id = p.id and lt.album_media_item_id is not null
  union all
  select t.album_media_item_id, pi.position, pi.added_at from playlist_item pi
  join track t on t.track_media_item_id = pi.media_item_id
  join media_item mi on mi.id = t.album_media_item_id and mi.in_library
  where pi.playlist_id = p.id
`

export const playlistMember = sql`(p.added_to_library or p.source is not null or exists (${playlistAlbumMembers}))`
export const visiblePlaylists = sql`p.kind = 'playlist' and (${playlistMember} or p.catalog_provider is not null)`

export const publicPlaylistOnly = sql`p.kind = 'playlist'
  and p.catalog_provider is not null and p.source is null
  and not exists (select 1 from playlist_item member where member.playlist_id = p.id)`

/** Appearances can show observed entries from a published preview. Coverage
 * and library operations still require a complete snapshot. */
export function latestPublicPlaylistSnapshot(
  playlistId: string | SQL,
  eligible = sql`true`,
  choiceId?: string | SQL,
  includePreview = false,
) {
  return sql`
    select details->>'version' as version, (details->>'total')::int as total
      ${includePreview ? sql`, id as marker_id` : sql``}
    from catalog_observation
    where ${eligible} and target_kind = 'playlist' and target_id = ${playlistId}
      and provider in ('soundcharts','social-fetch','groundsocial') and operation = 'playlist-contents'
      and ((relationship_role = 'playlist_snapshot' and details->'complete' = 'true'::jsonb)
        ${includePreview ? sql`or relationship_role = 'playlist_preview'` : sql``})
    order by ${choiceId ? sql`(provider = coalesce((select preference.provider from catalog_observation preference where preference.id=${choiceId} and preference.details->'explicit' is distinct from 'false'::jsonb), ${DEFAULT_PUBLIC_SPOTIFY_PLAYLIST_PROVIDER})) desc,` : sql``} observed_at desc, job_id desc, id desc
    limit 1
  `
}

/** Each occurrence survives a track merge or removal, and repeats keep their position. */
export function publicPlaylistEntries(
  playlistId: string | SQL,
  version: SQL,
  withDetails = false,
) {
  return sql`
    with accepted as materialized (
      select similar_match_decision.suggestion_key, similar_match_decision.target_id,
        similar_match_decision.track_ids
      from similar_match_decision
      left join library_change on library_change.id = similar_match_decision.merge_change_id
      where similar_match_decision.source = 'soundcharts'
        and similar_match_decision.seed_track_id = ${playlistId}
        and ${activeSimilarMatchDecision()}
    ), occurrences as materialized (
      select entry.subject_id as playlist_id, entry.position,
        ${withDetails ? sql`entry.target_id as key, entry.details, accepted.track_ids,` : sql``}
        coalesce(accepted.target_id, entry.details->>'trackId') as track_address,
        (entry.details->>'durationSec')::int as duration_sec
      from catalog_observation entry
      left join accepted on accepted.suggestion_key = entry.target_id
      where entry.subject_kind = 'playlist' and entry.subject_id = ${playlistId}
        and entry.provider in ('soundcharts','social-fetch','groundsocial') and entry.operation = 'playlist-contents'
        and entry.target_kind = 'playlist-entry' and entry.relationship_role = 'playlist_entry'
        and entry.details->>'version' = ${version} and entry.position is not null
    ), recordings as materialized (
      select addresses.track_address, recording.media_item_id, recording.duration_sec
      from (select distinct track_address from occurrences where track_address is not null) addresses
      left join library_track recording
        on recording.media_item_id = ${soundchartsPlaylistTrackId(sql`addresses.track_address`)}
    )
    select occurrence.playlist_id, recordings.media_item_id, occurrence.position,
      ${
        withDetails
          ? sql`occurrence.key, occurrence.details, occurrence.track_ids,
        case when pg_input_is_valid(occurrence.details->>'addedAt', 'timestamp with time zone')
          then (occurrence.details->>'addedAt')::timestamptz at time zone 'UTC' end`
          : sql`null::timestamp`
      } as added_at,
      coalesce(recordings.duration_sec, occurrence.duration_sec) as duration_sec
    from occurrences occurrence left join recordings using (track_address)
  `
}

export function playlistTrackAlbums(trackId: SQL) {
  return sql`
    select album_media_item_id as album_id from library_track
    where media_item_id = ${trackId} and album_media_item_id is not null
    union
    select album_media_item_id from track where track_media_item_id = ${trackId}
  `
}

/** Browse can include outside albums. Album detail and coverage use library albums. */
export function publicPlaylistAlbumMembers(
  entries: SQL,
  includeOutside = false,
) {
  return sql`
    with occurrences as materialized (${entries}),
    linked_albums as materialized (
      select recordings.media_item_id, links.album_id
      from (select distinct media_item_id from occurrences where media_item_id is not null) recordings
      cross join lateral (${playlistTrackAlbums(sql`recordings.media_item_id`)}) links
      join media_item item on item.id = links.album_id ${includeOutside ? sql`` : sql`and item.in_library`}
    )
    select linked_albums.album_id, occurrence.position, occurrence.added_at
    from occurrences occurrence join linked_albums using (media_item_id)
  `
}

/**
 * Every occurrence in the stored copy of an imported playlist: the latest
 * complete import's positions, with local appends after it, then additions
 * made in the app that the sync has not sent, in the order added.
 * `pending_state` is null for a stored entry and `pending` or `not-sent` for
 * an addition. The membership row an addition created is read through the
 * addition, not as a stored entry.
 * A confirmed append can use a different edition from the recording's
 * primary Spotify ID. Prefer the ID recorded for that specific occurrence.
 */
export function storedSpotifyPlaylistEntries(id: string | SQL) {
  return sql`
    with latest as (
      select details->>'version' as version from catalog_observation
      where target_kind = 'playlist' and target_id = ${id}
        and provider = 'spotify' and operation = 'playlist-contents' and details->'complete' = 'true'::jsonb
      order by observed_at desc, id desc limit 1
    ), waiting as not materialized (
      select pending.id, pending.error,
        pending.attempted_at is null and pending.attempt_job_id is null as can_remove,
        pending.playlist_id, pending.media_item_id, pending.sequence, pending.album_position,
        pending.added_at, pending.state, pending.membership_created, pending.spotify_track_id
      from playlist_pending_addition pending
      where pending.playlist_id = ${id} and pending.state in ('pending', 'not-sent')
        and pending.media_item_id is not null
    ), stored as (
      select stored_entry.playlist_id, stored_entry.media_item_id, stored_entry.position, stored_entry.added_at,
        null::text as occurrence_spotify_id
      from playlist_item stored_entry
      where stored_entry.playlist_id = ${id}
        and (not exists (select 1 from latest)
          or not exists (select 1 from library_track lt where lt.media_item_id = stored_entry.media_item_id))
        and not exists (select 1 from waiting
          where waiting.membership_created and waiting.media_item_id = stored_entry.media_item_id)
      union all
      select o.subject_id, coalesce(o.media_item_id, o.target_id), o.position,
        (o.details->>'addedAt')::timestamptz at time zone 'UTC',
        case when (o.details->>'spotifyId') collate "C" ~ ${spotifyIdPattern.source}
          then o.details->>'spotifyId' end
      from catalog_observation o
      where o.subject_kind = 'playlist' and o.subject_id = ${id}
        and o.details->>'version' = coalesce((select version from latest), 'local-append')
        and o.provider = 'spotify' and o.operation = 'playlist-contents' and o.target_kind = 'track'
        and o.relationship_role = 'playlist_entry' and o.position is not null
    )
    select stored.playlist_id, stored.media_item_id, stored.position, stored.added_at,
      null::text as pending_state, coalesce(stored.occurrence_spotify_id, lt.spotify_track_id) as spotify_track_id,
      null::text as pending_id, null::text as pending_error, false as can_remove
    from stored
    left join library_track lt on lt.media_item_id = stored.media_item_id
    union all
    select waiting.playlist_id, waiting.media_item_id,
      (
        -- After the last stored position: read once, and only when an
        -- addition is waiting, so a playlist with none reads as before.
        (select greatest(
          (select max(o.position) from catalog_observation o
            where o.subject_kind = 'playlist' and o.subject_id = ${id}
              and o.details->>'version' = coalesce((select version from latest), 'local-append')
              and o.provider = 'spotify' and o.operation = 'playlist-contents'
              and o.target_kind = 'track' and o.relationship_role = 'playlist_entry'),
          (select max(member.position) from playlist_item member
            where member.playlist_id = ${id}
              and not exists (select 1 from waiting created
                where created.membership_created and created.media_item_id = member.media_item_id)),
          0))
        + (select count(*) from playlist_pending_addition earlier
          where earlier.playlist_id = waiting.playlist_id
            and earlier.state in ('pending', 'not-sent') and earlier.media_item_id is not null
            and (earlier.sequence, earlier.album_position) <= (waiting.sequence, waiting.album_position))
      )::int,
      waiting.added_at, waiting.state, waiting.spotify_track_id,
      waiting.id, waiting.error, waiting.can_remove
    from waiting
  `
}
