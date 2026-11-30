import { randomUUID } from 'node:crypto'
import { and, asc, eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import pg from 'pg'
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest'
import {
  AlbumCollectionBrowseQuerySchema,
  AlbumCollectionQuerySchema,
} from '@repo/schemas/album-collections'
import {
  FilmCollectionBrowseQuerySchema,
  FilmCollectionQuerySchema,
} from '@repo/schemas/film-collections'
import { env } from '@/env'
import * as schema from '@/schemas/db'
import {
  albumCollectionScanProviders,
  queueAlbumCollectionScan,
  queueDiscogsListImport,
} from '@/services/album-collection-scan'
import {
  getAlbumCollection,
  getFilmCollection,
  listAlbumCollectionBrowsePage,
  listFilmCollectionBrowsePage,
} from '@/services/collections'
import { processQueuedJobById, retryJob } from '@/services/jobs'
import {
  getJobProviderResponse,
  listJobProviderResponses,
} from '@/services/provider-response-history'

const database = `discogs_list_import_${randomUUID().replaceAll('-', '')}`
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

vi.mock('@/lib/db', () => ({
  get db() {
    return fixture
  },
}))

const fakeFetch = vi.fn<typeof fetch>(async () => {
  throw new Error('Unexpected upstream request')
})
const provider = 'discogs'
const query = AlbumCollectionQuerySchema.parse({ libraryScope: 'library' })

beforeAll(async () => {
  vi.stubEnv('DISCOGS_TOKEN', 'synthetic-discogs-token')
  vi.stubGlobal('fetch', fakeFetch)
  await admin.connect()
  await admin.query(`create database ${database}`)
  created = true
  await migrate(fixture, { migrationsFolder: './drizzle' })
})

afterEach(() => {
  fakeFetch.mockReset()
})

afterAll(async () => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  await pool.end()
  if (created) await admin.query(`drop database ${database}`)
  await admin.end()
})

function apiUrl(id: number) {
  return `https://api.discogs.com/lists/${id}`
}

function webUrl(id: number, slug = 'Example-List') {
  return `https://www.discogs.com/lists/${slug}/${id}`
}

function replyWithList(id: number, payload: unknown) {
  fakeFetch.mockImplementationOnce(async (input) => {
    expect(String(input instanceof Request ? input.url : input)).toBe(
      apiUrl(id),
    )
    return Response.json(payload)
  })
}

async function seedAlbum(
  id: string,
  title: string,
  referenceType: 'master' | 'release',
  externalId: string,
  metadata?: (typeof schema.providerReference.$inferInsert)['metadata'],
) {
  await fixture.insert(schema.mediaItem).values({
    id,
    title,
    slug: id,
    mediaType: 'album',
    inLibrary: true,
  })
  await fixture.insert(schema.album).values({ mediaItemId: id })
  await fixture.insert(schema.providerReference).values({
    id: `${id}-discogs`,
    mediaItemId: id,
    provider,
    referenceType,
    externalId,
    metadata,
  })
}

function playlist(id: string) {
  return fixture.query.playlist.findFirst({ where: eq(schema.playlist.id, id) })
}

async function catalogCounts() {
  return {
    albums: await fixture.$count(schema.album),
    media: await fixture.$count(schema.mediaItem),
    tracks: await fixture.$count(schema.libraryTrack),
    refs: await fixture.$count(schema.providerReference),
  }
}

async function run(jobId: string) {
  await processQueuedJobById(jobId, provider, {
    canContinue: async () => true,
    recordOutcome: async () => {},
  })
  return fixture.query.scrapeJob.findFirst({
    where: eq(schema.scrapeJob.id, jobId),
  })
}

async function response(jobId: string, listId: number) {
  const page = await listJobProviderResponses(jobId, { page: 1, size: 10 })
  expect(page.totalCount).toBe(1)
  const [item] = page.items
  if (!item) throw new Error('Expected a stored list response')
  const receipt = await getJobProviderResponse(jobId, item.id)
  expect(receipt).toMatchObject({
    jobId,
    provider,
    phase: 'task',
    method: 'GET',
    requestUrl: apiUrl(listId),
    status: 200,
    bodyState: 'captured',
  })
  if (receipt.body?.state !== 'captured')
    throw new Error('Expected readable list evidence')
  return {
    id: receipt.id,
    body: receipt.body,
    data: JSON.parse(receipt.body.text),
  }
}

async function expectEmptyAlbumCollection(id: string, name: string) {
  const detail = await getAlbumCollection(id, query)
  expect(detail).toMatchObject({
    id,
    name,
    inLibrary: true,
    albumCount: 0,
    items: { items: [], totalCount: 0 },
  })
  const albumBrowse = await listAlbumCollectionBrowsePage(
    AlbumCollectionBrowseQuerySchema.parse({
      q: name,
      libraryScope: 'library',
    }),
  )
  expect(albumBrowse.items).toMatchObject([{ id, name, albumCount: 0 }])
  const filmBrowse = await listFilmCollectionBrowsePage(
    FilmCollectionBrowseQuerySchema.parse({ q: name, libraryScope: 'all' }),
  )
  expect(filmBrowse.items).toEqual([])
  await expect(
    getFilmCollection(id, FilmCollectionQuerySchema.parse({})),
  ).rejects.toMatchObject({ response: { statusCode: 404 } })
}

