import { spotifyAlbumIdSql } from '@/lib/spotify-album-id-sql'
import { and, eq, inArray, isNull, sql } from 'drizzle-orm'
import { nanoid } from 'nanoid'
import { z } from 'zod'
import { EnrichmentResultSchema, LIBRARY_JOB_PROVIDER } from '@repo/schemas/job'
import {
  SOUNDCHARTS_CACHE_MS,
  SPOTIFY_LISTING_TASK,
} from '@repo/schemas/soundcharts'
import {
  SPOTIFY_PLAYLIST_IMPORT_TASK,
  SPOTIFY_PLAYLIST_ITEM_LIMIT,
  SPOTIFY_PLAYLIST_PAGE_SIZE,
  SpotifyPlaylistImportDestinationSchema,
  SpotifyPlaylistImportInputSchema,
  SpotifyPlaylistImportsSchema,
  type SpotifyPlaylistImportDestination,
  type SpotifyPlaylistImportInput,
  type SpotifyPlaylistJob,
} from '@repo/schemas/tracks'
import { db } from '@/lib/db'
import { ServerError } from '@/lib/error'
import { baseTitleKey } from '@/lib/lastfm-album-matching'
import { createStableId } from '@/lib/media-utils'
import {
  SpotifyTrackEntriesPageSchema,
  normalizeSpotifyTrackEntry,
  spotifyJson,
  type SpotifyLibraryTrack,
  type SpotifyRequest,
} from '@/lib/spotify-api'
import {
  libraryTrack,
  mediaItem,
  playlist,
  playlistFolder,
  scrapeJob,
  spotifyPlaylistImportWrite,
} from '@/schemas/db'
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
  completeTaskJobCheckpoint,
  createTaskJob,
  enqueueSpotifyPlaylistReconciliation,
  JobExecutionControlError,
  type TaskJobContext,
  type TaskJobResult,
} from './jobs'
import { wakeJobProvider } from './job-dispatch-context'
import { advanceSpotifyPlaylistImportWrites } from './spotify-playlist-import-writes'
import { advanceSpotifyPlaylistLinks } from './spotify-playlist-links'
import {
  exportSpotifyPlaylistAdditions,
  hasPendingAdditions,
} from './spotify-playlist-export'
import { loadPlaylistSummaries } from './playlist-directory'
import { placeImportedPlaylist } from './playlist-folders'
import { publicPlaylistSource } from './public-playlist-source'
import { fetchPublicPlaylist } from './soundcharts'
import {
  PublicSpotifyImportSnapshotSchema,
  publicSpotifyImportIncomplete,
  readPublicSpotifyImportMarker,
} from './spotify-public-playlist-import'
import {
  isLibraryWriteConflict,
  withOptimisticLibraryWrites,
} from './library-write-coordination'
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
  PUBLIC_IMPORT_EDITABLE,
  isPublicSpotifyImportSnapshot,
  latestSpotifyJobs,
  playlistGroupKey,
  readSpotifyPlaylistListing,
  refused,
  requirePlaylistAccess,
  requireNoAccountImport,
  requirePublicSpotifyImportEligibility,
  requiresPublicPlaylistSource,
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
  snapshotId?: string | null
}): PlaylistTarget | null {
  if (row.source === LIKED_SONGS_KEY) return { source: 'spotify-liked' }
  if (isPublicSpotifyImportSnapshot(row.snapshotId)) return null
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
  const destination = SpotifyPlaylistImportDestinationSchema.optional().parse(
    input.destination,
  )
  const savedPagesOnly =
    target.source === 'spotify' && input.savedPagesOnly === true
  if (target.source === 'spotify' && target.publicSnapshot) {
    const { playlistId, provider, version, jobId } = target.publicSnapshot
    const source = await publicPlaylistSource(db, playlistId, userId)
    if (
      source.playlistId !== playlistId ||
      source.spotifyId !== target.spotifyId ||
      source.selectedProvider !== provider
    )
      throw refused('Select this public playlist source before importing.')
    await requirePublicSpotifyImportEligibility(userId, target.spotifyId)
    if (jobId) {
      const [dependency] = await db
        .select({ id: scrapeJob.id })
        .from(scrapeJob)
        .where(
          and(
            eq(scrapeJob.id, jobId),
            eq(scrapeJob.provider, provider),
            sql`${scrapeJob.options}->>'task' = ${SPOTIFY_LISTING_TASK}`,
            sql`${scrapeJob.options}->>'playlistId' = ${playlistId}`,
          ),
        )
      if (!dependency || jobId !== version)
        throw publicSpotifyImportIncomplete()
    }
  } else if (!savedPagesOnly) await requirePlaylistAccess(userId)
  return {
    ...target,
    userId,
    groupKey: groupKey(target),
    ...(destination && { destination }),
    ...(destination &&
      input.folderDestinationHandled === true && {
        folderDestinationHandled: true,
      }),
    syncTrigger: z
      .enum(['schedule', 'pending', 'manual'])
      .default('manual')
      .parse(input.syncTrigger),
    ...(savedPagesOnly ? { savedPagesOnly: true } : {}),
  }
}

