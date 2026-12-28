import '@hono/zod-openapi'
import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { and, eq, inArray, isNotNull, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import type { JsonValue } from '@repo/media-plugin-sdk'
import { ALBUM_ADMISSION_METADATA_TASK } from '@repo/schemas/album-admission'
import { AlbumImportPreviewSchema } from '@repo/schemas/album-imports'
import { LIBRARY_JOB_PROVIDER } from '@repo/schemas/job'
import {
  DIRECT_PROVIDER_RESPONSE_SOURCE,
  ProviderResponseCaptureSchema,
} from '@repo/schemas/provider-response'
import { SPOTIFY_TRACK_SEARCH_TASK } from '@repo/schemas/spotify-track-search'
import {
  PlaybackCatalogResultSchema,
  type PlaybackCatalogInput,
} from '@repo/schemas/playback'
import { env } from '@/env'
import { createStableId } from '@/lib/media-utils'
import { logApiRequest, requestQueryLogger } from '@/lib/request-log'
import { parseSpotifyArtistAlbumPage } from '@/lib/spotify-artist-albums'
import { spotifyTokenFixture } from '@/plugins/builtin/__tests__/fixtures/spotify'
import { spotifyPlugin } from '@/plugins/builtin/spotify'
import { observePlaybackCatalog } from '@/services/playback-catalog'
import { observeCatalogMedia } from '@/services/catalog-discoveries'
import * as spotifyOAuth from '@/services/spotify-oauth'
import { resolveConnectAlbumTracks } from '@/services/spotify-connect-transport'
import * as schema from '@/schemas/db'

const database = `spotify_artist_albums_${randomUUID().replaceAll('-', '')}`
const connection = {
  host: env.DATABASE_HOST,
  port: env.DATABASE_PORT,
  user: env.DATABASE_USER,
  password: env.DATABASE_PASSWORD,
}
const admin = new pg.Client({ ...connection, database: env.DATABASE_NAME })
const pool = new pg.Pool({ ...connection, database })
const probeCatalogLock = vi.fn((statement: string, values: number[]) =>
  pool.query(statement, values),
)
let statements: number | undefined
let catalogLocks = 0
const fixture = drizzle(pool, {
  schema,
  logger: {
    logQuery(query: string, params: unknown[]) {
      if (query.includes('pg_advisory_xact_lock(614106)')) catalogLocks++
      requestQueryLogger.logQuery(query, params)
      if (statements !== undefined) statements++
    },
  },
})
const request = vi.fn<typeof fetch>()
const ownerId = 'fixture-owner'
const artistId = 'fixture-artist'
const artistName = 'Artist Fixture'
const spotifyArtistId = 'fixtureartist'.padEnd(22, '0')
const otherSpotifyArtistId = 'anotherartist'.padEnd(22, '0')
const existingAlbumId = 'existingalbum'.padEnd(22, '0')
const outsideAlbumId = 'outsidealbum'.padEnd(22, '0')
const appearanceAlbumId = 'appearancealbum'.padEnd(22, '0')
const listingPath = `/v1/artists/${spotifyArtistId}/albums`

vi.mock('@/lib/db', () => ({
  queryCatalogLockProbe: (...args: Parameters<typeof probeCatalogLock>) =>
    probeCatalogLock(...args),
  get providerLookupDb() {
    return fixture
  },
  get db() {
    return fixture
  },
}))
vi.mock('@/lib/auth', () => ({
  auth: {
    api: {
      async getSession({ headers }: { headers: Headers }) {
        if (!headers.has('cookie')) return null
        return {
          user: { id: ownerId, email: 'owner@example.test', role: 'admin' },
          session: { userId: ownerId },
        }
      },
    },
  },
}))
vi.mock('@/plugins/registry', () => ({
  getScrapePlugin: async (id: string) =>
    id === 'spotify' ? spotifyPlugin : null,
  listLoadedScrapePlugins: async () => [spotifyPlugin],
}))
vi.mock('@/lib/provider-secrets', () => ({
  resolveProviderSecrets: () => ({
    clientId: 'fixture-client',
    clientSecret: 'fixture-client-secret',
    market: 'AU',
  }),
}))

import { processQueuedJobs } from '@/services/jobs'
import * as catalogue from '@/services/album-catalogue'
import {
  dismissCoreMatch,
  readMusicBrainzCoreStates,
} from '@/services/musicbrainz-core-state'
import {
  getMediaSourceSnapshot,
  getMediaSources,
  listMediaSourceSnapshots,
} from '@/services/history'
import {
  addCatalogItem,
  openSpotifyAlbumReference,
  resolveSpotifyAlbumReference,
} from '@/services/spotify-album-reference'
import { refreshTrackAddedDates } from '@/services/spotify-playlists'
import { getTrackDetail, loadTracks } from '@/services/tracks'
import { observeSpotifyArtistAlbumPage } from '@/services/spotify-artist-album-discoveries'
import {
  getJobProviderResponse,
  listJobProviderResponses,
  saveProviderResponseCapture,
} from '@/services/provider-response-history'
import {
  getSpotifyArtistAlbumListing,
  queueSpotifyArtistAlbums,
} from '@/services/spotify-artist-albums'

const credits = [{ id: spotifyArtistId, name: artistName }]
const existingAlbum = {
  id: existingAlbumId,
  name: 'Previously added',
  album_type: 'album',
  artists: credits,
}
const outsideAlbum = {
  id: outsideAlbumId,
  name: 'New release',
  album_type: 'single',
  artists: credits,
  release_date: '2026-11',
}
const appearanceAlbum = {
  id: appearanceAlbumId,
  name: 'Guest appearance',
  album_type: 'compilation',
  album_group: 'appears_on',
  artists: [{ id: otherSpotifyArtistId, name: 'Another Artist' }],
}
const firstPage = {
  items: [existingAlbum, outsideAlbum],
  total: 3,
  offset: 0,
  next: `https://api.spotify.com${listingPath}?offset=2&limit=10`,
}
const lastPage = {
  items: [appearanceAlbum],
  total: 3,
  offset: 2,
  next: null,
}

async function directSpotifyResponses(mediaItemId: string) {
  const history = await listMediaSourceSnapshots(mediaItemId, 'spotify', {
    page: 1,
    size: 20,
  })
  return Promise.all(
    history.items
      .filter(({ source }) => source === DIRECT_PROVIDER_RESPONSE_SOURCE)
      .map(async ({ id, jobId }) => {
        expect(jobId).toBeNull()
        const snapshot = await getMediaSourceSnapshot(
          mediaItemId,
          'spotify',
          id,
        )
        return { id, ...ProviderResponseCaptureSchema.parse(snapshot.data) }
      }),
  )
}

function spotifyApiPaths() {
  return request.mock.calls
    .map(([input]) => new URL(String(input)))
    .filter(({ hostname }) => hostname === 'api.spotify.com')
    .map(({ pathname }) => pathname)
}

let created = false
beforeAll(async () => {
  vi.stubGlobal('fetch', request)
  await admin.connect()
  await admin.query(`create database ${database}`)
  created = true
  await migrate(fixture, { migrationsFolder: './drizzle' })
  await fixture.insert(schema.user).values({
    id: ownerId,
    name: 'Fixture Owner',
    email: 'owner@example.test',
  })
})
beforeEach(async () => {
  await fixture.delete(schema.providerSecret)
})

afterAll(async () => {
  await pool.end()
  if (created) await admin.query(`drop database ${database}`)
  await admin.end()
  vi.unstubAllGlobals()
})

it('resolves the artist, retains pages and relationships, resumes once and serves a completed listing from storage', async () => {
  await fixture.insert(schema.artist).values({ id: artistId, name: artistName })
  await fixture.insert(schema.mediaItem).values({
    id: 'member-album',
    mediaType: 'album',
    title: existingAlbum.name,
    slug: 'member-album',
  })
  await fixture.insert(schema.album).values({
    mediaItemId: 'member-album',
    spotifyUrl: `https://open.spotify.com/album/${existingAlbumId}`,
  })
  await fixture.insert(schema.mediaCredit).values({
    mediaItemId: 'member-album',
    artistId,
    role: 'artist',
  })
  let blocked = true
  request.mockImplementation(async (input) => {
    const url = new URL(String(input))
    if (url.hostname === 'accounts.spotify.com')
      return Response.json(spotifyTokenFixture)
    if (url.pathname === '/v1/search') {
      expect(url.searchParams.get('type')).toBe('artist')
      return Response.json({
        artists: {
          items: credits.map((credit) => ({ ...credit, type: 'artist' })),
          total: 1,
        },
      })
    }
    if (url.pathname === `/v1/artists/${spotifyArtistId}`)
      return Response.json({
        id: spotifyArtistId,
        name: artistName,
        type: 'artist',
      })
    if (url.pathname === listingPath) {
      expect(url.searchParams.get('market')).toBe('AU')
      expect(url.searchParams.get('limit')).toBe('10')
      expect(url.searchParams.get('include_groups')).toBe(
        'album,single,compilation,appears_on',
      )
      if (url.searchParams.get('offset') === '0')
        return Response.json(firstPage)
      if (url.searchParams.get('offset') === '2')
        return blocked
          ? Response.json(
              { error: 'Fixture rate limit' },
              {
                status: 429,
                headers: { 'Retry-After': '60' },
              },
            )
          : Response.json(lastPage)
    }
    throw new Error('Unexpected offline provider request')
  })

  const queued = await Promise.all([
    queueSpotifyArtistAlbums(artistId, ownerId),
    queueSpotifyArtistAlbums(artistId, ownerId),
  ])
  const firstJobId = queued[0]?.job?.jobId
  if (!firstJobId) throw new Error('Expected a listing job')
  expect(queued[1]?.job?.jobId).toBe(firstJobId)
  expect(request).not.toHaveBeenCalled()
  await processQueuedJobs()
  const partial = await getSpotifyArtistAlbumListing(artistId)
  expect(partial.job?.errorMessage).toMatch(/429|rate limit/i)
  expect(partial).toMatchObject({
    artistUrl: `https://open.spotify.com/artist/${spotifyArtistId}`,
    market: 'AU',
    pagesSaved: 1,
    releasesSeen: 2,
    expectedTotal: 3,
    completedAt: null,
    job: { status: 'failed' },
  })
  expect(partial.retryAt).toBeTruthy()
  const firstDiscoveries = await fixture
    .select()
    .from(schema.catalogObservation)
    .where(
      and(
        eq(schema.catalogObservation.operation, 'artist-albums'),
        isNotNull(schema.catalogObservation.mediaItemId),
      ),
    )
  expect(firstDiscoveries).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        mediaItemId: 'member-album',
        subjectId: artistId,
        page: 1,
        position: 1,
      }),
      expect.objectContaining({
        relationshipRole: 'single',
        page: 1,
        position: 2,
      }),
    ]),
  )
  expect(firstDiscoveries).toHaveLength(2)
  const responseId = firstDiscoveries[0]?.responseId
  if (!responseId) throw new Error('Expected discovery response evidence')
  const response = await getJobProviderResponse(firstJobId, responseId)
  expect(response.body).toMatchObject({
    state: 'captured',
    text: JSON.stringify(firstPage),
  })
  const responseList = await listJobProviderResponses(firstJobId, {
    page: 1,
    size: 10,
  })
  expect(responseList.totalCount).toBe(4)
  expect(
    await fixture.$count(
      schema.mediaItem,
      eq(schema.mediaItem.inLibrary, true),
    ),
  ).toBe(1)
  expect(
    await fixture.$count(
      schema.mediaItem,
      eq(schema.mediaItem.inLibrary, false),
    ),
  ).toBe(1)

  // Advance past the simulated provider cooldown without sending real requests.
  await fixture.delete(schema.providerRequestState)
  blocked = false
  request.mockClear()
  const resumed = await queueSpotifyArtistAlbums(artistId, ownerId)
  expect(resumed.job?.jobId).not.toBe(firstJobId)
  await processQueuedJobs()
  const complete = await getSpotifyArtistAlbumListing(artistId)
  expect(complete).toMatchObject({
    pagesSaved: 2,
    releasesSeen: 3,
    expectedTotal: 3,
    completedAt: expect.any(String),
    job: { status: 'succeeded' },
  })
  expect(
    request.mock.calls.map(([input]) => {
      const url = new URL(String(input))
      return [url.pathname, url.searchParams.get('offset')]
    }),
  ).toEqual([[listingPath, '2']])
  expect(
    await fixture.$count(
      schema.mediaItem,
      eq(schema.mediaItem.inLibrary, true),
    ),
  ).toBe(1)
  expect(
    await fixture.$count(
      schema.mediaItem,
      eq(schema.mediaItem.inLibrary, false),
    ),
  ).toBe(2)
  expect(
    await fixture
      .select()
      .from(schema.catalogObservation)
      .where(eq(schema.catalogObservation.operation, 'artist-albums')),
  ).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        relationshipRole: 'appears_on',
        subjectId: artistId,
        page: 2,
        position: 3,
      }),
    ]),
  )
  request.mockClear()
  expect(await queueSpotifyArtistAlbums(artistId, ownerId)).toEqual(complete)
  expect(request).not.toHaveBeenCalled()
  expect(await fixture.$count(schema.scrapeJob)).toBe(2)
}, 30_000)

