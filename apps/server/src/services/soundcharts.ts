import {
  and,
  desc,
  eq,
  isNotNull,
  isNull,
  ne,
  sql,
  type SQL,
} from 'drizzle-orm'
import {
  SOUNDCHARTS_CACHE_MS,
  SPOTIFY_LISTING_TASK,
  type PlaylistProvider,
  type PublicPlaylistRead,
  type PublicPlaylistSyncSettings,
  SOUNDCHARTS_PLACEMENTS_TASK,
  SOUNDCHARTS_SNAPSHOT_TASK,
  type SoundchartsPlacementsQuery,
} from '@repo/schemas/soundcharts'
import { db } from '@/lib/db'
import { ServerError } from '@/lib/error'
import { nextPlaylistSyncAt } from '@/lib/playlist-sync'
import { playlist, scrapeJob } from '@/schemas/db'
import { createTaskJob } from './jobs'
import {
  publicPlaylistSource,
  playlistSources,
  choosePlaylistProvider,
  savePublicPlaylistSyncSettings,
} from './public-playlist-source'

import {
  getSoundchartsPlacements,
  getSoundchartsPlaylist,
  readSoundchartsCatalogue,
  readSnapshotMarker,
} from './soundcharts-catalogue'
import {
  soundchartsFetchConfigured,
  soundchartsPlacementJobSubject,
} from './soundcharts-worker'
import { similarJobColumns, summarizeSimilarJob } from './tidal-similar'
import { assertPublicSpotifyReadAllowed } from './public-spotify-playlist-catalog'

export { readPublicPlaylistEntries } from './soundcharts-catalogue'

async function readLatestJob(
  reader: Pick<typeof db, 'select'>,
  task: string,
  subject: SQL | undefined,
  provider: PlaylistProvider = 'soundcharts',
  ownerId?: string,
) {
  const [job] = await reader
    .select({ ...similarJobColumns, requester: scrapeJob.requestedByUserId })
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
  if (!job) return null
  const { requester, ...visible } = job
  if (ownerId && requester !== ownerId) return null
  return summarizeSimilarJob(visible)
}

function stale(checkedAt: string | null) {
  return (
    !checkedAt || Date.parse(checkedAt) <= Date.now() - SOUNDCHARTS_CACHE_MS
  )
}

