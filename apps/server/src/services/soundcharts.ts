import { and, desc, eq, sql, type SQL } from 'drizzle-orm'
import {
  SOUNDCHARTS_CACHE_MS,
  SPOTIFY_LISTING_TASK,
  type PlaylistProvider,
  SOUNDCHARTS_PLACEMENTS_TASK,
  SOUNDCHARTS_SNAPSHOT_TASK,
  type SoundchartsPlatform,
} from '@repo/schemas/soundcharts'
import { db } from '@/lib/db'
import { ServerError } from '@/lib/error'
import { scrapeJob } from '@/schemas/db'
import { createTaskJob } from './jobs'
import {
  publicPlaylistSource,
  playlistSources,
  choosePlaylistProvider,
} from './public-playlist-source'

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

export { readPublicPlaylistEntries } from './soundcharts-catalogue'

async function readLatestJob(
  reader: Pick<typeof db, 'select'>,
  task: string,
  subject: SQL | undefined,
  provider: PlaylistProvider = 'soundcharts',
) {
  const [job] = await reader
    .select(similarJobColumns)
    .from(scrapeJob)
    .where(
      and(
        eq(scrapeJob.provider, provider),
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
  userId = '',
) {
  return readSoundchartsCatalogue(async (tx) => {
    const identity = await publicPlaylistSource(tx, playlistId, userId)
    const { selectedProvider } = identity
    const providers = await playlistSources(identity, tx)
    const configured = providers.some(
      (p) => p.provider === selectedProvider && !p.unavailableReason,
    )
    const job = await readLatestJob(
      tx,
      selectedProvider === 'soundcharts'
        ? SOUNDCHARTS_SNAPSHOT_TASK
        : SPOTIFY_LISTING_TASK,
      sql`${scrapeJob.options}->>'playlistId' = ${identity.playlistId}`,
      selectedProvider,
    )
    const active = job?.status === 'running' || job?.status === 'queued'
    const playlist = await getSoundchartsPlaylist(
      identity.playlistId,
      seedTrackId,
      offset,
      version,
      {
        transaction: tx,
        resolved: identity,
        selected: selectedProvider,
        activeJob: active ? job.jobId : undefined,
      },
    )
    if (!playlist)
      throw new ServerError({
        statusCode: 404,
        message: 'Public playlist not found',
      })
    const { checkedAt, ...page } = playlist
    return {
      ...page,
      configured,
      job,
      stale: !version && stale(checkedAt),
      ...(identity.platform === 'spotify' && {
        selectedProvider,
        providers,
        ...(active &&
          !version &&
          (!identity.choiceAt ||
            identity.choiceAt.getTime() < Date.parse(job.createdAt)) && {
            joinRequired: true,
          }),
      }),
    }
  })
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
  requested?: PlaylistProvider,
) {
  const source = await publicPlaylistSource(db, playlistId, userId)
  const provider = requested ?? source.selectedProvider
  const availability = (await playlistSources(source)).find(
    (p) => p.provider === provider,
  )
  if (availability?.unavailableReason)
    throw new ServerError({
      statusCode: 422,
      message: availability.unavailableReason,
    })
  if (source.platform === 'spotify')
    await choosePlaylistProvider(source, provider, requested !== undefined)
  const current = await readPublicPlaylist(
    source.playlistId,
    seedTrackId,
    0,
    undefined,
    userId,
  )
  if (
    (current.selectedProvider ?? 'soundcharts') !== provider ||
    current.job?.status === 'queued' ||
    current.job?.status === 'running' ||
    (!refresh && !current.stale)
  )
    return current
  await createTaskJob(
    provider === 'soundcharts'
      ? SOUNDCHARTS_SNAPSHOT_TASK
      : SPOTIFY_LISTING_TASK,
    userId,
    {
      taskOptions: { playlistId: source.playlistId, provider },
      useCachedSoundchartsResult: !refresh,
    },
  )
  return readPublicPlaylist(
    source.playlistId,
    seedTrackId,
    0,
    undefined,
    userId,
  )
}