it('opens an exact recorded parent once, then adds its complete track list', async () => {
  await fixture.delete(schema.providerRequestState)
  const trackId = 'track-with-unlisted-parent'
  const parentId = 'unlistedparent'.padEnd(22, '0')
  const childId = 'catalogchildtrack'.padEnd(22, '0')
  const reference = { trackId, spotifyAlbumId: parentId }
  const parentPath = `/v1/albums/${parentId}`
  const secondChildId = 'secondcatalogchild'.padEnd(22, '0')
  const thirdChildId = 'thirdcatalogchild'.padEnd(22, '0')
  const earlierDate = new Date('2024-06-01')
  const playlistId = 'album-add-preserved-playlist'
  let throttleLastPage = true
  const album = {
    id: parentId,
    name: 'Recorded parent',
    artists: credits,
    album_type: 'album',
    genres: ['Fixture tag'],
    total_tracks: 3,
    tracks: {
      offset: 0,
      total: 3,
      next: `https://api.spotify.com${parentPath}/tracks?offset=1`,
      items: [
        {
          id: childId,
          name: 'Discovered child',
          artists: credits,
          disc_number: 1,
          track_number: 1,
          duration_ms: 90000,
        },
      ],
    },
  }
  await fixture.insert(schema.mediaItem).values({
    id: trackId,
    slug: trackId,
    title: 'Recorded track',
    mediaType: 'track',
  })
  await fixture.insert(schema.libraryTrack).values({
    mediaItemId: trackId,
    spotifyTrackId: secondChildId,
    spotifyAlbumId: parentId,
    albumName: 'Recorded parent',
    dateAdded: earlierDate,
  })
  await fixture.insert(schema.playlist).values({
    id: playlistId,
    kind: 'playlist',
    name: 'Fixture playlist',
    source: 'spotify',
  })
  await fixture.insert(schema.playlistItem).values({
    playlistId,
    mediaItemId: trackId,
    position: 1,
    addedAt: earlierDate,
  })
  await fixture.insert(schema.catalogAddition).values({
    mediaItemId: trackId,
    ownerId,
    addedAt: earlierDate,
  })
  request.mockClear()
  request.mockImplementation(async (input) => {
    const url = new URL(String(input))
    if (url.hostname === 'accounts.spotify.com')
      return Response.json(spotifyTokenFixture)
    if (url.pathname === parentPath) return Response.json(album)
    if (url.pathname === `${parentPath}/tracks`) {
      const offset = Number(url.searchParams.get('offset'))
      expect([1, 2]).toContain(offset)
      if (offset === 2 && throttleLastPage) {
        throttleLastPage = false
        return Response.json(
          { error: { status: 429, message: 'Rate limited' } },
          { status: 429, headers: { 'Retry-After': '60' } },
        )
      }
      return Response.json({
        offset,
        total: 3,
        next:
          offset === 1
            ? `https://api.spotify.com${parentPath}/tracks?offset=2`
            : null,
        items: [
          {
            id: offset === 1 ? secondChildId : thirdChildId,
            name: offset === 1 ? 'Recorded track' : 'Third discovered child',
            artists: credits,
            disc_number: 1,
            track_number: offset + 1,
            duration_ms: 91000,
          },
        ],
      })
    }
    throw new Error('Unexpected offline provider request')
  })
  const jobsBefore = await fixture.$count(schema.scrapeJob)
  await expect(
    openSpotifyAlbumReference(
      { ...reference, spotifyAlbumId: existingAlbumId },
      ownerId,
    ),
  ).rejects.toMatchObject({ response: { statusCode: 404 } })
  const [first, second] = await Promise.all([
    openSpotifyAlbumReference(reference, ownerId),
    openSpotifyAlbumReference(reference, ownerId),
  ])
  expect(first).toEqual({ mediaItemId: expect.any(String) })
  expect(second).toEqual(first)
  expect(
    request.mock.calls.map(([input]) => new URL(String(input)).pathname),
  ).toEqual(['/api/token', parentPath])
  const readParent = () =>
    fixture.query.mediaItem.findFirst({
      where: eq(schema.mediaItem.id, first.mediaItemId),
    })
  expect(await readParent()).toMatchObject({ inLibrary: false })
  expect((await getMediaSources(first.mediaItemId)).providers).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        id: 'spotify',
        latestSnapshot: expect.objectContaining({ jobId: null }),
        returnedTags: ['Fixture tag'],
      }),
    ]),
  )
  const child = await fixture.query.mediaItem.findFirst({
    where: eq(schema.mediaItem.title, 'Discovered child'),
  })
  expect(child).toMatchObject({ inLibrary: false })
  if (!child) throw new Error('Expected a retained child track')
  expect(await getTrackDetail(child.id)).toMatchObject({
    sources: [],
    dateAdded: null,
  })
  expect(await getTrackDetail(trackId)).toMatchObject({
    sources: ['spotify'],
    dateAdded: earlierDate.toISOString(),
  })
  const responses = await directSpotifyResponses(first.mediaItemId)
  expect(responses).toHaveLength(1)
  const [response] = responses
  expect(response).toMatchObject({
    response: {
      status: 200,
      body: { state: 'captured', text: JSON.stringify(album) },
    },
  })
  expect(
    await fixture.query.catalogObservation.findFirst({
      where: and(
        eq(schema.catalogObservation.mediaItemId, child.id),
        eq(schema.catalogObservation.subjectId, first.mediaItemId),
      ),
    }),
  ).toMatchObject({ jobId: null, snapshotId: response?.id, position: 1 })
  request.mockClear()
  expect(await openSpotifyAlbumReference(reference, ownerId)).toEqual(first)
  expect(await readParent()).toMatchObject({ inLibrary: false })
  await expect(
    openSpotifyAlbumReference({ ...reference, add: true }, ownerId),
  ).rejects.toMatchObject({ response: { statusCode: 429 } })
  expect(await readParent()).toMatchObject({ inLibrary: false })
  expect(await getTrackDetail(child.id)).toMatchObject({ inLibrary: false })
  const albumPageRequests = () =>
    request.mock.calls.flatMap(([input]) => {
      const url = new URL(String(input))
      return url.pathname === '/api/token'
        ? []
        : [`${url.pathname}?offset=${url.searchParams.get('offset')}`]
    })
  expect(albumPageRequests()).toEqual([
    `${parentPath}/tracks?offset=1`,
    `${parentPath}/tracks?offset=2`,
  ])
  request.mockClear()
  await expect(
    openSpotifyAlbumReference({ ...reference, add: true }, ownerId),
  ).rejects.toMatchObject({ response: { statusCode: 429 } })
  expect(request).not.toHaveBeenCalled()
  expect(await fixture.$count(schema.scrapeJob)).toBe(jobsBefore)
  await fixture.delete(schema.providerRequestState)
  expect(
    await openSpotifyAlbumReference({ ...reference, add: true }, ownerId),
  ).toEqual(first)
  expect(await readParent()).toMatchObject({ inLibrary: true })
  expect(albumPageRequests()).toEqual([`${parentPath}/tracks?offset=2`])
  const savedChildren = await fixture
    .select({
      id: schema.mediaItem.id,
      spotifyTrackId: schema.libraryTrack.spotifyTrackId,
      position: schema.track.position,
      inLibrary: schema.mediaItem.inLibrary,
    })
    .from(schema.track)
    .innerJoin(
      schema.libraryTrack,
      eq(schema.libraryTrack.mediaItemId, schema.track.trackMediaItemId),
    )
    .innerJoin(
      schema.mediaItem,
      eq(schema.mediaItem.id, schema.libraryTrack.mediaItemId),
    )
    .where(eq(schema.track.albumMediaItemId, first.mediaItemId))
    .orderBy(schema.track.position)
  expect(savedChildren).toEqual([
    { id: child.id, spotifyTrackId: childId, position: 1, inLibrary: true },
    {
      id: trackId,
      spotifyTrackId: secondChildId,
      position: 2,
      inLibrary: true,
    },
    {
      id: expect.any(String),
      spotifyTrackId: thirdChildId,
      position: 3,
      inLibrary: true,
    },
  ])
  const savedAlbum = await fixture.query.album.findFirst({
    where: eq(schema.album.mediaItemId, first.mediaItemId),
  })
  expect(savedAlbum?.dateAdded).toBeInstanceOf(Date)
  await fixture.transaction((tx) =>
    refreshTrackAddedDates(tx, [child.id, trackId]),
  )
  expect(await getTrackDetail(child.id)).toMatchObject({
    inLibrary: true,
    sources: ['album'],
    dateAdded: savedAlbum?.dateAdded?.toISOString(),
  })
  expect(await getTrackDetail(trackId)).toMatchObject({
    inLibrary: true,
    sources: ['album', 'spotify'],
    dateAdded: earlierDate.toISOString(),
  })
  expect(
    await fixture.$count(
      schema.catalogAddition,
      eq(schema.catalogAddition.mediaItemId, child.id),
    ),
  ).toBe(0)
  expect(
    await fixture.$count(
      schema.catalogAddition,
      eq(schema.catalogAddition.mediaItemId, trackId),
    ),
  ).toBe(1)
  expect(await fixture.$count(schema.scrapeJob)).toBe(jobsBefore + 1)
  expect(
    await fixture.query.scrapeJob.findFirst({
      where: eq(schema.scrapeJob.provider, LIBRARY_JOB_PROVIDER),
      columns: { status: true, options: true },
    }),
  ).toMatchObject({
    status: 'queued',
    options: {
      task: ALBUM_ADMISSION_METADATA_TASK,
      albumId: first.mediaItemId,
    },
  })
  expect(
    await fixture.$count(
      schema.catalogAddition,
      eq(schema.catalogAddition.mediaItemId, first.mediaItemId),
    ),
  ).toBe(1)
}, 30_000)

function mockAlbumTracks(
  release: string,
  ids: string[],
  billing: (typeof credits)[] = [],
) {
  const items = ids.map((id, index) => ({
    id,
    name: `Recording ${index + 1}`,
    artists: billing[index] ?? credits,
    disc_number: 1,
    track_number: index + 1,
    duration_ms: 90000,
  }))
  request.mockClear()
  request.mockImplementation(async (input) => {
    const url = new URL(String(input))
    if (url.hostname === 'accounts.spotify.com')
      return Response.json(spotifyTokenFixture)
    expect(url.pathname).toBe(`/v1/albums/${release}`)
    return Response.json({
      id: release,
      name: 'Cold album',
      artists: credits,
      total_tracks: items.length,
      tracks: { items, total: items.length, offset: 0, next: null },
    })
  })
}

