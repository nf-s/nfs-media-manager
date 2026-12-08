import { eq, sql } from 'drizzle-orm'
import { z } from 'zod'
import { getJobProgress } from '@repo/schemas/job'
import {
  PlaylistAlbumAdditionInputSchema,
  PlaylistAlbumAdditionSchema,
  PlaylistAlbumAdditionsQuerySchema,
  PlaylistAlbumAdditionsSchema,
  PlaylistDuplicatesSchema,
  PlaylistEntryCheckSchema,
  SPOTIFY_PLAYLIST_ADD_ALBUM_TASK,
  SPOTIFY_PLAYLIST_ITEM_LIMIT,
  SPOTIFY_PLAYLIST_PAGE_SIZE,
  type PlaylistAlbumAddition,
  type PlaylistEntryCheck,
} from '@repo/schemas/tracks'
import { db } from '@/lib/db'
import { ServerError } from '@/lib/error'
import {
  SpotifyIdSchema,
  SpotifySnapshotSchema,
  SpotifyTracksPageSchema,
  spotifyAlbumId,
  spotifyJson,
  spotifyPostJson,
  spotifyTrackAdditions,
  type SpotifyRequest,
} from '@/lib/spotify-api'
import { playlist } from '@/schemas/db'
import { observeCatalogOccurrence } from './catalog-discoveries'
import {
  createTaskJob,
  type JobTransaction,
  type TaskJobContext,
  type TaskJobResult,
} from './jobs'
import { storedSpotifyPlaylistEntries } from './playlist-members'
import {
  getSpotifyAccountStatus,
  spotifyOperation,
  spotifyPlaylistChangeToken,
} from './spotify-oauth'
import {
  markPlaylistNotEditable,
  readSpotifyPlaylist,
  readSpotifyTrackEntries,
  observeSpotifyPlaylistPage,
} from './spotify-playlists'
import { latestSpotifyJobs, refused } from './spotify-playlist-state'

// Album track pagination is bounded like the album metadata job's.
const MAX_ALBUM_TRACKS = 500
const NOT_WRITABLE =
  'Spotify accepts additions only to playlists the account owns or collaborates on.'

const TRACK_URI = 'spotify:track:'

const RequestSchema = z.object({
  playlistId: z.string().min(1),
  albumId: z.string().min(1),
  // Jobs queued before the choice existed skipped what the playlist held.
  duplicates: PlaylistDuplicatesSchema.default('skip'),
})
const OptionsSchema = RequestSchema.extend({
  retryOf: z.string().min(1).optional(),
  userId: z.string().min(1),
  groupKey: z.string().min(1),
  spotifyPlaylistId: SpotifyIdSchema,
  playlistName: z.string(),
  spotifyAlbumId: SpotifyIdSchema,
  albumTitle: z.string(),
})
type Options = z.infer<typeof OptionsSchema>

const AlbumRowsSchema = z.array(
  z.object({
    title: z.string(),
    spotify_url: z.string().nullable(),
    refs: z.array(z.string()),
  }),
)

/** The album's Spotify ID: its Spotify URL, then a Spotify album reference. */
async function albumSpotifyReference(albumId: string) {
  const [row] = AlbumRowsSchema.parse(
    (
      await db.execute(sql`
        select mi.title, al.spotify_url,
          coalesce((
            select array_agg(r.external_id order by r.is_primary desc, r.created_at)
            from provider_reference r
            where r.media_item_id = mi.id and (r.reference_type = 'spotify'
              or (r.provider = 'spotify' and r.reference_type = 'album'))), '{}') as refs
        from media_item mi join album al on al.media_item_id = mi.id
        where mi.id = ${albumId} and mi.media_type = 'album'`)
    ).rows,
  )
  if (!row)
    throw new ServerError({ statusCode: 404, message: 'Album not found' })
  const spotifyId = [row.spotify_url, ...row.refs]
    .map((value) => (value ? spotifyAlbumId(value) : null))
    .find((value) => value !== null)
  if (!spotifyId)
    throw refused(
      'The album has no Spotify album reference. Add its Spotify link or scrape it with Spotify first.',
    )
  return { title: row.title, spotifyId }
}

