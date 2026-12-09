import { eq, sql } from 'drizzle-orm'
import { z } from 'zod'
import { getJobProgress } from '@repo/schemas/job'
import {
  PlaylistEntryCheckSchema,
  type PlaylistEntryCheck,
} from '@repo/schemas/tracks'
import {
  SPOTIFY_PLAYLIST_ADD_TRACK_TASK,
  TrackPlaylistAdditionInputSchema,
  TrackPlaylistAdditionSchema,
  TrackPlaylistAdditionsSchema,
  type TrackPlaylistAddition,
} from '@repo/schemas/track-playlist-additions'
import { db } from '@/lib/db'
import { ServerError } from '@/lib/error'
import { SpotifyIdSchema } from '@/lib/spotify-api'
import { playlist } from '@/schemas/db'
import { activeSimilarMatchDecision } from './similar-match-decisions'
import { soundchartsPlaylistTrackId } from './soundcharts-playlist-track-identity'
import { createTaskJob, type TaskJobContext, type TaskJobResult } from './jobs'
import { latestSpotifyJobs, refused } from './spotify-playlist-state'
import {
  appendSpotifyPlaylistTracks,
  appendStoredPlaylistTracks,
  storedSpotifyOccurrences,
  prepareSpotifyPlaylistWrite,
} from './spotify-playlist-additions'

const RequestSchema = z.object({
  playlistEntryKey: TrackPlaylistAdditionInputSchema.shape.playlistEntryKey,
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

/** Uses the same stored recording identity as playback; never searches Spotify. */
async function trackSpotifyReference(
  trackId: string,
  playlistEntryKey?: string,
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
    return { title: row.data.title, spotifyId: row.data.id }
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
  const spotifyId = SpotifyIdSchema.safeParse(track.spotify_track_id)
  if (!spotifyId.success)
    throw refused('Match this track to Spotify before adding it to a playlist.')
  return { title: track.title, spotifyId: spotifyId.data }
}

export async function prepareSpotifyTrackPlaylistAddition(
  userId: string | null,
  input: Record<string, unknown>,
) {
  const { trackId, playlistId, playlistEntryKey } = RequestSchema.parse(input)
  const target = await prepareSpotifyPlaylistWrite(userId, playlistId, 'track')
  const track = await trackSpotifyReference(trackId, playlistEntryKey)
  return {
    ...target,
    trackId,
    ...(playlistEntryKey && { playlistEntryKey }),
    groupKey:
      `spotify-add-track:${playlistId}:${trackId}` +
      (playlistEntryKey ? ':' + track.spotifyId : ''),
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
  const { playlistId, playlistEntryKey } =
    TrackPlaylistAdditionInputSchema.parse(input)
  const [target] = await db
    .select({ source: playlist.source })
    .from(playlist)
    .where(eq(playlist.id, playlistId))
  if (!target)
    throw new ServerError({ statusCode: 404, message: 'Playlist not found' })
  if (target.source !== 'spotify')
    throw refused('Only imported Spotify playlists accept tracks.')
  const track = await trackSpotifyReference(trackId, playlistEntryKey)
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
    const track = await trackSpotifyReference(
      options.trackId,
      options.playlistEntryKey,
    )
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
  const { playlistId, playlistEntryKey } =
    TrackPlaylistAdditionInputSchema.parse(input)
  const job = await createTaskJob(SPOTIFY_PLAYLIST_ADD_TRACK_TASK, userId, {
    taskOptions: {
      trackId,
      playlistId,
      ...(playlistEntryKey && { playlistEntryKey }),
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
