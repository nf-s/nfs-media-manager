import { spotifyAlbumIdSql } from '@/lib/spotify-album-id-sql'
import { and, eq, inArray, isNull, sql } from 'drizzle-orm'
import { nanoid } from 'nanoid'
import { z } from 'zod'
import { EnrichmentResultSchema } from '@repo/schemas/job'
import {
  SPOTIFY_PLAYLIST_IMPORT_TASK,
  SPOTIFY_PLAYLIST_ITEM_LIMIT,
  SPOTIFY_PLAYLIST_PAGE_SIZE,
  SpotifyPlaylistImportInputSchema,
  SpotifyPlaylistImportsSchema,
  type SpotifyPlaylistImportInput,
  type SpotifyPlaylistJob,
} from '@repo/schemas/tracks'
import { db } from '@/lib/db'
import { baseTitleKey } from '@/lib/lastfm-album-matching'
import { createStableId } from '@/lib/media-utils'
import {
  SpotifyTrackEntriesPageSchema,
  normalizeSpotifyTrackEntry,
  spotifyJson,
  type SpotifyLibraryTrack,
  type SpotifyRequest,
} from '@/lib/spotify-api'
import { libraryTrack, mediaItem, playlist } from '@/schemas/db'
import {
  spotifyTrackBilling,
  replaceSpotifyArtistCredits,
} from './spotify-artist-credits'
import { resolveCatalogReferences } from './catalog-discoveries'
import {
  discoveryCoreBlocked,
  resolveSpotifyRecordingGaps,
} from './catalog-core-discoveries'
import { latestCatalogResponseId } from './music-catalog-observations'
import {
  createTaskJob,
  JobExecutionControlError,
  type TaskJobContext,
  type TaskJobResult,
} from './jobs'
import { advanceSpotifyPlaylistImportWrites } from './spotify-playlist-import-writes'
import { advanceSpotifyPlaylistLinks } from './spotify-playlist-links'
import { loadPlaylistSummaries } from './playlist-directory'
import { lockLibraryTrackWrites } from './album-library-tracks'
import {
  LikedTargetSchema,
  PlaylistImportOptionsSchema as OptionsSchema,
  PlaylistTargetSchema,
  TargetSchema,
  pagesFor,
  prepareSpotifyPlaylistPages,
  spotifyPlaylistOccurrences,
  spotifyPlaylistOverLimit as overLimit,
  type PlaylistPage,
  type PlaylistTarget,
} from './spotify-playlist-pages'
import {
  LIKED_SONGS_KEY,
  LIKED_SONGS_NAME,
  NOT_IMPORTABLE,
  PLAYLIST_KEY_PREFIX,
  latestSpotifyJobs,
  playlistGroupKey,
  readSpotifyPlaylistListing,
  refused,
  requirePlaylistAccess,
  storedSummary,
} from './spotify-playlist-state'

const WRITE_BATCH = 500

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0]

export type { PlaylistTarget, PlaylistPage } from './spotify-playlist-pages'
export {
  markPlaylistNotEditable,
  pagesFor,
  readSpotifyPlaylist,
  spotifyPlaylistOccurrences,
} from './spotify-playlist-pages'

const groupKey = (target: PlaylistTarget) =>
  playlistGroupKey(target.source === 'spotify' ? target.spotifyId : null)

/**
 * The import target of a stored playlist, for an import the app queues
 * itself. It carries no snapshot, so the job asks Spotify for the current one.
 */
export function storedImportTarget(row: {
  source: string | null
  spotifyId: string | null
  name: string
  ownerName: string | null
  description: string | null
  artworkUrl: string | null
}): PlaylistTarget | null {
  if (row.source === LIKED_SONGS_KEY) return { source: 'spotify-liked' }
  const target = PlaylistTargetSchema.safeParse({
    source: row.source,
    spotifyId: row.spotifyId,
    name: row.name,
    ownerName: row.ownerName,
    description: row.description,
    artworkUrl: row.artworkUrl,
    snapshotId: null,
  })
  return target.success ? target.data : null
}

