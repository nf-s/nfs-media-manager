import { createHash, randomUUID } from 'node:crypto'
import pg from 'pg'
import { eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { QueueAlbumSelectionSchema } from '@repo/schemas/album-selection'
import { SPOTIFY_TRACK_SEARCH_TASK } from '@repo/schemas/spotify-track-search'
import { env } from '@/env'
import { encryptSecretValue } from '@/lib/crypto'
import { createProviderResponseReplay } from '@/lib/provider-response-history'
import { createCatalogEntryFromPlugin } from '@/lib/provider-catalog'
import {
  spotifyAlbumFixture,
  spotifyTokenFixture,
} from '@/plugins/builtin/__tests__/fixtures/spotify'
import { spotifyPlugin } from '@/plugins/builtin/spotify'
import * as schema from '@/schemas/db'
import { queueAlbumSelection } from '@/services/album-selection'
import {
  bulkCancelJobs,
  getJob,
  listJobs,
  processQueuedJobById,
} from '@/services/jobs'
import { getProviderSafety } from '@/services/provider-requests'
import { readProviderResponseAttempt } from '@/services/provider-response-history'
import * as taskReplay from '@/services/provider-task-replay'
import {
  ProviderTaskReplayStepsSchema,
  replayProviderTask,
} from '@/services/provider-task-replay'
import {
  getSpotifyTrackSearch,
  queueSpotifyTrackSearches,
} from '@/services/spotify-track-search'

const database = `spotify_batches_${randomUUID().replaceAll('-', '')}`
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
const owner = 'fixture-owner'
const artist = { id: 'fixture-artist', name: 'Example Artist' }
let created = false

vi.mock('@/lib/db', () => ({
  get db() {
    return fixture
  },
}))
vi.mock('@/plugins/registry', () => ({
  listProviderCatalog: async () => [
    createCatalogEntryFromPlugin(spotifyPlugin, null),
  ],
  listLoadedScrapePlugins: async () => [spotifyPlugin],
  getScrapePlugin: async (id: string) =>
    id === 'spotify' ? spotifyPlugin : null,
}))

beforeAll(async () => {
  vi.stubGlobal('fetch', request)
  vi.stubEnv('SPOTIFY_CLIENT_ID', 'fixture-client')
  vi.stubEnv('SPOTIFY_CLIENT_SECRET', 'fixture-secret')
  await admin.connect()
  await admin.query(`create database ${database}`)
  created = true
  await migrate(fixture, { migrationsFolder: './drizzle' })
  await fixture.insert(schema.user).values({
    id: owner,
    name: 'Fixture Owner',
    email: 'owner@example.test',
  })
  await fixture.insert(schema.artist).values(artist)
})

beforeEach(async () => {
  await fixture.delete(schema.providerSecret)
})

afterAll(async () => {
  await pool.end()
  if (created) await admin.query(`drop database ${database}`)
  await admin.end()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

const tracks = ['North', 'South'].map((name, index) => ({
  type: 'track',
  id: `catalogtrack000000000${index}`,
  name,
  duration_ms: 174000,
  artists: [{ id: 'catalogartist000000000', name: artist.name }],
  album: { id: `catalogalbum000000000${index}`, name: `Release ${name}` },
}))
const albums = ['East', 'West'].map((name, index) => {
  const album = spotifyAlbumFixture()
  return {
    ...album,
    id: `editionalbum000000000${index}`,
    name,
    external_ids: { upc: `01234567890${index}` },
    tracks: {
      ...album.tracks,
      items: album.tracks.items.map((item) => ({
        ...item,
        id: `editiontrack000000000${index}`,
        name: `Opening ${name}`,
      })),
    },
  }
})

type MediaType = 'track' | 'album'
async function seedItem(
  mediaType: MediaType,
  item: { id: string; name: string },
) {
  const mediaItemId = `fixture-${item.name}`
  await fixture.insert(schema.mediaItem).values({
    id: mediaItemId,
    slug: mediaItemId,
    title: item.name,
    mediaType,
    sourceLabel: 'album',
  })
  if (mediaType === 'track')
    await fixture.insert(schema.libraryTrack).values({ mediaItemId })
  else await fixture.insert(schema.album).values({ mediaItemId })
  await fixture
    .insert(schema.mediaCredit)
    .values({ mediaItemId, artistId: artist.id, role: 'artist' })
  await fixture.insert(schema.providerReference).values({
    id: `reference-${mediaItemId}`,
    mediaItemId,
    provider: 'spotify',
    referenceType: mediaType,
    externalId: item.id,
  })
  return mediaItemId
}

function run(id: string) {
  return processQueuedJobById(id, 'spotify', {
    canContinue: async () => true,
    recordOutcome: async () => undefined,
  })
}

const mediaTypes: MediaType[] = ['track', 'album']
it.each(mediaTypes)(
  'shares a Spotify read across separately dispatched %s jobs and retains each result',
  async (mediaType) => {
    const batchId = randomUUID()
    const catalog = mediaType === 'track' ? tracks : albums
    const mediaItemIds = []
    for (const item of catalog)
      mediaItemIds.push(await seedItem(mediaType, item))

    const endpoint = `https://api.spotify.com/v1/${mediaType}s`
    const calls: URL[] = []
    request.mockImplementation(async (input) => {
      const url = new URL(input instanceof Request ? input.url : String(input))
      calls.push(url)
      if (url.href === 'https://accounts.spotify.com/api/token')
        return Response.json(spotifyTokenFixture)
      if (url.origin + url.pathname !== endpoint)
        throw new Error('Unexpected Spotify request')
      const ids = url.searchParams.get('ids')?.split(',') ?? []
      return Response.json({
        [`${mediaType}s`]: ids.map((id) =>
          catalog.find((item) => item.id === id),
        ),
      })
    })
    const result =
      mediaType === 'track'
        ? await queueSpotifyTrackSearches(
            { trackIds: mediaItemIds, batchId, market: 'AU' },
            owner,
          )
        : await queueAlbumSelection(
            QueueAlbumSelectionSchema.parse({
              providers: ['spotify'],
              mediaItemIds,
              batchId,
            }),
            owner,
          )
    expect(result.queued).toBe(2)
    const { items: jobs } = await listJobs({ batchId })
    expect(jobs).toHaveLength(2)
    expect(calls).toEqual([])
    for (const [index, item] of catalog.entries()) {
      const mediaItemId = `fixture-${item.name}`
      const queued = jobs.find((job) =>
        job.scope.mediaItemIds.includes(mediaItemId),
      )
      if (!queued)
        throw new Error('Expected a queued job for the selected item')
      expect((await getJob(queued.id))?.status).toBe('queued')
      await run(queued.id)
      const job = await getJob(queued.id)
      expect(job?.status).toBe('succeeded')
      const responses = await readProviderResponseAttempt({
        jobId: queued.id,
        jobItemId: queued.items[0]?.id,
        attempt: 1,
        provider: 'spotify',
      })
      const captures = responses.map(({ capture }) => capture)
      expect(captures).toHaveLength(index === 0 ? 2 : 1)
      const bodyFor = (url: string): unknown => {
        const capture = captures.find(({ request }) => request.url === url)
        expect(capture).toMatchObject({
          request: { method: 'GET', key: expect.any(String) },
          response: { status: 200 },
        })
        if (capture?.response.body.state !== 'captured')
          throw new Error('Missing Spotify response body')
        return JSON.parse(capture.response.body.text)
      }
      if (index === 0)
        expect(bodyFor(endpoint)).toEqual({
          [`${mediaType}s`]: expect.arrayContaining(catalog),
        })
      expect(bodyFor(`${endpoint}/${item.id}`)).toEqual(item)
      if (mediaType === 'track') {
        const candidate = { spotifyTrackId: item.id, title: item.name }
        expect(await getSpotifyTrackSearch(mediaItemId, owner)).toMatchObject({
          job: {
            jobId: queued.id,
            status: 'succeeded',
            acceptedTrackId: mediaItemId,
          },
          candidates: [candidate],
        })
        expect(
          await replayProviderTask(
            SPOTIFY_TRACK_SEARCH_TASK,
            'spotify',
            ProviderTaskReplayStepsSchema.parse(
              job?.options.providerReplaySteps,
            ),
            captures,
          ),
        ).toMatchObject([[candidate]])
      } else {
        const replay = createProviderResponseReplay(captures)
        const replayed = await replay.requestFor('media')(
          `${endpoint}/${item.id}`,
          undefined,
          { notFoundOn404: true },
        )
        expect(await replayed.json()).toEqual(item)
        replay.assertComplete()
        expect(
          await fixture.query.providerSnapshot.findFirst({
            where: (table, { eq }) => eq(table.scrapeJobId, queued.id),
          }),
        ).toMatchObject({
          mediaItemId,
          provider: 'spotify',
          payload: { id: item.id, name: item.name },
        })
      }
    }
    expect(calls.map((url) => url.origin + url.pathname)).toEqual([
      'https://accounts.spotify.com/api/token',
      endpoint,
    ])
    expect(calls[1]?.searchParams.get('ids')?.split(',').sort()).toEqual(
      catalog.map(({ id }) => id).sort(),
    )
    if (mediaType === 'track')
      expect(calls[1]?.searchParams.get('market')).toBe('AU')
  },
)

async function queueTracks(names: string[]) {
  const batchId = randomUUID()
  const items = []
  for (const name of names) {
    const id = name.padEnd(22, '0')
    const trackId = await seedItem('track', { id, name })
    items.push({ id, name, trackId })
  }
  await queueSpotifyTrackSearches(
    { trackIds: items.map((item) => item.trackId), batchId, market: 'AU' },
    owner,
  )
  const { items: jobs } = await listJobs({ batchId })
  return items.map((item) => {
    const job = jobs.find((job) =>
      job.scope.mediaItemIds.includes(item.trackId),
    )
    if (!job) throw new Error('Missing queued track')
    return { ...item, jobId: job.id }
  })
}

it('isolates null and relinked slots and rechecks changed or cancelled jobs', async () => {
  const [missing, relinked, changed, cancelled] = await queueTracks([
    'Missing',
    'Relinked',
    'Changed',
    'Cancelled',
  ])
  if (!missing || !relinked || !changed || !cancelled)
    throw new Error('Missing test subjects')
  const replacement = 'X'.repeat(22)
  const calls: URL[] = []
  request.mockImplementation(async (input) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    if (url.href === 'https://accounts.spotify.com/api/token')
      return Response.json(spotifyTokenFixture)
    calls.push(url)
    if (url.pathname === '/v1/tracks') {
      const ids = url.searchParams.get('ids')?.split(',') ?? []
      return Response.json({
        tracks: ids.map((id) =>
          id === missing.id
            ? null
            : {
                ...tracks[0],
                id: id === relinked.id ? missing.id : id,
                name: 'Relinked',
              },
        ),
      })
    }
    if (url.pathname === `/v1/tracks/${replacement}`)
      return Response.json({
        ...tracks[0],
        id: replacement,
        name: changed.name,
      })
    throw new Error('Unexpected fallback')
  })
  await run(missing.jobId)
  expect(calls[0]?.searchParams.get('ids')?.split(',').sort()).toEqual(
    [missing.id, relinked.id, changed.id, cancelled.id].sort(),
  )
  await bulkCancelJobs(
    { jobIds: [cancelled.jobId], confirmRunning: false },
    owner,
  )
  await fixture
    .update(schema.providerReference)
    .set({ externalId: replacement })
    .where(eq(schema.providerReference.mediaItemId, changed.trackId))
  await run(relinked.jobId)
  for (const item of [missing, relinked]) {
    expect(await getSpotifyTrackSearch(item.trackId, owner)).toMatchObject({
      job: { status: 'succeeded' },
      candidates: [],
    })
  }
  await run(changed.jobId)
  expect(await getSpotifyTrackSearch(changed.trackId, owner)).toMatchObject({
    candidates: [{ spotifyTrackId: replacement }],
  })
  expect((await getJob(cancelled.jobId))?.status).toBe('cancelled')
  expect(calls.map((url) => url.pathname)).toEqual([
    '/v1/tracks',
    `/v1/tracks/${replacement}`,
  ])
})

it('continues a shared album on its own job even when the first edition is absent', async () => {
  const first = { id: 'Y'.repeat(22), name: 'Absent' }
  const album = {
    ...spotifyAlbumFixture(),
    id: 'Z'.repeat(22),
    name: 'Long',
    total_tracks: 2,
    external_ids: { upc: '012345678902' },
    tracks: {
      ...spotifyAlbumFixture().tracks,
      total: 2,
      next: 'https://api.spotify.com/v1/albums/more',
    },
  }
  const missing = await seedItem('album', first)
  const long = await seedItem('album', album)
  const mismatch = await seedItem('album', {
    id: 'Q'.repeat(22),
    name: 'Mismatch',
  })
  const batchId = randomUUID()
  await queueAlbumSelection(
    QueueAlbumSelectionSchema.parse({
      providers: ['spotify'],
      mediaItemIds: [missing, long, mismatch],
      batchId,
    }),
    owner,
  )
  const { items: jobs } = await listJobs({ batchId })
  const leader = jobs.find((job) => job.scope.mediaItemIds.includes(missing))
  const sibling = jobs.find((job) => job.scope.mediaItemIds.includes(long))
  const wrong = jobs.find((job) => job.scope.mediaItemIds.includes(mismatch))
  if (!leader || !sibling || !wrong) throw new Error('Missing queued albums')
  const page = {
    offset: 1,
    total: 2,
    next: null,
    items: album.tracks.items.map((item) => ({
      ...item,
      id: 'W'.repeat(22),
      track_number: 2,
      name: 'Closing',
    })),
  }
  const calls: URL[] = []
  request.mockImplementation(async (input) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    if (url.href === 'https://accounts.spotify.com/api/token')
      return Response.json(spotifyTokenFixture)
    calls.push(url)
    if (url.pathname === '/v1/albums') {
      const ids = url.searchParams.get('ids')?.split(',') ?? []
      return Response.json({
        albums: ids.map((id) => (id === first.id ? null : album)),
      })
    }
    if (url.pathname === `/v1/albums/${album.id}/tracks`)
      return Response.json(page)
    throw new Error('Unexpected album lookup')
  })
  await run(leader.id)
  await run(wrong.id)
  await run(sibling.id)
  expect((await getJob(wrong.id))?.items[0]?.message).toContain(
    'Spotify album identity does not match the requested identifier',
  )
  expect((await getJob(sibling.id))?.status).toBe('succeeded')
  expect(calls.map((url) => url.pathname)).toEqual([
    '/v1/albums',
    `/v1/albums/${album.id}/tracks`,
  ])
  expect(calls[1]?.searchParams.get('offset')).toBe('1')
  expect(
    await fixture.query.providerSnapshot.findFirst({
      where: (table, { eq }) => eq(table.scrapeJobId, leader.id),
    }),
  ).toBeUndefined()
  expect(
    await fixture.query.providerSnapshot.findFirst({
      where: (table, { eq }) => eq(table.scrapeJobId, sibling.id),
    }),
  ).toMatchObject({
    mediaItemId: long,
    payload: {
      id: album.id,
      tracks: { items: [...album.tracks.items, ...page.items], next: null },
    },
  })
})

it('shares only within the same grant even when every request specifies the same market', async () => {
  const grant = (version: number) =>
    encryptSecretValue(
      JSON.stringify({
        accessToken: `fixture-access-${version}`,
        refreshToken: `fixture-refresh-${version}`,
        expiresAt: Date.now() + 3600000,
        scope: 'user-library-read',
        clientId: 'fixture-client',
      }),
    )
  const provider = `spotify-account-${createHash('sha256').update(owner).digest('hex')}`
  await fixture.insert(schema.providerSecret).values([
    {
      id: 'fixture-market',
      provider: 'spotify',
      key: 'market',
      encryptedValue: encryptSecretValue('AU'),
    },
    {
      id: 'fixture-grant',
      provider,
      lastUpdatedByUserId: owner,
      key: 'tokens',
      encryptedValue: grant(1),
    },
  ])
  vi.stubEnv(
    'SPOTIFY_CLIENT_REDIRECT_URI',
    'https://fixture.example.test/api/v1/spotify/callback',
  )
  vi.stubEnv('SPOTIFY_CLIENT_SECRET', '')
  try {
    const [first, same, changed, app] = await queueTracks([
      'Initial',
      'Same',
      'Reconnected',
      'Application',
    ])
    if (!first || !same || !changed || !app)
      throw new Error('Missing account subjects')
    const calls: string[] = []
    request.mockImplementation(async (input) => {
      const url = new URL(input instanceof Request ? input.url : String(input))
      if (url.href === 'https://accounts.spotify.com/api/token')
        return Response.json(spotifyTokenFixture)
      calls.push(url.pathname)
      if (url.pathname === '/v1/tracks')
        return Response.json({
          tracks: url.searchParams
            .get('ids')
            ?.split(',')
            .map(() => null),
        })
      return Response.json(null)
    })
    await run(first.jobId)
    expect((await getJob(first.jobId))?.status).toBe('succeeded')
    await fixture
      .update(schema.providerRequestState)
      .set({ failureCount: 1 })
      .where(eq(schema.providerRequestState.provider, 'spotify'))
    await run(same.jobId)
    expect((await getJob(same.jobId))?.status).toBe('succeeded')
    expect(calls).toEqual(['/v1/tracks'])
    expect((await getProviderSafety('spotify')).consecutiveFailures).toBe(1)
    await fixture
      .update(schema.providerSecret)
      .set({ encryptedValue: grant(2), updatedAt: new Date() })
      .where(eq(schema.providerSecret.id, 'fixture-grant'))
    await run(changed.jobId)
    vi.stubEnv('SPOTIFY_CLIENT_SECRET', 'fixture-secret')
    await run(app.jobId)
    expect(calls).toEqual([
      '/v1/tracks',
      `/v1/tracks/${changed.id}`,
      `/v1/tracks/${app.id}`,
    ])
    // Reconnect after the first job has read its token but before the GET.
    vi.stubEnv('SPOTIFY_CLIENT_SECRET', '')
    const [during, after] = await queueTracks(['During', 'After'])
    if (!during || !after) throw new Error('Missing reconnect subjects')
    const append = taskReplay.appendProviderTaskReplayStep
    const step = vi
      .spyOn(taskReplay, 'appendProviderTaskReplayStep')
      .mockImplementationOnce(async (...args) => {
        await fixture
          .update(schema.providerSecret)
          .set({ encryptedValue: grant(3), updatedAt: new Date() })
          .where(eq(schema.providerSecret.id, 'fixture-grant'))
        return append(...args)
      })
    try {
      await run(during.jobId)
      expect(step).toHaveBeenCalledOnce()
    } finally {
      step.mockRestore()
    }
    await run(after.jobId)
    expect(calls.slice(3)).toEqual(['/v1/tracks', `/v1/tracks/${after.id}`])
  } finally {
    await fixture.delete(schema.providerSecret)
    vi.stubEnv('SPOTIFY_CLIENT_SECRET', 'fixture-secret')
  }
})

it('leaves siblings queued and respects the shared cooldown on a batch 429', async () => {
  const [first, other] = await queueTracks(['Rate', 'Limit'])
  if (!first || !other) throw new Error('Missing test subjects')
  request.mockReset()
  request.mockResolvedValueOnce(Response.json(spotifyTokenFixture))
  request.mockResolvedValueOnce(
    Response.json(
      { error: { status: 429, message: 'Synthetic rate limit' } },
      { status: 429, headers: { 'Retry-After': '600' } },
    ),
  )
  await run(first.jobId)
  expect((await getJob(first.jobId))?.status).toBe('failed')
  expect((await getJob(other.jobId))?.status).toBe('queued')
  expect((await getProviderSafety('spotify')).cooldownUntil).not.toBeNull()
  expect(request).toHaveBeenCalledTimes(2)
  expect(String(request.mock.calls[1]?.[0])).toContain('/v1/tracks?')
})
