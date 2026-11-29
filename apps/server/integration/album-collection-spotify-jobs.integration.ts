import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { and, eq, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import {
  AlbumCollectionQuerySchema,
  QueueAlbumCollectionSpotifyJobsSchema,
} from '@repo/schemas/album-collections'
import { env } from '@/env'
import { spotifyPlugin } from '@/plugins/builtin/spotify'
import {
  spotifyAlbumFixture,
  spotifyTokenFixture,
} from '@/plugins/builtin/__tests__/fixtures/spotify'
import * as schema from '@/schemas/db'
import {
  getAlbumCollection,
  queueAlbumCollectionSpotifyJobs,
} from '@/services/collections'
import { processQueuedJobById, retryJob } from '@/services/jobs'
import { readProviderResponseAttempt } from '@/services/provider-response-history'

const database = `collection_spotify_${randomUUID().replaceAll('-', '')}`
const connection = {
  host: env.DATABASE_HOST,
  port: env.DATABASE_PORT,
  user: env.DATABASE_USER,
  password: env.DATABASE_PASSWORD,
}
const admin = new pg.Client({ ...connection, database: env.DATABASE_NAME })
const pool = new pg.Pool({ ...connection, database })
const fixture = drizzle(pool, { schema })
let created = false
const owner = 'fixture-owner'
const artist = 'fixture-artist'
const collectionId = 'fixture-collection'
const fakeFetch =
  vi.fn<(request: URL | Request | string) => Promise<Response>>()

vi.mock('@/lib/db', () => ({
  get db() {
    return fixture
  },
}))
vi.mock('@/plugins/registry', async (original) => ({
  ...(await original<typeof import('@/plugins/registry')>()),
  listLoadedScrapePlugins: async () => [spotifyPlugin],
  getScrapePlugin: async (id: string) =>
    id === 'spotify' ? spotifyPlugin : null,
}))

const spotifyId = (letter: string) => letter.repeat(22)
const spotifyUrl = (letter: string) =>
  `https://open.spotify.com/album/${spotifyId(letter)}`
const matches = [
  'missing-library',
  'missing-outside',
  'rejected',
  'url-rejected',
  'unverified',
  'ambiguous',
  'override-rejected',
]
const memberIds = [
  ...matches,
  'linked-reference',
  'linked-url',
  'linked-override',
  'linked-override-alias',
  'outside-search',
  'hidden',
]
const libraryOutside = new Set(['missing-outside', 'unverified'])

beforeAll(async () => {
  vi.stubEnv('SPOTIFY_CLIENT_ID', 'fixture-sp-client')
  vi.stubEnv('SPOTIFY_CLIENT_SECRET', 'fixture-sp-secret')
  vi.stubGlobal('fetch', fakeFetch)
  fakeFetch.mockImplementation(async () => {
    throw new Error('Live requests are disabled in this fixture')
  })
  await admin.connect()
  await admin.query(`create database ${database}`)
  created = true
  await migrate(fixture, { migrationsFolder: './drizzle' })

  await fixture
    .insert(schema.user)
    .values({ id: owner, name: 'Fixture Owner', email: 'fixture@example.test' })
  await fixture
    .insert(schema.artist)
    .values({ id: artist, name: 'Fixture Ensemble' })
  await fixture.insert(schema.playlist).values([
    { id: collectionId, name: 'Fixture collection', kind: 'collection' },
    { id: 'fixture-playlist', name: 'Fixture playlist', kind: 'playlist' },
  ])
  const albumIds = [...memberIds, 'outside-collection']
  await fixture.insert(schema.mediaItem).values(
    albumIds.map((id) => ({
      id,
      title: id === 'outside-search' ? 'Different' : `Selection ${id}`,
      slug: id,
      mediaType: 'album',
      inLibrary: !libraryOutside.has(id),
      metadata: id === 'hidden' ? { legacyHidden: true } : null,
    })),
  )
  await fixture.insert(schema.album).values(
    albumIds.map((id) => ({
      mediaItemId: id,
      spotifyUrl:
        id === 'linked-url'
          ? spotifyUrl('L')
          : id === 'unverified'
            ? spotifyUrl('U')
            : null,
    })),
  )
  await fixture.insert(schema.mediaCredit).values(
    albumIds.map((id) => ({
      mediaItemId: id,
      artistId: artist,
      role: 'artist',
    })),
  )
  await fixture.insert(schema.playlistItem).values([
    ...memberIds.map((id, position) => ({
      playlistId: collectionId,
      mediaItemId: id,
      position,
      admitsToLibrary: !libraryOutside.has(id),
    })),
    { playlistId: 'fixture-playlist', mediaItemId: 'outside-collection' },
  ])
  await fixture.insert(schema.providerReference).values(
    [
      {
        id: 'known-ref',
        mediaItemId: 'linked-reference',
        externalId: spotifyId('A'),
      },
      {
        id: 'rejected-ref',
        mediaItemId: 'rejected',
        externalId: spotifyId('R'),
      },
      {
        id: 'url-rejected-ref',
        mediaItemId: 'url-rejected',
        externalId: spotifyId('Q'),
      },
      {
        id: 'unverified-ref',
        mediaItemId: 'unverified',
        externalId: spotifyId('U'),
        metadata: { verified: false },
      },
      {
        id: 'ambiguous-first-ref',
        mediaItemId: 'ambiguous',
        externalId: spotifyId('X'),
      },
      {
        id: 'ambiguous-second-ref',
        mediaItemId: 'ambiguous',
        externalId: spotifyId('Y'),
      },
      {
        id: 'override-prior-ref',
        mediaItemId: 'override-rejected',
        externalId: spotifyId('P'),
      },
    ].map((reference) => ({
      ...reference,
      provider: 'spotify',
      referenceType: 'album',
    })),
  )
  await fixture.insert(schema.providerReferenceOverride).values(
    [
      {
        id: 'old-override',
        mediaItemId: 'linked-override',
        externalId: spotifyId('Z'),
        createdAt: new Date('2020-01-01'),
      },
      {
        id: 'new-override',
        mediaItemId: 'linked-override',
        externalId: spotifyId('N'),
        createdAt: new Date('2021-01-01'),
      },
      {
        id: 'alias-override',
        mediaItemId: 'linked-override-alias',
        externalId: spotifyId('B'),
        referenceType: 'spotify_album',
        createdAt: new Date('2021-01-01'),
      },
      {
        id: 'own-rejected-override',
        mediaItemId: 'override-rejected',
        externalId: spotifyId('V'),
        createdAt: new Date('2021-01-01'),
      },
    ].map((reference) => ({
      provider: 'spotify',
      referenceType: 'album',
      ...reference,
    })),
  )
  await fixture.insert(schema.mediaOverride).values(
    [
      {
        id: 'rejected-match',
        mediaItemId: 'rejected',
        referenceType: 'spotify_album',
        identifier: spotifyId('R'),
      },
      {
        id: 'rejected-url-match',
        mediaItemId: 'url-rejected',
        referenceType: 'url',
        identifier: spotifyUrl('Q'),
      },
      {
        id: 'rejected-override',
        mediaItemId: 'override-rejected',
        referenceType: 'album',
        identifier: spotifyId('V'),
      },
    ].map(({ id, mediaItemId, referenceType, identifier }) => ({
      id,
      mediaItemId,
      field: 'albumMatchRejection',
      value: {
        provider: 'spotify',
        sourceProvider: 'spotify',
        snapshotId: 'fixture-snapshot',
        referenceType,
        identifier,
      },
    })),
  )
})

afterAll(async () => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  await pool.end()
  if (created) await admin.query(`drop database if exists ${database}`)
  await admin.end()
})