/**
 * Checks account permission and the target before an addition is queued.
 * Only an imported Spotify playlist the account owns or
 * collaborates on is a target; Liked Songs and legacy playlists are not.
 */
export async function prepareSpotifyPlaylistWrite(
  userId: string | null,
  playlistId: string,
  kind: 'album' | 'track',
) {
  if (!userId) throw refused('Sign in to change Spotify playlists.')
  const status = await getSpotifyAccountStatus(userId)
  if (!status.configured || !status.connected)
    throw refused('Connect a Spotify account before changing playlists.')
  if (!status.playlistChanges)
    throw refused(
      'Reconnect the Spotify account to allow playlist changes. The current connection does not include them.',
    )
  const [target] = await db
    .select({
      name: playlist.name,
      source: playlist.source,
      spotifyId: playlist.spotifyId,
      spotifyEditable: playlist.spotifyEditable,
    })
    .from(playlist)
    .where(eq(playlist.id, playlistId))
  if (!target)
    throw new ServerError({ statusCode: 404, message: 'Playlist not found' })
  if (target.source === 'spotify-liked')
    throw refused(
      `${kind === 'album' ? 'Albums' : 'Tracks'} cannot be added to Liked Songs.`,
    )
  if (target.source !== 'spotify' || !target.spotifyId)
    throw refused(`Only imported Spotify playlists accept ${kind}s.`)
  if (!target.spotifyEditable) throw refused(NOT_WRITABLE)
  return {
    playlistId,
    userId,
    spotifyPlaylistId: target.spotifyId,
    playlistName: target.name,
  }
}

export async function prepareSpotifyPlaylistAddition(
  userId: string | null,
  input: Record<string, unknown>,
) {
  const { playlistId, albumId, duplicates } = RequestSchema.parse(input)
  const target = await prepareSpotifyPlaylistWrite(userId, playlistId, 'album')
  const album = await albumSpotifyReference(albumId)
  return {
    ...target,
    albumId,
    duplicates,
    groupKey: `spotify-add:${playlistId}:${albumId}`,
    spotifyAlbumId: album.spotifyId,
    albumTitle: album.title,
  }
}

const AlbumPositionRowsSchema = z.array(
  z.object({
    id: z.string(),
    title: z.string(),
    creator: z.string().nullable(),
    external_id: z.string().nullable(),
    spotify_track_id: z.string().nullable(),
  }),
)
type AlbumPosition = {
  /** The position's library recording. */
  id: string
  title: string
  creator: string | null
  /** The position's Spotify track: its stored ID, else its recording's. */
  spotifyTrackId: string | null
  /** The Spotify ID stored on the recording itself. */
  recordingSpotifyId: string | null
}

/** The album's stored track list in album order, with each recording. */
async function albumPositions(albumId: string): Promise<AlbumPosition[]> {
  const rows = AlbumPositionRowsSchema.parse(
    (
      await db.execute(sql`
        select t.track_media_item_id as id, t.title, t.external_id, lt.spotify_track_id,
          (select string_agg(a.name, ', ' order by c.billing_order, a.name)
            from media_credit c join artist a on a.id = c.artist_id
            where c.media_item_id = t.track_media_item_id and c.role = 'artist') as creator
        from track t join library_track lt on lt.media_item_id = t.track_media_item_id
        where t.album_media_item_id = ${albumId}
        order by t.position`)
    ).rows,
  )
  return rows.map((row) => {
    const recordingSpotifyId =
      SpotifyIdSchema.safeParse(row.spotify_track_id).data ?? null
    return {
      id: row.id,
      title: row.title,
      creator: row.creator,
      spotifyTrackId:
        SpotifyIdSchema.safeParse(row.external_id).data ?? recordingSpotifyId,
      recordingSpotifyId,
    }
  })
}