/** Stored import state and the latest jobs; no Spotify requests. */
export async function getSpotifyPlaylistImports() {
  const [likedRows, jobs] = await Promise.all([
    db
      .select({ id: playlist.id })
      .from(playlist)
      .where(
        and(
          eq(playlist.kind, 'playlist'),
          eq(playlist.source, LIKED_SONGS_KEY),
        ),
      )
      .orderBy(playlist.id)
      .limit(1),
    latestSpotifyJobs(SPOTIFY_PLAYLIST_IMPORT_TASK),
  ])
  const [liked] = await loadPlaylistSummaries(
    likedRows.map((row) => row.id),
    jobs,
  )
  const playlistJobs: Record<string, SpotifyPlaylistJob> = {}
  for (const [key, latest] of jobs)
    if (key.startsWith(PLAYLIST_KEY_PREFIX))
      playlistJobs[key.slice(PLAYLIST_KEY_PREFIX.length)] = latest.job
  return SpotifyPlaylistImportsSchema.parse({
    likedSongs: {
      stored: liked ? storedSummary(liked) : null,
      job: jobs.get(LIKED_SONGS_KEY)?.job ?? null,
    },
    jobs: playlistJobs,
  })
}

export async function prepareSpotifyPlaylistImport(
  userId: string | null,
  input: Record<string, unknown>,
) {
  if (!userId) throw refused('Sign in to import Spotify playlists.')
  const target = TargetSchema.parse(input)
  const savedPagesOnly =
    target.source === 'spotify' && input.savedPagesOnly === true
  if (!savedPagesOnly) await requirePlaylistAccess(userId)
  return {
    ...target,
    userId,
    groupKey: groupKey(target),
    ...(savedPagesOnly ? { savedPagesOnly: true } : {}),
  }
}

/**
 * Queues one import job for Liked Songs and for each chosen playlist. The
 * playlists are checked against the stored playlist list first, because a
 * refused playlist request would halt every Spotify request.
 */
export async function queueSpotifyPlaylistImports(
  input: SpotifyPlaylistImportInput,
  userId: string,
) {
  const parsed = SpotifyPlaylistImportInputSchema.parse(input)
  await requirePlaylistAccess(userId)
  const chosen = new Set(parsed.playlists.map((item) => item.spotifyId))
  const listed = chosen.size
    ? ((await readSpotifyPlaylistListing(userId))?.playlists ?? []).filter(
        (item) => chosen.has(item.spotifyId),
      )
    : []
  const importable = listed.filter((item) => item.importable)
  const targets: PlaylistTarget[] = [
    ...(parsed.likedSongs
      ? [LikedTargetSchema.parse({ source: LIKED_SONGS_KEY })]
      : []),
    ...importable.map((item) =>
      PlaylistTargetSchema.parse({ ...item, source: 'spotify' }),
    ),
  ]
  const batchId = parsed.batchId ?? nanoid()
  let queued = 0
  for (const target of targets) {
    const job = await createTaskJob(SPOTIFY_PLAYLIST_IMPORT_TASK, userId, {
      taskOptions: { ...target, batchId },
    })
    if (job.options.batchId === batchId) queued++
  }
  const missing = chosen.size - listed.length
  const refusedCount = listed.length - importable.length
  const alreadyActive = targets.length - queued
  return EnrichmentResultSchema.parse({
    batchId,
    queued,
    skipped: missing + refusedCount + alreadyActive,
    warnings: [
      ...(missing
        ? [
            `${missing} playlists are not in the stored playlist list. List playlists again.`,
          ]
        : []),
      ...(refusedCount ? [NOT_IMPORTABLE] : []),
      ...(alreadyActive ? [`${alreadyActive} already queued or running.`] : []),
    ],
  })
}

type Fetched = {
  entries: SpotifyLibraryTrack[]
  skipped: number
  pages: PlaylistPage[]
}

