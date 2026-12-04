import { randomUUID } from 'node:crypto'
import { and, asc, eq, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import pg from 'pg'
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest'
import {
  AlbumCollectionProviderPageSchema,
  type MediaProviderPlugin,
} from '@repo/media-plugin-sdk'
import { env } from '@/env'
import * as schema from '@/schemas/db'
import { queueAlbumCollectionScan } from '@/services/album-collection-scan'
import { bulkCancelJobs, processQueuedJobById, retryJob } from '@/services/jobs'

const database = `collection_scan_${randomUUID().replaceAll('-', '')}`
const connection = {
  host: env.DATABASE_HOST,
  port: env.DATABASE_PORT,
  user: env.DATABASE_USER,
  password: env.DATABASE_PASSWORD,
}
const admin = new pg.Client({ ...connection, database: env.DATABASE_NAME })
const pool = new pg.Pool({ ...connection, database })
const fixture = drizzle(pool, { schema })
const provider = 'fixture-collection-source'
const fetched: number[] = []
const groupIds = ['one', 'two', 'three', 'four', 'five']
const realNow = Date.now.bind(Date)
let elapsed = 0
let pauseAfterPage = 0
let manifestChanged = false
let includeManifest = true
let memberIds = groupIds
let interruptedPage = 0
let invalidSecondPage: 'identity' | 'schema' | undefined
let failPublication = false
let created = false

const plugin: MediaProviderPlugin = {
  manifest: {
    id: provider,
    displayName: 'Fixture source',
    description: '',
    mediaTypes: ['album'],
    secrets: [],
    rateLimit: { maxConcurrent: 1, minTimeMs: 0 },
  },
  async fetchAlbumCollectionPage({ page, externalId, request }) {
    if (page === interruptedPage) throw new Error('Fixture scan interruption')
    const response = await request(`https://example.test/${externalId}/${page}`)
    const result = AlbumCollectionProviderPageSchema.parse(
      await response.json(),
    )
    if (page === pauseAfterPage) elapsed += 9 * 60 * 1000
    return result
  },
}

vi.mock('@/lib/db', () => ({
  get db() {
    return fixture
  },
}))
vi.mock('@/plugins/registry', async (original) => ({
  ...(await original<typeof import('@/plugins/registry')>()),
  getScrapePlugin: async () => plugin,
  listLoadedScrapePlugins: async () => [plugin],
}))
vi.mock('@/services/album-collection-publish', async (original) => {
  const actual =
    await original<typeof import('@/services/album-collection-publish')>()
  return {
    ...actual,
    async publishAlbumCollectionScan(
      ...args: Parameters<typeof actual.publishAlbumCollectionScan>
    ) {
      if (failPublication) throw new Error('Fixture publication interruption')
      return actual.publishAlbumCollectionScan(...args)
    },
  }
})

beforeAll(async () => {
  await admin.connect()
  await admin.query(`create database ${database}`)
  created = true
  await migrate(fixture, { migrationsFolder: './drizzle' })
  vi.stubGlobal('fetch', async (input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : input)
    expect(url.origin).toBe('https://example.test')
    const [, externalId, rawPage] = url.pathname.split('/')
    const page = Number(rawPage)
    fetched.push(page)
    const ids = manifestChanged ? [...memberIds].reverse() : memberIds
    const groupId = ids[page - 1]
    expect(groupId).toBeDefined()
    return Response.json({
      name: 'Fixture collection',
      externalId:
        page === 2 && invalidSecondPage === 'identity'
          ? 'different'
          : externalId,
      referenceType: 'release',
      page,
      pages: ids.length,
      totalGroups: ids.length,
      groupIds: page === 1 && includeManifest ? ids : undefined,
      groups:
        page === 2 && invalidSecondPage === 'schema'
          ? null
          : [
              {
                externalId: groupId,
                title: `Fixture release ${groupId}`,
                artists: ['Fixture artist'],
                torrents: [
                  { externalId: `${groupId}-edition`, media: 'Vinyl' },
                ],
              },
            ],
    })
  })
})

// Keep the clock monotonic across tests because the request gate persists times.
afterEach(() => {
  vi.restoreAllMocks()
  pauseAfterPage = 0
  manifestChanged = false
  includeManifest = true
  memberIds = groupIds
  interruptedPage = 0
  invalidSecondPage = undefined
  failPublication = false
  fetched.length = 0
})

afterAll(async () => {
  vi.unstubAllGlobals()
  await pool.end()
  if (created) await admin.query(`drop database ${database}`)
  await admin.end()
})

