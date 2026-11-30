import { spotifyAlbumIdSql } from '@/lib/spotify-album-id-sql'
import { and, eq, inArray, isNull, ne, or, sql } from 'drizzle-orm'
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
import {
  createStableId,
  parseOptionalDate,
  slugifyParts,
} from '@/lib/media-utils'
import {
  SpotifyIdSchema,
  SpotifyPlaylistSchema,
  SpotifyTrackEntriesPageSchema,
  normalizeSpotifyTrackEntry,
  spotifyArtworkUrl,
  spotifyJson,
  spotifyTrackMention,
  type SpotifyLibraryTrack,
  type SpotifyRequest,
} from '@/lib/spotify-api'
import {
  libraryTrack,
  catalogObservation,
  mediaItem,
  playlist,
  playlistItem,
} from '@/schemas/db'
import {
  spotifyTrackBilling,
  replaceSpotifyArtistCredits,
} from './spotify-artist-credits'
import {
  observeCatalogOccurrence,
  resolveCatalogReferences,
} from './catalog-discoveries'
import {
  discoveryCoreBasis,
  discoveryCoreBlocked,
  markCoreSpotifyProjections,
  recordDiscoveryCoreMatch,
  resolveSpotifyRecordingGaps,
} from './catalog-core-discoveries'
import { latestCatalogResponseId } from './music-catalog-observations'
import { createTaskJob, type TaskJobContext, type TaskJobResult } from './jobs'
import { getLastfmAccount } from './lastfm-scrobbles'
import { loadPlaylistSummaries } from './playlist-directory'
import {
  lockLibraryTrackWrites,
  removeOrphanTracks,
} from './album-library-tracks'
import { spotifyOperation, spotifyPlaylistToken } from './spotify-oauth'
import {
  LIKED_SONGS_KEY,
  LIKED_SONGS_NAME,
  NOT_IMPORTABLE,
  PLAYLIST_KEY_PREFIX,
  latestSpotifyJobs,
  playlistGroupKey,
  playlistUrl,
  readSpotifyPlaylistListing,
  refused,
  requirePlaylistAccess,
  storedSummary,
} from './spotify-playlist-state'
import { recordTrackIsrcs } from './track-isrcs'
import { refreshTrackLinks } from './track-links'
import { observeSpotifyPlaylistPageBatch } from './spotify-playlist-observations'

const WRITE_BATCH = 500
const StoredSpotifyArtistCreditsSchema = z.array(
  z.object({ id: SpotifyIdSchema, name: z.string() }),
)
const StoredSpotifyArtistBillingSchema = z.array(
  z.object({ id: SpotifyIdSchema.optional(), name: z.string() }),
)

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0]

const PlaylistTargetSchema = z.object({
  source: z.literal('spotify'),
  spotifyId: SpotifyIdSchema,
  name: z.string().min(1).max(500),
  ownerName: z.string().nullable(),
  description: z.string().nullable(),
  artworkUrl: z.string().url().nullable(),
  snapshotId: z.string().nullable(),
  observeOnly: z.boolean().optional(),
})
const LikedTargetSchema = z.object({ source: z.literal('spotify-liked') })
const TargetSchema = z.discriminatedUnion('source', [
  PlaylistTargetSchema,
  LikedTargetSchema,
])
const Queued = { userId: z.string().min(1), groupKey: z.string().min(1) }
const OptionsSchema = z.discriminatedUnion('source', [
  PlaylistTargetSchema.extend(Queued),
  LikedTargetSchema.extend(Queued),
])
export type PlaylistTarget = z.infer<typeof TargetSchema>

const groupKey = (target: PlaylistTarget) =>
  playlistGroupKey(target.source === 'spotify' ? target.spotifyId : null)

/** Pages Spotify returns for a list of `total` entries; an empty list is one page. */
export const pagesFor = (total: number) =>
  Math.max(1, Math.ceil(total / SPOTIFY_PLAYLIST_PAGE_SIZE))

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
  await requirePlaylistAccess(userId)
  return { ...target, userId, groupKey: groupKey(target) }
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

