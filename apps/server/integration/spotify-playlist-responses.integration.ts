import { randomUUID } from 'node:crypto'
import '@hono/zod-openapi'
import pg from 'pg'
import { z } from 'zod'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { and, asc, eq } from 'drizzle-orm'
import {
  JobSchema,
  BulkCancelJobsResultSchema,
  LIBRARY_JOB_PROVIDER,
} from '@repo/schemas/job'
import { ProviderResponseSchema } from '@repo/schemas/provider-response'
import {
  SPOTIFY_PLAYLIST_IMPORT_TASK,
  SPOTIFY_PLAYLIST_LISTING_TASK,
  SPOTIFY_PLAYLIST_PAGE_SIZE,
  SPOTIFY_PLAYLIST_RECONCILIATION_TASK,
  PlaylistBrowseQuerySchema,
  PlaylistDetailQuerySchema,
} from '@repo/schemas/tracks'
import { env } from '@/env'
import * as schema from '@/schemas/db'
import { spotifyPlugin } from '@/plugins/builtin/spotify'
import { createOpenAPIApp, createResponseSchema } from '@/lib/openapi'
import { createProviderResponseRecorder } from '@/lib/provider-response-history'

const database = `spotify_playlist_responses_${randomUUID().replaceAll('-', '')}`
const connection = {
  host: env.DATABASE_HOST,
  port: env.DATABASE_PORT,
  user: env.DATABASE_USER,
  password: env.DATABASE_PASSWORD,
}
const admin = new pg.Client({ ...connection, database: env.DATABASE_NAME })
const pool = new pg.Pool({ ...connection, database })
const databaseClient = drizzle(pool, { schema })
const request = vi.fn<typeof fetch>()
vi.mock('@/lib/db', () => ({
  get db() {
    return databaseClient
  },
}))
vi.mock('@/plugins/registry', async (importOriginal) => {
  const { getScrapePlugin } =
    await importOriginal<typeof import('@/plugins/registry')>()
  return {
    getScrapePlugin: async (id: string) =>
      id === 'spotify'
        ? spotifyPlugin
        : id === LIBRARY_JOB_PROVIDER
          ? getScrapePlugin(id)
          : null,
    listLoadedScrapePlugins: async () => [spotifyPlugin],
  }
})
vi.mock('@/lib/provider-secrets', () => ({
  resolveProviderSecrets: () => ({
    clientId: 'offline-spotify-client',
    redirectUri: 'http://127.0.0.1:3000/api/v1/spotify/callback',
  }),
}))
// Only the account token is replaced: the Spotify operation, its request
// gate and its response recorder are the ones the jobs use.
vi.mock('@/services/spotify-oauth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/spotify-oauth')>()),
  getSpotifyAccountStatus: async () => ({
    configured: true,
    connected: true,
    playlists: true,
    playlistChanges: true,
  }),
  spotifyPlaylistToken: async () => 'fixture-access-token',
  spotifyPlaylistChangeToken: async () => 'fixture-access-token',
}))
import {
  createTaskJob,
  getJob,
  processQueuedJobById,
  processQueuedJobs,
  retryJob,
} from '@/services/jobs'
import {
  getJobProviderResponse,
  listJobProviderResponses,
  saveProviderResponseCapture,
} from '@/services/provider-response-history'
import {
  CloudJobCoordinator,
  type CloudJobCoordinatorState,
} from '@/services/cloud-job-coordinator'
import type { CloudJobMessage } from '@/services/cloud-job-contract'
import { consumeCloudJobMessage } from '@/services/cloud-job-queue'
import {
  cloudProviderStartsPaused,
  getCloudProviderDispatchPolicy,
  listCloudQueuedJobIds,
  recoverCloudJobById,
  wakeQueuedLibraryJobs,
} from '@/services/cloud-job-store'
import { withJobDispatchWakeup } from '@/services/job-dispatch-context'
import { queueSpotifyPlaylistListing } from '@/services/spotify-playlist-listing'
import { queueSpotifyPlaylistImports } from '@/services/spotify-playlists'
import { playlistGroupKey } from '@/services/spotify-playlist-state'
import { listPlaylistBrowsePage } from '@/services/playlist-directory'
import { getPlaylistDetail, getTrackDetail } from '@/services/tracks'
import { observePlaybackCatalog } from '@/services/playback-catalog'
import { recordTrackIsrcs } from '@/services/track-isrcs'
import { addPendingAdditions } from '@/services/spotify-playlist-pending-additions'
import { backfillMusicCatalog } from '@/services/music-catalog-backfill'
import { promoteCatalogMedia } from '@/services/catalog-discoveries'
import {
  PlaybackCatalogInputSchema,
  type PlaybackCatalogInput,
} from '@repo/schemas/playback'

