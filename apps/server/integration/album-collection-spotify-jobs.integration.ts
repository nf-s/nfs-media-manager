import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { and, eq, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import {
  AlbumCollectionQuerySchema,
  AlbumCollectionMetadataInputSchema,
  QueueAlbumCollectionSpotifyJobsSchema,
} from '@repo/schemas/album-collections'
import { env } from '@/env'
import { AlbumQuerySchema } from '@repo/schemas/media'
import { coreSeriesCreditsMetadataKey } from '@repo/schemas/album-artist-credits'
import { getBrowseValues } from '@repo/schemas/browse'
import { spotifyPlugin } from '@/plugins/builtin/spotify'
import {
  spotifyAlbumFixture,
  spotifyTokenFixture,
} from '@/plugins/builtin/__tests__/fixtures/spotify'
import * as schema from '@/schemas/db'
import {
  getAlbumCollection,
  previewAlbumCollectionMetadata,
  queueAlbumCollectionMetadata,
  queueAlbumCollectionSpotifyJobs,
} from '@/services/collections'
import {
  albumCollectionActivity,
  pauseCollectionMetadata,
} from '@/services/album-collection-metadata'
import { listCloudQueuedJobIds } from '@/services/cloud-job-store'
import {
  createJob,
  getJob,
  processQueuedJobById,
  retryJob,
} from '@/services/jobs'
import { readProviderResponseAttempt } from '@/services/provider-response-history'
import {
  getAlbumDetail,
  listAlbumBrowsePage,
  listAlbumFilterOptions,
} from '@/services/media'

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

beforeEach(async () => {
  await fixture.delete(schema.providerSecret)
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
    '/v1/search',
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

it('shows retained Core artist credits in albums and collection members while preserving local positions', async () => {
  const id = 'retained-core-collection'
  const partial = 'core-partially-linked'
  const unlinked = 'core-unlinked'
  const invalid = 'core-invalid'
  const credits = [
    {
      name: 'Retained Zither',
      musicbrainzId: '00000000-0000-4000-8000-000000000001',
      billingOrder: 0,
    },
    {
      name: 'Retained Violist',
      musicbrainzId: '00000000-0000-4000-8000-000000000002',
      billingOrder: 1,
    },
  ]
  const pin = {
    revision: 'synthetic',
    snapshotDate: '2026-01-01',
    mirrorCommit: 'a'.repeat(40),
  }
  await fixture.insert(schema.playlist).values({
    id,
    name: 'Synthetic credit collection',
    kind: 'collection',
    catalogProvider: 'musicbrainz',
    checkedAt: new Date(),
  })
  await fixture.insert(schema.mediaItem).values([
    {
      id: partial,
      slug: partial,
      title: 'Synthetic partial record',
      mediaType: 'album',
      inLibrary: false,
      metadata: {
        [coreSeriesCreditsMetadataKey]: {
          ...pin,
          credits: [...credits].reverse(),
        },
      },
    },
    {
      id: unlinked,
      slug: unlinked,
      title: 'Synthetic unlinked record',
      mediaType: 'album',
      inLibrary: false,
      metadata: {
        [coreSeriesCreditsMetadataKey]: {
          ...pin,
          credits: [credits[0] ?? null],
        },
      },
    },
    {
      id: invalid,
      slug: invalid,
      title: 'Synthetic invalid record',
      mediaType: 'album',
      inLibrary: false,
      metadata: {
        [coreSeriesCreditsMetadataKey]: {
          ...pin,
          credits: { name: 'Invalid credit' },
        },
      },
    },
  ])
  await fixture
    .insert(schema.album)
    .values(
      [partial, unlinked, invalid].map((mediaItemId) => ({ mediaItemId })),
    )
  await fixture.insert(schema.mediaCredit).values({
    mediaItemId: partial,
    artistId: artist,
    role: 'artist',
    billingOrder: 0,
  })
  await fixture.insert(schema.playlistItem).values(
    [unlinked, partial, invalid].map((mediaItemId, position) => ({
      playlistId: id,
      mediaItemId,
      position,
      admitsToLibrary: false,
    })),
  )

  const partialDetail = await getAlbumDetail(partial)
  expect(partialDetail?.credits).toEqual([
    { id: artist, name: 'Fixture Ensemble', role: 'artist', billingOrder: 0 },
  ])
  expect(partialDetail?.sourceArtistCredits).toEqual({
    ...pin,
    credits: [...credits].reverse(),
  })
  expect(partialDetail && getBrowseValues(partialDetail).artist).toEqual([
    'Fixture Ensemble',
    'Retained Violist',
  ])
  const unlinkedDetail = await getAlbumDetail(unlinked)
  expect(unlinkedDetail?.credits).toEqual([])
  expect(unlinkedDetail && getBrowseValues(unlinkedDetail).artist).toEqual([
    'Retained Zither',
  ])

  const browse = await listAlbumBrowsePage(
    AlbumQuerySchema.parse({
      libraryScope: 'all',
      q: 'Retained',
      sortBy: 'artist',
      direction: 'asc',
    }),
  )
  expect(
    browse.items.map((row) => [row.id, getBrowseValues(row).artist]),
  ).toEqual([
    [partial, ['Fixture Ensemble', 'Retained Violist']],
    [unlinked, ['Retained Zither']],
  ])
  const filtered = await listAlbumBrowsePage(
    AlbumQuerySchema.parse({
      libraryScope: 'all',
      filters: JSON.stringify([
        { field: 'artist', value: 'Retained Zither', mode: 'required' },
      ]),
    }),
  )
  expect(filtered.items.map((row) => row.id)).toEqual([unlinked])
  const suggestions = await listAlbumFilterOptions({
    libraryScope: 'all',
    q: 'Retained',
    fields: ['artist'],
  })
  expect(suggestions).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        field: 'artist',
        value: 'Retained Zither',
        count: 1,
      }),
      expect.objectContaining({
        field: 'artist',
        value: 'Retained Violist',
        count: 1,
      }),
    ]),
  )

  const collection = AlbumCollectionQuerySchema.parse({
    libraryScope: 'all',
    includeSources: 'false',
    sortBy: 'artists',
    direction: 'asc',
  })
  const page = await getAlbumCollection(id, collection)
  expect(page.items.items.map(({ id, artists }) => [id, artists])).toEqual([
    [partial, ['Fixture Ensemble', 'Retained Violist']],
    [unlinked, ['Retained Zither']],
    [invalid, []],
  ])
  const matches = await getAlbumCollection(id, { ...collection, q: 'Violist' })
  expect(matches.items.items).toMatchObject([
    {
      id: partial,
      sourceArtistCredits: { ...pin, credits: [...credits].reverse() },
    },
  ])
  expect(matches.items.totalCount).toBe(1)
})