export { observeSpotifyPlaylistPage } from './spotify-playlist-observations'

/**
 * Reads every entry of a playlist or of the saved tracks in pages of 50,
 * recording the pages read as job progress. Null when the job stopped.
 */
export async function readSpotifyTrackEntries(
  context: TaskJobContext,
  request: SpotifyRequest,
  token: string,
  path: string,
  expectedTotal: number | null,
): Promise<Fetched | null> {
  const tracks = new Map<string, SpotifyLibraryTrack>()
  const observations: PlaylistPage[] = []
  let skipped = 0
  let invalid = 0
  let offset = 0
  let total: number | null = null
  await context.activity('Reading playlist tracks', {
    done: 0,
    ...(expectedTotal === null ? {} : { total: expectedTotal }),
    unit: 'tracks',
  })
  await context.progress({
    pagesRead: 0,
    totalPages: expectedTotal === null ? null : pagesFor(expectedTotal),
  })
  for (let pages = 1; ; pages += 1) {
    // Cancellation is a return value: a thrown error would count against Spotify.
    if (!(await context.isActive())) return null
    const page = SpotifyTrackEntriesPageSchema.parse(
      await spotifyJson(request, token, path, {
        limit: String(SPOTIFY_PLAYLIST_PAGE_SIZE),
        offset: String(offset),
      }),
    )
    if (
      page.offset !== offset ||
      page.items.length > SPOTIFY_PLAYLIST_PAGE_SIZE
    )
      throw refused('Invalid Spotify track pagination')
    if (page.total > SPOTIFY_PLAYLIST_ITEM_LIMIT)
      throw overLimit('Nothing was imported.')
    if (total !== null && total !== page.total)
      throw refused(
        'The playlist changed while it was read. Nothing was imported; try again.',
      )
    total = page.total
    observations.push({
      page: pages,
      total,
      responseId:
        path === 'me/tracks'
          ? undefined
          : await latestCatalogResponseId(db, context.jobId, 'spotify'),
      entries: spotifyPlaylistOccurrences(page.items, offset),
    })
    for (const entry of page.items) {
      const result = normalizeSpotifyTrackEntry(entry)
      if (!result.track) {
        if (result.reason === 'invalid') invalid += 1
        else skipped += 1
        continue
      }
      const seen = tracks.get(result.track.spotifyTrackId)
      // A track listed twice keeps its first position and earliest date.
      if (!seen) tracks.set(result.track.spotifyTrackId, result.track)
      else if (
        result.track.addedAt &&
        (!seen.addedAt || result.track.addedAt < seen.addedAt)
      )
        seen.addedAt = result.track.addedAt
    }
    offset += page.items.length
    const done =
      page.next === null || !page.items.length || offset >= page.total
    if (done && offset !== page.total)
      throw refused(
        'Spotify returned an incomplete playlist. Nothing was imported; try again.',
      )
    await context.progress({
      pagesRead: pages,
      totalPages: done ? pages : Math.max(pages, pagesFor(page.total)),
    })
    await context.activity('Reading playlist tracks', {
      done: offset,
      total: page.total,
      unit: 'tracks',
    })
    if (done) break
  }
  if (invalid > 0 && invalid >= tracks.size)
    throw refused(
      'Spotify returned tracks in a form this application does not recognise. Nothing was imported.',
    )
  return {
    entries: [...tracks.values()],
    skipped: skipped + invalid,
    pages: observations,
  }
}

export const spotifyTrackItemId = (spotifyTrackId: string) =>
  createStableId('library-track', `spotify:${spotifyTrackId}`)

const SpotifyTrackCandidateRowsSchema = z.array(
  z.object({
    spotify_track_id: z.string(),
    existing_id: z.string().nullable(),
    album_recording_id: z.string().nullable(),
    album_title: z.string().nullable(),
    known_album_id: z.boolean().nullable(),
    same_album_id: z.boolean().nullable(),
  }),
)