const USER_ID = 'response-user'
const PLAYLIST = 'responses'.padEnd(22, '0')
const playlist = {
  id: PLAYLIST,
  name: 'Fixture Mix',
  snapshot_id: 'snapshot-1',
  owner: { id: 'owner', display_name: 'Owner' },
  items: { total: 3 },
}
const entry = {
  added_at: '2024-03-01T10:00:00Z',
  added_by: { id: 'fixture-adder' },
  item: {
    type: 'track',
    id: 'fixturetrack'.padEnd(22, '0'),
    name: 'Fixture Track',
    duration_ms: 200400,
    artists: [{ name: 'The Examples' }],
    album: { id: 'fixturealbum'.padEnd(22, '0'), name: 'Fixture Album' },
  },
}

let created = false
beforeAll(async () => {
  vi.stubGlobal('fetch', request)
  request.mockImplementation(async (input) => {
    const { pathname } = new URL(String(input))
    if (pathname === '/v1/me') return Response.json({ id: 'owner' })
    if (pathname === '/v1/me/playlists')
      return Response.json({
        items: [playlist],
        total: 1,
        offset: 0,
        next: null,
      })
    if (pathname === `/v1/playlists/${PLAYLIST}`) return Response.json(playlist)
    if (pathname === `/v1/playlists/${PLAYLIST}/items`)
      return Response.json({
        items: [
          entry,
          entry,
          {
            item: {
              type: 'track',
              name: 'No identifier',
              artists: [{ name: 'The Examples' }],
            },
          },
        ],
        total: 3,
        offset: 0,
        next: null,
      })
    throw new Error('Unexpected offline provider request')
  })
  await admin.connect()
  await admin.query(`create database ${database}`)
  created = true
  await migrate(databaseClient, { migrationsFolder: './drizzle' })
  await databaseClient.insert(schema.user).values({
    id: USER_ID,
    name: 'Playlist owner',
    email: 'responses@example.com',
  })
})
afterAll(async () => {
  await pool.end()
  if (created) await admin.query(`drop database ${database}`)
  await admin.end()
  vi.unstubAllGlobals()
})

const jobFor = async (task: string) => {
  const jobs = await databaseClient.select().from(schema.scrapeJob)
  const job = jobs.find((row) => row.options.task === task)
  if (!job) throw new Error(`Missing ${task} job`)
  return job
}

