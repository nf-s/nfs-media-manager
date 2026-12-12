import { eq, sql, type SQL } from 'drizzle-orm'
import { nanoid } from 'nanoid'
import { z } from 'zod'
import {
  PendingAdditionCheckSchema,
  PendingAdditionInputSchema,
  PendingAdditionResultSchema,
  PendingAdditionSelectionSchema,
  PendingAdditionsSchema,
  PendingAdditionUndoSchema,
  PlaylistDuplicatePolicySchema,
  type PendingAdditionCheck,
  type PendingAdditionInput,
  type PendingAdditionResult,
  type PendingAdditionSelection,
  type PendingAdditionState,
  type PendingTrack,
  type PlaylistDuplicatePolicy,
} from '@repo/schemas/playlist-sync'
import {
  PlaylistEntryCheckSchema,
  SPOTIFY_PLAYLIST_ADD_ALBUM_TASK,
  SPOTIFY_PLAYLIST_ITEM_LIMIT,
  type PlaylistDuplicates,
} from '@repo/schemas/tracks'
import {
  SPOTIFY_PLAYLIST_ADD_TRACK_TASK,
  TrackPlaylistAdditionInputSchema,
} from '@repo/schemas/track-playlist-additions'
import { db } from '@/lib/db'
import { ServerError } from '@/lib/error'
import { playlist } from '@/schemas/db'
import { lockInteractiveCatalogWrites } from './catalog-write-lock'
import { getPlaylistSummary } from './playlist-directory'
import { storedSpotifyPlaylistEntries } from './playlist-members'
import {
  albumPositions,
  albumSpotifyReference,
  prepareSpotifyPlaylistWrite,
  storedAlbumPresence,
} from './spotify-playlist-additions'
import { refused } from './spotify-playlist-state'
import {
  resolvedAdditionTrackIds,
  trackSpotifyReference,
} from './spotify-track-playlist-additions'

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0]

/** A row an addition writes, in the order added. */
type Candidate = {
  trackSelection?: PendingTrack
  mediaItemId: string | null
  spotifyTrackId: string | null
  albumMediaItemId: string | null
  spotifyAlbumId: string | null
  title: string
  creator: string | null
  held: boolean
}

/** What an addition would write, and how much of it the copy holds. */
type Plan = {
  /** The rows to write, held ones included. */
  rows: Candidate[]
  /** Null for an album whose track list is not stored. */
  total: number | null
  /** The held tracks, in addition order. */
  held: Candidate[]
}

const notFound = () =>
  new ServerError({ statusCode: 404, message: 'Playlist not found' })

const HeldRowsSchema = z.array(
  z.object({
    media_item_id: z.string().nullable(),
    spotify_track_id: z.string().nullable(),
    spotify_album_id: z.string().nullable(),
    album_media_item_id: z.string().nullable(),
  }),
)

/**
 * SYNC-06: waiting additions the stored copy does not list: tracks with no
 * library recording and albums not yet listed. Waiting additions with a
 * recording are entries of the copy already.
 */
async function waitingUnlisted(playlistId: string) {
  return HeldRowsSchema.parse(
    (
      await db.execute(sql`
        select media_item_id, spotify_track_id, spotify_album_id, album_media_item_id
        from playlist_pending_addition
        where playlist_id = ${playlistId} and state in ('pending', 'not-sent')`)
    ).rows,
  )
}

/**
 * SYNC-06: the tracks the stored copy holds, by recording or by Spotify
 * track, including additions waiting to be sent.
 */
async function storedTrackPresence(
  playlistId: string,
  ids: string[],
  spotifyIds: string[],
) {
  const rows = z
    .array(
      z.object({
        media_item_id: z.string().nullable(),
        spotify_track_id: z.string().nullable(),
      }),
    )
    .parse(
      (
        await db.execute(sql`
          select distinct entry.media_item_id, entry.spotify_track_id
          from (${storedSpotifyPlaylistEntries(playlistId)}) entry
          where entry.media_item_id = any(${sql.param(ids)}::text[])
            or entry.spotify_track_id = any(${sql.param(spotifyIds)}::text[])`)
      ).rows,
    )
  const waiting = await waitingUnlisted(playlistId)
  return {
    items: new Set(rows.flatMap((row) => row.media_item_id ?? [])),
    spotify: new Set(
      [...rows, ...waiting].flatMap((row) => row.spotify_track_id ?? []),
    ),
    albums: waiting,
  }
}

