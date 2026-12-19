import '@hono/zod-openapi'
import { randomUUID } from 'node:crypto'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import pg from 'pg'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { JobPageSchema, JobSchema } from '@repo/schemas/job'
import { ItemAppearancePageSchema } from '@repo/schemas/appearances'
import {
  SoundchartsPlacementPageSchema,
  SoundchartsPlaylistSchema,
  SoundchartsSnapshotEntriesSchema,
} from '@repo/schemas/soundcharts'
import app from '@/app'
import { processQueuedJobById } from '@/services/jobs'
import { queueDuePublicPlaylistSyncs } from '@/services/soundcharts'
import { readPublicSpotifyImportMarker } from '@/services/spotify-public-playlist-import'
import { env } from '@/env'
import * as schema from '@/schemas/db'
import { persistSoundchartsSeed } from '@/services/soundcharts-catalogue'
import { observeSoundchartsPlaylists } from '@/services/soundcharts-playlists'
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
let statements = 0
const fixture = drizzle(pool, {
  schema,
  logger: { logQuery: () => void statements++ },
})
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
  const appleId = randomUUID()
  const appleOffsets: number[] = []
  let appleTotal = 225
  let mixed = false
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
      expect(url.searchParams.get('type')).toBe('curators_listeners')
      const sortBy = url.searchParams.get('sortBy')
      expect(url.searchParams.get('limit')).toBe('100')
      expect(['subscriberCount', 'entryDate']).toContain(sortBy)
      expect(url.searchParams.get('sortOrder')).toBe(
        sortBy === 'entryDate' ? 'asc' : 'desc',
      )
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
    if (url.pathname.endsWith('/' + appleId + '/tracks/latest')) {
      const offset = Number(url.searchParams.get('offset') ?? 0)
      appleOffsets.push(offset)
      const playlist = {
        ...publicList,
        ...metadata,
        platform: 'apple-music',
        identifier: 'pl.synthetic',
        uuid: appleId,
        latestTrackCount: appleTotal,
      }
      return Response.json({
        related: { playlist, date: '2026-03-01T00:00:00Z' },
        items: Array.from(
          { length: Math.min(100, appleTotal - offset) },
          (_, index) => ({
            position: offset + index + 1,
            song: { uuid: recording, name: 'Fixture recording' },
            entryDate: new Date(
              Date.UTC(
                2025,
                0,
                appleTotal - offset - index + (mixed && index === 2 ? 5 : 0),
              ),
            ).toISOString(),
          }),
        ),
        page: {
          offset,
          total: appleTotal,
          limit: 100,
          next: offset + 100 < appleTotal ? 'next' : null,
        },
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
                { position: 1, song, entryDate: '2025-12-31T00:00:00Z' },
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
        limit: 21,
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
  const alternateRoute = route + '&sortBy=entryDate&sortOrder=asc'
  expect(
    await read(alternateRoute, SoundchartsPlacementPageSchema),
  ).toMatchObject({
    items: [],
    stale: true,
    job: null,
  })
  const alternate = await read(
    alternateRoute,
    SoundchartsPlacementPageSchema,
    'POST',
  )
  expect(alternate.job?.status).toBe('succeeded')
  expect(alternate.job?.jobId).not.toBe(first.jobId)
  expect(
    await read(alternateRoute, SoundchartsPlacementPageSchema, 'POST'),
  ).toEqual(alternate)
  expect(await read(route, SoundchartsPlacementPageSchema)).toEqual(placements)
  const page = '/soundcharts/playlists/' + found.playlistId + '/snapshot'
  const withSeed = page + '?seedTrackId=' + seed
  const requestsBeforeOpen = fetchMock.mock.calls.length
  const initial = await read(withSeed, SoundchartsPlaylistSchema)
  expect(initial).toMatchObject({
    selectedProvider: 'groundsocial',
    configured: false,
    snapshot: null,
  })
  expect(initial.providers).toContainEqual({
    provider: 'soundcharts',
    unavailableReason: null,
  })
  expect((await request(withSeed, 'POST')).status).toBe(422)
  expect(fetchMock).toHaveBeenCalledTimes(requestsBeforeOpen)

  const [apple] = await fixture.transaction((tx) =>
    observeSoundchartsPlaylists(
      tx,
      [
        {
          providerPlaylistId: appleId,
          platform: 'apple-music',
          platformPlaylistId: 'pl.synthetic',
          storefront: 'AU',
          name: 'Fixture Apple Music playlist',
          curator: null,
          artworkUrl: null,
          sourceUrl: null,
        },
      ],
      {
        provider: 'soundcharts',
        occurrenceKey: 'fixture-apple-playlist',
        operation: 'discover',
      },
    ),
  )
  if (!apple) throw new Error('Missing Apple Music fixture playlist')
  const applePage = '/soundcharts/playlists/' + apple.playlistId + '/snapshot'
  const applePlaylist = await read(applePage, SoundchartsPlaylistSchema)
  expect(applePlaylist).toMatchObject({
    configured: true,
    snapshot: null,
    source: { platform: 'apple-music' },
  })
  expect(applePlaylist.selectedProvider).toBeUndefined()
  expect(
    (await request(applePage + '?provider=groundsocial', 'POST')).status,
  ).toBe(422)
  expect(fetchMock).toHaveBeenCalledTimes(requestsBeforeOpen)

  const full = await read(
    withSeed + '&provider=soundcharts',
    SoundchartsPlaylistSchema,
    'POST',
  )
  expect(full.selectedProvider).toBe('soundcharts')
  const job = full.job
  if (!job) throw new Error('Fixture snapshot job missing')
  expect(job.status).toBe('succeeded')
  expect(full.snapshot?.seedPositions).toEqual([1, 3])
  expect(full.snapshot?.entries[0]?.dateAdded).toBe('2025-12-31T00:00:00.000Z')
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
  expect(cataloguePaths).toHaveLength(6)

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
  expect(cataloguePaths).toHaveLength(6)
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
  const duringRefresh = await read(
    '/tracks/' + seed + '/appearances',
    ItemAppearancePageSchema,
  )
  const sharedRefresh = await read(
    editionRoute + '&refresh=true',
    SoundchartsPlacementPageSchema,
    'POST',
  ).finally(releasePlacement.resolve)
  const refreshed = await refresh
  expect(duringRefresh.activePlaylistLookups).toEqual([
    { platform: 'spotify', offset: 0 },
  ])
  expect(
    (await read('/tracks/' + seed + '/appearances', ItemAppearancePageSchema))
      .activePlaylistLookups,
  ).toEqual([])
  expect(sharedRefresh.job?.status).toBe('running')
  expect(sharedRefresh.job?.jobId).toBe(refreshed.job?.jobId)
  expect(refreshed.job?.status).toBe('succeeded')
  expect(await read(editionRoute, SoundchartsPlacementPageSchema)).toEqual(
    refreshed,
  )
  expect(cataloguePaths).toHaveLength(7)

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

  expect(applePlaylist.syncSettings).toEqual({
    mode: 'new',
    schedule: 'off',
    limit: 100,
  })
  const appleRead = (action: string) =>
    read(applePage + '?action=' + action, SoundchartsPlaylistSchema, 'POST')
  expect(
    (await request(applePage + '?action=load&limit=150', 'POST')).status,
  ).toBe(422)
  const preview = await appleRead('load&limit=100')
  expect(preview.snapshot).toMatchObject({
    complete: false,
    limited: true,
    loaded: 100,
    total: 225,
  })
  expect((await appleRead('load&limit=100')).snapshot).toEqual(preview.snapshot)
  expect(appleOffsets).toEqual([0])
  const continued = await appleRead('more')
  expect(continued.snapshot).toMatchObject({
    complete: false,
    loaded: 200,
    total: 225,
  })
  expect(continued.snapshot?.entries[0]?.responseJobId).toBe(preview.job?.jobId)
  expect(appleOffsets).toEqual([0, 100])
  const future = Date.now() + 2 * 3600 * 1000
  expect(await queueDuePublicPlaylistSyncs(future)).toBe(false)
  const settings =
    '/soundcharts/playlists/' + apple.playlistId + '/sync-settings'
  expect(
    (
      await request(settings, 'PUT', {
        mode: 'new',
        schedule: '1h',
        limit: 200,
      })
    ).status,
  ).toBe(200)
  expect(await queueDuePublicPlaylistSyncs(Date.now())).toBe(false)
  appleTotal++
  expect(await queueDuePublicPlaylistSyncs(future)).toBe(true)
  const synced = await read(applePage, SoundchartsPlaylistSchema)
  expect(synced.snapshot).toMatchObject({
    complete: false,
    loaded: 201,
    total: 226,
    canResume: false,
  })
  expect(appleOffsets).toEqual([0, 100, 0])
  const retainedPage = await read(
    applePage + '?version=' + synced.snapshot?.jobId + '&offset=100',
    SoundchartsPlaylistSchema,
  )
  expect(retainedPage.snapshot?.entries[0]).toMatchObject({
    position: 101,
    responseJobId: preview.job?.jobId,
  })
  mixed = true
  const paused = await appleRead('sync')
  expect(paused.snapshot?.pauseReason).toMatch(/newest first/)
  expect(paused.snapshot?.loaded).toBe(201)
  expect(paused.snapshot?.entries[2]?.dateAdded).toEqual(
    synced.snapshot?.entries[2]?.dateAdded,
  )
  expect(await queueDuePublicPlaylistSyncs(future)).toBe(false)
  expect(appleOffsets).toEqual([0, 100, 0, 0])
  mixed = false
  expect((await appleRead('full')).snapshot).toMatchObject({
    complete: true,
    loaded: 226,
  })
  expect(appleOffsets).toEqual([0, 100, 0, 0, 0, 100, 200])
  expect(
    (
      await request(settings, 'PUT', {
        mode: 'full',
        schedule: 'off',
        limit: null,
      })
    ).status,
  ).toBe(200)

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

  const native = 'c'.repeat(22)
  const listingKey = 'fixture-social-key'
  expect(
    (
      await request('/providers/social-fetch/secrets', 'PATCH', {
        values: { apiKey: listingKey },
      })
    ).status,
  ).toBe(200)
  const calls: string[] = []
  let failAtEnd = false
  fetchMock.mockImplementation(async (input) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    expect(url.origin).toBe('https://api.socialfetch.dev')
    expect(url.searchParams.get('playlistId')).toBe(publicList.identifier)
    const cursor = url.searchParams.get('cursor')
    calls.push(cursor ?? 'first')
    if (cursor && failAtEnd)
      return Response.json(
        { error: { code: 'target_private' } },
        { status: 403 },
      )
    return Response.json({
      data: {
        lookupStatus: 'found',
        playlist: {
          playlistId: publicList.identifier,
          itemCount: 3,
          owner: 'private-fixture',
        },
        items: [
          {
            type: 'track',
            id: native,
            title: 'Listing edition',
            artists: [{ displayName: 'Fixture artist' }],
            playable: true,
          },
          ...(cursor ? [] : [null]),
        ],
        page: {
          hasMore: !cursor,
          nextCursor: cursor ? null : '2',
          offset: cursor ? 2 : 0,
        },
      },
      meta: { creditsCharged: 1 },
    })
  })
  const selected = await read(
    withSeed + '&provider=social-fetch&action=select',
    SoundchartsPlaylistSchema,
    'POST',
  )
  expect(selected.selectedProvider).toBe('social-fetch')
  expect(selected.job).toBeNull()
  expect(calls).toEqual([])
  const loading = await read(
    withSeed + '&provider=social-fetch',
    SoundchartsPlaylistSchema,
    'POST',
  )
  expect(loading.snapshot?.provider).toBe('soundcharts')
  expect(loading.job?.status).toBe('queued')
  const listing = loading.job
  if (!listing) throw new Error('Missing playlist listing job')
  const run = () =>
    processQueuedJobById(listing.jobId, 'social-fetch', {
      canContinue: async () => true,
      recordOutcome: async () => {},
    })
  await run()
  const progress = await read(withSeed, SoundchartsPlaylistSchema)
  expect(progress.job?.status, progress.job?.errorMessage ?? 'first page').toBe(
    'queued',
  )
  expect(progress.snapshot).toMatchObject({
    provider: 'social-fetch',
    loaded: 2,
    complete: false,
    total: 3,
  })
  expect(progress.snapshot?.entries[0]?.spotifyId).toBe(native)
  expect(progress.snapshot?.entries[1]?.unavailableReason).toBeTruthy()
  expect(
    (await read(withSeed, SoundchartsPlaylistSchema, 'POST')).job?.jobId,
  ).toBe(listing.jobId)
  await run()
  const loaded = await read(withSeed, SoundchartsPlaylistSchema)
  expect(loaded.job?.status, loaded.job?.errorMessage ?? 'second page').toBe(
    'succeeded',
  )
  expect(loaded.snapshot).toMatchObject({
    provider: 'social-fetch',
    loaded: 3,
    complete: true,
    total: 3,
  })
  expect(loaded.snapshot?.entries.map((row) => row.spotifyId)).toEqual([
    native,
    null,
    native,
  ])
  expect(loaded.snapshot?.entries[0]?.track?.inLibrary).toBe(false)
  expect(loaded.source).toMatchObject(metadata)
  expect(loaded.source.metadataReceipt).toEqual(saved.source.metadataReceipt)
  expect(loaded.snapshot?.entries[0]?.key).not.toBe(
    loaded.snapshot?.entries[2]?.key,
  )
  expect(loaded.snapshot?.entries[0]?.responseId).not.toBe(
    loaded.snapshot?.entries[2]?.responseId,
  )
  const continuation = page + '/entries?version=' + listing.jobId + '&offset=2'
  const beforeFull = statements
  const fullPage = await read(
    withSeed + '&version=' + listing.jobId + '&offset=2',
    SoundchartsPlaylistSchema,
  )
  const fullPageStatements = statements - beforeFull
  const beforeContinuation = statements
  const entryPage = await read(continuation, SoundchartsSnapshotEntriesSchema)
  const continuationStatements = statements - beforeContinuation
  expect(continuationStatements).toBeLessThan(fullPageStatements)
  expect(entryPage).toEqual({
    provider: fullPage.snapshot?.provider,
    jobId: fullPage.snapshot?.jobId,
    nextOffset: fullPage.snapshot?.nextOffset,
    entries: fullPage.snapshot?.entries,
  })
  expect(entryPage.entries).toEqual(loaded.snapshot?.entries.slice(2))
  expect((await request(page + '/entries?offset=2')).status).toBe(422)
  expect((await request(page + '/entries?version=missing')).status).toBe(404)
  for (const row of loaded.snapshot?.entries ?? []) {
    if (!row.responseId) throw new Error('Missing listing evidence')
    const evidence = JSON.stringify(
      (await getJobProviderResponse(listing.jobId, row.responseId)).body,
    )
    expect(evidence).toContain(native)
    expect(evidence).not.toContain(listingKey)
    expect(evidence).not.toContain('private-fixture')
  }
  const callsBeforeCachedSwitch = fetchMock.mock.calls.length
  const switched = await read(
    withSeed + '&provider=soundcharts',
    SoundchartsPlaylistSchema,
    'POST',
  )
  expect(switched.selectedProvider).toBe('soundcharts')
  expect(switched.snapshot).toEqual(saved.snapshot)
  const beforeSwitchedContinuation = statements
  expect(await read(continuation, SoundchartsSnapshotEntriesSchema)).toEqual(
    entryPage,
  )
  expect(statements - beforeSwitchedContinuation).toBe(continuationStatements)
  expect(fetchMock.mock.calls).toHaveLength(callsBeforeCachedSwitch)
  expect(
    (
      await read(
        withSeed + '&provider=social-fetch',
        SoundchartsPlaylistSchema,
        'POST',
      )
    ).snapshot,
  ).toEqual(loaded.snapshot)
  expect(calls).toEqual(['first', '2'])
  const dispatch = async (id: string) =>
    processQueuedJobById(id, 'social-fetch', {
      canContinue: async () => true,
      recordOutcome: async () => {},
    })
  const concurrent = await Promise.all(
    [1, 2].map(() =>
      read(withSeed + '&refresh=true', SoundchartsPlaylistSchema, 'POST'),
    ),
  )
  const jobId = concurrent[0]?.job?.jobId
  if (!jobId) throw new Error('Missing fixture refresh job')
  expect(concurrent[1]?.job?.jobId).toBe(jobId)
  await dispatch(jobId)
  expect((await read(withSeed, SoundchartsPlaylistSchema)).snapshot).toEqual(
    loaded.snapshot,
  )
  await read(
    withSeed + '&provider=soundcharts',
    SoundchartsPlaylistSchema,
    'POST',
  )
  await dispatch(jobId)
  expect((await read('/scrape/jobs/' + jobId, JobSchema)).status).toBe(
    'cancelled',
  )
  expect(calls).toEqual(['first', '2', 'first'])
  const refreshNative = await read(
    withSeed + '&provider=social-fetch&refresh=true',
    SoundchartsPlaylistSchema,
    'POST',
  )
  if (!refreshNative.job) throw new Error('Missing fixture recovery job')
  await dispatch(refreshNative.job.jobId)
  failAtEnd = true
  await dispatch(refreshNative.job.jobId)
  const failed = await read(withSeed, SoundchartsPlaylistSchema)
  expect(failed.job?.status).toBe('failed')
  expect(failed.snapshot).toEqual(loaded.snapshot)
  expect(failed.selectedProvider).toBe('social-fetch')
  expect(calls).toEqual(['first', '2', 'first', 'first', '2'])
})

