import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { getJobProgress } from '@repo/schemas/job'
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
import { observeCatalogOccurrence } from './catalog-discoveries'
import { activeSimilarMatchDecision } from './similar-match-decisions'
import { soundchartsPlaylistTrackId } from './soundcharts-playlist-track-identity'
import { createTaskJob, type TaskJobContext, type TaskJobResult } from './jobs'
import { latestSpotifyJobs, refused } from './spotify-playlist-state'
import {
  appendSpotifyPlaylistTracks,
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
      spotifyTrackId: options.spotifyTrackId,
      retry: Boolean(options.retryOf),
    })
    if (!result || !(await context.isActive())) return { outcome: 'stopped' }
    // A stale local copy cannot establish how many occurrences existed before
    // the original request. Presence alone cannot confirm a particular write.
    if (result.alreadyPresent)
      throw refused(
        'This track is on Spotify’s playlist. The previous addition could not be confirmed. Check the playlist before adding another copy.',
      )
    return {
      outcome: 'complete',
      message: `Added ${options.trackTitle} to ${options.playlistName}.`,
      options: {
        added: result.added,
        alreadyPresent: result.alreadyPresent,
        importJobId: null,
      },
      async persist(tx) {
        // Serialize only this playlist's local tail. A POST does not prove the
        // rest of our copy matches Spotify, so leave it due for reconciliation.
        const target = await tx.execute(sql`
          update playlist set snapshot_id = null, updated_at = now()
          where id = ${options.playlistId} and source = 'spotify'
            and spotify_id = ${options.spotifyPlaylistId}
          returning id`)
        if (!target.rows.length) return
        // Membership is unique, but the detail reads each occurrence in order,
        // including repeats and positions skipped during the last import.
        const addedAt = new Date().toISOString()
        const [tail] = z
          .array(
            z.object({
              version: z.string().nullable(),
              position: z.number().int(),
              inserted: z.boolean(),
            }),
          )
          .parse(
            (
              await tx.execute(sql`
          with latest as (
            select details->>'version' as version from catalog_observation
            where target_kind = 'playlist' and target_id = ${options.playlistId}
              and provider = 'spotify' and operation = 'playlist-contents'
              and details->'complete' = 'true'::jsonb
            order by observed_at desc, id desc limit 1
          ), tail as (
            select (select version from latest) as version,
              greatest((select max(position) from catalog_observation
                where subject_kind = 'playlist' and subject_id = ${options.playlistId}
                  and provider = 'spotify' and operation = 'playlist-contents'
                  and target_kind = 'track' and relationship_role = 'playlist_entry'
                  and details->>'version' = coalesce((select version from latest), 'local-append')),
                (select max(position) from playlist_item where playlist_id = ${options.playlistId}), 0) + 1 as position
            from library_track where media_item_id = ${options.trackId}
              and spotify_track_id = ${options.spotifyTrackId}
          ), inserted as (
            insert into playlist_item (playlist_id, media_item_id, position, added_at, admits_to_library)
            select ${options.playlistId}, ${options.trackId}, position, ${addedAt}, false from tail
            on conflict (playlist_id, media_item_id) do nothing returning 1
          )
          select version, position, exists(select 1 from inserted) as inserted from tail`)
            ).rows,
          )
        // Without a complete import, the first occurrence is already visible
        // through playlist_item. Only repeats need a separate observation.
        if (!tail || (!tail.version && tail.inserted)) return
        await observeCatalogOccurrence(
          tx,
          { kind: 'track', id: options.trackId },
          {
            provider: 'spotify',
            operation: 'playlist-contents',
            relationshipRole: 'playlist_entry',
            subjectKind: 'playlist',
            subjectId: options.playlistId,
            occurrenceKey: context.jobId,
            jobId: context.jobId,
            position: tail.position,
            details: {
              version: tail.version ?? 'local-append',
              addedAt,
              complete: false,
              appended: true,
            },
          },
        )
      },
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