/** SYNC-05: one row per track, in the order given. */
async function planTracks(
  playlistId: string,
  tracks: PendingTrack[],
): Promise<Plan> {
  const resolved = []
  for (const track of tracks) {
    const reference = await trackSpotifyReference(track.trackId, {
      playlistEntryKey: track.playlistEntryKey,
      playingSpotifyTrackId: track.spotifyTrackId,
      similar: track.similar,
    })
    const recordings = await resolvedAdditionTrackIds(track.trackId, [
      reference.spotifyId,
    ])
    resolved.push({
      trackSelection: track,
      mediaItemId: recordings.get(reference.spotifyId) ?? null,
      spotifyTrackId: reference.spotifyId,
      title: reference.title,
    })
  }
  const presence = await storedTrackPresence(
    playlistId,
    resolved.flatMap((track) => track.mediaItemId ?? []),
    resolved.map((track) => track.spotifyTrackId),
  )
  const creators = await trackCreators(
    resolved.flatMap((track) => track.mediaItemId ?? []),
  )
  const rows = resolved.map((track) => ({
    ...track,
    albumMediaItemId: null,
    spotifyAlbumId: null,
    creator: track.mediaItemId
      ? (creators.get(track.mediaItemId) ?? null)
      : null,
    held:
      (track.mediaItemId !== null && presence.items.has(track.mediaItemId)) ||
      presence.spotify.has(track.spotifyTrackId),
  }))
  return { rows, total: rows.length, held: rows.filter((row) => row.held) }
}

async function trackCreators(ids: string[]) {
  if (!ids.length) return new Map<string, string | null>()
  const rows = z
    .array(z.object({ id: z.string(), creator: z.string().nullable() }))
    .parse(
      (
        await db.execute(sql`
          select ids.id,
            (select string_agg(a.name, ', ' order by c.billing_order, a.name)
              from media_credit c join artist a on a.id = c.artist_id
              where c.media_item_id = ids.id and c.role = 'artist') as creator
          from unnest(${sql.param(ids)}::text[]) as ids(id)`)
      ).rows,
    )
  return new Map(rows.map((row) => [row.id, row.creator]))
}

/**
 * SYNC-05: an album whose stored track list has a Spotify ID for every track
 * is one row per track. Otherwise it is one row for the album, which the
 * sync lists and expands.
 */
async function planAlbum(playlistId: string, albumId: string): Promise<Plan> {
  const reference = await albumSpotifyReference(albumId)
  const { positions, listed } = await albumPositions(
    albumId,
    reference.spotifyId,
  )
  const held = await storedAlbumPresence(playlistId, positions)
  const waiting = await waitingUnlisted(playlistId)
  const waitingSpotify = new Set(
    waiting.flatMap((row) => row.spotify_track_id ?? []),
  )
  // A waiting addition of the same album, not yet listed, holds all of it.
  const albumWaiting = waiting.some(
    (row) =>
      row.spotify_track_id === null &&
      (row.album_media_item_id === albumId ||
        row.spotify_album_id === reference.spotifyId),
  )
  const isHeld = (position: (typeof positions)[number]) =>
    albumWaiting ||
    held.has(position.id) ||
    (position.spotifyTrackId !== null &&
      waitingSpotify.has(position.spotifyTrackId))
  const album = {
    albumMediaItemId: albumId,
    spotifyAlbumId: reference.spotifyId,
  }
  if (
    listed &&
    positions.length > 0 &&
    positions.every((position) => position.spotifyTrackId !== null)
  ) {
    const rows = positions.map((position) => ({
      ...album,
      mediaItemId: position.id,
      spotifyTrackId: position.spotifyTrackId,
      title: position.title,
      creator: position.creator,
      held: isHeld(position),
    }))
    return { rows, total: rows.length, held: rows.filter((row) => row.held) }
  }
  // Without the list, the recordings linked to the album stand for it in
  // the check until the sync can list it.
  const albumRow = {
    ...album,
    mediaItemId: null,
    spotifyTrackId: null,
    title: reference.title,
    creator: null,
    held: albumWaiting,
  }
  return {
    rows: [albumRow],
    total: listed ? positions.length : null,
    held: albumWaiting
      ? [albumRow]
      : positions.filter(isHeld).map((position) => ({
          ...album,
          mediaItemId: position.id,
          spotifyTrackId: position.spotifyTrackId,
          title: position.title,
          creator: position.creator,
          held: true,
        })),
  }
}

