import { eq, sql, type SQL } from 'drizzle-orm'
import { z } from 'zod'
import { getJobProgress } from '@repo/schemas/job'
import type { LastfmSimilarItem, TidalSimilarItem } from '@repo/schemas/tidal'
import {
  PlaylistEntryCheckSchema,
  type PlaylistEntryCheck,
} from '@repo/schemas/tracks'
import {
  SPOTIFY_PLAYLIST_ADD_TRACK_TASK,
  TrackPlaybackSimilarSchema,
  TrackPlaylistAdditionInputSchema,
  TrackPlaylistAdditionSchema,
  TrackPlaylistAdditionsSchema,
  type TrackPlaybackSimilar,
  type TrackPlaylistAddition,
} from '@repo/schemas/track-playlist-additions'
import { db } from '@/lib/db'
import { ServerError } from '@/lib/error'
import { validIsrcSql } from '@/lib/isrc'
import { spotifyTrackReferenceTypes } from '@/lib/musicbrainz-reference-identities'
import { SpotifyIdSchema } from '@/lib/spotify-api'
import { playlist } from '@/schemas/db'
import { findStoredLastfmSuggestion } from './lastfm-similar'
import { getSimilarHops } from './similar-hops'
import { activeSimilarMatchDecision } from './similar-match-decisions'
import {
  shadowTrackPlaybackMatches,
  storedSpotifyCodeMatch,
} from './similar-playback-match'
import { findStoredTidalSuggestion } from './tidal-similar'
import { soundchartsPlaylistTrackId } from './soundcharts-playlist-track-identity'
import { createTaskJob, type TaskJobContext, type TaskJobResult } from './jobs'
import { latestSpotifyJobs, refused } from './spotify-playlist-state'
import {
  appendSpotifyPlaylistTracks,
  appendStoredPlaylistTracks,
  storedSpotifyOccurrences,
  prepareSpotifyPlaylistWrite,
} from './spotify-playlist-additions'

// `spotifyTrackId` in the options is the recording the job adds, so the
// recording the player sent travels as `playingSpotifyTrackId`.
const RequestSchema = z.object({
  playlistEntryKey: TrackPlaylistAdditionInputSchema.shape.playlistEntryKey,
  playingSpotifyTrackId: SpotifyIdSchema.optional(),
  similar: TrackPlaybackSimilarSchema.optional(),
  trackId: z.string().min(1).max(200),
  playlistId: z.string().min(1).max(200),
})
const OptionsSchema = RequestSchema.extend({
  retryOf: z.string().min(1).optional(),
  userId: z.string().min(1),
  groupKey: z.string().min(1),
  spotifyPlaylistId: SpotifyIdSchema,
  playlistName: z.string(),
  spotifyTrackId: SpotifyIdSchema,
  trackTitle: z.string(),
})
const TrackRowsSchema = z.array(
  z.object({
    title: z.string(),
    spotify_track_id: z.string().nullable(),
  }),
)
const LinkRowsSchema = z.array(
  z.object({
    rejected: z.boolean(),
    referenced: z.boolean(),
    lookups: z.array(
      z.object({ spotifyId: z.string().nullable(), result: z.unknown() }),
    ),
  }),
)
const IdentityRowsSchema = z.array(
  z.object({ id: z.string(), spotify_track_id: z.string().nullable() }),
)

async function resolvedAdditionTrackIds(trackId: string, spotifyIds: string[]) {
  if (!spotifyIds.length) return new Map<string, string | null>()
  const rows = IdentityRowsSchema.parse(
    (
      await db.execute(sql`
    select mi.id, lt.spotify_track_id from media_item mi
    join library_track lt on lt.media_item_id = mi.id
    where mi.media_type = 'track' and mi.metadata->>'legacyHidden' is distinct from 'true'
      and (mi.id = ${trackId} or lt.spotify_track_id in (${sql.join(
        spotifyIds.map((id) => sql`${id}`),
        sql`, `,
      )}))`)
    ).rows,
  )
  const original = rows.find((row) => row.id === trackId)
  return new Map(
    spotifyIds.map((spotifyId) => [
      spotifyId,
      original?.id ??
        rows.find((row) => row.spotify_track_id === spotifyId)?.id ??
        null,
    ]),
  )
}