/**
 * What the stored copy of the playlist holds of the album: the positions
 * whose recording or Spotify track is in it, and every Spotify track ID of
 * those. The copy is what the playlist detail shows; nothing is read from
 * Spotify.
 */
async function storedAlbumPresence(
  playlistId: string,
  positions: AlbumPosition[],
) {
  const ids = positions.map((position) => position.id)
  const spotifyIds = positions.flatMap((position) =>
    position.spotifyTrackId ? [position.spotifyTrackId] : [],
  )
  const rows = z
    .array(
      z.object({
        media_item_id: z.string(),
        spotify_track_id: z.string().nullable(),
      }),
    )
    .parse(
      (
        await db.execute(sql`
          select distinct entry.media_item_id, lt.spotify_track_id
          from (${storedSpotifyPlaylistEntries(playlistId)}) entry
          left join library_track lt on lt.media_item_id = entry.media_item_id
          where entry.media_item_id = any(${sql.param(ids)}::text[])
            or lt.spotify_track_id = any(${sql.param(spotifyIds)}::text[])`)
      ).rows,
    )
  const heldItems = new Set(rows.map((row) => row.media_item_id))
  const heldSpotify = new Set(
    rows.flatMap((row) => (row.spotify_track_id ? [row.spotify_track_id] : [])),
  )
  const held = positions.filter(
    (position) =>
      heldItems.has(position.id) ||
      (position.spotifyTrackId !== null &&
        heldSpotify.has(position.spotifyTrackId)),
  )
  return {
    positions: new Set(held.map((position) => position.id)),
    spotifyIds: new Set([
      ...heldSpotify,
      ...held.flatMap((position) =>
        position.spotifyTrackId ? [position.spotifyTrackId] : [],
      ),
    ]),
  }
}

/** Of the Spotify track IDs, those the stored copy of the playlist holds. */
async function storedSpotifyTrackIds(playlistId: string, ids: string[]) {
  const rows = z.array(z.object({ spotify_track_id: z.string() })).parse(
    (
      await db.execute(sql`
          select distinct lt.spotify_track_id
          from (${storedSpotifyPlaylistEntries(playlistId)}) entry
          join library_track lt on lt.media_item_id = entry.media_item_id
          where lt.spotify_track_id = any(${sql.param(ids)}::text[])`)
    ).rows,
  )
  return rows.map((row) => row.spotify_track_id)
}

/**
 * The album's Spotify track IDs in album order: its stored track list when
 * every track has a Spotify ID, otherwise read from Spotify.
 */
async function albumTrackIds(
  request: SpotifyRequest,
  token: string,
  options: Options,
  positions: AlbumPosition[],
) {
  const ids = positions.flatMap((position) =>
    position.spotifyTrackId ? [position.spotifyTrackId] : [],
  )
  if (positions.length && ids.length === positions.length) return ids
  const tracks: z.infer<typeof SpotifyTracksPageSchema>['items'] = []
  let offset = 0
  for (;;) {
    const page = SpotifyTracksPageSchema.parse(
      await spotifyJson(
        request,
        token,
        `albums/${options.spotifyAlbumId}/tracks`,
        {
          limit: String(SPOTIFY_PLAYLIST_PAGE_SIZE),
          offset: String(offset),
        },
      ),
    )
    if (
      page.offset !== offset ||
      page.items.length > SPOTIFY_PLAYLIST_PAGE_SIZE
    )
      throw refused('Invalid Spotify album track pagination')
    if (page.total > MAX_ALBUM_TRACKS)
      throw refused(
        `The album has more than ${MAX_ALBUM_TRACKS} tracks. Nothing was added.`,
      )
    tracks.push(...page.items)
    offset += page.items.length
    if (page.next === null || !page.items.length || offset >= page.total) break
  }
  return tracks
    .sort(
      (a, b) =>
        a.disc_number - b.disc_number || a.track_number - b.track_number,
    )
    .flatMap((item) => (item.id ? [item.id] : []))
}