function planSelection(
  playlistId: string,
  selection: PendingAdditionSelection,
) {
  return 'albumId' in selection
    ? planAlbum(playlistId, selection.albumId)
    : planTracks(playlistId, selection.tracks)
}

function checkOf(plan: Plan): PendingAdditionCheck {
  return PendingAdditionCheckSchema.parse({
    total: plan.total,
    present: plan.held.length,
    sample: plan.held.slice(0, 5).map((row) => ({
      id: row.mediaItemId ?? row.spotifyTrackId ?? row.albumMediaItemId,
      title: row.title,
      creator: row.creator,
    })),
  })
}

/**
 * SYNC-07: how much of an addition the stored copy holds, with the first
 * five held tracks. Adds nothing and reads nothing from Spotify.
 */
export async function checkPendingAddition(
  playlistId: string,
  selection: PendingAdditionSelection,
): Promise<PendingAdditionCheck> {
  const parsed = PendingAdditionSelectionSchema.parse(selection)
  const [target] = await db
    .select({ source: playlist.source })
    .from(playlist)
    .where(eq(playlist.id, playlistId))
  if (!target) throw notFound()
  if (target.source !== 'spotify')
    throw refused(
      `Only imported Spotify playlists accept ${'albumId' in parsed ? 'albums' : 'tracks'}.`,
    )
  return checkOf(await planSelection(playlistId, parsed))
}

export async function checkSpotifyTrackPlaylistAddition(
  trackId: string,
  input: Record<string, unknown>,
) {
  const { playlistId, playlistEntryKey, spotifyTrackId, similar } =
    TrackPlaylistAdditionInputSchema.parse(input)
  return PlaylistEntryCheckSchema.parse(
    await checkPendingAddition(playlistId, {
      tracks: [{ trackId, playlistEntryKey, spotifyTrackId, similar }],
    }),
  )
}

const LockRowsSchema = z.array(
  z.object({
    source: z.string().nullable(),
    spotify_id: z.string().nullable(),
    spotify_editable: z.boolean(),
    duplicate_policy: z.string(),
    legacy_write: z.boolean(),
  }),
)

/**
 * Waits in the interactive catalogue write queue, as other writes made from
 * the app do, so an addition never interleaves with an import's publish; then
 * locks the playlist row.
 */
async function lockTarget(tx: Transaction, playlistId: string) {
  await lockInteractiveCatalogWrites(tx, { writer: 'playlist-addition' })
  const [row] = LockRowsSchema.parse(
    (
      await tx.execute(sql`
        select source, spotify_id, spotify_editable, duplicate_policy,
          exists (
            select 1 from scrape_job j
            where j.provider = 'spotify' and j.status in ('queued', 'running')
              and j.options->>'task' in (${SPOTIFY_PLAYLIST_ADD_TRACK_TASK}, ${SPOTIFY_PLAYLIST_ADD_ALBUM_TASK})
              and j.options->>'playlistId' = ${playlistId}
          ) as legacy_write
        from playlist where id = ${playlistId} for update`)
    ).rows,
  )
  if (!row) throw notFound()
  return row
}

const CountRowsSchema = z.array(z.object({ count: z.coerce.number() }))