it('adds a cold Spotify album with bounded work and retains each recording and credit observation', async () => {
  await fixture.delete(schema.providerRequestState)
  const release = 'coldalbum'.padEnd(22, '0')
  const albumId = await seedParentAlbum('cold-album', release, false)
  const ids = Array.from({ length: 16 }, (_, index) =>
    `coldtrack${index}`.padStart(22, '0'),
  )
  mockAlbumTracks(release, ids)
  const { default: app } = await import('@/app')
  const [origin] = env.TRUSTED_ORIGINS
  if (!origin) throw new Error('The fixture requires a trusted origin.')
  const send = async () => {
    const input = new Request(
      `http://localhost:4000/api/v1/catalog/media/${albumId}/add`,
      {
        method: 'POST',
        headers: { cookie: 'session=fixture', origin },
      },
    )
    return logApiRequest(input, () => app.fetch(input))
  }
  const info = vi.spyOn(console, 'info').mockImplementation(() => {})
  try {
    await fixture.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(614106)`)
      const blocked = await send()
      expect(blocked.status).toBe(503)
      expect(await blocked.json()).toMatchObject({
        data: { reason: 'catalog-write-busy' },
      })
    })
    expect(request).not.toHaveBeenCalled()
    expect(info.mock.calls.map(([line]) => JSON.parse(line))).toContainEqual(
      expect.objectContaining({
        route: '/api/v1/catalog/:kind/:id/add',
        status: 503,
        catalogFailure: 'lock-timeout',
      }),
    )
    info.mockClear()
    const saved = await send()
    expect(saved.status).toBe(200)
    expect(await saved.json()).toMatchObject({
      data: { mediaItemId: albumId, created: true },
    })
    const event = info.mock.calls
      .map(([line]) => JSON.parse(line))
      .find((row) => row.event === 'api.request')
    expect(event).toMatchObject({
      route: '/api/v1/catalog/:kind/:id/add',
      phases: {
        accessCheck: expect.any(Object),
        catalogLookupLock: { drizzleStatementCount: 1 },
        catalogAlbumRead: { durationMs: expect.any(Number) },
        catalogWriteLock: { drizzleStatementCount: 2 },
      },
    })
    expect(event.drizzleStatementCount).toBeLessThan(150)
    expect(JSON.stringify(event)).not.toContain(albumId)
    expect(JSON.stringify(event)).not.toContain(release)
    for (const reply of await Promise.all([send(), send()])) {
      expect(reply.status).toBe(200)
      expect(await reply.json()).toMatchObject({
        data: { mediaItemId: albumId, created: false },
      })
    }
  } finally {
    info.mockRestore()
  }
  expect(spotifyApiPaths()).toEqual([`/v1/albums/${release}`])
  const [snapshot] = await directSpotifyResponses(albumId)
  if (!snapshot) throw new Error('Missing album evidence')
  const observations = await fixture
    .select()
    .from(schema.catalogObservation)
    .where(
      and(
        eq(schema.catalogObservation.snapshotId, snapshot.id),
        eq(schema.catalogObservation.operation, 'provider-result'),
      ),
    )
  expect(observations).toHaveLength(2 + ids.length * 2)
  const positions = await fixture
    .select()
    .from(schema.track)
    .where(eq(schema.track.albumMediaItemId, albumId))
    .orderBy(schema.track.position)
  expect(positions.map((row) => row.externalId)).toEqual(ids)
  for (const { position, trackMediaItemId } of positions) {
    expect(observations).toContainEqual(
      expect.objectContaining({
        subjectId: albumId,
        targetId: trackMediaItemId,
        position,
        relationshipRole: 'track_on_edition',
        details: expect.objectContaining({ disc: 1, nativePosition: position }),
      }),
    )
    expect(observations).toContainEqual(
      expect.objectContaining({
        subjectId: trackMediaItemId,
        targetKind: 'artist',
        relationshipRole: 'artist',
        position: 1,
      }),
    )
  }
})

it('respects a rejected native recording when saving Spotify album evidence', async () => {
  await fixture.delete(schema.providerRequestState)
  const release = 'blockedalbum'.padEnd(22, '0')
  const albumId = await seedParentAlbum('blocked-album', release, false)
  const rejected = 'blockedtrack'.padEnd(22, '0')
  const accepted = 'acceptedtrack'.padEnd(22, '0')
  const blockedId = await seedParentTrack('blocked-recording', {
    spotifyTrackId: rejected,
  })
  await fixture.insert(schema.providerReference).values({
    id: 'album-rejection',
    mediaItemId: blockedId,
    provider: 'spotify',
    referenceType: 'spotify_track',
    externalId: rejected,
    metadata: { rejected: true },
  })
  mockAlbumTracks(release, [rejected, accepted])
  await expect(addCatalogItem(albumId, ownerId)).resolves.toEqual({
    mediaItemId: albumId,
    created: true,
  })
  const rows = await fixture
    .select()
    .from(schema.catalogObservation)
    .where(
      and(
        eq(schema.catalogObservation.subjectId, albumId),
        eq(schema.catalogObservation.operation, 'provider-result'),
        eq(schema.catalogObservation.targetKind, 'track'),
      ),
    )
    .orderBy(schema.catalogObservation.position)
  expect(rows.map((row) => row.position)).toEqual([1, 2])
  expect(rows[0]?.targetId).not.toBe(blockedId)
  expect(rows[1]?.targetId).not.toBe(rows[0]?.targetId)
})

it('preserves per-track artist resolution when two names share one Spotify identity', async () => {
  await fixture.delete(schema.providerRequestState)
  const release = 'mixedbill'.padEnd(22, '0')
  const albumId = await seedParentAlbum('mixed-billing', release, false)
  const native = 'sharedbilling'.padEnd(22, '0')
  const first = { id: native, name: 'First performer' }
  const second = {
    id: 'otherbilling'.padEnd(22, '0'),
    name: 'Second performer',
  }
  for (const [index, { name }] of [first, second].entries()) {
    const id = 'billing-artist-' + index
    const trackId = await seedParentTrack('billing-track-' + index, {
      spotifyTrackId: ('billing' + index).padEnd(22, '0'),
    })
    await fixture.insert(schema.artist).values({ id, name })
    await fixture
      .insert(schema.mediaCredit)
      .values({ mediaItemId: trackId, artistId: id, role: 'artist' })
    await fixture
      .update(schema.mediaItem)
      .set({ metadata: { spotifyArtistCredits: [{ id: native, name }] } })
      .where(eq(schema.mediaItem.id, trackId))
  }
  mockAlbumTracks(
    release,
    ['firstbilling'.padEnd(22, '0'), 'secondbilling'.padEnd(22, '0')],
    [[first], [second]],
  )
  await expect(addCatalogItem(albumId, ownerId)).resolves.toEqual({
    mediaItemId: albumId,
    created: true,
  })
  const artist = await fixture.query.artist.findFirst({
    where: and(
      eq(schema.artist.catalogProvider, 'spotify'),
      eq(schema.artist.catalogExternalId, native),
    ),
  })
  expect(artist?.mergedIntoId).toBe('billing-artist-0')
})

it('saves an album with a verified full track list without reloading Spotify', async () => {
  await fixture.delete(schema.providerRequestState)
  const releaseId = 'fullcachedrelease'.padEnd(22, '0')
  const trackId = 'full-cached-album-track'
  await seedParentTrack(trackId, { spotifyAlbumId: releaseId })
  const childId = 'fullcachedtrack'.padEnd(22, '0')
  request.mockClear()
  request.mockImplementation(async (input) => {
    const url = new URL(String(input))
    if (url.hostname === 'accounts.spotify.com')
      return Response.json(spotifyTokenFixture)
    expect(url.pathname).toBe(`/v1/albums/${releaseId}`)
    return Response.json({
      id: releaseId,
      name: 'Cached album',
      artists: credits,
      total_tracks: 1,
      tracks: {
        offset: 0,
        total: 1,
        next: null,
        items: [
          {
            id: childId,
            name: 'Cached track',
            artists: credits,
            disc_number: 1,
            track_number: 1,
            duration_ms: 90000,
          },
        ],
      },
    })
  })
  const { mediaItemId } = await openSpotifyAlbumReference({ trackId }, ownerId)
  const snapshotCount = await fixture.$count(
    schema.providerSnapshot,
    eq(schema.providerSnapshot.mediaItemId, mediaItemId),
  )
  const [recording] = await fixture
    .select()
    .from(schema.track)
    .where(eq(schema.track.albumMediaItemId, mediaItemId))
  if (!recording) throw new Error('Expected a cached track')
  expect(await getTrackDetail(recording.trackMediaItemId)).toMatchObject({
    inLibrary: false,
    sources: [],
  })
  request.mockClear()
  await expect(addCatalogItem(mediaItemId, ownerId)).resolves.toEqual({
    mediaItemId,
    created: true,
  })
  expect(request).not.toHaveBeenCalled()
  expect(await getTrackDetail(recording.trackMediaItemId)).toMatchObject({
    inLibrary: true,
    sources: ['album'],
  })
  expect(
    await fixture.$count(
      schema.providerSnapshot,
      eq(schema.providerSnapshot.mediaItemId, mediaItemId),
    ),
  ).toBe(snapshotCount)
  await fixture
    .update(schema.mediaItem)
    .set({ inLibrary: false })
    .where(eq(schema.mediaItem.id, recording.trackMediaItemId))
  await expect(addCatalogItem(mediaItemId, ownerId)).resolves.toEqual({
    mediaItemId,
    created: false,
  })
  expect(request).not.toHaveBeenCalled()
  expect(await getTrackDetail(recording.trackMediaItemId)).toMatchObject({
    inLibrary: true,
    sources: ['album'],
  })
})

it('reads a fresh first page after a continuation proves the saved one is stale', async () => {
  await fixture.delete(schema.providerRequestState)
  const releaseId = 'changedtracklist'.padEnd(22, '0')
  const path = `/v1/albums/${releaseId}`
  const trackId = 'changed-album-track'
  await seedParentTrack(trackId, { spotifyAlbumId: releaseId })
  const tracks = Array.from({ length: 3 }, (_, index) => ({
    id: `changedTrack${index}`.padEnd(22, '0'),
    name: `Track ${index + 1}`,
    artists: credits,
    disc_number: 1,
    track_number: index + 1,
    duration_ms: 90000,
  }))
  let headReads = 0
  request.mockClear()
  request.mockImplementation(async (input) => {
    const url = new URL(String(input))
    if (url.hostname === 'accounts.spotify.com')
      return Response.json(spotifyTokenFixture)
    if (url.pathname === path) {
      const changed = headReads++ > 0
      return Response.json({
        id: releaseId,
        name: 'Changing release',
        artists: credits,
        total_tracks: changed ? 3 : 2,
        tracks: {
          offset: 0,
          total: changed ? 3 : 2,
          next: changed
            ? null
            : `https://api.spotify.com${path}/tracks?offset=1`,
          items: changed ? tracks : tracks.slice(0, 1),
        },
      })
    }
    expect(url.pathname).toBe(`${path}/tracks`)
    expect(url.searchParams.get('offset')).toBe('1')
    return Response.json({
      offset: 1,
      total: 3,
      next: null,
      items: tracks.slice(1),
    })
  })
  const { mediaItemId } = await openSpotifyAlbumReference({ trackId }, ownerId)
  await expect(addCatalogItem(mediaItemId, ownerId)).rejects.toMatchObject({
    response: { statusCode: 502 },
  })
  expect(headReads).toBe(1)
  expect(
    await fixture.query.mediaItem.findFirst({
      where: eq(schema.mediaItem.id, mediaItemId),
    }),
  ).toMatchObject({ inLibrary: false })
  expect(await directSpotifyResponses(mediaItemId)).toHaveLength(2)
  request.mockClear()
  await expect(addCatalogItem(mediaItemId, ownerId)).resolves.toMatchObject({
    mediaItemId,
    created: true,
  })
  expect(headReads).toBe(2)
  expect(
    request.mock.calls.map(([input]) => new URL(String(input)).pathname),
  ).toEqual([path])
  expect(
    await fixture.$count(
      schema.track,
      eq(schema.track.albumMediaItemId, mediaItemId),
    ),
  ).toBe(3)
}, 20_000)

it('returns a bounded busy response behind a catalog writer and retries both requests', async () => {
  const { default: app } = await import('@/app')
  const [trustedOrigin] = env.TRUSTED_ORIGINS
  if (!trustedOrigin) throw new Error('The fixture requires a trusted origin.')
  const albumId = await seedParentAlbum('catalog-contention-album')
  const trackId = await seedParentTrack('catalog-contention-track', {
    albumMediaItemId: albumId,
  })
  const attempts = [
    {
      path: '/api/v1/catalog/spotify-album-reference',
      body: { trackId },
    },
    {
      path: '/api/v1/playback/catalog',
      body: {
        operation: 'playback',
        items: [
          {
            kind: 'album',
            spotifyId: 'catalogcontentionalbum',
            title: 'Catalog contention fixture',
            artists: [],
          },
        ],
      },
    },
  ]
  const info = vi.spyOn(console, 'info').mockImplementation(() => {})
  request.mockClear()
  probeCatalogLock.mockClear()
  try {
    const requests = attempts.map(({ path, body }) => {
      return () => {
        const input = new Request(`http://localhost:4000${path}`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            cookie: 'session=fixture',
            origin: trustedOrigin,
          },
          body: JSON.stringify(body),
        })
        return logApiRequest(input, () => app.fetch(input))
      }
    })
    let waiting: Promise<Response[]> | undefined
    const [albumStatus, playbackStatus] = await fixture.transaction(
      async (tx) => {
        await observeCatalogMedia(
          tx,
          {
            kind: 'album',
            title: 'Synthetic holder release',
            provider: 'spotify',
            referenceType: 'spotify',
            externalId: 'cataloglockholder00000',
          },
          {
            provider: 'spotify',
            operation: 'playback',
            occurrenceKey: 'synthetic-holder',
          },
        )
        waiting = Promise.all(requests.map((send) => send()))
        await vi.waitFor(async () => {
          const { rows } = await tx.execute(sql`
          select count(*)::int as waiters from pg_locks
          where locktype = 'advisory' and classid = 0 and objid = 614106
            and not granted and pg_backend_pid() = any(pg_blocking_pids(pid))
        `)
          expect(rows).toEqual([{ waiters: 2 }])
        })
        // A waiter may finish while the writer still holds the lock.
        // Release the writer after the observation window even on the old code.
        const cutoff = AbortSignal.timeout(6500)
        const held = new Promise<Response[]>((resolve) =>
          cutoff.addEventListener('abort', () => resolve([]), { once: true }),
        )
        const responses = await Promise.race([waiting, held])
        for (const response of responses)
          expect(await response.json()).toMatchObject({
            statusCode: 503,
            message:
              'Another update is saving changes to the library. Try again shortly.',
            data: { reason: 'catalog-write-busy' },
          })
        return responses.map(({ status }) => status)
      },
    )
    await waiting
    expect([albumStatus, playbackStatus]).toEqual([503, 503])
    const probes = probeCatalogLock.mock.calls.length
    expect([1, 2]).toContain(probes)
    expect(
      await fixture.$count(
        schema.mediaItem,
        eq(schema.mediaItem.title, 'Catalog contention fixture'),
      ),
    ).toBe(0)
    const retried = await Promise.all(requests.map((send) => send()))
    expect(retried.map(({ status }) => status)).toEqual([200, 200])
    const responses = await Promise.all(
      retried.map((response) => response.json()),
    )
    const replayed = await Promise.all(
      requests.map(async (send) => (await send()).json()),
    )
    expect(replayed).toEqual(responses)
    expect(probeCatalogLock).toHaveBeenCalledTimes(probes)
    expect(
      await fixture.$count(
        schema.mediaItem,
        eq(schema.mediaItem.title, 'Catalog contention fixture'),
      ),
    ).toBe(1)
    expect(request).not.toHaveBeenCalled()
    expect(info.mock.calls.map(([line]) => JSON.parse(line))).toEqual(
      expect.arrayContaining(
        attempts.map(({ path }) =>
          expect.objectContaining({
            event: 'api.request',
            route: path,
            status: 503,
            catalogFailure: 'lock-timeout',
            phases: expect.objectContaining({
              catalogWriteLock: expect.objectContaining({
                drizzleStatementCount: 1,
              }),
            }),
          }),
        ),
      ),
    )
    expect(JSON.stringify(info.mock.calls)).not.toContain(trackId)
    expect(info.mock.calls.map(([line]) => JSON.parse(line))).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          status: 503,
          catalogLockBlocker: { writer: 'catalog-edit', state: 'client-wait' },
        }),
      ]),
    )
    expect(JSON.stringify(info.mock.calls)).not.toContain(
      'cataloglockholder00000',
    )
    expect(JSON.stringify(info.mock.calls)).not.toContain(
      'Catalog contention fixture',
    )
  } finally {
    info.mockRestore()
  }
}, 60_000)

it('acquires the catalog lock once per album CSV preview transaction while playback waits', async () => {
  const { default: app } = await import('@/app')
  const [origin] = env.TRUSTED_ORIGINS
  if (!origin) throw new Error('The fixture requires a trusted origin.')
  const send = (path: string, body: unknown) => {
    const input = new Request(`http://localhost:4000/api/v1/${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: 'session=fixture',
        origin,
      },
      body: JSON.stringify(body),
    })
    return logApiRequest(input, () => app.fetch(input))
  }
  const titles = Array.from({ length: 101 }, (_, i) => `Catalog preview ${i}`)
  const preview = () =>
    send('album-imports/preview', {
      format: 'album-csv',
      fileName: 'fixture.csv',
      content: [
        'title,artist',
        ...titles.map((title) => `${title},Preview artist`),
      ].join('\n'),
    })
  const playback = () =>
    send('playback/catalog', {
      operation: 'playback',
      items: [
        {
          kind: 'album',
          spotifyId: 'catalogpreviewplayback',
          title: 'Playback during preview',
          artists: [],
        },
      ],
    })
  const info = vi.spyOn(console, 'info').mockImplementation(() => {})
  const requests: Promise<Response>[] = []
  try {
    const control = await playback()
    expect(control.status).toBe(200)
    await fixture.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(614106)`)
      catalogLocks = 0
      for (const sendRequest of [preview, playback]) {
        requests.push(sendRequest())
        await vi.waitFor(async () => {
          const { rows } = await tx.execute(sql`
            select count(*)::int as waiting from pg_locks
            where locktype = 'advisory' and classid = 0 and objid = 614106
              and not granted and pg_backend_pid() = any(pg_blocking_pids(pid))
          `)
          expect(rows).toEqual([{ waiting: requests.length }])
        })
      }
    })
    const [checked, playing] = await Promise.all(requests)
    if (!checked || !playing) throw new Error('Both requests must complete.')
    expect([checked.status, playing.status]).toEqual([200, 200])
    expect(await playing.json()).toEqual(await control.json())
    const result = AlbumImportPreviewSchema.parse((await checked.json()).data)
    expect(result.items.map((item) => item.title)).toEqual(titles)
    const saved = await fixture
      .select({ id: schema.catalogObservation.targetId })
      .from(schema.catalogObservation)
      .where(
        and(
          eq(schema.catalogObservation.importId, result.id),
          eq(schema.catalogObservation.targetKind, 'album'),
        ),
      )
      .orderBy(schema.catalogObservation.position)
    expect(saved.map((row) => row.id)).toEqual(
      result.items.map((item) => item.catalogMediaItemId),
    )
    // Two preview batches (100 + 1) and the waiting playback request.
    expect(catalogLocks).toBe(3)
    const previewLog = info.mock.calls
      .map(([line]) => JSON.parse(line))
      .find(
        ({ event, route }) =>
          event === 'api.request' && route === '/api/v1/album-imports/preview',
      )
    expect(previewLog?.drizzleStatementCount).toBeLessThan(250)
    expect(
      await fixture.$count(
        schema.catalogObservation,
        and(
          eq(schema.catalogObservation.importId, result.id),
          eq(schema.catalogObservation.targetKind, 'artist'),
        ),
      ),
    ).toBe(titles.length)
  } finally {
    await Promise.allSettled(requests)
    info.mockRestore()
  }
}, 25_000)