type TrackReferenceOptions = {
  playlistEntryKey?: string
  playingSpotifyTrackId?: string
  similar?: TrackPlaybackSimilar
}

const acceptedReference = (
  alias: SQL,
) => sql`${alias}.metadata->>'verified' is distinct from 'false'
  and ${alias}.metadata->>'rejected' is distinct from 'true'
  and ${alias}.metadata->>'superseded' is distinct from 'true'`
const spotifyTrackReference = (
  alias: SQL,
) => sql`((${alias}.provider = 'spotify'
    and ${alias}.reference_type = any(${sql.param(spotifyTrackReferenceTypes)}::text[]))
  or (${alias}.provider = 'sonovault' and ${alias}.reference_type = 'spotify-track'))`

/**
 * Whether stored evidence links a Spotify recording to the track: an accepted
 * Spotify reference, or a stored ISRC lookup for one of its codes (its own,
 * an accepted ISRC reference, or the code any saved TIDAL Similar list gives
 * it), and whether the owner rejected a Spotify reference to it.
 */
async function storedRecordingLink(trackId: string, spotifyId: string) {
  const p = sql.raw('p')
  const r = sql.raw('r')
  const [row] = LinkRowsSchema.parse(
    (
      await db.execute(sql`
    with codes as (
      select ${validIsrcSql(sql`lt.isrc`)} as code from library_track lt where lt.media_item_id = ${trackId}
      union
      select ${validIsrcSql(sql`p.external_id`)} from provider_reference p
      where p.media_item_id = ${trackId} and p.reference_type = 'isrc' and ${acceptedReference(p)}
      union
      select ${validIsrcSql(sql`item->>'code'`)}
      from tidal_similar s cross join lateral jsonb_array_elements(
        case when jsonb_typeof(s.items) = 'array' then s.items else '[]'::jsonb end) item
      where s.provider = 'tidal' and s.kind = 'track'
        and (coalesce((select a.media_item_id from catalog_media_alias a
              where a.alias_id = item->>'catalogMediaItemId'), item->>'catalogMediaItemId') = ${trackId}
          or exists (select from provider_reference r where r.media_item_id = ${trackId}
            and r.provider = 'tidal' and r.reference_type = 'track'
            and r.external_id = item->>'tidalId' and ${acceptedReference(r)}))
    )
    select
      exists (select from provider_reference p where p.media_item_id = ${trackId}
        and ${spotifyTrackReference(p)} and p.external_id = ${spotifyId}
        and not (${acceptedReference(p)})) as rejected,
      exists (select from provider_reference p where p.media_item_id = ${trackId}
        and ${spotifyTrackReference(p)} and p.external_id = ${spotifyId}
        and ${acceptedReference(p)}) as referenced,
      coalesce((select json_agg(json_build_object('spotifyId', l.spotify_id, 'result', l.result))
        from spotify_code_lookup l join codes on codes.code = l.code
        where l.code_type = 'isrc' and l.spotify_id = ${spotifyId}
          and not exists (select from provider_reference p where p.media_item_id = ${trackId}
            and p.reference_type = 'isrc' and p.external_id = l.code
            and not (${acceptedReference(p)}))), '[]'::json) as lookups`)
    ).rows,
  )
  return {
    rejected: row?.rejected ?? false,
    linked: Boolean(
      row?.referenced ||
      row?.lookups.some((lookup) => storedSpotifyCodeMatch(lookup) !== null),
    ),
  }
}