/** Exact Spotify IDs win, then a uniquely corroborated album recording can gain an ID. */
export async function resolveSpotifyTrackIds(
  tx: Pick<Transaction, 'execute'>,
  tracks: SpotifyTrackMatchInput[],
  {
    choosingOneCandidate = false,
    memberTargets = false,
  }: { choosingOneCandidate?: boolean; memberTargets?: boolean } = {},
) {
  if (!tracks.length) return new Map<string, string>()
  const incoming = tracks.map(
    ({ spotifyTrackId, spotifyAlbumId, title, artists, durationSec }) => ({
      spotifyTrackId,
      spotifyAlbumId,
      title,
      artists,
      durationSec,
    }),
  )
  const candidates = SpotifyTrackCandidateRowsSchema.parse(
    (
      await tx.execute(sql`
      select r."spotifyTrackId" as spotify_track_id, existing.media_item_id as existing_id,
        possible.id as album_recording_id, possible.album_title, possible.known_album_id, possible.same_album_id
      from jsonb_to_recordset(${JSON.stringify(incoming)}::jsonb)
        as r("spotifyTrackId" text, "spotifyAlbumId" text, title text, artists text[], "durationSec" integer)
      left join library_track existing on existing.spotify_track_id = r."spotifyTrackId"
        and (not ${memberTargets} or exists (
          select 1 from media_item m where m.id = existing.media_item_id and m.in_library))
      left join lateral (
        select lt.media_item_id as id, am.title as album_title,
          (
            ${spotifyAlbumIdSql(sql`al.spotify_url`)} is not null
            or exists (select 1 from provider_reference ref where ref.media_item_id = am.id
              and (ref.reference_type = 'spotify' or (ref.provider = 'spotify' and ref.reference_type in ('album','spotify_album')))
              and ref.metadata->>'rejected' is distinct from 'true'
              and ref.metadata->>'verified' is distinct from 'false'
              and ref.metadata->>'superseded' is distinct from 'true')
          ) as known_album_id,
          (
            ${spotifyAlbumIdSql(sql`al.spotify_url`)} = r."spotifyAlbumId"
            or exists (select 1 from provider_reference ref where ref.media_item_id = am.id
              and ${spotifyAlbumIdSql(sql`ref.external_id`)} = r."spotifyAlbumId"
              and (ref.reference_type = 'spotify' or (ref.provider = 'spotify' and ref.reference_type in ('album','spotify_album')))
              and ref.metadata->>'rejected' is distinct from 'true'
              and ref.metadata->>'verified' is distinct from 'false'
              and ref.metadata->>'superseded' is distinct from 'true')
          ) as same_album_id
        from media_item mi
        join library_track lt on lt.media_item_id = mi.id
        join track t on t.track_media_item_id = lt.media_item_id
        join media_item am on am.id = t.album_media_item_id
        join album al on al.media_item_id = t.album_media_item_id
        where mi.media_type = 'track' and mi.metadata->>'legacyHidden' is distinct from 'true'
          and (not ${memberTargets} or (mi.in_library and am.in_library))
          and lower(mi.title) = lower(r.title)
          and (lt.duration_sec is null or r."durationSec" is null or abs(lt.duration_sec - r."durationSec") <= 2)
          and lt.spotify_track_id is null
          and not exists (select 1 from musicbrainz_core_match core
            where core.media_item_id = mi.id and core.status = 'dismissed')
          and not exists (select 1 from track other
            where other.album_media_item_id = t.album_media_item_id and other.position <> t.position
              and lower(regexp_replace(trim(other.title), '[[:space:]]+', ' ', 'g'))
                = lower(regexp_replace(trim(t.title), '[[:space:]]+', ' ', 'g')))
          and exists (select 1 from media_credit c join artist a on a.id = c.artist_id
            where c.media_item_id = mi.id and c.role = 'artist'
              and lower(a.name) in (select lower(unnest(r.artists))))
      ) possible on existing.media_item_id is null`)
    ).rows,
  )
  const ids = new Map<string, string>()
  const names = new Map(
    tracks.map((track) => [
      track.spotifyTrackId,
      track.albumName ? baseTitleKey(track.albumName) : null,
    ]),
  )
  const choices = new Map<string, Set<string>>()
  const direct = new Map<string, Set<string>>()
  for (const row of candidates) {
    if (row.existing_id) ids.set(row.spotify_track_id, row.existing_id)
    if (!row.album_recording_id) continue
    const options = row.same_album_id
      ? direct
      : !row.known_album_id &&
          row.album_title &&
          names.get(row.spotify_track_id) === baseTitleKey(row.album_title)
        ? choices
        : null
    if (!options) continue
    const recordings = options.get(row.spotify_track_id) ?? new Set<string>()
    recordings.add(row.album_recording_id)
    options.set(row.spotify_track_id, recordings)
  }
  const possibleIds = new Map<string, string[]>()
  for (const [spotifyId, options] of new Map([...choices, ...direct])) {
    const [recording] = options
    if (!recording || options.size !== 1) continue
    const matches = possibleIds.get(recording) ?? []
    if (!matches.includes(spotifyId)) matches.push(spotifyId)
    possibleIds.set(recording, matches)
  }
  for (const [recording, candidates] of possibleIds) {
    const [spotifyId, other] = candidates
    if (choosingOneCandidate) {
      // Only one edition will be written, so alternatives can safely point to the same position.
      for (const id of candidates) ids.set(id, recording)
    } else if (spotifyId && !other) ids.set(spotifyId, recording)
  }
  return ids
}

