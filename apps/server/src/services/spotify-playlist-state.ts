import { and, desc, eq, inArray, sql } from 'drizzle-orm'
import { z } from 'zod'
import {
  getJobActivityStage,
  getJobProgress,
  LIBRARY_JOB_PROVIDER,
} from '@repo/schemas/job'
import {
  PlaylistDuplicatePolicySchema,
  PlaylistSyncScheduleSchema,
  SPOTIFY_PLAYLIST_IMPORT_TASK,
  SpotifyPlaylistJobSchema,
  type PlaylistSync,
  type PlaylistSummary,
  type SpotifyPlaylistJob,
} from '@repo/schemas/tracks'
import { db } from '@/lib/db'
import { nextPlaylistSyncAt } from '@/lib/playlist-sync'
import { ServerError } from '@/lib/error'
import { SpotifyIdSchema } from '@/lib/spotify-api'
import { playlist, scrapeJob, spotifyPlaylistListing } from '@/schemas/db'
import { getSpotifyAccountStatus } from './spotify-oauth'
import type { PublicSpotifyImportSnapshot } from './spotify-public-playlist-import'

export const LIKED_SONGS_KEY = 'spotify-liked'
export const PLAYLIST_KEY_PREFIX = 'spotify:'
export const LIKED_SONGS_NAME = 'Liked Songs'
const PUBLIC_SNAPSHOT_PREFIX = 'public:'
export const NOT_IMPORTABLE =
  'Spotify returns tracks for playlists the account owns or collaborates on. Only verified public playlists can use a public source.'
export const PUBLIC_IMPORT_EDITABLE =
  'Import this playlist from Spotify playlists.'
export const PUBLIC_SYNC_ACCOUNT_IMPORT =
  'This playlist syncs through the Spotify account. Use Sync now in its Sources.'

export function refused(message: string) {
  return new ServerError({ statusCode: 422, message })
}

/** The import job group of a Spotify playlist, or of Liked Songs. */
export const playlistGroupKey = (spotifyId: string | null) =>
  spotifyId === null ? LIKED_SONGS_KEY : `${PLAYLIST_KEY_PREFIX}${spotifyId}`

export const publicSpotifyImportSnapshotKey = (
  snapshot: Pick<PublicSpotifyImportSnapshot, 'provider' | 'version'>,
) => `${PUBLIC_SNAPSHOT_PREFIX}${snapshot.provider}:${snapshot.version}`

export const isPublicSpotifyImportSnapshot = (snapshotId?: string | null) =>
  snapshotId?.startsWith(PUBLIC_SNAPSHOT_PREFIX) === true

type SyncRow = {
  source: string | null
  spotifyId: string | null
  snapshotId?: string | null
  syncSchedule: string
  checkedAt: Date | null
  importedAt: Date | null
  /** A public playlist kept outside the library's imports, read through its selected source. */
  publicSnapshot?: boolean
  duplicatePolicy?: string
  /** Additions waiting for the next sync. */
  pendingAdditions?: number
  lastPendingAt?: Date | null
}

/** The import job group of a stored playlist; null for a legacy-only playlist. */
export const storedGroupKey = (row: Pick<SyncRow, 'source' | 'spotifyId'>) =>
  row.source === 'spotify-liked'
    ? playlistGroupKey(null)
    : row.source === 'spotify' && row.spotifyId
      ? playlistGroupKey(row.spotifyId)
      : null

/**
 * The import job group shown with a playlist: a stored playlist's group, or
 * the group a public import of a not yet imported Spotify playlist joins.
 */
export const playlistJobGroupKey = (
  row: Pick<SyncRow, 'source' | 'spotifyId'>,
) =>
  storedGroupKey(row) ??
  (row.source === null && row.spotifyId
    ? playlistGroupKey(row.spotifyId)
    : null)

/** Imported, or importable, through the playlist's selected public source. */
function publicImport(row: SyncRow) {
  return (
    isPublicSpotifyImportSnapshot(row.snapshotId) ||
    (row.source === null &&
      row.spotifyId !== null &&
      row.publicSnapshot === true)
  )
}