/** Marks a playlist the account can no longer change or read. */
export async function markPlaylistNotEditable(spotifyId: string) {
  await db
    .update(playlist)
    .set({ spotifyEditable: false })
    .where(eq(playlist.spotifyId, spotifyId))
}

/**
 * Reads a playlist's details. Spotify includes its items only for a playlist
 * the account owns or collaborates on, so their absence means the contents
 * must not be requested.
 */
export async function readSpotifyPlaylist(
  request: SpotifyRequest,
  token: string,
  spotifyId: string,
) {
  const data = SpotifyPlaylistSchema.parse(
    await spotifyJson(request, token, `playlists/${spotifyId}`),
  )
  if (data.id !== spotifyId) throw refused('Spotify returned another playlist.')
  return {
    name: data.name.trim().slice(0, 500) || 'Untitled playlist',
    ownerName: data.owner?.display_name?.trim() || null,
    description: data.description?.trim() || null,
    artworkUrl: spotifyArtworkUrl(data.images),
    snapshotId: data.snapshot_id ?? null,
    readable: data.items !== undefined,
    total: data.items?.total ?? 0,
  }
}

type PlaylistOccurrence = { position: number } & (
  | { track: SpotifyLibraryTrack; mention?: never }
  | {
      track?: never
      mention: NonNullable<ReturnType<typeof spotifyTrackMention>>
    }
)
export type PlaylistPage = {
  page: number
  total: number
  responseId?: string
  entries: PlaylistOccurrence[]
}
type Fetched = {
  entries: SpotifyLibraryTrack[]
  skipped: number
  pages: PlaylistPage[]
}

export function spotifyPlaylistOccurrences(
  items: z.infer<typeof SpotifyTrackEntriesPageSchema>['items'],
  offset: number,
) {
  return items.flatMap((entry, index): PlaylistOccurrence[] => {
    const position = offset + index + 1
    const normalized = normalizeSpotifyTrackEntry(entry)
    if (normalized.track) return [{ position, track: normalized.track }]
    const mention = spotifyTrackMention(entry)
    return mention ? [{ position, mention }] : []
  })
}

export { observeSpotifyPlaylistPage } from './spotify-playlist-observations'

const overLimit = (action: string) =>
  refused(
    `The playlist has more than ${SPOTIFY_PLAYLIST_ITEM_LIMIT.toLocaleString('en')} tracks, which is more than one import reads. ${action}`,
  )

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

type Imported =
  | { unchanged: true; spotifyId: string; admitTracks: boolean }
  | ({ unchanged: false; target: PlaylistTarget } & Fetched)

/**
 * Asks Spotify for a playlist's current version first, so an unchanged
 * playlist costs one request and a playlist the account can no longer read
 * is never requested.
 */
async function fetchTracks(
  context: TaskJobContext,
  options: z.infer<typeof OptionsSchema>,
): Promise<Imported | null> {
  return spotifyOperation(async (request) => {
    const token = await spotifyPlaylistToken(options.userId, request)
    if (options.source === 'spotify-liked') {
      const fetched = await readSpotifyTrackEntries(
        context,
        request,
        token,
        'me/tracks',
        null,
      )
      return fetched && { unchanged: false, target: options, ...fetched }
    }
    const current = await readSpotifyPlaylist(request, token, options.spotifyId)
    if (!current.readable) {
      await markPlaylistNotEditable(options.spotifyId)
      throw refused(NOT_IMPORTABLE)
    }
    const [stored] = await db
      .select({ snapshotId: playlist.snapshotId })
      .from(playlist)
      .where(eq(playlist.spotifyId, options.spotifyId))
    if (stored?.snapshotId && stored.snapshotId === current.snapshotId)
      return {
        unchanged: true,
        spotifyId: options.spotifyId,
        admitTracks: !options.observeOnly,
      }
    if (current.total > SPOTIFY_PLAYLIST_ITEM_LIMIT)
      throw overLimit('Nothing was imported.')
    const fetched = await readSpotifyTrackEntries(
      context,
      request,
      token,
      `playlists/${options.spotifyId}/items`,
      current.total,
    )
    return (
      fetched && {
        unchanged: false,
        target: {
          source: 'spotify',
          spotifyId: options.spotifyId,
          name: current.name,
          ownerName: current.ownerName,
          description: current.description,
          artworkUrl: current.artworkUrl,
          snapshotId: current.snapshotId,
          observeOnly: options.observeOnly,
        },
        ...fetched,
      }
    )
  }, context.jobId)
}