it('continues a Groundsocial preview, detects additions in one request and preserves the old list on an unsafe check', async () => {
  const identifier = 'k'.repeat(22)
  const [found] = await fixture.transaction((tx) =>
    observeSoundchartsPlaylists(
      tx,
      [
        {
          providerPlaylistId: randomUUID(),
          platform: 'spotify',
          platformPlaylistId: identifier,
          name: 'Cursor fixture',
          storefront: null,
          curator: null,
          artworkUrl: null,
          sourceUrl: null,
        },
      ],
      {
        provider: 'soundcharts',
        occurrenceKey: 'cursor-fixture',
        operation: 'discover',
      },
    ),
  )
  if (!found) throw new Error('Missing cursor fixture')
  expect(
    (
      await request('/providers/groundsocial/secrets', 'PATCH', {
        values: { apiKey: 'fixture-key' },
      })
    ).status,
  ).toBe(200)
  const path = '/soundcharts/playlists/' + found.playlistId + '/snapshot'
  const offsets: number[] = []
  let total = 230
  fetchMock.mockImplementation(async (input) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    expect(url.origin).toBe('https://api.groundsocial.dev')
    const offset = Number(url.searchParams.get('after') ?? 0)
    offsets.push(offset)
    return Response.json({
      playlist: { id: identifier, snapshot_id: 'fixture-' + total },
      tracks: {
        offset,
        total,
        items: Array.from(
          { length: Math.min(100, total - offset) },
          (_, i) => ({
            added_at: new Date(
              Date.UTC(2025, 0, total - offset - i),
            ).toISOString(),
            track: {
              type: 'track',
              id: 'g'.repeat(22),
              name: 'Repeated recording',
              artists: [{ name: 'Test artist' }],
            },
          }),
        ),
      },
      next_cursor: offset + 100 < total ? String(offset + 100) : null,
    })
  })
  const run = async (action: string, pages = 1) => {
    const queued = await read(
      path + '?action=' + action,
      SoundchartsPlaylistSchema,
      'POST',
    )
    if (!queued.job) throw new Error('Missing listing job')
    for (let n = 0; n < pages; n++)
      await processQueuedJobById(queued.job.jobId, 'groundsocial', {
        canContinue: async () => true,
        recordOutcome: async () => {},
      })
    const result = await read(path, SoundchartsPlaylistSchema)
    expect(result.job?.status, result.job?.errorMessage ?? action).toBe(
      'succeeded',
    )
    return result.snapshot
  }
  const first = await run('load&limit=100')
  expect(first).toMatchObject({ loaded: 100, limited: true })
  expect(await run('more')).toMatchObject({ loaded: 200, limited: true })
  total++
  const synced = await run('sync')
  expect(synced).toMatchObject({ loaded: 201, total, canResume: false })
  expect(offsets).toEqual([0, 100, 0])
  const entriesPath = path + '/entries?offset=100&version='
  const tail = await read(
    entriesPath + synced?.jobId,
    SoundchartsSnapshotEntriesSchema,
  )
  expect(tail.entries[0]?.responseJobId).toBe(first?.jobId)
  total += 120
  const paused = await run('sync')
  expect(paused?.pauseReason).toMatch(/not reached/)
  expect(paused?.entries[0]?.dateAdded).toBe(synced?.entries[0]?.dateAdded)
  expect(
    await read(entriesPath + synced?.jobId, SoundchartsSnapshotEntriesSchema),
  ).toEqual(tail)
  expect(
    await readPublicSpotifyImportMarker(found.playlistId, 'groundsocial'),
  ).toBeNull()
  expect((await request(path + '?action=sync', 'POST')).status).toBe(422)
  expect(await run('full', 4)).toMatchObject({ complete: true, loaded: total })
  expect(offsets).toEqual([0, 100, 0, 0, 0, 100, 200, 300])
  expect(
    await readPublicSpotifyImportMarker(found.playlistId, 'groundsocial'),
  ).toMatchObject({ total })
})