it('imports a public list, keeps source positions and evidence, and rescans the same collection', async () => {
  const listId = 742
  const uri = webUrl(listId)
  const name = 'Example List'
  await seedAlbum('master-album', 'Stored Master Title', 'master', '101')
  await seedAlbum('release-album', 'Stored Edition Title', 'release', '101')
  await seedAlbum(
    'ambiguous-album-a',
    'Same Artist - Shared Title',
    'master',
    '303',
  )
  await seedAlbum('ambiguous-album-b', 'Shared Title', 'master', '303')
  await seedAlbum('unrelated-title', 'Missing Record', 'master', '777')
  const original = await catalogCounts()
  const items = [
    {
      type: 'master',
      id: 101,
      display_title: 'Example Artist - Original Master',
    },
    { type: 'artist', id: 5, display_title: 'Example Artist' },
    { type: 'master', id: 303, display_title: 'Same Artist - Shared Title' },
    {
      type: 'release',
      id: 101,
      display_title: 'Example Artist - Original Edition',
    },
    { type: 'master', id: 101, display_title: 'Duplicate' },
    {
      type: 'release',
      id: 999,
      display_title: 'Uncredited Artist - Missing Record',
    },
  ]
  replyWithList(listId, {
    id: listId,
    name,
    uri,
    public: true,
    description: 'Example account notes',
    user: { id: 77, username: 'synthetic-owner' },
    items: items.map((item) => ({
      ...item,
      comment: 'Example private comment',
    })),
  })

  const queued = await queueDiscogsListImport(uri, null)
  expect(fakeFetch).not.toHaveBeenCalled()
  expect(await playlist(queued.collectionId)).toBeUndefined()
  expect(await run(queued.jobId)).toMatchObject({
    status: 'succeeded',
    options: {
      collectionId: queued.collectionId,
      externalId: String(listId),
      collectionScan: {
        status: 'complete',
        groups: 4,
        matchedLibrary: 2,
        newShadow: 0,
        needsReview: 2,
      },
    },
  })
  expect(fakeFetch).toHaveBeenCalledOnce()
  expect(await playlist(queued.collectionId)).toMatchObject({
    id: queued.collectionId,
    name,
    catalogProvider: provider,
    catalogExternalId: String(listId),
    addedToLibrary: true,
  })

  const detail = await getAlbumCollection(queued.collectionId, query)
  expect(
    detail.items.items.map(({ id, position, title }) => ({
      id,
      position,
      title,
    })),
  ).toEqual([
    { id: 'master-album', position: 1, title: 'Stored Master Title' },
    { id: 'release-album', position: 4, title: 'Stored Edition Title' },
  ])
  expect(detail.sourceLinks).toContainEqual({
    provider,
    providerLabel: 'Discogs',
    name,
    url: uri,
  })
  const saved = await response(queued.jobId, listId)
  expect(saved.body.redacted).toBe(true)
  expect(saved.data).toEqual({ id: listId, name, uri, public: true, items })
  const evidence = await fixture.query.catalogObservation.findMany({
    where: and(
      eq(schema.catalogObservation.jobId, queued.jobId),
      eq(schema.catalogObservation.relationshipRole, 'collection-member'),
    ),
    orderBy: asc(schema.catalogObservation.position),
  })
  expect(evidence).toMatchObject([
    {
      mediaItemId: 'master-album',
      position: 1,
      responseId: saved.id,
      details: { sourceItem: 'master:101' },
    },
    {
      mediaItemId: 'release-album',
      position: 4,
      responseId: saved.id,
      details: { sourceItem: 'release:101' },
    },
  ])
  expect(await catalogCounts()).toEqual(original)

  expect(await albumCollectionScanProviders(queued.collectionId)).toEqual({
    providers: [{ id: provider, label: 'Discogs' }],
  })
  const newName = 'Example List Revised'
  const newUri = webUrl(listId, 'Example-List-Revised')
  replyWithList(listId, {
    id: listId,
    name: newName,
    uri: newUri,
    public: true,
    items: items.slice(-1),
  })
  const scan = await queueAlbumCollectionScan(
    queued.collectionId,
    provider,
    null,
  )
  expect(fakeFetch).toHaveBeenCalledOnce()
  expect(await run(scan.jobId)).toMatchObject({
    status: 'succeeded',
    options: {
      collectionScan: {
        groups: 1,
        matchedLibrary: 0,
        newShadow: 0,
        needsReview: 1,
      },
    },
  })
  expect(fakeFetch).toHaveBeenCalledTimes(2)
  const refreshed = await response(scan.jobId, listId)
  expect(refreshed.id).not.toBe(saved.id)
  expect(
    await fixture.$count(
      schema.playlist,
      eq(schema.playlist.catalogExternalId, String(listId)),
    ),
  ).toBe(1)
  await expectEmptyAlbumCollection(queued.collectionId, newName)
  expect(
    (await getAlbumCollection(queued.collectionId, query)).sourceLinks,
  ).toContainEqual({
    provider,
    providerLabel: 'Discogs',
    name: newName,
    url: newUri,
  })
  expect(await catalogCounts()).toEqual(original)
})

