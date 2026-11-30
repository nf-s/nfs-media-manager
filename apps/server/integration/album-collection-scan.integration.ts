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
    const response = await request(`https://example.test/${externalId}/${page}`)
    const result = AlbumCollectionProviderPageSchema.parse(
      await response.json(),
    )
    fetched.push(page)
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
    const ids = manifestChanged ? [...groupIds].reverse() : groupIds
    const groupId = ids[page - 1]
    expect(groupId).toBeDefined()
    return Response.json({
      name: 'Fixture collection',
      externalId,
      referenceType: 'release',
      page,
      pages: ids.length,
      totalGroups: ids.length,
      groupIds: page === 1 ? ids : undefined,
      groups: [
        {
          externalId: groupId,
          title: `Fixture release ${groupId}`,
          artists: ['Fixture artist'],
          torrents: [{ externalId: `${groupId}-edition`, media: 'Vinyl' }],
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

function staged(scanId: string) {
  return fixture
    .select({ page: schema.albumCollectionScanPage.page })
    .from(schema.albumCollectionScanPage)
    .where(eq(schema.albumCollectionScanPage.scanId, scanId))
    .orderBy(asc(schema.albumCollectionScanPage.page))
}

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
  expect(fetched).toEqual([1, 2, 1, 3, 1, 4, 5])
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
