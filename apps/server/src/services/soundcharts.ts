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
  readSoundchartsCatalogue,
} from './soundcharts-catalogue'
import {
  soundchartsFetchConfigured,
  soundchartsPlacementJobSubject,
} from './soundcharts-worker'
import { similarJobColumns, summarizeSimilarJob } from './tidal-similar'

async function readLatestJob(
  reader: Pick<typeof db, 'select'>,
  task: string,
  subject: SQL | undefined,
) {
  const [job] = await reader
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
    .limit(1)
  return summarizeSimilarJob(job)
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
  const [configured, result] = await Promise.all([
    soundchartsFetchConfigured(),
    readSoundchartsCatalogue(async (tx) => {
      const {
        itemId: canonicalId,
        recordingId,
        ...page
      } = await getSoundchartsPlacements(itemId, platform, offset, tx)
      const job = await readLatestJob(
        tx,
        SOUNDCHARTS_PLACEMENTS_TASK,
        soundchartsPlacementJobSubject({
          itemId: canonicalId,
          recordingId,
          platform,
          offset,
        }),
      )
      return { ...page, job, stale: stale(page.observedAt) }
    }),
  ])
  return { ...result, configured }
}

export async function readPublicPlaylist(
  playlistId: string,
  seedTrackId?: string,
  offset = 0,
  version?: string,
) {
  const [configured, result] = await Promise.all([
    soundchartsFetchConfigured(),
    readSoundchartsCatalogue(async (tx) => {
      const playlist = await getSoundchartsPlaylist(
        playlistId,
        seedTrackId,
        offset,
        version,
        tx,
      )
      if (!playlist)
        throw new ServerError({
          statusCode: 404,
          message: 'Public playlist not found',
        })
      const { checkedAt, ...page } = playlist
      const job = await readLatestJob(
        tx,
        SOUNDCHARTS_SNAPSHOT_TASK,
        sql`${scrapeJob.options}->>'playlistId' = ${page.source.playlistId}`,
      )
      return { ...page, job, stale: version === undefined && stale(checkedAt) }
    }),
  ])
  return { ...result, configured }
}

export async function fetchPublicPlaylistPlacements(
  itemId: string,
  platform: SoundchartsPlatform,
  offset: number,
  userId: string,
  refresh: boolean,
) {
  await createTaskJob(SOUNDCHARTS_PLACEMENTS_TASK, userId, {
    taskOptions: { itemId, platform, offset },
    useCachedSoundchartsResult: !refresh,
  })
  return readPublicPlaylistPlacements(itemId, platform, offset)
}

export async function fetchPublicPlaylist(
  playlistId: string,
  seedTrackId: string | undefined,
  userId: string,
  refresh: boolean,
) {
  await createTaskJob(SOUNDCHARTS_SNAPSHOT_TASK, userId, {
    taskOptions: { playlistId },
    useCachedSoundchartsResult: !refresh,
  })
  return readPublicPlaylist(playlistId, seedTrackId)
}
