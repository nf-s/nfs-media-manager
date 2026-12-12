import { and, eq, inArray, isNull, lte, sql } from 'drizzle-orm'
import { nanoid } from 'nanoid'
import { z } from 'zod'
import { PendingTrackSchema } from '@repo/schemas/playlist-sync'
import { SPOTIFY_PLAYLIST_ITEM_LIMIT } from '@repo/schemas/tracks'
import { db } from '@/lib/db'
import { ServerError } from '@/lib/error'
import {
  SPOTIFY_PLAYLIST_ADD_LIMIT,
  SpotifyIdSchema,
  SpotifySnapshotSchema,
  spotifyPostJson,
  type SpotifyRequest,
} from '@/lib/spotify-api'
import { playlist, playlistPendingAddition as addition } from '@/schemas/db'
import { observeCatalogOccurrences } from './catalog-discoveries'
import { withoutJobRetryResponses } from './job-retry-responses'
import type { JobTransaction, TaskJobContext, TaskJobResult } from './jobs'
import { lockLibraryTrackWritesInTransaction } from './library-write-coordination'
import { storedSpotifyPlaylistEntries } from './playlist-members'
import { spotifyOperation, spotifyPlaylistChangeToken } from './spotify-oauth'
import {
  albumPositions,
  albumRecordings,
  albumTracks,
  notApplied,
  prepareSpotifyPlaylistWrite,
  storedRecordings,
} from './spotify-playlist-additions'
import {
  markPlaylistNotEditable,
  readSpotifyPlaylist,
} from './spotify-playlist-pages'
import { refused } from './spotify-playlist-state'
import { trackSpotifyReference } from './spotify-track-playlist-additions'

type Addition = typeof addition.$inferSelect
type Target = { spotifyId: string; userId: string }
type Send = { id: string; spotifyId: string }
const missingIdentity =
  'The Spotify recording is no longer linked to this track.'
const overLimit = 'The playlist would exceed the Spotify track limit.'

export async function hasPendingAdditions(
  reader: Pick<typeof db, 'select'>,
  spotifyId: string,
) {
  const [row] = await reader
    .select({ id: addition.id })
    .from(playlist)
    .innerJoin(addition, eq(addition.playlistId, playlist.id))
    .where(
      and(eq(playlist.spotifyId, spotifyId), eq(addition.state, 'pending')),
    )
    .limit(1)
  return !!row
}

function waiting(playlistId: string, through?: number) {
  return db
    .select()
    .from(addition)
    .where(
      and(
        eq(addition.playlistId, playlistId),
        eq(addition.state, 'pending'),
        through === undefined ? undefined : lte(addition.sequence, through),
      ),
    )
    .orderBy(addition.sequence, addition.albumPosition)
}

// Replacing the placeholder under the catalogue lock makes Undo atomic.
// All children retain the album's sequence, ahead of any later additions.
async function expandAlbum(
  context: TaskJobContext,
  request: SpotifyRequest,
  token: string,
  row: Addition,
) {
  const spotifyAlbumId = SpotifyIdSchema.parse(row.spotifyAlbumId)
  const album = row.albumMediaItemId
    ? await albumPositions(row.albumMediaItemId, spotifyAlbumId)
    : { positions: [], listed: false }
  const { ids, read } = await albumTracks(
    request,
    token,
    { spotifyAlbumId },
    album,
  )
  const recordings = await storedRecordings(
    ids,
    album.positions,
    albumRecordings(album.positions, album.listed, read),
  )
  await context.checkpoint(async (tx) => {
    await lockLibraryTrackWritesInTransaction(tx, 'playlist-addition')
    const eligible = and(
      eq(addition.id, row.id),
      eq(addition.state, 'pending'),
      isNull(addition.spotifyTrackId),
    )
    if (!ids.length) {
      await tx
        .update(addition)
        .set({
          state: 'not-sent',
          error: 'The album has no available Spotify tracks.',
        })
        .where(eligible)
      return
    }
    const [removed] = await tx
      .delete(addition)
      .where(eligible)
      .returning({ id: addition.id })
    if (!removed) return
    const tracks = ids.map((id, index) => ({
      id: index === 0 ? row.id : nanoid(),
      spotify_id: id,
      recording: recordings.get(id) ?? null,
      position: index + 1,
    }))
    await tx.execute(sql`
      with tracks as (
        select *, row_number() over (partition by recording order by position) as copy
        from jsonb_to_recordset(${JSON.stringify(tracks)}::jsonb)
          as track(id text, spotify_id text, recording text, position int)
      ), inserted as (
        insert into playlist_item (playlist_id, media_item_id, position, added_at, admits_to_library)
        select ${row.playlistId}, recording, position + coalesce((select max(position)
          from playlist_item where playlist_id = ${row.playlistId}), 0), ${row.addedAt.toISOString()}, false
        from tracks where recording is not null and copy = 1
        on conflict (playlist_id, media_item_id) do nothing returning media_item_id
      )
      insert into playlist_pending_addition (id, playlist_id, sequence, album_position,
        media_item_id, spotify_track_id, album_media_item_id, spotify_album_id,
        batch_id, duplicates, membership_created, added_by_user_id, added_at)
      overriding system value
      select id, ${row.playlistId}, ${row.sequence}, position, recording, spotify_id,
        ${row.albumMediaItemId}, ${spotifyAlbumId}, ${row.batchId}, ${row.duplicates},
        copy = 1 and exists (select from inserted where media_item_id = recording),
        ${row.addedByUserId}, ${row.addedAt.toISOString()} from tracks`)
  })
}