it('uses a legacy Spotify album URL for an ordinary scrape only while its ID is eligible', async () => {
  fakeFetch.mockClear()
  const mediaItemId = 'legacy-spotify-url'
  const url = spotifyUrl('J')
  await fixture.insert(schema.mediaItem).values({
    id: mediaItemId,
    slug: mediaItemId,
    title: 'Historical album',
    mediaType: 'album',
  })
  await fixture.insert(schema.album).values({ mediaItemId, spotifyUrl: url })
  const { getAlbumDetail } = await import('@/services/media')
  expect(await getAlbumDetail(mediaItemId)).toMatchObject({
    providerReferences: [
      {
        provider: 'spotify',
        referenceType: 'album',
        externalId: spotifyId('J'),
      },
    ],
  })
  expect(
    await fixture.query.providerReference.findFirst({
      where: eq(schema.providerReference.mediaItemId, mediaItemId),
    }),
  ).toBeUndefined()
  await fixture.insert(schema.providerReference).values({
    id: 'legacy-album-owned-id',
    mediaItemId,
    provider: 'spotify',
    referenceType: 'album',
    externalId: spotifyId('K'),
  })
  const owned = await getAlbumDetail(mediaItemId)
  expect(owned?.providerReferences.map(({ externalId }) => externalId)).toEqual(
    [spotifyId('K')],
  )
  await fixture
    .delete(schema.providerReference)
    .where(eq(schema.providerReference.id, 'legacy-album-owned-id'))
  const input = {
    provider: 'spotify',
    scope: { mediaType: 'album', mediaItemIds: [mediaItemId], limit: 1 },
    options: { force: true },
    confirmBroadRun: false,
  } satisfies Parameters<typeof createJob>[0]
  await fixture.insert(schema.mediaOverride).values({
    id: 'veto-legacy-spotify-url',
    mediaItemId,
    field: 'albumMatchRejection',
    value: {
      provider: 'spotify',
      sourceProvider: 'spotify',
      snapshotId: 'fixture-snapshot',
      referenceType: 'url',
      identifier: url,
    },
  })
  expect(await getAlbumDetail(mediaItemId)).toMatchObject({
    spotifyUrl: url,
    providerReferences: [],
  })
  await expect(createJob(input, owner)).rejects.toMatchObject({
    response: { statusCode: 422 },
  })
  await fixture
    .delete(schema.mediaOverride)
    .where(eq(schema.mediaOverride.id, 'veto-legacy-spotify-url'))
  const saved = { ...spotifyAlbumFixture(), id: spotifyId('J') }
  fakeFetch.mockImplementation(async (request) => {
    const endpoint = new URL(request instanceof Request ? request.url : request)
    if (endpoint.pathname === '/api/token')
      return Response.json(spotifyTokenFixture)
    if (endpoint.pathname === '/v1/albums/' + saved.id)
      return Response.json(saved)
    throw new Error('Unexpected provider route')
  })
  const job = await createJob(input, owner)
  await processQueuedJobById(job.id, 'spotify', {
    canContinue: async () => true,
    recordOutcome: async () => undefined,
  })
  expect(await getJob(job.id)).toMatchObject({ status: 'succeeded' })
  expect(
    fakeFetch.mock.calls.map(
      ([request]) =>
        new URL(request instanceof Request ? request.url : request).pathname,
    ),
  ).toContain('/v1/albums/' + saved.id)
  expect(
    fakeFetch.mock.calls.map(
      ([request]) =>
        new URL(request instanceof Request ? request.url : request).pathname,
    ),
  ).not.toContain('/v1/search')
})

