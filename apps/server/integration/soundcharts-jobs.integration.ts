import '@hono/zod-openapi'
import { randomUUID } from 'node:crypto'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import pg from 'pg'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { JobPageSchema, JobSchema } from '@repo/schemas/job'
import {
  SoundchartsPlacementPageSchema,
  SoundchartsPlaylistSchema,
} from '@repo/schemas/soundcharts'
import app from '@/app'
import { env } from '@/env'
import * as schema from '@/schemas/db'
import { persistSoundchartsSeed } from '@/services/soundcharts-catalogue'
import {
  getJobProviderResponse,
  listJobProviderResponses,
} from '@/services/provider-response-history'

const database = 'soundcharts_jobs_' + randomUUID().replaceAll('-', '')
const connection = {
  host: env.DATABASE_HOST,
  port: env.DATABASE_PORT,
  user: env.DATABASE_USER,
  password: env.DATABASE_PASSWORD,
}
const admin = new pg.Client({ ...connection, database: env.DATABASE_NAME })
const pool = new pg.Pool({ ...connection, database })
const fixture = drizzle(pool, { schema })
const owner = 'fixture-owner'
const seed = 'fixture-track'
const spotifyId = 'a'.repeat(22)
const recording = randomUUID()
const publicList = {
  uuid: randomUUID(),
  name: 'Fixture playlist',
  identifier: 'b'.repeat(22),
  platform: 'spotify',
  latestTrackCount: 9,
  latestSubscriberCount: 0,
}
const metadata = {
  description: 'Fixture playlist description',
  genres: ['House'],
}
const route = '/soundcharts/tracks/' + seed + '/placements?platform=spotify'
const fetchMock = vi.fn<typeof fetch>()
let created = false

vi.mock('@/env', async (original) => {
  const actual = await original<typeof import('@/env')>()
  return {
    env: {
      ...actual.env,
      SCRAPING_ENABLED: true,
      MEDIA_PLUGIN_PATHS: [],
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
        return headers.get('cookie') === 'fixture-session=owner'
          ? {
              user: { id: owner, email: 'owner@example.test' },
              session: { userId: owner },
            }
          : null
      },
    },
  },
}))