async function uniquePlaylistName(
  tx: Transaction,
  playlistId: string,
  name: string,
  ownerName: string | null,
) {
  const taken = new Set(
    (
      await tx
        .select({ name: playlist.name })
        .from(playlist)
        .where(and(eq(playlist.kind, 'playlist'), ne(playlist.id, playlistId)))
    ).map((row) => row.name),
  )
  if (!taken.has(name)) return name
  const owned = ownerName ? `${name} (${ownerName})` : null
  if (owned && !taken.has(owned)) return owned
  for (let suffix = 2; ; suffix += 1)
    if (!taken.has(`${name} (${suffix})`)) return `${name} (${suffix})`
}

async function resolvePlaylist(tx: Transaction, target: PlaylistTarget) {
  const [stored] = await tx
    .select({ id: playlist.id, source: playlist.source })
    .from(playlist)
    .where(
      target.source === 'spotify'
        ? eq(playlist.spotifyId, target.spotifyId)
        : eq(playlist.source, LIKED_SONGS_KEY),
    )
  const name = target.source === 'spotify' ? target.name : LIKED_SONGS_NAME
  // A playlist that came with the legacy library keeps its album members.
  const [legacy] = stored?.source
    ? []
    : await tx
        .select({ id: playlist.id })
        .from(playlist)
        .where(
          and(
            eq(playlist.name, name),
            eq(playlist.kind, 'playlist'),
            isNull(playlist.source),
            isNull(playlist.catalogProvider),
          ),
        )
  const id =
    legacy?.id ?? stored?.id ?? createStableId('playlist', groupKey(target))
  if (legacy && stored && stored.id !== id) {
    await tx
      .update(catalogObservation)
      .set({ targetId: id })
      .where(
        and(
          eq(catalogObservation.targetKind, 'playlist'),
          eq(catalogObservation.targetId, stored.id),
        ),
      )
    await tx
      .update(catalogObservation)
      .set({ subjectId: id })
      .where(
        and(
          eq(catalogObservation.subjectKind, 'playlist'),
          eq(catalogObservation.subjectId, stored.id),
        ),
      )
    await observeCatalogOccurrence(
      tx,
      { kind: 'playlist', id },
      {
        provider: 'spotify',
        operation: 'playlist-identity',
        occurrenceKey: stored.id,
        subjectKind: 'playlist',
        subjectId: stored.id,
      },
    )
    await tx.delete(playlist).where(eq(playlist.id, stored.id))
  }
  const now = new Date()
  const values = {
    name: legacy
      ? name
      : await uniquePlaylistName(
          tx,
          id,
          name,
          target.source === 'spotify' ? target.ownerName : null,
        ),
    source: target.source,
    addedToLibrary: true,
    catalogProvider: target.source === 'spotify' ? 'spotify' : null,
    catalogExternalId: target.source === 'spotify' ? target.spotifyId : null,
    spotifyId: target.source === 'spotify' ? target.spotifyId : null,
    ownerName: target.source === 'spotify' ? target.ownerName : null,
    description: target.source === 'spotify' ? target.description : null,
    artworkUrl: target.source === 'spotify' ? target.artworkUrl : null,
    spotifyUrl:
      target.source === 'spotify' ? playlistUrl(target.spotifyId) : null,
    snapshotId: target.source === 'spotify' ? target.snapshotId : null,
    importedAt: now,
    checkedAt: now,
    spotifyEditable: true,
  }
  await tx
    .insert(playlist)
    .values({ id, kind: 'playlist', ...values })
    .onConflictDoUpdate({ target: playlist.id, set: values })
  return id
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

/** Resolve recording identities at the import boundary, under the library writer lock. */
export async function resolveSpotifyImportRecordings(
  tx: Transaction,
  tracks: (SpotifyTrackMatchInput & {
    durationSec: number | null
    isrc: string | null
  })[],
) {
  const ids = new Map<string, string>()
  const blocked = new Set<string>()
  const preserved = new Set<string>()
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
    for (const { id } of available) {
      const [native, other] = candidates.get(id) ?? []
      if (native && !other) {
        ids.set(native, id)
        preserved.add(id)
      }
    }
    for (const natives of candidates.values())
      for (const native of natives) if (!ids.has(native)) blocked.add(native)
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
  await tx.execute(sql`
    update library_track lt set date_added = dates.added_at
    from library_track base
    left join (
      select media_item_id, min(added_at) as added from (
        select media_item_id, added_at from playlist_item
        where admits_to_library
        ${trackIds ? sql`and ${inArray(playlistItem.mediaItemId, trackIds)}` : sql``}
        union all
        select l.track_media_item_id, s.listened_at
        from lastfm_track_source l join lastfm_scrobble s
          on s.username = l.username and s.artist_key = l.artist_key and s.track_key = l.track_key
        ${trackIds ? sql`where ${inArray(sql`l.track_media_item_id`, trackIds)}` : sql``}
        union all
        select t.track_media_item_id, a.date_added
        from track t join album a on a.media_item_id = t.album_media_item_id
        join media_item saved on saved.id = a.media_item_id and saved.in_library
        ${trackIds ? sql`where ${inArray(sql`t.track_media_item_id`, trackIds)}` : sql``}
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
      ${trackIds ? sql`and ${inArray(sql`lt.media_item_id`, trackIds)}` : sql``}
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

async function storeImport(
  target: PlaylistTarget,
  tracks: SpotifyLibraryTrack[],
  pages: PlaylistPage[],
  context: TaskJobContext,
) {
  const { jobId } = context
  await context.activity('Waiting for library writes')
  return db.transaction(async (tx) => {
    // One import writes at a time, so two cannot both judge a track orphaned.
    await lockLibraryTrackWrites(tx)
    await context.activity('Matching playlist tracks to the library')
    const playlistId = await resolvePlaylist(tx, target)
    const artistCreditsSource = {
      source: target.source,
      playlistId,
      jobId,
      recordedAt: new Date().toISOString(),
    }
    const observeOnly =
      target.source === 'spotify' && target.observeOnly === true
    const {
      ids: knownIds,
      discoveries: coreInputs,
      preserved,
    } = await resolveSpotifyImportRecordings(tx, tracks)
    await markCoreSpotifyProjections(
      tx,
      coreInputs.flatMap((media) => {
        const id = knownIds.get(media.externalId)
        return id && discoveryCoreBasis(media, id)
          ? [{ kind: 'track', id, externalId: media.externalId }]
          : []
      }),
    )
    const idForTrack = (id: string) =>
      knownIds.get(id) ?? spotifyTrackItemId(id)
    await context.activity('Saving track details', {
      done: 0,
      total: tracks.length,
      unit: 'tracks',
    })
    for (let start = 0; start < tracks.length; start += WRITE_BATCH) {
      await context.assertActive()
      const batch = tracks.slice(start, start + WRITE_BATCH)
      const isConfirmed = sql<boolean>`
        ${mediaItem.metadata} #>> '{spotifyTrackSearch,spotifyTrackId}' = ${libraryTrack.spotifyTrackId}
      `
      const hasCoreEvidence = sql<boolean>`(${mediaItem.sourceLabel} is distinct from 'spotify' and exists (
        select 1 from musicbrainz_core_match core where core.media_item_id = ${mediaItem.id}
      ))`
      const known = await tx
        .select({
          id: mediaItem.id,
          spotifyTrackId: libraryTrack.spotifyTrackId,
          confirmed: sql<boolean>`coalesce(${isConfirmed}, false)`,
          hasCoreEvidence,
          hasArtists: sql<boolean>`exists (select from media_credit c where c.media_item_id = ${mediaItem.id} and c.role = 'artist')`,
          artistCredits: sql<unknown>`${mediaItem.metadata}->'spotifyArtistCredits'`,
          artistBilling: sql<unknown>`${mediaItem.metadata}->'spotifyArtistBilling'`,
        })
        .from(libraryTrack)
        .innerJoin(mediaItem, eq(mediaItem.id, libraryTrack.mediaItemId))
        .where(
          and(
            inArray(
              mediaItem.id,
              batch.map(({ spotifyTrackId }) => idForTrack(spotifyTrackId)),
            ),
            or(
              isConfirmed,
              hasCoreEvidence,
              inArray(
                mediaItem.id,
                batch
                  .map((track) => idForTrack(track.spotifyTrackId))
                  .filter((id) => preserved.has(id)),
              ),
              inArray(
                libraryTrack.spotifyTrackId,
                batch
                  .filter(({ artistCredits }) => !artistCredits.length)
                  .map(({ spotifyTrackId }) => spotifyTrackId),
              ),
            ),
          ),
        )
      const confirmedIds = new Set(
        known.filter(({ confirmed }) => confirmed).map(({ id }) => id),
      )
      const priorBilling = new Map(known.map((track) => [track.id, track]))
      const bridged = new Set(
        batch.flatMap(({ spotifyTrackId }) => {
          const id = idForTrack(spotifyTrackId)
          return preserved.has(id) || priorBilling.get(id)?.hasCoreEvidence
            ? [id]
            : []
        }),
      )
      const preserveReviewed = inArray(mediaItem.id, [
        ...bridged,
        ...confirmedIds,
      ])
      const preserveRecording = inArray(libraryTrack.mediaItemId, [...bridged])
      const items = batch.map((track): typeof mediaItem.$inferInsert => {
        const id = idForTrack(track.spotifyTrackId)
        return {
          id,
          mediaType: 'track',
          inLibrary: !observeOnly,
          slug: slugifyParts(track.title, id),
          title: track.title,
          artworkUrl: track.artworkUrl,
          releaseDate: parseOptionalDate(track.releaseDate),
          sourceLabel: 'spotify',
          metadata: track.artistCredits.length
            ? {
                spotifyArtistCredits: track.artistCredits,
                spotifyArtistBilling: track.artistBilling ?? null,
                spotifyArtistCreditsSource: artistCreditsSource,
              }
            : {},
        }
      })
      await tx
        .insert(mediaItem)
        .values(items)
        .onConflictDoUpdate({
          target: mediaItem.id,
          set: {
            title: sql`case when ${preserveReviewed} then ${mediaItem.title} else excluded.title end`,
            artworkUrl: sql`case when ${preserveReviewed} then ${mediaItem.artworkUrl} else excluded.artwork_url end`,
            sourceLabel: sql`case when ${preserveReviewed} then ${mediaItem.sourceLabel} else excluded.source_label end`,
            metadata: sql`case when ${inArray(mediaItem.id, [...bridged])} then ${mediaItem.metadata}
              else coalesce(${mediaItem.metadata}, '{}'::jsonb) || excluded.metadata end`,
            releaseDate: sql`case when ${preserveReviewed} then ${mediaItem.releaseDate} else excluded.release_date end`,
            updatedAt: new Date(),
            inLibrary: sql`${mediaItem.inLibrary} or excluded.in_library`,
          },
        })
      await recordTrackIsrcs(
        tx,
        batch.map((track) => ({
          mediaItemId: idForTrack(track.spotifyTrackId),
          isrc: track.isrc,
          provider: 'spotify',
          source: { kind: 'spotify-playlist-import', jobId },
        })),
      )
      // The playlist records provider evidence and membership for all tracks.
      // A confirmed ID already has its own library metadata and display credits.
      const imports = batch.filter(
        (track) => !confirmedIds.has(idForTrack(track.spotifyTrackId)),
      )
      if (imports.length) {
        await tx
          .insert(libraryTrack)
          .values(
            imports.map((track) => ({
              mediaItemId: idForTrack(track.spotifyTrackId),
              spotifyTrackId: track.spotifyTrackId,
              isrc: track.isrc,
              durationSec: track.durationSec,
              spotifyUrl: `https://open.spotify.com/track/${track.spotifyTrackId}`,
              albumName: track.albumName,
              spotifyAlbumId: track.spotifyAlbumId,
            })),
          )
          .onConflictDoUpdate({
            target: libraryTrack.mediaItemId,
            set: {
              spotifyTrackId: sql`excluded.spotify_track_id`,
              spotifyUrl: sql`excluded.spotify_url`,
              isrc: sql`case when ${preserveRecording} then coalesce(${libraryTrack.isrc}, excluded.isrc) else coalesce(excluded.isrc, ${libraryTrack.isrc}) end`,
              durationSec: sql`case when ${preserveRecording} then coalesce(${libraryTrack.durationSec}, excluded.duration_sec) else excluded.duration_sec end`,
              albumName: sql`case when ${preserveRecording} then coalesce(${libraryTrack.albumName}, excluded.album_name) else excluded.album_name end`,
              spotifyAlbumId: sql`case when ${preserveRecording} then coalesce(${libraryTrack.spotifyAlbumId}, excluded.spotify_album_id) else excluded.spotify_album_id end`,
              updatedAt: new Date(),
            },
          })
        await replaceSpotifyTrackCredits(
          tx,
          imports
            .filter((track) => {
              const id = idForTrack(track.spotifyTrackId)
              return !bridged.has(id) || !priorBilling.get(id)?.hasArtists
            })
            .map((track) => {
              const id = idForTrack(track.spotifyTrackId)
              const prior = priorBilling.get(id)
              const stored = StoredSpotifyArtistCreditsSchema.safeParse(
                prior?.artistCredits,
              ).data
              const billing = StoredSpotifyArtistBillingSchema.safeParse(
                prior?.artistBilling,
              ).data
              const storedNames = [
                ...new Set((billing ?? stored)?.map(({ name }) => name)),
              ]
              const useStored =
                !track.artistCredits.length &&
                prior?.spotifyTrackId === track.spotifyTrackId &&
                storedNames.length === track.artists.length &&
                storedNames.every(
                  (name, index) => name === track.artists[index],
                )
              return {
                id,
                artists: track.artists,
                artistCredits: useStored ? stored : track.artistCredits,
                artistBilling: useStored ? billing : track.artistBilling,
              }
            }),
        )
      }
      await context.activity('Saving track details', {
        done: start + batch.length,
        total: tracks.length,
        unit: 'tracks',
      })
    }
    await context.activity('Saving playlist membership')
    const admittingTrackIds = observeOnly
      ? new Set(
          (
            await tx
              .select({ id: playlistItem.mediaItemId })
              .from(playlistItem)
              .where(
                and(
                  eq(playlistItem.playlistId, playlistId),
                  eq(playlistItem.admitsToLibrary, true),
                ),
              )
          ).map(({ id }) => id),
        )
      : null
    await tx.execute(sql`
      delete from playlist_item pi using library_track lt
      where pi.playlist_id = ${playlistId}
        and lt.media_item_id = pi.media_item_id`)
    for (let start = 0; start < tracks.length; start += WRITE_BATCH)
      await tx.insert(playlistItem).values(
        tracks.slice(start, start + WRITE_BATCH).map((track, index) => ({
          playlistId,
          mediaItemId: idForTrack(track.spotifyTrackId),
          position: start + index + 1,
          admitsToLibrary:
            admittingTrackIds?.has(idForTrack(track.spotifyTrackId)) ?? true,
          addedAt: parseOptionalDate(track.addedAt),
        })),
      )
    const snapshot = target.source === 'spotify' ? target.snapshotId : null
    await observeCatalogOccurrence(
      tx,
      { kind: 'playlist', id: playlistId },
      {
        provider: 'spotify',
        operation: 'playlist-contents',
        occurrenceKey: snapshot ?? jobId,
        jobId,
        details: {
          snapshot,
          version: jobId,
          complete: true,
          total: pages[0]?.total ?? 0,
        },
      },
    )
    await context.activity('Recording playlist source evidence', {
      done: 0,
      total: pages.length,
      unit: 'pages',
    })
    for (const [index, page] of pages.entries()) {
      await context.assertActive()
      await observeSpotifyPlaylistPageBatch(tx, playlistId, page, {
        jobId,
        snapshot,
        complete: true,
      })
      await context.activity('Recording playlist source evidence', {
        done: index + 1,
        total: pages.length,
        unit: 'pages',
      })
    }
    for (const media of coreInputs)
      await recordDiscoveryCoreMatch(
        tx,
        media,
        idForTrack(media.externalId),
        jobId,
      )
    await context.activity('Checking tracks removed from playlists')
    const removed = await removeOrphanTracks(tx)
    await context.activity('Updating track added dates')
    await refreshTrackAddedDates(tx)
    await context.assertActive()
    return { playlistId, removed }
  })
}

