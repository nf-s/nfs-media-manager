import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import pg from 'pg'
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest'
import { SPOTIFY_PLAYLIST_IMPORT_TASK } from '@repo/schemas/tracks'
import { env } from '@/env'
import {
  createProviderResponseRecorder,
  providerGetResponseKey,
} from '@/lib/provider-response-history'
import type { SpotifyRequest } from '@/lib/spotify-api'
import * as schema from '@/schemas/db'
import type { TaskJobContext } from '@/services/jobs'
import { saveProviderResponseCapture } from '@/services/provider-response-history'
import {
  PlaylistImportOptionsSchema,
  prepareSpotifyPlaylistPages,
} from '@/services/spotify-playlist-pages'

const database = `spotify_playlist_pages_${randomUUID().replaceAll('-', '')}`
const connection = {
  host: env.DATABASE_HOST,
  port: env.DATABASE_PORT,
  user: env.DATABASE_USER,
  password: env.DATABASE_PASSWORD,
}
const admin = new pg.Client({ ...connection, database: env.DATABASE_NAME })
const pool = new pg.Pool({ ...connection, database })
const databaseClient = drizzle(pool, { schema })
vi.mock('@/lib/db', () => ({
  get db() {
    return databaseClient
  },
}))

const upstream = vi.fn<SpotifyRequest>()
const tokenRead = vi.fn(async () => 'demo-authorization-value')
let useRecorder = false
vi.mock('@/services/spotify-oauth', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@/services/spotify-oauth')>()
  return {
    ...actual,
    spotifyPlaylistToken: () => tokenRead(),
    spotifyOperation: <T>(
      run: (request: SpotifyRequest) => Promise<T>,
      jobId?: string,
      assertActive?: () => Promise<void>,
      options?: { continueCapture: true },
    ) =>
      useRecorder
        ? actual.spotifyOperation(run, jobId, assertActive, options)
        : run(upstream),
  }
})

const owner = 'fixture-owner'
const otherOwner = 'fixture-other-owner'
const playlistId = 'playlistfixture'.padEnd(22, '0')
const snapshot = 'fixture-snapshot'
const groupKey = `spotify:${playlistId}`
const playlistPath = `/v1/playlists/${playlistId}`
const detailsUrl = new URL(playlistPath, 'https://api.spotify.com')
const pageUrl = (offset: number) =>
  new URL(`${playlistPath}/items?limit=50&offset=${offset}`, detailsUrl)
const options = PlaylistImportOptionsSchema.parse({
  source: 'spotify',
  spotifyId: playlistId,
  observeOnly: true,
  groupKey,
  userId: owner,
  name: 'Fixture playlist',
  ownerName: null,
  description: null,
  artworkUrl: null,
  snapshotId: snapshot,
  savedPagesOnly: true,
})
const freshOptions = PlaylistImportOptionsSchema.parse({
  ...options,
  savedPagesOnly: undefined,
})
const createdAt = new Date('2025-01-01T00:00:00Z')
const receivedAt = '2025-01-01T00:00:01.000Z'
const finishedAt = new Date('2025-01-01T00:00:03Z')
const context = (jobId: string): TaskJobContext => ({
  jobId,
  requestedByUserId: owner,
  checkpoint: (write) => databaseClient.transaction(write),
  assertActive: vi.fn(async () => {}),
  isActive: vi.fn(async () => true),
  log: vi.fn(async () => {}),
  progress: vi.fn(async () => {}),
  activity: vi.fn(async () => {}),
})
const details = (total: number, snapshotId = snapshot) => ({
  id: playlistId,
  name: 'Fixture playlist',
  snapshot_id: snapshotId,
  items: { total },
})
const track = (position: number) => ({
  item: {
    type: 'track',
    id: `track${position}`.padEnd(22, 'a'),
    name: `Fixture ${position}`,
    duration_ms: 123456,
    artists: [{ name: 'The Fixtures' }],
  },
})
const items = (offset: number, total: number) => {
  const length = Math.min(50, total - offset)
  return {
    total,
    offset,
    next: offset + length === total ? null : pageUrl(offset + length).href,
    items: Array.from({ length }, (_, index) => track(offset + index + 1)),
  }
}