async function identityMatches(row: Addition, spotifyId: string) {
  if (row.trackSelection !== null) {
    const track = PendingTrackSchema.parse(row.trackSelection)
    try {
      const current = await trackSpotifyReference(track.trackId, {
        playlistEntryKey: track.playlistEntryKey,
        playingSpotifyTrackId: track.spotifyTrackId,
        similar: track.similar,
      })
      return current.spotifyId === spotifyId
    } catch (error) {
      if (
        error instanceof ServerError &&
        [404, 422].includes(error.response.statusCode)
      )
        return false
      throw error
    }
  }
  // An expanded album was resolved from Spotify itself. A stored album
  // position can carry an edition-specific ID different from the recording.
  if (row.albumPosition > 0) return true
  if (row.albumMediaItemId && row.spotifyAlbumId) {
    const { positions } = await albumPositions(
      row.albumMediaItemId,
      row.spotifyAlbumId,
    )
    return positions.some(
      (position) =>
        position.id === row.mediaItemId &&
        position.spotifyTrackId === spotifyId,
    )
  }
  return false
}

async function currentCopy(playlistId: string) {
  const rows = z
    .array(
      z.object({
        media_item_id: z.string(),
        spotify_id: z.string().nullable(),
      }),
    )
    .parse(
      (
        await db.execute(sql`
    select entry.media_item_id, lt.spotify_track_id as spotify_id
    from (${storedSpotifyPlaylistEntries(playlistId)}) entry
    left join library_track lt on lt.media_item_id = entry.media_item_id
    where entry.pending_state is null`)
      ).rows,
    )
  const recordings = new Set<string>()
  const counts = new Map<string, number>()
  for (const row of rows) {
    recordings.add(row.media_item_id)
    if (row.spotify_id)
      counts.set(row.spotify_id, (counts.get(row.spotify_id) ?? 0) + 1)
  }
  return { recordings, counts }
}

// Only imported copies settle an ambiguous request. Planned tracks also
// count for Skip duplicates, but Undo can still remove them before a POST.
async function planExport(
  context: TaskJobContext,
  playlistId: string,
  total: number,
  rows: Addition[],
) {
  const { recordings, counts } = await currentCopy(playlistId)
  const held = new Set(counts.keys())
  const send: Send[] = []
  const recovered: string[] = []
  const duplicates: string[] = []
  const invalid: string[] = []
  const full: string[] = []
  for (const row of rows) {
    const spotifyId = SpotifyIdSchema.parse(row.spotifyTrackId)
    if (
      row.attemptedAt &&
      row.heldBefore !== null &&
      (counts.get(spotifyId) ?? 0) > row.heldBefore
    ) {
      recovered.push(row.id)
      continue
    }
    if (
      row.duplicates === 'skip' &&
      (held.has(spotifyId) ||
        (row.mediaItemId && recordings.has(row.mediaItemId)))
    ) {
      duplicates.push(row.id)
    } else if (total + send.length >= SPOTIFY_PLAYLIST_ITEM_LIMIT) {
      full.push(row.id)
    } else if (!(await identityMatches(row, spotifyId))) {
      invalid.push(row.id)
    } else {
      send.push({ id: row.id, spotifyId })
      held.add(spotifyId)
      if (row.mediaItemId) recordings.add(row.mediaItemId)
    }
  }
  await context.checkpoint(async (tx) => {
    const matches = (ids: string[]) =>
      and(inArray(addition.id, ids), eq(addition.state, 'pending'))
    if (recovered.length)
      await tx
        .update(addition)
        .set({
          state: 'sent',
          sentJobId: addition.attemptJobId,
          sentAt: addition.attemptedAt,
          error: null,
        })
        .where(matches(recovered))
    if (duplicates.length)
      await tx
        .update(addition)
        .set({
          state: 'skipped',
          error: 'Already in the playlist.',
        })
        .where(matches(duplicates))
    if (full.length)
      await tx
        .update(addition)
        .set({ state: 'not-sent', error: overLimit })
        .where(matches(full))
    if (invalid.length)
      await tx
        .update(addition)
        .set({ state: 'not-sent', error: missingIdentity })
        .where(matches(invalid))
  })
  return { planned: send, counts }
}