async function queuedTargets(batchId: string) {
  const jobs = await fixture
    .select({
      id: schema.scrapeJob.id,
      mediaItemId: schema.scrapeJobItem.mediaItemId,
      options: schema.scrapeJob.options,
      scope: schema.scrapeJob.scope,
    })
    .from(schema.scrapeJob)
    .innerJoin(
      schema.scrapeJobItem,
      eq(schema.scrapeJobItem.jobId, schema.scrapeJob.id),
    )
    .where(
      and(
        eq(schema.scrapeJob.provider, 'spotify'),
        eq(schema.scrapeJobItem.provider, 'spotify'),
        sql`${schema.scrapeJob.options}->>'batchId' = ${batchId}`,
      ),
    )
  for (const job of jobs) {
    expect(job.scope).toEqual({
      mediaType: 'album',
      limit: 1,
      mediaItemIds: [job.mediaItemId],
    })
    expect(job.options).toMatchObject({
      collectionSpotifyLookup: true,
      batchId,
    })
  }
  return jobs
}

it('filters before paging and keeps rejections, conflicting IDs and both library scopes', async () => {
  const query = AlbumCollectionQuerySchema.parse({
    q: 'Selection',
    libraryScope: 'all',
    spotifyLink: 'missing',
    size: 3,
    includeSources: 'false',
  })
  const pages = await Promise.all(
    [1, 2, 3].map((page) =>
      getAlbumCollection(collectionId, { ...query, page }),
    ),
  )
  expect(pages.flatMap(({ items }) => items.items.map(({ id }) => id))).toEqual(
    matches,
  )
  for (const { items } of pages) {
    expect(items.totalCount).toBe(matches.length)
    expect(items.pageCount).toBe(3)
  }
  const outside = await getAlbumCollection(collectionId, {
    ...query,
    libraryScope: 'outside',
  })
  expect(outside.items.items.map(({ id }) => id)).toEqual([...libraryOutside])
  const sources = await getAlbumCollection(
    collectionId,
    AlbumCollectionQuerySchema.parse({ includeSources: 'true' }),
  )
  expect(sources.items.totalCount).toBeGreaterThan(0)
  expect(await fixture.$count(schema.scrapeJob)).toBe(0)
  expect(fakeFetch).not.toHaveBeenCalled()
})