/** Whether a Similar row maps to the track and can play the recording. */
function rowPlays(
  row: TidalSimilarItem | LastfmSimilarItem | null | undefined,
  trackId: string,
  spotifyId: string,
) {
  if (!row) return false
  // The track the row opens, as the list shows it.
  const mapped =
    row.track?.id ??
    row.library?.id ??
    ('catalogMediaItemId' in row && !row.hiddenLibraryMatch
      ? row.catalogMediaItemId
      : undefined)
  return (
    mapped === trackId &&
    [
      row.track?.spotifyTrackId,
      row.library?.spotifyId,
      row.spotify?.spotifyId,
    ].includes(spotifyId)
  )
}

/**
 * Whether the Similar row the player used links the recording to the track,
 * read again from the seed's stored list or, for a row only a branch list
 * names, from the seed's stored Two hops lists (SIMILAR-23).
 */
async function similarRowLinks(
  similar: TrackPlaybackSimilar,
  trackId: string,
  spotifyId: string,
) {
  const direct =
    similar.source === 'tidal'
      ? await findStoredTidalSuggestion(
          db,
          'track',
          similar.seedId,
          similar.key,
        )
      : await findStoredLastfmSuggestion({
          id: similar.seedId,
          lastfmPath: similar.key,
        })
  if (rowPlays(direct, trackId, spotifyId)) return true
  const hops = await getSimilarHops({ id: similar.seedId })
  return rowPlays(
    similar.source === 'tidal'
      ? hops.tidalItems.find((item) => item.tidalId === similar.key)
      : hops.lastfmItems.find((item) => item.lastfmPath === similar.key),
    trackId,
    spotifyId,
  )
}

/**
 * The recording to add, as the player plays it, and whether it is the
 * track's own. Without a recording from the player: the track's own Spotify
 * ID, else the stored recording a track without one plays through
 * (`shadowTrackPlaybackMatches`). A recording from the player is added only
 * when stored evidence links it to the track: its own ID, an accepted
 * reference, a stored ISRC lookup, or the Similar or Two hops row it was
 * played from. Never searches Spotify.
 */
async function trackSpotifyReference(
  trackId: string,
  {
    playlistEntryKey,
    playingSpotifyTrackId,
    similar,
  }: TrackReferenceOptions = {},
) {
  if (playlistEntryKey) {
    const result = await db.execute(sql`
    select e.details->>'spotifyId' as id,e.details->>'title' as title
    from catalog_observation e
    left join similar_match_decision on similar_match_decision.source='soundcharts'
      and similar_match_decision.seed_track_id=e.subject_id and similar_match_decision.suggestion_key=e.target_id
    left join library_change on library_change.id=similar_match_decision.merge_change_id
    where e.target_kind='playlist-entry' and e.target_id=${playlistEntryKey}
      and e.operation='playlist-contents' and e.provider in ('social-fetch','groundsocial')
      and e.details->>'unavailableReason' is null
      and coalesce(case when ${activeSimilarMatchDecision()} then similar_match_decision.target_id end,
        ${soundchartsPlaylistTrackId(sql`e.details->>'trackId'`)},e.target_id)=${trackId}
    order by e.observed_at desc limit 1`)
    const row = z
      .object({ id: SpotifyIdSchema, title: z.string() })
      .safeParse(result.rows[0])
    if (!row.success)
      throw refused(
        'The playlist entry has changed. Open it again before adding it.',
      )
    return { title: row.data.title, spotifyId: row.data.id, own: false }
  }
  const [track] = TrackRowsSchema.parse(
    (
      await db.execute(sql`
    select mi.title, lt.spotify_track_id
    from media_item mi join library_track lt on lt.media_item_id = mi.id
    where mi.id = ${trackId} and mi.media_type = 'track'
      and mi.metadata->>'legacyHidden' is distinct from 'true'`)
    ).rows,
  )
  if (!track)
    throw new ServerError({ statusCode: 404, message: 'Track not found' })
  const own = SpotifyIdSchema.safeParse(track.spotify_track_id)
  const ownId = own.success ? own.data : null
  const playback = async () =>
    ownId ??
    (await shadowTrackPlaybackMatches([trackId])).get(trackId)
      ?.playbackSpotifyTrackId
  if (!playingSpotifyTrackId) {
    const spotifyId = await playback()
    if (!spotifyId)
      throw refused(
        'This track has no Spotify recording to add. Match it to Spotify first.',
      )
    return { title: track.title, spotifyId, own: spotifyId === ownId }
  }
  const linked = { title: track.title, spotifyId: playingSpotifyTrackId }
  if (playingSpotifyTrackId === ownId) return { ...linked, own: true }
  const link = await storedRecordingLink(trackId, playingSpotifyTrackId)
  // A recording the owner rejected for the track is never added, whatever
  // the row or a lookup says.
  if (
    !link.rejected &&
    (link.linked ||
      (await playback()) === playingSpotifyTrackId ||
      (similar &&
        (await similarRowLinks(similar, trackId, playingSpotifyTrackId))))
  )
    return { ...linked, own: false }
  throw refused(
    'The recording playing is not linked to this track. Open the track again before adding it.',
  )
}

