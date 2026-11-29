import '@hono/zod-openapi'
import { randomUUID } from 'node:crypto'
import { and, eq, inArray, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import pg from 'pg'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { ImportRunSchema } from '@repo/schemas/imports'
import { JobSchema } from '@repo/schemas/job'
import { SONOVAULT_TRACK_LOOKUP_TASK } from '@repo/schemas/sonovault'
import { SONOVAULT_ALBUM_LOOKUP_TASK } from '@repo/schemas/sonovault-album'
import {
  SpotifySavedAlbumJobStateSchema,
  SpotifySavedAlbumListingSchema,
  SpotifySavedAlbumSyncSchema,
} from '@repo/schemas/spotify'
import app from '@/app'
import { env } from '@/env'
import { type RuntimeQueue, withCloudQueue } from '@/lib/runtime'
import { clearTidalTokenCache } from '@/lib/tidal-api'
import {
  sonovaultBulkFixture,
  sonovaultMatchedLine,
  sonovaultTrackFixture,
} from '@/plugins/builtin/__tests__/fixtures/sonovault'
import { sonovaultReleaseFixture } from '@/plugins/builtin/__tests__/fixtures/sonovault/releases'
import { sonovaultPlugin } from '@/plugins/builtin/sonovault'
import { spotifyPlugin } from '@/plugins/builtin/spotify'
import { tidalPlugin } from '@/plugins/builtin/tidal'
import * as schema from '@/schemas/db'
import { executeQueuedImport } from '@/services/imports'
import { processQueuedJobById, processQueuedJobs } from '@/services/jobs'
import {
  getJobProviderResponse,
  listJobProviderResponses,
} from '@/services/provider-response-history'
import { queueDueSpotifySavedAlbumSyncs } from '@/services/spotify-saved-album-job'

const database = `spotify_saved_albums_${randomUUID().replaceAll('-', '')}`
const connection = {
  host: env.DATABASE_HOST,
  port: env.DATABASE_PORT,
  user: env.DATABASE_USER,
  password: env.DATABASE_PASSWORD,
}
const admin = new pg.Client({ ...connection, database: env.DATABASE_NAME })
const pool = new pg.Pool({ ...connection, database })
const fixture = drizzle(pool, { schema })
const request = vi.fn<typeof fetch>()
const send = vi.fn<RuntimeQueue['send']>()
const plugins = [spotifyPlugin, sonovaultPlugin, tidalPlugin]
let created = false

const owner = 'saved-albums-owner'
const otherOwner = 'other-saved-albums-owner'
const scheduledOwner = 'scheduled-saved-albums-owner'
const ownerEmail = (id: string) => `${id}@example.test`
const artist = 'Fixture Ensemble'
const spotifyId = (name: string) => name.padEnd(22, '0')
const spotifyUrl = (id: string) => `https://open.spotify.com/album/${id}`
const existingId = spotifyId('existing')
const regularId = spotifyId('regular')
const editionId = spotifyId('edition')
const extraId = spotifyId('extra')
const partialId = spotifyId('partial')
const existingMediaId = 'existing-album'
const existingDate = '2023-01-01T00:00:00.000Z'
const endpoint = '/api/v1/spotify/saved-albums'

vi.mock('@/env', async (original) => {
  const actual = await original<typeof import('@/env')>()
  return {
    env: {
      ...actual.env,
      RUNTIME_KIND: 'cloudflare',
      OWNER_EMAIL: undefined,
      OWNER_USER_ID: undefined,
    },
  }
})
vi.mock('@/lib/db', () => ({
  get db() {
    return fixture
  },
  get providerLookupDb() {
    return fixture
  },
}))
vi.mock('@/lib/auth', () => ({
  auth: {
    api: {
      async getSession({ headers }: { headers: Headers }) {
        const id = headers.get('cookie')?.replace('fixture-user=', '')
        if (!id || ![owner, otherOwner, scheduledOwner].includes(id))
          return null
        return {
          user: { id, email: ownerEmail(id), role: 'admin' },
          session: { userId: id },
        }
      },
    },
  },
}))
vi.mock('@/plugins/registry', async (original) => ({
  ...(await original<typeof import('@/plugins/registry')>()),
  listLoadedScrapePlugins: async () => plugins,
  getScrapePlugin: async (id: string) =>
    plugins.find((plugin) => plugin.manifest.id === id) ?? null,
}))
vi.mock('@/services/spotify-oauth', async (original) => ({
  ...(await original<typeof import('@/services/spotify-oauth')>()),
  getSpotifyAccountStatus: async () => ({
    configured: true,
    connected: true,
    scope: 'user-library-read',
  }),
  spotifyAccountToken: async () => 'fixture-access-token',
}))

function saved(id: string, name: string, day: number, upc: string) {
  return {
    added_at: `2024-03-0${day}T10:00:00.000Z`,
    album: {
      id,
      name,
      artists: [{ id: spotifyId('artist'), name: artist }],
      album_type: 'album',
      release_date: '2020-05-01',
      external_ids: { upc },
    },
  }
}

const regular = saved(regularId, 'Example Album', 2, '012345678901')
const edition = saved(editionId, 'Example Album', 3, '012345678902')
const extra = saved(extraId, 'Another Album', 4, '012345678903')
const existing = saved(existingId, 'Existing Album', 1, '012345678904')
const partial = saved(partialId, 'Partial Album', 5, '012345678905')

function savedAlbumsRequest(
  id: string,
  suffix = '',
  body?: unknown,
  method = body === undefined ? 'GET' : 'POST',
) {
  const origin = env.TRUSTED_ORIGINS[0] ?? env.APP_URL
  return app.request(new URL(endpoint + suffix, origin), {
    method,
    headers: {
      cookie: `fixture-user=${id}`,
      origin,
      'content-type': 'application/json',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
}

async function updateSchedule(schedule: '1h' | 'off') {
  const response = await savedAlbumsRequest(
    scheduledOwner,
    '/schedule',
    { schedule },
    'PUT',
  )
  expect(response.status).toBe(200)
  return z
    .object({ data: SpotifySavedAlbumSyncSchema })
    .parse(await response.json()).data
}

async function list(id = owner, query = '') {
  const response = await savedAlbumsRequest(id, query)
  expect(response.status).toBe(200)
  return z
    .object({ data: SpotifySavedAlbumListingSchema })
    .parse(await response.json()).data
}

async function queue(input: unknown, id = owner) {
  const response = await savedAlbumsRequest(id, '/scan', input)
  expect(response.status).toBe(202)
  return z
    .object({ data: SpotifySavedAlbumJobStateSchema })
    .parse(await response.json()).data.job
}

function add(id: string, spotifyIds: string[], providers: string[] = []) {
  return withCloudQueue({ send }, () =>
    savedAlbumsRequest(id, '/import', {
      spotifyIds,
      providers,
      confirmBroadRun: false,
    }),
  )
}

async function readQueuedImport(response: Response) {
  expect(response.status).toBe(202)
  const { data: run } = z
    .object({ data: ImportRunSchema })
    .parse(await response.json())
  expect(run.status).toBe('queued')
  expect(send).toHaveBeenLastCalledWith({ type: 'import', importId: run.id })
  return run.id
}

function storedImport(id: string) {
  return fixture.query.libraryImport.findFirst({
    where: eq(schema.libraryImport.id, id),
  })
}

async function runImport(
  response: Response,
  created: number,
  unchanged: number,
) {
  const id = await readQueuedImport(response)
  await executeQueuedImport(id)
  expect(await storedImport(id)).toMatchObject({
    status: 'succeeded',
    result: { created, unchanged, queuedJobs: 0 },
  })
}

async function processJob(jobId: string) {
  await processQueuedJobById(jobId, 'spotify', {
    canContinue: async () => true,
    recordOutcome: async () => {},
  })
}

async function libraryAlbums() {
  return fixture
    .select({
      id: schema.mediaItem.id,
      inLibrary: schema.mediaItem.inLibrary,
      spotifyUrl: schema.album.spotifyUrl,
      dateAdded: schema.album.dateAdded,
    })
    .from(schema.mediaItem)
    .innerJoin(schema.album, eq(schema.album.mediaItemId, schema.mediaItem.id))
    .orderBy(schema.mediaItem.id)
}

function mockSavedPages(read: (offset: number, limit: number) => Response) {
  request.mockReset()
  request.mockImplementation(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input)
    expect(url.origin + url.pathname).toBe(
      'https://api.spotify.com/v1/me/albums',
    )
    expect(init?.method ?? 'GET').toBe('GET')
    return read(
      Number(url.searchParams.get('offset')),
      Number(url.searchParams.get('limit')),
    )
  })
}

beforeAll(async () => {
  vi.stubEnv('SONOVAULT_API_KEY', 'offline-fixture-sonovault-key')
  vi.stubEnv('TIDAL_CLIENT_ID', 'offline-fixture-tidal-client')
  vi.stubEnv('TIDAL_CLIENT_SECRET', 'offline-fixture-tidal-secret')
  vi.stubGlobal('fetch', request)
  await admin.connect()
  await admin.query(`create database ${database}`)
  created = true
  await migrate(fixture, { migrationsFolder: './drizzle' })
  await fixture.insert(schema.user).values(
    [owner, otherOwner, scheduledOwner].map((id) => ({
      id,
      name: 'Fixture Owner',
      email: ownerEmail(id),
    })),
  )
  await fixture.insert(schema.mediaItem).values({
    id: existingMediaId,
    title: 'Existing Album',
    slug: existingMediaId,
    mediaType: 'album',
    inLibrary: true,
  })
  await fixture.insert(schema.album).values({
    mediaItemId: existingMediaId,
    dateAdded: new Date(existingDate),
    spotifyUrl: spotifyUrl(existingId),
  })
})

afterAll(async () => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  await pool.end()
  if (created) await admin.query(`drop database ${database}`)
  await admin.end()
})

it('queues a local scan, stores each edition, and adds only checked saved albums', async () => {
  mockSavedPages((offset, limit) => {
    expect([offset, limit]).toEqual([0, 4])
    return Response.json({
      offset,
      total: 4,
      next: null,
      items: [regular, existing, extra, edition],
    })
  })

  expect(await list()).toMatchObject({ job: null, items: [] })
  const job = await queue({ limit: 4 })
  expect(job?.status).toBe('queued')
  if (!job) throw new Error('The scan job was not queued')
  expect(await queue({ limit: 4 })).toEqual(job)
  expect(await list()).toMatchObject({ job, items: [] })
  expect(await list(otherOwner)).toMatchObject({ job: null, items: [] })
  expect(request).not.toHaveBeenCalled()

  await processJob(job.jobId)
  expect(request).toHaveBeenCalledTimes(1)
  request.mockClear()

  const scanned = await list()
  expect(scanned.job).toMatchObject({ jobId: job.jobId, status: 'succeeded' })
  expect(
    scanned.items.map(
      ({ spotifyId, title, artists, dateAdded, inLibrary }) => ({
        spotifyId,
        title,
        artists,
        dateAdded,
        inLibrary,
      }),
    ),
  ).toEqual(
    [extra, edition, regular, existing].map(({ added_at, album }) => ({
      spotifyId: album.id,
      title: album.name,
      artists: [artist],
      dateAdded: added_at,
      inLibrary: album.id === existingId,
    })),
  )
  expect(
    new Set(scanned.items.map(({ mediaItemId }) => mediaItemId)).size,
  ).toBe(4)
  expect(
    scanned.items.find(({ spotifyId }) => spotifyId === existingId)
      ?.mediaItemId,
  ).toBe(existingMediaId)
  const stored = await libraryAlbums()
  expect(stored).toHaveLength(4)
  for (const item of scanned.items) {
    expect(stored.find(({ id }) => id === item.mediaItemId)).toMatchObject({
      id: item.mediaItemId,
      spotifyUrl: spotifyUrl(item.spotifyId),
      inLibrary: item.inLibrary,
    })
  }
  expect(await list()).toEqual(scanned)
  expect(
    await list(
      owner,
      '?q=example&membership=outside&sort=dateAdded&direction=desc&page=2&size=1',
    ),
  ).toMatchObject({
    page: 2,
    size: 1,
    totalCount: 2,
    pageCount: 2,
    items: [{ spotifyId: regularId }],
  })
  expect(await list(otherOwner)).toMatchObject({ job: null, items: [] })

  const crossAccount = await add(otherOwner, [editionId])
  expect(crossAccount.status).toBe(422)
  expect(await libraryAlbums()).toEqual(stored)
  expect(send).not.toHaveBeenCalled()
  await runImport(await add(owner, [regularId, extraId]), 2, 0)
  const added = await list()
  expect(added.items).toEqual(
    scanned.items.map((item) => ({
      ...item,
      inLibrary: item.spotifyId !== editionId,
    })),
  )
  expect(await list(owner, '?q=example&membership=outside')).toMatchObject({
    totalCount: 1,
    items: [{ spotifyId: editionId }],
  })
  const afterImport = await libraryAlbums()
  expect(afterImport).toHaveLength(4)
  for (const item of added.items) {
    expect(afterImport.find(({ id }) => id === item.mediaItemId)).toMatchObject(
      {
        inLibrary: item.inLibrary,
      },
    )
  }
  expect(
    afterImport.find(({ id }) => id === existingMediaId)?.dateAdded,
  ).toEqual(new Date(existingDate))

  await runImport(await add(owner, [regularId, extraId]), 0, 2)
  expect(await libraryAlbums()).toEqual(afterImport)
  expect(await list()).toEqual(added)
  expect(request).not.toHaveBeenCalled()
})

it('auto-adds only albums saved after the schedule was enabled', async () => {
  const hour = 60 * 60 * 1000
  expect(await list(scheduledOwner)).toMatchObject({
    job: null,
    items: [],
    sync: { schedule: 'off', nextScheduledAt: null },
  })
  expect(await queueDueSpotifySavedAlbumSyncs(Date.now() + hour)).toBe(false)
  expect((await list(scheduledOwner)).job).toBeNull()

  const enabled = await updateSchedule('1h')
  expect(enabled.schedule).toBe('1h')
  expect(enabled.checkedAt).toBeNull()
  if (!enabled.enabledAt || !enabled.nextScheduledAt)
    throw new Error('Enabling saved-album sync did not schedule a check')
  const activation = Date.parse(enabled.enabledAt)
  const due = Date.parse(enabled.nextScheduledAt)
  const prior = {
    ...saved(spotifyId('prior'), 'Previously saved', 1, '012345678906'),
    added_at: new Date(activation - 1000).toISOString(),
  }
  const newer = {
    ...saved(spotifyId('newer'), 'Recently saved', 1, '012345678907'),
    added_at: new Date(activation + 1000).toISOString(),
  }
  const newest = {
    ...saved(spotifyId('newest'), 'Most recently saved', 1, '012345678908'),
    added_at: new Date(activation + 2000).toISOString(),
  }
  mockSavedPages((offset) =>
    Response.json({
      offset,
      total: 3,
      next: offset === 0 ? 'next' : null,
      items: offset === 0 ? [newer, prior] : [newest],
    }),
  )

  expect(await queueDueSpotifySavedAlbumSyncs(due - 1)).toBe(false)
  expect((await list(scheduledOwner)).job).toBeNull()
  expect(await queueDueSpotifySavedAlbumSyncs(due)).toBe(true)
  const { job } = await list(scheduledOwner)
  expect(job?.status).toBe('queued')
  if (!job) throw new Error('The saved-album schedule did not queue a scan')
  expect(await queueDueSpotifySavedAlbumSyncs(due)).toBe(false)
  expect((await list(scheduledOwner)).job).toEqual(job)
  expect(request).not.toHaveBeenCalled()

  await processJob(job.jobId)
  expect(request).toHaveBeenCalledTimes(2)
  const synced = await list(scheduledOwner)
  expect(synced.job).toMatchObject({ jobId: job.jobId, status: 'succeeded' })
  expect(synced.items).toMatchObject([
    { spotifyId: newest.album.id, inLibrary: true },
    { spotifyId: newer.album.id, inLibrary: true },
    { spotifyId: prior.album.id, inLibrary: false },
  ])
  const { sync } = synced
  if (!sync.checkedAt || !sync.nextScheduledAt)
    throw new Error('Completing the scheduled scan did not save its check')
  const stored = await libraryAlbums()

  expect(
    await queueDueSpotifySavedAlbumSyncs(Date.parse(sync.nextScheduledAt)),
  ).toBe(true)
  const repeat = (await list(scheduledOwner)).job
  if (repeat?.status !== 'queued' || repeat.jobId === job.jobId)
    throw new Error('The saved-album schedule did not queue its next scan')
  await processJob(repeat.jobId)
  const repeated = await list(scheduledOwner)
  expect(repeated.job).toMatchObject({
    jobId: repeat.jobId,
    status: 'succeeded',
  })
  expect(repeated.items).toEqual(synced.items)
  expect(await libraryAlbums()).toEqual(stored)

  expect(await updateSchedule('off')).toMatchObject({
    schedule: 'off',
    nextScheduledAt: null,
  })
  expect(await queueDueSpotifySavedAlbumSyncs(Date.now() + 24 * hour)).toBe(
    false,
  )
  expect((await list(scheduledOwner)).job).toEqual(repeated.job)
})

it('restarts a failed scheduled continuation against the current saved library on Retry', async () => {
  const enabled = await updateSchedule('1h')
  if (!enabled.enabledAt || !enabled.nextScheduledAt)
    throw new Error('The schedule did not get a first run')
  const savedAt = new Date(Date.parse(enabled.enabledAt) + 1000).toISOString()
  const albums = Array.from({ length: 8 }, (_, index) => ({
    ...saved(
      spotifyId(`retry${index}`),
      `Retry fixture album ${index}`,
      1,
      String(index + 100).padStart(12, '0'),
    ),
    added_at: savedAt,
  }))
  const firstOffsets: number[] = []
  mockSavedPages((offset) => {
    firstOffsets.push(offset)
    return Response.json({
      offset,
      total: offset < 5 ? 6 : 7,
      next: 'next',
      items: albums.slice(offset, offset + 1),
    })
  })

  expect(
    await queueDueSpotifySavedAlbumSyncs(Date.parse(enabled.nextScheduledAt)),
  ).toBe(true)
  const first = (await list(scheduledOwner)).job
  if (first?.status !== 'queued') throw new Error('The scan was not queued')
  await processJob(first.jobId)
  const continuation = (await list(scheduledOwner)).job
  if (continuation?.status !== 'queued' || continuation.jobId === first.jobId)
    throw new Error('The scan did not queue its continuation')
  expect(continuation.progress).toMatchObject({ pagesRead: 5 })
  await processJob(continuation.jobId)
  const failed = await list(scheduledOwner)
  expect(firstOffsets).toEqual([0, 1, 2, 3, 4, 5])
  expect(failed.job).toMatchObject({
    jobId: continuation.jobId,
    status: 'failed',
    errorMessage: expect.stringContaining('library changed'),
  })
  expect(failed.sync).toMatchObject({ checkedAt: null, nextScheduledAt: null })

  const origin = env.TRUSTED_ORIGINS[0] ?? env.APP_URL
  const response = await app.request(
    new URL(`/api/v1/scrape/jobs/${continuation.jobId}/retry`, origin),
    {
      method: 'POST',
      headers: {
        cookie: `fixture-user=${scheduledOwner}`,
        origin,
        'content-type': 'application/json',
      },
      body: JSON.stringify({}),
    },
  )
  expect(response.status).toBe(200)
  const { data: retry } = z
    .object({ data: JobSchema })
    .parse(await response.json())
  expect(retry.status).toBe('queued')
  expect(retry.options.autoImportSince).toBe(enabled.enabledAt)
  expect((await list(scheduledOwner)).items).toEqual(failed.items)

  const retryOffsets: number[] = []
  const current = albums.slice(1)
  mockSavedPages((offset) => {
    retryOffsets.push(offset)
    return Response.json({
      offset,
      total: current.length,
      next: null,
      items: current.slice(offset),
    })
  })
  await processJob(retry.id)
  expect(retryOffsets).toEqual([0])
  const synced = await list(scheduledOwner)
  expect(synced.job).toMatchObject({ jobId: retry.id, status: 'succeeded' })
  expect(synced.sync).toMatchObject({
    checkedAt: expect.any(String),
    nextScheduledAt: expect.any(String),
  })
  expect(synced.items).toEqual(
    expect.arrayContaining(
      albums.map(({ album }) =>
        expect.objectContaining({ spotifyId: album.id, inLibrary: true }),
      ),
    ),
  )
  await updateSchedule('off')
})

it('retains earlier results and the saved page when the next page fails', async () => {
  mockSavedPages((offset) =>
    Response.json({ offset, total: 1, next: null, items: [existing] }),
  )
  const baseline = await queue({ limit: 1 }, otherOwner)
  if (!baseline) throw new Error('The baseline scan job was not queued')
  await processJob(baseline.jobId)
  const before = await list(otherOwner)
  expect(before.job?.status).toBe('succeeded')
  expect(before.items.map(({ spotifyId }) => spotifyId)).toEqual([existingId])

  mockSavedPages((offset) =>
    offset === 0
      ? Response.json({ offset, total: 2, next: 'next', items: [partial] })
      : new Response(null, { status: 500 }),
  )

  const job = await queue({ limit: 2 }, otherOwner)
  if (!job) throw new Error('The repeat scan job was not queued')
  expect((await list(otherOwner)).items).toEqual(before.items)
  await processJob(job.jobId)
  expect(request).toHaveBeenCalledTimes(2)
  const after = await list(otherOwner)
  expect(after.job).toMatchObject({ jobId: job.jobId, status: 'failed' })
  expect(after.items).toMatchObject([
    { spotifyId: partialId, inLibrary: false },
    ...before.items,
  ])
  expect(
    (await list()).items.some(({ spotifyId }) => spotifyId === partialId),
  ).toBe(false)
  expect(
    (await libraryAlbums()).find(
      ({ spotifyUrl: url }) => url === spotifyUrl(partialId),
    ),
  ).toMatchObject({ inLibrary: false })
})

async function drainImport(id: string) {
  // The hosted worker and import continuation have separate deliveries.
  // Drain them in turn so the test exercises their committed state.
  for (let delivery = 0; delivery < 5; delivery++) {
    await withCloudQueue({ send }, () => executeQueuedImport(id))
    await processQueuedJobs()
    const stored = await storedImport(id)
    if (stored?.status === 'succeeded' || stored?.status === 'failed')
      return stored
  }
  throw new Error('The saved-album import did not finish')
}

async function expectRawResponses(
  jobId: string | null,
  provider: string,
  expected: unknown[],
) {
  if (!jobId) throw new Error('Missing provider job')
  const page = await listJobProviderResponses(jobId, { page: 1, size: 10 })
  expect(page.totalCount).toBe(expected.length)
  const bodies = await Promise.all(
    page.items.map(async ({ id }) => {
      const response = await getJobProviderResponse(jobId, id)
      expect(response).toMatchObject({ jobId, provider, status: 200 })
      if (response.body.state !== 'captured')
        throw new Error('Missing raw provider response')
      return JSON.parse(response.body.text)
    }),
  )
  expect(bodies).toEqual(expected)
  return page.items.map(({ id }) => id)
}

it.each([
  { selection: 'both', providers: ['tidal', 'sonovault'], fixtureNumber: 1 },
  { selection: 'sonovault', providers: ['sonovault'], fixtureNumber: 2 },
  { selection: 'tidal', providers: ['tidal'], fixtureNumber: 3 },
])(
  'runs selected enrichment for a fresh saved album with $selection selected',
  async ({ providers, fixtureNumber }) => {
    // The scan failure test leaves Spotify cooling down.
    await fixture.delete(schema.providerRequestState).where(
      inArray(
        schema.providerRequestState.provider,
        plugins.map(({ manifest }) => manifest.id),
      ),
    )
    const useSonovault = providers.includes('sonovault')
    const useTidal = providers.includes('tidal')
    const albumSpotifyId = spotifyId(`enrich${fixtureNumber}`)
    const title = `Enrichment Album ${fixtureNumber}`
    const upc = `09876543210${fixtureNumber}`
    const tracks = [1, 2].map((position) => ({
      position,
      title: `Example Track ${fixtureNumber}-${position}`,
      spotify: spotifyId(`track${fixtureNumber}${position}`),
      sonovault: 7000 + position,
      tidal: `72000${position}`,
      isrc: `QZSV000000${fixtureNumber}${position}`,
    }))
    const entry = saved(albumSpotifyId, title, 6, upc)
    const savedAlbum = {
      ...entry,
      album: {
        ...entry.album,
        total_tracks: tracks.length,
        tracks: {
          offset: 0,
          total: tracks.length,
          next: null,
          items: tracks.map((track) => ({
            id: track.spotify,
            name: track.title,
            artists: entry.album.artists,
            disc_number: 1,
            track_number: track.position,
            duration_ms: 200000,
          })),
        },
      },
    }
    mockSavedPages((offset) =>
      Response.json({ offset, total: 1, next: null, items: [savedAlbum] }),
    )
    const scan = await queue({ limit: 1 })
    if (!scan) throw new Error('The scan job was not queued')
    await processJob(scan.jobId)
    const selectedAlbum = (await list()).items.find(
      ({ spotifyId }) => spotifyId === albumSpotifyId,
    )
    expect(selectedAlbum).toMatchObject({ inLibrary: false })
    if (!selectedAlbum) throw new Error('Missing saved album')
    const albumId = selectedAlbum.mediaItemId

    const releaseId = 8001
    const editionId = 501
    const trackResponse = sonovaultBulkFixture(
      tracks.map(({ spotify, sonovault, title, isrc }) =>
        sonovaultMatchedLine(
          spotify,
          sonovaultTrackFixture(sonovault, { title, isrc }),
        ),
      ),
    )
    const albumResponse = (edition: number | null) =>
      sonovaultReleaseFixture({
        id: releaseId,
        title,
        tracks: tracks.map(({ sonovault, title, isrc, position }) => ({
          id: sonovault,
          title,
          duration: 200,
          isrc,
          number: edition ? position : null,
        })),
        editions: [
          {
            id: editionId,
            source: 'spotify',
            externalId: albumSpotifyId,
            tracksOnRow: tracks.length,
          },
        ],
        edition,
        digitalUpc: upc,
      })
    const release = albumResponse(null)
    const edition = albumResponse(editionId)
    const tidalResponse = {
      data: [
        {
          id: '710001',
          type: 'albums',
          attributes: {
            title,
            barcodeId: upc,
            albumType: 'ALBUM',
            numberOfItems: tracks.length,
          },
          relationships: {
            items: {
              data: tracks.map(({ tidal, position }) => ({
                id: tidal,
                type: 'tracks',
                meta: { volumeNumber: 1, trackNumber: position },
              })),
            },
          },
        },
      ],
      included: tracks.map(({ tidal, title, isrc }) => ({
        id: tidal,
        type: 'tracks',
        attributes: { title, isrc, duration: 'PT3M20S' },
      })),
    }
    const trackUrl = 'https://api.sonovault.now/v1/tracks/resolve'
    const releaseUrl = `https://api.sonovault.now/v1/releases/${releaseId}`
    const editionUrl = `${releaseUrl}?edition=${editionId}`
    const tokenUrl = 'https://auth.tidal.com/v1/oauth2/token'
    const tidalUrl = 'https://openapi.tidal.com/v2/albums'
    const fixtureResponses = new Map<string, unknown>([
      [trackUrl, trackResponse],
      [releaseUrl, release],
      [editionUrl, edition],
      [
        tokenUrl,
        {
          access_token: 'offline-fixture-tidal-token',
          expires_in: 14400,
          token_type: 'Bearer',
        },
      ],
      [tidalUrl, tidalResponse],
    ])
    const calls: string[] = []
    clearTidalTokenCache()
    request.mockReset()
    request.mockImplementation(async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input)
      const path =
        url.hostname === 'api.sonovault.now'
          ? url.href
          : url.origin + url.pathname
      calls.push(path)
      if (path === trackUrl) {
        const body = z
          .object({
            input_type: z.string(),
            items: z.array(z.string()),
          })
          .parse(JSON.parse(String(init?.body)))
        expect({ ...body, items: body.items.sort() }).toEqual({
          input_type: 'spotify_id',
          items: tracks.map(({ spotify }) => spotify),
        })
      }
      if (!fixtureResponses.has(path)) throw new Error('Unexpected request')
      return Response.json(fixtureResponses.get(path))
    })

    const importId = await readQueuedImport(
      await add(owner, [albumSpotifyId], providers),
    )
    expect(calls).toEqual([])
    const continueImport = vi.fn<RuntimeQueue['send']>()
    if (useSonovault) {
      await withCloudQueue({ send: continueImport }, async () => {
        if (useTidal) {
          await fixture.insert(schema.providerRequestState).values({
            provider: 'sonovault',
            cooldownUntil: new Date(Date.now() + 60_000),
          })
          await executeQueuedImport(importId)
          expect(await storedImport(importId)).toMatchObject({
            stage: 'Waiting for Sonovault',
          })
          expect(calls).toEqual([])
          await fixture
            .update(schema.providerRequestState)
            .set({ cooldownUntil: null })
            .where(eq(schema.providerRequestState.provider, 'sonovault'))
        }
        await executeQueuedImport(importId)
        const pending = await fixture.query.scrapeJob.findFirst({
          where: and(
            eq(schema.scrapeJob.provider, 'sonovault'),
            eq(schema.scrapeJob.status, 'queued'),
            sql`${schema.scrapeJob.options}->>'task' = ${SONOVAULT_TRACK_LOOKUP_TASK}`,
          ),
        })
        expect(pending?.status).toBe('queued')
        await Promise.all([
          executeQueuedImport(importId),
          executeQueuedImport(importId),
        ])
      })
      expect(calls).toEqual([])
    }
    const stored = await drainImport(importId)
    if (useSonovault) {
      const delayedDeliveries = continueImport.mock.calls.filter(
        ([, options]) => options && options.delaySeconds > 0,
      )
      expect.soft(delayedDeliveries.length).toBeLessThanOrEqual(1)
    }
    expect(calls).toEqual([
      ...(useSonovault ? [trackUrl, releaseUrl, editionUrl] : []),
      ...(useTidal ? [tokenUrl, tidalUrl] : []),
    ])
    expect(stored).toMatchObject({
      status: 'succeeded',
      result: { created: 1 },
    })
    const { jobBatchId, queuedJobs } = z
      .object({
        jobBatchId: z.string(),
        queuedJobs: z.number(),
      })
      .parse(stored.result)
    const batchJobs = await fixture
      .select()
      .from(schema.scrapeJob)
      .where(sql`${schema.scrapeJob.options}->>'batchId' = ${jobBatchId}`)
    expect(batchJobs).toHaveLength((useSonovault ? 2 : 0) + (useTidal ? 1 : 0))
    expect.soft(queuedJobs).toBe(batchJobs.length)
    expect((await list()).items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ mediaItemId: albumId, inLibrary: true }),
      ]),
    )
    const importedTracks = await fixture
      .select({
        spotifyId: schema.libraryTrack.spotifyTrackId,
        isrc: schema.libraryTrack.isrc,
        lookup: schema.sonovaultTrackLookup,
      })
      .from(schema.track)
      .innerJoin(
        schema.libraryTrack,
        eq(schema.libraryTrack.mediaItemId, schema.track.trackMediaItemId),
      )
      .leftJoin(
        schema.sonovaultTrackLookup,
        eq(
          schema.sonovaultTrackLookup.mediaItemId,
          schema.libraryTrack.mediaItemId,
        ),
      )
      .where(eq(schema.track.albumMediaItemId, albumId))
      .orderBy(schema.track.position)
    expect(importedTracks.map(({ spotifyId }) => spotifyId)).toEqual(
      tracks.map(({ spotify }) => spotify),
    )
    const albumLookup = await fixture.query.sonovaultAlbumLookup.findFirst({
      where: eq(schema.sonovaultAlbumLookup.mediaItemId, albumId),
    })
    if (useSonovault) {
      const trackJobId = importedTracks[0]?.lookup?.scrapeJobId ?? null
      const [trackResponseId] = await expectRawResponses(
        trackJobId,
        'sonovault',
        [trackResponse],
      )
      const [, editionResponseId] = await expectRawResponses(
        albumLookup?.scrapeJobId ?? null,
        'sonovault',
        [release, edition],
      )
      expect(importedTracks).toMatchObject(
        tracks.map(({ isrc, spotify }) => ({
          isrc,
          lookup: {
            input: spotify,
            status: 'matched',
            inputType: 'spotify_id',
            verified: true,
            scrapeJobId: trackJobId,
            responseId: trackResponseId,
          },
        })),
      )
      expect(albumLookup).toMatchObject({
        status: 'confirmed',
        releaseId: String(releaseId),
        editionId: String(editionId),
        responseId: editionResponseId,
      })
      expect(batchJobs.find(({ id }) => id === trackJobId)).toMatchObject({
        status: 'succeeded',
        provider: 'sonovault',
        options: { task: SONOVAULT_TRACK_LOOKUP_TASK },
      })
      expect(
        batchJobs.find(({ id }) => id === albumLookup?.scrapeJobId),
      ).toMatchObject({
        status: 'succeeded',
        provider: 'sonovault',
        options: { task: SONOVAULT_ALBUM_LOOKUP_TASK, albumId },
      })
    } else {
      expect(importedTracks.map(({ lookup }) => lookup)).toEqual(
        tracks.map(() => null),
      )
      expect(albumLookup).toBeUndefined()
    }

    const [tidalJob] = await fixture
      .select({ id: schema.scrapeJob.id, status: schema.scrapeJob.status })
      .from(schema.scrapeJobItem)
      .innerJoin(
        schema.scrapeJob,
        eq(schema.scrapeJob.id, schema.scrapeJobItem.jobId),
      )
      .where(
        and(
          eq(schema.scrapeJobItem.mediaItemId, albumId),
          eq(schema.scrapeJobItem.provider, 'tidal'),
        ),
      )
    if (useTidal) {
      expect(tidalJob?.status).toBe('succeeded')
      await expectRawResponses(tidalJob?.id ?? null, 'tidal', [tidalResponse])
    } else {
      expect(tidalJob).toBeUndefined()
    }
  },
)
