import { sql, type SQL } from 'drizzle-orm'
import { z } from 'zod'
import type { TrackListItem } from '@repo/schemas/tracks'
import {
  SpotifyCodeMatchSchema,
  SpotifyCodeLookupSourceSchema,
  type LastfmSimilarItem,
  type LastfmSpotifySource,
  type LastfmSuggestion,
  type SpotifyCodeLookupSource,
  type SpotifyCodeMatch,
  type TidalSimilarItem,
  type TidalSimilarKind,
} from '@repo/schemas/tidal'
import { validIsrcSql } from '@/lib/isrc'
import { db } from '@/lib/db'
import { spotifyTrackReferenceTypes } from '@/lib/musicbrainz-reference-identities'
import { activeSimilarMatchDecision } from './similar-match-decisions'

export function storedSpotifyCodeMatch(
  lookup: { spotifyId: string | null; result: unknown } | null | undefined,
) {
  if (!lookup?.spotifyId) return null
  const match = SpotifyCodeMatchSchema.safeParse(lookup.result)
  return match.success && match.data.spotifyId === lookup.spotifyId
    ? match.data
    : null
}

export function coreSpotifyEvidence(
  kind: TidalSimilarKind,
  id: SQL,
  tidalId: SQL,
) {
  return sql`exists (select 1 from musicbrainz_core_match c
    where c.media_item_id=${id} and c.status <> 'dismissed'
      and c.evidence @> jsonb_build_object('identities', jsonb_build_array(
        jsonb_build_object('provider', 'spotify', 'referenceType', ${kind}::text),
        jsonb_build_object('provider', 'tidal', 'referenceType', ${kind}::text, 'externalId', ${tidalId})
      )))`
}

/** The track a Similar row opens and the recordings its Play can use. */
export function similarRowPlayback(row: TidalSimilarItem | LastfmSimilarItem) {
  return {
    trackId:
      row.track?.id ??
      row.library?.id ??
      ('catalogMediaItemId' in row && !row.hiddenLibraryMatch
        ? row.catalogMediaItemId
        : undefined),
    recordings: [
      row.track?.spotifyTrackId,
      row.library?.spotifyId,
      row.spotify?.spotifyId,
    ],
  }
}

export const lengthSec = (lengthMs: number | null) =>
  lengthMs === null ? null : Math.round(lengthMs / 1000)

type StoredLookup = {
  spotifyId: string | null
  result: unknown
  source: SpotifyCodeLookupSource
}

/** The codes of the recording MusicBrainz matched for a Last.fm suggestion. */
const LastfmMatchRecordingSchema = z.object({
  isrc: z.string().nullable(),
  spotifyTrackId: z.string().nullable(),
  lengthMs: z.number().nullable(),
})
type LastfmMatchRecording = z.infer<typeof LastfmMatchRecordingSchema>

/**
 * The stored Spotify track a Last.fm suggestion plays through (SIMILAR-17):
 * the owner's choice, then the lookup of its MusicBrainz ISRC, its
 * MusicBrainz Spotify track ID, then the search by its name. `byIsrc` is
 * the lookup of a matched MusicBrainz outcome's ISRC.
 */
export function lastfmSuggestionSpotify(
  item: Pick<LastfmSuggestion, 'title' | 'artists'>,
  outcome: LastfmMatchRecording | null,
  byPath: StoredLookup | undefined,
  byIsrc: StoredLookup | undefined,
): {
  spotify: SpotifyCodeMatch
  spotifySource: LastfmSpotifySource
  /** The ISRC lookup answered it. */
  byIsrc: boolean
} | null {
  const musicbrainz = outcome?.spotifyTrackId
    ? SpotifyCodeMatchSchema.safeParse({
        spotifyId: outcome.spotifyTrackId,
        url: `https://open.spotify.com/track/${outcome.spotifyTrackId}`,
        title: item.title,
        artists: item.artists,
        albumName: null,
        spotifyAlbumId: null,
        artworkUrl: null,
        durationSec: lengthSec(outcome.lengthMs),
        trackCount: null,
      }).data
    : undefined
  const manual = byPath?.source === 'manual'
  const candidates: [
    SpotifyCodeMatch | null | undefined,
    LastfmSpotifySource,
    boolean,
  ][] = [
    [manual ? storedSpotifyCodeMatch(byPath) : null, 'manual', false],
    [
      storedSpotifyCodeMatch(byIsrc),
      byIsrc?.source === 'sonovault' ? 'sonovault' : 'spotify',
      true,
    ],
    [musicbrainz, 'musicbrainz', false],
    [manual ? null : storedSpotifyCodeMatch(byPath), 'spotify', false],
  ]
  for (const [spotify, spotifySource, fromIsrc] of candidates)
    if (spotify) return { spotify, spotifySource, byIsrc: fromIsrc }
  return null
}