async function queue(collectionId: string) {
  vi.spyOn(Date, 'now').mockImplementation(() => realNow() + elapsed)
  await fixture.insert(schema.playlist).values({
    id: collectionId,
    name: 'Fixture collection',
    kind: 'collection',
    catalogProvider: provider,
    catalogExternalId: collectionId,
  })
  const { jobId } = await queueAlbumCollectionScan(collectionId, provider, null)
  return jobId
}

async function run(jobId: string, pauseAfter = 0) {
  pauseAfterPage = pauseAfter
  await processQueuedJobById(jobId, provider, {
    canContinue: async () => true,
    recordOutcome: async () => {},
  })
  return fixture.query.scrapeJob.findFirst({
    where: eq(schema.scrapeJob.id, jobId),
  })
}

async function continuation(jobId: string) {
  const next = await fixture.query.scrapeJob.findFirst({
    where: and(
      eq(schema.scrapeJob.status, 'queued'),
      sql`${schema.scrapeJob.options}->>'continues' = ${jobId}`,
    ),
  })
  if (!next) throw new Error('Expected a queued continuation')
  return next
}

async function staged(scanId: string) {
  const receipts = await stagedReceipts(scanId)
  return receipts.map(({ page }) => ({ page }))
}

function stagedReceipts(scanId: string) {
  return fixture
    .select({
      page: schema.albumCollectionScanPage.page,
      responseId: schema.albumCollectionScanPage.responseId,
      jobId: schema.providerResponse.jobId,
    })
    .from(schema.albumCollectionScanPage)
    .innerJoin(
      schema.providerResponse,
      eq(schema.providerResponse.id, schema.albumCollectionScanPage.responseId),
    )
    .where(eq(schema.albumCollectionScanPage.scanId, scanId))
    .orderBy(asc(schema.albumCollectionScanPage.page))
}

it('retries only missing pages and retains receipts when group IDs are present', async () => {
  const first = await queue('fixture-partial-retry')
  interruptedPage = 3
  expect(await run(first)).toMatchObject({ status: 'failed' })
  const saved = await stagedReceipts(first)
  expect(saved).toEqual([
    { page: 1, jobId: first, responseId: expect.any(String) },
    { page: 2, jobId: first, responseId: expect.any(String) },
  ])

  interruptedPage = 0
  const retry = await retryJob(first, null, false)
  expect(await run(retry.id)).toMatchObject({
    status: 'succeeded',
    options: {
      collectionScan: { status: 'complete', pages: 5 },
      scanId: first,
    },
  })
  expect(fetched).toEqual([1, 2, 3, 4, 5])
  expect(
    await fixture.query.scrapeJobLog.findMany({
      where: eq(schema.scrapeJobLog.jobId, retry.id),
      columns: { message: true },
    }),
  ).toContainEqual({ message: 'Reused 2 saved collection pages.' })
  expect(await stagedReceipts(first)).toEqual([
    ...saved,
    ...[3, 4, 5].map((page) => ({
      page,
      jobId: retry.id,
      responseId: expect.any(String),
    })),
  ])
})

it('reads partial scans without a manifest live from page one', async () => {
  const collectionId = 'fixture-unversioned-partial-retry'
  includeManifest = false
  const first = await queue(collectionId)
  interruptedPage = 3
  expect(await run(first)).toMatchObject({ status: 'failed' })
  const saved = await stagedReceipts(first)
  expect(saved).toHaveLength(2)

  memberIds = ['replacement', ...groupIds.slice(1)]
  const restart = await retryJob(first, null, false)
  interruptedPage = 1
  expect(await run(restart.id)).toMatchObject({
    status: 'failed',
    options: { scanId: restart.id },
  })
  expect(
    await fixture.query.scrapeJobLog.findMany({
      where: eq(schema.scrapeJobLog.jobId, restart.id),
      columns: { message: true },
    }),
  ).toContainEqual({
    message:
      'Started a fresh scan because the saved pages have no membership manifest or pinned revision.',
  })

  interruptedPage = 0
  const retry = await retryJob(restart.id, null, false)
  expect(await run(retry.id)).toMatchObject({
    status: 'succeeded',
    options: {
      collectionScan: { status: 'complete', pages: 5 },
      scanId: restart.id,
    },
  })
  expect(fetched).toEqual([1, 2, 1, 2, 3, 4, 5])
  expect(await stagedReceipts(first)).toEqual(saved)
  const firstFreshPage = await fixture.query.albumCollectionScanPage.findFirst({
    where: and(
      eq(schema.albumCollectionScanPage.scanId, restart.id),
      eq(schema.albumCollectionScanPage.page, 1),
    ),
  })
  expect(firstFreshPage?.payload.groups[0]?.externalId).toBe('replacement')
})