/**
 * The tracks Spotify's playlist holds, read for a retry: the stored copy when
 * its snapshot is Spotify's current one, otherwise the playlist itself, so a
 * retry after a partial addition sees the tracks already added.
 */
async function presentTrackIds(
  context: TaskJobContext,
  request: SpotifyRequest,
  token: string,
  options: Pick<Options, 'playlistId' | 'spotifyPlaylistId'>,
  current: { snapshotId: string | null; total: number },
  observe: boolean,
) {
  const [stored] = await db
    .select({ snapshotId: playlist.snapshotId })
    .from(playlist)
    .where(eq(playlist.id, options.playlistId))
  if (stored?.snapshotId && stored.snapshotId === current.snapshotId) {
    const rows = z.array(z.object({ spotify_track_id: z.string() })).parse(
      (
        await db.execute(sql`
            select lt.spotify_track_id from playlist_item pi
            join library_track lt on lt.media_item_id = pi.media_item_id
            where pi.playlist_id = ${options.playlistId}`)
      ).rows,
    )
    return new Set(rows.map((row) => row.spotify_track_id))
  }
  const fetched = await readSpotifyTrackEntries(
    context,
    request,
    token,
    `playlists/${options.spotifyPlaylistId}/items`,
    current.total,
  )
  if (fetched && observe)
    for (const page of fetched.pages)
      await db.transaction((tx) =>
        observeSpotifyPlaylistPage(tx, options.playlistId, page, {
          jobId: context.jobId,
          snapshot: current.snapshotId,
        }),
      )
  return fetched
    ? new Set(fetched.entries.map((entry) => entry.spotifyTrackId))
    : null
}

type AppendedTracks = {
  /** The Spotify track IDs to append, in order. */
  ids: (request: SpotifyRequest, token: string) => Promise<string[]>
  /** Of those IDs, the ones the stored copy already holds. */
  held: (ids: string[]) => Promise<ReadonlySet<string>>
  /** Whether the held tracks are left out rather than sent again. */
  skipHeld: boolean
  /** The stored copy's length, for Spotify's item limit. */
  storedTotal: number
  /**
   * A retry reads the playlist from Spotify first, because the answer to the
   * previous request may have been lost after Spotify applied it.
   */
  retry: boolean
  /**
   * On a retry, the refusal when Spotify holds a track the stored copy did
   * not: the earlier request may have added it. Held tracks were there
   * before the request, so finding them says nothing about it.
   */
  presentRefusal?: string
  /** Whether a retry's read of the playlist is kept as observations. */
  observe: boolean
}

/**
 * Appends tracks to the end of a Spotify playlist. A new addition reads
 * nothing from the playlist: what to skip comes from the stored copy. Only a
 * retry checks Spotify's playlist, in case the earlier request was applied.
 */