/** A reference the owner or a check turned down for the item. */
const unacceptedReference = (alias: SQL) =>
  sql`(${alias}.metadata->>'verified' = 'false' or ${alias}.metadata->>'rejected' = 'true'
    or ${alias}.metadata->>'superseded' = 'true')`

/**
 * The target kind of a record that a Last.fm Similar row opens a track
 * (SIMILAR-27). Its `media_item_id` stays empty, so the record counts in no
 * discovery, retention or appearance reader of `catalog_observation`.
 */
export const LASTFM_SIMILAR_TARGET = 'lastfm-similar-track'

/**
 * What a record says about one row: the suggestion and the recording
 * MusicBrainz matched for it, its name keys, the library match, the owner's
 * decision and whether it plays the chosen tracks' own recordings. A
 * `released` record says the row no longer opens the track.
 */
export const LastfmMatchDetailsSchema = z.object({
  lastfmPath: z.string(),
  title: z.string(),
  artists: z.array(z.string()),
  artistKey: z.string(),
  trackKey: z.string(),
  basis: z.string().optional(),
  value: z.string().optional(),
  recording: LastfmMatchRecordingSchema.optional(),
  decision: z.string().optional(),
  ownRecording: z.literal(true).optional(),
  released: z.literal(true).optional(),
})
export type LastfmMatchDetails = z.infer<typeof LastfmMatchDetailsSchema>

/** The same row state, whatever order the stored keys come back in. */
export function lastfmMatchKey(details: LastfmMatchDetails) {
  const { recording } = details
  return JSON.stringify([
    details.lastfmPath,
    details.title,
    details.artists,
    details.artistKey,
    details.trackKey,
    details.basis ?? null,
    details.value ?? null,
    recording
      ? [recording.isrc, recording.spotifyTrackId, recording.lengthMs]
      : null,
    details.decision ?? null,
    details.ownRecording ?? false,
  ])
}

/**
 * The order that puts a row's current record first: the newest, and of
 * records made in the same moment, one that opens a track before a release.
 */
export function lastfmRecordPrecedence(record: {
  observedAt: SQL
  details: SQL
  id: SQL
}) {
  return sql`${record.observedAt} desc, ${record.details}->>'released' is not null, ${record.id} desc`
}

/** The records of `ids`, by the track and by each address merged into it. */
function lastfmSimilarRecords(ids: SQL) {
  return sql`select t.id, o.target_id, o.subject_id, o.details, o.position, o.observed_at, o.id as observation_id
    from (select id, id as address from unnest(${ids}) id
      union all
      select a.media_item_id, a.alias_id from catalog_media_alias a
      where a.media_item_id = any(${ids})) t
    join catalog_observation o on o.target_kind = ${LASTFM_SIMILAR_TARGET}
      and o.target_id = t.address and o.operation = 'similar'
    where o.provider = 'lastfm' and o.subject_kind = 'track'`
}

/**
 * Whether a Last.fm Similar row was recorded opening the track (SIMILAR-27),
 * for one row of a track query whose `media_item` is `item`.
 */
export function lastfmSimilarOrigin(item: SQL) {
  return sql`exists (${lastfmSimilarRecords(sql`array[${item}.id]`)})`
}

const StoredLookupColumns = z.object({
  spotifyId: z.string().nullable(),
  result: z.unknown(),
  source: SpotifyCodeLookupSourceSchema,
  jobId: z.string().nullable(),
  responseId: z.string().nullable(),
})
const LastfmPlaybackRow = z.object({
  id: z.string(),
  details: z.unknown(),
  byPath: StoredLookupColumns.nullable(),
  byIsrc: StoredLookupColumns.nullable(),
  rejectedRecordings: z.array(z.string()),
  rejectedCodes: z.array(z.string()),
})

function lookupColumns(alias: SQL) {
  return sql`case when ${alias}.code is null then null else json_build_object(
    'spotifyId', ${alias}.spotify_id, 'result', ${alias}.result, 'source', ${alias}.source,
    'jobId', ${alias}.scrape_job_id, 'responseId', ${alias}.response_id) end`
}

type PlaybackRecording = Pick<
  TrackListItem,
  'playbackSpotifyTrackId' | 'playbackMatch' | 'artworkUrl'
>

/**
 * The recording each track plays through a Last.fm Similar row recorded
 * opening it, as the row plays it, in one statement that reads only the
 * track's own records. A row counts while its newest record for the track
 * is not a release, the seed's list is stored, the owner's decision on it is
 * the one it was recorded with and the owner has not undone the name's match
 * to the track; a row whose decision plays the chosen tracks' own recordings
 * does not count. A recording or ISRC rejected for the track is excluded, as
 * for TIDAL. When several rows count, the most recently read list's comes
 * first, then the list's order.
 */
