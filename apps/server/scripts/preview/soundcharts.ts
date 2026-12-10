import {
  SOUNDCHARTS_PLACEMENTS_TASK,
  SOUNDCHARTS_SNAPSHOT_TASK,
} from '@repo/schemas/soundcharts'
import { sql } from 'drizzle-orm'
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
  albumTrackId?: string,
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
  // Two more public playlists, known only from the placement: one with its
  // reported size and subscribers, one with subscribers and no size.
  const lateShift = {
    uuid: 'cccc0000-0000-4000-8000-000000000005',
    name: 'Harbour Late Shift',
    platform: 'spotify',
    identifier: 'pvPublicLateShift0001',
    curatorName: 'Late Shift Radio',
    latestTrackCount: 62,
    latestSubscriberCount: 128_400,
  }
  const commute = {
    uuid: 'cccc0000-0000-4000-8000-000000000006',
    name: 'Quiet Commute',
    platform: 'spotify',
    identifier: 'pvPublicCommute000001',
    curatorName: 'Commute Notes',
    latestSubscriberCount: 3_150,
  }
  // Stored before placements kept their subscribers and entry date: those
  // are only in the saved response.
  const nightBus = {
    uuid: 'cccc0000-0000-4000-8000-000000000007',
    name: 'Night Bus Archive',
    platform: 'spotify',
    identifier: 'pvPublicNightBus00001',
    latestTrackCount: 88,
    latestSubscriberCount: 41_200,
  }
  const enteredAt = new Date(observedAt.getTime() - 30 * 86_400_000)
  const nightBusEnteredAt = new Date(observedAt.getTime() - 90 * 86_400_000)
  const placementResponseId = await retain(placementJobId, 2, {
    related: seed,
    items: [holder, lateShift, commute, nightBus].map((playlist, index) => ({
      playlist,
      position: [1, 14, 3, 22][index],
      positionDate: sourceObservedAt.toISOString(),
      ...(playlist === nightBus && {
        entryDate: nightBusEnteredAt.toISOString(),
      }),
    })),
    page: { offset: 0, limit: 20, next: null, total: 4 },
    errors: [],
  })
  await publishSoundchartsPlacements({
    itemId: track.id,
    recordingId,
    platform: 'spotify',
    offset: 0,
    total: 4,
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
      {
        providerPlaylistId: lateShift.uuid,
        platformPlaylistId: lateShift.identifier,
        title: lateShift.name,
        curator: lateShift.curatorName,
        artworkUrl: null,
        sourceUrl: null,
        territory: null,
        reportedPosition: 14,
        reportedTrackCount: lateShift.latestTrackCount,
        subscriberCount: lateShift.latestSubscriberCount,
        trackCount: lateShift.latestTrackCount,
        enteredAt: enteredAt.toISOString(),
        sourceObservedAt,
      },
      {
        providerPlaylistId: commute.uuid,
        platformPlaylistId: commute.identifier,
        title: commute.name,
        curator: commute.curatorName,
        artworkUrl: null,
        sourceUrl: null,
        territory: null,
        reportedPosition: 3,
        reportedTrackCount: null,
        subscriberCount: commute.latestSubscriberCount,
        sourceObservedAt,
      },
      {
        providerPlaylistId: nightBus.uuid,
        platformPlaylistId: nightBus.identifier,
        title: nightBus.name,
        curator: null,
        artworkUrl: null,
        sourceUrl: null,
        territory: null,
        reportedPosition: 22,
        reportedTrackCount: nightBus.latestTrackCount,
        sourceObservedAt,
      },
    ],
  })
  // The same older placement for a track on an album, so the album's
  // Appears in lists it too.
  if (albumTrackId) {
    const albumJobId = 'pv-soundcharts-album-placements'
    await addJob(albumJobId, {
      task: SOUNDCHARTS_PLACEMENTS_TASK,
      itemId: albumTrackId,
      platform: 'spotify',
      offset: 0,
    })
    await publishSoundchartsPlacements({
      itemId: albumTrackId,
      recordingId: null,
      platform: 'spotify',
      offset: 0,
      total: 1,
      nextOffset: null,
      observedAt,
      jobId: albumJobId,
      responseId: await retain(albumJobId, 1, {
        related: seed,
        items: [
          {
            playlist: nightBus,
            position: 9,
            positionDate: sourceObservedAt.toISOString(),
            entryDate: nightBusEnteredAt.toISOString(),
          },
        ],
        page: { offset: 0, limit: 20, next: null, total: 1 },
        errors: [],
      }),
      placements: [
        {
          providerPlaylistId: nightBus.uuid,
          platformPlaylistId: nightBus.identifier,
          title: nightBus.name,
          curator: null,
          artworkUrl: null,
          sourceUrl: null,
          territory: null,
          reportedPosition: 9,
          reportedTrackCount: nightBus.latestTrackCount,
          sourceObservedAt,
        },
      ],
    })
  }
  await db.execute(sql`
    update catalog_observation
    set details = details - 'subscriberCount' - 'trackCount' - 'enteredAt'
      - 'exitedAt' - 'peakPosition' - 'peakPositionAt' - 'description' - 'genres'
      - 'playlistType' - 'countryCode' - 'lastCrawledAt'
    where provider = 'soundcharts'
      and operation in ('soundcharts-placement', 'soundcharts-playlist-source')
      and details->>'providerPlaylistId' = ${nightBus.uuid}`)

  const page = await getSoundchartsPlacements(track.id, 'spotify', 0)
  const publicPlaylist = page.items.find((item) => item.name === playlistName)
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