export async function readPublicPlaylistPlacements(
  itemId: string,
  { platform, offset, ...sort }: SoundchartsPlacementsQuery,
) {
  const [configured, result] = await Promise.all([
    soundchartsFetchConfigured(),
    readSoundchartsCatalogue(async (tx) => {
      const {
        itemId: canonicalId,
        recordingId,
        ...page
      } = await getSoundchartsPlacements(itemId, platform, offset, sort, tx)
      const job = await readLatestJob(
        tx,
        SOUNDCHARTS_PLACEMENTS_TASK,
        soundchartsPlacementJobSubject({
          itemId: canonicalId,
          recordingId,
          platform,
          offset,
          ...sort,
        }),
      )
      return { ...page, job, stale: page.legacyOrder || stale(page.observedAt) }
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
      userId,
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
        includePreview: !!identity.syncSettings,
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
      syncSettings: identity.syncSettings,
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
  query: SoundchartsPlacementsQuery,
  userId: string,
  refresh: boolean,
) {
  await createTaskJob(SOUNDCHARTS_PLACEMENTS_TASK, userId, {
    taskOptions: { itemId, ...query },
    useCachedSoundchartsResult: !refresh,
  })
  return readPublicPlaylistPlacements(itemId, query)
}

function syncRead(
  settings: PublicPlaylistSyncSettings,
  version?: string,
): PublicPlaylistRead {
  if (settings.mode === 'full') return { action: 'full', limit: null }
  return version
    ? { action: 'sync', limit: settings.limit, version }
    : { action: 'load', limit: settings.limit }
}

/** Use the playlist scheduler's intervals and failure policy. A schedule
 * cannot make the first paid read or switch the selected source. */
export async function queueDuePublicPlaylistSyncs(now: number) {
  const schedules = await db
    .select({ id: playlist.id, owner: playlist.syncUserId })
    .from(playlist)
    .where(
      and(
        isNull(playlist.source),
        isNotNull(playlist.syncUserId),
        ne(playlist.syncSchedule, 'off'),
      ),
    )
  let queued = false
  for (const { id, owner } of schedules) {
    if (!owner) continue
    try {
      const {
        selectedProvider: provider,
        syncSettings: settings,
        platform,
      } = await publicPlaylistSource(db, id, owner)
      if (!settings || settings.schedule === 'off') continue
      const marker = await readSnapshotMarker(db, id, { selected: provider })
      if (
        marker?.provider !== provider ||
        !marker.jobId ||
        (settings.mode === 'new' && marker.details?.pauseReason)
      )
        continue
      const task =
        provider === 'soundcharts'
          ? SOUNDCHARTS_SNAPSHOT_TASK
          : SPOTIFY_LISTING_TASK
      const job = await readLatestJob(
        db,
        task,
        sql`${scrapeJob.options}->>'playlistId' = ${id}`,
        provider,
      )
      const next = nextPlaylistSyncAt({
        syncable: true,
        schedule: settings.schedule,
        checkedAt: marker.observedAt,
        importedAt: null,
        jobStatus: job?.status ?? null,
      })
      if (!next || next.getTime() > now) continue
      if (platform === 'spotify') await assertPublicSpotifyReadAllowed(id)
      await createTaskJob(task, owner, {
        scheduled: true,
        skipActive: true,
        taskOptions: {
          playlistId: id,
          provider,
          read: syncRead(settings, marker.jobId),
        },
      })
      queued = true
    } catch (error) {
      if (!(error instanceof ServerError)) throw error
    }
  }
  return queued
}

export async function fetchPublicPlaylist(
  playlistId: string,
  seedTrackId: string | undefined,
  userId: string,
  refresh: boolean,
  requested?: PlaylistProvider,
  joinJobId?: string,
  action?: PublicPlaylistRead['action'] | 'select',
  limit?: number | 'all',
) {
  const source = await publicPlaylistSource(db, playlistId, userId)
  // A view follows one stored job. It cannot start another read if that job ended.
  if (joinJobId) {
    const current = await readPublicPlaylist(
      source.playlistId,
      seedTrackId,
      0,
      undefined,
      userId,
    )
    if (
      current.joinRequired &&
      current.job?.jobId === joinJobId &&
      current.selectedProvider === source.selectedProvider
    ) {
      await choosePlaylistProvider(source, source.selectedProvider, false)
      return { ...current, joinRequired: false }
    }
    return current
  }
  const provider = requested ?? source.selectedProvider
  const availability = (await playlistSources(source)).find(
    (p) => p.provider === provider,
  )
  if (availability?.unavailableReason)
    throw new ServerError({
      statusCode: 422,
      message: availability.unavailableReason,
    })
  if (action && !source.syncSettings)
    throw new ServerError({
      statusCode: 422,
      message: 'This playlist now uses library sync. Reopen Sources.',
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
  const settings = current.syncSettings
  if (action === 'select') return current
  const saved =
    current.snapshot?.provider === provider ? current.snapshot : null
  const intent =
    action ?? (settings && requested && !refresh ? 'load' : undefined)
  const target =
    limit === 'all' ? null : (limit ?? (settings ? settings.limit : 100))
  const reuse =
    intent === 'load'
      ? saved &&
        (saved.complete || (target !== null && (saved.loaded ?? 0) >= target))
      : !intent && !refresh && !current.stale
  if (
    (current.selectedProvider ?? 'soundcharts') !== provider ||
    current.job?.status === 'queued' ||
    current.job?.status === 'running' ||
    reuse
  )
    return current
  if (
    intent === 'more' &&
    (!saved?.limited ||
      saved.canResume === false ||
      (saved.loaded ?? 0) >= saved.total)
  )
    throw new ServerError({
      statusCode: 422,
      message:
        'This saved list cannot continue. Review a full refresh in Sources.',
    })
  if (intent === 'sync' && settings?.mode === 'new' && saved?.pauseReason)
    throw new ServerError({ statusCode: 422, message: saved.pauseReason })
  if (source.platform === 'spotify')
    await assertPublicSpotifyReadAllowed(source.playlistId)
  let read: PublicPlaylistRead | undefined
  if (settings && intent) {
    if (intent === 'load') {
      read = { action: 'load', limit: target }
      if (target !== settings.limit)
        await savePublicPlaylistSyncSettings(source.playlistId, userId, {
          ...settings,
          limit: target,
        })
    } else if (intent === 'more' && saved) {
      read = { action: 'more', limit: 100, version: saved.jobId }
    } else if (intent === 'sync') {
      read = syncRead(settings, saved?.jobId)
    } else {
      read = { action: 'full', limit: null }
    }
  }
  await createTaskJob(
    provider === 'soundcharts'
      ? SOUNDCHARTS_SNAPSHOT_TASK
      : SPOTIFY_LISTING_TASK,
    userId,
    {
      taskOptions: {
        playlistId: source.playlistId,
        provider,
        ...(read && { read }),
      },
      useCachedSoundchartsResult: !read && !refresh && !saved?.limited,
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