async function lastfmPlaybackMatches(
  ids: string[],
  reader: Pick<typeof db, 'execute'>,
) {
  const matches = new Map<string, PlaybackRecording>()
  if (!ids.length) return matches
  const read = await reader.execute(sql`
    with observed as materialized (
      select distinct on (r.id, r.subject_id, r.details->>'lastfmPath') r.*
      from (${lastfmSimilarRecords(sql`${sql.param(ids)}::text[]`)}) r
      order by r.id, r.subject_id, r.details->>'lastfmPath', ${lastfmRecordPrecedence(
        {
          observedAt: sql`r.observed_at`,
          details: sql`r.details`,
          id: sql`r.observation_id`,
        },
      )}
    ), current as (
      select b.id, b.subject_id, b.details, b.position, s.read_at
      from observed b
      join tidal_similar s on s.media_item_id = b.subject_id and s.provider = 'lastfm'
      where b.details->>'released' is null and b.details->>'ownRecording' is null
        and b.details->>'decision' is not distinct from (
          select similar_match_decision.revision from similar_match_decision
          left join library_change on library_change.id = similar_match_decision.merge_change_id
          where similar_match_decision.source = 'lastfm'
            and similar_match_decision.seed_track_id = b.subject_id
            and similar_match_decision.suggestion_key = b.details->>'lastfmPath'
            and ${activeSimilarMatchDecision()})
        and not exists (select from library_match_rejection x
          where x.record_id in (b.id, b.target_id)
            and x.artist_key = b.details->>'artistKey' and x.track_key = b.details->>'trackKey'
            and not exists (select from lastfm_track_source l
              where l.track_media_item_id = x.record_id
                and l.artist_key = x.artist_key and l.track_key = x.track_key))
    )
    select c.id, c.details, ${lookupColumns(sql.raw('p'))} as "byPath",
      ${lookupColumns(sql.raw('i'))} as "byIsrc",
      coalesce((select array_agg(r.external_id) from provider_reference r
        where r.media_item_id = c.id and r.provider = 'spotify'
          and r.reference_type = any(${sql.param(spotifyTrackReferenceTypes)}::text[])
          and ${unacceptedReference(sql.raw('r'))}), '{}') as "rejectedRecordings",
      coalesce((select array_agg(r.external_id) from provider_reference r
        where r.media_item_id = c.id and r.reference_type = 'isrc'
          and ${unacceptedReference(sql.raw('r'))}), '{}') as "rejectedCodes"
    from current c
    left join spotify_code_lookup p on p.code_type = 'lastfm' and p.code = c.details->>'lastfmPath'
    left join spotify_code_lookup i on i.code_type = 'isrc' and i.code = c.details->'recording'->>'isrc'
    order by c.read_at desc, c.subject_id, c.position`)
  for (const row of LastfmPlaybackRow.array().parse(read.rows)) {
    const details = LastfmMatchDetailsSchema.safeParse(row.details)
    if (matches.has(row.id) || !details.success) continue
    const recording = details.data.recording ?? null
    const found = lastfmSuggestionSpotify(
      details.data,
      recording,
      row.byPath ?? undefined,
      row.byIsrc ?? undefined,
    )
    if (!found || row.rejectedRecordings.includes(found.spotify.spotifyId))
      continue
    const isrc = found.byIsrc ? (recording?.isrc ?? null) : null
    if (isrc && row.rejectedCodes.includes(isrc)) continue
    const lookup = isrc ? row.byIsrc : null
    matches.set(row.id, {
      playbackSpotifyTrackId: found.spotify.spotifyId,
      artworkUrl: found.spotify.artworkUrl,
      ...(isrc &&
        lookup &&
        lookup.source !== 'manual' && {
          playbackMatch: {
            isrc,
            source: lookup.source,
            ...(lookup.jobId && { jobId: lookup.jobId }),
            ...(lookup.responseId && { responseId: lookup.responseId }),
          },
        }),
    })
  }
  return matches
}

const PlaybackLookupRow = z.object({
  id: z.string(),
  code: z.string(),
  spotifyId: z.string(),
  result: z.unknown(),
  // ISRC rows are answered by a lookup; only a Last.fm path has a choice.
  source: SpotifyCodeLookupSourceSchema.exclude(['manual']),
  jobId: z.string().nullable(),
  responseId: z.string().nullable(),
})

/** A later Similar read can correct the recording code on the original
 * catalog reference. */