/**
 * SYNC-09: stored entries plus waiting additions. Additions that will not be
 * sent do not count; an album not yet listed counts as one.
 */
async function playlistLength(tx: Transaction, playlistId: string) {
  const [row] = CountRowsSchema.parse(
    (
      await tx.execute(sql`
        select
          (select count(*) from (${storedSpotifyPlaylistEntries(playlistId)}) entry
            where entry.pending_state is distinct from 'not-sent')
          + (select count(*) from playlist_pending_addition
            where playlist_id = ${playlistId} and state = 'pending'
              and media_item_id is null) as count`)
    ).rows,
  )
  return row?.count ?? 0
}

const TailRowsSchema = z.array(z.object({ position: z.coerce.number() }))

/** The next position after the stored copy, as `appendStoredPlaylistTracks` finds it. */
async function storedTail(tx: Transaction, playlistId: string) {
  const [row] = TailRowsSchema.parse(
    (
      await tx.execute(sql`
        with latest as (
          select details->>'version' as version from catalog_observation
          where target_kind = 'playlist' and target_id = ${playlistId}
            and provider = 'spotify' and operation = 'playlist-contents'
            and details->'complete' = 'true'::jsonb
          order by observed_at desc, id desc limit 1
        )
        select greatest((select max(position) from catalog_observation
            where subject_kind = 'playlist' and subject_id = ${playlistId}
              and provider = 'spotify' and operation = 'playlist-contents'
              and target_kind = 'track' and relationship_role = 'playlist_entry'
              and details->>'version' = coalesce((select version from latest), 'local-append')),
          (select max(position) from playlist_item where playlist_id = ${playlistId}),
          0) + 1 as position`)
    ).rows,
  )
  return row?.position ?? 1
}

const SequenceRowsSchema = z.array(z.object({ sequence: z.coerce.number() }))

/** The latest addition to the playlist so far. */
async function lastSequence(playlistId: string) {
  const [row] = SequenceRowsSchema.parse(
    (
      await db.execute(sql`
        select coalesce(max(sequence), 0) as sequence
        from playlist_pending_addition where playlist_id = ${playlistId}`)
    ).rows,
  )
  return row?.sequence ?? 0
}

/**
 * The plan was read before the lock: additions written since then hold
 * what they added.
 */
async function heldSince(
  tx: Transaction,
  playlistId: string,
  plan: Plan,
  since: number,
) {
  const rows = HeldRowsSchema.parse(
    (
      await tx.execute(sql`
        select media_item_id, spotify_track_id, spotify_album_id, album_media_item_id
        from playlist_pending_addition
        where playlist_id = ${playlistId} and sequence > ${since}
          and state in ('pending', 'not-sent')`)
    ).rows,
  )
  if (!rows.length) return plan
  const holds = (row: Candidate) =>
    rows.some((added) =>
      row.spotifyTrackId === null
        ? added.spotify_track_id === null &&
          (added.album_media_item_id === row.albumMediaItemId ||
            added.spotify_album_id === row.spotifyAlbumId)
        : (row.mediaItemId !== null &&
            added.media_item_id === row.mediaItemId) ||
          added.spotify_track_id === row.spotifyTrackId,
    )
  const update = (row: Candidate) => ({ ...row, held: row.held || holds(row) })
  const rowsNow = plan.rows.map(update)
  const [first] = rowsNow
  // An unlisted album is held as a whole; otherwise its linked recordings
  // stand as the evidence.
  if (rowsNow.length === 1 && first && first.spotifyTrackId === null)
    return { ...plan, rows: rowsNow, held: first.held ? [first] : plan.held }
  return { ...plan, rows: rowsNow, held: rowsNow.filter((row) => row.held) }
}

/** Repeats of a track within one addition are held by its first copy. */
function heldInAddition(rows: Candidate[]) {
  const seen = new Set<string>()
  return rows.map((row) => {
    const keys = [row.mediaItemId, row.spotifyTrackId].flatMap(
      (key) => key ?? [],
    )
    const repeat = keys.some((key) => seen.has(key))
    keys.forEach((key) => seen.add(key))
    return row.held || repeat
  })
}