function request(path: string, method = 'GET', body?: unknown) {
  return app.request('/api/v1' + path, {
    method,
    headers: {
      cookie: 'fixture-session=owner',
      origin: env.TRUSTED_ORIGINS[0] ?? env.APP_URL,
      'content-type': 'application/json',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
}

async function read<T extends z.ZodType>(
  path: string,
  shape: T,
  method = 'GET',
) {
  const response = await request(path, method)
  expect(response.status).toBe(200)
  return z.object({ data: shape }).parse(await response.json()).data
}

beforeAll(async () => {
  await admin.connect()
  await admin.query('create database ' + database)
  created = true
  await migrate(fixture, { migrationsFolder: './drizzle' })
  await fixture
    .insert(schema.user)
    .values({ id: owner, name: 'Fixture owner', email: 'owner@example.test' })
  await fixture.insert(schema.mediaItem).values({
    id: seed,
    slug: seed,
    title: 'Fixture recording',
    mediaType: 'track',
    inLibrary: true,
  })
  await fixture
    .insert(schema.libraryTrack)
    .values({ mediaItemId: seed, spotifyTrackId: spotifyId })
  vi.stubGlobal('fetch', fetchMock)
})
afterAll(async () => {
  vi.unstubAllGlobals()
  await pool.end()
  if (created) await admin.query('drop database ' + database)
  await admin.end()
})

it('opens one playlist, retains its evidence and complete order, and serves it again without spending a request', async () => {
  const token = 'fixture-temporary-bearer'
  const pair = {
    clientId: 'fixture-soundcharts-client',
    clientSecret: 'fixture-soundcharts-secret',
  }
  let partial = false
  let rateLimited = false
  let waitForPlacement: (() => Promise<void>) | undefined
  const cataloguePaths: string[] = []
  fetchMock.mockImplementation(async (input) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    if (url.href === 'https://account.soundcharts.com/oauth/token')
      return Response.json({
        access_token: token,
        expires_in: 3600,
        token_type: 'bearer',
      })
    expect(url.origin).toBe('https://customer.api.soundcharts.com')
    cataloguePaths.push(url.pathname)
    if (url.pathname.endsWith('/by-platform/spotify/' + spotifyId))
      return Response.json({
        object: { uuid: recording, name: 'Fixture recording' },
      })
    if (url.pathname.includes('/playlist/current/')) {
      await waitForPlacement?.()
      return Response.json({
        related: { uuid: recording },
        items: [
          {
            position: 6,
            playlist: publicList,
            positionDate: '2026-01-01T00:00:00Z',
          },
        ],
        page: { offset: 0, limit: 20, total: 1, next: null },
      })
    }
    if (url.pathname.endsWith('/' + publicList.uuid + '/tracks/latest')) {
      const offset = Number(url.searchParams.get('offset') ?? 0)
      if (rateLimited && offset !== 0)
        return Response.json(
          { message: 'Fixture rate limit' },
          { status: 429, headers: { 'Retry-After': '60' } },
        )
      const song = {
        uuid: recording,
        name: 'Fixture recording',
        creditName: 'Fixture artist',
      }
      return Response.json({
        related: { playlist: publicList, date: '2026-01-02T00:00:00Z' },
        items:
          offset === 0
            ? [
                { position: 1, song },
                { position: 2, song: { name: 'Source text only' } },
              ]
            : [{ position: 3, song }],
        page: {
          offset,
          limit: 2,
          total: partial && offset !== 0 ? 4 : 3,
          next: offset === 0 ? 'https://example.test/next' : null,
        },
      })
    }
    if (url.pathname === `/api/v2.8/playlist/${publicList.uuid}`)
      return Response.json({ object: { ...publicList, ...metadata } })
    throw new Error('Unexpected catalogue request')
  })

  expect((await app.request('/api/v1' + route)).status).toBe(401)
  expect((await read(route, SoundchartsPlacementPageSchema)).configured).toBe(
    false,
  )
  expect(
    (await request('/providers/soundcharts/secrets', 'PATCH', { values: pair }))
      .status,
  ).toBe(200)
  const masked = await (await request('/providers/soundcharts/secrets')).text()
  for (const value of Object.values(pair)) expect(masked).not.toContain(value)
  expect(
    (
      await request('/providers/soundcharts/budget', 'PATCH', {
        period: 'day',
        limit: 13,
      })
    ).status,
  ).toBe(200)
  expect((await read(route, SoundchartsPlacementPageSchema)).configured).toBe(
    true,
  )
  expect(fetchMock).not.toHaveBeenCalled()

  const placements = await read(route, SoundchartsPlacementPageSchema, 'POST')
  const first = placements.job
  if (!first) throw new Error('Fixture placement job missing')
  expect(placements.job?.status).toBe('succeeded')
  const found = placements.items[0]
  if (!found) throw new Error('Fixture placement missing')
  expect(found.position).toBe(6)
  expect(found.subscriberCount).toBe(0)
  expect(await read(route, SoundchartsPlacementPageSchema, 'POST')).toEqual(
    placements,
  )
  const page = '/soundcharts/playlists/' + found.playlistId + '/snapshot'
  const withSeed = page + '?seedTrackId=' + seed
  expect((await read(withSeed, SoundchartsPlaylistSchema)).snapshot).toBeNull()
  const full = await read(withSeed, SoundchartsPlaylistSchema, 'POST')
  const job = full.job
  if (!job) throw new Error('Fixture snapshot job missing')
  expect(job.status).toBe('succeeded')
  expect(full.snapshot?.seedPositions).toEqual([1, 3])
  expect(
    full.snapshot?.entries.map((entry) => entry.track?.id ?? null),
  ).toEqual([seed, null, seed])
  expect(full.placement?.position).toBe(6)
  expect(full.source).toMatchObject({ ...metadata, subscriberCount: 0 })
  expect(full.stale).toBe(false)
  expect(await read(withSeed, SoundchartsPlaylistSchema, 'POST')).toEqual(full)
  const listed = await read('/scrape/jobs?provider=soundcharts', JobPageSchema)
  for (const [jobId, title] of [
    [first.jobId, 'Fixture recording'],
    [job.jobId, publicList.name],
  ]) {
    expect(listed.items.find((item) => item.id === jobId)?.subject?.title).toBe(
      title,
    )
    expect(
      (await read(`/scrape/jobs/${jobId}`, JobSchema)).subject?.title,
    ).toBe(title)
  }
  const evidence = await listJobProviderResponses(first.jobId, {
    page: 1,
    size: 10,
  })
  expect(evidence.totalCount).toBe(2)
  const responses = await Promise.all(
    evidence.items.map((item) => getJobProviderResponse(first.jobId, item.id)),
  )
  expect(JSON.stringify(responses)).toContain(publicList.uuid)
  for (const value of [...Object.values(pair), token, '/oauth/token'])
    expect(JSON.stringify(responses)).not.toContain(value)
  if (!full.snapshot) throw new Error('Fixture snapshot missing')
  expect(
    JSON.stringify(
      (await getJobProviderResponse(job.jobId, full.snapshot.responseId)).body,
    ),
  ).toContain('Source text only')
  const snapshotEvidence = await listJobProviderResponses(job.jobId, {
    page: 1,
    size: 10,
  })
  expect(snapshotEvidence.totalCount).toBe(3)
  const metadataReceipt = full.source.metadataReceipt
  if (!metadataReceipt || metadataReceipt.jobId !== job.jobId)
    throw new Error('Fixture playlist metadata response missing')
  expect(
    JSON.stringify(
      (await getJobProviderResponse(job.jobId, metadataReceipt.responseId))
        .body,
    ),
  ).toContain(metadata.description)
  const secondPage = snapshotEvidence.items.find(
    ({ id }) =>
      id !== full.snapshot?.responseId && id !== metadataReceipt.responseId,
  )
  if (!secondPage) throw new Error('Fixture second page response missing')
  const secondPageBody = (
    await getJobProviderResponse(job.jobId, secondPage.id)
  ).body
  if (secondPageBody.state !== 'captured')
    throw new Error('Fixture second page response body missing')
  expect(secondPageBody.text).toContain('"position":3')
  expect(cataloguePaths).toHaveLength(5)

  const edition = 'second-fixture-edition'
  await fixture.insert(schema.mediaItem).values({
    id: edition,
    slug: edition,
    title: 'Another edition',
    mediaType: 'track',
    inLibrary: true,
  })
  await fixture.insert(schema.libraryTrack).values({
    mediaItemId: edition,
    spotifyTrackId: 'd'.repeat(22),
  })
  await persistSoundchartsSeed({
    itemId: edition,
    recordingId: recording,
    jobId: first.jobId,
    observedAt: new Date(),
    responseId: found.responseId,
  })
  const editionRoute = route.replace(seed, edition)
  const shared = await read(editionRoute, SoundchartsPlacementPageSchema)
  expect(shared.items).toEqual(placements.items)
  expect(shared.job?.jobId).toBe(first.jobId)
  expect(
    (await read(editionRoute, SoundchartsPlacementPageSchema, 'POST')).job
      ?.jobId,
  ).toBe(first.jobId)
  const editionList = await read(
    page + '?seedTrackId=' + edition,
    SoundchartsPlaylistSchema,
  )
  expect(editionList.placement).toEqual(full.placement)
  expect(editionList.snapshot?.seedPositions).toEqual([1, 3])
  expect(cataloguePaths).toHaveLength(5)
  const placementStarted = Promise.withResolvers<void>()
  const releasePlacement = Promise.withResolvers<void>()
  waitForPlacement = () => {
    placementStarted.resolve()
    return releasePlacement.promise
  }
  const refresh = read(
    route + '&refresh=true',
    SoundchartsPlacementPageSchema,
    'POST',
  )
  await Promise.race([placementStarted.promise, refresh])
  const sharedRefresh = await read(
    editionRoute + '&refresh=true',
    SoundchartsPlacementPageSchema,
    'POST',
  ).finally(releasePlacement.resolve)
  const refreshed = await refresh
  expect(sharedRefresh.job?.status).toBe('running')
  expect(sharedRefresh.job?.jobId).toBe(refreshed.job?.jobId)
  expect(refreshed.job?.status).toBe('succeeded')
  expect(await read(editionRoute, SoundchartsPlacementPageSchema)).toEqual(
    refreshed,
  )
  expect(cataloguePaths).toHaveLength(6)

  partial = true
  const retained = await read(
    withSeed + '&refresh=true',
    SoundchartsPlaylistSchema,
    'POST',
  )
  expect(retained.job?.status).toBe('failed')
  expect(retained.snapshot).toEqual(full.snapshot)
  partial = false
  const recovery = await read(
    withSeed + '&refresh=true',
    SoundchartsPlaylistSchema,
    'POST',
  )
  expect(recovery.job?.status).toBe('succeeded')

  rateLimited = true
  const limited = await request(withSeed + '&refresh=true', 'POST')
  expect(limited.status).toBe(429)
  expect(await limited.text()).toContain('Soundcharts is rate limited')
  const saved = await read(withSeed, SoundchartsPlaylistSchema)
  expect(saved.snapshot).toEqual(recovery.snapshot)
  expect(saved.job?.status).toBe('failed')
  if (!saved.job) throw new Error('Fixture throttled job missing')
  const throttlingEvidence = await listJobProviderResponses(saved.job.jobId, {
    page: 1,
    size: 10,
  })
  expect(throttlingEvidence.totalCount).toBe(2)
  const throttledResponse = throttlingEvidence.items.find(
    ({ status }) => status === 429,
  )
  if (!throttledResponse)
    throw new Error('Fixture failed page response missing')
  expect(
    JSON.stringify(
      (await getJobProviderResponse(saved.job.jobId, throttledResponse.id))
        .body,
    ),
  ).toContain('Fixture rate limit')
})