/**
 * One import job: reads every track of a playlist or of Liked Songs, replaces
 * the stored playlist with them, then relinks tracks to albums and scrobbles.
 * Nothing is stored unless every page was read. An unchanged playlist only
 * records the check.
 */
export async function runSpotifyPlaylistImport(
  context: TaskJobContext,
  input: Record<string, unknown>,
): Promise<TaskJobResult> {
  try {
    const options = OptionsSchema.parse(input)
    await context.assertActive()
    await context.activity('Checking the Spotify playlist')
    const fetched = await fetchTracks(context, options)
    if (!fetched || !(await context.isActive())) return { outcome: 'stopped' }
    if (fetched.unchanged) {
      await context.activity('Checking stored playlist membership')
      const added = await db.transaction(async (tx) => {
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
    const stored = await storeImport(
      fetched.target,
      fetched.entries,
      fetched.pages,
      context,
    )
    await context.log('info', 'Playlist membership and source evidence saved.')
    await refreshTrackLinks(
      await getLastfmAccount(),
      'playlist-import',
      context.activity,
    )
    const name =
      fetched.target.source === 'spotify'
        ? fetched.target.name
        : LIKED_SONGS_NAME
    return {
      outcome: 'complete',
      message: [
        fetched.target.source === 'spotify' && fetched.target.observeOnly
          ? `Read ${fetched.entries.length} tracks from ${name}.`
          : `Imported ${fetched.entries.length} tracks from ${name}.`,
        ...(fetched.skipped
          ? [
              `${fetched.skipped} entries were skipped: local files, episodes or unavailable tracks.`,
            ]
          : []),
        ...(stored.removed
          ? [`${stored.removed} tracks left the track library.`]
          : []),
      ].join(' '),
      options: {
        playlistId: stored.playlistId,
        trackCount: fetched.entries.length,
      },
    }
  } catch (error) {
    if (!(await context.isActive())) return { outcome: 'stopped' }
    return { outcome: 'failed', error }
  }
}