async function requireImportDestination(
  destination: SpotifyPlaylistImportDestination,
) {
  const [folder] = await db
    .select({ id: playlistFolder.id })
    .from(playlistFolder)
    .where(
      and(
        eq(playlistFolder.library, destination.library),
        eq(playlistFolder.id, destination.folderId),
      ),
    )
  if (!folder)
    throw refused(
      'The selected playlist folder is no longer available. Choose a folder again.',
    )
}

/**
 * Queues the import of a verified public playlist from its selected source. A
 * complete snapshot under a day old is reused unless `refresh` asks for a
 * new read, which the import then waits for.
 */
async function queueVerifiedPublicSpotifyImport(
  userId: string,
  playlistId: string,
  batchId: string,
  {
    expectedRevision,
    refresh = false,
    destination,
  }: {
    expectedRevision?: string | null
    refresh?: boolean
    destination?: SpotifyPlaylistImportDestination
  } = {},
) {
  const identity = await publicPlaylistSource(db, playlistId, userId)
  const { spotifyId, selectedProvider: provider, storedSource } = identity
  if (!spotifyId)
    throw refused('A verified Spotify playlist ID is required to import.')
  await requirePublicSpotifyImportEligibility(userId, spotifyId)
  if (refresh) await requireNoAccountImport(spotifyId)
  if (provider === 'soundcharts')
    throw refused(
      'Choose Social Fetch or Groundsocial to import exact Spotify tracks.',
    )
  const active = (
    await latestSpotifyJobs(SPOTIFY_PLAYLIST_IMPORT_TASK, [
      playlistGroupKey(spotifyId),
    ])
  ).get(playlistGroupKey(spotifyId))?.job.status
  if (active === 'queued' || active === 'running') return false

  const cached = await readPublicSpotifyImportMarker(
    identity.playlistId,
    provider,
  )
  const newerRevision = !!(
    expectedRevision &&
    cached?.revision &&
    expectedRevision !== cached.revision
  )
  const recent =
    !refresh &&
    cached &&
    !newerRevision &&
    Date.now() - cached.observedAt.getTime() < SOUNDCHARTS_CACHE_MS
  const result = recent
    ? null
    : await fetchPublicPlaylist(
        identity.playlistId,
        undefined,
        userId,
        refresh || newerRevision,
      )
  if (result && result.selectedProvider !== provider)
    throw refused('The playlist source changed. Try importing again.')
  const activeRead =
    result?.job &&
    (result.job.status === 'queued' || result.job.status === 'running')
      ? result.job.jobId
      : null
  const completed = recent
    ? cached
    : result?.snapshot?.provider === provider && result.snapshot.complete
      ? result.snapshot
      : null
  const version =
    activeRead ??
    (completed &&
      ('version' in completed ? completed.version : completed.jobId))
  if (!version) throw publicSpotifyImportIncomplete()
  if (!activeRead && completed && completed.total > SPOTIFY_PLAYLIST_ITEM_LIMIT)
    throw overLimit('Nothing was imported.')
  const publicSnapshot = PublicSpotifyImportSnapshotSchema.parse({
    provider,
    playlistId: identity.playlistId,
    version,
    ...(activeRead && { jobId: activeRead }),
  })
  const job = await createTaskJob(SPOTIFY_PLAYLIST_IMPORT_TASK, userId, {
    taskOptions: {
      source: 'spotify',
      spotifyId,
      name: storedSource.name,
      ownerName: storedSource.curator,
      description: storedSource.description ?? null,
      artworkUrl: storedSource.artworkUrl,
      snapshotId: null,
      publicSnapshot,
      batchId,
      ...(destination && { destination }),
    },
  })
  return job.options.batchId === batchId
}

/**
 * Import a playlist reached through verified public search or discovery.
 * `refresh` reads the playlist again through its selected source first.
 */