it('only upgrades the provisional album belonging to that queue recording', async () => {
  const title = 'Provisional queue album'
  const items = [1, 2].map((index): PlaybackCatalogInput['items'][number] => ({
    kind: 'track',
    spotifyId: ('provisionalTrack' + index).padEnd(22, '0'),
    title: 'Provisional song ' + index,
    artists: [],
    album: { title, spotifyId: ('provisionalAlbum' + index).padEnd(22, '0') },
  }))
  const [first, second] = items
  if (!first || !second) throw new Error('Missing provisional queue tracks.')
  const initial = await observePlaybackCatalog({
    operation: 'playback-recovery',
    items: [{ ...first, album: { title } }],
  })
  const provisional = initial.items[0]?.album?.id
  if (!provisional) throw new Error('Missing provisional release.')
  const sibling = await seedParentTrack('provisional-sibling', {
    spotifyTrackId: second.spotifyId,
    albumMediaItemId: provisional,
    albumName: title,
  })
  await fixture
    .update(schema.mediaItem)
    .set({ inLibrary: false })
    .where(eq(schema.mediaItem.id, sibling))
  const { items: result } = await observePlaybackCatalog({
    operation: 'playback-queue',
    items,
  })
  for (const row of result) {
    const track = await fixture.query.libraryTrack.findFirst({
      where: eq(schema.libraryTrack.mediaItemId, row.item.id),
    })
    expect(track?.albumMediaItemId).toBe(
      row.item.id === sibling ? provisional : row.album?.id,
    )
  }
})

it('refreshes mixed queue recordings without replacing native links or claiming member references', async () => {
  const credit = {
    name: 'Batch credit',
    spotifyId: 'mixedCredit'.padEnd(22, '0'),
  }
  const items = Array.from(
    { length: 20 },
    (_, index): PlaybackCatalogInput['items'][number] => ({
      kind: 'track',
      spotifyId: 'mixedTrack' + String(index).padStart(12, '0'),
      title: 'Mixed track ' + index,
      artists: index % 2 ? [credit] : [{ name: credit.name }],
      album:
        index === 19
          ? undefined
          : { title: 'Mixed album', spotifyId: 'mixedAlbum'.padEnd(22, '0') },
    }),
  )
  const [first, second, third] = items
  if (!first?.album || !second || !third)
    throw new Error('Missing mixed tracks.')
  const kept = 'keptAlbum'.padEnd(22, '0')
  const linked = await seedParentTrack('mixed-linked', {
    spotifyTrackId: first.spotifyId,
    spotifyAlbumId: kept,
  })
  const missing = await seedParentTrack('mixed-missing', {
    spotifyTrackId: second.spotifyId,
  })
  const alias = await seedParentTrack('mixed-alias', {
    spotifyTrackId: 'mixedNative'.padEnd(22, '0'),
  })
  await fixture.insert(schema.providerReference).values({
    id: 'mixed-reference',
    mediaItemId: alias,
    provider: 'spotify',
    referenceType: 'track',
    externalId: third.spotifyId,
  })
  for (const durationSec of [undefined, 182]) {
    statements = 0
    try {
      const result = await observePlaybackCatalog({
        operation: 'playback-queue',
        items: items.map((item) => ({ ...item, durationSec })),
      })
      expect(statements).toBeLessThan(40)
      expect(result.items.map((item) => item.spotifyId)).toEqual(
        items.map((item) => item.spotifyId),
      )
      expect(result.items.slice(0, 3).map((item) => item.item)).toEqual(
        [linked, missing, alias].map((id) => ({ id, inLibrary: true })),
      )
      expect(result.items.at(-1)).toMatchObject({
        album: null,
        artists: [credit],
      })
    } finally {
      statements = undefined
    }
  }
  for (const { id, parent } of [
    { id: linked, parent: kept },
    { id: missing, parent: first.album.spotifyId },
    { id: alias, parent: null },
  ]) {
    expect(
      await fixture.query.libraryTrack.findFirst({
        where: eq(schema.libraryTrack.mediaItemId, id),
      }),
    ).toMatchObject({ spotifyAlbumId: parent })
  }
  expect(
    await fixture.$count(
      schema.providerReference,
      eq(schema.providerReference.mediaItemId, missing),
    ),
  ).toBe(0)
  const last = items.at(-1)
  if (!last) throw new Error('Missing final queue track.')
  expect(
    await fixture.query.libraryTrack.findFirst({
      where: eq(schema.libraryTrack.spotifyTrackId, last.spotifyId),
    }),
  ).toMatchObject({ durationSec: 182 })

  // The browser sorts standalone albums ahead of tracks in a mixed queue.
  if (!first.album.spotifyId) throw new Error('Missing mixed album.')
  statements = 0
  try {
    const result = await observePlaybackCatalog({
      operation: 'playback-queue',
      items: [
        {
          kind: 'album',
          spotifyId: first.album.spotifyId,
          title: first.album.title,
          artists: [],
        },
        ...items,
      ],
    })
    expect(statements).toBeLessThan(40)
    expect(result.items[0]?.item).toEqual(result.items[1]?.album)
    expect(result.items.slice(1).map((item) => item.spotifyId)).toEqual(
      items.map((item) => item.spotifyId),
    )
  } finally {
    statements = undefined
  }
})

it('keeps the ordered recording fallback for rejected native tracks and aliases of one member', async () => {
  const native = 'queueRejectNative'.padEnd(22, '0')
  const other = 'queueOtherNative'.padEnd(22, '0')
  const alias = 'queueOtherAlias'.padEnd(22, '0')
  const rejected = await seedParentTrack('queue-rejected-native', {
    spotifyTrackId: native,
  })
  const shared = await seedParentTrack('queue-shared-native', {
    spotifyTrackId: other,
  })
  await fixture.insert(schema.providerReference).values([
    {
      id: 'queue-rejection',
      mediaItemId: rejected,
      provider: 'spotify',
      referenceType: 'spotify_track',
      externalId: native,
      metadata: { rejected: true },
    },
    {
      id: 'queue-shared-alias',
      mediaItemId: shared,
      provider: 'spotify',
      referenceType: 'track',
      externalId: alias,
    },
  ])
  const items = [native, alias, other].map(
    (spotifyId, index): PlaybackCatalogInput['items'][number] => ({
      kind: 'track',
      spotifyId,
      title: 'Queue fallback ' + index,
      artists: [],
      album: {
        title: 'Queue release ' + index,
        spotifyId: 'queueRelease' + String(index).padStart(10, '0'),
      },
    }),
  )
  const save = () =>
    observePlaybackCatalog({ operation: 'playback-queue', items })
  const result = await save()
  expect(result.items[0]?.item.id).not.toBe(rejected)
  expect(result.items.slice(1).map((item) => item.item.id)).toEqual([
    shared,
    shared,
  ])
  expect(await save()).toEqual(result)
  expect(
    await fixture.query.libraryTrack.findFirst({
      where: eq(schema.libraryTrack.mediaItemId, shared),
    }),
  ).toMatchObject({ spotifyAlbumId: items[2]?.album?.spotifyId })
  expect(
    await fixture.query.libraryTrack.findFirst({
      where: eq(schema.libraryTrack.mediaItemId, rejected),
    }),
  ).toMatchObject({ spotifyAlbumId: null })
})

it.each(['history', 'provisional', 'rejected'])(
  'preserves separate artist ownership around a %s batch',
  async (scenario) => {
    const native = (scenario + 'Singer').padEnd(22, '0')
    const other = (scenario + 'Other').padEnd(22, '0')
    const items: PlaybackCatalogInput['items'] = []
    for (const [index, spotifyId] of [native, other].entries()) {
      const id = scenario + '-performer-' + index
      const name = scenario + ' artist ' + index
      const trackId = await seedParentTrack(scenario + '-evidence-' + index, {
        spotifyTrackId: (scenario + 'Evidence' + index).padEnd(22, '0'),
      })
      await fixture.insert(schema.artist).values({ id, name })
      await fixture.insert(schema.mediaCredit).values({
        mediaItemId: trackId,
        artistId: id,
        role: 'artist',
      })
      await fixture
        .update(schema.mediaItem)
        .set({ metadata: { spotifyArtistCredits: [{ id: native, name }] } })
        .where(eq(schema.mediaItem.id, trackId))
      items.push({
        kind: 'track',
        spotifyId: (scenario + 'Recording' + index).padEnd(22, '0'),
        title: 'Evidence ' + index,
        artists: [{ name, spotifyId }],
        album:
          scenario === 'provisional' ? { title: 'Provisional' } : undefined,
      })
    }
    if (scenario === 'rejected') {
      const externalId = 'blockedLast'.padEnd(22, '0')
      const mediaItemId = await seedParentTrack('blocked-last')
      await fixture.insert(schema.providerReference).values({
        id: 'blocked-last',
        mediaItemId,
        provider: 'spotify',
        referenceType: 'track',
        externalId,
        metadata: { rejected: true },
      })
      items.push({
        kind: 'track',
        spotifyId: externalId,
        title: 'Last',
        artists: [],
      })
    }
    const result = await observePlaybackCatalog({
      operation:
        scenario === 'history' ? 'playback-recovery' : 'playback-queue',
      items,
    })
    expect(result.items[0]?.artists[0]?.id).toBe(scenario + '-performer-0')
  },
)

it('recovers a full history in order without combining distinct artist credits', async () => {
  const items = Array.from(
    { length: 50 },
    (_, index): PlaybackCatalogInput['items'][number] => ({
      kind: 'track',
      spotifyId: 'historyTrack' + String(index).padStart(10, '0'),
      title: 'History track ' + index,
      album: {
        title: 'History album',
        spotifyId: 'historyAlbum'.padEnd(22, '0'),
      },
      artists: [
        {
          name: index < 25 ? 'First billing' : 'Later billing',
          spotifyId: 'historyArtist'.padEnd(22, '0'),
        },
      ],
    }),
  )
  const operation = 'playback-recovery'
  statements = 0
  let recovered
  try {
    recovered = await observePlaybackCatalog({ operation, items })
    expect(statements).toBeLessThan(65)
  } finally {
    statements = undefined
  }
  expect(recovered.items.map((row) => row.spotifyId)).toEqual(
    items.map((item) => item.spotifyId),
  )
  const first = recovered.items[0]?.artists[0]
  if (!first) throw new Error('Missing recovered artist.')
  expect(first.name).toBe('First billing')
  expect(recovered.items.at(-1)?.artists).toEqual([
    { ...first, name: 'Later billing' },
  ])
  expect(
    await fixture.query.artist.findFirst({
      where: eq(schema.artist.id, first.id),
    }),
  ).toMatchObject({ name: 'First billing' })
  expect(await observePlaybackCatalog({ operation, items })).toEqual(recovered)
})

it('keeps neighbouring recordings batched around a single queue exception', async () => {
  const credit = {
    name: 'Shared singer',
    spotifyId: 'splitArtist'.padEnd(22, '0'),
  }
  const items = Array.from(
    { length: 50 },
    (_, index): PlaybackCatalogInput['items'][number] => ({
      kind: 'track',
      spotifyId: 'splitTrack' + String(index).padStart(12, '0'),
      title: 'Split recording ' + index,
      album: { title: 'Shared album', spotifyId: 'splitAlbum'.padEnd(22, '0') },
      artists: [credit],
    }),
  )
  const middle = items[24]
  if (!middle) throw new Error('Missing queue exception.')
  const initial = await observePlaybackCatalog({
    operation: 'playback-queue',
    items,
  })
  const repeat = async (batch: PlaybackCatalogInput['items'], limit = 175) => {
    statements = 0
    try {
      const result = await observePlaybackCatalog({
        operation: 'playback-queue',
        items: batch,
      })
      expect(statements).toBeLessThan(limit)
      expect(result.items.map((row) => row.spotifyId)).toEqual(
        batch.map((row) => row.spotifyId),
      )
      return result
    } finally {
      statements = undefined
    }
  }

  const provisional = items.map((item, index) =>
    index === 12 || item === middle
      ? { ...item, album: { title: 'Untitled' } }
      : item,
  )
  const temporary = await repeat(provisional, 40)
  expect(temporary.items[12]?.album?.id).toBeTruthy()
  expect(temporary.items[24]?.album?.id).toBeTruthy()
  expect(temporary.items[12]?.album).not.toEqual(temporary.items[24]?.album)
  expect(await repeat(provisional, 40)).toEqual(temporary)
  for (const index of [12, 24]) {
    const item = provisional[index]
    if (!item) throw new Error('Missing provisional recording.')
    const single = await observePlaybackCatalog({
      operation: 'playback-recovery',
      items: [item],
    })
    expect(temporary.items[index]).toEqual(single.items[0])
  }

  const url = 'splitLegacy'.padEnd(22, '0')
  const owner = await seedParentAlbum('split-url-owner', url)
  const legacy = items.map((item) =>
    item === middle
      ? { ...middle, album: { title: 'Legacy', spotifyId: url } }
      : item,
  )
  const claimed = await repeat(legacy)
  expect(claimed.items[24]?.album).toEqual({ id: owner, inLibrary: true })
  // Keep an independent ordered comparison now that recovery can batch too.
  for (const index of [23, 24, 25]) {
    const item = legacy[index]
    if (!item) throw new Error('Missing legacy recording.')
    const single = await observePlaybackCatalog({
      operation: 'playback-recovery',
      items: [item],
    })
    expect(claimed.items[index]).toEqual(single.items[0])
  }

  const standalone = await repeat(
    items.map((item) =>
      item === middle
        ? { kind: 'album', title: 'Legacy', spotifyId: url, artists: [] }
        : item,
    ),
  )
  expect(standalone.items[24]?.item).toEqual(claimed.items[24]?.album)
  expect(standalone.items.slice(25)).toEqual(initial.items.slice(25))

  const rejected = await seedParentTrack('split-rejected')
  await fixture.insert(schema.providerReference).values({
    id: 'split-rejection',
    mediaItemId: rejected,
    provider: 'spotify',
    referenceType: 'spotify_track',
    externalId: middle.spotifyId,
    metadata: { rejected: true },
  })
  const updated = items.map((item) => ({ ...item, durationSec: 193 }))
  expect(await repeat(updated, 70)).toEqual(initial)
  expect(await repeat(updated, 70)).toEqual(initial)
  expect(await repeat(provisional, 70)).toEqual(temporary)
  const saved = await fixture
    .select({ id: schema.libraryTrack.mediaItemId })
    .from(schema.libraryTrack)
    .where(
      and(
        eq(schema.libraryTrack.durationSec, 193),
        inArray(
          schema.libraryTrack.spotifyTrackId,
          items.map((item) => item.spotifyId),
        ),
      ),
    )
  expect(new Set(saved.map((row) => row.id))).toEqual(
    new Set(initial.items.map((row) => row.item.id)),
  )
})