type SpotifyTrackMatchInput = Pick<
  SpotifyLibraryTrack,
  'spotifyTrackId' | 'spotifyAlbumId' | 'title' | 'artists' | 'albumName'
> & { durationSec?: number | null }

/** Exact projections and admissible native references before resolving claim conflicts. */
export async function resolveSpotifyImportReferences(
  tx: Transaction,
  tracks: SpotifyTrackMatchInput[],
) {
  const ids = new Map<string, string>()
  const blocked = new Set<string>()
  const candidates = new Map<string, string[]>()
  for (let start = 0; start < tracks.length; start += WRITE_BATCH) {
    const batch = tracks.slice(start, start + WRITE_BATCH)
    const exact = await tx
      .select({
        id: libraryTrack.mediaItemId,
        spotifyId: libraryTrack.spotifyTrackId,
      })
      .from(libraryTrack)
      .where(
        inArray(
          libraryTrack.spotifyTrackId,
          batch.map((track) => track.spotifyTrackId),
        ),
      )
    for (const { id, spotifyId } of exact) if (spotifyId) ids.set(spotifyId, id)
    const references = await resolveCatalogReferences(
      tx,
      batch
        .filter((track) => !ids.has(track.spotifyTrackId))
        .map((track) => ({
          kind: 'track',
          provider: 'spotify',
          referenceType: 'track',
          externalId: track.spotifyTrackId,
          title: track.title,
        })),
    )
    for (const [native, match] of references) {
      if (match.references.size > 1 || match.blocked.size) blocked.add(native)
      const id =
        match.references.size === 1
          ? match.references.values().next().value
          : undefined
      if (id && !blocked.has(native))
        candidates.set(id, [...(candidates.get(id) ?? []), native])
    }
  }
  if (candidates.size) {
    const available = await tx
      .select({ id: mediaItem.id })
      .from(mediaItem)
      .innerJoin(libraryTrack, eq(libraryTrack.mediaItemId, mediaItem.id))
      .where(
        and(
          inArray(mediaItem.id, [...candidates.keys()]),
          isNull(libraryTrack.spotifyTrackId),
          sql`${mediaItem.metadata}->>'legacyHidden' is distinct from 'true'`,
        ),
      )
    const availableIds = new Set(available.map(({ id }) => id))
    for (const [id, natives] of candidates) {
      if (availableIds.has(id)) continue
      candidates.delete(id)
      for (const native of natives) blocked.add(native)
    }
  }
  return { ids, candidates, blocked }
}