it.each([false, true])(
  'uses an accepted Core edition address without searching (collection lookup: %s)',
  async (collectionSpotifyLookup) => {
    fakeFetch.mockClear()
    const mediaItemId = 'core-address-only-' + collectionSpotifyLookup
    const saved = { ...spotifyAlbumFixture(), id: spotifyId('K') }
    await fixture.insert(schema.mediaItem).values({
      id: mediaItemId,
      slug: mediaItemId,
      title: 'Album with a Core link',
      mediaType: 'album',
    })
    await fixture.insert(schema.album).values({ mediaItemId })
    await fixture.insert(schema.providerReference).values({
      id: 'core-edition-address-' + collectionSpotifyLookup,
      mediaItemId,
      provider: 'musicbrainz-core',
      referenceType: 'spotify-album',
      externalId: saved.id,
      metadata: { sourceSnapshotId: 'accepted-snapshot', revision: 'fixture' },
    })
    fakeFetch.mockImplementation(async (request) => {
      const path = new URL(request instanceof Request ? request.url : request)
        .pathname
      if (path === '/api/token') return Response.json(spotifyTokenFixture)
      if (path === '/v1/albums/' + saved.id) return Response.json(saved)
      throw new Error('Unexpected provider route')
    })
    const job = await createJob(
      {
        provider: 'spotify',
        scope: { mediaType: 'album', mediaItemIds: [mediaItemId], limit: 1 },
        options: { force: true, collectionSpotifyLookup },
        confirmBroadRun: false,
      },
      owner,
    )
    await processQueuedJobById(job.id, 'spotify', {
      canContinue: async () => true,
      recordOutcome: async () => undefined,
    })
    expect(await getJob(job.id)).toMatchObject({ status: 'succeeded' })
    expect(
      fakeFetch.mock.calls.map(
        ([request]) =>
          new URL(request instanceof Request ? request.url : request).pathname,
      ),
    ).toEqual(['/api/token', '/v1/albums/' + saved.id])
  },
)