it('saves a full playback queue and an overlapping observation with one lock acquisition each', async () => {
  const { default: app } = await import('@/app')
  const [trustedOrigin] = env.TRUSTED_ORIGINS
  if (!trustedOrigin) throw new Error('The fixture requires a trusted origin.')
  const items = Array.from(
    { length: 50 },
    (_, index): PlaybackCatalogInput['items'][number] => {
      const suffix = String(index).padStart(2, '0')
      return {
        kind: 'track',
        spotifyId: `contendedQueueTrack${suffix}`.padEnd(22, '0'),
        title: `Contended queue track ${suffix}`,
        artists: [],
        album: {
          spotifyId: `contendedQueueAlbum${suffix}`.padEnd(22, '0'),
          title: `Contended queue album ${suffix}`,
        },
      }
    },
  )
  const send = (body: PlaybackCatalogInput) => {
    const input = new Request('http://localhost:4000/api/v1/playback/catalog', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: 'session=fixture',
        origin: trustedOrigin,
      },
      body: JSON.stringify(body),
    })
    return logApiRequest(input, () => app.fetch(input))
  }
  const info = vi.spyOn(console, 'info').mockImplementation(() => {})
  const requests: Promise<Response>[] = []
  const batch: PlaybackCatalogInput = { operation: 'playback-queue', items }
  const countQueueMedia = () =>
    fixture.$count(
      schema.mediaItem,
      sql`${schema.mediaItem.title} like 'Contended queue %'`,
    )
  try {
    await fixture.execute(sql`
      create function wait_for_playback_queue_fixture() returns trigger language plpgsql as $$
      begin
        if new.title = 'Contended queue album 00' then
          perform pg_advisory_xact_lock(6049651);
        elsif not pg_try_advisory_xact_lock(6049652) then
          raise check_violation using message = 'Playback queue rollback fixture';
        end if;
        return new;
      end
      $$;
      create trigger wait_for_playback_queue_fixture before insert on media_item
        for each row when (new.title in ('Contended queue album 00', 'Contended queue track 01'))
        execute function wait_for_playback_queue_fixture()
    `)
    await fixture.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(6049652)`)
      // The second track fails after the album batch and first track are saved.
      expect((await send(batch)).status).toBe(500)
      expect(await countQueueMedia()).toBe(0)
    })
    await fixture.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(6049651)`)
      requests.push(send(batch))
      await vi.waitFor(async () => {
        const { rows } = await tx.execute(sql`
          select exists (
            select from pg_locks holder join pg_locks paused using (pid)
            where holder.locktype = 'advisory' and holder.classid = 0
              and holder.objid = 614106 and holder.granted
              and paused.locktype = 'advisory' and paused.classid = 0
              and paused.objid = 6049651 and not paused.granted
              and pg_backend_pid() = any(pg_blocking_pids(paused.pid))
          ) as waiting
        `)
        expect(rows).toEqual([{ waiting: true }])
      })
      requests.push(send({ operation: 'playback', items: items.slice(-1) }))
      await vi.waitFor(async () => {
        const { rows } = await tx.execute(sql`
          select count(*)::int as waiting from pg_locks
          where locktype = 'advisory' and classid = 0 and objid = 614106
            and database = (select oid from pg_database where datname = current_database())
            and not granted and cardinality(pg_blocking_pids(pid)) > 0
        `)
        expect(rows).toEqual([{ waiting: 1 }])
      })
    })
    const responses = await Promise.all(requests)
    expect(responses.map(({ status }) => status)).toEqual([200, 200])
    const [queued, playing] = responses
    if (!queued || !playing) throw new Error('Both requests must complete.')
    const initial = await queued.json()
    const batchResult = PlaybackCatalogResultSchema.parse(initial.data)
    const playingResult = PlaybackCatalogResultSchema.parse(
      (await playing.json()).data,
    )
    expect(batchResult.items.map(({ spotifyId }) => spotifyId)).toEqual(
      items.map(({ spotifyId }) => spotifyId),
    )
    expect(playingResult.items[0]?.item).toEqual(batchResult.items.at(-1)?.item)
    expect(playingResult.items[0]?.album).toEqual(
      batchResult.items.at(-1)?.album,
    )
    const replay = await send(batch)
    expect(replay.status).toBe(200)
    expect(await replay.json()).toEqual(initial)
    expect(await countQueueMedia()).toBe(100)
    const logged = info.mock.calls
      .map(([line]) => JSON.parse(line))
      .filter(({ event }) => event === 'api.request')
    expect(
      logged.map(({ phases }) => phases.catalogWriteLock.drizzleStatementCount),
    ).toEqual([1, 1, 1, 1])
    for (const { drizzleStatementCount } of logged)
      expect(drizzleStatementCount).toBeLessThan(40)
  } finally {
    await Promise.allSettled(requests)
    await fixture.execute(sql`
      drop trigger if exists wait_for_playback_queue_fixture on media_item;
      drop function if exists wait_for_playback_queue_fixture()
    `)
    info.mockRestore()
  }
}, 25_000)

it('keeps the first queue album, fills its missing artwork and respects a rejected release', async () => {
  const spotifyId = 'queueSharedAlbum'.padEnd(22, '0')
  const artworkUrl = 'https://example.test/queue-art'
  const credit = {
    name: 'Queue credit',
    spotifyId: 'queueArtist'.padEnd(22, '0'),
  }
  const items = ['First title', 'Later title'].map(
    (title, index): PlaybackCatalogInput['items'][number] => ({
      kind: 'track',
      spotifyId: `queueSibling${index}`.padEnd(22, '0'),
      title: `Sibling ${index}`,
      album: { spotifyId, title },
      artists: [credit],
      isrc: `USABC123456${index}`,
      artworkUrl: index ? artworkUrl : undefined,
    }),
  )
  const result = await observePlaybackCatalog({
    operation: 'playback-queue',
    items,
  })
  const parent = result.items[0]?.album
  if (!parent) throw new Error('Expected a queue album.')
  expect(result.items[1]?.album).toEqual(parent)
  for (const row of result.items) {
    expect(row.artists).toMatchObject([credit])
    expect(row.libraryTrackId).toBeUndefined()
    expect(
      await fixture.$count(
        schema.providerReference,
        and(
          eq(schema.providerReference.mediaItemId, row.item.id),
          eq(schema.providerReference.referenceType, 'isrc'),
        ),
      ),
    ).toBe(0)
  }
  expect(
    await fixture.query.mediaItem.findFirst({
      where: eq(schema.mediaItem.id, parent.id),
    }),
  ).toMatchObject({ title: 'First title', artworkUrl, inLibrary: false })
  const rejected = 'queueRejectedAlbum'.padEnd(22, '0')
  const id = await seedParentAlbum('queue-rejected-member', rejected)
  await fixture.insert(schema.providerReference).values({
    id: 'rejected-queue-reference',
    mediaItemId: id,
    provider: 'spotify',
    referenceType: 'spotify',
    externalId: rejected,
    metadata: { rejected: true },
  })
  const retry = await observePlaybackCatalog({
    operation: 'playback-queue',
    items: items.map((item, index) => ({
      ...item,
      spotifyId: `queueRejected${index}`.padEnd(22, '0'),
      album: { spotifyId: rejected, title: 'Other edition' },
    })),
  })
  expect(retry.items[0]?.album).toMatchObject({ inLibrary: false })
  expect(retry.items[0]?.album?.id).not.toBe(id)
  expect(retry.items[1]?.album).toEqual(retry.items[0]?.album)
})

it('resolves URL-only and competing queue album owners in order', async () => {
  const unique = 'queueUrlOnly'.padEnd(22, '0')
  const shared = 'queueAmbiguousUrl'.padEnd(22, '0')
  const owner = await seedParentAlbum('queue-url-only', unique)
  await seedParentAlbum('queue-url-a', shared)
  await seedParentAlbum('queue-url-b', shared)
  const items = [unique, shared, shared].map(
    (spotifyId, index): PlaybackCatalogInput['items'][number] => ({
      kind: 'track',
      spotifyId: `queueUrlTrack${index}`.padEnd(22, '0'),
      title: `URL track ${index}`,
      album: { spotifyId, title: 'URL parent' },
      artists: [],
    }),
  )
  const observe = () =>
    observePlaybackCatalog({ operation: 'playback-queue', items })
  const result = await observe()
  expect(result.items[0]?.album).toEqual({ id: owner, inLibrary: true })
  expect(result.items[1]?.album).toMatchObject({ inLibrary: false })
  expect(result.items[2]?.album).toEqual(result.items[1]?.album)
  expect(await observe()).toEqual(result)
})

it('rechecks an occupied album address after the first queue track supplies its native reference', async () => {
  for (const operation of [
    'playback-recovery',
    'playback-queue',
  ] satisfies PlaybackCatalogInput['operation'][]) {
    const prefix = operation === 'playback-queue' ? 'queued' : 'ordered'
    const spotifyId = `${prefix}Unclaimed`.padEnd(22, '0')
    const key = ['spotify', 'spotify', spotifyId]
    const id = createStableId('catalog-album', JSON.stringify(key))
    const separate = createStableId(
      'catalog-album',
      JSON.stringify([...key, 'separate']),
    )
    await seedParentAlbum(id, undefined, false)
    await fixture.insert(schema.mediaOverride).values({
      id: `${prefix}-rejection`,
      mediaItemId: id,
      field: 'albumMatchRejection',
      value: {
        provider: 'spotify',
        sourceProvider: 'spotify',
        snapshotId: 'fixture-rejected-snapshot',
        referenceType: 'url',
        identifier: `https://open.spotify.com/album/${spotifyId}`,
      },
    })
    const { items } = await observePlaybackCatalog({
      operation,
      items: [1, 2].map((index) => ({
        kind: 'track',
        spotifyId: `${prefix}Recording${index}`.padEnd(22, '0'),
        title: `Recording ${index}`,
        album: { spotifyId, title: 'Former album' },
        artists: [],
      })),
    })
    expect(
      items.map((item) => item.album?.id),
      operation,
    ).toEqual([id, separate])
  }
})

it('writes a new and repeated 20-entry artist release page in bounded database work', async () => {
  const sourceId = 'artist-page-writer'
  await fixture
    .insert(schema.artist)
    .values({ id: sourceId, name: 'Artist Page Fixture' })
  const releases = Array.from({ length: 20 }, (_, index) => ({
    externalId: `writerRelease${index}`.padEnd(22, '0'),
    title: `Fixture release ${index}`,
    primary: index % 2 === 0,
    position: index + 1,
    relationshipRole: index % 2 === 0 ? 'album' : 'appears_on',
    credits:
      index % 2 === 0
        ? [{ externalId: spotifyArtistId, name: artistName }]
        : [
            {
              externalId: 'writerAppearanceArtist'.padEnd(22, '0'),
              name: 'Artist Page Appearance Fixture',
            },
          ],
    artworkUrl: undefined,
    releaseDate: undefined,
    trackCount: undefined,
  })).map((release) => ({
    ...release,
    spotifyUrl: `https://open.spotify.com/album/${release.externalId}`,
  }))
  for (const limit of [13, 12]) {
    statements = 0
    try {
      await fixture.transaction(async (tx) => {
        await tx.execute(sql`select pg_advisory_xact_lock(614106)`)
        await observeSpotifyArtistAlbumPage(tx, releases, {
          artistId: sourceId,
          occurrencePrefix: 'fixture-catalogue',
          page: 1,
        })
      })
      expect(statements).toBeLessThanOrEqual(limit)
    } finally {
      statements = undefined
    }
  }
  expect(
    await fixture.$count(
      schema.catalogObservation,
      and(
        eq(schema.catalogObservation.subjectId, sourceId),
        isNotNull(schema.catalogObservation.mediaItemId),
      ),
    ),
  ).toBe(20)
})

it('uses a legacy Spotify album URL only after excluding blocked reference matches', async () => {
  const externalId = 'writerLegacyRelease'.padEnd(22, '0')
  const blockedId = 'writer-legacy-blocked'
  const legacyId = 'writer-legacy-member'
  const ids = [blockedId, legacyId]
  await fixture.insert(schema.mediaItem).values(
    ids.map((id): typeof schema.mediaItem.$inferInsert => ({
      id,
      title: id,
      slug: id,
      mediaType: 'album',
    })),
  )
  await fixture.insert(schema.album).values(
    ids.map((mediaItemId) => ({
      mediaItemId,
      spotifyUrl: `https://open.spotify.com/album/${externalId}`,
    })),
  )
  await fixture.insert(schema.providerReference).values([
    {
      id: 'writer-blocked-native',
      mediaItemId: blockedId,
      provider: 'spotify',
      referenceType: 'spotify',
      externalId,
    },
    {
      id: 'writer-blocked-native-alias',
      mediaItemId: blockedId,
      provider: 'spotify',
      referenceType: 'album',
      externalId,
      metadata: { verified: false },
    },
  ])
  const { releases } = parseSpotifyArtistAlbumPage(
    {
      offset: 0,
      total: 1,
      next: null,
      items: [{ ...outsideAlbum, id: externalId }],
    },
    spotifyArtistId,
    0,
  )
  const observed = await fixture.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(614106)`)
    return observeSpotifyArtistAlbumPage(tx, releases, {
      occurrencePrefix: 'fixture-writer-legacy',
      page: 1,
    })
  })
  expect(observed.get(externalId)).toBe(legacyId)
  expect(
    await fixture.query.mediaItem.findFirst({
      where: eq(schema.mediaItem.id, legacyId),
    }),
  ).toMatchObject({ inLibrary: true, title: legacyId })
})

it('preserves ambiguous album identities and duplicate response positions', async () => {
  const sourceId = 'artist-page-ambiguous'
  const externalId = 'ambiguousAlbum'.padEnd(22, '0')
  await fixture
    .insert(schema.artist)
    .values({ id: sourceId, name: 'Ambiguity Fixture' })
  const members = ['confirmed-album-one', 'confirmed-album-two']
  await fixture.insert(schema.mediaItem).values(
    members.map((id): typeof schema.mediaItem.$inferInsert => ({
      id,
      title: id,
      slug: id,
      mediaType: 'album',
    })),
  )
  await fixture
    .insert(schema.album)
    .values(members.map((id) => ({ mediaItemId: id })))
  await fixture.insert(schema.providerReference).values(
    members.map((id) => ({
      id: 'spotify-' + id,
      mediaItemId: id,
      provider: 'spotify',
      referenceType: 'album',
      externalId,
    })),
  )
  const response = parseSpotifyArtistAlbumPage(
    {
      offset: 0,
      total: 2,
      next: null,
      items: [
        { ...outsideAlbum, id: externalId },
        { ...appearanceAlbum, id: externalId },
      ],
    },
    spotifyArtistId,
    0,
  )
  const save = () =>
    fixture.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(614106)`)
      await observeSpotifyArtistAlbumPage(tx, response.releases, {
        artistId: sourceId,
        occurrencePrefix: 'fixture-ambiguous',
        page: 1,
      })
    })
  await Promise.all([save(), save()])
  const discoveries = await fixture
    .select()
    .from(schema.catalogObservation)
    .where(eq(schema.catalogObservation.subjectId, sourceId))
    .orderBy(schema.catalogObservation.position)
  const localId = discoveries[0]?.mediaItemId
  if (!localId) throw new Error('Missing provisional album identity')
  expect(members).not.toContain(localId)
  expect(
    discoveries.map(({ mediaItemId, position, relationshipRole }) => ({
      mediaItemId,
      position,
      relationshipRole,
    })),
  ).toEqual([
    { mediaItemId: localId, position: 1, relationshipRole: 'single' },
    { mediaItemId: localId, position: 2, relationshipRole: 'appears_on' },
  ])
  expect(
    await fixture.query.mediaItem.findFirst({
      where: eq(schema.mediaItem.id, localId),
    }),
  ).toMatchObject({ inLibrary: false, title: outsideAlbum.name })
  for (const id of members) {
    expect(
      await fixture.query.mediaItem.findFirst({
        where: eq(schema.mediaItem.id, id),
      }),
    ).toMatchObject({ inLibrary: true, title: id })
  }
})