/** The sync block of a stored playlist. */
export function playlistSync(
  row: SyncRow,
  job: SpotifyPlaylistJob | null,
): PlaylistSync {
  const syncable =
    storedGroupKey(row) !== null &&
    !isPublicSpotifyImportSnapshot(row.snapshotId)
  const schedule = PlaylistSyncScheduleSchema.catch('off').parse(
    row.syncSchedule,
  )
  return {
    syncable,
    publicImport: publicImport(row),
    schedule,
    lastCheckedAt: (row.checkedAt ?? row.importedAt)?.toISOString() ?? null,
    nextScheduledAt:
      nextPlaylistSyncAt({
        syncable,
        schedule,
        checkedAt: row.checkedAt,
        importedAt: row.importedAt,
        lastPendingAt: row.lastPendingAt,
        jobStatus: job?.status ?? null,
      })?.toISOString() ?? null,
    job,
    ...(row.duplicatePolicy !== undefined && {
      duplicatePolicy: PlaylistDuplicatePolicySchema.catch('skip').parse(
        row.duplicatePolicy,
      ),
    }),
    ...(row.pendingAdditions !== undefined && {
      pendingAdditions: row.pendingAdditions,
    }),
  }
}

export const playlistUrl = (spotifyId: string) =>
  `https://open.spotify.com/playlist/${spotifyId}`

export async function requirePlaylistAccess(userId: string) {
  const status = await getSpotifyAccountStatus(userId)
  if (!status.configured)
    throw refused(
      'Spotify is not configured. Configure and connect the account first.',
    )
  if (!status.connected)
    throw refused('Connect a Spotify account before reading playlists')
  if (!status.playlists)
    throw refused(
      'Reconnect the Spotify account to allow playlist access. The current connection does not include it.',
    )
  return status
}

/** The latest job of a Spotify task in each job group, with its progress. */
export async function latestSpotifyJobs(
  task: string,
  groupKeys?: string[],
  albumId?: string,
) {
  const groupKey = sql<string>`${scrapeJob.options}->>'groupKey'`
  const latest = new Map<
    string,
    { job: SpotifyPlaylistJob; options: Record<string, unknown> }
  >()
  if (groupKeys?.length === 0) return latest
  const jobs = await db
    .selectDistinctOn([groupKey], {
      id: scrapeJob.id,
      provider: scrapeJob.provider,
      status: scrapeJob.status,
      errorMessage: scrapeJob.errorMessage,
      finishedAt: scrapeJob.finishedAt,
      options: scrapeJob.options,
      groupKey,
    })
    .from(scrapeJob)
    .where(
      and(
        task === SPOTIFY_PLAYLIST_IMPORT_TASK
          ? inArray(scrapeJob.provider, ['spotify', LIBRARY_JOB_PROVIDER])
          : eq(scrapeJob.provider, 'spotify'),
        sql`${scrapeJob.options}->>'task' = ${task}`,
        groupKeys ? inArray(groupKey, groupKeys) : undefined,
        albumId === undefined
          ? undefined
          : sql`${scrapeJob.options}->>'albumId' = ${albumId}`,
      ),
    )
    .orderBy(groupKey, desc(scrapeJob.createdAt), desc(scrapeJob.id))
  for (const job of jobs) {
    const key = z.string().safeParse(job.groupKey)
    if (key.success)
      latest.set(key.data, {
        job: SpotifyPlaylistJobSchema.parse({
          jobId: job.id,
          ...(task === SPOTIFY_PLAYLIST_IMPORT_TASK &&
            job.status === 'queued' && {
              provider: job.provider,
            }),
          status: job.status,
          errorMessage: job.errorMessage,
          finishedAt: job.finishedAt?.toISOString() ?? null,
          progress: getJobProgress(job.options),
          activity: getJobActivityStage(job.options),
        }),
        options: job.options,
      })
  }
  return latest
}