/**
 * SYNC-05: adds tracks or an album to an imported Spotify playlist as
 * pending additions. Nothing is sent to Spotify and no job is created: the
 * playlist's sync sends them. Each track with a library recording is in the
 * stored copy at once, after its last entry; `snapshot_id` is not changed.
 *
 * Without `duplicates` the playlist's setting applies. With Ask each time and
 * no choice, an addition the copy partly holds returns the check instead.
 */
export async function addPendingAdditions(
  userId: string | null,
  playlistId: string,
  input: PendingAdditionInput,
): Promise<PendingAdditionResult> {
  const parsed = PendingAdditionInputSchema.parse(input)
  const target = await prepareSpotifyPlaylistWrite(
    userId,
    playlistId,
    'albumId' in parsed ? 'album' : 'track',
  )
  // The copy is read before the lock, which a transaction must not hold
  // while it waits for another connection; additions written in between
  // are applied under the lock.
  const since = await lastSequence(playlistId)
  const planned = await planSelection(playlistId, parsed)
  return db.transaction(async (tx) => {
    const locked = await lockTarget(tx, playlistId)
    if (
      locked.source !== 'spotify' ||
      locked.spotify_id !== target.spotifyPlaylistId ||
      !locked.spotify_editable
    )
      throw refused('The playlist no longer accepts additions.')
    if (locked.legacy_write)
      throw refused(
        'An earlier addition job is still active. Check the playlist after it finishes.',
      )
    const plan = await heldSince(tx, playlistId, planned, since)
    const policy = PlaylistDuplicatePolicySchema.catch('skip').parse(
      locked.duplicate_policy,
    )
    const check = checkOf(plan)
    const choice: PlaylistDuplicates | null =
      parsed.duplicates ??
      (policy !== 'ask' ? policy : check.present > 0 ? null : 'skip')
    if (choice === null)
      return PendingAdditionResultSchema.parse({ outcome: 'ask', check })
    const held = heldInAddition(plan.rows)
    const adding = plan.rows.filter(
      (_, index) => choice === 'again' || !held[index],
    )
    const heldCount = held.filter(Boolean).length
    const current = await playlistLength(tx, playlistId)
    if (current + adding.length > SPOTIFY_PLAYLIST_ITEM_LIMIT)
      throw refused(
        `Spotify playlists hold at most ${SPOTIFY_PLAYLIST_ITEM_LIMIT.toLocaleString('en')} tracks. This playlist holds ${current.toLocaleString('en')} with its waiting additions.`,
      )
    const batchId = nanoid()
    const tail = await storedTail(tx, playlistId)
    for (const [index, row] of adding.entries()) {
      const membership = row.mediaItemId
        ? await tx.execute(sql`
              insert into playlist_item (playlist_id, media_item_id, position, added_at, admits_to_library)
              values (${playlistId}, ${row.mediaItemId}, ${tail + index}, now(), false)
              on conflict (playlist_id, media_item_id) do nothing returning 1`)
        : null
      await tx.execute(sql`
          insert into playlist_pending_addition (id, playlist_id, media_item_id,
            spotify_track_id, album_media_item_id, spotify_album_id, batch_id,
            duplicates, membership_created, added_by_user_id, track_selection)
          values (${nanoid()}, ${playlistId}, ${row.mediaItemId},
            ${row.spotifyTrackId}, ${row.albumMediaItemId}, ${row.spotifyAlbumId},
            ${batchId}, ${choice}, ${(membership?.rows.length ?? 0) > 0},
            ${target.userId}, ${row.trackSelection ? JSON.stringify(row.trackSelection) : null}::jsonb)`)
    }
    return PendingAdditionResultSchema.parse({
      outcome: 'added',
      added: adding.length,
      ...(plan.rows[0]?.spotifyTrackId === null && { unlistedAlbum: true }),
      skipped: choice === 'skip' ? heldCount : 0,
      repeated: choice === 'again' ? heldCount : 0,
      batchId,
    })
  })
}