export async function prepareSpotifyTrackPlaylistAddition(
  userId: string | null,
  input: Record<string, unknown>,
) {
  const {
    trackId,
    playlistId,
    playlistEntryKey,
    playingSpotifyTrackId,
    similar,
  } = RequestSchema.parse(input)
  const target = await prepareSpotifyPlaylistWrite(userId, playlistId, 'track')
  const track = await trackSpotifyReference(trackId, {
    playlistEntryKey,
    playingSpotifyTrackId,
    similar,
  })
  return {
    ...target,
    trackId,
    ...(playlistEntryKey && { playlistEntryKey }),
    ...(playingSpotifyTrackId && { playingSpotifyTrackId }),
    ...(similar && { similar }),
    groupKey:
      `spotify-add-track:${playlistId}:${trackId}` +
      (track.own ? '' : ':' + track.spotifyId),
    spotifyTrackId: track.spotifyId,
    trackTitle: track.title,
  }
}

/**
 * Whether the stored copy of a Spotify playlist already holds the track, with
 * the track as evidence. Reads only the library; nothing from Spotify.
 */
export async function checkSpotifyTrackPlaylistAddition(
  trackId: string,
  input: Record<string, unknown>,
): Promise<PlaylistEntryCheck> {
  const { playlistId, playlistEntryKey, spotifyTrackId, similar } =
    TrackPlaylistAdditionInputSchema.parse(input)
  const [target] = await db
    .select({ source: playlist.source })
    .from(playlist)
    .where(eq(playlist.id, playlistId))
  if (!target)
    throw new ServerError({ statusCode: 404, message: 'Playlist not found' })
  if (target.source !== 'spotify')
    throw refused('Only imported Spotify playlists accept tracks.')
  const track = await trackSpotifyReference(trackId, {
    playlistEntryKey,
    playingSpotifyTrackId: spotifyTrackId,
    similar,
  })
  const held = await storedSpotifyOccurrences(
    playlistId,
    [track.spotifyId],
    new Map([[trackId, track.spotifyId]]),
  )
  const present = (held.get(track.spotifyId) ?? 0) > 0
  return PlaylistEntryCheckSchema.parse({
    total: 1,
    present: present ? 1 : 0,
    sample: present ? [{ id: trackId, title: track.title, creator: null }] : [],
  })
}