it('uses Core service identities for discography releases and artist credits without additional requests', async () => {
  const sourceId = 'core-discography-source'
  const artistId = 'core-discography-artist'
  const albumId = 'core-discography-album'
  const name = 'Synthetic Discography Guest'
  const title = 'Synthetic Discography Album'
  const spotifyAlbum = 'coreDiscographyAlbum'.padEnd(22, '0')
  const spotifyGuest = 'coreDiscographyArtist'.padEnd(22, '0')
  const tidalAlbum = '9753101'
  const tidalGuest = '9753102'
  const group = randomUUID()
  const edition = randomUUID()
  const artist = randomUUID()
  await fixture.insert(schema.artist).values([
    { id: sourceId, name: 'Synthetic Listing Artist' },
    {
      id: artistId,
      name,
      catalogProvider: 'tidal',
      catalogExternalId: tidalGuest,
    },
    { id: 'core-discography-homonym', name },
  ])
  await fixture.insert(schema.mediaItem).values({
    id: albumId,
    slug: albumId,
    title,
    mediaType: 'album',
    inLibrary: true,
  })
  await fixture.insert(schema.album).values({ mediaItemId: albumId })
  await fixture
    .insert(schema.mediaCredit)
    .values({ mediaItemId: albumId, artistId, role: 'artist' })
  await fixture.insert(schema.providerReference).values({
    id: 'core-discography-tidal-album',
    mediaItemId: albumId,
    provider: 'tidal',
    referenceType: 'album',
    externalId: tidalAlbum,
  })
  const release = { title, 'artist-credit': [{ artist: { id: artist, name } }] }
  const records: Record<string, JsonValue> = {
    [`spotify:${spotifyAlbum}`]: {
      kind: 'candidates',
      groupIds: [group],
      editionIds: [edition],
      truncated: false,
    },
    [`group:${group}`]: { kind: 'group', group: { ...release, id: group } },
    [`edition:${edition}`]: {
      kind: 'edition',
      groupId: group,
      edition: {
        ...release,
        id: edition,
        relations: [
          {
            type: 'free streaming',
            'type-id': '08445ccf-7b99-4438-9f9a-fb9ac18099ee',
            'target-type': 'url',
            direction: 'forward',
            url: { resource: `https://open.spotify.com/album/${spotifyAlbum}` },
          },
          {
            type: 'streaming',
            'type-id': '320adf26-96fa-4183-9045-1f5f32f833cb',
            'target-type': 'url',
            direction: 'forward',
            url: { resource: `https://tidal.com/browse/album/${tidalAlbum}` },
          },
        ],
      },
    },
    [`spotify-artist:${spotifyGuest}`]: {
      kind: 'identities',
      ids: [artist],
      truncated: false,
    },
    [`artist:${artist}`]: {
      kind: 'artist',
      id: artist,
      name,
      aliases: [],
      artists: [],
      durationMs: null,
      isrcs: [],
      services: [
        { provider: 'spotify', id: spotifyGuest },
        { provider: 'tidal', id: tidalGuest },
      ],
    },
  }
  const core = vi
    .spyOn(catalogue, 'musicBrainzCatalogueBatchLookup')
    .mockImplementation(
      () => async (keys) =>
        new Map(
          keys.flatMap((key) => {
            const value = records[key]
            return value === undefined
              ? []
              : [
                  [
                    key,
                    {
                      revision: 'fixture-core',
                      snapshotDate: '2026-11-28',
                      value,
                    },
                  ],
                ]
          }),
        ),
    )
  const response = parseSpotifyArtistAlbumPage(
    {
      offset: 4,
      total: 5,
      next: null,
      items: [
        {
          ...appearanceAlbum,
          id: spotifyAlbum,
          name: title,
          artists: [{ id: spotifyGuest, name }],
        },
      ],
    },
    spotifyArtistId,
    4,
  )
  const save = () =>
    fixture.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(614106)`)
      return observeSpotifyArtistAlbumPage(tx, response.releases, {
        artistId: sourceId,
        occurrencePrefix: sourceId,
        page: 2,
      })
    })
  request.mockClear()
  try {
    expect((await save()).get(spotifyAlbum)).toBe(albumId)
    expect((await save()).get(spotifyAlbum)).toBe(albumId)
    expect(
      await fixture.query.catalogObservation.findMany({
        where: and(
          eq(schema.catalogObservation.subjectId, sourceId),
          eq(schema.catalogObservation.targetKind, 'album'),
        ),
      }),
    ).toMatchObject([
      {
        mediaItemId: albumId,
        page: 2,
        position: 5,
        relationshipRole: 'appears_on',
        details: {
          musicbrainzCore: {
            revision: 'fixture-core',
            matchedBy: 'streaming-link',
          },
        },
      },
    ])
    expect(
      await fixture.query.catalogObservation.findMany({
        where: and(
          eq(schema.catalogObservation.subjectId, albumId),
          eq(schema.catalogObservation.targetKind, 'artist'),
        ),
      }),
    ).toMatchObject([{ targetId: artistId, position: 1 }])
    const states = await readMusicBrainzCoreStates(fixture, {
      mediaItemIds: [albumId],
      artistIds: [artistId],
    })
    expect(states.media.get(albumId)?.evidence.identities).toContainEqual({
      provider: 'musicbrainz',
      referenceType: 'release',
      externalId: edition,
    })
    const guest = states.artists.get(artistId)
    expect(guest?.evidence).toMatchObject({
      matchedBy: 'spotify-artist',
      identities: expect.arrayContaining([
        {
          provider: 'musicbrainz',
          referenceType: 'artist',
          externalId: artist,
        },
      ]),
    })
    if (!guest) throw new Error('Missing Core artist evidence')
    await fixture.transaction((tx) =>
      dismissCoreMatch(tx, { kind: 'artist', id: artistId }, guest.updatedAt),
    )
    await save()
    expect(
      (
        await readMusicBrainzCoreStates(fixture, { artistIds: [artistId] })
      ).artists.get(artistId)?.status,
    ).toBe('dismissed')
    expect(request).not.toHaveBeenCalled()
  } finally {
    core.mockRestore()
  }
})

it('retains exact-parent failures in Sources and retries that release by ID', async () => {
  await fixture.delete(schema.providerRequestState)
  const trackId = 'track-with-withdrawn-parent'
  const spotifyAlbumId = 'withdrawnparent'.padEnd(22, '0')
  const reference = { trackId, spotifyAlbumId }
  const parentPath = `/v1/albums/${spotifyAlbumId}`
  const parentId = await seedParentAlbum(
    'withdrawn-outside-release',
    spotifyAlbumId,
    false,
  )
  await seedParentTrack(trackId, {
    spotifyAlbumId,
    albumName: 'Withdrawn album',
  })
  const jobsBefore = await fixture.$count(schema.scrapeJob)
  const notFound = { error: { status: 404, message: 'Not found' } }
  request.mockClear()
  request.mockImplementation(async (input) => {
    const url = new URL(String(input))
    if (url.hostname === 'accounts.spotify.com')
      return Response.json(spotifyTokenFixture)
    if (url.pathname === parentPath)
      return Response.json(notFound, { status: 404 })
    throw new Error('Unexpected offline provider request')
  })
  expect(await resolveSpotifyAlbumReference(reference, ownerId)).toEqual({
    mediaItemId: parentId,
  })
  expect(request).not.toHaveBeenCalled()
  await expect(
    resolveSpotifyAlbumReference({ ...reference, read: true }, ownerId),
  ).rejects.toMatchObject({ response: { statusCode: 404 } })
  expect(spotifyApiPaths()).toEqual([parentPath])
  const sources = await getMediaSources(parentId)
  expect(sources.providers).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        id: 'spotify',
        latestSnapshot: null,
      }),
    ]),
  )
  expect(await directSpotifyResponses(parentId)).toMatchObject([
    {
      request: { url: `https://api.spotify.com${parentPath}` },
      response: {
        status: 404,
        body: { state: 'captured', text: JSON.stringify(notFound) },
      },
    },
  ])

  await fixture.delete(schema.providerRequestState)
  request.mockClear()
  const otherId = 'wrongalbumresponse'.padEnd(22, '0')
  request.mockImplementation(
    albumRequest(spotifyAlbumId, 'Wrong release', otherId),
  )
  await expect(
    openSpotifyAlbumReference(reference, ownerId),
  ).rejects.toMatchObject({ response: { statusCode: 502 } })
  expect(spotifyApiPaths()).toEqual([parentPath])
  expect(await getMediaSources(parentId)).toMatchObject({
    providers: [{ id: 'spotify', latestSnapshot: null }],
  })
  expect(await directSpotifyResponses(parentId)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        response: expect.objectContaining({
          status: 200,
          body: expect.objectContaining({
            text: expect.stringContaining(otherId),
          }),
        }),
      }),
    ]),
  )
  expect(
    await fixture.query.mediaItem.findFirst({
      where: eq(schema.mediaItem.title, 'Wrong release'),
    }),
  ).toBeUndefined()

  await fixture.delete(schema.providerRequestState)
  request.mockClear()
  request.mockImplementation(async (input) => {
    const url = new URL(String(input))
    if (url.hostname === 'accounts.spotify.com')
      return Response.json(spotifyTokenFixture)
    if (url.pathname === parentPath)
      return Response.json(
        { error: { status: 429, message: 'Rate limited' } },
        {
          status: 429,
          headers: { 'Retry-After': '60' },
        },
      )
    throw new Error('Unexpected offline provider request')
  })
  for (let attempt = 0; attempt < 2; attempt++) {
    await expect(
      openSpotifyAlbumReference(reference, ownerId),
    ).rejects.toMatchObject({ response: { statusCode: 429 } })
  }
  expect(spotifyApiPaths()).toEqual([parentPath])

  await fixture.delete(schema.providerRequestState)
  request.mockClear()
  request.mockImplementation(albumRequest(spotifyAlbumId, 'Returned release'))
  const retry = await openSpotifyAlbumReference(reference, ownerId)
  expect(retry).toEqual({ mediaItemId: parentId })
  expect(spotifyApiPaths()).toEqual([parentPath])
  expect(
    (await directSpotifyResponses(parentId))
      .map(({ response }) => response.status)
      .sort(),
  ).toEqual([200, 200, 404, 429])
  request.mockClear()
  expect(await openSpotifyAlbumReference(reference, ownerId)).toEqual(retry)
  expect(request).not.toHaveBeenCalled()
  expect(await fixture.$count(schema.scrapeJob)).toBe(jobsBefore)
}, 20_000)

async function seedParentTrack(
  id: string,
  data: Partial<typeof schema.libraryTrack.$inferInsert> = {},
) {
  await fixture
    .insert(schema.mediaItem)
    .values({ id, slug: id, title: id, mediaType: 'track' })
  await fixture.insert(schema.libraryTrack).values({ ...data, mediaItemId: id })
  return id
}

async function seedParentAlbum(
  id: string,
  spotifyAlbumId?: string,
  inLibrary = true,
) {
  await fixture
    .insert(schema.mediaItem)
    .values({ id, slug: id, title: id, mediaType: 'album', inLibrary })
  await fixture.insert(schema.album).values({
    mediaItemId: id,
    spotifyUrl: spotifyAlbumId
      ? `https://open.spotify.com/album/${spotifyAlbumId}`
      : undefined,
  })
  return id
}

function albumRequest(
  spotifyAlbumId: string,
  name: string,
  responseId = spotifyAlbumId,
): typeof fetch {
  return async (input) => {
    const url = new URL(String(input))
    if (url.hostname === 'accounts.spotify.com')
      return Response.json(spotifyTokenFixture)
    if (url.pathname === `/v1/albums/${spotifyAlbumId}`)
      return Response.json({
        id: responseId,
        name,
        artists: credits,
        total_tracks: 0,
        tracks: { items: [], total: 0, offset: 0, next: null },
      })
    throw new Error('Unexpected offline provider request')
  }
}

it('uses already-retained Spotify evidence after the projection lock is busy', async () => {
  const { default: app } = await import('@/app')
  const [origin] = env.TRUSTED_ORIGINS
  if (!origin) throw new Error('The fixture requires a trusted origin.')
  const release = 'catalogbusyprojection0'
  const title = 'Synthetic projection release'
  const albumId = await seedParentAlbum(
    'busy-projection-release',
    release,
    false,
  )
  const trackId = await seedParentTrack('busy-projection-track', {
    spotifyAlbumId: release,
  })
  await fixture.delete(schema.providerRequestState)
  request.mockClear()
  const holderReady = Promise.withResolvers<void>()
  const releaseHolder = Promise.withResolvers<void>()
  let holder: Promise<void> | undefined
  const readAlbum = albumRequest(release, title)
  request.mockImplementation(async (input, init) => {
    if (new URL(String(input)).pathname === `/v1/albums/${release}`) {
      holder = fixture.transaction(async (tx) => {
        await tx.execute(sql`select pg_advisory_xact_lock(614106)`)
        holderReady.resolve()
        await releaseHolder.promise
      })
      await holderReady.promise
    }
    return readAlbum(input, init)
  })
  const send = () =>
    app.request('/api/v1/catalog/spotify-album-reference', {
      method: 'POST',
      headers: {
        origin,
        cookie: 'session=fixture',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ trackId, spotifyAlbumId: release, read: true }),
    })
  try {
    const timeout = await send()
    expect(timeout.status).toBe(503)
    expect(await directSpotifyResponses(albumId)).toMatchObject([
      { request: { url: `https://api.spotify.com/v1/albums/${release}` } },
    ])
    expect(
      await fixture.$count(
        schema.providerCurrentState,
        eq(schema.providerCurrentState.mediaItemId, albumId),
      ),
    ).toBe(0)
  } finally {
    releaseHolder.resolve()
    await holder
  }
  const retried = await send()
  expect(retried.status).toBe(200)
  expect(await retried.json()).toMatchObject({ data: { mediaItemId: albumId } })
  expect(spotifyApiPaths()).toEqual([`/v1/albums/${release}`])
  expect(
    await fixture.$count(
      schema.providerCurrentState,
      eq(schema.providerCurrentState.mediaItemId, albumId),
    ),
  ).toBe(1)
  expect(
    await fixture.query.mediaItem.findFirst({
      where: eq(schema.mediaItem.id, albumId),
    }),
  ).toMatchObject({ inLibrary: false })
}, 15_000)