export async function queuePublicSpotifyPlaylistImport(
  userId: string,
  playlistId: string,
  refresh = false,
  destination?: SpotifyPlaylistImportDestination,
) {
  if (destination) await requireImportDestination(destination)
  const batchId = nanoid()
  const queued = await queueVerifiedPublicSpotifyImport(
    userId,
    playlistId,
    batchId,
    {
      refresh,
      destination,
    },
  )
  return EnrichmentResultSchema.parse({
    batchId,
    queued: queued ? 1 : 0,
    skipped: queued ? 0 : 1,
    warnings: queued ? [] : ['This playlist is already queued or running.'],
  })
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
  const { destination } = parsed
  if (destination) await requireImportDestination(destination)
  await requirePlaylistAccess(userId)
  const chosen = new Set(parsed.playlists.map((item) => item.spotifyId))
  const listed = chosen.size
    ? ((await readSpotifyPlaylistListing(userId))?.playlists ?? []).filter(
        (item) => chosen.has(item.spotifyId),
      )
    : []
  const importable = listed.filter((item) => item.importable)
  const publicFollowed = listed.filter(requiresPublicPlaylistSource)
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
      taskOptions: { ...target, batchId, ...(destination && { destination }) },
    })
    if (job.options.batchId === batchId) queued++
  }
  const publicWarnings = new Set<string>()
  let publicRefused = 0
  if (publicFollowed.length) {
    const ids = publicFollowed.map(({ spotifyId }) => spotifyId)
    const known = await db
      .select({ id: playlist.id, spotifyId: playlist.spotifyId })
      .from(playlist)
      .where(inArray(playlist.spotifyId, ids))
    const bySpotifyId = new Map(
      known.map(({ id, spotifyId }) => [spotifyId, id]),
    )
    for (const item of publicFollowed) {
      try {
        if (item.trackTotal > SPOTIFY_PLAYLIST_ITEM_LIMIT)
          throw overLimit('Nothing was imported.')
        const id = bySpotifyId.get(item.spotifyId)
        if (!id) throw refused('List Spotify playlists again before importing.')
        if (
          await queueVerifiedPublicSpotifyImport(userId, id, batchId, {
            expectedRevision: item.snapshotId,
            destination,
          })
        )
          queued++
      } catch (error) {
        if (
          !(error instanceof ServerError) ||
          ![404, 422, 429].includes(error.response.statusCode)
        )
          throw error
        publicWarnings.add(error.response.message)
        publicRefused++
      }
    }
  }
  const missing = chosen.size - listed.length
  const refusedCount = listed.length - importable.length - publicFollowed.length
  const alreadyActive =
    targets.length + publicFollowed.length - queued - publicRefused
  return EnrichmentResultSchema.parse({
    batchId,
    queued,
    skipped: missing + refusedCount + alreadyActive + publicRefused,
    warnings: [
      ...(missing
        ? [
            `${missing} playlists are not in the stored playlist list. List playlists again.`,
          ]
        : []),
      ...(refusedCount ? [NOT_IMPORTABLE] : []),
      ...publicWarnings,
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

const ReconciliationOptionsSchema = z.object({
  captureJobId: z.string().min(1),
  playlistId: z.string().min(1),
  playlistName: z.string().min(1),
})

const UnchangedPlaylistSchema = z.object({
  kind: z.literal('unchanged'),
  total: z.number().int().nonnegative().optional(),
  spotifyId: z.string().min(1),
  snapshotId: z.string().min(1),
  admitTracks: z.boolean(),
  editable: z.boolean().optional(),
  publicSourceRevision: z.string().nullable().optional(),
})
const ChangedAdmissionRowsSchema = z.array(
  z.object({ id: z.string(), promoted: z.boolean() }),
)

/** Placement is committed once, including when the same job resumes an export. */
async function applyImportDestination(
  tx: Transaction,
  jobId: string,
  playlistId: string,
  destination: SpotifyPlaylistImportDestination,
) {
  const [job] = await tx
    .update(scrapeJob)
    .set({
      options: sql`${scrapeJob.options} || '{"folderDestinationHandled":true}'::jsonb`,
    })
    .where(
      and(
        eq(scrapeJob.id, jobId),
        sql`${scrapeJob.options}->>'folderDestinationHandled' is distinct from 'true'`,
      ),
    )
    .returning({ id: scrapeJob.id })
  if (job) await placeImportedPlaylist(tx, playlistId, destination)
}

async function saveUnchangedPlaylist(
  tx: Transaction,
  checked: z.infer<typeof UnchangedPlaylistSchema>,
  jobId: string,
  destination?: SpotifyPlaylistImportDestination,
) {
  const [stored] = await tx
    .update(playlist)
    .set({ checkedAt: new Date(), spotifyEditable: checked.editable ?? true })
    .where(
      and(
        eq(playlist.spotifyId, checked.spotifyId),
        eq(playlist.snapshotId, checked.snapshotId),
        checked.editable === false
          ? eq(playlist.spotifyEditable, false)
          : undefined,
      ),
    )
    .returning({ id: playlist.id })
  if (stored && destination)
    await applyImportDestination(tx, jobId, stored.id, destination)
  if (!stored || !checked.admitTracks) return stored ? 0 : null
  const result = await tx.execute(sql`
    with admitted as (
      update playlist_item pi set admits_to_library = true
      from library_track lt where pi.playlist_id = ${stored.id}
        and pi.media_item_id = lt.media_item_id and not pi.admits_to_library
        and not exists (select 1 from playlist_pending_addition waiting
          where waiting.playlist_id = pi.playlist_id and waiting.media_item_id = pi.media_item_id
            and waiting.state in ('pending','not-sent') and waiting.membership_created)
      returning pi.media_item_id as id
    ), promoted as (
      update media_item mi set in_library = true
      from playlist_item pi join library_track lt on lt.media_item_id = pi.media_item_id
      where pi.playlist_id = ${stored.id} and mi.id = lt.media_item_id
        and not exists (select 1 from playlist_pending_addition waiting
          where waiting.playlist_id = pi.playlist_id and waiting.media_item_id = pi.media_item_id
            and waiting.state in ('pending','not-sent') and waiting.membership_created)
        and not mi.in_library and mi.metadata->>'legacyHidden' is distinct from 'true'
      returning mi.id
    )
    select id, false as promoted from admitted
    union all
    select id, true as promoted from promoted`)
  const changed = ChangedAdmissionRowsSchema.parse(result.rows)
  await refreshTrackAddedDates(tx, [...new Set(changed.map(({ id }) => id))])
  return changed.filter(({ promoted }) => promoted).length
}

export async function prepareSpotifyPlaylistReconciliation(
  _userId: string | null,
  input: Record<string, unknown>,
) {
  const options = ReconciliationOptionsSchema.parse(input)
  return { ...options, groupKey: options.captureJobId }
}

export async function runSpotifyPlaylistReconciliation(
  context: TaskJobContext,
  input: Record<string, unknown>,
): Promise<TaskJobResult> {
  const { captureJobId } = ReconciliationOptionsSchema.parse(input)
  await context.assertActive()
  if (!(await advanceSpotifyPlaylistLinks(context, captureJobId)))
    return { outcome: 'continue' }
  return {
    outcome: 'complete',
    message: 'Updated playlist album and listening links.',
    noProviderRequests: true,
  }
}

/** The complete capture, ready import and follow-up job publish together. */
export async function runSpotifyPlaylistImport(
  context: TaskJobContext,
  input: Record<string, unknown>,
): Promise<TaskJobResult> {
  let preparing = true
  try {
    const options = OptionsSchema.parse(input)
    const publicImport =
      options.source === 'spotify' && !!options.publicSnapshot
    const exporting =
      options.source === 'spotify' &&
      !options.publicSnapshot &&
      !options.observeOnly &&
      !options.savedPagesOnly &&
      context.requestedByUserId === options.userId
        ? options
        : null
    await context.assertActive()
    const savedCheck = UnchangedPlaylistSchema.safeParse(
      input.unchangedPlaylist,
    ).data
    const pending =
      options.source === 'spotify' &&
      context.requestedByUserId === options.userId &&
      savedCheck?.spotifyId === options.spotifyId
        ? savedCheck
        : undefined
    const fetched =
      pending ?? (await prepareSpotifyPlaylistPages(context, options))
    preparing = false
    if (fetched.kind === 'stopped') return { outcome: 'stopped' }
    if (fetched.kind === 'checking-saved-pages') return { outcome: 'continue' }
    if (fetched.kind === 'waiting')
      return { outcome: 'continue', noProviderRequests: false }
    if (fetched.kind === 'unchanged') {
      await context.activity('Checking stored playlist membership')
      let added: number | null
      try {
        added = await context.checkpoint((tx) =>
          withOptimisticLibraryWrites(tx, () =>
            saveUnchangedPlaylist(
              tx,
              fetched,
              context.jobId,
              options.destination,
            ),
          ),
        )
      } catch (error) {
        if (!isLibraryWriteConflict(error)) throw error
        if (!pending)
          await context.checkpoint(async (tx) => {
            await tx
              .update(scrapeJob)
              .set({
                options: sql`${scrapeJob.options} || ${JSON.stringify({ unchangedPlaylist: fetched })}::jsonb`,
              })
              .where(eq(scrapeJob.id, context.jobId))
          })
        return {
          outcome: 'continue',
          noProviderRequests: publicImport || pending !== undefined,
        }
      }
      if (added === null) {
        if (publicImport) throw refused(PUBLIC_IMPORT_EDITABLE)
        if (pending)
          await context.checkpoint(async (tx) => {
            await tx
              .update(scrapeJob)
              .set({
                options: sql`${scrapeJob.options} - 'unchangedPlaylist'`,
              })
              .where(eq(scrapeJob.id, context.jobId))
          })
        return {
          outcome: 'continue',
          noProviderRequests: publicImport || pending !== undefined,
        }
      }
      if (
        exporting &&
        fetched.total !== undefined &&
        (await hasPendingAdditions(db, exporting.spotifyId))
      ) {
        preparing = true
        return await exportSpotifyPlaylistAdditions(
          context,
          exporting,
          fetched.total,
          fetched.snapshotId,
        )
      }
      return {
        outcome: 'complete',
        message: added
          ? `Added ${added} stored playlist tracks to the library.`
          : 'The playlist has not changed since the last import.',
        ...(publicImport && {
          options: {
            publicSourceRevision: fetched.publicSourceRevision ?? null,
          },
        }),
        noProviderRequests: publicImport || pending !== undefined,
      }
    }
    // Start a new invocation after the last provider page so each writer
    // slice gets its own CPU and wall-clock budget.
    if (fetched.downloaded)
      return { outcome: 'continue', noProviderRequests: publicImport }
    const name =
      fetched.target.source === 'spotify'
        ? fetched.target.name
        : LIKED_SONGS_NAME
    let wakeReconciliation = false
    let exportPending = false
    const stored = await advanceSpotifyPlaylistImportWrites(
      context,
      fetched,
      async (tx, published) => {
        const { captureJobId } = fetched
        const { playlistId, trackCount, skipped, removed } = published
        if (options.destination)
          await applyImportDestination(
            tx,
            context.jobId,
            playlistId,
            options.destination,
          )
        const [finishedLinks] = await tx
          .select({ jobId: spotifyPlaylistImportWrite.jobId })
          .from(spotifyPlaylistImportWrite)
          .where(
            and(
              eq(spotifyPlaylistImportWrite.jobId, captureJobId),
              sql`${spotifyPlaylistImportWrite.links}->>'phase' = 'done'`,
            ),
          )
        const reconciliationJobId = finishedLinks
          ? null
          : await enqueueSpotifyPlaylistReconciliation(
              tx,
              context.requestedByUserId,
              { captureJobId, playlistId, playlistName: name },
            )
        const message = [
          fetched.target.source === 'spotify' && fetched.target.observeOnly
            ? `Read ${trackCount} tracks from ${name}.`
            : `Imported ${trackCount} tracks from ${name}.`,
          ...(skipped
            ? [
                `${skipped} entries were skipped: local files, episodes or unavailable tracks.`,
              ]
            : []),
          ...(removed ? [`${removed} tracks left the track library.`] : []),
        ].join(' ')
        const result = {
          playlistId,
          trackCount,
          captureJobId,
          ...(reconciliationJobId ? { reconciliationJobId } : {}),
          ...(fetched.target.source === 'spotify' &&
            fetched.target.publicSnapshot && {
              publicSourceRevision: fetched.target.publicSourceRevision ?? null,
            }),
        }
        exportPending =
          !!exporting && (await hasPendingAdditions(tx, exporting.spotifyId))
        if (exportPending) {
          await tx
            .update(scrapeJob)
            .set({
              options: sql`${scrapeJob.options} || ${JSON.stringify(result)}::jsonb`,
            })
            .where(eq(scrapeJob.id, context.jobId))
        } else
          await completeTaskJobCheckpoint(tx, context.jobId, message, result)
        wakeReconciliation = reconciliationJobId !== null
      },
    )
    if (stored.kind === 'continue') return { outcome: 'continue' }
    if (stored.kind === 'superseded')
      throw new Error('A newer import has already updated this playlist.')
    // The job is already durable. Scheduled dispatch recovers a missed wake.
    if (wakeReconciliation)
      await wakeJobProvider(LIBRARY_JOB_PROVIDER).catch(() => undefined)
    if (exportPending && exporting && fetched.target.source === 'spotify') {
      preparing = true
      return await exportSpotifyPlaylistAdditions(
        context,
        exporting,
        fetched.total,
        fetched.target.snapshotId,
      )
    }
    return { outcome: 'checkpoint-complete' }
  } catch (error) {
    if (error instanceof JobExecutionControlError) throw error
    if (!preparing || input.savedPagesOnly === true || input.publicSnapshot)
      throw error
    await context.assertActive()
    return { outcome: 'failed', error }
  }
}