/** Resolve recording identities at the import boundary, under the library writer lock. */
export async function resolveSpotifyImportRecordings(
  tx: Transaction,
  tracks: (SpotifyTrackMatchInput & {
    durationSec: number | null
    isrc: string | null
  })[],
) {
  const { ids, candidates, blocked } = await resolveSpotifyImportReferences(
    tx,
    tracks,
  )
  const preserved = new Set<string>()
  for (const [id, natives] of candidates) {
    const [native, other] = natives
    if (native && !other) {
      ids.set(native, id)
      preserved.add(id)
    } else for (const candidate of natives) blocked.add(candidate)
  }
  const discoveries = await resolveSpotifyRecordingGaps(
    tx,
    tracks.filter((track) => !blocked.has(track.spotifyTrackId)),
    ids,
  )
  for (const { externalId } of discoveries) {
    const id = ids.get(externalId)
    if (id) preserved.add(id)
  }
  for (const media of discoveries)
    if (discoveryCoreBlocked(media)) blocked.add(media.externalId)
  const claimed = new Set(ids.values())
  const unclaimed = tracks.filter(
    (track) =>
      !blocked.has(track.spotifyTrackId) && !ids.has(track.spotifyTrackId),
  )
  for (const [native, id] of await resolveSpotifyTrackIds(tx, unclaimed))
    if (!claimed.has(id)) ids.set(native, id)
  return { ids, discoveries, preserved }
}

/** The earliest library addition across tracks, albums, playlists and scrobbles. */
export async function refreshTrackAddedDates(
  tx: Transaction,
  trackIds?: string[],
) {
  if (trackIds?.length === 0) return
  const targets = trackIds
    ? sql`any(${sql.param(trackIds)}::text[])`
    : undefined
  await tx.execute(sql`
    update library_track lt set date_added = dates.added_at
    from library_track base
    left join (
      select media_item_id, min(added_at) as added from (
        select media_item_id, added_at from playlist_item
        where admits_to_library
        ${targets ? sql`and media_item_id = ${targets}` : sql``}
        union all
        select l.track_media_item_id, s.listened_at
        from lastfm_track_source l join lastfm_scrobble s
          on s.username = l.username and s.artist_key = l.artist_key and s.track_key = l.track_key
        ${targets ? sql`where l.track_media_item_id = ${targets}` : sql``}
        union all
        select t.track_media_item_id, a.date_added
        from track t join album a on a.media_item_id = t.album_media_item_id
        join media_item saved on saved.id = a.media_item_id and saved.in_library
        ${targets ? sql`where t.track_media_item_id = ${targets}` : sql``}
      ) dates group by media_item_id
    ) m on m.media_item_id = base.media_item_id
    join media_item mi on mi.id = base.media_item_id
    left join catalog_addition ca on ca.media_item_id = base.media_item_id
    cross join lateral (
      select case when mi.in_library then least(
        m.added,
        (mi.metadata->>'spotifyTrackManualAddedAt')::timestamptz at time zone 'UTC',
        (mi.metadata->>'tidalSimilarTrackAddedAt')::timestamptz at time zone 'UTC',
        ca.added_at at time zone 'UTC'
      ) end as added_at
    ) dates
    where lt.media_item_id = base.media_item_id
      ${targets ? sql`and lt.media_item_id = ${targets}` : sql``}
      and lt.date_added is distinct from dates.added_at`)
}

/** Resolve the provider's ordered artist credits against existing library artists. */
export async function replaceSpotifyTrackCredits(
  tx: Transaction,
  batch: ({ id: string } & Parameters<typeof spotifyTrackBilling>[0])[],
) {
  await replaceSpotifyArtistCredits(
    tx,
    batch.map((track) => track.id),
    batch.flatMap((track) =>
      spotifyTrackBilling(track).map(({ name, id }, billingOrder) => ({
        mediaItemId: track.id,
        name,
        spotifyId: id,
        role: 'artist',
        billingOrder,
      })),
    ),
  )
}

