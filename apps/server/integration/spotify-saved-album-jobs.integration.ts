import '@hono/zod-openapi'
import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import pg from 'pg'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { ImportRunSchema } from '@repo/schemas/imports'
import { JobSchema } from '@repo/schemas/job'
import {
  SpotifySavedAlbumJobStateSchema,
  SpotifySavedAlbumListingSchema,
  SpotifySavedAlbumSyncSchema,
} from '@repo/schemas/spotify'
import app from '@/app'
import { env } from '@/env'
import { type RuntimeQueue, withCloudQueue } from '@/lib/runtime'
import { spotifyPlugin } from '@/plugins/builtin/spotify'
import * as schema from '@/schemas/db'
import { executeQueuedImport } from '@/services/imports'
import { processQueuedJobById } from '@/services/jobs'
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
  listLoadedScrapePlugins: async () => [spotifyPlugin],
  getScrapePlugin: async (id: string) =>
    id === 'spotify' ? spotifyPlugin : null,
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

function add(id: string, spotifyIds: string[]) {
  return withCloudQueue({ send }, () =>
    savedAlbumsRequest(id, '/import', {
      spotifyIds,
      providers: [],
      confirmBroadRun: false,
    }),
  )
}

async function runImport(
  response: Response,
  created: number,
  unchanged: number,
) {
  expect(response.status).toBe(202)
  const { data: run } = z
    .object({ data: ImportRunSchema })
    .parse(await response.json())
  expect(run.status).toBe('queued')
  expect(send).toHaveBeenLastCalledWith({ type: 'import', importId: run.id })
  await executeQueuedImport(run.id)
  const stored = await fixture.query.libraryImport.findFirst({
    where: eq(schema.libraryImport.id, run.id),
  })
  expect(stored).toMatchObject({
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