it('queues the reviewed scope across pages and preserves identity safeguards at dispatch', async () => {
  const query = { q: 'Selection', libraryScope: 'all' }
  const request = QueueAlbumCollectionSpotifyJobsSchema.parse({
    query,
    selection: { kind: 'explicit', ids: ['missing-outside'] },
    expectedCount: 1,
    batchId: randomUUID(),
  })
  for (const id of [
    'outside-search',
    'outside-collection',
    'hidden',
    'linked-reference',
  ]) {
    await expect(
      queueAlbumCollectionSpotifyJobs(
        collectionId,
        {
          ...request,
          selection: { kind: 'explicit', ids: [id] },
        },
        owner,
      ),
    ).rejects.toMatchObject({ response: { statusCode: 409 } })
  }
  await expect(
    queueAlbumCollectionSpotifyJobs('fixture-playlist', request, owner),
  ).rejects.toMatchObject({ response: { statusCode: 404 } })
  await expect(
    queueAlbumCollectionSpotifyJobs(
      collectionId,
      {
        ...request,
        selection: { kind: 'matching', excludedIds: [] },
        expectedCount: 6,
      },
      owner,
    ),
  ).rejects.toMatchObject({ response: { statusCode: 422 } })
  expect(await fixture.$count(schema.scrapeJob)).toBe(0)

  const first = await queueAlbumCollectionSpotifyJobs(
    collectionId,
    request,
    owner,
  )
  expect(first).toEqual({
    batchId: request.batchId,
    queued: 1,
    skipped: 0,
    warnings: [],
  })
  expect(
    (await queuedTargets(request.batchId)).map(
      ({ mediaItemId }) => mediaItemId,
    ),
  ).toEqual(['missing-outside'])

  const bulk = QueueAlbumCollectionSpotifyJobsSchema.parse({
    query,
    selection: { kind: 'matching', excludedIds: ['missing-library'] },
    expectedCount: matches.length - 1,
    confirmBroadRun: true,
    batchId: randomUUID(),
  })
  await expect(
    queueAlbumCollectionSpotifyJobs(
      collectionId,
      { ...bulk, expectedCount: 5 },
      owner,
    ),
  ).rejects.toMatchObject({ response: { statusCode: 409 } })
  const bulkReceipt = await queueAlbumCollectionSpotifyJobs(
    collectionId,
    bulk,
    owner,
  )
  expect(bulkReceipt).toMatchObject({
    batchId: bulk.batchId,
    queued: 5,
    skipped: 1,
  })
  expect(
    (await queuedTargets(bulk.batchId))
      .map(({ mediaItemId }) => mediaItemId)
      .sort(),
  ).toEqual(matches.slice(2).sort())

  await fixture
    .update(schema.album)
    .set({ spotifyUrl: spotifyUrl('M') })
    .where(eq(schema.album.mediaItemId, 'missing-outside'))
  expect(
    await queueAlbumCollectionSpotifyJobs(collectionId, request, owner),
  ).toEqual(first)
  expect(
    await queueAlbumCollectionSpotifyJobs(collectionId, bulk, owner),
  ).toEqual(bulkReceipt)
  await expect(
    queueAlbumCollectionSpotifyJobs(
      collectionId,
      { ...request, selection: { kind: 'explicit', ids: ['rejected'] } },
      owner,
    ),
  ).rejects.toMatchObject({ response: { statusCode: 409 } })
  expect(fakeFetch).not.toHaveBeenCalled()

  const control = {
    canContinue: async () => true,
    recordOutcome: async () => undefined,
  }
  const target = (id: string) =>
    fixture
      .select({
        id: schema.scrapeJobItem.jobId,
        jobItemId: schema.scrapeJobItem.id,
      })
      .from(schema.scrapeJobItem)
      .where(eq(schema.scrapeJobItem.mediaItemId, id))
  const [alreadyLinked] = await target('missing-outside')
  const [unverified] = await target('unverified')
  const [ambiguous] = await target('ambiguous')
  const [matched] = await target('rejected')
  if (!alreadyLinked || !unverified || !ambiguous || !matched)
    throw new Error('Expected queued fixture lookups')
  await processQueuedJobById(alreadyLinked.id, 'spotify', control)
  expect(fakeFetch).not.toHaveBeenCalled()
  const matchedAlbum = {
    ...spotifyAlbumFixture(),
    id: spotifyId('S'),
    name: 'Selection rejected',
    artists: [{ name: 'Fixture Ensemble' }],
  }
  fakeFetch.mockImplementation(async (request) => {
    const url = new URL(request instanceof Request ? request.url : request)
    if (
      url.hostname === 'accounts.spotify.com' &&
      url.pathname === '/api/token'
    )
      return Response.json(spotifyTokenFixture)
    if (url.hostname === 'api.spotify.com' && url.pathname === '/v1/search') {
      const query = url.searchParams.get('q')
      const items = query?.includes('Selection unverified')
        ? [
            {
              ...spotifyAlbumFixture(),
              id: spotifyId('U'),
              name: 'Selection unverified',
              artists: [{ name: 'Fixture Ensemble' }],
            },
          ]
        : query?.includes('Selection rejected')
          ? [matchedAlbum]
          : []
      return Response.json({ albums: { items, total: items.length } })
    }
    if (
      url.hostname === 'api.spotify.com' &&
      url.pathname === `/v1/albums/${matchedAlbum.id}`
    )
      return Response.json(matchedAlbum)
    throw new Error('An unexpected provider request was attempted')
  })
  await processQueuedJobById(unverified.id, 'spotify', control)
  await processQueuedJobById(ambiguous.id, 'spotify', control)
  await processQueuedJobById(matched.id, 'spotify', control)
  const paths = fakeFetch.mock.calls.map(
    ([request]) =>
      new URL(request instanceof Request ? request.url : request).pathname,
  )
  expect(paths).toEqual([
    '/api/token',
    '/v1/search',
    '/api/token',
    '/v1/search',
    '/api/token',
    '/v1/search',
    `/v1/albums/${matchedAlbum.id}`,
  ])
  const items = await fixture
    .select({
      message: schema.scrapeJobItem.message,
      id: schema.scrapeJobItem.mediaItemId,
    })
    .from(schema.scrapeJobItem)
  expect(items.find(({ id }) => id === 'missing-outside')?.message).toContain(
    'already has a confirmed Spotify link',
  )
  expect(items.find(({ id }) => id === 'unverified')?.message).toContain(
    'No exact Spotify album match',
  )
  const responses = await readProviderResponseAttempt({
    jobId: matched.id,
    jobItemId: matched.jobItemId,
    attempt: 1,
    provider: 'spotify',
  })
  expect(responses.map(({ capture }) => capture)).toMatchObject([
    {
      request: { url: 'https://api.spotify.com/v1/search' },
      response: {
        status: 200,
        body: {
          state: 'captured',
          text: expect.stringContaining(matchedAlbum.id),
        },
      },
    },
    {
      request: { url: `https://api.spotify.com/v1/albums/${matchedAlbum.id}` },
      response: {
        status: 200,
        body: {
          state: 'captured',
          text: expect.stringContaining(matchedAlbum.id),
        },
      },
    },
  ])
  expect(
    await getAlbumCollection(
      collectionId,
      AlbumCollectionQuerySchema.parse({
        q: 'Selection rejected',
        spotifyLink: 'missing',
        includeSources: 'false',
      }),
    ),
  ).toMatchObject({ items: { totalCount: 0, items: [] } })
  const retry = await retryJob(unverified.id, null, false)
  expect(retry.options).toMatchObject({
    retryOf: unverified.id,
    batchId: bulk.batchId,
  })
  expect(
    await queueAlbumCollectionSpotifyJobs(collectionId, bulk, owner),
  ).toEqual(bulkReceipt)
})

