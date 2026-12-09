import {
  SOUNDCHARTS_PLACEMENTS_TASK,
  SOUNDCHARTS_SNAPSHOT_TASK,
} from '@repo/schemas/soundcharts'
import { env } from '@/env'
import { db } from '@/lib/db'
import { providerResponse, scrapeJob } from '@/schemas/db'
import {
  getSoundchartsPlacements,
  publishSoundchartsPlacements,
  publishSoundchartsSnapshot,
} from '@/services/soundcharts-catalogue'
import { assertPreviewDatabase } from './preview-database'

type PreviewTrack = {
  id: string
  title: string
  artist: string
  spotifyId: string
  durationSec: number
}

export async function seedSoundcharts(
  track: PreviewTrack,
  titled: PreviewTrack,
  userId: string,
  observedAt: Date,
) {
  assertPreviewDatabase(env)

  const playlistUuid = 'cccc0000-0000-4000-8000-000000000001'
  const recordingId = 'cccc0000-0000-4000-8000-000000000002'
  const playlistName = 'Night Transit'
  const holder = {
    uuid: playlistUuid,
    name: playlistName,
    platform: 'spotify',
    identifier: 'pvPublicNightTransit01',
    curatorName: 'Harbour Sessions',
    latestTrackCount: 5,
  }
  const seed = {
    uuid: recordingId,
    name: track.title,
    creditName: track.artist,
    duration: track.durationSec,
  }
  const outside = {
    uuid: 'cccc0000-0000-4000-8000-000000000003',
    name: 'Harbour Signal',
    creditName: 'Quiet Atlas',
    duration: 221,
    platformTrackId: 'pvHarbourSignalEntry01',
  }
  // Named by title and artist only: links to the one library track with both.
  const byTitle = {
    uuid: 'cccc0000-0000-4000-8000-000000000004',
    name: titled.title,
    creditName: titled.artist,
    duration: titled.durationSec,
  }
  const unresolved = {
    uuid: null,
    name: 'Unidentified recording',
    creditName: null,
    duration: null,
  }
  const sourceObservedAt = new Date(observedAt.getTime() - 60_000)

  async function addJob(
    id: string,
    options: typeof scrapeJob.$inferInsert.options,
  ) {
    await db.insert(scrapeJob).values({
      id,
      provider: 'soundcharts',
      status: 'succeeded',
      scope: {},
      options,
      createdAt: observedAt,
      startedAt: observedAt,
      finishedAt: observedAt,
      requestedByUserId: userId,
    })
  }

  async function retain(jobId: string, ordinal: number, response: object) {
    const id = `${jobId}-response-${ordinal}`
    const text = JSON.stringify(response)
    await db.insert(providerResponse).values({
      id,
      jobId,
      provider: 'soundcharts',
      attempt: 1,
      ordinal,
      phase: 'task',
      method: 'GET',
      status: 200,
      receivedAt: observedAt,
      contentType: 'application/json',
      bodyState: 'captured',
      retainedBytes: Buffer.byteLength(text),
      body: { state: 'captured', text },
    })
    return id
  }

  const placementJobId = 'pv-soundcharts-placements'
  await addJob(placementJobId, {
    task: SOUNDCHARTS_PLACEMENTS_TASK,
    itemId: track.id,
    platform: 'spotify',
    offset: 0,
  })
  const lookupResponseId = await retain(placementJobId, 1, {
    object: seed,
    errors: [],
  })
  const placementResponseId = await retain(placementJobId, 2, {
    related: seed,
    items: [
      {
        playlist: holder,
        position: 1,
        positionDate: sourceObservedAt.toISOString(),
      },
    ],
    page: { offset: 0, limit: 20, next: null, total: 1 },
    errors: [],
  })
  await publishSoundchartsPlacements({
    itemId: track.id,
    recordingId,
    platform: 'spotify',
    offset: 0,
    total: 1,
    nextOffset: null,
    observedAt,
    jobId: placementJobId,
    responseId: placementResponseId,
    lookupResponseId,
    placements: [
      {
        providerPlaylistId: playlistUuid,
        platformPlaylistId: holder.identifier,
        title: playlistName,
        curator: holder.curatorName,
        artworkUrl: null,
        sourceUrl: null,
        territory: null,
        reportedPosition: 1,
        reportedTrackCount: 4,
        sourceObservedAt,
      },
    ],
  })

  const page = await getSoundchartsPlacements(track.id, 'spotify', 0)
  const publicPlaylist = page.items[0]
  if (!publicPlaylist)
    throw new Error('Could not seed the public playlist preview.')
  const playlistId = publicPlaylist.playlistId
  const snapshotJobId = 'pv-soundcharts-snapshot'
  await addJob(snapshotJobId, { task: SOUNDCHARTS_SNAPSHOT_TASK, playlistId })
  const items = [seed, unresolved, seed, outside, byTitle].map(
    (song, index) => ({
      position: index + 1,
      song,
    }),
  )
  const responseId = await retain(snapshotJobId, 1, {
    related: {
      playlist: holder,
      date: sourceObservedAt.toISOString(),
    },
    items,
    errors: [],
  })
  await publishSoundchartsSnapshot({
    playlistId,
    jobId: snapshotJobId,
    observedAt,
    sourceObservedAt,
    responseId,
    entries: items.map(({ position, song }) => ({
      position,
      recordingId: song.uuid,
      title: song.name,
      artist: song.creditName,
      artworkUrl: null,
      durationSec: song.duration,
      platformTrackId:
        song === outside
          ? outside.platformTrackId
          : song === seed
            ? track.spotifyId
            : null,
    })),
  })
}