export async function runSpotifyTrackPlaylistAddition(
  context: TaskJobContext,
  input: Record<string, unknown>,
): Promise<TaskJobResult> {
  try {
    const options = OptionsSchema.parse(input)
    await context.assertActive()
    const target = await prepareSpotifyPlaylistWrite(
      options.userId,
      options.playlistId,
      'track',
    )
    const track = await trackSpotifyReference(options.trackId, options)
    if (
      target.spotifyPlaylistId !== options.spotifyPlaylistId ||
      track.spotifyId !== options.spotifyTrackId
    )
      throw refused(
        'The track or playlist identity changed. Queue the addition again.',
      )
    const result = await appendSpotifyPlaylistTracks(context, options, {
      ids: async () => [options.spotifyTrackId],
      // A track is always appended again; the duplicates step asked first.
      held: (ids) =>
        storedSpotifyOccurrences(
          options.playlistId,
          ids,
          new Map([[options.trackId, options.spotifyTrackId]]),
        ),
      skipHeld: false,
      storedTotal: 0,
      retryOf: options.retryOf,
      unconfirmedRefusal:
        'The previous attempt got no answer from Spotify, so the track may have been added. Check the playlist before adding it again.',
    })
    if (!result || !(await context.isActive())) return { outcome: 'stopped' }
    return {
      outcome: 'complete',
      message: `Added ${options.trackTitle} to ${options.playlistName}.`,
      options: {
        added: result.addedIds.length,
        alreadyPresent: result.alreadyPresent,
        importJobId: null,
      },
      persist: (tx) =>
        appendStoredPlaylistTracks(
          tx,
          { ...options, jobId: context.jobId },
          result.storeIds.length
            ? [
                {
                  mediaItemId: options.trackId,
                  spotifyTrackId: options.spotifyTrackId,
                  occurrenceKey: context.jobId,
                },
              ]
            : [],
        ),
    }
  } catch (error) {
    if (!(await context.isActive())) return { outcome: 'stopped' }
    return { outcome: 'failed', error }
  }
}

export async function queueSpotifyTrackPlaylistAddition(
  trackId: string,
  input: z.infer<typeof TrackPlaylistAdditionInputSchema>,
  userId: string,
): Promise<TrackPlaylistAddition> {
  const { playlistId, playlistEntryKey, spotifyTrackId, similar } =
    TrackPlaylistAdditionInputSchema.parse(input)
  const job = await createTaskJob(SPOTIFY_PLAYLIST_ADD_TRACK_TASK, userId, {
    taskOptions: {
      trackId,
      playlistId,
      ...(playlistEntryKey && { playlistEntryKey }),
      ...(spotifyTrackId && { playingSpotifyTrackId: spotifyTrackId }),
      ...(similar && { similar }),
    },
  })
  const options = OptionsSchema.parse(job.options)
  const resolved = await resolvedAdditionTrackIds(trackId, [
    options.spotifyTrackId,
  ])
  return TrackPlaylistAdditionSchema.parse({
    trackId,
    resolvedTrackId: resolved.get(options.spotifyTrackId) ?? null,
    playlistId,
    job: {
      jobId: job.id,
      status: job.status,
      errorMessage: job.errorMessage,
      finishedAt: job.finishedAt,
      progress: getJobProgress(job.options),
    },
  })
}

/** Latest track-addition jobs by playlist; reading them makes no provider requests. */
export async function listSpotifyTrackPlaylistAdditions(trackId: string) {
  const matching = [
    ...(await latestSpotifyJobs(SPOTIFY_PLAYLIST_ADD_TRACK_TASK)).values(),
  ].flatMap((latest) => {
    const target = OptionsSchema.safeParse(latest.options)
    return target.success && target.data.trackId === trackId
      ? [{ options: target.data, job: latest.job }]
      : []
  })
  const resolved = await resolvedAdditionTrackIds(
    trackId,
    matching.map((item) => item.options.spotifyTrackId),
  )
  const additions: TrackPlaylistAddition[] = matching.map(
    ({ options, job }) => ({
      trackId,
      resolvedTrackId: resolved.get(options.spotifyTrackId) ?? null,
      playlistId: options.playlistId,
      job,
    }),
  )
  return TrackPlaylistAdditionsSchema.parse({ additions })
}
