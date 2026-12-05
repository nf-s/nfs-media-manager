import '@hono/zod-openapi'
import { randomUUID } from 'node:crypto'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import pg from 'pg'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { JobSchema } from '@repo/schemas/job'
import {
  SoundchartsPlacementPageSchema,
  SoundchartsPlaylistSchema,
} from '@repo/schemas/soundcharts'
import app from '@/app'
import { env } from '@/env'
import * as schema from '@/schemas/db'
import { processQueuedJobById } from '@/services/jobs'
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

async function run(id: string) {
  await processQueuedJobById(id, 'soundcharts', {
    canContinue: async () => true,
    recordOutcome: async () => {},
  })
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
    if (url.pathname.includes('/playlist/current/'))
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
    if (url.pathname.endsWith('/' + publicList.uuid + '/tracks/latest')) {
      const song = {
        uuid: recording,
        name: 'Fixture recording',
        creditName: 'Fixture artist',
      }
      return Response.json({
        related: { playlist: publicList, date: '2026-01-02T00:00:00Z' },
        items: [
          { position: 1, song },
          { position: 2, song: { name: 'Source text only' } },
          { position: 3, song },
        ],
        page: { offset: 0, total: partial ? 4 : 3, next: null },
      })
    }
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
        limit: 12,
      })
    ).status,
  ).toBe(200)
  expect((await read(route, SoundchartsPlacementPageSchema)).configured).toBe(
    true,
  )
  expect(fetchMock).not.toHaveBeenCalled()

  const [first, concurrent] = await Promise.all([
    read(route, JobSchema, 'POST'),
    read(route, JobSchema, 'POST'),
  ])
  expect(concurrent.id).toBe(first.id)
  await run(first.id)
  const placements = await read(route, SoundchartsPlacementPageSchema)
  expect(placements.job?.status).toBe('succeeded')
  const found = placements.items[0]
  if (!found) throw new Error('Fixture placement missing')
  expect(found.position).toBe(6)
  expect((await read(route, JobSchema, 'POST')).id).toBe(first.id)
  const page = '/soundcharts/playlists/' + found.playlistId + '/snapshot'
  const withSeed = page + '?seedTrackId=' + seed
  expect((await read(withSeed, SoundchartsPlaylistSchema)).snapshot).toBeNull()
  const job = await read(page, JobSchema, 'POST')
  await run(job.id)
  const full = await read(withSeed, SoundchartsPlaylistSchema)
  expect(full.snapshot?.seedPositions).toEqual([1, 3])
  expect(
    full.snapshot?.entries.map((entry) => entry.track?.id ?? null),
  ).toEqual([seed, null, seed])
  expect(full.placement?.position).toBe(6)
  expect(full.stale).toBe(false)
  expect((await read(page, JobSchema, 'POST')).id).toBe(job.id)
  const evidence = await listJobProviderResponses(first.id, {
    page: 1,
    size: 10,
  })
  expect(evidence.totalCount).toBe(2)
  const responses = await Promise.all(
    evidence.items.map((item) => getJobProviderResponse(first.id, item.id)),
  )
  expect(JSON.stringify(responses)).toContain(publicList.uuid)
  for (const value of [...Object.values(pair), token, '/oauth/token'])
    expect(JSON.stringify(responses)).not.toContain(value)
  if (!full.snapshot) throw new Error('Fixture snapshot missing')
  expect(
    JSON.stringify(
      (await getJobProviderResponse(job.id, full.snapshot.responseId)).body,
    ),
  ).toContain('Source text only')
  expect(cataloguePaths).toHaveLength(3)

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
    jobId: first.id,
    observedAt: new Date(),
    responseId: found.responseId,
  })
  const editionRoute = route.replace(seed, edition)
  const shared = await read(editionRoute, SoundchartsPlacementPageSchema)
  expect(shared.items).toEqual(placements.items)
  expect(shared.job?.jobId).toBe(first.id)
  expect((await read(editionRoute, JobSchema, 'POST')).id).toBe(first.id)
  const editionList = await read(
    page + '?seedTrackId=' + edition,
    SoundchartsPlaylistSchema,
  )
  expect(editionList.placement).toEqual(full.placement)
  expect(editionList.snapshot?.seedPositions).toEqual([1, 3])
  expect(cataloguePaths).toHaveLength(3)
  const [refresh, sharedRefresh] = await Promise.all([
    read(route + '&refresh=true', JobSchema, 'POST'),
    read(editionRoute + '&refresh=true', JobSchema, 'POST'),
  ])
  expect(sharedRefresh.id).toBe(refresh.id)
  expect(
    (await read(editionRoute, SoundchartsPlacementPageSchema)).job?.jobId,
  ).toBe(refresh.id)
  await run(refresh.id)
  expect(cataloguePaths).toHaveLength(4)

  partial = true
  const failed = await read(page + '?refresh=true', JobSchema, 'POST')
  await run(failed.id)
  const retained = await read(withSeed, SoundchartsPlaylistSchema)
  expect(retained.job?.status).toBe('failed')
  expect(retained.snapshot).toEqual(full.snapshot)
  partial = false
  const recovery = await read(page + '?refresh=true', JobSchema, 'POST')
  await run(recovery.id)
  expect((await read(withSeed, SoundchartsPlaylistSchema)).job?.status).toBe(
    'succeeded',
  )
})