it.each([false, true])(
  'recovers a page-one receipt saved before staging (manifest %s)',
  async (hasManifest) => {
    includeManifest = hasManifest
    const first = await queue('fixture-unstaged-receipt-' + hasManifest)
    interruptedPage = 2
    expect(await run(first)).toMatchObject({ status: 'failed' })
    // Model interruption between storing the HTTP receipt and committing page one.
    await fixture
      .delete(schema.albumCollectionScanPage)
      .where(eq(schema.albumCollectionScanPage.scanId, first))
    if (!hasManifest) memberIds = ['replacement', ...groupIds.slice(1)]
    interruptedPage = 0
    const retry = await retryJob(first, null, false)
    expect(await run(retry.id)).toMatchObject({ status: 'succeeded' })
    expect(fetched).toEqual(hasManifest ? [1, 2, 3, 4, 5] : [1, 1, 2, 3, 4, 5])
    const page = await fixture.query.albumCollectionScanPage.findFirst({
      where: and(
        eq(schema.albumCollectionScanPage.scanId, first),
        eq(schema.albumCollectionScanPage.page, 1),
      ),
    })
    expect(page?.payload.groups[0]?.externalId).toBe(memberIds[0])
  },
)

it('publishes a completely staged scan on retry without requesting the provider', async () => {
  includeManifest = false
  const first = await queue('fixture-complete-retry')
  failPublication = true
  expect(await run(first)).toMatchObject({ status: 'failed' })
  const saved = await stagedReceipts(first)
  expect(saved).toHaveLength(5)
  expect(fetched).toEqual([1, 2, 3, 4, 5])

  failPublication = false
  const retry = await retryJob(first, null, false)
  expect(await run(retry.id)).toMatchObject({
    status: 'succeeded',
    options: {
      collectionScan: { status: 'complete', pages: 5 },
      scanId: first,
    },
  })
  expect(fetched).toEqual([1, 2, 3, 4, 5])
  expect(await stagedReceipts(first)).toEqual(saved)
  expect(
    await fixture.query.providerResponse.findMany({
      where: eq(schema.providerResponse.jobId, retry.id),
    }),
  ).toEqual([])
})

it('rejects a conflicting page without staging it and refetches it on retry', async () => {
  const collectionId = 'fixture-retry-changed-collection'
  const first = await queue(collectionId)
  interruptedPage = 4
  expect(await run(first)).toMatchObject({ status: 'failed' })

  interruptedPage = 0
  manifestChanged = true
  const retry = await retryJob(first, null, false)
  expect(await run(retry.id)).toMatchObject({
    status: 'failed',
    options: { invalidCollectionFromOrdinal: 1 },
  })
  expect(fetched).toEqual([1, 2, 3, 4])
  expect(await staged(first)).toEqual([{ page: 1 }, { page: 2 }, { page: 3 }])
  const logs = await fixture.query.scrapeJobLog.findMany({
    where: eq(schema.scrapeJobLog.jobId, retry.id),
  })
  expect(logs.map(({ message }) => message)).toContain(
    'Error: Duplicate or out-of-order collection group.',
  )
  expect(
    await fixture.query.playlistItem.findMany({
      where: eq(schema.playlistItem.playlistId, collectionId),
    }),
  ).toEqual([])

  manifestChanged = false
  const recovered = await retryJob(retry.id, null, false)
  expect(await run(recovered.id)).toMatchObject({
    status: 'succeeded',
    options: {
      collectionScan: { status: 'complete', pages: 5 },
      scanId: first,
    },
  })
  expect(fetched).toEqual([1, 2, 3, 4, 4, 5])
})

it.each<'identity' | 'schema'>(['identity', 'schema'])(
  'refetches an invalid page after a %s error',
  async (kind) => {
    const first = await queue(`fixture-invalid-page-${kind}`)
    invalidSecondPage = kind
    expect(await run(first)).toMatchObject({
      status: 'failed',
      options: { invalidCollectionFromOrdinal: 2 },
    })
    expect(await staged(first)).toEqual([{ page: 1 }])

    invalidSecondPage = undefined
    const retry = await retryJob(first, null, false)
    expect(await run(retry.id)).toMatchObject({
      status: 'succeeded',
      options: { collectionScan: { status: 'complete', pages: 5 } },
    })
    expect(fetched).toEqual([1, 2, 2, 3, 4, 5])
  },
)

