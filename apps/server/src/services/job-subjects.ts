import { and, eq, inArray, sql } from 'drizzle-orm'
import { z } from 'zod'
import { getJobTask, type Job, type JobSubject } from '@repo/schemas/job'
import { ALBUM_ADMISSION_METADATA_TASK } from '@repo/schemas/album-admission'
import { LASTFM_TRACK_STATS_TASK } from '@repo/schemas/lastfm'
import {
  SOUNDCHARTS_PLACEMENTS_TASK,
  SOUNDCHARTS_SNAPSHOT_TASK,
  SPOTIFY_LISTING_TASK,
} from '@repo/schemas/soundcharts'
import { SPOTIFY_TRACK_ALBUM_LOOKUP_TASK } from '@repo/schemas/spotify-album-reference'
import {
  SONOVAULT_SIMILAR_LOOKUP_TASK,
  SONOVAULT_TRACK_LOOKUP_TASK,
} from '@repo/schemas/sonovault'
import { SONOVAULT_ALBUM_LOOKUP_TASK } from '@repo/schemas/sonovault-album'
import {
  LASTFM_SIMILAR_HOPS_TASK,
  LASTFM_SIMILAR_TASK,
  SPOTIFY_SIMILAR_LOOKUP_TASK,
  TIDAL_SIMILAR_HOPS_TASK,
  TIDAL_SIMILAR_TASK,
  TIDAL_TRACK_MATCH_TASK,
} from '@repo/schemas/tidal'
import {
  LASTFM_PLAYLIST_EXPLORE_TASK,
  TIDAL_PLAYLIST_EXPLORE_TASK,
} from '@repo/schemas/playlist-explore'
import { PLAYLIST_OVERLAP_TASK } from '@repo/schemas/playlist-overlap'
import { db } from '@/lib/db'
import { libraryPlaylist, playlist } from '@/schemas/db'

const SubjectRowSchema = z.object({
  id: z.string(),
  title: z.string(),
  artists: z.string().nullable(),
})

const text = (value: unknown) =>
  typeof value === 'string' && value ? value : null

/**
 * The library item a task job's options name: the album an album lookup
 * reads, the item whose similar items are read, the track a match is for, or
 * the first track of a bulk lookup. Null for other jobs.
 */
export function jobSubjectId(options: Record<string, unknown>): string | null {
  switch (getJobTask(options)) {
    case ALBUM_ADMISSION_METADATA_TASK:
    case SONOVAULT_ALBUM_LOOKUP_TASK:
      return text(options.albumId)
    case TIDAL_SIMILAR_TASK:
    case LASTFM_SIMILAR_TASK:
    case TIDAL_SIMILAR_HOPS_TASK:
    case LASTFM_SIMILAR_HOPS_TASK:
    case SOUNDCHARTS_PLACEMENTS_TASK:
    case SPOTIFY_SIMILAR_LOOKUP_TASK:
    case SONOVAULT_SIMILAR_LOOKUP_TASK:
      return text(options.itemId)
    case TIDAL_TRACK_MATCH_TASK:
    case SPOTIFY_TRACK_ALBUM_LOOKUP_TASK:
      return text(options.trackId)
    case SONOVAULT_TRACK_LOOKUP_TASK:
    case LASTFM_TRACK_STATS_TASK:
      return Array.isArray(options.trackIds) ? text(options.trackIds[0]) : null
    default:
      return null
  }
}

/** The playlist a playlist Explore read is for, by the table it is in. */
function jobExplorePlaylistId(
  options: Record<string, unknown>,
  kind: 'playlist' | 'library-playlist',
) {
  const task = getJobTask(options)
  return (task === PLAYLIST_OVERLAP_TASK ||
    task === TIDAL_PLAYLIST_EXPLORE_TASK ||
    task === LASTFM_PLAYLIST_EXPLORE_TASK) &&
    options.playlistKind === kind
    ? text(options.playlistId)
    : null
}

function jobPlaylistSubjectId(options: Record<string, unknown>) {
  return getJobTask(options) === SOUNDCHARTS_SNAPSHOT_TASK ||
    getJobTask(options) === SPOTIFY_LISTING_TASK
    ? text(options.playlistId)
    : jobExplorePlaylistId(options, 'playlist')
}

async function readMediaSubjects(ids: string[]) {
  if (!ids.length) return new Map<string, JobSubject>()
  const rows = z.array(SubjectRowSchema).parse(
    (
      await db.execute(sql`select mi.id, mi.title, (
          select string_agg(a.name, ', ' order by c.billing_order, a.name)
          from media_credit c join artist a on a.id = c.artist_id
          where c.media_item_id = mi.id and c.role = 'artist') as artists
        from media_item mi
        where mi.id in (${sql.join(
          ids.map((id) => sql`${id}`),
          sql`, `,
        )})`)
    ).rows,
  )
  return new Map(
    rows.map((row): [string, JobSubject] => [
      row.id,
      { title: row.title, artists: row.artists },
    ]),
  )
}

async function readPlaylistSubjects(ids: string[]) {
  if (!ids.length) return new Map<string, JobSubject>()
  const rows = await db
    .select({ id: playlist.id, title: playlist.name })
    .from(playlist)
    .where(and(eq(playlist.kind, 'playlist'), inArray(playlist.id, ids)))
  return new Map(
    rows.map((row): [string, JobSubject] => [
      row.id,
      { title: row.title, artists: null },
    ]),
  )
}

async function readLibraryPlaylistSubjects(ids: string[]) {
  if (!ids.length) return new Map<string, JobSubject>()
  const rows = await db
    .select({ id: libraryPlaylist.id, title: libraryPlaylist.name })
    .from(libraryPlaylist)
    .where(inArray(libraryPlaylist.id, ids))
  return new Map(
    rows.map((row): [string, JobSubject] => [
      row.id,
      { title: row.title, artists: null },
    ]),
  )
}

/** Adds current subjects to task jobs using one query per subject kind. */
export async function withJobSubjects(jobs: Job[]): Promise<Job[]> {
  const mediaIds = [
    ...new Set(jobs.flatMap((job) => jobSubjectId(job.options) ?? [])),
  ]
  const playlistIds = [
    ...new Set(jobs.flatMap((job) => jobPlaylistSubjectId(job.options) ?? [])),
  ]
  const libraryPlaylistIds = [
    ...new Set(
      jobs.flatMap(
        (job) => jobExplorePlaylistId(job.options, 'library-playlist') ?? [],
      ),
    ),
  ]
  if (!mediaIds.length && !playlistIds.length && !libraryPlaylistIds.length)
    return jobs
  const [subjects, playlists, libraryPlaylists] = await Promise.all([
    readMediaSubjects(mediaIds),
    readPlaylistSubjects(playlistIds),
    readLibraryPlaylistSubjects(libraryPlaylistIds),
  ])
  return jobs.map((job) => {
    const playlistId = jobPlaylistSubjectId(job.options)
    if (playlistId)
      return { ...job, subject: playlists.get(playlistId) ?? null }
    const libraryPlaylistId = jobExplorePlaylistId(
      job.options,
      'library-playlist',
    )
    if (libraryPlaylistId)
      return {
        ...job,
        subject: libraryPlaylists.get(libraryPlaylistId) ?? null,
      }
    const id = jobSubjectId(job.options)
    return id ? { ...job, subject: subjects.get(id) ?? null } : job
  })
}