const RemovedRowsSchema = z.array(
  z.object({
    media_item_id: z.string().nullable(),
    membership_created: z.boolean(),
  }),
)

/**
 * SYNC-08: deletes waiting rows that no sync has sent or attempted, and the
 * membership rows they created when nothing else holds the track in the
 * playlist.
 */
async function removeWaiting(
  playlistId: string,
  rows: SQL,
): Promise<z.infer<typeof PendingAdditionUndoSchema>> {
  return db.transaction(async (tx) => {
    await lockTarget(tx, playlistId)
    const [matched] = CountRowsSchema.parse(
      (
        await tx.execute(sql`
          select count(*) as count from playlist_pending_addition
          where playlist_id = ${playlistId} and ${rows}`)
      ).rows,
    )
    const removed = RemovedRowsSchema.parse(
      (
        await tx.execute(sql`
          delete from playlist_pending_addition
          where playlist_id = ${playlistId} and ${rows}
            and state in ('pending', 'not-sent')
            and attempt_job_id is null and attempted_at is null
          returning media_item_id, membership_created`)
      ).rows,
    )
    const created = [
      ...new Set(
        removed.flatMap((row) =>
          row.membership_created && row.media_item_id
            ? [row.media_item_id]
            : [],
        ),
      ),
    ]
    // Another addition of the same track takes over the membership, so its
    // own Undo removes it.
    if (created.length)
      await tx.execute(sql`
        update playlist_pending_addition set membership_created = true
        where id in (
          select distinct on (media_item_id) id from playlist_pending_addition
          where playlist_id = ${playlistId}
            and media_item_id = any(${sql.param(created)}::text[])
            and state in ('pending', 'not-sent')
          order by media_item_id, sequence, album_position)`)
    if (created.length)
      await tx.execute(sql`
        with latest as (
          select details->>'version' as version from catalog_observation
          where target_kind = 'playlist' and target_id = ${playlistId}
            and provider = 'spotify' and operation = 'playlist-contents'
            and details->'complete' = 'true'::jsonb
          order by observed_at desc, id desc limit 1
        )
        delete from playlist_item member
        where member.playlist_id = ${playlistId}
          and member.media_item_id = any(${sql.param(created)}::text[])
          and not exists (select 1 from playlist_pending_addition other
            where other.playlist_id = member.playlist_id
              and other.media_item_id = member.media_item_id
              and other.state in ('pending', 'not-sent'))
          and not exists (select 1 from catalog_observation o
            where o.subject_kind = 'playlist' and o.subject_id = member.playlist_id
              and o.provider = 'spotify' and o.operation = 'playlist-contents'
              and o.target_kind = 'track' and o.relationship_role = 'playlist_entry'
              and coalesce(o.media_item_id, o.target_id) = member.media_item_id
              and o.details->>'version' = coalesce((select version from latest), 'local-append'))`)
    return PendingAdditionUndoSchema.parse({
      removed: removed.length,
      kept: (matched?.count ?? 0) - removed.length,
    })
  })
}

/** SYNC-08: Undo of one addition. Rows already sent or attempted stay. */
export function undoPendingAddition(playlistId: string, batchId: string) {
  return removeWaiting(playlistId, sql`batch_id = ${batchId}`)
}

/** SYNC-08: cancels one waiting addition. */
export function cancelPendingAddition(playlistId: string, additionId: string) {
  return removeWaiting(playlistId, sql`id = ${additionId}`)
}

const PendingRowsSchema = z.array(
  z.object({
    id: z.string(),
    playlist_id: z.string(),
    batch_id: z.string(),
    state: z.string(),
    duplicates: z.string(),
    media_item_id: z.string().nullable(),
    spotify_track_id: z.string().nullable(),
    album_media_item_id: z.string().nullable(),
    spotify_album_id: z.string().nullable(),
    title: z.string().nullable(),
    creator: z.string().nullable(),
    added_at: z.string(),
    attempted_at: z.string().nullable(),
    can_remove: z.boolean(),
    sent_at: z.string().nullable(),
    error: z.string().nullable(),
  }),
)

