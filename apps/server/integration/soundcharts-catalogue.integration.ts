import { randomUUID } from 'node:crypto'
import { and, eq, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import pg from 'pg'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import {
  PlaylistBrowseQuerySchema,
  PlaylistDetailQuerySchema,
} from '@repo/schemas/tracks'
import { SoundchartsSnapshotEntriesSchema } from '@repo/schemas/soundcharts'
import { env } from '@/env'
import { fetchSoundchartsSnapshot } from '@/plugins/builtin/soundcharts'
import * as schema from '@/schemas/db'

const database = `soundcharts_${randomUUID().replaceAll('-', '')}`
const connection = {
  host: env.DATABASE_HOST,
  port: env.DATABASE_PORT,
  user: env.DATABASE_USER,
  password: env.DATABASE_PASSWORD,
}
const admin = new pg.Client({ ...connection, database: env.DATABASE_NAME })
const pool = new pg.Pool({ ...connection, database })
let statementParameters: number[] | undefined
const fixture = drizzle(pool, {
  schema,
  logger: {
    logQuery(_query, parameters) {
      statementParameters?.push(parameters.length)
    },
  },
})
let created = false

vi.mock('@/lib/db', () => ({
  get db() {
    return fixture
  },
}))

import { observeCatalogOccurrence } from '@/services/catalog-discoveries'
import {
  countPlaylists,
  getPlaylistSummary,
} from '@/services/playlist-directory'
import {
  getSoundchartsPlacements,
  getSoundchartsPlaylist,
  getSoundchartsPlaylistSource,
  getSoundchartsSeed,
  persistSoundchartsSeed,
  publishSoundchartsPlacements,
  publishSoundchartsSnapshot,
  readPublicPlaylistEntries,
} from '@/services/soundcharts-catalogue'
import { listTrackAppearances } from '@/services/track-appearances'
import { getPlaylistDetail } from '@/services/tracks'

const native = (label: string) => label.padEnd(22, '0')
const timestamp = new Date('2026-04-19T12:30:00Z')
const earlier = new Date('2026-04-18T12:30:00Z')
const responseBody = '{"marker":"retained synthetic reply"}'
const firstTrack = 'synthetic-library-recording-one'
const secondTrack = 'synthetic-library-recording-two'
const ownedId = 'synthetic-owned-playlist'
const firstRecording = randomUUID()
const secondRecording = randomUUID()

beforeAll(async () => {
  vi.stubGlobal('fetch', () => {
    throw new Error('Network forbidden')
  })
  await admin.connect()
  await admin.query(`create database ${database}`)
  created = true
  await migrate(fixture, { migrationsFolder: './drizzle' })
  await fixture.insert(schema.mediaItem).values(
    [firstTrack, secondTrack].map((id) => ({
      id,
      slug: id,
      title: id,
      mediaType: 'track',
      inLibrary: true,
    })),
  )
  await fixture.insert(schema.libraryTrack).values([
    { mediaItemId: firstTrack, spotifyTrackId: native('nativeTrack1') },
    { mediaItemId: secondTrack, spotifyTrackId: native('nativeTrack2') },
  ])
  const seed = await evidence()
  await persistSoundchartsSeed({
    ...seed,
    itemId: firstTrack,
    recordingId: firstRecording,
  })
  await fixture.insert(schema.playlist).values({
    id: ownedId,
    kind: 'playlist',
    name: 'Synthetic import',
    spotifyId: native('owned'),
    catalogProvider: 'spotify',
    catalogExternalId: native('owned'),
    source: 'spotify',
    addedToLibrary: true,
    spotifyEditable: true,
    syncSchedule: 'weekly',
  })
  await fixture
    .insert(schema.playlistItem)
    .values({ playlistId: ownedId, mediaItemId: firstTrack, position: 1 })
  await fixture.transaction(async (tx) => {
    await observeCatalogOccurrence(
      tx,
      { kind: 'playlist', id: ownedId },
      {
        provider: 'spotify',
        operation: 'playlist-contents',
        occurrenceKey: 'owned-fixture',
        observedAt: earlier,
        details: { version: 'owned-fixture', complete: true, total: 1 },
      },
    )
    await observeCatalogOccurrence(
      tx,
      { kind: 'track', id: firstTrack },
      {
        provider: 'spotify',
        operation: 'playlist-contents',
        occurrenceKey: 'owned-fixture:1',
        observedAt: earlier,
        subjectKind: 'playlist',
        subjectId: ownedId,
        relationshipRole: 'playlist_entry',
        position: 1,
        details: { version: 'owned-fixture' },
      },
    )
  })
})

afterAll(async () => {
  await pool.end()
  if (created) await admin.query(`drop database ${database}`)
  await admin.end()
  vi.unstubAllGlobals()
})

async function evidence(observedAt = timestamp, text = responseBody) {
  const jobId = randomUUID()
  const responseId = randomUUID()
  await fixture.insert(schema.scrapeJob).values({
    id: jobId,
    provider: 'soundcharts',
    status: 'succeeded',
    scope: {},
    options: {},
  })
  await fixture.insert(schema.providerResponse).values({
    id: responseId,
    jobId,
    provider: 'soundcharts',
    attempt: 1,
    ordinal: 1,
    phase: 'task',
    method: 'GET',
    status: 200,
    bodyState: 'captured',
    retainedBytes: Buffer.byteLength(text),
    body: { state: 'captured', text },
  })
  return { jobId, responseId, observedAt }
}

function placement(
  providerPlaylistId: string,
  platformPlaylistId: string | null,
  territory: string | null = null,
) {
  return {
    providerPlaylistId,
    platformPlaylistId,
    title: 'Synthetic evening list',
    territory,
    curator: 'Synthetic curator',
    artworkUrl: null,
    sourceUrl: null,
    reportedPosition: 9,
    reportedTrackCount: 12,
    sourceObservedAt: earlier,
  }
}

type PlacementRequest = Parameters<typeof publishSoundchartsPlacements>[0]
async function discover(
  placements: PlacementRequest['placements'],
  {
    itemId = firstTrack,
    platform = 'spotify',
    offset = 0,
    recordingId = firstRecording,
    nextOffset = null,
    sort,
  }: Partial<PlacementRequest> = {},
) {
  const raw = await evidence()
  await publishSoundchartsPlacements({
    ...raw,
    itemId,
    recordingId,
    platform,
    offset,
    total: placements.length + offset,
    nextOffset,
    placements,
    sort,
  })
  return getSoundchartsPlacements(itemId, platform, offset, sort)
}

function entry(
  position: number,
  recordingId: string | null,
  title: string | null,
  platformTrackId?: string,
) {
  return {
    position,
    recordingId,
    platformTrackId,
    title,
    artist: 'Synthetic artist',
    artworkUrl: null,
    durationSec: 130,
  }
}

it('shares exact playlist identities across seeds and preserves platform, paging and evidence dates', async () => {
  const uuid = randomUUID()
  const raw = placement(uuid, native('platformPlaylist'))
  const sameName = placement(randomUUID(), native('nativePlaylist2'))
  const first = await discover(
    [
      { ...raw, subscriberCount: 2 },
      { ...sameName, subscriberCount: 1 },
    ],
    { nextOffset: 2 },
  )
  const second = await discover([raw], {
    itemId: secondTrack,
    recordingId: secondRecording,
  })
  expect(first.items).toHaveLength(2)
  expect(first.items[0]?.playlistId).toBe(second.items[0]?.playlistId)
  expect(first.items[1]?.playlistId).not.toBe(first.items[0]?.playlistId)
  expect(first.items.map(({ name }) => name)).toEqual([raw.title, raw.title])
  expect(first.items[0]?.observedAt).toBe(earlier.toISOString())
  expect(first.observedAt).toBe(timestamp.toISOString())
  expect(first.nextOffset).toBe(2)
  expect(await getSoundchartsPlacements(firstTrack, 'spotify', 2)).toEqual({
    itemId: firstTrack,
    recordingId: firstRecording,
    observedAt: null,
    items: [],
    nextOffset: null,
  })
  expect(await discover([], { offset: 2 })).toEqual({
    itemId: firstTrack,
    recordingId: firstRecording,
    observedAt: timestamp.toISOString(),
    items: [],
    nextOffset: null,
  })
  const apple = await discover([placement(uuid, 'pl.synthetic', 'AU')], {
    platform: 'apple-music',
  })
  expect(apple.items[0]).toMatchObject({
    platform: 'apple-music',
    storefront: 'AU',
  })
  expect(apple.items[0]?.playlistId).not.toBe(first.items[0]?.playlistId)
})

it('ranks saved legacy placements and keeps each requested ordering separate', async () => {
  const offset = 80
  const legacy = await discover(
    [
      {
        ...placement(randomUUID(), native('legacyUnknown')),
        title: 'Unknown',
        subscriberCount: null,
      },
      {
        ...placement(randomUUID(), native('legacyLow')),
        title: 'Low',
        subscriberCount: 0,
      },
      {
        ...placement(randomUUID(), native('legacyHigh')),
        title: 'High',
        subscriberCount: 100,
      },
    ],
    { offset, nextOffset: 83 },
  )
  await fixture
    .update(schema.catalogObservation)
    .set({
      details: sql`${schema.catalogObservation.details} - 'placementSort'`,
    })
    .where(eq(schema.catalogObservation.jobId, legacy.items[0]?.jobId ?? ''))
  const cached = await getSoundchartsPlacements(firstTrack, 'spotify', offset)
  expect(cached.legacyOrder).toBe(true)
  expect(cached.items.map(({ name }) => name)).toEqual([
    'High',
    'Low',
    'Unknown',
  ])
  expect(cached.nextOffset).toBe(83)
  const positionSort = {
    sortBy: 'position',
    sortOrder: 'asc',
  } satisfies NonNullable<PlacementRequest['sort']>
  expect(
    (
      await getSoundchartsPlacements(
        firstTrack,
        'spotify',
        offset,
        positionSort,
      )
    ).items,
  ).toEqual([])
  const positioned = await discover(
    [
      {
        ...placement(randomUUID(), native('secondPosition')),
        title: 'Second',
        reportedPosition: 2,
      },
      {
        ...placement(randomUUID(), native('firstPosition')),
        title: 'First',
        reportedPosition: 1,
      },
    ],
    { offset, sort: positionSort },
  )
  expect(positioned.items.map(({ name }) => name)).toEqual(['First', 'Second'])
  expect(await getSoundchartsPlacements(firstTrack, 'spotify', offset)).toEqual(
    cached,
  )
  const ranked = await discover(
    [
      {
        ...placement(randomUUID(), native('rankedPlaylist')),
        subscriberCount: 10,
      },
    ],
    { offset },
  )
  expect(ranked.legacyOrder).toBeUndefined()
  expect(ranked.items.map(({ subscriberCount }) => subscriberCount)).toEqual([
    10,
  ])
  expect(
    await getSoundchartsPlacements(firstTrack, 'spotify', offset, positionSort),
  ).toEqual(positioned)
})

it('fills legacy playlist and placement metadata from archived responses before any refresh', async () => {
  const uuid = randomUUID()
  const nativeId = native('archivePlaylist')
  const sourceUrl = `https://open.spotify.com/playlist/${nativeId}`
  const archivedPlaylist = {
    uuid,
    name: 'Synthetic archive playlist',
    identifier: nativeId,
    platform: 'spotify',
    latestTrackCount: 0,
    latestSubscriberCount: 0,
    latestCrawlDate: earlier.toISOString(),
    type: 'curators_listeners',
  }
  const raw = await evidence(
    earlier,
    JSON.stringify({
      related: { uuid: firstRecording },
      items: [
        {
          playlist: archivedPlaylist,
          peakPosition: 2,
          peakPositionDate: earlier.toISOString(),
        },
      ],
      page: { offset: 60, total: 61 },
    }),
  )
  await publishSoundchartsPlacements({
    ...raw,
    itemId: firstTrack,
    recordingId: firstRecording,
    platform: 'spotify',
    offset: 60,
    total: 61,
    nextOffset: null,
    placements: [{ ...placement(uuid, nativeId), sourceUrl }],
  })
  // Legacy observations retained the JSON response while projecting fewer fields.
  await fixture
    .update(schema.catalogObservation)
    .set({
      details: sql`${schema.catalogObservation.details} - array['subscriberCount', 'peakPosition', 'peakPositionAt', 'playlistType', 'trackCount', 'lastCrawledAt']::text[]`,
    })
    .where(eq(schema.catalogObservation.jobId, raw.jobId))
  const page = await getSoundchartsPlacements(firstTrack, 'spotify', 60)
  const item = page.items[0]
  if (!item) throw new Error('No archived playlist placement')
  expect(item).toMatchObject({
    subscriberCount: 0,
    lastCrawledAt: earlier.toISOString(),
    peakPosition: 2,
    peakPositionAt: earlier.toISOString(),
    sourceUrl,
  })
  await expect(
    getSoundchartsPlaylist(item.playlistId, firstTrack),
  ).resolves.toMatchObject({
    source: {
      sourceUrl,
      subscriberCount: 0,
      playlistType: 'curators_listeners',
    },
    placement: { peakPosition: 2 },
    snapshot: null,
  })

  const snapshotResponse = await evidence(
    timestamp,
    JSON.stringify({
      related: {
        playlist: {
          ...archivedPlaylist,
          description: 'Synthetic archive description',
          genres: ['House'],
          latestSubscriberCount: 250,
        },
      },
      items: [],
    }),
  )
  await publishSoundchartsSnapshot({
    ...snapshotResponse,
    playlistId: item.playlistId,
    entries: [],
  })
  await expect(
    getSoundchartsPlaylist(item.playlistId, firstTrack),
  ).resolves.toMatchObject({
    source: {
      description: 'Synthetic archive description',
      genres: ['House'],
      subscriberCount: 250,
    },
    snapshot: { responseId: snapshotResponse.responseId, total: 0 },
  })
})

it('preserves exact repeated positions, unresolved text and independently linked raw evidence without admission', async () => {
  const [before, directoryBefore] = await Promise.all([
    fixture.$count(schema.mediaItem, eq(schema.mediaItem.inLibrary, true)),
    countPlaylists(PlaylistBrowseQuerySchema.parse({})),
  ])
  const seed = await evidence()
  await persistSoundchartsSeed({
    ...seed,
    itemId: firstTrack,
    recordingId: firstRecording,
  })
  expect(await getSoundchartsSeed(firstTrack)).toMatchObject({
    recordingId: firstRecording,
    spotifyId: native('nativeTrack1'),
  })
  const { items } = await discover(
    [placement(randomUUID(), native('outside'))],
    { offset: 10 },
  )
  const discovery = items[0]
  if (!discovery) throw new Error('No synthetic placement')
  const raw = await evidence()
  const unknown = randomUUID()
  const entries = [
    entry(1, firstRecording, 'First appearance'),
    entry(2, null, 'Unverified text'),
    entry(3, firstRecording, 'Repeated appearance'),
    entry(4, unknown, 'New recording', native('nativeTrack4')),
  ]
  await publishSoundchartsSnapshot({
    ...raw,
    playlistId: discovery.playlistId,
    entries,
    sourceObservedAt: earlier,
  })
  const detail = await getSoundchartsPlaylist(discovery.playlistId, firstTrack)
  expect(detail?.placement?.position).toBe(9)
  expect(detail?.checkedAt).toBe(timestamp.toISOString())
  expect(detail?.snapshot).toMatchObject({
    observedAt: earlier.toISOString(),
    responseId: raw.responseId,
    jobId: raw.jobId,
    seedPositions: [1, 3],
    entries: [
      { position: 1, track: { id: firstTrack, inLibrary: true } },
      { position: 2, title: 'Unverified text', track: null },
      { position: 3, track: { id: firstTrack, inLibrary: true } },
      {
        position: 4,
        track: { inLibrary: false, spotifyTrackId: native('nativeTrack4') },
      },
    ],
  })
  const response = await fixture.query.providerResponse.findFirst({
    where: and(
      eq(schema.providerResponse.id, raw.responseId),
      eq(schema.providerResponse.jobId, raw.jobId),
    ),
  })
  expect(response?.body).toEqual({ state: 'captured', text: responseBody })
  expect(
    await fixture.$count(
      schema.mediaItem,
      eq(schema.mediaItem.inLibrary, true),
    ),
  ).toBe(before)
  expect(
    await fixture.$count(
      schema.playlistItem,
      eq(schema.playlistItem.playlistId, discovery.playlistId),
    ),
  ).toBe(0)
  expect(await countPlaylists(PlaylistBrowseQuerySchema.parse({}))).toEqual(
    directoryBefore,
  )
  expect(await getPlaylistSummary(discovery.playlistId)).toMatchObject({
    inLibrary: false,
  })
  const shadow = detail?.snapshot?.entries[3]?.track
  if (!shadow) throw new Error('Missing projected shadow')
  await fixture
    .delete(schema.mediaItem)
    .where(eq(schema.mediaItem.id, shadow.id))
  const afterRemoval = await getSoundchartsPlaylist(
    discovery.playlistId,
    firstTrack,
  )
  expect(afterRemoval?.snapshot?.entries[3]).toMatchObject({
    position: 4,
    title: 'New recording',
    track: null,
  })
})

it('retains successful generations and ignores replay or incomplete input', async () => {
  const { items } = await discover(
    [placement(randomUUID(), native('racing'))],
    { offset: 1 },
  )
  const playlistId = items[0]?.playlistId
  if (!playlistId) throw new Error('No synthetic playlist')
  const [newer, older, malformed] = await Promise.all([
    evidence(),
    evidence(earlier),
    evidence(),
  ])
  await Promise.all([
    publishSoundchartsSnapshot({
      ...newer,
      playlistId,
      entries: [entry(1, null, 'Current snapshot')],
    }),
    publishSoundchartsSnapshot({
      ...older,
      playlistId,
      entries: [entry(1, null, 'Earlier snapshot')],
    }),
  ])
  await publishSoundchartsSnapshot({ ...newer, playlistId, entries: [] })
  await expect(
    publishSoundchartsSnapshot({
      ...malformed,
      playlistId,
      entries: [entry(2, null, 'Missing first position')],
    }),
  ).rejects.toThrow('complete ordered playlist')
  expect(
    (await getSoundchartsPlaylist(playlistId, undefined))?.snapshot?.entries,
  ).toMatchObject([{ position: 1, title: 'Current snapshot' }])
  const empty = await evidence(new Date('2026-04-20T12:30:00Z'))
  await publishSoundchartsSnapshot({ ...empty, playlistId, entries: [] })
  expect(
    (await getSoundchartsPlaylist(playlistId, undefined))?.snapshot,
  ).toMatchObject({ entries: [], jobId: empty.jobId })
  const history = await fixture.$count(
    schema.catalogObservation,
    and(
      eq(schema.catalogObservation.targetId, playlistId),
      eq(schema.catalogObservation.relationshipRole, 'playlist_snapshot'),
    ),
  )
  expect(history).toBe(3)
})

it('pages one retained version while a refresh publishes a newer version', async () => {
  const { items } = await discover([placement(randomUUID(), native('paged'))], {
    offset: 6,
  })
  const playlistId = items[0]?.playlistId
  if (!playlistId) throw new Error('No synthetic playlist')
  const original = await evidence(earlier)
  const entries = Array.from({ length: 107 }, (_, index) =>
    entry(
      index + 1,
      index === 0 || index === 105 ? firstRecording : null,
      `Synthetic entry ${index + 1}`,
    ),
  )
  await publishSoundchartsSnapshot({ ...original, playlistId, entries })
  const first = await getSoundchartsPlaylist(playlistId, firstTrack)
  expect(first?.snapshot).toMatchObject({
    total: 107,
    nextOffset: 100,
    seedPositions: [1, 106],
  })
  expect(first?.snapshot?.entries).toHaveLength(100)
  const refreshed = await evidence()
  await publishSoundchartsSnapshot({ ...refreshed, playlistId, entries: [] })
  expect(
    (await getSoundchartsPlaylist(playlistId, firstTrack))?.snapshot?.jobId,
  ).toBe(refreshed.jobId)
  const second = await getSoundchartsPlaylist(
    playlistId,
    firstTrack,
    100,
    first?.snapshot?.jobId,
  )
  expect(second?.snapshot).toMatchObject({
    total: 107,
    nextOffset: null,
    seedPositions: [1, 106],
    jobId: original.jobId,
  })
  expect(second?.snapshot?.entries.map(({ position }) => position)).toEqual([
    101, 102, 103, 104, 105, 106, 107,
  ])
  const sorted = await readPublicPlaylistEntries(
    playlistId,
    original.jobId,
    0,
    {
      sortBy: 'position',
      direction: 'desc',
    },
  )
  expect(SoundchartsSnapshotEntriesSchema.parse(sorted)).toMatchObject({
    totalCount: 107,
    nextOffset: 100,
    jobId: original.jobId,
  })
  expect(sorted.entries.map(({ position }) => position)).toEqual(
    Array.from({ length: 100 }, (_, index) => 107 - index),
  )
  expect(sorted.entries[0]).toMatchObject({ position: 107, track: null })
  expect(sorted.entries[1]).toMatchObject({
    position: 106,
    track: { id: firstTrack },
    responseId: original.responseId,
  })
  const filtered = await readPublicPlaylistEntries(
    playlistId,
    original.jobId,
    0,
    {
      q: 'entry 10',
      sortBy: 'title',
      direction: 'desc',
    },
  )
  expect(filtered).toMatchObject({ totalCount: 9, nextOffset: null })
  expect(filtered.entries.map(({ position }) => position)).toEqual([
    107, 106, 105, 104, 103, 102, 101, 100, 10,
  ])
  const noResults = await readPublicPlaylistEntries(
    playlistId,
    original.jobId,
    0,
    {
      q: 'entry %',
      sortBy: 'position',
      direction: 'asc',
    },
  )
  expect(noResults).toMatchObject({
    totalCount: 0,
    maxScrobbles: 0,
    nextOffset: null,
    entries: [],
  })
  // Public listings can retain album and artist credits even without a track ID.
  await fixture
    .update(schema.catalogObservation)
    .set({
      details: sql`${schema.catalogObservation.details} || ${JSON.stringify({
        artists: ['Synthetic guest'],
        album: 'Synthetic collection',
        addedAt: earlier.toISOString(),
        unavailableReason: 'Unavailable',
      })}::jsonb`,
    })
    .where(
      and(
        eq(schema.catalogObservation.subjectId, playlistId),
        eq(schema.catalogObservation.jobId, original.jobId),
        eq(schema.catalogObservation.targetKind, 'playlist-entry'),
        eq(schema.catalogObservation.position, 107),
      ),
    )
  for (const q of ['Synthetic guest', 'Synthetic collection']) {
    const page = await readPublicPlaylistEntries(
      playlistId,
      original.jobId,
      0,
      {
        q,
        sortBy: 'added',
        direction: 'asc',
      },
    )
    expect(page).toMatchObject({
      totalCount: 1,
      entries: [
        { position: 107, track: null, unavailableReason: 'Unavailable' },
      ],
    })
  }
  await expect(
    getSoundchartsPlaylist(playlistId, firstTrack, 0, randomUUID()),
  ).rejects.toThrow('Playlist snapshot not found')
})

it('saves a large Soundcharts track list and links every row to its captured page', async () => {
  const uuid = randomUUID()
  const { items } = await discover([placement(uuid, native('large'))], {
    offset: 7,
  })
  const playlistId = items[0]?.playlistId
  if (!playlistId) throw new Error('No synthetic playlist')
  const total = 2_038
  const pageSize = 100
  const sourceItems = Array.from({ length: total }, (_, index) => {
    const position = index + 1
    return {
      position,
      song: {
        uuid:
          position === 1 || position === total ? firstRecording : randomUUID(),
        name: `Synthetic recording ${position}`,
        creditName: 'Synthetic artist',
        duration: 130,
      },
    }
  })
  const rawPages = Array.from(
    { length: Math.ceil(total / pageSize) },
    (_, index) => {
      const offset = index * pageSize
      return JSON.stringify({
        related: {
          playlist: {
            uuid,
            name: 'Synthetic evening list',
            platform: 'spotify',
          },
          date: earlier.toISOString(),
        },
        items: sourceItems.slice(offset, offset + pageSize),
        page: {
          offset,
          total,
          limit: pageSize,
          next:
            offset + pageSize < total
              ? `/next?offset=${offset + pageSize}`
              : null,
        },
      })
    },
  )
  const [firstBody, ...laterBodies] = rawPages
  if (!firstBody) throw new Error('Missing synthetic first response')
  const raw = await evidence(timestamp, firstBody)
  const laterResponses = laterBodies.map((text) => ({ id: randomUUID(), text }))
  const responseIds = [raw.responseId, ...laterResponses.map(({ id }) => id)]
  await fixture.insert(schema.providerResponse).values(
    laterResponses.map(({ id, text }, index) => ({
      id,
      jobId: raw.jobId,
      provider: 'soundcharts',
      attempt: 1,
      ordinal: index + 2,
      phase: 'task',
      method: 'GET',
      status: 200,
      bodyState: 'captured',
      retainedBytes: Buffer.byteLength(text),
      body: { state: 'captured', text },
    })),
  )
  const pages: { first: number; last: number; responseId: string }[] = []
  const snapshot = await fetchSoundchartsSnapshot(
    async (url) => {
      const offset = Number(
        new URL(String(url)).searchParams.get('offset') ?? 0,
      )
      const text = rawPages[offset / pageSize]
      if (!text) throw new Error('Unexpected synthetic page request')
      return new Response(text)
    },
    'fixture-token',
    uuid,
    'spotify',
    async (range) => {
      const responseId = responseIds[pages.length]
      if (!responseId) throw new Error('Missing synthetic response ID')
      pages.push({ ...range, responseId })
    },
  )
  const measured: number[] = []
  statementParameters = measured
  try {
    await publishSoundchartsSnapshot({ ...snapshot, ...raw, playlistId, pages })
  } finally {
    statementParameters = undefined
  }
  expect(measured.length).toBeLessThanOrEqual(30)
  expect(Math.max(...measured)).toBeLessThanOrEqual(8_000)

  const first = await getSoundchartsPlaylist(playlistId, firstTrack)
  expect(first?.snapshot).toMatchObject({
    total,
    responseId: raw.responseId,
    seedPositions: [1, total],
    nextOffset: 100,
  })
  const last = await getSoundchartsPlaylist(playlistId, firstTrack, 2_000)
  expect(last?.snapshot?.nextOffset).toBeNull()
  expect(last?.snapshot?.entries.at(-1)).toMatchObject({
    position: total,
    track: { id: firstTrack },
  })
  const observed = await fixture
    .select({
      position: schema.catalogObservation.position,
      responseId: schema.catalogObservation.responseId,
      targetKind: schema.catalogObservation.targetKind,
      bodyState: schema.providerResponse.bodyState,
    })
    .from(schema.catalogObservation)
    .innerJoin(
      schema.providerResponse,
      and(
        eq(schema.catalogObservation.responseId, schema.providerResponse.id),
        eq(schema.catalogObservation.jobId, schema.providerResponse.jobId),
      ),
    )
    .where(
      and(
        eq(schema.catalogObservation.jobId, raw.jobId),
        eq(schema.catalogObservation.relationshipRole, 'playlist_entry'),
      ),
    )
  const positions = Array.from({ length: total }, (_, index) => index + 1)
  for (const kind of ['track', 'playlist-entry']) {
    expect(
      observed
        .filter(({ targetKind }) => targetKind === kind)
        .map(({ position }) => position)
        .sort((left, right) => (left ?? 0) - (right ?? 0)),
    ).toEqual(positions)
  }
  expect(
    observed.find(({ position, responseId, bodyState }) => {
      const expected = position
        ? responseIds[Math.floor((position - 1) / pageSize)]
        : undefined
      return !expected || responseId !== expected || bodyState !== 'captured'
    }),
  ).toBeUndefined()
})

it('reconciles a provisional identity to an owned import and retains independent views and permissions', async () => {
  const uuid = randomUUID()
  const { items } = await discover([placement(uuid, null)], { offset: 3 })
  const provisional = items[0]?.playlistId
  if (!provisional) throw new Error('No provisional playlist')
  const oldSnapshot = await evidence(earlier)
  await publishSoundchartsSnapshot({
    ...oldSnapshot,
    playlistId: provisional,
    entries: [entry(1, null, 'Previous public snapshot')],
  })
  const verified = await discover([placement(uuid, native('owned'))], {
    offset: 4,
  })
  expect(verified.items[0]?.playlistId).toBe(ownedId)
  expect((await getSoundchartsPlaylistSource(provisional))?.playlistId).toBe(
    ownedId,
  )
  expect(
    (await getSoundchartsPlaylist(provisional, undefined))?.snapshot?.jobId,
  ).toBe(oldSnapshot.jobId)
  expect(
    (await getSoundchartsPlacements(firstTrack, 'spotify', 3)).items[0]
      ?.playlistId,
  ).toBe(ownedId)
  expect(await getPlaylistSummary(provisional)).toMatchObject({ id: ownedId })
  const raw = await evidence()
  await publishSoundchartsSnapshot({
    ...raw,
    playlistId: ownedId,
    entries: [entry(1, null, 'Soundcharts-only track', native('nativeTrack2'))],
  })
  expect(
    (await getSoundchartsPlaylist(ownedId, secondTrack))?.snapshot
      ?.seedPositions,
  ).toEqual([1])
  const spotifyDetail = await getPlaylistDetail(
    ownedId,
    PlaylistDetailQuerySchema.parse({}),
  )
  expect(spotifyDetail.items.items).toMatchObject([
    { position: 1, track: { id: firstTrack } },
  ])
  expect((await listTrackAppearances(firstTrack)).items).toContainEqual({
    id: ownedId,
    title: 'Synthetic import',
    kind: 'playlist',
    relationship: 'playlist',
  })
  expect(
    (await listTrackAppearances(secondTrack)).items.map(({ id }) => id),
  ).not.toContain(ownedId)
  expect(
    await fixture.query.playlist.findFirst({
      where: eq(schema.playlist.id, ownedId),
    }),
  ).toMatchObject({
    source: 'spotify',
    addedToLibrary: true,
    spotifyEditable: true,
    syncSchedule: 'weekly',
  })
})