export async function appendSpotifyPlaylistTracks(
  context: TaskJobContext,
  options: Pick<Options, 'playlistId' | 'spotifyPlaylistId' | 'userId'>,
  tracks: AppendedTracks,
) {
  return spotifyOperation(
    async (request) => {
      const token = await spotifyPlaylistChangeToken(options.userId, request)
      const ids = await tracks.ids(request, token)
      const held = await tracks.held(ids)
      let present: ReadonlySet<string> = tracks.skipHeld ? held : new Set()
      let total = tracks.storedTotal
      if (tracks.retry) {
        await context.activity('Checking tracks already in the playlist')
        const current = await readSpotifyPlaylist(
          request,
          token,
          options.spotifyPlaylistId,
        )
        if (!current.readable) {
          await markPlaylistNotEditable(options.spotifyPlaylistId)
          throw refused(NOT_WRITABLE)
        }
        const onSpotify = await presentTrackIds(
          context,
          request,
          token,
          options,
          current,
          tracks.observe,
        )
        if (!onSpotify) return null
        // A stale stored copy cannot establish how many occurrences existed
        // before the original request, so presence cannot confirm that write.
        if (
          tracks.presentRefusal &&
          ids.some((id) => onSpotify.has(id) && !held.has(id))
        )
          throw refused(tracks.presentRefusal)
        // Skipping leaves out whatever Spotify holds now. Adding again sends
        // every track. When every track was held, presence cannot show an
        // applied repeat, so such a retry may add the album once more.
        if (tracks.skipHeld) present = onSpotify
        total = current.total
      }
      const batches = spotifyTrackAdditions(ids, present)
      const adding = batches.reduce((sum, batch) => sum + batch.length, 0)
      if (total + adding > SPOTIFY_PLAYLIST_ITEM_LIMIT)
        throw refused(
          `Spotify playlists hold at most ${SPOTIFY_PLAYLIST_ITEM_LIMIT.toLocaleString('en')} items. Nothing was added.`,
        )
      const addedIds: string[] = []
      if (adding)
        await context.activity('Adding playlist tracks', {
          done: 0,
          total: adding,
          unit: 'tracks',
        })
      for (const uris of batches) {
        if (!(await context.isActive())) return null
        SpotifySnapshotSchema.parse(
          await spotifyPostJson(
            request,
            token,
            `playlists/${options.spotifyPlaylistId}/items`,
            { uris },
          ),
        )
        addedIds.push(...uris.map((uri) => uri.slice(TRACK_URI.length)))
        await context.activity('Adding playlist tracks', {
          done: addedIds.length,
          total: adding,
          unit: 'tracks',
        })
      }
      return { addedIds, alreadyPresent: new Set(ids).size - adding }
    },
    context.jobId,
    context.assertActive,
  )
}

const StoredTailRowsSchema = z.array(
  z.object({
    version: z.string().nullable(),
    position: z.number().int(),
    inserted: z.boolean(),
  }),
)

/**
 * Puts appended recordings at the end of the stored copy, in order, and
 * leaves the playlist due for its regular import: a POST does not prove the
 * rest of the copy matches Spotify. Membership is unique, so a repeat is kept
 * as an occurrence, the way the detail reads each one in order.
 */
export async function appendStoredPlaylistTracks(
  tx: JobTransaction,
  target: { playlistId: string; spotifyPlaylistId: string; jobId: string },
  tracks: Array<{
    mediaItemId: string
    spotifyTrackId: string
    occurrenceKey: string
  }>,
) {
  const updated = await tx.execute(sql`
    update playlist set snapshot_id = null, updated_at = now()
    where id = ${target.playlistId} and source = 'spotify'
      and spotify_id = ${target.spotifyPlaylistId}
    returning id`)
  if (!updated.rows.length) return
  const addedAt = new Date().toISOString()
  for (const track of tracks) {
    const [tail] = StoredTailRowsSchema.parse(
      (
        await tx.execute(sql`
          with latest as (
            select details->>'version' as version from catalog_observation
            where target_kind = 'playlist' and target_id = ${target.playlistId}
              and provider = 'spotify' and operation = 'playlist-contents'
              and details->'complete' = 'true'::jsonb
            order by observed_at desc, id desc limit 1
          ), tail as (
            select (select version from latest) as version,
              greatest((select max(position) from catalog_observation
                where subject_kind = 'playlist' and subject_id = ${target.playlistId}
                  and provider = 'spotify' and operation = 'playlist-contents'
                  and target_kind = 'track' and relationship_role = 'playlist_entry'
                  and details->>'version' = coalesce((select version from latest), 'local-append')),
                (select max(position) from playlist_item where playlist_id = ${target.playlistId}), 0) + 1 as position
            from library_track where media_item_id = ${track.mediaItemId}
              and coalesce(spotify_track_id, ${track.spotifyTrackId}) = ${track.spotifyTrackId}
          ), inserted as (
            insert into playlist_item (playlist_id, media_item_id, position, added_at, admits_to_library)
            select ${target.playlistId}, ${track.mediaItemId}, position, ${addedAt}, false from tail
            on conflict (playlist_id, media_item_id) do nothing returning 1
          )
          select version, position, exists(select 1 from inserted) as inserted from tail`)
      ).rows,
    )
    // Without a complete import, the first occurrence is already visible
    // through playlist_item. Only repeats need a separate observation.
    if (!tail || (!tail.version && tail.inserted)) continue
    await observeCatalogOccurrence(
      tx,
      { kind: 'track', id: track.mediaItemId },
      {
        provider: 'spotify',
        operation: 'playlist-contents',
        relationshipRole: 'playlist_entry',
        subjectKind: 'playlist',
        subjectId: target.playlistId,
        occurrenceKey: track.occurrenceKey,
        jobId: target.jobId,
        position: tail.position,
        details: {
          version: tail.version ?? 'local-append',
          addedAt,
          complete: false,
          appended: true,
        },
      },
    )
  }
}