const isoTimestamp = (column: SQL) =>
  sql`to_char(${column}, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`

/** SYNC-03: a playlist's additions in the order added; by default those not sent yet. */
export async function listPendingAdditions(
  playlistId: string,
  states: PendingAdditionState[] = ['pending', 'not-sent'],
) {
  const rows = PendingRowsSchema.parse(
    (
      await db.execute(sql`
        select pending.id, pending.playlist_id, pending.batch_id, pending.state,
          pending.duplicates, pending.media_item_id, pending.spotify_track_id,
          pending.album_media_item_id, pending.spotify_album_id,
          coalesce(track.title, album.title) as title,
          (select string_agg(a.name, ', ' order by c.billing_order, a.name)
            from media_credit c join artist a on a.id = c.artist_id
            where c.media_item_id = coalesce(pending.media_item_id, pending.album_media_item_id)
              and c.role = 'artist') as creator,
          ${isoTimestamp(sql`pending.added_at`)} as added_at,
          ${isoTimestamp(sql`pending.attempted_at`)} as attempted_at,
          ${isoTimestamp(sql`pending.sent_at`)} as sent_at,
          pending.state in ('pending','not-sent') and pending.attempted_at is null
            and pending.attempt_job_id is null as can_remove,
          pending.error
        from playlist_pending_addition pending
        left join media_item track on track.id = pending.media_item_id
        left join media_item album on album.id = pending.album_media_item_id
        where pending.playlist_id = ${playlistId}
          and pending.state = any(${sql.param(states)}::text[])
        order by pending.sequence, pending.album_position`)
    ).rows,
  )
  return PendingAdditionsSchema.parse({
    additions: rows.map((row) => ({
      id: row.id,
      playlistId: row.playlist_id,
      batchId: row.batch_id,
      state: row.state,
      duplicates: row.duplicates,
      trackId: row.media_item_id,
      spotifyTrackId: row.spotify_track_id,
      albumId: row.album_media_item_id,
      spotifyAlbumId: row.spotify_album_id,
      title: row.title,
      creator: row.creator,
      addedAt: row.added_at,
      attemptedAt: row.attempted_at,
      canRemove: row.can_remove,
      sentAt: row.sent_at,
      error: row.error,
    })),
  })
}

/** SYNC-10: the playlist's Duplicates setting. */
export async function getPlaylistDuplicatePolicy(
  playlistId: string,
): Promise<PlaylistDuplicatePolicy> {
  const [row] = await db
    .select({ duplicatePolicy: playlist.duplicatePolicy })
    .from(playlist)
    .where(eq(playlist.id, playlistId))
  if (!row) throw notFound()
  return PlaylistDuplicatePolicySchema.catch('skip').parse(row.duplicatePolicy)
}

/** SYNC-10: sets the Duplicates setting of an imported Spotify playlist. */
export async function setPlaylistDuplicatePolicy(
  playlistId: string,
  duplicatePolicy: PlaylistDuplicatePolicy,
) {
  const value = PlaylistDuplicatePolicySchema.parse(duplicatePolicy)
  const [row] = await db
    .select({ source: playlist.source, spotifyId: playlist.spotifyId })
    .from(playlist)
    .where(eq(playlist.id, playlistId))
  if (!row) throw notFound()
  if (row.source !== 'spotify' || !row.spotifyId)
    throw refused('Only imported Spotify playlists accept additions.')
  await db
    .update(playlist)
    .set({ duplicatePolicy: value })
    .where(eq(playlist.id, playlistId))
}

/** SYNC-10: sets the setting and returns the playlist, as the schedule route does. */
export async function updatePlaylistDuplicatePolicy(
  playlistId: string,
  duplicatePolicy: PlaylistDuplicatePolicy,
) {
  await setPlaylistDuplicatePolicy(playlistId, duplicatePolicy)
  return getPlaylistSummary(playlistId)
}