it('rejects a different URL host before a job or provider request exists', async () => {
  const before = await fixture.$count(schema.scrapeJob)
  await expect(
    queueDiscogsListImport(
      'https://www.discogs.com.example.test/lists/Example-List/745',
      null,
    ),
  ).rejects.toMatchObject({ response: { statusCode: 422 } })
  expect(await fixture.$count(schema.scrapeJob)).toBe(before)
  expect(fakeFetch).not.toHaveBeenCalled()
})

it('uses a fresh searched release after rejecting an override and gives an active override priority', async () => {
  const searched = 'album-with-rejected-discogs-override'
  const manual = 'album-with-active-discogs-override'
  await seedAlbum(searched, 'Example Searched Album', 'release', '20', {
    discogsSearchMatch: true,
  })
  await seedAlbum(manual, 'Example Manual Album', 'release', '30', {
    discogsSearchMatch: true,
  })
  await fixture.insert(schema.providerReferenceOverride).values(
    [
      {
        mediaItemId: searched,
        externalId: '20',
        createdAt: new Date('2020-01-01'),
      },
      {
        mediaItemId: searched,
        externalId: '10',
        createdAt: new Date('2020-02-01'),
      },
      {
        mediaItemId: manual,
        externalId: '40',
        createdAt: new Date('2020-02-01'),
      },
    ].map((entry) => ({
      ...entry,
      id: `${entry.mediaItemId}-${entry.externalId}`,
      provider,
      referenceType: 'release',
    })),
  )
  await fixture.insert(schema.mediaOverride).values({
    id: 'rejected-discogs-release-10',
    mediaItemId: searched,
    field: 'albumMatchRejection',
    value: {
      provider,
      sourceProvider: provider,
      snapshotId: 'example-discogs-snapshot',
      referenceType: 'release',
      identifier: '10',
    },
  })

  const listId = 746
  replyWithList(listId, {
    id: listId,
    name: 'Example Override List',
    public: true,
    items: [10, 20, 30, 40].map((id) => ({
      type: 'release',
      id,
      display_title: `Example Release ${id}`,
    })),
  })
  const queued = await queueDiscogsListImport(webUrl(listId), null)
  expect(await run(queued.jobId)).toMatchObject({
    status: 'succeeded',
    options: {
      collectionScan: { groups: 4, matchedLibrary: 2, needsReview: 2 },
    },
  })
  const collection = await getAlbumCollection(queued.collectionId, query)
  expect(
    collection.items.items.map(({ id, position }) => ({ id, position })),
  ).toEqual([
    { id: searched, position: 2 },
    { id: manual, position: 4 },
  ])
  expect(fakeFetch).toHaveBeenCalledOnce()
})

it('leaves no collection for invalid lists and retries a corrected response', async () => {
  const privateId = 743
  replyWithList(privateId, {
    id: privateId,
    name: 'Example Private List',
    public: false,
    items: [],
    user: { username: 'synthetic-owner' },
  })
  const privateList = await queueDiscogsListImport(webUrl(privateId), null)
  expect(await run(privateList.jobId)).toMatchObject({ status: 'failed' })
  expect(await playlist(privateList.collectionId)).toBeUndefined()
  expect((await response(privateList.jobId, privateId)).data).toEqual({
    id: privateId,
    public: false,
  })

  const listId = 744
  const name = 'Example Recovered List'
  replyWithList(listId, {
    id: listId,
    name,
    public: true,
    items: [{ type: 'release', id: 'broken', display_title: 'Missing Record' }],
  })
  const malformed = await queueDiscogsListImport(webUrl(listId), null)
  expect(await run(malformed.jobId)).toMatchObject({ status: 'failed' })
  expect(await playlist(malformed.collectionId)).toBeUndefined()
  expect((await response(malformed.jobId, listId)).data).toEqual({
    id: listId,
    name,
    public: true,
    items: [{ type: 'release', display_title: 'Missing Record' }],
  })

  replyWithList(listId, {
    id: listId,
    name,
    public: true,
    uri: webUrl(listId, 'Example-Recovered-List'),
    items: [],
  })
  const retry = await retryJob(malformed.jobId, null, false)
  expect(retry).toMatchObject({
    status: 'queued',
    options: { retryOf: malformed.jobId },
  })
  expect(await run(retry.id)).toMatchObject({
    status: 'succeeded',
    options: { collectionScan: { groups: 0, matchedLibrary: 0, newShadow: 0 } },
  })
  expect(fakeFetch).toHaveBeenCalledTimes(3)
  await expectEmptyAlbumCollection(malformed.collectionId, name)
})