it('dispatches collection selections with only an accepted Core address or EAN', async () => {
  fakeFetch.mockClear()
  await fixture.delete(schema.providerRequestState)
  await fixture.delete(schema.providerRequestEvent)
  const collection = 'keyed-only-fixture-collection'
  const core = 'keyed-collection-core'
  const ean = 'keyed-collection-ean'
  const pending = 'keyed-collection-pending'
  const unverified = 'keyed-collection-unverified'
  const native = 'keyed-collection-native'
  const members = [core, ean, pending, unverified, native]
  await fixture.insert(schema.playlist).values({
    id: collection,
    name: 'Keyed fixture collection',
    kind: 'collection',
  })
  await fixture.insert(schema.mediaItem).values(
    members.map((id) => ({
      id,
      slug: id,
      title: 'Edition ' + id,
      mediaType: 'album',
    })),
  )
  await fixture
    .insert(schema.album)
    .values(members.map((mediaItemId) => ({ mediaItemId })))
  await fixture.insert(schema.playlistItem).values(
    members.map((mediaItemId, position) => ({
      playlistId: collection,
      mediaItemId,
      position,
    })),
  )
  const coreAlbum = { ...spotifyAlbumFixture(), id: spotifyId('C') }
  const barcode = '0012345678901'
  const eanAlbum = {
    ...spotifyAlbumFixture(),
    id: spotifyId('E'),
    external_ids: { ean: barcode },
  }
  await fixture.insert(schema.providerReference).values([
    {
      id: 'collection-accepted-core',
      mediaItemId: core,
      provider: 'musicbrainz-core',
      referenceType: 'spotify-album',
      externalId: coreAlbum.id,
      metadata: { sourceSnapshotId: 'accepted-snapshot', revision: 'fixture' },
    },
    {
      id: 'collection-confirmed-ean',
      mediaItemId: ean,
      provider: 'discogs',
      referenceType: 'ean',
      externalId: barcode,
    },
    {
      id: 'collection-pending-core',
      mediaItemId: pending,
      provider: 'musicbrainz-core',
      referenceType: 'spotify-album',
      externalId: spotifyId('P'),
    },
    {
      id: 'collection-unverified-ean',
      mediaItemId: unverified,
      provider: 'discogs',
      referenceType: 'ean',
      externalId: barcode,
      metadata: { verified: false },
    },
    {
      id: 'collection-native-album',
      mediaItemId: native,
      provider: 'spotify',
      referenceType: 'album',
      externalId: spotifyId('N'),
    },
  ])
  fakeFetch.mockImplementation(async (request) => {
    const url = new URL(request instanceof Request ? request.url : request)
    if (url.pathname === '/api/token') return Response.json(spotifyTokenFixture)
    if (url.pathname === '/v1/albums/' + coreAlbum.id)
      return Response.json(coreAlbum)
    if (url.pathname === '/v1/albums/' + eanAlbum.id)
      return Response.json(eanAlbum)
    if (
      url.pathname === '/v1/search' &&
      url.searchParams.get('q') === `upc:${barcode}`
    )
      return Response.json({ albums: { items: [eanAlbum], total: 1 } })
    throw new Error('Unexpected provider route')
  })
  const batchId = randomUUID()
  const input = QueueAlbumCollectionSpotifyJobsSchema.parse({
    query: { libraryScope: 'all' },
    selection: { kind: 'matching', excludedIds: [] },
    expectedCount: 4,
    batchId,
  })
  expect(
    await queueAlbumCollectionSpotifyJobs(collection, input, owner),
  ).toMatchObject({ queued: 2, skipped: 2 })
  const queued = await queuedTargets(batchId)
  expect(queued.map(({ mediaItemId }) => mediaItemId).sort()).toEqual(
    [core, ean].sort(),
  )
  for (const job of queued) {
    await fixture.delete(schema.providerRequestState)
    await processQueuedJobById(job.id, 'spotify', {
      canContinue: async () => true,
      recordOutcome: async () => undefined,
    })
    expect(await getJob(job.id)).toMatchObject({ status: 'succeeded' })
  }
  const queries = fakeFetch.mock.calls
    .map(
      ([request]) =>
        new URL(request instanceof Request ? request.url : request),
    )
    .filter(({ pathname }) => pathname.startsWith('/v1/'))
    .map(
      (url) =>
        url.pathname +
        (url.searchParams.has('q') ? '?' + url.searchParams.get('q') : ''),
    )
  expect(queries.sort()).toEqual(
    [
      '/v1/albums/' + coreAlbum.id,
      '/v1/albums/' + eanAlbum.id,
      `/v1/search?upc:${barcode}`,
    ].sort(),
  )
})