it('opens a linked local album and prefers a different exact known edition over a title link', async () => {
  const localId = await seedParentAlbum('local-album-for-parent')
  const localTrack = await seedParentTrack('local-album-track', {
    albumMediaItemId: localId,
    albumLinkStrategy: 'album-track-list',
  })
  const spotifyAlbumId = 'exactreleasedifferent'.padEnd(22, '0')
  const exactId = await seedParentAlbum('exact-known-release', spotifyAlbumId)
  const exactTrack = await seedParentTrack('other-edition-track', {
    albumMediaItemId: localId,
    albumLinkStrategy: 'album-title',
    spotifyAlbumId: `spotify:album:${spotifyAlbumId}`,
  })
  request.mockClear()
  expect(await loadTracks([exactTrack])).toMatchObject([{ spotifyAlbumId }])
  expect(
    await openSpotifyAlbumReference({ trackId: localTrack }, ownerId),
  ).toEqual({ mediaItemId: localId })
  expect(
    await openSpotifyAlbumReference(
      { trackId: exactTrack, spotifyAlbumId },
      ownerId,
    ),
  ).toEqual({ mediaItemId: exactId })
  expect(request).not.toHaveBeenCalled()
})

it('hydrates a linked outside release using its stored identity without rereading the legacy track', async () => {
  await fixture.delete(schema.providerRequestState)
  const spotifyAlbumId = 'linkedoutsidealbum'.padEnd(22, '0')
  const linked = await seedParentAlbum(
    'linked-outside-release',
    spotifyAlbumId,
    false,
  )
  const trackId = await seedParentTrack('track-with-linked-outside-release', {
    albumMediaItemId: linked,
    albumLinkStrategy: 'spotify-album',
    spotifyTrackId: 'tracklinkedoutside'.padEnd(22, '0'),
  })
  expect(await loadTracks([trackId])).toMatchObject([
    { album: { id: linked, inLibrary: false } },
  ])
  request.mockClear()
  request.mockImplementation(
    albumRequest(spotifyAlbumId, 'Hydrated outside release'),
  )
  const jobsBefore = await fixture.$count(schema.scrapeJob)
  const opened = await openSpotifyAlbumReference({ trackId }, ownerId)
  expect(opened).toEqual({ mediaItemId: linked })
  expect(
    request.mock.calls.map(([input]) => new URL(String(input)).pathname),
  ).toEqual(['/api/token', `/v1/albums/${spotifyAlbumId}`])
  expect(
    await fixture.query.mediaItem.findFirst({
      where: eq(schema.mediaItem.id, linked),
    }),
  ).toMatchObject({ inLibrary: false })
  request.mockClear()
  expect(await openSpotifyAlbumReference({ trackId }, ownerId)).toEqual({
    mediaItemId: linked,
  })
  expect(request).not.toHaveBeenCalled()
  expect(await fixture.$count(schema.scrapeJob)).toBe(jobsBefore)
}, 20_000)

async function seedParentEvidence(
  trackId: string,
  spotifyTrackId: string,
  albumIds: string[],
) {
  const jobId = `${trackId}-match-job`
  const id = `${jobId}-response`
  const text = JSON.stringify({
    tracks: {
      items: albumIds.map((albumId) => ({
        id: spotifyTrackId,
        album: { id: albumId, name: 'Saved release evidence' },
      })),
    },
  })
  await fixture.insert(schema.scrapeJob).values({
    id: jobId,
    provider: 'spotify',
    status: 'succeeded',
    requestedByUserId: ownerId,
    scope: { mediaType: 'track', mediaItemIds: [trackId], limit: 1 },
    options: {
      task: SPOTIFY_TRACK_SEARCH_TASK,
      trackId,
      acceptedSpotifyTrackId: spotifyTrackId,
    },
  })
  await fixture.insert(schema.providerResponse).values({
    id,
    jobId,
    provider: 'spotify',
    attempt: 1,
    ordinal: 1,
    status: 200,
    phase: 'task',
    method: 'GET',
    requestUrl: 'https://api.spotify.com/v1/search',
    bodyState: 'captured',
    retainedBytes: Buffer.byteLength(text),
    body: { state: 'captured', text, relayed: false },
  })
  return { jobId, responseId: id }
}

it('uses retained raw evidence for the selected track without reading it from Spotify', async () => {
  const spotifyTrackId = 'storedlegacytrack'.padEnd(22, '0')
  const spotifyAlbumId = 'storedlegacyalbum'.padEnd(22, '0')
  const trackId = await seedParentTrack('stored-legacy-track', {
    spotifyTrackId,
  })
  const albumId = await seedParentAlbum('stored-legacy-release', spotifyAlbumId)
  const evidence = await seedParentEvidence(trackId, spotifyTrackId, [
    spotifyAlbumId,
  ])
  request.mockClear()
  expect(await playbackAlbumParent(spotifyTrackId, trackId)).toMatchObject({
    parentTrackId: trackId,
    parent: {
      id: albumId,
      inLibrary: true,
      title: albumId,
      spotifyAlbumId,
    },
  })
  expect(await loadTracks([trackId])).toMatchObject([{ spotifyAlbumId: null }])
  expect(request).not.toHaveBeenCalled()
  expect(await openSpotifyAlbumReference({ trackId }, ownerId)).toEqual({
    mediaItemId: albumId,
  })
  expect(await loadTracks([trackId])).toMatchObject([{ spotifyAlbumId }])
  expect(
    await fixture.query.catalogObservation.findFirst({
      where: eq(schema.catalogObservation.responseId, evidence.responseId),
    }),
  ).toMatchObject({ mediaItemId: albumId, subjectId: trackId, ...evidence })
  expect(request).not.toHaveBeenCalled()
})

async function playbackAlbumParent(
  spotifyId: string,
  originatingTrackId?: string,
  spotifyAlbumId?: string,
) {
  const result = await observePlaybackCatalog({
    operation: 'playback',
    items: [
      {
        kind: 'track',
        spotifyId,
        originatingTrackId,
        title: 'Playing fixture',
        artists: [],
        album: spotifyAlbumId
          ? { title: 'Device album fixture', spotifyId: spotifyAlbumId }
          : undefined,
      },
    ],
  })
  return result.items[0]
}

it('reads an existing shadow parent through merged album and track addresses, without hydrating it before open', async () => {
  await fixture.delete(schema.providerRequestState)
  const spotifyTrackId = 'aliasparenttrack'.padEnd(22, '0')
  const spotifyAlbumId = 'aliasparentalbum'.padEnd(22, '0')
  const trackId = await seedParentTrack('parent-track-survivor', {
    spotifyTrackId,
  })
  const trackAlias = 'parent-track-old-address'
  const albumId = await seedParentAlbum(
    'parent-album-survivor',
    undefined,
    false,
  )
  const albumAlias = await seedParentAlbum(
    'parent-album-old-address',
    spotifyAlbumId,
    false,
  )
  await fixture.insert(schema.catalogMediaAlias).values([
    { aliasId: trackAlias, mediaItemId: trackId },
    { aliasId: albumAlias, mediaItemId: albumId },
  ])
  const evidence = await seedParentEvidence(trackAlias, spotifyTrackId, [
    spotifyAlbumId,
  ])
  request.mockClear()
  request.mockImplementation(albumRequest(spotifyAlbumId, albumId))
  expect(await playbackAlbumParent(spotifyTrackId, trackAlias)).toMatchObject({
    parentTrackId: trackId,
    parent: {
      id: albumId,
      title: albumId,
      inLibrary: false,
      spotifyAlbumId,
    },
  })
  expect(request).not.toHaveBeenCalled()
  expect(
    await openSpotifyAlbumReference({ trackId, spotifyAlbumId }, ownerId),
  ).toEqual({ mediaItemId: albumId })
  expect(
    request.mock.calls.map(([input]) => new URL(String(input)).pathname),
  ).toEqual(['/api/token', `/v1/albums/${spotifyAlbumId}`])
  expect(
    await fixture.query.catalogObservation.findFirst({
      where: eq(schema.catalogObservation.responseId, evidence.responseId),
    }),
  ).toMatchObject({ mediaItemId: albumId, subjectId: trackId, ...evidence })
  await expect(
    fixture.query.mediaItem.findFirst({
      where: eq(schema.mediaItem.id, albumId),
    }),
  ).resolves.toMatchObject({ inLibrary: false })
}, 20_000)

it('reuses a retained exact track response and attaches its provenance on open', async () => {
  const spotifyTrackId = 'snapshotparenttrack'.padEnd(22, '0')
  const spotifyAlbumId = 'snapshotparentalbum'.padEnd(22, '0')
  const trackId = await seedParentTrack('parent-exact-snapshot-track', {
    spotifyTrackId,
  })
  const albumId = await seedParentAlbum(
    'parent-exact-snapshot-album',
    spotifyAlbumId,
  )
  const snapshotId = 'parent-exact-track-snapshot'
  const isrc = 'GBABC2400765'
  const payload = ProviderResponseCaptureSchema.parse({
    phase: 'media',
    ordinal: 1,
    request: {
      method: 'GET',
      url: `https://api.spotify.com/v1/tracks/${spotifyTrackId}`,
    },
    response: {
      status: 200,
      receivedAt: null,
      contentType: 'application/json',
      body: {
        state: 'captured',
        text: JSON.stringify({
          id: spotifyTrackId,
          album: { id: spotifyAlbumId, name: albumId },
          external_ids: { isrc },
        }),
      },
    },
  })
  await fixture.insert(schema.providerSnapshot).values({
    id: snapshotId,
    mediaItemId: trackId,
    provider: 'spotify',
    source: DIRECT_PROVIDER_RESPONSE_SOURCE,
    checksum: snapshotId,
    payload,
  })
  request.mockClear()
  expect(await playbackAlbumParent(spotifyTrackId, trackId)).toMatchObject({
    parent: { id: albumId, inLibrary: true, spotifyAlbumId },
  })
  expect(await loadTracks([trackId])).toMatchObject([{ spotifyAlbumId: null }])
  const conflicting = await seedParentEvidence(trackId, spotifyTrackId, [
    'snapshotdifferent'.padEnd(22, '0'),
  ])
  expect(await playbackAlbumParent(spotifyTrackId, trackId)).toMatchObject({
    parent: null,
    parentTrackId: trackId,
  })
  await expect(
    openSpotifyAlbumReference({ trackId }, ownerId),
  ).rejects.toMatchObject({
    response: { statusCode: 409 },
  })
  await fixture
    .delete(schema.scrapeJob)
    .where(eq(schema.scrapeJob.id, conflicting.jobId))
  const matching = await seedParentEvidence(trackId, spotifyTrackId, [
    spotifyAlbumId,
  ])
  expect(
    await openSpotifyAlbumReference({ trackId, spotifyAlbumId }, ownerId),
  ).toEqual({ mediaItemId: albumId })
  expect(
    await fixture.query.catalogObservation.findFirst({
      where: eq(schema.catalogObservation.snapshotId, snapshotId),
    }),
  ).toMatchObject({ mediaItemId: albumId, subjectId: trackId, ...matching })
  expect(
    await fixture.query.providerReference.findFirst({
      where: and(
        eq(schema.providerReference.mediaItemId, trackId),
        eq(schema.providerReference.externalId, isrc),
      ),
    }),
  ).toMatchObject({ metadata: { snapshotId } })
  expect(request).not.toHaveBeenCalled()
})

it('withholds ambiguous and rejected parents without an automatic Spotify lookup', async () => {
  const spotifyTrackId = 'ambiguousplayertrack'.padEnd(22, '0')
  const spotifyAlbumId = 'ambiguousplayeralbum'.padEnd(22, '0')
  const trackId = await seedParentTrack('parent-ambiguous-track', {
    spotifyTrackId,
  })
  const albumId = await seedParentAlbum(
    'parent-ambiguous-album',
    spotifyAlbumId,
  )
  const otherAlbumId = await seedParentAlbum(
    'parent-ambiguous-other-album',
    spotifyAlbumId,
    false,
  )
  await fixture.insert(schema.providerReference).values({
    id: 'parent-competing-album-ref',
    mediaItemId: otherAlbumId,
    provider: 'spotify',
    referenceType: 'spotify',
    externalId: spotifyAlbumId,
  })
  await seedParentEvidence(trackId, spotifyTrackId, [spotifyAlbumId])
  request.mockClear()
  expect(await playbackAlbumParent(spotifyTrackId, trackId)).toMatchObject({
    parent: null,
    parentTrackId: trackId,
  })
  await expect(
    openSpotifyAlbumReference({ trackId }, ownerId),
  ).rejects.toMatchObject({ response: { statusCode: 409 } })
  await fixture
    .delete(schema.mediaItem)
    .where(eq(schema.mediaItem.id, otherAlbumId))
  await fixture.insert(schema.providerReference).values({
    id: 'parent-rejected-album-ref',
    mediaItemId: albumId,
    provider: 'spotify',
    referenceType: 'spotify',
    externalId: spotifyAlbumId,
    metadata: { rejected: true },
  })
  expect(await playbackAlbumParent(spotifyTrackId, trackId)).toMatchObject({
    parent: null,
  })
  await fixture.insert(schema.providerReference).values({
    id: 'parent-rejected-track-ref',
    mediaItemId: trackId,
    provider: 'spotify',
    referenceType: 'track',
    externalId: spotifyTrackId,
    metadata: { rejected: true },
  })
  expect(await playbackAlbumParent(spotifyTrackId, trackId)).toMatchObject({
    parent: null,
    parentTrackId: null,
  })
  expect(request).not.toHaveBeenCalled()
})