it('keeps a 4,000-album filtered collection and its matching queue usable across pages', async () => {
  fakeFetch.mockClear()
  const id = 'benchmark-collection'
  await fixture
    .insert(schema.playlist)
    .values({ id, name: 'Benchmark collection', kind: 'collection' })
  await fixture.execute(sql`
    insert into media_item (id, slug, title, media_type, in_library)
    select 'benchmark-' || position, 'benchmark-' || position, 'Example ' || position, 'album', position % 3 <> 0
      from generate_series(1, 4000) position`)
  await fixture.execute(
    sql`insert into album (media_item_id) select id from media_item where id like 'benchmark-%'`,
  )
  await fixture.execute(sql`
    insert into media_credit (media_item_id, artist_id, role)
    select id, ${artist}, 'artist' from media_item where id like 'benchmark-%'`)
  await fixture.execute(sql`
    insert into playlist_item (playlist_id, media_item_id, position, admits_to_library)
    select ${id}, 'benchmark-' || position, position, false from generate_series(1, 4000) position`)
  await fixture.execute(sql`
    insert into provider_reference (id, media_item_id, provider, reference_type, external_id)
    select 'benchmark-ref-' || position, 'benchmark-' || position, 'spotify', 'album', lpad(position::text, 22, '0')
    from generate_series(2, 4000, 2) position`)
  const query = AlbumCollectionQuerySchema.parse({
    libraryScope: 'all',
    includeSources: 'false',
  })
  const started = performance.now()
  const all = await getAlbumCollection(id, query)
  const unfilteredMs = performance.now() - started
  const filterStarted = performance.now()
  const last = await getAlbumCollection(id, {
    ...query,
    page: 20,
    spotifyLink: 'missing',
  })
  const filteredMs = performance.now() - filterStarted
  expect(all.items.totalCount).toBe(4000)
  expect(last.items.totalCount).toBe(2000)
  expect(last.items.items.at(-1)?.id).toBe('benchmark-3999')
  const queueStarted = performance.now()
  const receipt = await queueAlbumCollectionSpotifyJobs(
    id,
    QueueAlbumCollectionSpotifyJobsSchema.parse({
      query: { libraryScope: 'all' },
      selection: { kind: 'matching', excludedIds: [] },
      expectedCount: 2000,
      confirmBroadRun: true,
      batchId: randomUUID(),
    }),
    owner,
  )
  const queueMs = performance.now() - queueStarted
  expect(receipt).toMatchObject({ queued: 2000, skipped: 0, warnings: [] })
  expect(fakeFetch).not.toHaveBeenCalled()
  if (process.env.COLLECTION_SPOTIFY_TIMINGS === '1')
    process.stdout.write(
      `Collection detail ${unfilteredMs.toFixed(1)} ms, missing-link page ${filteredMs.toFixed(1)} ms, queue 2,000 albums ${queueMs.toFixed(1)} ms\n`,
    )
})