it('reviews a large collection without dispatch, queues only the reviewed outside set and pauses just that batch', async () => {
  const id = 'metadata-collection'
  await fixture
    .insert(schema.playlist)
    .values({ id, kind: 'collection', name: 'Metadata checks' })
  await fixture.execute(sql`
    insert into media_item (id,slug,title,media_type,in_library)
    select 'manual-'||n,'manual-'||n,'Manual '||n,'album',n%5=0 from generate_series(1,3000) n`)
  await fixture.execute(sql`
    insert into album(media_item_id)
    select 'manual-'||n from generate_series(1,3000) n`)
  await fixture.execute(sql`
    insert into playlist_item(playlist_id,media_item_id,position,admits_to_library)
    select ${id},'manual-'||n,n,n%5=0 from generate_series(1,3000) n`)
  await fixture.execute(sql`
    insert into media_credit(media_item_id,artist_id,role,billing_order)
    select 'manual-'||n,${artist},'artist',0 from generate_series(1,3000) n`)
  const input = AlbumCollectionMetadataInputSchema.parse({
    query: { libraryScope: 'all' },
    selection: { kind: 'matching', excludedIds: ['manual-2'] },
    providers: ['spotify', 'serply'],
    limit: '25',
  })
  const before = await fixture.$count(schema.scrapeJob)
  const preview = await previewAlbumCollectionMetadata(id, input)
  expect(preview).toMatchObject({
    total: 2999,
    outsideCount: 2399,
    jobCount: 25,
    albumCount: 25,
    paidCount: 0,
  })
  expect(
    preview.items
      .filter((item) => item.queued.length)
      .slice(0, 4)
      .map((item) => item.position),
  ).toEqual([1, 3, 4, 6])
  expect(await fixture.$count(schema.scrapeJob)).toBe(before)
  expect(
    (await previewAlbumCollectionMetadata(id, { ...input, limit: '100' }))
      .jobCount,
  ).toBe(100)
  expect(
    (await previewAlbumCollectionMetadata(id, { ...input, limit: 'all' }))
      .jobCount,
  ).toBe(2399)
  const request = {
    ...input,
    batchId: randomUUID(),
    token: preview.token,
    confirmBroadRun: true,
  }
  await expect(
    queueAlbumCollectionMetadata(
      id,
      { ...request, confirmBroadRun: false },
      owner,
    ),
  ).rejects.toMatchObject({ response: { statusCode: 422 } })
  await fixture
    .update(schema.mediaItem)
    .set({ inLibrary: true })
    .where(eq(schema.mediaItem.id, 'manual-1'))
  await expect(
    queueAlbumCollectionMetadata(id, request, owner),
  ).rejects.toMatchObject({ response: { statusCode: 409 } })
  expect(await fixture.$count(schema.scrapeJob)).toBe(before)
  const second = await previewAlbumCollectionMetadata(id, input)
  const approved = { ...request, token: second.token }
  const receipt = await queueAlbumCollectionMetadata(id, approved, owner)
  expect(receipt.queued).toBe(25)
  expect(await queueAlbumCollectionMetadata(id, approved, owner)).toEqual(
    receipt,
  )
  expect(await fixture.$count(schema.scrapeJob)).toBe(before + 25)
  const rows = await fixture
    .select({ id: schema.scrapeJob.id, scope: schema.scrapeJob.scope })
    .from(schema.scrapeJob)
    .where(sql`${schema.scrapeJob.options}->>'batchId' = ${receipt.batchId}`)
  expect(rows.map((row) => row.scope.mediaItemIds)).toEqual(
    expect.arrayContaining(
      second.items
        .filter((item) => item.queued.length)
        .map((item) => [item.id]),
    ),
  )
  const first = rows[0]
  if (!first) throw new Error('Expected an album lookup')
  const selection = AlbumCollectionMetadataInputSchema.parse({
    ...input,
    selection: {
      kind: 'explicit',
      ids: ['manual-105', 'manual-106', 'outside-collection', 'manual-3'],
    },
    limit: 'all',
  })
  const selected = await previewAlbumCollectionMetadata(id, selection)
  expect(
    selected.items.filter((item) => item.queued.length).map((item) => item.id),
  ).toEqual(['manual-106'])
  const other = await queueAlbumCollectionMetadata(
    id,
    {
      ...selection,
      token: selected.token,
      batchId: randomUUID(),
      confirmBroadRun: false,
    },
    owner,
  )
  const [otherJob] = await fixture
    .select({ id: schema.scrapeJob.id })
    .from(schema.scrapeJob)
    .where(sql`${schema.scrapeJob.options}->>'batchId' = ${other.batchId}`)
  if (!otherJob) throw new Error('Expected another batch')
  await pauseCollectionMetadata(id, { batchId: other.batchId, paused: true })
  expect(await albumCollectionActivity(id)).toMatchObject({
    batchId: other.batchId,
    paused: true,
  })
  expect(
    await listCloudQueuedJobIds('spotify', [], 5, [otherJob.id, first.id]),
  ).toEqual([first.id])
  const calls = fakeFetch.mock.calls.length
  await processQueuedJobById(otherJob.id, 'spotify', {
    canContinue: async () => true,
    recordOutcome: async () => undefined,
  })
  expect(fakeFetch.mock.calls).toHaveLength(calls)
  await pauseCollectionMetadata('fixture-collection', {
    batchId: other.batchId,
    paused: false,
  })
  expect((await albumCollectionActivity(id)).paused).toBe(true)
  await pauseCollectionMetadata(id, { batchId: other.batchId, paused: false })
  expect(await listCloudQueuedJobIds('spotify', [], 5, [otherJob.id])).toEqual([
    otherJob.id,
  ])
  const missing = await getAlbumCollection(
    id,
    AlbumCollectionQuerySchema.parse({
      libraryScope: 'outside',
      metadataStatus: 'missing',
      metadataProvider: 'spotify',
      includeSources: 'false',
      size: 1,
    }),
  )
  expect(missing.items.totalCount).toBe(2399)
})