async function seedJob(
  id: string,
  status: typeof schema.scrapeJob.$inferSelect.status,
  patch: typeof schema.scrapeJob.$inferSelect.options = {},
  requestedByUserId = owner,
  date = createdAt,
) {
  await databaseClient.insert(schema.scrapeJob).values({
    id,
    provider: 'spotify',
    options: {
      ...freshOptions,
      task: SPOTIFY_PLAYLIST_IMPORT_TASK,
      ...patch,
    },
    scope: {},
    status,
    requestedByUserId,
    createdAt: date,
    startedAt: date,
    finishedAt: status === 'running' ? null : finishedAt,
  })
}

async function seedRetry(
  sourceOptions: typeof schema.scrapeJob.$inferSelect.options = {},
) {
  await seedJob('original', 'failed', { retryJobId: 'retry', ...sourceOptions })
  await seedJob(
    'retry',
    'running',
    { retryOf: 'original', savedPagesOnly: true },
    owner,
    finishedAt,
  )
}

async function saveRead(
  jobId: string,
  pages: Array<{ url: URL; payload: unknown }>,
) {
  const record = createProviderResponseRecorder(
    (capture) =>
      saveProviderResponseCapture({
        jobId,
        attempt: 1,
        provider: 'spotify',
        capture,
      }),
    [],
  )('task')
  for (const { url, payload } of pages) {
    const capture = record(url, { method: 'GET' })
    if (!capture) throw new Error('Missing fixture capture')
    await capture({
      status: 200,
      receivedAt,
      contentType: 'application/json',
      body: { state: 'captured', text: JSON.stringify(payload) },
    })
  }
}

let created = false
beforeAll(async () => {
  vi.stubGlobal('fetch', upstream)
  await admin.connect()
  await admin.query(`create database ${database}`)
  created = true
  await migrate(databaseClient, { migrationsFolder: './drizzle' })
  await databaseClient.insert(schema.user).values([
    { id: owner, name: 'Fixture Owner', email: 'fixture@example.com' },
    { id: otherOwner, name: 'Other Fixture', email: 'other@example.com' },
  ])
})
beforeEach(async () => {
  await databaseClient.delete(schema.scrapeJob)
  await databaseClient.delete(schema.providerRequestState)
  useRecorder = false
  upstream.mockReset()
  tokenRead.mockClear()
})
afterAll(async () => {
  await pool.end()
  if (created) await admin.query(`drop database ${database}`)
  await admin.end()
  vi.unstubAllGlobals()
})