async function claimBatch(
  context: TaskJobContext,
  playlistId: string,
  target: Target,
  batch: Send[],
  counts: ReadonlyMap<string, number>,
) {
  return context.checkpoint(async (tx) => {
    const [stored] = await tx
      .select({ editable: playlist.spotifyEditable })
      .from(playlist)
      .where(
        and(
          eq(playlist.id, playlistId),
          eq(playlist.spotifyId, target.spotifyId),
          eq(playlist.source, 'spotify'),
        ),
      )
      .for('update')
    if (!stored?.editable) {
      await markPlaylistNotEditable(target.spotifyId, tx)
      return []
    }
    // Undo takes the same playlist lock. Number only the remaining copies
    // of each track, starting after imported and already accepted copies.
    const candidates = batch.map(({ id, spotifyId }) => ({
      id,
      copies: counts.get(spotifyId) ?? 0,
    }))
    const claimed = await tx.execute(sql`
      with eligible as (
        select p.id, b.copies + row_number() over (
          partition by p.spotify_track_id order by p.sequence, p.album_position
        ) - 1 as held_before
        from jsonb_to_recordset(${JSON.stringify(candidates)}::jsonb) b(id text, copies int)
        join playlist_pending_addition p on p.id = b.id
        where p.playlist_id = ${playlistId} and p.state = 'pending'
          and p.added_by_user_id = ${target.userId}
      )
      update playlist_pending_addition a set attempted_at = now(),
        attempt_job_id = ${context.jobId}, held_before = eligible.held_before, error = null
      from eligible where a.id = eligible.id
      returning a.id`)
    const ids = new Set(
      z
        .array(z.object({ id: z.string() }))
        .parse(claimed.rows)
        .map((row) => row.id),
    )
    return batch.filter((row) => ids.has(row.id))
  })
}

// A successful request is durable even if the next request fails or the
// job is cancelled during the POST. The snapshot stays empty until confirmed.
async function saveSent(
  tx: JobTransaction,
  jobId: string,
  playlistId: string,
  batch: Send[],
  start: number,
) {
  await lockLibraryTrackWritesInTransaction(tx, 'playlist-addition')
  const now = new Date()
  await tx
    .update(playlist)
    .set({ snapshotId: null, updatedAt: now })
    .where(eq(playlist.id, playlistId))
  const rows = await tx
    .update(addition)
    .set({ state: 'sent', sentJobId: jobId, sentAt: now })
    .where(
      and(
        eq(addition.attemptJobId, jobId),
        inArray(
          addition.id,
          batch.map((item) => item.id),
        ),
      ),
    )
    .returning({
      id: addition.id,
      mediaItemId: addition.mediaItemId,
      created: addition.membershipCreated,
    })
  const [latest] = z.array(z.object({ version: z.string().nullable() })).parse(
    (
      await tx.execute(sql`
    select details->>'version' as version from catalog_observation
    where target_kind = 'playlist' and target_id = ${playlistId} and provider = 'spotify'
      and operation = 'playlist-contents' and details->'complete' = 'true'::jsonb
    order by observed_at desc, id desc limit 1`)
    ).rows,
  )
  const byId = new Map(rows.map((row) => [row.id, row]))
  const entries = batch.flatMap(({ id, spotifyId }, index) => {
    const row = byId.get(id)
    if (!row?.mediaItemId || (!latest?.version && row.created)) return []
    return [
      {
        target: { kind: 'track', id: row.mediaItemId },
        origin: {
          provider: 'spotify',
          operation: 'playlist-contents',
          relationshipRole: 'playlist_entry',
          subjectKind: 'playlist',
          subjectId: playlistId,
          occurrenceKey: id,
          jobId,
          position: start + index + 1,
          details: {
            version: latest?.version ?? 'local-append',
            addedAt: now.toISOString(),
            spotifyId,
            complete: false,
            appended: true,
          },
        },
      },
    ]
  })
  await observeCatalogOccurrences(tx, entries)
  return (
    rows.length === batch.length &&
    rows.every((row) => row.mediaItemId !== null)
  )
}