/** The library recordings for appended Spotify IDs, where the library has one. */
async function storedRecordings(
  addedIds: string[],
  positions: AlbumPosition[],
) {
  if (!addedIds.length) return new Map<string, string>()
  const rows = z
    .array(
      z.object({ media_item_id: z.string(), spotify_track_id: z.string() }),
    )
    .parse(
      (
        await db.execute(sql`
          select media_item_id, spotify_track_id from library_track
          where spotify_track_id = any(${sql.param(addedIds)}::text[])`)
      ).rows,
    )
  const recordings = new Map(
    rows.map((row) => [row.spotify_track_id, row.media_item_id]),
  )
  // An album position's recording without its own Spotify ID stands for it.
  for (const position of positions)
    if (
      position.spotifyTrackId &&
      !position.recordingSpotifyId &&
      !recordings.has(position.spotifyTrackId)
    )
      recordings.set(position.spotifyTrackId, position.id)
  return recordings
}

/**
 * One addition job: appends the album's tracks to the end of the Spotify
 * playlist in album order, in requests of at most 100, and to the end of the
 * stored copy. With `skip`, tracks the stored copy holds are left out. A new
 * job reads nothing from the playlist and queues no import.
 */
export async function runSpotifyPlaylistAddition(
  context: TaskJobContext,
  input: Record<string, unknown>,
): Promise<TaskJobResult> {
  try {
    const options = OptionsSchema.parse(input)
    await context.assertActive()
    const positions = await albumPositions(options.albumId)
    const presence = await storedAlbumPresence(options.playlistId, positions)
    const [stored] = z.array(z.object({ total: z.number().int() })).parse(
      (
        await db.execute(sql`
            select count(*)::int as total
            from (${storedSpotifyPlaylistEntries(options.playlistId)}) entry`)
      ).rows,
    )
    const result = await appendSpotifyPlaylistTracks(context, options, {
      ids: async (request, token) => {
        await context.activity('Reading the album’s tracks')
        const albumTracks = await albumTrackIds(
          request,
          token,
          options,
          positions,
        )
        if (!albumTracks.length)
          throw refused(
            'Spotify lists no tracks for the album. Nothing was added.',
          )
        return albumTracks
      },
      // Track IDs read from Spotify's album list are matched as well, for
      // positions whose stored track has no Spotify ID.
      held: async (ids) =>
        new Set([
          ...presence.spotifyIds,
          ...(await storedSpotifyTrackIds(options.playlistId, ids)),
        ]),
      skipHeld: options.duplicates === 'skip',
      storedTotal: stored?.total ?? 0,
      retry: Boolean(options.retryOf),
      presentRefusal:
        options.duplicates === 'again'
          ? 'Tracks of this album are on Spotify’s playlist. The previous addition could not be confirmed. Check the playlist before adding them again.'
          : undefined,
      observe: true,
    })
    if (!result || !(await context.isActive())) return { outcome: 'stopped' }
    const recordings = await storedRecordings(result.addedIds, positions)
    const appended = result.addedIds.flatMap((spotifyTrackId, index) => {
      const mediaItemId = recordings.get(spotifyTrackId)
      return mediaItemId
        ? [
            {
              mediaItemId,
              spotifyTrackId,
              occurrenceKey: `${context.jobId}:${index + 1}`,
            },
          ]
        : []
    })
    const unstored = result.addedIds.length - appended.length
    const added = result.addedIds.length
    return {
      outcome: 'complete',
      message: added
        ? [
            `Added ${added} tracks of ${options.albumTitle} to ${options.playlistName}.`,
            ...(result.alreadyPresent
              ? [`${result.alreadyPresent} were already in the playlist.`]
              : []),
            ...(unstored
              ? [
                  `${unstored} are not in the library and appear in the stored playlist after its next import.`,
                ]
              : []),
          ].join(' ')
        : `Every track of ${options.albumTitle} is already in ${options.playlistName}.`,
      options: {
        added,
        alreadyPresent: result.alreadyPresent,
        importJobId: null,
      },
      persist: (tx) =>
        appendStoredPlaylistTracks(
          tx,
          { ...options, jobId: context.jobId },
          appended,
        ),
    }
  } catch (error) {
    if (!(await context.isActive())) return { outcome: 'stopped' }
    return { outcome: 'failed', error }
  }
}