describe('Spotify playlist download input', () => {
  it('keeps a complete saved playlist available by original response ID across deliveries', async () => {
    await seedRetry()
    const total = 1600
    await saveRead('original', [
      { url: detailsUrl, payload: details(total) },
      ...Array.from({ length: 32 }, (_, index) => {
        const offset = index * 50
        return { url: pageUrl(offset), payload: items(offset, total) }
      }),
    ])
    for (let delivery = 1; delivery <= 9; delivery++) {
      const result = await prepareSpotifyPlaylistPages(
        context('retry'),
        options,
      )
      if (delivery <= 7) {
        expect(result).toEqual({ kind: 'checking-saved-pages' })
        const [capture] = await databaseClient
          .select({
            complete: schema.spotifyPlaylistCapture.complete,
            pagesRead: schema.spotifyPlaylistCapture.pagesRead,
          })
          .from(schema.spotifyPlaylistCapture)
        expect(capture).toEqual({ complete: false, pagesRead: delivery * 4 })
        continue
      }
      expect(result).toMatchObject({
        kind: 'ready',
        captureJobId: 'original',
        pageCount: 32,
        downloaded: false,
        target: { snapshotId: snapshot, observeOnly: true },
      })
      if (result.kind !== 'ready') throw new Error('Expected saved fixture')
      const page = await result.readPage(32)
      expect(page).toMatchObject({
        page: 32,
        total,
        skipped: 0,
        invalid: 0,
        entries: expect.arrayContaining([
          {
            position: total,
            track: expect.objectContaining({ title: 'Fixture 1600' }),
          },
        ]),
      })
      const [receipt] = await databaseClient
        .select()
        .from(schema.providerResponse)
        .where(eq(schema.providerResponse.id, page.responseId ?? ''))
      expect(receipt).toMatchObject({ jobId: 'original', ordinal: 33 })
    }
    expect(upstream).not.toHaveBeenCalled()
    expect(tokenRead).not.toHaveBeenCalled()
  })

  it.each([true, false])(
    'uses the closest complete linked ancestor when the intermediate read completeness is %s',
    async (complete) => {
      await seedJob('original', 'failed', { retryJobId: 'middle' })
      await seedJob('middle', 'failed', {
        retryOf: 'original',
        retryJobId: 'retry',
      })
      await seedJob(
        'retry',
        'running',
        { retryOf: 'middle', savedPagesOnly: true },
        owner,
        finishedAt,
      )
      await saveRead('original', [
        { url: detailsUrl, payload: details(2) },
        { url: pageUrl(0), payload: items(0, 2) },
      ])
      await saveRead('middle', [
        { url: detailsUrl, payload: details(1, 'fixture-new-version') },
        ...(complete ? [{ url: pageUrl(0), payload: items(0, 1) }] : []),
      ])
      await expect(
        prepareSpotifyPlaylistPages(context('retry'), options),
      ).resolves.toMatchObject({
        kind: 'ready',
        captureJobId: complete ? 'middle' : 'original',
        total: complete ? 1 : 2,
      })
      expect(tokenRead).not.toHaveBeenCalled()
      expect(upstream).not.toHaveBeenCalled()
    },
  )

  it.each([
    'incomplete',
    'request offset',
    'request limit',
    'response offset',
    'total',
    'terminal next',
    'next recipient',
    'header snapshot',
  ])('refuses a saved-only retry with invalid %s', async (fault) => {
    await seedRetry()
    const secondUrl = pageUrl(fault === 'request offset' ? 49 : 50)
    if (fault === 'request limit') secondUrl.searchParams.set('limit', '49')
    const header = details(51, fault === 'header snapshot' ? '' : snapshot)
    const first = items(0, 51)
    if (fault === 'next recipient')
      first.next = new URL(pageUrl(50).pathname, 'https://example.com').href
    const second = items(50, fault === 'total' ? 52 : 51)
    if (fault === 'response offset') second.offset = 49
    if (fault === 'terminal next') second.next = pageUrl(51).href
    await saveRead('original', [
      { url: detailsUrl, payload: header },
      { url: pageUrl(0), payload: first },
      ...(fault === 'incomplete' ? [] : [{ url: secondUrl, payload: second }]),
    ])
    await expect(
      prepareSpotifyPlaylistPages(context('retry'), options),
    ).rejects.toMatchObject({
      response: {
        statusCode: 422,
        message: expect.stringContaining('No complete saved'),
      },
    })
    expect(tokenRead).not.toHaveBeenCalled()
    expect(upstream).not.toHaveBeenCalled()
  })

  it.each(['owner', 'mode', 'target', 'lineage', 'newer sibling'])(
    'refuses saved receipts with mismatched %s',
    async (fault) => {
      const mismatches = {
        owner: { userId: otherOwner },
        mode: { observeOnly: false },
        target: { spotifyId: 'otherfixture'.padEnd(22, '0') },
        lineage: { retryJobId: 'unrelated' },
        'newer sibling': {},
      }
      await seedRetry(
        Object.entries(mismatches).find(([name]) => name === fault)?.[1],
      )
      if (fault === 'newer sibling')
        await seedJob(
          'sibling',
          'succeeded',
          {},
          owner,
          new Date(createdAt.getTime() + 500),
        )
      await saveRead('original', [
        { url: detailsUrl, payload: details(1) },
        { url: pageUrl(0), payload: items(0, 1) },
      ])
      await expect(
        prepareSpotifyPlaylistPages(context('retry'), options),
      ).rejects.toMatchObject({
        response: { statusCode: 422 },
      })
      expect(tokenRead).not.toHaveBeenCalled()
      expect(upstream).not.toHaveBeenCalled()
    },
  )

  it('resumes a long fresh read after saved pages even without a response archive', async () => {
    await seedJob('fresh', 'running')
    upstream.mockImplementation(async (input) => {
      const url = new URL(input)
      return Response.json(
        url.pathname === playlistPath
          ? details(210)
          : items(Number(url.searchParams.get('offset')), 210),
      )
    })
    const job = context('fresh')
    expect(await prepareSpotifyPlaylistPages(job, freshOptions)).toEqual({
      kind: 'waiting',
    })
    expect(
      upstream.mock.calls.map(([input]) =>
        new URL(input).searchParams.get('offset'),
      ),
    ).toEqual([null, '0', '50', '100', '150'])
    upstream.mockClear()
    const result = await prepareSpotifyPlaylistPages(job, freshOptions)
    expect(result).toMatchObject({
      kind: 'ready',
      downloaded: true,
      pageCount: 5,
    })
    if (result.kind !== 'ready') throw new Error('Expected staged fixture')
    expect(await result.readPage(5)).toMatchObject({
      total: 210,
      page: 5,
      entries: expect.arrayContaining([
        {
          position: 210,
          track: expect.objectContaining({ title: 'Fixture 210' }),
        },
      ]),
    })
    expect(
      upstream.mock.calls.map(([input]) =>
        new URL(input).searchParams.get('offset'),
      ),
    ).toEqual([null, '200', null])
    upstream.mockClear()
    expect(await prepareSpotifyPlaylistPages(job, freshOptions)).toMatchObject({
      kind: 'ready',
      downloaded: false,
    })
    expect(upstream).not.toHaveBeenCalled()
  })

  it('validates the version before extending a saved prefix', async () => {
    await seedJob('fresh', 'running')
    let version = snapshot
    upstream.mockImplementation(async (input) => {
      const url = new URL(input)
      return Response.json(
        url.pathname === playlistPath
          ? details(210, version)
          : items(Number(url.searchParams.get('offset')), 210),
      )
    })
    const job = context('fresh')
    expect(await prepareSpotifyPlaylistPages(job, freshOptions)).toEqual({
      kind: 'waiting',
    })
    version = 'fixture-revised'
    upstream.mockClear()
    await expect(
      prepareSpotifyPlaylistPages(job, freshOptions),
    ).rejects.toMatchObject({
      response: {
        statusCode: 422,
        message: expect.stringContaining('playlist changed'),
      },
    })
    expect(upstream).toHaveBeenCalledTimes(1)
    const [capture] = await databaseClient
      .select()
      .from(schema.spotifyPlaylistCapture)
    expect(capture).toMatchObject({
      complete: false,
      nextOffset: 200,
      pagesRead: 4,
    })
  })

  it.each(['resume', 'restart', 'saved only'])(
    'handles retry of an incomplete modern capture with %s',
    async (operation) => {
      await seedJob('original', 'running', { retryJobId: 'retry' })
      let version = snapshot
      upstream.mockImplementation(async (input) => {
        const url = new URL(input)
        return Response.json(
          url.pathname === playlistPath
            ? details(210, version)
            : items(Number(url.searchParams.get('offset')), 210),
        )
      })
      await expect(
        prepareSpotifyPlaylistPages(context('original'), freshOptions),
      ).resolves.toEqual({ kind: 'waiting' })
      await databaseClient
        .update(schema.scrapeJob)
        .set({
          status: 'failed',
          finishedAt,
        })
        .where(eq(schema.scrapeJob.id, 'original'))

      const savedOnly = operation === 'saved only'
      await seedJob(
        'retry',
        'running',
        {
          retryOf: 'original',
          ...(savedOnly ? { savedPagesOnly: true } : {}),
        },
        owner,
        finishedAt,
      )
      upstream.mockClear()
      tokenRead.mockClear()
      if (savedOnly) {
        await expect(
          prepareSpotifyPlaylistPages(context('retry'), options),
        ).rejects.toMatchObject({ response: { statusCode: 422 } })
        expect(upstream).not.toHaveBeenCalled()
        expect(tokenRead).not.toHaveBeenCalled()
        return
      }
      if (operation === 'restart') version = 'fixture-revised'
      const result = await prepareSpotifyPlaylistPages(
        context('retry'),
        freshOptions,
      )
      expect(
        upstream.mock.calls.map(([input]) =>
          new URL(input).searchParams.get('offset'),
        ),
      ).toEqual(
        operation === 'resume'
          ? [null, '200', null]
          : [null, '0', '50', '100', '150'],
      )
      if (operation === 'restart') {
        expect(result).toEqual({ kind: 'waiting' })
        return
      }
      expect(result).toMatchObject({
        kind: 'ready',
        captureJobId: 'retry',
        pageCount: 5,
      })
      if (result.kind !== 'ready') throw new Error('Expected copied fixture')
      expect(await result.readPage(1)).toMatchObject({
        page: 1,
        entries: expect.arrayContaining([
          {
            position: 1,
            track: expect.objectContaining({ title: 'Fixture 1' }),
          },
        ]),
      })
    },
  )

  it('keeps the named response ordinals and provenance through multiple deliveries', async () => {
    await seedJob('fresh', 'running')
    useRecorder = true
    upstream.mockImplementation(async (input) => {
      const url = new URL(input)
      return Response.json(
        url.pathname === playlistPath
          ? details(210)
          : items(Number(url.searchParams.get('offset')), 210),
      )
    })
    const job = context('fresh')
    expect(await prepareSpotifyPlaylistPages(job, freshOptions)).toEqual({
      kind: 'waiting',
    })
    const result = await prepareSpotifyPlaylistPages(job, freshOptions)
    if (result.kind !== 'ready') throw new Error('Expected staged fixture')
    const last = await result.readPage(5)
    const receipts = await databaseClient
      .select({
        id: schema.providerResponse.id,
        ordinal: schema.providerResponse.ordinal,
        requestKey: schema.providerResponse.requestKey,
      })
      .from(schema.providerResponse)
      .orderBy(schema.providerResponse.ordinal)
    expect(receipts.map(({ ordinal }) => ordinal)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8,
    ])
    expect(last.responseId).toBeTypeOf('string')
    expect(receipts[6]).toMatchObject({
      id: last.responseId,
      requestKey: providerGetResponseKey(pageUrl(200)),
    })
  })

  it('stages liked tracks without retaining account responses', async () => {
    const liked = PlaylistImportOptionsSchema.parse({
      source: 'spotify-liked',
      groupKey: 'spotify-liked',
      userId: owner,
    })
    await seedJob('fresh', 'running', liked)
    useRecorder = true
    upstream.mockImplementation(async (input) => {
      const url = new URL(input)
      expect(url.pathname).toBe('/v1/me/tracks')
      return Response.json(items(Number(url.searchParams.get('offset')), 201))
    })
    const job = context('fresh')
    expect(await prepareSpotifyPlaylistPages(job, liked)).toEqual({
      kind: 'waiting',
    })
    const result = await prepareSpotifyPlaylistPages(job, liked)
    if (result.kind !== 'ready') throw new Error('Expected staged fixture')
    expect(result).toMatchObject({
      target: { source: 'spotify-liked' },
      pageCount: 5,
    })
    expect(await result.readPage(5)).toMatchObject({
      entries: [{ position: 201, track: { title: 'Fixture 201' } }],
    })
    expect(await databaseClient.select().from(schema.providerResponse)).toEqual(
      [],
    )
  })
})