async function tidalPlaybackMatches(
  ids: string[],
  reader: Pick<typeof db, 'execute'>,
) {
  const matches = new Map<string, PlaybackRecording>()
  if (!ids.length) return matches
  const targetIds = sql`any(${sql.param(ids)}::text[])`
  const read = await reader.execute(sql`
    with origins as (
      select distinct media_item_id, subject_id from catalog_observation
      where media_item_id = ${targetIds} and provider = 'tidal' and operation = 'similar' and subject_kind = 'track'
    ), saved_codes as (
      select o.media_item_id, item->>'tidalId' as tidal_id, item->>'code' as code,
        dense_rank() over (partition by o.media_item_id, item->>'tidalId' order by s.read_at desc) as recency
      from origins o join tidal_similar s on s.media_item_id = o.subject_id
        and s.provider = 'tidal' and s.kind = 'track'
      cross join lateral jsonb_array_elements(
        case when jsonb_typeof(s.items) = 'array' then s.items else '[]'::jsonb end) item
    ), editions as (
      select r.media_item_id, r.external_id, r.metadata,
        case when s.tidal_id is not null then ${validIsrcSql(sql`s.code`)}
          else coalesce(${validIsrcSql(sql`coalesce(r.metadata->>'code', r.metadata->>'isrc')`)}, (
            select min(p.external_id) from provider_reference p
            where p.media_item_id = r.media_item_id and p.provider = 'tidal' and p.reference_type = 'isrc'
              and p.metadata->>'verified' is distinct from 'false' and p.metadata->>'rejected' is distinct from 'true'
              and p.metadata->>'superseded' is distinct from 'true' having count(distinct p.external_id) = 1
          )) end as code
      from provider_reference r left join saved_codes s
        on s.media_item_id = r.media_item_id and s.tidal_id = r.external_id and s.recency = 1
      where r.media_item_id = ${targetIds} and r.provider = 'tidal' and r.reference_type = 'track'
        and r.metadata->>'verified' is distinct from 'false' and r.metadata->>'rejected' is distinct from 'true'
        and r.metadata->>'superseded' is distinct from 'true'
    ), native as (
      select media_item_id, array_agg(distinct external_id) as tidal_ids, min(code) as code
      from editions group by media_item_id having count(distinct code) = 1
        and bool_and(metadata->>'inferredByCore' is distinct from 'true'
          and metadata->>'coreIdentityConflict' is distinct from 'true')
    )
    select native.media_item_id as id, l.code, l.spotify_id as "spotifyId", l.result,
      l.source, l.scrape_job_id as "jobId", l.response_id as "responseId"
    from native
    join spotify_code_lookup l on l.code_type = 'isrc' and l.code = native.code
    where l.spotify_id is not null
      and not exists (select from unnest(native.tidal_ids) t(tidal_id)
        where ${coreSpotifyEvidence('track', sql`native.media_item_id`, sql`t.tidal_id`)})
      and not exists (
        select from provider_reference p join media_item owner on owner.id = p.media_item_id
        where owner.media_type = 'track' and owner.in_library
          and owner.metadata->>'legacyHidden' is distinct from 'true'
          and ((p.provider = 'tidal' and p.reference_type = 'track' and p.external_id = any(native.tidal_ids))
            or (p.reference_type = 'isrc' and p.external_id = native.code))
          and p.metadata->>'verified' is distinct from 'false'
          and p.metadata->>'rejected' is distinct from 'true'
          and p.metadata->>'superseded' is distinct from 'true'
        group by p.reference_type, p.external_id having count(distinct owner.id) > 1)
      and not exists (
        select from provider_reference p where p.media_item_id = native.media_item_id
          and ((p.provider = 'spotify' and p.reference_type = any(${sql.param(spotifyTrackReferenceTypes)}::text[])
              and p.external_id = l.spotify_id)
            or (p.provider = 'tidal' and p.reference_type = 'isrc' and p.external_id = native.code))
          and ${unacceptedReference(sql.raw('p'))})
  `)
  for (const row of PlaybackLookupRow.array().parse(read.rows)) {
    const match = storedSpotifyCodeMatch(row)
    if (match)
      matches.set(row.id, {
        playbackSpotifyTrackId: match.spotifyId,
        artworkUrl: match.artworkUrl,
        playbackMatch: {
          isrc: row.code,
          source: row.source,
          ...(row.jobId && { jobId: row.jobId }),
          ...(row.responseId && { responseId: row.responseId }),
        },
      })
  }
  return matches
}

/** Resolve a page's shadow tracks together: `ids` through a TIDAL Similar
 * code's stored lookup, `lastfmIds` (`lastfmSimilarOrigin`) through a
 * Last.fm Similar row recorded opening them; a TIDAL recording comes first. */
export async function shadowTrackPlaybackMatches(
  ids: string[],
  reader: Pick<typeof db, 'execute'> = db,
  lastfmIds: string[] = [],
) {
  const matches = await tidalPlaybackMatches(ids, reader)
  const lastfm = await lastfmPlaybackMatches(
    lastfmIds.filter((id) => !matches.has(id)),
    reader,
  )
  for (const [id, match] of lastfm) matches.set(id, match)
  return matches
}