export async function exportSpotifyPlaylistAdditions(
  context: TaskJobContext,
  target: Target,
  total: number,
  snapshotId: string | null,
): Promise<TaskJobResult> {
  const [stored] = await db
    .select({ id: playlist.id, snapshotId: playlist.snapshotId })
    .from(playlist)
    .where(eq(playlist.spotifyId, target.spotifyId))
  if (!stored || stored.snapshotId !== snapshotId)
    throw refused('The playlist changed before export.')
  const playlistId = stored.id
  let rows = await waiting(playlistId)
  if (rows.some((row) => row.addedByUserId !== target.userId))
    throw refused('Sync this playlist with the account that added the tracks.')
  await prepareSpotifyPlaylistWrite(target.userId, playlistId, 'track')
  return withoutJobRetryResponses(() =>
    spotifyOperation<TaskJobResult>(
      async (request) => {
        const token = await spotifyPlaylistChangeToken(target.userId, request)
        const albums = rows.filter((row) => row.spotifyTrackId === null)
        if (albums.length) {
          const through = rows.at(-1)?.sequence
          for (const album of albums) {
            await context.assertActive()
            await expandAlbum(context, request, token, album)
          }
          rows = await waiting(playlistId, through)
        }
        const { planned, counts } = await planExport(
          context,
          playlistId,
          total,
          rows,
        )
        let sent = 0
        let complete = true
        let lastSnapshot: string | undefined
        for (let i = 0; i < planned.length; i += SPOTIFY_PLAYLIST_ADD_LIMIT) {
          if (!(await context.isActive())) return { outcome: 'stopped' }
          await context.activity('Adding playlist tracks', {
            done: sent,
            total: planned.length,
            unit: 'tracks',
          })
          const batch = await claimBatch(
            context,
            playlistId,
            target,
            planned.slice(i, i + SPOTIFY_PLAYLIST_ADD_LIMIT),
            counts,
          )
          if (!batch.length) continue
          try {
            const response = SpotifySnapshotSchema.parse(
              await spotifyPostJson(
                request,
                token,
                `playlists/${target.spotifyId}/items`,
                {
                  uris: batch.map((row) => `spotify:track:${row.spotifyId}`),
                },
              ),
            )
            lastSnapshot = response.snapshot_id
          } catch (error) {
            if (notApplied(error))
              await db
                .update(addition)
                .set({
                  attemptJobId: null,
                  attemptedAt: null,
                  heldBefore: null,
                  error: 'Spotify did not accept the request.',
                })
                .where(
                  and(
                    eq(addition.attemptJobId, context.jobId),
                    eq(addition.state, 'pending'),
                  ),
                )
            throw error
          }
          const saved = await db.transaction((tx) =>
            saveSent(tx, context.jobId, playlistId, batch, total + sent),
          )
          for (const { spotifyId } of batch)
            counts.set(spotifyId, (counts.get(spotifyId) ?? 0) + 1)
          complete = complete && saved
          sent += batch.length
        }
        if (sent) {
          await context.assertActive()
          const confirmed = await readSpotifyPlaylist(
            request,
            token,
            target.spotifyId,
          )
          if (!confirmed.readable) {
            await context.checkpoint((tx) =>
              markPlaylistNotEditable(target.spotifyId, tx),
            )
            throw refused('The account can no longer read this playlist.')
          }
          if (
            complete &&
            confirmed.total === total + sent &&
            confirmed.snapshotId === lastSnapshot
          ) {
            await context.checkpoint(async (tx) => {
              await tx
                .update(playlist)
                .set({
                  snapshotId: confirmed.snapshotId,
                  checkedAt: new Date(),
                })
                .where(
                  and(eq(playlist.id, playlistId), isNull(playlist.snapshotId)),
                )
            })
          }
        }
        return {
          outcome: 'complete',
          message: `Synced playlist. Sent ${sent} tracks.`,
          options: { exportedTracks: sent },
        }
      },
      context.jobId,
      context.assertActive,
      { continueCapture: true },
    ),
  )
}