describe('Spotify playlist job responses', () => {
  it('stores catalogue responses on the import job and leaves out account reads', async () => {
    await queueSpotifyPlaylistListing(USER_ID)
    await processQueuedJobs()
    const listing = await jobFor(SPOTIFY_PLAYLIST_LISTING_TASK)
    expect(listing.status).toBe('succeeded')
    expect(
      (await listJobProviderResponses(listing.id, { page: 1, size: 10 }))
        .totalCount,
    ).toBe(0)
    expect(
      (await listPlaylistBrowsePage(PlaylistBrowseQuerySchema.parse({}))).items,
    ).toEqual([])
    const observed = await listPlaylistBrowsePage(
      PlaylistBrowseQuerySchema.parse({
        libraryScope: 'outside',
        discoverySources: 'playlist-listing',
      }),
    )
    expect(observed.items).toMatchObject([
      { name: 'Fixture Mix', inLibrary: false },
    ])
    const id = observed.items[0]?.id ?? ''
    expect(
      (await getPlaylistDetail(id, PlaylistDetailQuerySchema.parse({})))
        .inLibrary,
    ).toBe(false)

    // The listing's request spacing would otherwise hold the import back.
    await databaseClient.delete(schema.providerRequestState)
    await queueSpotifyPlaylistImports(
      { playlists: [{ spotifyId: PLAYLIST, name: 'Fixture Mix' }] },
      USER_ID,
    )
    const imported = await vi.waitFor(
      async () => {
        await processQueuedJobs()
        const job = await jobFor(SPOTIFY_PLAYLIST_IMPORT_TASK)
        expect(job.status, job.errorMessage ?? undefined).toBe('succeeded')
        return job
      },
      { interval: 100, timeout: 10_000 },
    )
    const page = await listJobProviderResponses(imported.id, {
      page: 1,
      size: 10,
    })
    expect(
      page.items.map(({ phase, requestUrl, status, bodyState }) => ({
        phase,
        requestUrl,
        status,
        bodyState,
      })),
    ).toEqual([
      {
        phase: 'task',
        requestUrl: `https://api.spotify.com/v1/playlists/${PLAYLIST}`,
        status: 200,
        bodyState: 'captured',
      },
      {
        phase: 'task',
        requestUrl: `https://api.spotify.com/v1/playlists/${PLAYLIST}/items`,
        status: 200,
        bodyState: 'captured',
      },
    ])
    const [details, items] = await Promise.all(
      page.items.map(async ({ id }) =>
        ProviderResponseSchema.parse(
          await getJobProviderResponse(imported.id, id),
        ),
      ),
    )
    if (details?.body.state !== 'captured' || items?.body.state !== 'captured')
      throw new Error('Missing stored playlist responses')
    expect(JSON.parse(details.body.text)).toMatchObject({
      id: PLAYLIST,
      name: 'Fixture Mix',
      snapshot_id: 'snapshot-1',
    })
    expect(JSON.parse(items.body.text)).toMatchObject({
      total: 3,
      items: [
        { added_at: entry.added_at, item: { name: 'Fixture Track' } },
        { added_at: entry.added_at, item: { name: 'Fixture Track' } },
        { item: { name: 'No identifier' } },
      ],
    })
    for (const text of [details.body.text, items.body.text]) {
      expect(text).not.toContain('fixture-access-token')
      expect(text).not.toContain('fixture-adder')
      expect(text).not.toContain('"owner"')
    }
    const stored = await getPlaylistDetail(
      id,
      PlaylistDetailQuerySchema.parse({}),
    )
    expect(stored.inLibrary).toBe(true)
    expect(stored.items.items).toMatchObject([
      { position: 1, track: { title: 'Fixture Track', inLibrary: true } },
      { position: 2, track: { title: 'Fixture Track', inLibrary: true } },
      { position: 3, track: { title: 'No identifier', inLibrary: false } },
    ])
    const calls = request.mock.calls.length
    const before = await databaseClient.$count(schema.catalogObservation)
    expect(await backfillMusicCatalog()).toMatchObject({
      apply: false,
      spotifyPlaylistPages: { candidates: 3, skipped: 0 },
    })
    expect(await databaseClient.$count(schema.catalogObservation)).toBe(before)
    await backfillMusicCatalog(true)
    const applied = await databaseClient.$count(schema.catalogObservation)
    await backfillMusicCatalog(true)
    expect(await databaseClient.$count(schema.catalogObservation)).toBe(applied)
    expect(request.mock.calls).toHaveLength(calls)
  })

  it('opens the unique saved edition of a verified playback recording', async () => {
    const code = 'GBABC2400123'
    const play = async (edition: string, album: string, isrc?: string) => {
      const result = await observePlaybackCatalog(
        PlaybackCatalogInputSchema.parse({
          operation: 'playback',
          items: [
            {
              kind: 'track',
              spotifyId: edition.padEnd(22, '0'),
              title: 'Fixture recording',
              durationSec: 174,
              isrc,
              artists: [
                {
                  name: 'Fixture recording artist',
                  spotifyId: 'billing'.padEnd(22, '0'),
                },
              ],
              album: { title: album, spotifyId: edition.padEnd(22, '1') },
            },
          ],
        }),
      )
      const [row] = result.items
      if (!row) throw new Error('Expected a playback catalog row')
      return row
    }
    const save = async (edition: string, album: string) => {
      const row = await play(edition, album)
      await promoteCatalogMedia(row.item.id, USER_ID)
      await recordTrackIsrcs(databaseClient, [
        {
          mediaItemId: row.item.id,
          isrc: code,
          provider: 'spotify',
          source: { kind: 'spotify-manual-add' },
        },
      ])
      return row.item.id
    }
    const saved = await save('original', 'Fixture release')
    await save('compilation', 'Compilation')
    expect(
      (await play('market', 'Fixture release')).libraryTrackId,
    ).toBeUndefined()
    const market = await play('market', 'Fixture release', code)
    expect(market.libraryTrackId).toBe(saved)
    expect(market.item.inLibrary).toBe(false)
    await recordTrackIsrcs(databaseClient, [
      {
        mediaItemId: market.item.id,
        isrc: code,
        provider: 'spotify',
        source: {
          kind: 'spotify-track-lookup',
          responseId: 'fixture-response',
        },
      },
    ])
    expect((await play('market', 'Fixture release')).libraryTrackId).toBe(saved)
    expect(
      (await play('market', 'Fixture release', 'GBABC2400321')).libraryTrackId,
    ).toBeUndefined()
    const [lowId, highId] = [saved, market.item.id].sort()
    if (!lowId || !highId) throw new Error('Expected a pair of tracks')
    await databaseClient
      .insert(schema.libraryKeepSeparate)
      .values({ kind: 'track', lowId, highId })
    expect(
      (await play('market', 'Fixture release')).libraryTrackId,
    ).toBeUndefined()
    await save('othermarket', 'Fixture release')
    expect(
      (await play('newmarket', 'Fixture release', code)).libraryTrackId,
    ).toBeUndefined()
  })

  it('opens the playing recording, album and artist and saves only the selected track without creating discoveries', async () => {
    const artworkUrl = 'https://i.scdn.co/image/playing-fixture'
    const observation = PlaybackCatalogInputSchema.parse({
      operation: 'playback',
      items: [
        {
          kind: 'track',
          spotifyId: 'playing'.padEnd(22, '0'),
          title: 'Playing track',
          artworkUrl,
          artists: [
            { name: 'Playing artist', spotifyId: 'artist'.padEnd(22, '0') },
          ],
          album: {
            title: 'Playing album',
            spotifyId: 'release'.padEnd(22, '0'),
          },
        },
        {
          kind: 'album',
          spotifyId: 'release'.padEnd(22, '0'),
          title: 'Playing album',
          artists: [
            { name: 'Playing artist', spotifyId: 'artist'.padEnd(22, '0') },
          ],
        },
      ],
    })
    const calls = request.mock.calls.length
    const discoveries = await databaseClient.$count(schema.catalogObservation)
    const sparseItems = observation.items.map(
      ({ kind, spotifyId, title, artists }) => ({
        kind,
        spotifyId,
        title,
        artists: artists.map(({ name }) => ({ name })),
      }),
    )
    const sparse = await observePlaybackCatalog({
      operation: 'playback-queue',
      items: sparseItems,
    })
    expect(sparse.items[0]?.artists).toEqual([])
    const [first, again] = await Promise.all([
      observePlaybackCatalog({
        ...observation,
        items: [...observation.items, ...sparseItems],
      }),
      observePlaybackCatalog(observation),
    ])
    expect(again).toEqual(first)
    const item = first.items[0]
    if (!item) throw new Error('Expected an observed track')
    expect(item.item).toEqual(sparse.items[0]?.item)
    expect(await getTrackDetail(item.item.id)).toMatchObject({
      artworkUrl,
      albumName: 'Playing album',
      album: { id: item.album?.id, title: 'Playing album' },
    })
    expect(item).toMatchObject({
      item: { id: expect.any(String), inLibrary: false },
      album: { id: expect.any(String), inLibrary: false },
      artists: [
        {
          id: expect.any(String),
          name: 'Playing artist',
          spotifyId: 'artist'.padEnd(22, '0'),
        },
      ],
    })
    expect(first.items[1]?.item).toEqual(item.album)
    expect(
      await databaseClient.query.libraryTrack.findFirst({
        where: (track, { eq }) => eq(track.mediaItemId, item.item.id),
      }),
    ).toMatchObject({
      albumMediaItemId: item.album?.id,
      spotifyAlbumId: 'release'.padEnd(22, '0'),
    })
    await promoteCatalogMedia(item.item.id, USER_ID)
    const operations: PlaybackCatalogInput['operation'][] = [
      'playback-queue',
      'playback-recovery',
    ]
    for (const operation of operations) {
      const next = await observePlaybackCatalog({ ...observation, operation })
      expect(next.items[0]).toMatchObject({
        item: { id: item.item.id, inLibrary: true },
        album: { id: item.album?.id, inLibrary: false },
      })
    }
    expect(await databaseClient.$count(schema.catalogObservation)).toBe(
      discoveries,
    )
    expect(request.mock.calls).toHaveLength(calls)
  })
})