/**
 * How many of the album's tracks the stored copy of the playlist holds, with
 * the first five as evidence. Reads only the library; nothing from Spotify.
 */
export async function checkSpotifyPlaylistAlbum(
  playlistId: string,
  input: z.infer<typeof PlaylistAlbumAdditionsQuerySchema>,
): Promise<PlaylistEntryCheck> {
  const { albumId } = PlaylistAlbumAdditionsQuerySchema.parse(input)
  const [target] = await db
    .select({ source: playlist.source })
    .from(playlist)
    .where(eq(playlist.id, playlistId))
  if (!target)
    throw new ServerError({ statusCode: 404, message: 'Playlist not found' })
  if (target.source !== 'spotify')
    throw refused('Only imported Spotify playlists accept albums.')
  await albumSpotifyReference(albumId)
  const positions = await albumPositions(albumId)
  const presence = await storedAlbumPresence(playlistId, positions)
  const present = positions.filter((position) =>
    presence.positions.has(position.id),
  )
  return PlaylistEntryCheckSchema.parse({
    total: positions.length,
    present: present.length,
    sample: present
      .slice(0, 5)
      .map(({ id, title, creator }) => ({ id, title, creator })),
  })
}

/** Queues an album addition, or returns the one already queued or running. */
export async function queueSpotifyPlaylistAddition(
  playlistId: string,
  input: z.infer<typeof PlaylistAlbumAdditionInputSchema>,
  userId: string,
): Promise<PlaylistAlbumAddition> {
  const { albumId, duplicates } = PlaylistAlbumAdditionInputSchema.parse(input)
  const job = await createTaskJob(SPOTIFY_PLAYLIST_ADD_ALBUM_TASK, userId, {
    taskOptions: { playlistId, albumId, duplicates: duplicates ?? 'skip' },
  })
  return PlaylistAlbumAdditionSchema.parse({
    playlistId,
    albumId,
    job: {
      jobId: job.id,
      status: job.status,
      errorMessage: job.errorMessage,
      finishedAt: job.finishedAt,
      progress: getJobProgress(job.options),
    },
  })
}

/** The latest addition job of an album into each playlist; no Spotify requests. */
export async function listSpotifyPlaylistAdditions(albumId: string) {
  const additions: PlaylistAlbumAddition[] = []
  for (const latest of (
    await latestSpotifyJobs(SPOTIFY_PLAYLIST_ADD_ALBUM_TASK, undefined, albumId)
  ).values()) {
    const target = RequestSchema.safeParse(latest.options)
    if (target.success && target.data.albumId === albumId)
      additions.push({
        playlistId: target.data.playlistId,
        albumId,
        job: latest.job,
      })
  }
  return PlaylistAlbumAdditionsSchema.parse({ additions })
}