export async function listStoredSpotifyImports(spotifyIds: string[]) {
  if (!spotifyIds.length) return []
  return db
    .select({
      id: playlist.id,
      spotifyId: playlist.spotifyId,
      snapshotId: playlist.snapshotId,
      publicSourceRevision: sql<
        string | null
      >`case when ${playlist.snapshotId} like ${PUBLIC_SNAPSHOT_PREFIX + '%'} then (
        select evidence.details->>'publicSourceRevision'
        from catalog_observation evidence
        where evidence.target_kind = 'playlist' and evidence.target_id = playlist.id
          and evidence.provider = 'spotify' and evidence.operation = 'playlist-contents'
          and evidence.details->>'snapshot' = playlist.snapshot_id
          and evidence.details->'complete' = 'true'::jsonb
        order by evidence.observed_at desc, evidence.id desc limit 1
      ) end`,
    })
    .from(playlist)
    .where(
      and(
        eq(playlist.kind, 'playlist'),
        eq(playlist.source, 'spotify'),
        inArray(playlist.spotifyId, spotifyIds),
      ),
    )
}

export const storedSummary = (summary: PlaylistSummary) => ({
  playlistId: summary.id,
  importedAt: summary.importedAt,
  trackCount: summary.trackCount,
  summary,
})

/** One playlist as the listing job stored it. */
export const ListedPlaylistSchema = z.object({
  spotifyId: SpotifyIdSchema,
  name: z.string().min(1).max(500),
  ownerName: z.string().nullable(),
  description: z.string().nullable(),
  artworkUrl: z.string().url().nullable(),
  snapshotId: z.string().nullable(),
  importable: z.boolean(),
  public: z.boolean().nullish(),
  trackTotal: z.number().int().nonnegative(),
})
export type ListedPlaylist = z.infer<typeof ListedPlaylistSchema>

export function requiresPublicPlaylistSource(item: ListedPlaylist) {
  return !item.importable && item.public === true
}

/** Public imports must leave owned or collaborative playlists to Spotify. */
export async function requirePublicSpotifyImportEligibility(
  userId: string,
  spotifyId: string,
  reader: Pick<typeof db, 'select'> = db,
) {
  const [editable] = await reader
    .select({ id: playlist.id })
    .from(playlist)
    .where(
      and(
        eq(playlist.spotifyId, spotifyId),
        eq(playlist.source, 'spotify'),
        eq(playlist.spotifyEditable, true),
      ),
    )
    .limit(1)
  if (editable) throw refused(PUBLIC_IMPORT_EDITABLE)
  const [listed] = await reader
    .select({
      editable: sql<boolean>`${spotifyPlaylistListing.playlists} @> ${JSON.stringify([{ spotifyId, importable: true }])}::jsonb`,
      private: sql<boolean>`${spotifyPlaylistListing.playlists} @> ${JSON.stringify([{ spotifyId, public: false }])}::jsonb`,
    })
    .from(spotifyPlaylistListing)
    .where(eq(spotifyPlaylistListing.userId, userId))
  if (listed?.editable) throw refused(PUBLIC_IMPORT_EDITABLE)
  if (listed?.private) throw refused(NOT_IMPORTABLE)
}

/**
 * A public sync reads the playlist again and replaces its contents, so it must
 * not take over a playlist the Spotify account imports and schedules.
 */
export async function requireNoAccountImport(
  spotifyId: string,
  reader: Pick<typeof db, 'select'> = db,
) {
  const [stored] = await reader
    .select({ snapshotId: playlist.snapshotId })
    .from(playlist)
    .where(
      and(eq(playlist.spotifyId, spotifyId), eq(playlist.source, 'spotify')),
    )
    .limit(1)
  if (stored && !isPublicSpotifyImportSnapshot(stored.snapshotId))
    throw refused(PUBLIC_SYNC_ACCOUNT_IMPORT)
}

/** The account's stored playlist list; no Spotify requests. */
export async function readSpotifyPlaylistListing(userId: string) {
  const [row] = await db
    .select()
    .from(spotifyPlaylistListing)
    .where(eq(spotifyPlaylistListing.userId, userId))
  return row
    ? {
        playlists: z.array(ListedPlaylistSchema).parse(row.playlists),
        listedAt: row.listedAt,
      }
    : null
}