it('keeps the album of a typed track alias separate from the canonical track’s native edition', async () => {
  const observedSpotifyId = 'playerregionalalias'.padEnd(22, '0')
  const observedAlbum = 'playerregionalalbum'.padEnd(22, '0')
  const nativeSpotifyId = 'playernativetrack'.padEnd(22, '0')
  const nativeAlbum = 'playernativealbum'.padEnd(22, '0')
  const trackId = await seedParentTrack('parent-native-track', {
    spotifyTrackId: nativeSpotifyId,
  })
  await fixture
    .update(schema.mediaItem)
    .set({ inLibrary: false })
    .where(eq(schema.mediaItem.id, trackId))
  await fixture.insert(schema.providerReference).values({
    id: 'parent-alternate-track-ref',
    mediaItemId: trackId,
    provider: 'spotify',
    referenceType: 'track',
    externalId: observedSpotifyId,
  })
  const albumId = await seedParentAlbum('parent-native-album', nativeAlbum)
  const regionalId = await seedParentAlbum(
    'parent-regional-album',
    observedAlbum,
    false,
  )
  await seedParentEvidence(trackId, nativeSpotifyId, [nativeAlbum])
  request.mockClear()
  expect(
    await playbackAlbumParent(observedSpotifyId, trackId, observedAlbum),
  ).toMatchObject({
    item: { id: trackId },
    parent: { id: regionalId, inLibrary: false, spotifyAlbumId: observedAlbum },
    parentTrackId: null,
  })
  expect(
    await fixture.query.libraryTrack.findFirst({
      where: eq(schema.libraryTrack.mediaItemId, trackId),
    }),
  ).toMatchObject({
    spotifyAlbumId: null,
    albumMediaItemId: null,
    albumName: null,
  })
  expect(await playbackAlbumParent(nativeSpotifyId, trackId)).toMatchObject({
    parent: { id: albumId, spotifyAlbumId: nativeAlbum, inLibrary: true },
    parentTrackId: trackId,
  })
  expect(request).not.toHaveBeenCalled()
})

it('opens the album page retained before an older enrichment failed without fetching again', async () => {
  const releaseId = 'retainedalbumpage'.padEnd(22, '0')
  const albumId = await seedParentAlbum('retained-album-page', releaseId, false)
  const trackId = await seedParentTrack('retained-album-track', {
    spotifyAlbumId: releaseId,
  })
  const jobId = 'retained-partial-job'
  const jobItemId = 'retained-partial-item'
  await fixture.insert(schema.scrapeJob).values({
    id: jobId,
    provider: 'spotify',
    status: 'failed',
    requestedByUserId: ownerId,
    scope: { mediaType: 'album', mediaItemIds: [albumId], limit: 1 },
    options: {},
  })
  await fixture.insert(schema.scrapeJobItem).values({
    id: jobItemId,
    jobId,
    provider: 'spotify',
    mediaItemId: albumId,
    status: 'failed',
    attemptCount: 1,
  })
  await saveProviderResponseCapture({
    jobId,
    jobItemId,
    attempt: 1,
    provider: 'spotify',
    capture: {
      phase: 'media',
      ordinal: 1,
      request: {
        method: 'GET',
        url: `https://api.spotify.com/v1/albums/${releaseId}`,
      },
      response: {
        status: 200,
        receivedAt: null,
        contentType: 'application/json',
        body: {
          state: 'captured',
          text: JSON.stringify({
            id: releaseId,
            name: 'Retained release',
            artists: credits,
            total_tracks: 60,
          }),
        },
      },
    },
  })
  const jobsBefore = await fixture.$count(schema.scrapeJob)
  request.mockClear()
  expect(await openSpotifyAlbumReference({ trackId }, ownerId)).toEqual({
    mediaItemId: albumId,
  })
  expect(request).not.toHaveBeenCalled()
  expect(await fixture.$count(schema.scrapeJob)).toBe(jobsBefore)
})

it('reports a legacy track failure, then reads and caches one exact track and album without promoting either', async () => {
  await fixture.delete(schema.providerRequestState)
  const spotifyTrackId = 'lookuptrackbyid'.padEnd(22, '0')
  const spotifyAlbumId = 'lookupitsalbum'.padEnd(22, '0')
  const trackId = await seedParentTrack('lookup-track', {
    spotifyTrackId,
    albumName: 'Legacy release spelling',
  })
  const reference = { trackId, spotifyAlbumId }
  const trackPath = `/v1/tracks/${spotifyTrackId}`
  const albumPath = `/v1/albums/${spotifyAlbumId}`
  const releaseTitle = 'Exact release title'
  const jobsBefore = await fixture.$count(schema.scrapeJob)
  let available = false
  const readAlbum = albumRequest(spotifyAlbumId, releaseTitle)
  request.mockClear()
  request.mockImplementation(async (input) => {
    if (new URL(String(input)).pathname === trackPath)
      return available
        ? Response.json({
            id: spotifyTrackId,
            album: { id: spotifyAlbumId, name: releaseTitle },
            external_ids: { isrc: 'ZZAAA2600071' },
          })
        : Response.json({ error: 'Not found' }, { status: 404 })
    return readAlbum(input)
  })
  expect(await playbackAlbumParent(spotifyTrackId, trackId)).toMatchObject({
    parent: null,
    parentTrackId: trackId,
  })
  expect(await resolveSpotifyAlbumReference(reference, ownerId)).toEqual({
    mediaItemId: null,
  })
  expect(request).not.toHaveBeenCalled()
  await expect(
    resolveSpotifyAlbumReference({ ...reference, read: true }, ownerId),
  ).rejects.toMatchObject({ response: { statusCode: 404 } })
  expect(await loadTracks([trackId])).toMatchObject([{ spotifyAlbumId: null }])
  expect(await directSpotifyResponses(trackId)).toMatchObject([
    { response: { status: 404, body: { state: 'captured' } } },
  ])
  await fixture.delete(schema.providerRequestState)
  available = true
  const opened = await openSpotifyAlbumReference(reference, ownerId)
  expect(opened).toEqual({ mediaItemId: expect.any(String) })
  expect(spotifyApiPaths()).toEqual([trackPath, trackPath, albumPath])
  expect(await playbackAlbumParent(spotifyTrackId, trackId)).toMatchObject({
    parent: { id: opened.mediaItemId, inLibrary: false, spotifyAlbumId },
    parentTrackId: trackId,
  })
  expect(spotifyApiPaths()).toEqual([trackPath, trackPath, albumPath])
  expect(await loadTracks([trackId])).toMatchObject([{ spotifyAlbumId }])
  expect(
    await fixture.query.mediaItem.findFirst({
      where: eq(schema.mediaItem.id, opened.mediaItemId),
    }),
  ).toMatchObject({
    title: releaseTitle,
    inLibrary: false,
  })
  expect(
    await fixture.$count(
      schema.catalogAddition,
      eq(schema.catalogAddition.mediaItemId, opened.mediaItemId),
    ),
  ).toBe(0)
  const responses = await directSpotifyResponses(trackId)
  expect(responses.map(({ response }) => response.status).sort()).toEqual([
    200, 404,
  ])
  const success = responses.find(({ response }) => response.status === 200)
  if (!success) throw new Error('Expected a successful legacy lookup response')
  expect(
    await fixture.query.providerReference.findFirst({
      where: and(
        eq(schema.providerReference.mediaItemId, trackId),
        eq(schema.providerReference.referenceType, 'isrc'),
      ),
    }),
  ).toMatchObject({
    provider: 'spotify',
    externalId: 'ZZAAA2600071',
    metadata: { snapshotId: success.id },
  })
  expect(
    await fixture.query.catalogObservation.findFirst({
      where: eq(schema.catalogObservation.snapshotId, success.id),
    }),
  ).toMatchObject({
    mediaItemId: opened.mediaItemId,
    jobId: null,
    subjectId: trackId,
  })
  request.mockClear()
  expect(await openSpotifyAlbumReference(reference, ownerId)).toEqual({
    mediaItemId: opened.mediaItemId,
  })
  const anotherTrack = await seedParentTrack('other-track-same-shadow-album', {
    spotifyAlbumId,
  })
  expect(
    await openSpotifyAlbumReference({ trackId: anotherTrack }, ownerId),
  ).toEqual({ mediaItemId: opened.mediaItemId })
  expect(request).not.toHaveBeenCalled()
  expect(await fixture.$count(schema.scrapeJob)).toBe(jobsBefore)
}, 25_000)

it('verifies the expected player release against the legacy Spotify track before opening', async () => {
  await fixture.delete(schema.providerRequestState)
  const spotifyTrackId = 'expectedreleaselegacy'.padEnd(22, '0')
  const returnedRelease = 'confirmedlegacyalbum'.padEnd(22, '0')
  const staleRelease = 'staleplayerrelease'.padEnd(22, '0')
  const trackId = await seedParentTrack('legacy-player-track', {
    spotifyTrackId,
  })
  const actualAlbum = await seedParentAlbum(
    'legacy-player-actual-album',
    returnedRelease,
  )
  await seedParentAlbum('legacy-player-stale-album', staleRelease)
  const trackPath = `/v1/tracks/${spotifyTrackId}`
  const jobsBefore = await fixture.$count(schema.scrapeJob)
  request.mockClear()
  request.mockImplementation(async (input) => {
    const url = new URL(String(input))
    if (url.hostname === 'accounts.spotify.com')
      return Response.json(spotifyTokenFixture)
    if (url.pathname === trackPath)
      return Response.json({
        id: spotifyTrackId,
        album: { id: returnedRelease, name: 'Confirmed release' },
      })
    throw new Error('Unexpected offline provider request')
  })

  const staleReference = { trackId, spotifyAlbumId: staleRelease }
  await expect(
    openSpotifyAlbumReference(staleReference, ownerId),
  ).rejects.toMatchObject({ response: { statusCode: 404 } })
  expect(
    request.mock.calls.map(([input]) => new URL(String(input)).pathname),
  ).toEqual(['/api/token', trackPath])
  expect(await loadTracks([trackId])).toMatchObject([
    { spotifyAlbumId: returnedRelease },
  ])
  expect(await directSpotifyResponses(trackId)).toMatchObject([
    {
      response: {
        status: 200,
        body: { text: expect.stringContaining(returnedRelease) },
      },
    },
  ])
  expect(
    await fixture.$count(
      schema.catalogObservation,
      eq(schema.catalogObservation.subjectId, trackId),
    ),
  ).toBe(0)

  request.mockClear()
  await expect(
    openSpotifyAlbumReference(staleReference, ownerId),
  ).rejects.toMatchObject({ response: { statusCode: 404 } })
  expect(
    await openSpotifyAlbumReference(
      { trackId, spotifyAlbumId: returnedRelease },
      ownerId,
    ),
  ).toEqual({ mediaItemId: actualAlbum })
  expect(request).not.toHaveBeenCalled()
  expect(await fixture.$count(schema.scrapeJob)).toBe(jobsBefore)
}, 20_000)

it('refuses missing identifiers, conflicting retained evidence and duplicate album mappings', async () => {
  const missing = await seedParentTrack('album-missing-track', {
    albumName: 'Same title',
  })
  const spotifyTrackId = 'conflictingtrack'.padEnd(22, '0')
  const conflicting = await seedParentTrack('album-conflicting-track', {
    spotifyTrackId,
    albumName: 'Same title',
  })
  const spotifyAlbumId = 'conflictingalbum'.padEnd(22, '0')
  await seedParentEvidence(conflicting, spotifyTrackId, [
    spotifyAlbumId,
    'otheralbumconflict'.padEnd(22, '0'),
  ])
  const duplicate = await seedParentTrack('album-duplicate-track', {
    spotifyAlbumId,
  })
  await seedParentAlbum('duplicate-exact-edition-one', spotifyAlbumId)
  await seedParentAlbum('duplicate-exact-edition-two', spotifyAlbumId)
  request.mockClear()
  for (const trackId of [missing, conflicting, duplicate]) {
    await expect(
      openSpotifyAlbumReference({ trackId }, ownerId),
    ).rejects.toMatchObject({ response: { statusCode: 409 } })
  }
  expect(request).not.toHaveBeenCalled()
  expect(
    await fixture.$count(
      schema.catalogObservation,
      eq(schema.catalogObservation.subjectId, duplicate),
    ),
  ).toBe(0)
  await fixture.delete(schema.providerRequestState)
  const legacySpotifyId = 'duplicatedlegacytrack'.padEnd(22, '0')
  const legacyTrack = await seedParentTrack(
    'legacy-track-with-duplicate-albums',
    { spotifyTrackId: legacySpotifyId },
  )
  const trackPath = `/v1/tracks/${legacySpotifyId}`
  request.mockImplementation(async (input) => {
    const url = new URL(String(input))
    if (url.hostname === 'accounts.spotify.com')
      return Response.json(spotifyTokenFixture)
    if (url.pathname === trackPath)
      return Response.json({
        id: legacySpotifyId,
        album: { id: spotifyAlbumId, name: 'Duplicate release' },
      })
    throw new Error('Unexpected offline provider request')
  })
  for (const trackId of [legacyTrack, legacyTrack])
    await expect(
      openSpotifyAlbumReference({ trackId }, ownerId),
    ).rejects.toMatchObject({ response: { statusCode: 409 } })
  expect(await loadTracks([legacyTrack])).toMatchObject([{ spotifyAlbumId }])
  expect(
    request.mock.calls.map(([input]) => new URL(String(input)).pathname),
  ).toEqual(['/api/token', trackPath])
}, 20_000)

it('explodes a Connect album in playable disc order and retains both catalog pages on the release', async () => {
  const releaseId = 'connectfixture'.padEnd(22, '0')
  const mediaItemId = 'connect-fixture-release'
  const uri = 'spotify:album:' + releaseId
  await fixture.delete(schema.providerRequestState)
  await seedParentAlbum(mediaItemId, releaseId)
  const track = (
    i: number,
    disc: number,
    number: number,
    playable: boolean,
  ) => ({
    id: String(i).padStart(22, '0'),
    name: 'Track ' + i,
    disc_number: disc,
    track_number: number,
    duration_ms: 1000,
    artists: [],
    is_playable: playable,
  })
  const path = '/v1/albums/' + releaseId + '/tracks'
  const pages = [
    {
      offset: 0,
      total: 3,
      items: [track(2, 2, 1, true), track(3, 2, 2, false)],
      next: 'https://api.spotify.com' + path + '?offset=2',
    },
    { offset: 2, total: 3, items: [track(1, 1, 1, true)], next: null },
  ]
  request.mockImplementation(async (input) => {
    const url = new URL(String(input))
    const page = pages.find(
      (page) => String(page.offset) === url.searchParams.get('offset'),
    )
    if (!page || url.pathname !== path)
      throw new Error('Unexpected fixture request')
    return Response.json(page)
  })
  const token = vi
    .spyOn(spotifyOAuth, 'spotifyPlaybackToken')
    .mockResolvedValue({
      accessToken: 'fixture-playback',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    })
  try {
    const tracks = await resolveConnectAlbumTracks(ownerId, {
      kind: 'album',
      uri,
      title: 'Test release',
      artist: 'Test artist',
      albumTitle: 'Test release',
      albumId: mediaItemId,
      trackCount: 3,
      artworkUrl: null,
    })
    expect(tracks.map((item) => item.title)).toEqual(['Track 1', 'Track 2'])
    const responses = await directSpotifyResponses(mediaItemId)
    expect(responses).toHaveLength(2)
    expect(
      responses
        .sort((a, b) => a.ordinal - b.ordinal)
        .map(({ response }) => response),
    ).toMatchObject(
      pages.map((page) => ({
        status: 200,
        body: { state: 'captured', text: JSON.stringify(page) },
      })),
    )
  } finally {
    token.mockRestore()
  }
}, 20_000)