it('keeps the valid prefix of a legacy checkpoint and refetches its invalid tail', async () => {
  const first = await queue('fixture-legacy-invalid-tail')
  invalidSecondPage = 'identity'
  expect(await run(first)).toMatchObject({ status: 'failed' })
  const pageOne = await fixture.query.albumCollectionScanPage.findFirst({
    where: eq(schema.albumCollectionScanPage.scanId, first),
  })
  const badReceipt = await fixture.query.providerResponse.findFirst({
    where: and(
      eq(schema.providerResponse.jobId, first),
      eq(schema.providerResponse.ordinal, 2),
    ),
  })
  if (!pageOne || !badReceipt) throw new Error('Missing legacy fixture')
  await fixture.insert(schema.albumCollectionScanPage).values({
    scanId: first,
    page: 2,
    responseId: badReceipt.id,
    payload: { ...pageOne.payload, page: 2 },
  })
  await fixture
    .update(schema.scrapeJob)
    .set({
      options: sql`${schema.scrapeJob.options} - 'invalidCollectionFromOrdinal'`,
    })
    .where(eq(schema.scrapeJob.id, first))

  invalidSecondPage = undefined
  const retry = await retryJob(first, null, false)
  expect(await run(retry.id)).toMatchObject({
    status: 'succeeded',
    options: {
      collectionScan: { status: 'complete', pages: 5 },
      scanId: first,
    },
  })
  expect(fetched).toEqual([1, 2, 2, 3, 4, 5])
  expect(await stagedReceipts(first)).toEqual([
    { page: 1, jobId: first, responseId: pageOne.responseId },
    ...[2, 3, 4, 5].map((page) => ({
      page,
      jobId: retry.id,
      responseId: expect.any(String),
    })),
  ])
  expect(
    await fixture.query.providerResponse.findFirst({
      where: eq(schema.providerResponse.id, badReceipt.id),
      columns: { id: true },
    }),
  ).toEqual({ id: badReceipt.id })
})

it('continues through successive jobs and publishes all pages under the original scan', async () => {
  const first = await queue('fixture-continued-collection')
  expect(await run(first, 2)).toMatchObject({
    status: 'succeeded',
    options: { scanId: first, progress: { pagesRead: 2 } },
  })
  expect(await staged(first)).toEqual([{ page: 1 }, { page: 2 }])

  // PostgreSQL JSONB returns a different key order from the provider schema.
  const queued = await continuation(first)
  expect(queued.options.scanId).toBe(first)
  await bulkCancelJobs({ jobIds: [queued.id], confirmRunning: false }, null)
  expect(
    await fixture.query.scrapeJob.findFirst({
      where: eq(schema.scrapeJob.id, queued.id),
    }),
  ).toMatchObject({ status: 'cancelled', options: { scanId: first } })
  const retry = await retryJob(queued.id, null, false)
  expect(retry).toMatchObject({ status: 'queued', options: { scanId: first } })
  const second = retry.id
  expect(await run(second, 3)).toMatchObject({
    status: 'succeeded',
    options: { scanId: first, progress: { pagesRead: 3 } },
  })
  const { id: third } = await continuation(second)
  expect(await run(third)).toMatchObject({
    status: 'succeeded',
    options: {
      scanId: first,
      collectionScan: { status: 'complete', pages: 5 },
    },
  })
  expect(fetched).toEqual([1, 2, 3, 1, 4, 5])
  expect(await staged(first)).toEqual(
    groupIds.map((_, index) => ({ page: index + 1 })),
  )
  expect(await staged(second)).toEqual([])
  expect(await staged(third)).toEqual([])
  expect(
    await fixture.query.playlistItem.findMany({
      where: eq(schema.playlistItem.playlistId, 'fixture-continued-collection'),
    }),
  ).toHaveLength(5)
})

it('stops the continuation when page one changes and retains the staged checkpoint', async () => {
  const first = await queue('fixture-changed-collection')
  expect(await run(first, 2)).toMatchObject({ status: 'succeeded' })
  const { id: second } = await continuation(first)
  manifestChanged = true
  expect(await run(second)).toMatchObject({ status: 'failed' })
  const logs = await fixture.query.scrapeJobLog.findMany({
    where: eq(schema.scrapeJobLog.jobId, second),
  })
  expect(logs.map(({ message }) => message)).toContain(
    'Error: Collection membership or page one changed before the scan could continue.',
  )
  expect(fetched).toEqual([1, 2, 1])
  expect(await staged(first)).toEqual([{ page: 1 }, { page: 2 }])
  expect(
    await fixture.query.playlistItem.findMany({
      where: eq(schema.playlistItem.playlistId, 'fixture-changed-collection'),
    }),
  ).toEqual([])
})