/**
 * One import job: reads every track of a playlist or of Liked Songs, replaces
 * the stored playlist with them, then relinks tracks to albums and scrobbles.
 * Validated pages and write checkpoints survive interruption. Membership and
 * the snapshot publish together. An unchanged playlist only records the check.
 */
export async function runSpotifyPlaylistImport(
  context: TaskJobContext,
  input: Record<string, unknown>,
): Promise<TaskJobResult> {
  let preparing = true
  try {
    const options = OptionsSchema.parse(input)
    await context.assertActive()
    const fetched = await prepareSpotifyPlaylistPages(context, options)
    preparing = false
    if (fetched.kind === 'stopped') return { outcome: 'stopped' }
    if (fetched.kind === 'checking-saved-pages') return { outcome: 'continue' }
    if (fetched.kind === 'waiting')
      return { outcome: 'continue', noProviderRequests: false }
    if (fetched.kind === 'unchanged') {
      await context.activity('Checking stored playlist membership')
      const added = await context.checkpoint(async (tx) => {
        await lockLibraryTrackWrites(tx)
        const [stored] = await tx
          .update(playlist)
          .set({ checkedAt: new Date(), spotifyEditable: true })
          .where(eq(playlist.spotifyId, fetched.spotifyId))
          .returning({ id: playlist.id })
        if (!fetched.admitTracks || !stored) return 0
        const admissions = await tx.execute(sql`
          update playlist_item pi set admits_to_library = true
          from library_track lt where pi.playlist_id = ${stored.id}
            and pi.media_item_id = lt.media_item_id and not pi.admits_to_library`)
        const result = await tx.execute(sql`
          update media_item mi set in_library = true
          from playlist_item pi join library_track lt on lt.media_item_id = pi.media_item_id
          where pi.playlist_id = ${stored.id} and mi.id = lt.media_item_id
            and not mi.in_library and mi.metadata->>'legacyHidden' is distinct from 'true'`)
        if (result.rowCount || admissions.rowCount)
          await refreshTrackAddedDates(tx)
        return result.rowCount ?? 0
      })
      return {
        outcome: 'complete',
        message: added
          ? `Added ${added} stored playlist tracks to the library.`
          : 'The playlist has not changed since the last import.',
      }
    }
    // Start a new invocation after the last provider page. The writer and
    // each later relink slice get their own CPU and wall-clock budgets.
    if (fetched.downloaded)
      return { outcome: 'continue', noProviderRequests: false }
    const stored = await advanceSpotifyPlaylistImportWrites(context, fetched)
    if (stored.kind === 'continue') return { outcome: 'continue' }
    if (stored.kind === 'superseded')
      throw new Error('A newer import has already updated this playlist.')
    if (
      !(await advanceSpotifyPlaylistLinks(
        context,
        fetched.captureJobId,
        stored.playlistId,
      ))
    ) {
      return { outcome: 'continue' }
    }
    const name =
      fetched.target.source === 'spotify'
        ? fetched.target.name
        : LIKED_SONGS_NAME
    return {
      outcome: 'complete',
      message: [
        fetched.target.source === 'spotify' && fetched.target.observeOnly
          ? `Read ${stored.trackCount} tracks from ${name}.`
          : `Imported ${stored.trackCount} tracks from ${name}.`,
        ...(stored.skipped
          ? [
              `${stored.skipped} entries were skipped: local files, episodes or unavailable tracks.`,
            ]
          : []),
        ...(stored.removed
          ? [`${stored.removed} tracks left the track library.`]
          : []),
      ].join(' '),
      options: {
        playlistId: stored.playlistId,
        trackCount: stored.trackCount,
        captureJobId: fetched.captureJobId,
      },
      noProviderRequests: true,
    }
  } catch (error) {
    if (error instanceof JobExecutionControlError) throw error
    await context.assertActive()
    if (!preparing || input.savedPagesOnly === true) throw error
    return { outcome: 'failed', error }
  }
}
