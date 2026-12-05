import { sql, type SQL } from 'drizzle-orm'
import { SPOTIFY_TRACK_SEARCH_TASK } from '@repo/schemas/spotify-track-search'
import { validIsrcSql } from '@/lib/isrc'
import {
  spotifySearchableTrackTitle,
  trackSourceTitle,
  trimTrackSourceText,
} from '@/lib/track-source-text'
import { getScrapePlugin } from '@/plugins/registry'
import {
  activeStatsTrackIds,
  lastfmMostScrobbledName,
  lastfmTrackCreditNames,
} from './lastfm-track-facts'
import { sonovaultBrowseEligibleTrackIds } from './sonovault-track-lookup'
import { matchIsrc, unmatchedTidalTrack } from './tidal-track-match'
import { tracksNeedingSpotifyMatchIds } from './track-match-diagnostics'

const visibleTrack = sql`media_item.media_type = 'track'
  and media_item.metadata->>'legacyHidden' is distinct from 'true'`
const trackTables = sql`media_item join library_track on library_track.media_item_id = media_item.id`
const fullId = sql`media_item.id`

const lastfmEligibleTracks = sql`select ${fullId} from ${trackTables}
  left join lateral (${lastfmMostScrobbledName(fullId)}) named on true
  where ${visibleTrack} and ${fullId} not in (${activeStatsTrackIds})
    and ${trimTrackSourceText(sql`coalesce(named.artist_name, (${lastfmTrackCreditNames(fullId)})[1])`)} <> ''
    and coalesce(named.track_name, ${trimTrackSourceText(trackSourceTitle(sql`media_item.title`, sql`media_item.source_label`))}) <> ''`

const tidalEligibleTracks = sql`select ${fullId} from ${trackTables}
  where ${visibleTrack} and ${unmatchedTidalTrack(fullId)} and ${validIsrcSql(matchIsrc)} is not null`

function spotifyEligibleTracks(conditions: SQL) {
  return tracksNeedingSpotifyMatchIds(sql`${conditions}
    and ${spotifySearchableTrackTitle(sql`media_item.title`, sql`media_item.source_label`)}
    and not exists (select from scrape_job j where j.provider = 'spotify'
      and j.status in ('queued', 'running') and j.options->>'task' = ${SPOTIFY_TRACK_SEARCH_TASK}
      and j.options->>'trackId' = ${fullId})`)
}

/** Match the picker's current union of loaded track sources in the Browse statement. */
export async function eligibleTrackBrowseSourceCondition(
  id: SQL,
  now = new Date(),
) {
  const [lastfm, tidal, sonovault, spotify] = await Promise.all([
    getScrapePlugin('lastfm'),
    getScrapePlugin('tidal'),
    getScrapePlugin('sonovault'),
    getScrapePlugin('spotify'),
  ])
  const first = [
    ...(lastfm ? [lastfmEligibleTracks] : []),
    ...(tidal ? [tidalEligibleTracks] : []),
  ]
  if (!sonovault && !spotify)
    return first.length
      ? sql`${id} in (${sql.join(first, sql` union all `)})`
      : sql`false`

  // Skip expensive identity resolution for IDs already eligible from a source.
  const matched = first.length
    ? sql.join(first, sql` union all `)
    : sql`select null::text as id where false`
  const paid = sonovault
    ? sonovaultBrowseEligibleTrackIds(
        now,
        sql`m.id not in (select id from matched_tracks)`,
      )
    : sql`select null::text as id where false`
  const search = spotify
    ? sql`union all select id from (${spotifyEligibleTracks(sql`${fullId} not in (select id from matched_tracks) and ${fullId} not in (select id from paid_tracks)`)}) spotify_tracks`
    : sql``
  return sql`${id} in (
    with matched_tracks as materialized (${matched}), paid_tracks as materialized (${paid})
    select id from matched_tracks union all select id from paid_tracks ${search})`
}
