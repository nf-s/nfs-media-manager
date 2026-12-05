import { and, desc, eq, sql, type SQL } from 'drizzle-orm'
import {
  SOUNDCHARTS_CACHE_MS,
  SOUNDCHARTS_PLACEMENTS_TASK,
  SOUNDCHARTS_SNAPSHOT_TASK,
  type SoundchartsPlatform,
} from '@repo/schemas/soundcharts'
import { db } from '@/lib/db'
import { ServerError } from '@/lib/error'
import { scrapeJob } from '@/schemas/db'
import { createTaskJob } from './jobs'
import {
  getSoundchartsPlacements,
  getSoundchartsPlaylist,
} from './soundcharts-catalogue'
import {
  soundchartsFetchConfigured,
  soundchartsPlacementJobSubject,
} from './soundcharts-worker'
import { similarJobColumns, summarizeSimilarJob } from './tidal-similar'

async function readState(task: string, subject: SQL | undefined) {
  const [configured, jobs] = await Promise.all([
    soundchartsFetchConfigured(),
    db
      .select(similarJobColumns)
      .from(scrapeJob)
      .where(
        and(
          eq(scrapeJob.provider, 'soundcharts'),
          sql`${scrapeJob.options}->>'task' = ${task}`,
          subject,
        ),
      )
      .orderBy(desc(scrapeJob.createdAt), desc(scrapeJob.id))
      .limit(1),
  ])
  return { configured, job: summarizeSimilarJob(jobs[0]) }
}

function stale(checkedAt: string | null) {
  return (
    !checkedAt || Date.parse(checkedAt) <= Date.now() - SOUNDCHARTS_CACHE_MS
  )
}

export async function readPublicPlaylistPlacements(
  itemId: string,
  platform: SoundchartsPlatform,
  offset: number,
) {
  const {
    itemId: canonicalId,
    recordingId,
    ...page
  } = await getSoundchartsPlacements(itemId, platform, offset)
  const state = await readState(
    SOUNDCHARTS_PLACEMENTS_TASK,
    soundchartsPlacementJobSubject({
      itemId: canonicalId,
      recordingId,
      platform,
      offset,
    }),
  )
  return { ...page, ...state, stale: stale(page.observedAt) }
}

export async function readPublicPlaylist(
  playlistId: string,
  seedTrackId?: string,
  offset = 0,
  version?: string,
) {
  const result = await getSoundchartsPlaylist(
    playlistId,
    seedTrackId,
    offset,
    version,
  )
  if (!result)
    throw new ServerError({
      statusCode: 404,
      message: 'Public playlist not found',
    })
  const { checkedAt, ...playlist } = result
  const state = await readState(
    SOUNDCHARTS_SNAPSHOT_TASK,
    sql`${scrapeJob.options}->>'playlistId' = ${playlist.source.playlistId}`,
  )
  return {
    ...playlist,
    ...state,
    stale: version === undefined && stale(checkedAt),
  }
}

export function fetchPublicPlaylistPlacements(
  itemId: string,
  platform: SoundchartsPlatform,
  offset: number,
  userId: string,
  refresh: boolean,
) {
  return createTaskJob(SOUNDCHARTS_PLACEMENTS_TASK, userId, {
    taskOptions: { itemId, platform, offset },
    useCachedSoundchartsResult: !refresh,
  })
}

export function fetchPublicPlaylist(
  playlistId: string,
  userId: string,
  refresh: boolean,
) {
  return createTaskJob(SOUNDCHARTS_SNAPSHOT_TASK, userId, {
    taskOptions: { playlistId },
    useCachedSoundchartsResult: !refresh,
  })
}