it('reads back both headers and the accepted POST from the same sync job', async () => {
  const playlistId = 'pending-response-playlist'
  const spotifyId = 'syncresponse'.padEnd(22, '0')
  const trackId = 'pending-response-track'
  const spotifyTrackId = 'syncitem'.padEnd(22, '0')
  const original = request.getMockImplementation()
  let sent = false
  request.mockImplementation(async (input, init) => {
    const { pathname } = new URL(String(input))
    if (pathname === `/v1/playlists/${spotifyId}`)
      return Response.json({
        ...playlist,
        id: spotifyId,
        snapshot_id: sent ? 'after' : 'before',
        items: { total: sent ? 1 : 0 },
      })
    if (
      pathname === `/v1/playlists/${spotifyId}/items` &&
      init?.method === 'POST'
    ) {
      sent = true
      return Response.json({ snapshot_id: 'after' }, { status: 201 })
    }
    throw new Error('Unexpected offline request')
  })
  try {
    await databaseClient.delete(schema.providerRequestState)
    await databaseClient.insert(schema.playlist).values({
      id: playlistId,
      name: 'Pending response',
      kind: 'playlist',
      source: 'spotify',
      spotifyId,
      snapshotId: 'before',
      spotifyEditable: true,
    })
    await databaseClient.insert(schema.mediaItem).values({
      id: trackId,
      slug: trackId,
      title: 'Pending',
      mediaType: 'track',
    })
    await databaseClient
      .insert(schema.libraryTrack)
      .values({ mediaItemId: trackId, spotifyTrackId })
    await addPendingAdditions(USER_ID, playlistId, { tracks: [{ trackId }] })
    const job = await createTaskJob(SPOTIFY_PLAYLIST_IMPORT_TASK, USER_ID, {
      taskOptions: {
        source: 'spotify',
        spotifyId,
        name: 'Pending response',
        snapshotId: null,
        ownerName: null,
        description: null,
        artworkUrl: null,
      },
    })
    await processQueuedJobs()
    expect(await getJob(job.id)).toMatchObject({ status: 'succeeded' })
    const page = await listJobProviderResponses(job.id, { page: 1, size: 10 })
    expect(page.items.map((row) => [row.method, row.status])).toEqual([
      ['GET', 200],
      ['POST', 201],
      ['GET', 200],
    ])
    const versions = []
    for (const row of page.items) {
      const { body } = ProviderResponseSchema.parse(
        await getJobProviderResponse(job.id, row.id),
      )
      if (body.state !== 'captured') throw new Error('Missing saved response')
      expect(body.text).not.toContain('"owner"')
      versions.push(
        z.object({ snapshot_id: z.string() }).parse(JSON.parse(body.text))
          .snapshot_id,
      )
    }
    expect(versions).toEqual(['before', 'after', 'after'])
  } finally {
    if (original) request.mockImplementation(original)
  }
})

it('retries a failed album export during sync and saves the retry’s request', async () => {
  const albumId = 'fixture-addition-album'
  const spotifyAlbumId = 'additionalbum'.padEnd(22, '0')
  const playlistId = 'different-fixture-playlist'
  const spotifyPlaylistId = 'additionplaylist'.padEnd(22, '0')
  const mediaItemId = 'adding-fixture-track'
  const spotifyTrackId = 'additiontrack'.padEnd(22, '0')
  const items = `/v1/playlists/${spotifyPlaylistId}/items`
  const savedRequest = request.getMockImplementation()
  let posts = 0
  request.mockImplementation(async (input, init) => {
    const { pathname } = new URL(String(input))
    if (pathname === `/v1/playlists/${spotifyPlaylistId}`)
      return Response.json({
        ...playlist,
        id: spotifyPlaylistId,
        snapshot_id:
          posts === 2 ? 'version-after-addition' : 'previous-version',
        items: { total: posts === 2 ? 1 : 0 },
      })
    // Spotify refuses the first addition with a 4xx answer, without applying it.
    if (pathname === items && init?.method === 'POST')
      return ++posts === 1
        ? Response.json({ error: 'bad request' }, { status: 400 })
        : Response.json(
            { snapshot_id: 'version-after-addition' },
            { status: 201 },
          )
    if (pathname === `/v1/albums/${spotifyAlbumId}/tracks`)
      return Response.json({
        items: [
          {
            id: spotifyTrackId,
            name: entry.item.name,
            disc_number: 1,
            track_number: 1,
            duration_ms: 120000,
            artists: [],
          },
        ],
        total: 1,
        offset: 0,
        next: null,
      })
    if (savedRequest) return savedRequest(input, init)
    throw new Error('Unexpected offline provider request')
  })
  try {
    await databaseClient.delete(schema.providerRequestState)
    await databaseClient.insert(schema.playlist).values({
      id: playlistId,
      name: 'Fixture Stale Playlist',
      kind: 'playlist',
      source: 'spotify',
      spotifyId: spotifyPlaylistId,
      snapshotId: 'previous-version',
      spotifyEditable: true,
    })
    await databaseClient.insert(schema.mediaItem).values({
      id: mediaItemId,
      mediaType: 'track',
      title: entry.item.name,
      slug: mediaItemId,
    })
    await databaseClient
      .insert(schema.libraryTrack)
      .values({ mediaItemId, spotifyTrackId })
    await databaseClient.insert(schema.mediaItem).values({
      id: albumId,
      mediaType: 'album',
      title: 'Fixture Album',
      slug: albumId,
    })
    await databaseClient.insert(schema.album).values({
      mediaItemId: albumId,
      spotifyUrl: `https://open.spotify.com/album/${spotifyAlbumId}`,
    })
    await addPendingAdditions(USER_ID, playlistId, { albumId })
    const first = await createTaskJob(SPOTIFY_PLAYLIST_IMPORT_TASK, USER_ID, {
      taskOptions: {
        source: 'spotify',
        spotifyId: spotifyPlaylistId,
        name: 'Fixture Stale Playlist',
        snapshotId: null,
        ownerName: null,
        description: null,
        artworkUrl: null,
      },
    })
    await processQueuedJobs()
    expect(await getJob(first.id)).toMatchObject({ status: 'failed' })
    // The failed request halts Spotify; resume it before retrying.
    await databaseClient.delete(schema.providerRequestState)
    request.mockClear()
    const retry = await retryJob(first.id, USER_ID, false)
    await processQueuedJobs()
    expect(await getJob(retry.id)).toMatchObject({
      status: 'succeeded',
    })
    expect(
      request.mock.calls
        .map(
          ([input, init]) =>
            `${init?.method ?? 'GET'} ${new URL(String(input)).pathname}`,
        )
        .filter((call) => call.includes('/v1/playlists/')),
    ).toEqual([
      `GET /v1/playlists/${spotifyPlaylistId}`,
      `POST ${items}`,
      `GET /v1/playlists/${spotifyPlaylistId}`,
    ])
    const response = await databaseClient.query.providerResponse.findFirst({
      where: and(
        eq(schema.providerResponse.jobId, retry.id),
        eq(
          schema.providerResponse.requestUrl,
          `https://api.spotify.com${items}`,
        ),
      ),
    })
    expect(response).toMatchObject({ method: 'POST', bodyState: 'captured' })
  } finally {
    if (savedRequest) request.mockImplementation(savedRequest)
  }
})

it('resumes a cancelled owner retry from retained legacy Spotify pages without Spotify requests', async () => {
  const originalId = 'legacy-playlist-response-fixture'
  const spotifyId = 'retainedplaylist'.padEnd(22, '0')
  const name = 'Retained response playlist'
  const ownerName = 'Fixture playlist curator'
  const snapshotId = 'legacy-response-snapshot'
  const earliest = '2024-02-29T08:00:00.000Z'
  const firstDate = '2024-03-02T09:00:00.000Z'
  const tailDate = '2024-03-03T11:30:00.000Z'
  const lead = {
    ...entry,
    added_at: firstDate,
    item: {
      ...entry.item,
      id: 'archivedlead'.padEnd(22, '0'),
      name: 'Archived lead recording',
    },
  }
  const tail = {
    ...entry,
    added_at: tailDate,
    item: {
      ...entry.item,
      id: 'archivedtail'.padEnd(22, '0'),
      name: 'Archived final recording',
    },
  }
  const firstPage = [
    lead,
    { item: { type: 'episode', name: 'Skipped fixture episode' } },
    ...Array.from({ length: SPOTIFY_PLAYLIST_PAGE_SIZE - 2 }, (_, index) => ({
      ...entry,
      item: {
        ...entry.item,
        id: `archivedmiddle${String(index).padStart(2, '0')}`.padEnd(22, '0'),
        name: `Archived middle recording ${index}`,
      },
    })),
  ]
  const secondPage = [{ ...lead, added_at: earliest }, { item: null }, tail]
  const total = firstPage.length + secondPage.length
  const base = `https://api.spotify.com/v1/playlists/${spotifyId}`
  const pageUrl = (offset: number) =>
    `${base}/items?limit=${SPOTIFY_PLAYLIST_PAGE_SIZE}&offset=${offset}`
  const date = (second: number) => new Date(Date.UTC(2024, 2, 4, 0, 0, second))
  await databaseClient.insert(schema.scrapeJob).values({
    id: originalId,
    provider: 'spotify',
    status: 'failed',
    requestedByUserId: USER_ID,
    scope: { mediaType: 'track', mediaItemIds: [], limit: 1 },
    createdAt: date(0),
    startedAt: date(1),
    finishedAt: date(5),
    errorMessage: 'Fixture worker was interrupted after reading the playlist.',
    options: {
      task: SPOTIFY_PLAYLIST_IMPORT_TASK,
      groupKey: playlistGroupKey(spotifyId),
      source: 'spotify',
      userId: USER_ID,
      spotifyId,
      name,
      ownerName,
      snapshotId,
      description: null,
      artworkUrl: null,
      progress: { pagesRead: 2, totalPages: 2 },
    },
  })
  const capture = createProviderResponseRecorder(
    (response) =>
      saveProviderResponseCapture({
        jobId: originalId,
        provider: 'spotify',
        attempt: 1,
        capture: response,
      }),
    [],
  )('task')
  const retain = async (url: string, data: unknown, second: number) => {
    const save = capture(new URL(url), {
      headers: { authorization: 'Bearer fixture-legacy-archive' },
    })
    if (!save) throw new Error('Expected a retainable legacy Spotify request')
    await save({
      status: 200,
      contentType: 'application/json',
      receivedAt: date(second).toISOString(),
      body: { state: 'captured', text: JSON.stringify(data) },
    })
  }
  await retain(
    base,
    {
      id: spotifyId,
      name,
      owner: { id: 'fixture-legacy-owner', display_name: ownerName },
      snapshot_id: snapshotId,
      items: { total },
    },
    2,
  )
  await retain(
    pageUrl(0),
    {
      total,
      offset: 0,
      next: pageUrl(firstPage.length),
      items: firstPage,
    },
    3,
  )
  await retain(
    pageUrl(firstPage.length),
    {
      total,
      offset: firstPage.length,
      next: null,
      items: secondPage,
    },
    4,
  )
  const archived = await databaseClient.query.providerResponse.findMany({
    where: eq(schema.providerResponse.jobId, originalId),
    orderBy: asc(schema.providerResponse.ordinal),
  })
  const [header, firstResponse, secondResponse] = archived
  if (
    archived.length !== 3 ||
    header?.body.state !== 'captured' ||
    !firstResponse ||
    !secondResponse
  )
    throw new Error('Expected the legacy playlist header and both item pages')
  expect(JSON.parse(header.body.text)).toEqual({
    id: spotifyId,
    name,
    snapshot_id: snapshotId,
    items: { total },
  })
  expect(header.body.text).not.toContain(ownerName)

  const api = createOpenAPIApp()
  api.use('*', async (c, next) => {
    c.set('user', {
      id: USER_ID,
      email: 'responses@example.com',
      name: 'Playlist owner',
    })
    c.set('session', null)
    await next()
  })
  const { default: jobsRoutes } = await import('@/routes/jobs')
  api.route('/api/v1/scrape/jobs', jobsRoutes)
  const replays: CloudJobMessage[] = []
  let state: CloudJobCoordinatorState | undefined
  let alarmAt: number | null = null
  const outcomes = vi.fn()
  const wakeLibrary = vi.fn(async () => undefined)
  const coordinator = new CloudJobCoordinator({
    storage: {
      load: async () => structuredClone(state),
      save: async (next, alarm) => {
        state = structuredClone(next)
        alarmAt = alarm
      },
    },
    send: async (message) => {
      replays.push(message)
    },
    policy: getCloudProviderDispatchPolicy,
    queued: listCloudQueuedJobIds,
    recover: recoverCloudJobById,
  })
  const post = (path: string, input: Record<string, unknown>) =>
    api.request(`/api/v1/scrape/jobs${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
    })
  const withDispatch = <T>(callback: () => T) =>
    withJobDispatchWakeup(
      {
        resume: async (provider) => {
          if (provider === LIBRARY_JOB_PROVIDER) await wakeLibrary()
          else await coordinator.resume(provider)
        },
        wake: async (provider) => {
          if (provider === LIBRARY_JOB_PROVIDER) await wakeLibrary()
          else await coordinator.wake(provider)
        },
      },
      callback,
    )
  const retry = async (id: string) => {
    const response = await withDispatch(() => post(`/${id}/retry`, {}))
    const body = await response.json()
    expect(response.status, JSON.stringify(body)).toBe(200)
    return createResponseSchema(JobSchema).parse(body).data
  }
  const runSlice = async (id: string) => {
    expect(alarmAt).not.toBeNull()
    await coordinator.alarm()
    const body = replays.shift()
    expect(body).toMatchObject({ jobId: id, provider: 'spotify' })
    const ack = vi.fn()
    const redelivery = vi.fn()
    await withDispatch(() =>
      consumeCloudJobMessage(
        { body, ack, retry: redelivery },
        {
          getByName: () => ({
            begin: (message) => coordinator.begin(message),
            activeUntil: (message) => coordinator.activeUntil(message),
            finish: (message, interrupted) =>
              coordinator.finish(message, interrupted),
            recordOutcome: (message, outcome) => {
              outcomes(outcome)
              return coordinator.recordOutcome(message, outcome)
            },
          }),
        },
      ),
    )
    expect(ack).toHaveBeenCalledOnce()
    expect(redelivery).not.toHaveBeenCalled()
    const job = await getJob(id)
    if (!job) throw new Error('Missing fixture playlist retry')
    return job
  }
  const browse = () =>
    listPlaylistBrowsePage(PlaylistBrowseQuerySchema.parse({ q: name }))
  const write = () =>
    databaseClient.query.spotifyPlaylistImportWrite.findFirst({
      where: eq(schema.spotifyPlaylistImportWrite.jobId, originalId),
    })

  await databaseClient
    .delete(schema.providerRequestState)
    .where(eq(schema.providerRequestState.provider, 'spotify'))
  const calls = request.mock.calls.length
  await coordinator.setPaused('spotify', false)
  const first = await retry(originalId)
  expect(first).toMatchObject({
    status: 'queued',
    options: { retryOf: originalId },
  })
  await coordinator.setPaused('spotify', false, [first.id])
  let stage = await write()
  for (let slice = 0; slice < 12 && stage?.phase !== 'publish'; slice++) {
    const job = await runSlice(first.id)
    expect(job, job.errorMessage ?? undefined).toMatchObject({
      status: 'queued',
      finishedAt: null,
    })
    stage = await write()
  }
  expect(stage).toMatchObject({
    phase: 'publish',
    trackCount: firstPage.length,
    skipped: 2,
  })
  expect((await browse()).items).toEqual([])
  const cancelled = await post('/cancel', { jobIds: [first.id] })
  expect(cancelled.status).toBe(200)
  expect(
    createResponseSchema(BulkCancelJobsResultSchema).parse(
      await cancelled.json(),
    ).data,
  ).toMatchObject({ cancelled: 1 })
  await coordinator.alarm()
  expect(replays).toEqual([])
  expect(await getJob(first.id)).toMatchObject({ status: 'cancelled' })
  expect((await browse()).items).toEqual([])

  const second = await retry(first.id)
  expect(second).toMatchObject({
    status: 'queued',
    options: { retryOf: first.id },
  })
  await coordinator.setPaused('spotify', false, [second.id])
  wakeLibrary.mockRejectedValueOnce(new Error('Fixture wake failed'))
  const ready = await runSlice(second.id)
  expect(ready, ready.errorMessage ?? undefined).toMatchObject({
    status: 'succeeded',
    options: { trackCount: firstPage.length, captureJobId: originalId },
  })
  expect(await write()).toMatchObject({ phase: 'published', links: null })
  expect((await browse()).items).toHaveLength(1)
  expect(wakeLibrary).toHaveBeenCalledOnce()
  const { reconciliationJobId } = z
    .object({ reconciliationJobId: z.string() })
    .parse(ready.options)
  expect(await getJob(reconciliationJobId)).toMatchObject({
    provider: LIBRARY_JOB_PROVIDER,
    status: 'queued',
    options: {
      task: SPOTIFY_PLAYLIST_RECONCILIATION_TASK,
      captureJobId: originalId,
      playlistName: name,
    },
  })
  expect(await listCloudQueuedJobIds(LIBRARY_JOB_PROVIDER, [], 10)).toContain(
    reconciliationJobId,
  )
  await withDispatch(wakeQueuedLibraryJobs)
  expect(wakeLibrary).toHaveBeenCalledTimes(2)
  expect(await cloudProviderStartsPaused(LIBRARY_JOB_PROVIDER)).toBe(false)
  expect((await coordinator.getStatus('spotify'))?.slots).toEqual([])
  const tryCancelImport = await post('/cancel', { jobIds: [second.id] })
  expect(
    createResponseSchema(BulkCancelJobsResultSchema).parse(
      await tryCancelImport.json(),
    ).data,
  ).toMatchObject({ cancelled: 0 })
  const published = await write()
  expect(published?.links).toBeNull()
  await coordinator.alarm()
  expect(replays).toEqual([])
  await databaseClient
    .insert(schema.providerRequestState)
    .values({
      provider: 'spotify',
      halted: true,
    })
    .onConflictDoUpdate({
      target: schema.providerRequestState.provider,
      set: { halted: true },
    })
  expect(await getCloudProviderDispatchPolicy('spotify')).toMatchObject({
    blocked: true,
  })
  expect(
    await getCloudProviderDispatchPolicy(LIBRARY_JOB_PROVIDER),
  ).toMatchObject({ blocked: false })
  const runLinks = (id: string) =>
    processQueuedJobById(id, LIBRARY_JOB_PROVIDER, {
      canContinue: async () => true,
      recordOutcome: async (outcome) => {
        outcomes(outcome)
      },
    })
  await runLinks(reconciliationJobId)
  const { batchId } = z
    .object({ batchId: z.string() })
    .parse((await write())?.links)
  expect(
    (await post('/cancel', { jobIds: [reconciliationJobId] })).status,
  ).toBe(200)
  const final = await retry(reconciliationJobId)
  expect(final.options).toMatchObject({
    retryOf: reconciliationJobId,
    captureJobId: originalId,
  })
  let resumed = await getJob(final.id)
  for (let slice = 0; slice < 12 && resumed?.status === 'queued'; slice++) {
    await runLinks(final.id)
    resumed = await getJob(final.id)
  }
  expect(resumed, resumed?.errorMessage ?? undefined).toMatchObject({
    status: 'succeeded',
  })
  const [visible] = (await browse()).items
  if (!visible) throw new Error('Expected a searchable imported playlist')
  expect(visible).toMatchObject({ name, ownerName, inLibrary: true })
  const detail = await getPlaylistDetail(
    visible.id,
    PlaylistDetailQuerySchema.parse({}),
  )
  const repeatPosition = firstPage.length + 1
  expect(detail.items.items.map(({ position }) => position)).toEqual([
    1,
    ...Array.from({ length: firstPage.length - 2 }, (_, index) => index + 3),
    repeatPosition,
    total,
  ])
  expect(detail.items.items).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        position: 1,
        addedAt: firstDate,
        track: expect.objectContaining({
          spotifyTrackId: lead.item.id,
          dateAdded: earliest,
        }),
      }),
      expect.objectContaining({
        position: repeatPosition,
        addedAt: earliest,
        track: expect.objectContaining({
          spotifyTrackId: lead.item.id,
          dateAdded: earliest,
        }),
      }),
      expect.objectContaining({
        position: total,
        addedAt: tailDate,
        track: expect.objectContaining({
          spotifyTrackId: tail.item.id,
          dateAdded: tailDate,
        }),
      }),
    ]),
  )
  const evidence = await databaseClient.query.catalogObservation.findMany({
    where: and(
      eq(schema.catalogObservation.subjectId, visible.id),
      eq(schema.catalogObservation.targetKind, 'track'),
      eq(schema.catalogObservation.operation, 'playlist-contents'),
    ),
    orderBy: asc(schema.catalogObservation.position),
  })
  expect(evidence).toHaveLength(total - 2)
  expect(evidence[0]).toMatchObject({
    position: 1,
    page: 1,
    responseId: firstResponse.id,
    jobId: originalId,
  })
  expect(evidence.at(-2)).toMatchObject({
    position: repeatPosition,
    page: 2,
    responseId: secondResponse.id,
    jobId: originalId,
  })
  expect(await write()).toMatchObject({
    phase: 'published',
    trackCount: firstPage.length,
    links: { batchId, phase: 'done' },
  })
  expect(outcomes).not.toHaveBeenCalled()
  expect(request.mock.calls).toHaveLength(calls)
})
