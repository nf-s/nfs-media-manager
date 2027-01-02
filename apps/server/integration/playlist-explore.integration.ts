import '@hono/zod-openapi'
import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { z } from 'zod'
import { eq, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import {
  LASTFM_PLAYLIST_EXPLORE_TASK,
  PlaylistExploreSchema,
  TIDAL_PLAYLIST_EXPLORE_TASK,
} from '@repo/schemas/playlist-explore'
import {
  LastfmSuggestionSchema,
  TidalSuggestionSchema,
  type LastfmSuggestion,
  type TidalSuggestion,
} from '@repo/schemas/tidal'
import { env } from '@/env'
import { ServerError } from '@/lib/error'
import { clearTidalTokenCache } from '@/lib/tidal-api'
import { slugifyParts } from '@/lib/media-utils'
import { createOpenAPIApp, createResponseSchema } from '@/lib/openapi'
import { lastfmPlugin } from '@/plugins/builtin/lastfm'
import { sonovaultPlugin } from '@/plugins/builtin/sonovault'
import { spotifyPlugin } from '@/plugins/builtin/spotify'
import { tidalPlugin } from '@/plugins/builtin/tidal'
import { soundchartsPlugin } from '@/plugins/builtin/soundcharts'
import { getSoundchartsPlacements } from '@/services/soundcharts-catalogue'
import {
  PlaylistOverlapQuerySchema,
  PLAYLIST_OVERLAP_TASK,
} from '@repo/schemas/playlist-overlap'
import {
  getPlaylistOverlap,
  readPlaylistOverlap,
} from '@/services/playlist-overlap'
import {
  sonovaultBulkFixture,
  sonovaultLinksFixture,
  sonovaultMatchedLine,
  sonovaultMissLine,
  sonovaultTrackFixture,
} from '@/plugins/builtin/__tests__/fixtures/sonovault'
import { spotifyTokenFixture } from '@/plugins/builtin/__tests__/fixtures/spotify'
import * as schema from '@/schemas/db'

const database = `playlist_explore_${randomUUID().replaceAll('-', '')}`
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
vi.mock('@/env', async (load) => {
  const { env } = await load<typeof import('@/env')>()
  return {
    env: {
      ...env,
      OWNER_EMAIL: 'owner@example.test',
      OWNER_USER_ID: 'fixture-owner',
      SCRAPING_ENABLED: true,
      TRUSTED_ORIGINS: ['http://localhost:3001'],
    },
  }
})
vi.mock('@/lib/auth', () => ({
  auth: {
    api: {
      getSession: async ({ headers }: { headers: Headers }) =>
        headers.has('x-test-owner')
          ? {
              user: { id: userId, email: 'owner@example.test', role: 'admin' },
              session: { userId },
            }
          : null,
    },
  },
}))
vi.mock('@/lib/db', () => ({
  get db() {
    return fixture
  },
}))
// Every provider request is intercepted below.
vi.mock('@/plugins/registry', () => ({
  getScrapePlugin: async (id: string) =>
    id === 'soundcharts'
      ? soundchartsPlugin
      : id === 'tidal'
        ? tidalPlugin
        : id === 'lastfm'
          ? lastfmPlugin
          : id === 'spotify'
            ? spotifyPlugin
            : id === 'sonovault'
              ? sonovaultPlugin
              : null,
  listLoadedScrapePlugins: async () => [
    tidalPlugin,
    lastfmPlugin,
    spotifyPlugin,
    sonovaultPlugin,
    soundchartsPlugin,
  ],
}))
vi.mock('@/lib/provider-secrets', () => ({
  resolveProviderSecrets: (provider: string) =>
    provider === 'tidal'
      ? {
          clientId: 'offline-fixture-client',
          clientSecret: 'offline-fixture-secret',
        }
      : provider === 'lastfm'
        ? { apiKey: 'offline-fixture-lastfm-key' }
        : provider === 'sonovault'
          ? { apiKey: 'offline-fixture-sonovault-key' }
          : {
              clientId: 'offline-spotify-client',
              clientSecret: 'offline-spotify-secret',
              market: 'AU',
            },
}))
// No local MusicBrainz database here; its lookups have their own tests.
vi.mock('@/services/musicbrainz-local/lookup', () => ({
  lookupMusicBrainzLocalRecordings: async () => ({
    status: 'unavailable',
    reason: 'not-configured',
    retryAfterMs: null,
  }),
}))

import { processQueuedJobById, retryJob } from '@/services/jobs'
import {
  matchPlaylistExplore,
  quotePlaylistExplore,
} from '@/services/playlist-explore-match'
import { playlistChoiceId } from '@/services/public-playlist-source'
import { lookUpSimilarRows } from '@/services/similar-lookup'
import { lastfmTrackPath } from '@/services/lastfm-similar'
import { getPlaylistListeningSeries } from '@/services/listening-series'
import {
  getPlaylistExplore,
  readPlaylistExplore,
} from '@/services/playlist-explore'

const userId = 'fixture-owner'
const tidalOf = (n: number) => String(800000 + n)
const suggestionId = (n: number) => String(810000 + n)
const range = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, index) => from + index)

const tidalTrack = (id: string, title: string) => ({
  id,
  type: 'tracks',
  attributes: {
    title,
    isrc: `QZFX22${id}`,
    duration: 'PT3M20S',
    externalLinks: [
      {
        href: `https://tidal.com/browse/track/${id}`,
        meta: { type: 'TIDAL_SHARING' },
      },
    ],
  },
  relationships: {
    artists: { data: [{ id: '700001', type: 'artists' }] },
  },
})

/** A playlist track's first page of similar tracks, with a next page offered. */
const similarPage = (tidalId: string) => {
  const tracks = range(1, 2).map((k) =>
    tidalTrack(
      String(Number(tidalId) + 50000 + k * 1000),
      `Near ${tidalId}.${k}`,
    ),
  )
  return Response.json({
    data: tracks.map(({ id, type }) => ({ id, type })),
    included: [
      ...tracks,
      { id: '700001', type: 'artists', attributes: { name: 'Near Band' } },
    ],
    links: {
      self: '/similar',
      next: `/tracks/${tidalId}/relationships/similarTracks?page%5Bcursor%5D=cursor-1`,
      meta: { nextCursor: 'cursor-1' },
    },
  })
}

const rateLimited = () =>
  Response.json(
    { errors: [{ status: '429', code: 'RATE_LIMITED' }] },
    { status: 429 },
  )

let tidalAnswer: (tidalId: string, call: number) => Response = similarPage

const lastfmUrl = (artist: string, track: string) =>
  `https://www.last.fm/music/${encodeURIComponent(artist).replaceAll('%20', '+')}/_/${encodeURIComponent(track).replaceAll('%20', '+')}`

const urls = () =>
  request.mock.calls.map(
    ([input]) => new URL(input instanceof Request ? input.url : String(input)),
  )

const similarTracksPath = /^\/v2\/tracks\/(\d+)\/relationships\/similarTracks$/

const tidalReads = () =>
  urls().flatMap((url) => {
    const match = similarTracksPath.exec(url.pathname)
    return url.hostname === 'openapi.tidal.com' && match?.[1] ? [match[1]] : []
  })

const lastfmReads = () =>
  urls()
    .filter((url) => url.searchParams.get('method') === 'track.getSimilar')
    .map((url) => [
      url.searchParams.get('artist'),
      url.searchParams.get('track'),
    ])

function mockProviders() {
  let tidalCalls = 0
  request.mockImplementation(async (input) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    if (url.href === 'https://auth.tidal.com/v1/oauth2/token')
      return Response.json({
        access_token: 'offline-fixture-token',
        expires_in: 14400,
        token_type: 'Bearer',
      })
    const tidal = similarTracksPath.exec(url.pathname)
    if (url.hostname === 'openapi.tidal.com' && tidal?.[1]) {
      tidalCalls += 1
      return tidalAnswer(tidal[1], tidalCalls)
    }
    if (
      url.origin + url.pathname === 'https://ws.audioscrobbler.com/2.0/' &&
      url.searchParams.get('method') === 'track.getSimilar'
    ) {
      const artist = url.searchParams.get('artist') ?? ''
      const name = `Echo of ${url.searchParams.get('track') ?? ''}`
      return Response.json({
        similartracks: {
          track: [
            {
              name,
              playcount: 1000,
              match: 0.9,
              url: lastfmUrl('Echo Band', name),
              streamable: { '#text': '0', fulltrack: '0' },
              artist: {
                name: 'Echo Band',
                url: 'https://www.last.fm/music/Echo+Band',
              },
              image: [],
            },
          ],
          '@attr': { artist },
        },
      })
    }
    throw new Error(`Unexpected request ${url.href}`)
  })
}

async function track(id: string, title: string, artist: string) {
  await fixture.insert(schema.mediaItem).values({
    id,
    slug: slugifyParts(id),
    title,
    mediaType: 'track',
    sourceLabel: 'spotify',
    inLibrary: true,
  })
  await fixture.insert(schema.libraryTrack).values({ mediaItemId: id })
  const artistId = `artist-${slugifyParts(artist)}`
  await fixture
    .insert(schema.artist)
    .values({ id: artistId, name: artist })
    .onConflictDoNothing()
  await fixture
    .insert(schema.mediaCredit)
    .values({ mediaItemId: id, artistId, role: 'artist' })
}

const reference = (
  mediaItemId: string,
  provider: string,
  referenceType: string,
  externalId: string,
) =>
  fixture.insert(schema.providerReference).values({
    id: `ref-${mediaItemId}-${provider}-${referenceType}-${externalId}`,
    mediaItemId,
    provider,
    referenceType,
    externalId,
  })

/** Library track `n`: "Song n" by "Band n", with TIDAL ID 80000n unless not. */
async function playlistTrack(n: number, tidal = true) {
  await track(`track-${n}`, `Song ${n}`, `Band ${n}`)
  if (tidal) await reference(`track-${n}`, 'tidal', 'track', tidalOf(n))
}

const lastfmKey = (n: number) =>
  lastfmTrackPath(lastfmUrl(`Band ${n}`, `Song ${n}`)) ?? ''

async function appPlaylist(id: string, trackIds: readonly string[]) {
  await fixture.insert(schema.libraryPlaylist).values({
    id,
    library: 'tracks',
    type: 'playlist',
    name: `Fixture ${id}`,
  })
  if (trackIds.length)
    await fixture.insert(schema.libraryPlaylistEntry).values(
      trackIds.map((mediaItemId, index) => ({
        id: `${id}-entry-${index}`,
        playlistId: id,
        position: index + 1,
        mediaItemId,
        batchId: 'fixture-batch',
      })),
    )
}

const tidalItem = (
  tidalId: string,
  title: string,
  extra: Partial<TidalSuggestion> = {},
): TidalSuggestion =>
  TidalSuggestionSchema.parse({
    tidalId,
    title,
    version: null,
    artists: ['Branch Band'],
    code: null,
    durationSec: 200,
    releaseDate: null,
    url: `https://tidal.com/browse/track/${tidalId}`,
    ...extra,
  })

const lastfmItem = (artist: string, title: string): LastfmSuggestion =>
  LastfmSuggestionSchema.parse({
    provider: 'lastfm',
    lastfmPath: `${artist.toLowerCase()}/${title.toLowerCase()}`,
    title,
    artists: [artist],
    durationSec: null,
    url: lastfmUrl(artist, title),
    match: 0.5,
  })

async function storeList(
  mediaItemId: string,
  provider: 'tidal' | 'lastfm',
  items: readonly (TidalSuggestion | LastfmSuggestion)[],
) {
  await fixture.insert(schema.tidalSimilar).values({
    mediaItemId,
    provider,
    kind: 'track',
    items: [...items],
    readAt: new Date('2026-01-01T00:00:00Z'),
  })
}

async function storeBranch(
  provider: 'tidal' | 'lastfm',
  branchKey: string,
  items: readonly (TidalSuggestion | LastfmSuggestion)[],
) {
  await fixture.insert(schema.similarBranchList).values({
    provider,
    branchKey,
    items: [...items],
    readAt: new Date('2026-02-01T00:00:00Z'),
  })
}

const branchLists = (provider: 'tidal' | 'lastfm') =>
  fixture
    .select()
    .from(schema.similarBranchList)
    .where(eq(schema.similarBranchList.provider, provider))
    .orderBy(schema.similarBranchList.branchKey)

const jobs = () =>
  fixture
    .select({
      id: schema.scrapeJob.id,
      provider: schema.scrapeJob.provider,
      task: sql<string>`${schema.scrapeJob.options}->>'task'`,
      status: schema.scrapeJob.status,
      errorMessage: schema.scrapeJob.errorMessage,
    })
    .from(schema.scrapeJob)
    .orderBy(schema.scrapeJob.createdAt)

async function jobOf(task: string) {
  const job = (await jobs()).filter((row) => row.task === task).at(-1)
  if (!job) throw new Error(`Expected a ${task} job`)
  return job
}

const run = (jobId: string, provider: string) =>
  processQueuedJobById(jobId, provider, {
    canContinue: async () => true,
    recordOutcome: async () => {},
  })

const hosts = () => [...new Set(urls().map(({ hostname }) => hostname))].sort()

let tidalMinTimeMs = 0
let lastfmMinTimeMs = 0
const sonovaultMinTimeMs = sonovaultPlugin.manifest.rateLimit.minTimeMs
const spotifyMinTimeMs = spotifyPlugin.manifest.rateLimit.minTimeMs
const soundchartsMinTimeMs = soundchartsPlugin.manifest.rateLimit.minTimeMs
beforeAll(async () => {
  vi.stubGlobal('fetch', request)
  // Request spacing has its own tests.
  tidalMinTimeMs = tidalPlugin.manifest.rateLimit.minTimeMs
  lastfmMinTimeMs = lastfmPlugin.manifest.rateLimit.minTimeMs
  tidalPlugin.manifest.rateLimit.minTimeMs = 0
  lastfmPlugin.manifest.rateLimit.minTimeMs = 0
  sonovaultPlugin.manifest.rateLimit.minTimeMs = 0
  spotifyPlugin.manifest.rateLimit.minTimeMs = 0
  soundchartsPlugin.manifest.rateLimit.minTimeMs = 0
  await admin.connect()
  await admin.query(`create database ${database}`)
  await migrate(fixture, { migrationsFolder: './drizzle' })
  await fixture
    .insert(schema.user)
    .values({ id: userId, name: 'Fixture Owner', email: 'owner@example.test' })
})

afterAll(async () => {
  tidalPlugin.manifest.rateLimit.minTimeMs = tidalMinTimeMs
  lastfmPlugin.manifest.rateLimit.minTimeMs = lastfmMinTimeMs
  sonovaultPlugin.manifest.rateLimit.minTimeMs = sonovaultMinTimeMs
  spotifyPlugin.manifest.rateLimit.minTimeMs = spotifyMinTimeMs
  soundchartsPlugin.manifest.rateLimit.minTimeMs = soundchartsMinTimeMs
  await pool.end()
  await admin.query(`drop database if exists ${database}`)
  await admin.end()
  vi.unstubAllGlobals()
})

beforeEach(async () => {
  vi.restoreAllMocks()
  clearTidalTokenCache()
  tidalAnswer = similarPage
  request.mockReset()
  mockProviders()
  await fixture.delete(schema.similarBranchList)
  await fixture.delete(schema.tidalSimilar)
  await fixture.delete(schema.scrapeJob)
  await fixture.delete(schema.spotifyCodeLookup)
  await fixture.delete(schema.providerResponse)
  await fixture.delete(schema.libraryPlaylist)
  await fixture.delete(schema.lastfmScrobble)
  await fixture.delete(schema.lastfmTrackLink)
  await fixture.delete(schema.catalogObservation)
  await fixture.delete(schema.playlist)
  await fixture.delete(schema.track)
  await fixture.delete(schema.mediaItem)
  await fixture.delete(schema.artist)
  await fixture.delete(schema.providerRequestState)
  await fixture.delete(schema.providerRequestEvent)
  await fixture.delete(schema.providerSecret)
})

async function configureSoundcharts() {
  await fixture.insert(schema.providerSecret).values(
    soundchartsPlugin.manifest.secrets.map(({ key }) => ({
      id: 'fixture-' + key,
      provider: 'soundcharts',
      key,
      encryptedValue: 'unused',
    })),
  )
}

const appParams = (id: string) => ({ kind: 'library-playlist' as const, id })

it('resumes a short saved Spotify page with 100 placements per Explore request', async () => {
  const params = appParams('placement-pages')
  const results = () =>
    getPlaylistOverlap(params, PlaylistOverlapQuerySchema.parse({}), userId)
  const recording = randomUUID()
  await playlistTrack(1, false)
  await reference('track-1', 'soundcharts', 'track', recording)
  await appPlaylist(params.id, ['track-1'])
  await configureSoundcharts()
  const items = Array.from({ length: 137 }, (_, index) => ({
    position: index + 1,
    playlist: {
      uuid: randomUUID(),
      identifier: String(index + 1).padStart(22, 'p'),
      platform: 'spotify',
      name: 'Placement ' + (index + 1),
    },
  }))
  const offsets: number[] = []
  let interrupt = true
  request.mockImplementation(async (input) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    if (url.hostname === 'account.soundcharts.com')
      return Response.json({
        token_type: 'Bearer',
        access_token: 'fixture',
        expires_in: 3600,
      })
    expect(url.pathname).toContain(
      '/' + recording + '/playlist/current/spotify',
    )
    expect(url.searchParams.get('limit')).toBe('100')
    const offset = Number(url.searchParams.get('offset'))
    offsets.push(offset)
    if (interrupt && offset === 20) return Response.json({ invalid: true })
    // The first response uses the old page size. The next full response
    // omits its optional limit, so validation must use the requested size.
    const limit = interrupt ? 20 : 100
    return Response.json({
      related: { uuid: recording },
      items: items.slice(offset, offset + limit),
      page: { offset, total: items.length, ...(interrupt && { limit }) },
    })
  })
  const start = await readPlaylistOverlap(
    params,
    userId,
    (await results()).confirmation,
  )
  await run(start.jobId, 'soundcharts')
  expect(offsets).toEqual([0, 20])
  const partial = await results()
  expect(partial).toMatchObject({ totalCount: 20, pending: 1 })
  interrupt = false
  const resume = await readPlaylistOverlap(params, userId, partial.confirmation)
  await run(resume.jobId, 'soundcharts')
  expect(offsets).toEqual([0, 20, 20, 120])
  const complete = await results()
  expect(complete).toMatchObject({ totalCount: 137, pending: 0 })
  const stored = await getSoundchartsPlacements('track-1', 'spotify', 20)
  expect(stored.nextOffset).toBe(120)
  expect(stored.items).toHaveLength(100)
  if (!complete.refresh) throw new Error('Expected a saved result to refresh')
  offsets.length = 0
  const refresh = await readPlaylistOverlap(
    params,
    userId,
    complete.refresh.confirmation,
    true,
  )
  await run(refresh.jobId, 'soundcharts')
  expect(offsets).toEqual([0, 100])
  expect(await results()).toMatchObject({ totalCount: 137, pending: 0 })
})

it('checks every Spotify placement page, keeps completed work on failure and ranks distinct shared tracks with evidence', async () => {
  const params = appParams('overlap')
  const results = (query = {}) =>
    getPlaylistOverlap(params, PlaylistOverlapQuerySchema.parse(query), userId)
  const first = randomUUID()
  const second = randomUUID()
  for (const n of [1, 2, 3, 4]) await playlistTrack(n, false)
  await reference('track-1', 'soundcharts', 'track', first)
  await fixture
    .update(schema.libraryTrack)
    .set({ spotifyTrackId: 's'.repeat(22) })
    .where(eq(schema.libraryTrack.mediaItemId, 'track-2'))
  await reference('track-4', 'soundcharts', 'track', first)
  await appPlaylist(params.id, ['track-1', 'track-2', 'track-3', 'track-4'])
  const initial = await results()
  expect(initial.configured).toBe(false)
  expect(initial.tracks.map((track) => track.state)).toEqual([
    'missing',
    'missing',
    'unavailable',
  ])
  expect(initial).toMatchObject({ pending: 2, lookups: 1, items: [] })
  await expect(
    readPlaylistOverlap(params, userId, initial.confirmation),
  ).rejects.toThrow(/configure Soundcharts/)
  await configureSoundcharts()
  const shared = {
    uuid: randomUUID(),
    identifier: 'a'.repeat(22),
    platform: 'spotify',
    name: 'Mutual',
  }
  const single = {
    ...shared,
    uuid: randomUUID(),
    identifier: 'b'.repeat(22),
    name: 'Alone',
  }
  let interrupt = true
  const calls: string[] = []
  request.mockImplementation(async (input) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    if (url.hostname === 'account.soundcharts.com')
      return Response.json({
        token_type: 'Bearer',
        access_token: 'fixture',
        expires_in: 3600,
      })
    if (url.pathname.includes('/by-platform/spotify/'))
      return Response.json({ object: { uuid: second, name: 'Song 2' } })
    expect(url.pathname).toMatch(/\/playlist\/current\/spotify$/)
    expect(url.searchParams.get('currentOnly')).toBe('1')
    const recording = url.pathname.includes(first) ? first : second
    const offset = Number(url.searchParams.get('offset'))
    calls.push((recording === first ? 'first' : 'second') + offset)
    if (offset === 1 && interrupt) return Response.json({ invalid: true })
    const playlist = recording === first && offset === 0 ? single : shared
    return Response.json({
      related: { uuid: recording },
      items: [{ position: recording === first ? 3 : 9, playlist }],
      page: { offset, limit: 1, total: recording === first ? 3 : 1 },
    })
  })
  const start = await readPlaylistOverlap(params, userId, initial.confirmation)
  expect(
    await readPlaylistOverlap(params, userId, initial.confirmation),
  ).toEqual(start)
  expect(request).not.toHaveBeenCalled()
  await run(start.jobId, 'soundcharts')
  expect((await jobOf(PLAYLIST_OVERLAP_TASK)).status).toBe('failed')
  expect(calls).toEqual(['first0', 'first1'])
  // Time between deliveries must not restart a paid read at page zero.
  await fixture
    .update(schema.catalogObservation)
    .set({ observedAt: new Date('2020-01-01T00:00:00Z') })
    .where(eq(schema.catalogObservation.subjectId, 'track-1'))
  const partial = await results()
  expect(partial.tracks[0]?.state).toBe('partial')
  expect(partial.items.map((item) => item.name)).toEqual(['Alone'])
  interrupt = false
  await expect(
    readPlaylistOverlap(params, userId, initial.confirmation),
  ).rejects.toThrow(/tracks to check have changed/)
  await expect(retryJob(start.jobId, userId, false)).rejects.toThrow(
    /confirm the remaining requests/,
  )
  const resume = await readPlaylistOverlap(params, userId, partial.confirmation)
  await run(resume.jobId, 'soundcharts')
  expect(await jobOf(PLAYLIST_OVERLAP_TASK)).toMatchObject({
    status: 'succeeded',
    errorMessage: null,
  })
  expect(calls).toEqual(['first0', 'first1', 'first1', 'first2', 'second0'])
  const page = await results({ size: 1 })
  expect(page).toMatchObject({
    totalCount: 2,
    pending: 0,
    lookups: 0,
    items: [
      {
        name: 'Mutual',
        links: 2,
        evidence: [
          { track: 0, position: 3 },
          { track: 1, position: 9 },
        ],
      },
    ],
  })
  expect(
    (await results({ size: 1, page: 2 })).items.map((row) => row.name),
  ).toEqual(['Alone'])
  expect((await results({ q: 'aLon' })).items.map((row) => row.links)).toEqual([
    1,
  ])
  expect((await results({ q: 'no match' })).totalCount).toBe(0)
  expect(
    (await results({ direction: 'asc' })).items.map((row) => row.links),
  ).toEqual([1, 2])
  await expect(
    readPlaylistOverlap(params, userId, page.confirmation),
  ).rejects.toThrow(/No Spotify playlist lookups/)
  expect(calls).toHaveLength(5)

  await fixture
    .update(schema.catalogObservation)
    .set({ observedAt: new Date('2020-01-01T00:00:00Z') })
  const old = await results()
  expect(old.pending).toBe(0)
  expect(old.items.map((item) => item.links)).toEqual([2, 1])
  expect(old.refresh).toMatchObject({ pending: 2, lookups: 0 })
  await playlistTrack(5, false)
  const third = randomUUID()
  await reference('track-5', 'soundcharts', 'track', third)
  const mixed = appParams('mixed')
  await appPlaylist(mixed.id, ['track-4', 'track-5'])
  const mixedResults = () =>
    getPlaylistOverlap(mixed, PlaylistOverlapQuerySchema.parse({}), userId)
  const quote = await mixedResults()
  expect(quote).toMatchObject({
    pending: 1,
    refresh: { pending: 1 },
    totalCount: 2,
  })
  if (!quote.refresh) throw new Error('Expected a saved playlist refresh')
  expect(calls).toHaveLength(5)
  await expect(
    readPlaylistOverlap(mixed, userId, quote.confirmation, true),
  ).rejects.toThrow(/tracks to check have changed/)
  await expect(
    readPlaylistOverlap(mixed, userId, quote.refresh.confirmation),
  ).rejects.toThrow(/tracks to check have changed/)
  const reads: string[] = []
  let interruptAt = first
  request.mockImplementation(async (input) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    if (url.hostname === 'account.soundcharts.com')
      return Response.json({
        token_type: 'Bearer',
        access_token: 'fixture',
        expires_in: 3600,
      })
    const recording = [first, second, third].find((id) =>
      url.pathname.includes(id),
    )
    if (!recording) throw new Error('Unexpected recording')
    expect(url.pathname).toContain(
      '/' + recording + '/playlist/current/spotify',
    )
    const offset = Number(url.searchParams.get('offset'))
    reads.push(recording + ':' + offset)
    if (recording === first) {
      if (interruptAt === first && offset === 1)
        return Response.json({ invalid: true })
      return Response.json({
        related: { uuid: recording },
        items: [{ position: 7, playlist: shared }],
        page: { offset, limit: 1, total: 2 },
      })
    }
    if (recording === second && interruptAt === second)
      return Response.json({ invalid: true })
    return Response.json({
      related: { uuid: recording },
      items: [],
      page: { offset: 0, total: 0 },
    })
  })
  const find = await readPlaylistOverlap(mixed, userId, quote.confirmation)
  await expect(
    readPlaylistOverlap(mixed, userId, quote.refresh.confirmation, true),
  ).rejects.toMatchObject({ response: { statusCode: 409 } })
  await run(find.jobId, 'soundcharts')
  expect(reads).toEqual([third + ':0'])
  const found = await mixedResults()
  expect(found).toMatchObject({
    pending: 0,
    refresh: { pending: 2 },
    totalCount: 2,
  })
  await expect(
    readPlaylistOverlap(mixed, userId, quote.refresh.confirmation, true),
  ).rejects.toThrow(/tracks to check have changed/)

  const { default: routes } = await import('@/routes/playlist-explore')
  const app = createOpenAPIApp().route('/api/v1/playlist-explore', routes)
  const origin = 'http://localhost:3001'
  if (!old.refresh) throw new Error('Expected a confirmed refresh')
  const response = await app.request(
    new URL(
      '/api/v1/playlist-explore/library-playlist/overlap/playlists/read',
      origin,
    ),
    {
      method: 'POST',
      headers: {
        'x-test-owner': '1',
        origin,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        confirmation: old.refresh.confirmation,
        refresh: true,
      }),
    },
  )
  expect(response.status).toBe(200)
  expect(reads).toEqual([third + ':0'])
  expect((await results()).items.map((item) => item.links)).toEqual([2, 1])
  await run((await jobOf(PLAYLIST_OVERLAP_TASK)).id, 'soundcharts')
  expect(reads).toEqual([third + ':0', first + ':0', first + ':1'])
  const retry = (await results()).refresh
  expect(retry).toMatchObject({ pending: 2, resume: true })
  if (!retry) throw new Error('Expected a partial refresh')
  interruptAt = second
  const resumeRefresh = await readPlaylistOverlap(
    params,
    userId,
    retry.confirmation,
    true,
  )
  await run(resumeRefresh.jobId, 'soundcharts')
  expect(reads.slice(3)).toEqual([first + ':1', second + ':0'])
  const last = (await results()).refresh
  expect(last).toMatchObject({ pending: 1, resume: true })
  if (!last) throw new Error('Expected the second recording only')
  interruptAt = ''
  const finish = await readPlaylistOverlap(
    params,
    userId,
    last.confirmation,
    true,
  )
  await run(finish.jobId, 'soundcharts')
  expect(reads.slice(5)).toEqual([second + ':0'])
  expect(await results()).toMatchObject({
    pending: 0,
    items: [{ name: 'Mutual', links: 1 }],
  })
  expect(await mixedResults()).toMatchObject({
    pending: 0,
    items: [{ name: 'Mutual', links: 1 }],
  })
})

it('continues past an unmatched track and reuses saved empty pages across job deliveries', async () => {
  const params = appParams('continued')
  const results = () =>
    getPlaylistOverlap(params, PlaylistOverlapQuerySchema.parse({}), userId)
  const recordings = Array.from({ length: 21 }, () => randomUUID())
  for (const [index, recording] of recordings.entries()) {
    await playlistTrack(index + 1, false)
    await reference('track-' + (index + 1), 'soundcharts', 'track', recording)
  }
  await appPlaylist(
    params.id,
    recordings.map((_, index) => 'track-' + (index + 1)),
  )
  await configureSoundcharts()
  const calls: string[] = []
  request.mockImplementation(async (input) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    if (url.hostname === 'account.soundcharts.com')
      return Response.json({
        token_type: 'Bearer',
        access_token: 'fixture',
        expires_in: 3600,
      })
    const recording = recordings.find((value) => url.pathname.includes(value))
    if (!recording) throw new Error('Unexpected recording request')
    calls.push(recording)
    if (recording === recordings[0])
      return Response.json({ message: 'No match' }, { status: 404 })
    return Response.json({
      related: { uuid: recording },
      items: [],
      page: { offset: 0, total: 0 },
    })
  })
  const initial = await results()
  const { jobId } = await readPlaylistOverlap(
    params,
    userId,
    initial.confirmation,
  )
  await run(jobId, 'soundcharts')
  expect((await jobOf(PLAYLIST_OVERLAP_TASK)).status).toBe('queued')
  expect(calls).toEqual(recordings.slice(0, 20))
  const midway = await results()
  expect(midway.tracks[0]?.state).toBe('unmatched')
  expect(midway.tracks[1]?.state).toBe('read')
  expect(midway.tracks[20]?.state).toBe('missing')
  await run(jobId, 'soundcharts')
  expect((await jobOf(PLAYLIST_OVERLAP_TASK)).status).toBe('succeeded')
  expect(calls).toEqual(recordings)
  expect(await results()).toMatchObject({ pending: 1, items: [] })
  await fixture
    .update(schema.catalogObservation)
    .set({ observedAt: new Date('2020-01-01T00:00:00Z') })
    .where(eq(schema.catalogObservation.subjectId, 'track-2'))
  const old = await results()
  expect(old.tracks[1]?.state).toBe('read')
  expect(old.pending).toBe(1)
  expect(old.refresh).toMatchObject({ pending: 20, lookups: 0 })
  if (!old.refresh)
    throw new Error('Expected a refresh for saved empty results')
  calls.length = 0
  const playlist = {
    uuid: randomUUID(),
    identifier: 'w'.repeat(22),
    platform: 'spotify',
    name: 'Long list',
  }
  request.mockImplementation(async (input) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    if (url.hostname === 'account.soundcharts.com')
      return Response.json({
        token_type: 'Bearer',
        access_token: 'fixture',
        expires_in: 3600,
      })
    const recording = recordings.find((id) => url.pathname.includes(id))
    if (!recording) throw new Error('Unexpected recording')
    const offset = Number(url.searchParams.get('offset'))
    calls.push(recording + ':' + offset)
    const items =
      recording === recordings.at(-1) ? [{ position: 3, playlist }] : []
    return Response.json({
      related: { uuid: recording },
      items,
      page: { offset, limit: 1, total: items.length ? 2 : 0 },
    })
  })
  const refresh = await readPlaylistOverlap(
    params,
    userId,
    old.refresh.confirmation,
    true,
  )
  await run(refresh.jobId, 'soundcharts')
  expect((await jobOf(PLAYLIST_OVERLAP_TASK)).status).toBe('queued')
  expect(calls).toEqual(recordings.slice(1).map((id) => id + ':0'))
  await run(refresh.jobId, 'soundcharts')
  expect((await jobOf(PLAYLIST_OVERLAP_TASK)).status).toBe('succeeded')
  expect(calls).toHaveLength(21)
  expect(calls.at(-1)).toBe(recordings.at(-1) + ':1')
  expect(await results()).toMatchObject({
    pending: 1,
    items: [{ name: 'Long list', links: 1 }],
  })
})

const matchParams = appParams('match')
const candidate = (n: number) =>
  tidalItem(suggestionId(n), `Candidate ${n}`, {
    code: `QZFX2${String(n).padStart(7, '0')}`,
  })

async function matchingList(items: TidalSuggestion[]) {
  await playlistTrack(1)
  await appPlaylist(matchParams.id, ['track-1'])
  await storeBranch('tidal', tidalOf(1), items)
}

it('quotes do not queue, and changing owner, scope, price, identity or rank requires another confirmation', async () => {
  await matchingList([candidate(1), candidate(2)])
  await appPlaylist('other', ['track-1'])
  const quote = await quotePlaylistExplore(matchParams, userId)
  expect(quote).toMatchObject({
    rows: 2,
    sonovault: 2,
    spotify: 0,
    spotifyMax: 2,
    catalogueMax: 3,
  })
  const stale = { response: { statusCode: 409 } }
  await expect(
    matchPlaylistExplore(matchParams, 'another-owner', quote),
  ).rejects.toMatchObject(stale)
  await expect(
    matchPlaylistExplore(appParams('other'), userId, quote),
  ).rejects.toMatchObject(stale)
  await expect(
    matchPlaylistExplore(matchParams, userId, { ...quote, sonovault: 1 }),
  ).rejects.toMatchObject(stale)
  await expect(
    matchPlaylistExplore(matchParams, userId, { ...quote, catalogueMax: 4 }),
  ).rejects.toMatchObject(stale)
  await expect(
    matchPlaylistExplore(matchParams, userId, {
      ...quote,
      issuedAt: Date.now() - 301000,
    }),
  ).rejects.toMatchObject(stale)
  await expect(
    matchPlaylistExplore(matchParams, userId, {
      ...quote,
      signature: '0'.repeat(64),
    }),
  ).rejects.toMatchObject(stale)
  for (const order of [
    [2, 1],
    [1, 3],
    [1, 2, 3],
  ]) {
    await fixture.delete(schema.similarBranchList)
    await storeBranch('tidal', tidalOf(1), order.map(candidate))
    await expect(
      matchPlaylistExplore(matchParams, userId, quote),
    ).rejects.toMatchObject(stale)
  }
  expect(await jobs()).toEqual([])
  expect(request).not.toHaveBeenCalled()
})

it('skips an earlier Track Explore job and its pending Spotify fallback on another seed', async () => {
  const item = candidate(1)
  await matchingList([item])
  await playlistTrack(2)
  await storeList('track-2', 'tidal', [item])
  const quote = await quotePlaylistExplore(matchParams, userId)
  const { batches, searches } = matchRequests()
  const track = await lookUpSimilarRows(userId, {
    id: 'track-2',
    rows: [{ provider: 'tidal', key: item.tidalId }],
  })
  const [job] = track.jobs
  if (!job) throw new Error('Expected a track job')
  const pending = { rows: 0, skips: { pending: 1 } }
  expect(await quotePlaylistExplore(matchParams, userId)).toMatchObject(pending)
  await expect(
    matchPlaylistExplore(matchParams, userId, quote),
  ).rejects.toMatchObject({ response: { statusCode: 409 } })
  await run(job.jobId, 'sonovault')
  expect(await quotePlaylistExplore(matchParams, userId)).toMatchObject(pending)
  expect(batches).toEqual([[item.code]])
  expect(searches).toEqual([])
  expect((await jobs()).map((job) => job.provider)).toEqual([
    'sonovault',
    'spotify',
  ])
})

it('does not admit replayed or simultaneous overlapping confirmations', async () => {
  await matchingList([candidate(1)])
  const first = await quotePlaylistExplore(matchParams, userId)
  const other = await quotePlaylistExplore(matchParams, userId)
  await appPlaylist('shared', ['track-1'])
  const shared = await quotePlaylistExplore(appParams('shared'), userId)
  const attempts = await Promise.allSettled(
    [first, first, other].map((quote) =>
      matchPlaylistExplore(matchParams, userId, quote),
    ),
  )
  expect(attempts.filter(({ status }) => status === 'fulfilled')).toHaveLength(
    1,
  )
  expect(await jobs()).toHaveLength(1)
  expect(await quotePlaylistExplore(matchParams, userId)).toMatchObject({
    rows: 0,
    skips: { pending: 1 },
  })
  await expect(
    matchPlaylistExplore(appParams('shared'), userId, shared),
  ).rejects.toMatchObject({ response: { statusCode: 409 } })
  expect(await quotePlaylistExplore(appParams('shared'), userId)).toMatchObject(
    { rows: 0, skips: { pending: 1 } },
  )
  await expect(
    matchPlaylistExplore(matchParams, userId, first),
  ).rejects.toMatchObject({ response: { statusCode: 409 } })
  expect(request).not.toHaveBeenCalled()
})

it('fails closed during admission contention and refuses the old quote after a playlist edit', async () => {
  await matchingList([candidate(1)])
  const quote = await quotePlaylistExplore(matchParams, userId)
  await playlistTrack(2)
  await fixture.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(614104)`)
    await tx.insert(schema.libraryPlaylistEntry).values({
      id: 'added',
      playlistId: matchParams.id,
      position: 2,
      mediaItemId: 'track-2',
      batchId: 'fixture-batch',
    })
    await expect(
      matchPlaylistExplore(matchParams, userId, quote),
    ).rejects.toMatchObject({ response: { statusCode: 409 } })
  })
  await expect(
    matchPlaylistExplore(matchParams, userId, quote),
  ).rejects.toMatchObject({ response: { statusCode: 409 } })
  expect(await jobs()).toEqual([])
  expect(request).not.toHaveBeenCalled()
})

it('invalidates a quote when an existing track is repeated without changing the ranks', async () => {
  await matchingList([candidate(1)])
  const quote = await quotePlaylistExplore(matchParams, userId)
  await fixture.insert(schema.libraryPlaylistEntry).values({
    id: 'repeat',
    playlistId: matchParams.id,
    position: 2,
    mediaItemId: 'track-1',
    batchId: 'repeat-batch',
  })
  expect(await quotePlaylistExplore(matchParams, userId)).toMatchObject({
    rows: 1,
    sonovault: 1,
  })
  await expect(
    matchPlaylistExplore(matchParams, userId, quote),
  ).rejects.toMatchObject({ response: { statusCode: 409 } })
  expect(await jobs()).toEqual([])
  expect(request).not.toHaveBeenCalled()
})

it('does not call an ambiguous library ISRC a recent miss when no search has run', async () => {
  await matchingList([candidate(1)])
  for (const id of ['copy-one', 'copy-two']) {
    await track(id, 'Candidate 1', 'Branch Band')
    await reference(id, 'spotify', 'isrc', 'QZFX20000001')
  }
  expect(await quotePlaylistExplore(matchParams, userId)).toMatchObject({
    rows: 0,
    skips: { recent: 0, ambiguous: 1 },
  })
  expect(request).not.toHaveBeenCalled()
})

it('follows the owner’s latest confirmation, even when an earlier fallback starts later', async () => {
  await matchingList([candidate(1)])
  matchRequests()
  const confirm = async () =>
    matchPlaylistExplore(
      matchParams,
      userId,
      await quotePlaylistExplore(matchParams, userId),
    )
  const [first] = await confirm()
  if (!first) throw new Error('Expected a queued match')
  await fixture.delete(schema.similarBranchList)
  await storeBranch('tidal', tidalOf(1), [candidate(1), candidate(2)])
  const latest = await confirm()
  await run(first.jobId, first.provider)
  expect(
    (await jobs()).filter((job) => job.provider === 'spotify'),
  ).toHaveLength(1)
  expect((await getPlaylistExplore(matchParams, {}, userId)).matchJobs).toEqual(
    latest,
  )
  expect(
    (await getPlaylistExplore(matchParams, {}, 'other')).matchJobs,
  ).toBeUndefined()
})

async function fullPage(extra = false) {
  const seeds = range(1, extra ? 6 : 5)
  for (const n of seeds) {
    await playlistTrack(n)
    const items =
      n === 6 ? [candidate(101)] : range(20 * n - 19, 20 * n).map(candidate)
    if (extra && n === 1) items[0] = { ...candidate(1), code: null }
    await storeBranch('tidal', tidalOf(n), items)
  }
  await appPlaylist(
    matchParams.id,
    seeds.map((n) => 'track-' + n),
  )
}

const matchRequests = (outcome?: 'rate' | 'disconnect' | 'hit') => {
  const batches: string[][] = []
  const searches: string[] = []
  request.mockImplementation(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    if (
      url.hostname === 'api.sonovault.now' &&
      url.pathname === '/v1/tracks/resolve'
    ) {
      const { items } = z
        .object({ items: z.array(z.string()) })
        .parse(JSON.parse(String(init?.body)))
      batches.push(items)
      if (outcome === 'rate') return rateLimited()
      return Response.json(
        sonovaultBulkFixture(
          items.map((code) =>
            outcome === 'hit'
              ? sonovaultMatchedLine(
                  code,
                  sonovaultTrackFixture(1, {
                    title: 'Candidate 1',
                    duration: 200,
                    isrc: code,
                  }),
                  sonovaultLinksFixture(1, 'fixturespotify00000001'),
                )
              : sonovaultMissLine(code),
          ),
          31000,
        ),
      )
    }
    if (url.hostname === 'accounts.spotify.com')
      return Response.json(spotifyTokenFixture)
    if (url.hostname === 'api.spotify.com' && url.pathname === '/v1/search') {
      searches.push(url.searchParams.get('q') ?? '')
      if (outcome === 'disconnect') throw new Error('Offline test interrupted')
      return Response.json({ tracks: { items: [], offset: 0, total: 0 } })
    }
    throw new Error('Unexpected request during matching')
  })
  return { batches, searches }
}

async function finishMatches() {
  for (const provider of ['sonovault', 'spotify']) {
    for (const job of await jobs()) {
      if (job.provider === provider && job.status === 'queued')
        await run(job.id, provider)
    }
  }
}

it('keeps a saved library track out of the batch, shows a hit and never searches it again', async () => {
  await matchingList([candidate(1), candidate(2)])
  await track('owned', 'Candidate 2', 'Branch Band')
  await reference('owned', 'tidal', 'track', suggestionId(2))
  const { batches, searches } = matchRequests('hit')
  const quote = await quotePlaylistExplore(matchParams, userId)
  expect(quote).toMatchObject({ rows: 1, sonovault: 1, catalogueMax: 2 })
  await matchPlaylistExplore(matchParams, userId, quote)
  await finishMatches()
  const answer = await getPlaylistExplore(matchParams, { browse: true }, userId)
  expect(answer.rows[0]?.tidal?.spotify?.spotifyId).toBe(
    'fixturespotify00000001',
  )
  expect(answer.rows[0]?.evidence.tidal).toEqual([{ track: 0, position: 1 }])
  const done = await quotePlaylistExplore(matchParams, userId)
  expect(done).toMatchObject({ rows: 0, skipped: 2 })
  await expect(
    matchPlaylistExplore(matchParams, userId, done),
  ).rejects.toMatchObject({ response: { statusCode: 409 } })
  expect(batches).toEqual([[candidate(1).code]])
  expect(searches).toEqual([])
})

it('bounds every fallback at the quoted price through the real job runners', async () => {
  await fullPage()
  const { batches, searches } = matchRequests()
  const quote = await quotePlaylistExplore(matchParams, userId)
  expect(quote).toMatchObject({
    rows: 100,
    sonovault: 100,
    spotify: 0,
    spotifyMax: 100,
    catalogueMax: 105,
  })
  const queued = await matchPlaylistExplore(matchParams, userId, quote)
  expect(queued).toHaveLength(5)
  expect(request).not.toHaveBeenCalled()
  await finishMatches()
  expect(batches.map((items) => items.length)).toEqual([20, 20, 20, 20, 20])
  expect(new Set(batches.flat()).size).toBe(100)
  expect(searches.sort()).toEqual(
    batches
      .flat()
      .map((code) => 'isrc:' + code)
      .sort(),
  )
  expect(batches.length + searches.length).toBe(quote.catalogueMax)
  const answer = await getPlaylistExplore(matchParams, {}, userId)
  expect(answer.matchJobs).toHaveLength(10)
  expect(await quotePlaylistExplore(matchParams, userId)).toMatchObject({
    rows: 0,
    skips: { recent: 100 },
  })
}, 60000)

it('prices Spotify directly when Sonovault is paused and refuses a changed provider split', async () => {
  await matchingList([candidate(1)])
  const first = await quotePlaylistExplore(matchParams, userId)
  await fixture
    .insert(schema.providerRequestState)
    .values({ provider: 'sonovault', halted: true })
  await expect(
    matchPlaylistExplore(matchParams, userId, first),
  ).rejects.toMatchObject({ response: { statusCode: 409 } })
  const direct = await quotePlaylistExplore(matchParams, userId)
  expect(direct).toMatchObject({
    rows: 1,
    sonovault: 0,
    spotify: 1,
    spotifyMax: 1,
    catalogueMax: 1,
  })
  const { batches, searches } = matchRequests()
  await matchPlaylistExplore(matchParams, userId, direct)
  await finishMatches()
  expect(batches).toEqual([])
  expect(searches).toEqual(['isrc:' + candidate(1).code])
})

it('leaves a skipped rank empty even when rank 101 has a usable code', async () => {
  await fullPage(true)
  const last = await getPlaylistExplore(matchParams, { page: 2, size: 100 })
  expect(last.rows).toHaveLength(1)
  const quote = await quotePlaylistExplore(matchParams, userId)
  expect(quote).toMatchObject({
    rows: 99,
    sonovault: 99,
    skips: { unavailable: 1 },
  })
  await matchPlaylistExplore(matchParams, userId, quote)
  const held = await fixture
    .select({ options: schema.scrapeJob.options })
    .from(schema.scrapeJob)
  expect(
    held.flatMap((job) =>
      z
        .array(z.object({ code: z.string() }))
        .parse(job.options.tracks)
        .map((track) => track.code),
    ),
  ).not.toContain(last.rows[0]?.tidal?.code)
  expect(request).not.toHaveBeenCalled()
})

it('deduplicates recording identities and includes direct name searches in the same approval', async () => {
  const name = lastfmItem('Test Band', 'Direct')
  for (const n of [1, 2, 3]) {
    await playlistTrack(n)
    await storeBranch('lastfm', lastfmKey(n), [name])
    await storeBranch('tidal', tidalOf(n), [
      candidate(1),
      { ...candidate(1), tidalId: suggestionId(4) },
    ])
  }
  await appPlaylist(matchParams.id, ['track-1', 'track-2', 'track-3'])
  const { batches, searches } = matchRequests()
  const quote = await quotePlaylistExplore(matchParams, userId)
  expect(quote).toMatchObject({
    rows: 2,
    sonovault: 1,
    spotify: 1,
    spotifyMax: 2,
    catalogueMax: 3,
  })
  await matchPlaylistExplore(matchParams, userId, quote)
  expect(await quotePlaylistExplore(matchParams, userId)).toMatchObject({
    rows: 0,
    skips: { pending: 2 },
  })
  await finishMatches()
  expect(batches).toEqual([[candidate(1).code]])
  expect(searches).toHaveLength(2)
})

it.each<'rate' | 'disconnect'>(['rate', 'disconnect'])(
  'does not repeat a paid batch after %s, job retry or worker recovery',
  async (failure) => {
    await matchingList([candidate(1)])
    const { batches, searches } = matchRequests(failure)
    const quote = await quotePlaylistExplore(matchParams, userId)
    await matchPlaylistExplore(matchParams, userId, quote)
    await finishMatches()
    expect(batches).toHaveLength(1)
    expect(searches.length).toBeLessThanOrEqual(1)
    if (failure === 'disconnect') expect(searches).toHaveLength(1)
    const count = request.mock.calls.length
    const previous = await jobs()
    for (const job of previous) {
      await expect(retryJob(job.id, userId, false)).rejects.toMatchObject({
        response: { statusCode: 409 },
      })
      await fixture
        .update(schema.scrapeJob)
        .set({ status: 'queued' })
        .where(eq(schema.scrapeJob.id, job.id))
      await run(job.id, job.provider)
    }
    await expect(
      matchPlaylistExplore(matchParams, userId, quote),
    ).rejects.toMatchObject({ response: { statusCode: 409 } })
    expect(await jobs()).toHaveLength(previous.length)
    expect(request).toHaveBeenCalledTimes(count)
  },
)

it('opens without a provider request or a job and counts each list as missing or skipped', async () => {
  await playlistTrack(1)
  await playlistTrack(2)
  await playlistTrack(3, false)
  await appPlaylist('app-1', ['track-1', 'track-2', 'track-3'])
  const result = await getPlaylistExplore(appParams('app-1'))
  expect(request).not.toHaveBeenCalled()
  expect(await jobs()).toEqual([])
  expect(
    result.tracks.map(({ trackId, tidal, lastfm }) => [trackId, tidal, lastfm]),
  ).toEqual([
    ['track-1', 'missing', 'missing'],
    ['track-2', 'missing', 'missing'],
    ['track-3', 'skipped', 'missing'],
  ])
  expect(result.tidal).toMatchObject({
    read: 0,
    missing: 2,
    skipped: 1,
    job: null,
  })
  expect(result.lastfm).toMatchObject({
    read: 0,
    missing: 3,
    skipped: 0,
    job: null,
    budget: {
      budget: { period: 'month', limit: 48000 },
      used: 0,
      remaining: 48000,
    },
  })
  expect(result.rows).toEqual([])
})

it('queues one job per provider and reads each missing list once, first page only', async () => {
  await playlistTrack(1)
  await playlistTrack(2)
  await playlistTrack(3, false)
  await appPlaylist('app-1', ['track-1', 'track-2', 'track-3'])
  const asked = await readPlaylistExplore(appParams('app-1'), userId)
  expect(request).not.toHaveBeenCalled()
  const queued = await jobs()
  expect(queued.map(({ task, status }) => [task, status])).toEqual([
    [TIDAL_PLAYLIST_EXPLORE_TASK, 'queued'],
    [LASTFM_PLAYLIST_EXPLORE_TASK, 'queued'],
  ])
  expect(asked.tidal.job?.status).toBe('queued')
  expect(asked.lastfm.job?.status).toBe('queued')

  const tidalJob = await jobOf(TIDAL_PLAYLIST_EXPLORE_TASK)
  const lastfmJob = await jobOf(LASTFM_PLAYLIST_EXPLORE_TASK)
  await run(tidalJob.id, 'tidal')
  await run(lastfmJob.id, 'lastfm')

  expect(tidalReads()).toEqual([tidalOf(1), tidalOf(2)])
  expect(urls().some((url) => url.searchParams.has('page[cursor]'))).toBe(false)
  expect(lastfmReads()).toEqual([
    ['Band 1', 'Song 1'],
    ['Band 2', 'Song 2'],
    ['Band 3', 'Song 3'],
  ])
  expect(hosts()).toEqual([
    'auth.tidal.com',
    'openapi.tidal.com',
    'ws.audioscrobbler.com',
  ])
  const tidalRows = await branchLists('tidal')
  expect(tidalRows.map(({ branchKey }) => branchKey)).toEqual([
    tidalOf(1),
    tidalOf(2),
  ])
  expect(
    tidalRows.every(({ scrapeJobId }) => scrapeJobId === tidalJob.id),
  ).toBe(true)
  const lastfmRows = await branchLists('lastfm')
  expect(lastfmRows.map(({ branchKey }) => branchKey).sort()).toEqual(
    [1, 2, 3].map(lastfmKey).sort(),
  )
  expect(
    lastfmRows.every(({ scrapeJobId }) => scrapeJobId === lastfmJob.id),
  ).toBe(true)
  expect(
    (await jobs()).map(({ status, errorMessage }) => [status, errorMessage]),
  ).toEqual([
    ['succeeded', null],
    ['succeeded', null],
  ])

  const after = await getPlaylistExplore(appParams('app-1'))
  expect(after.tidal).toMatchObject({ read: 2, missing: 0, skipped: 1 })
  expect(after.lastfm).toMatchObject({ read: 3, missing: 0, skipped: 0 })
})

it('queues only the selected provider and allows the other while a read is active', async () => {
  const { default: routes } = await import('@/routes/playlist-explore')
  const app = createOpenAPIApp().route('/api/v1/playlist-explore', routes)
  app.onError((error, context) => {
    if (error instanceof ServerError)
      return context.json(error.response, error.response.statusCode)
    throw error
  })
  await playlistTrack(1)
  await appPlaylist('app-1', ['track-1'])

  const origin = 'http://localhost:3001'
  const read = (provider: string) =>
    app.request(
      new URL(
        `/api/v1/playlist-explore/library-playlist/app-1/read?provider=${provider}`,
        origin,
      ),
      { method: 'POST', headers: { 'x-test-owner': '1', origin } },
    )
  expect((await read('spotify')).status).toBe(422)
  expect(await jobs()).toEqual([])

  const response = await read('tidal')
  expect(response.status).toBe(200)
  const { data } = createResponseSchema(PlaylistExploreSchema).parse(
    await response.json(),
  )
  expect(data.tidal.job?.status).toBe('queued')
  expect(data.lastfm.job).toBeNull()
  const tidalJob = await jobOf(TIDAL_PLAYLIST_EXPLORE_TASK)
  expect(await jobs()).toHaveLength(1)

  const repeated = await Promise.all([read('lastfm'), read('lastfm')])
  expect(repeated.map(({ status }) => status)).toEqual([200, 200])
  const lastfmJob = await jobOf(LASTFM_PLAYLIST_EXPLORE_TASK)
  expect(await jobs()).toHaveLength(2)
  expect(request).not.toHaveBeenCalled()

  await run(lastfmJob.id, 'lastfm')
  expect(lastfmReads()).toEqual([['Band 1', 'Song 1']])
  expect(tidalReads()).toEqual([])
  expect((await jobOf(TIDAL_PLAYLIST_EXPLORE_TASK)).id).toBe(tidalJob.id)
})

it('starts only Last.fm while TIDAL is cooling down', async () => {
  await playlistTrack(1)
  await appPlaylist('app-1', ['track-1'])
  await fixture.insert(schema.providerRequestState).values({
    provider: 'tidal',
    cooldownUntil: new Date(Date.now() + 60000),
  })
  const params = appParams('app-1')
  const asked = await readPlaylistExplore(params, userId, 'lastfm')
  expect(asked.tidal.job).toBeNull()
  expect(asked.lastfm.job?.status).toBe('queued')
  await expect(
    readPlaylistExplore(params, userId, 'tidal'),
  ).rejects.toMatchObject({
    response: { statusCode: 429 },
  })
  expect(await jobs()).toMatchObject([
    { task: LASTFM_PLAYLIST_EXPLORE_TASK, status: 'queued' },
  ])
  expect(request).not.toHaveBeenCalled()
})

it('reuses stored lists, including one stored by the track Explore', async () => {
  await playlistTrack(1)
  await playlistTrack(2)
  await playlistTrack(3)
  await appPlaylist('app-1', ['track-1', 'track-2', 'track-3'])
  // Track 1's TIDAL list was read by Two hops under its TIDAL ID.
  await storeBranch('tidal', tidalOf(1), [tidalItem(suggestionId(1), 'Kept 1')])
  // Track 2 has a full Last.fm list of its own.
  await storeList('track-2', 'lastfm', [lastfmItem('Kept Band', 'Kept 2')])
  // Track 3's Last.fm list was read by Two hops under its name path.
  await storeBranch('lastfm', lastfmKey(3), [lastfmItem('Kept Band', 'Kept 3')])
  const before = await getPlaylistExplore(appParams('app-1'))
  expect(request).not.toHaveBeenCalled()
  expect(before.tracks.map(({ tidal, lastfm }) => [tidal, lastfm])).toEqual([
    ['read', 'missing'],
    ['missing', 'read'],
    ['missing', 'read'],
  ])
  expect(before.tidal).toMatchObject({ read: 1, missing: 2 })
  expect(before.lastfm).toMatchObject({ read: 2, missing: 1 })

  await readPlaylistExplore(appParams('app-1'), userId)
  await run((await jobOf(TIDAL_PLAYLIST_EXPLORE_TASK)).id, 'tidal')
  await run((await jobOf(LASTFM_PLAYLIST_EXPLORE_TASK)).id, 'lastfm')
  expect(tidalReads()).toEqual([tidalOf(2), tidalOf(3)])
  expect(lastfmReads()).toEqual([['Band 1', 'Song 1']])
})

it('reads 100 Last.fm lists per invocation and continues the same job', async () => {
  const count = 101
  const ids = range(1, count)
  await fixture
    .insert(schema.artist)
    .values(ids.map((n) => ({ id: `artist-band-${n}`, name: `Band ${n}` })))
  await fixture.insert(schema.mediaItem).values(
    ids.map((n) => ({
      id: `track-${n}`,
      slug: `track-${n}`,
      title: `Song ${n}`,
      mediaType: 'track' as const,
      sourceLabel: 'spotify',
      inLibrary: true,
    })),
  )
  await fixture
    .insert(schema.libraryTrack)
    .values(ids.map((n) => ({ mediaItemId: `track-${n}` })))
  await fixture.insert(schema.mediaCredit).values(
    ids.map((n) => ({
      mediaItemId: `track-${n}`,
      artistId: `artist-band-${n}`,
      role: 'artist' as const,
    })),
  )
  await appPlaylist(
    'app-big',
    ids.map((n) => `track-${n}`),
  )
  await readPlaylistExplore(appParams('app-big'), userId)
  // No track has a TIDAL ID: nothing for TIDAL to read.
  const queued = await jobs()
  expect(queued.map(({ task }) => task)).toEqual([LASTFM_PLAYLIST_EXPLORE_TASK])
  const jobId = queued[0]?.id ?? ''

  await run(jobId, 'lastfm')
  expect(lastfmReads()).toHaveLength(100)
  expect(await jobs()).toMatchObject([{ id: jobId, status: 'queued' }])
  expect(await branchLists('lastfm')).toHaveLength(100)
  const midway = await getPlaylistExplore(appParams('app-big'))
  expect(midway.lastfm.job).toMatchObject({ jobId, status: 'queued' })
  expect(midway.lastfm.progress).toMatchObject({ total: count })
  expect(midway.lastfm).toMatchObject({ read: 100, missing: 1 })

  request.mockClear()
  await run(jobId, 'lastfm')
  expect(lastfmReads()).toHaveLength(1)
  expect(await jobs()).toMatchObject([{ id: jobId, status: 'succeeded' }])
  const logs = await fixture
    .select({ message: schema.scrapeJobLog.message })
    .from(schema.scrapeJobLog)
    .where(eq(schema.scrapeJobLog.jobId, jobId))
  expect(logs.map(({ message }) => message)).toContain(
    'Read 101 of 101 Last.fm lists.',
  )
})

it('keeps the lists read before a TIDAL rate limit and reads only the rest next time', async () => {
  await playlistTrack(1)
  await playlistTrack(2)
  await playlistTrack(3)
  await playlistTrack(4)
  await appPlaylist('app-1', ['track-1', 'track-2', 'track-3', 'track-4'])
  tidalAnswer = (tidalId, call) =>
    call === 3 ? rateLimited() : similarPage(tidalId)
  await readPlaylistExplore(appParams('app-1'), userId)
  const first = await jobOf(TIDAL_PLAYLIST_EXPLORE_TASK)
  await run(first.id, 'tidal')
  expect(tidalReads()).toEqual([tidalOf(1), tidalOf(2), tidalOf(3)])
  const failed = await jobOf(TIDAL_PLAYLIST_EXPLORE_TASK)
  expect(failed.status).toBe('failed')
  expect(failed.errorMessage).toMatch(
    /^(Error: )?Read 2 of 4 TIDAL lists\. Provider rate limit reached/,
  )
  expect(
    (await branchLists('tidal')).map(({ branchKey }) => branchKey),
  ).toEqual([tidalOf(1), tidalOf(2)])

  // Once the cooldown has passed, the next read asks for the rest only.
  await fixture
    .delete(schema.providerRequestState)
    .where(eq(schema.providerRequestState.provider, 'tidal'))
  tidalAnswer = similarPage
  request.mockClear()
  const again = await readPlaylistExplore(appParams('app-1'), userId)
  expect(again.tidal).toMatchObject({ read: 2, missing: 2 })
  const second = await jobOf(TIDAL_PLAYLIST_EXPLORE_TASK)
  expect(second.id).not.toBe(first.id)
  await run(second.id, 'tidal')
  expect(tidalReads()).toEqual([tidalOf(3), tidalOf(4)])
  expect((await jobOf(TIDAL_PLAYLIST_EXPLORE_TASK)).status).toBe('succeeded')
  expect(await branchLists('tidal')).toHaveLength(4)
})

it('refuses a read whose Last.fm lists exceed the requests left this month and starts no job', async () => {
  await playlistTrack(1)
  await playlistTrack(2)
  await playlistTrack(3)
  await appPlaylist('app-1', ['track-1', 'track-2', 'track-3'])
  // 47,998 of the 48,000 monthly requests are used: 2 left, 3 needed.
  const requestedAt = new Date()
  const used = 47998
  for (let from = 0; from < used; from += 8000)
    await fixture.insert(schema.providerRequestEvent).values(
      range(from, Math.min(used, from + 8000) - 1).map((n) => ({
        id: `fixture-event-${n}`,
        provider: 'lastfm',
        requestedAt,
      })),
    )
  const refusal = readPlaylistExplore(appParams('app-1'), userId)
  await expect(refusal).rejects.toMatchObject({
    response: { statusCode: 409 },
  })
  await expect(refusal).rejects.toThrow(
    'Last.fm has 2 requests left this month; these lists need 3.',
  )
  expect(await jobs()).toEqual([])
  await expect(
    readPlaylistExplore(appParams('app-1'), userId, 'lastfm'),
  ).rejects.toMatchObject({ response: { statusCode: 409 } })
  const tidalOnly = await readPlaylistExplore(
    appParams('app-1'),
    userId,
    'tidal',
  )
  expect(tidalOnly.tidal.job?.status).toBe('queued')
  expect(tidalOnly.lastfm.job).toBeNull()
  expect(await jobs()).toMatchObject([
    { task: TIDAL_PLAYLIST_EXPLORE_TASK, status: 'queued' },
  ])
  expect(request).not.toHaveBeenCalled()
})

it('ranks suggestions by how many playlist tracks name them and shows the evidence', async () => {
  await playlistTrack(1)
  await playlistTrack(2)
  await playlistTrack(3)
  await reference('track-1', 'spotify', 'isrc', 'QZFX20000001')
  await appPlaylist('app-1', ['track-1', 'track-2', 'track-3'])
  const s = (n: number) => tidalItem(suggestionId(n), `Suggestion ${n}`)
  await storeBranch('tidal', tidalOf(1), [
    s(1),
    s(4),
    s(2),
    // The playlist's own tracks: track 2 by TIDAL ID, track 1 by ISRC under
    // another ID, track 3 by artist and title.
    tidalItem(tidalOf(2), 'Song 2', { artists: ['Band 2'] }),
    tidalItem('819991', 'Song 1 (Remastered)', { code: 'QZFX20000001' }),
    tidalItem('819993', 'Song 3', { artists: ['Band 3'] }),
  ])
  await storeBranch('tidal', tidalOf(2), [s(2), s(1)])
  await storeBranch('tidal', tidalOf(3), [s(3), s(1)])
  // Last.fm only: one named by all three tracks' lists, one by two.
  const wide = lastfmItem('Wide Band', 'Wide Song')
  const pair = lastfmItem('Pair Band', 'Pair Song')
  await storeBranch('lastfm', lastfmKey(1), [wide, pair])
  await storeBranch('lastfm', lastfmKey(2), [pair, wide])
  await storeBranch('lastfm', lastfmKey(3), [wide])

  const result = await getPlaylistExplore(appParams('app-1'), { size: 50 })
  expect(request).not.toHaveBeenCalled()
  const label = (row: (typeof result.rows)[number]) =>
    row.tidal?.tidalId ?? row.lastfm?.title
  expect(result.rows.map(label)).toEqual([
    suggestionId(1),
    'Wide Song',
    suggestionId(2),
    suggestionId(3),
    suggestionId(4),
  ])
  expect(result.total).toBe(5)
  const shown = JSON.stringify(result.rows)
  for (const own of [tidalOf(2), '819991', '819993', 'Pair Song'])
    expect(shown).not.toContain(own)
  expect(result.rows[0]?.evidence).toEqual({
    tracks: 3,
    sources: 1,
    links: 3,
    tidal: [
      { track: 0, position: 1 },
      { track: 1, position: 2 },
      { track: 2, position: 2 },
    ],
    lastfm: [],
  })
  expect(result.rows[1]?.evidence).toEqual({
    tracks: 3,
    sources: 1,
    links: 3,
    tidal: [],
    lastfm: [
      { track: 0, position: 1 },
      { track: 1, position: 2 },
      { track: 2, position: 1 },
    ],
  })
  expect(result.rows[2]?.evidence).toMatchObject({
    tracks: 2,
    tidal: [
      { track: 0, position: 3 },
      { track: 1, position: 1 },
    ],
  })
  expect(result.rows[3]?.evidence.tidal).toEqual([{ track: 2, position: 1 }])
  expect(result.rows[4]?.evidence.tidal).toEqual([{ track: 0, position: 2 }])

  const page = await getPlaylistExplore(appParams('app-1'), {
    size: 2,
    page: 2,
  })
  expect(page.rows.map(label)).toEqual([suggestionId(2), suggestionId(3)])
  expect(page.total).toBe(5)
})

it('reads an imported playlist the same way', async () => {
  await playlistTrack(1)
  await playlistTrack(2, false)
  await fixture.insert(schema.playlist).values({
    id: 'imported-1',
    name: 'Imported fixture',
    kind: 'playlist',
    source: 'spotify',
    addedToLibrary: true,
  })
  await fixture.insert(schema.playlistItem).values([
    { playlistId: 'imported-1', mediaItemId: 'track-1', position: 0 },
    { playlistId: 'imported-1', mediaItemId: 'track-2', position: 1 },
  ])
  const params = { kind: 'playlist' as const, id: 'imported-1' }
  const before = await getPlaylistExplore(params)
  expect(request).not.toHaveBeenCalled()
  expect(
    before.tracks.map(({ trackId, tidal, lastfm }) => [trackId, tidal, lastfm]),
  ).toEqual([
    ['track-1', 'missing', 'missing'],
    ['track-2', 'skipped', 'missing'],
  ])
  await readPlaylistExplore(params, userId)
  await run((await jobOf(TIDAL_PLAYLIST_EXPLORE_TASK)).id, 'tidal')
  await run((await jobOf(LASTFM_PLAYLIST_EXPLORE_TASK)).id, 'lastfm')
  expect(tidalReads()).toEqual([tidalOf(1)])
  expect(lastfmReads()).toEqual([
    ['Band 1', 'Song 1'],
    ['Band 2', 'Song 2'],
  ])
  const after = await getPlaylistExplore(params)
  expect(after.tidal).toMatchObject({ read: 1, missing: 0, skipped: 1 })
  expect(after.lastfm).toMatchObject({ read: 2, missing: 0 })
  const count = request.mock.calls.length
  const quote = await quotePlaylistExplore(params, userId)
  expect(quote).toMatchObject({ rows: 2, sonovault: 2 })
  expect(await matchPlaylistExplore(params, userId, quote)).toHaveLength(1)
  expect(request).toHaveBeenCalledTimes(count)
})

async function publicPlaylistWithUnlinkedEntry() {
  await playlistTrack(1)
  await fixture.insert(schema.playlist).values({
    id: 'public-1',
    name: 'Public fixture',
    kind: 'playlist',
    catalogProvider: 'spotify',
  })
  const origin = {
    provider: 'soundcharts',
    operation: 'playlist-contents',
    subjectKind: 'playlist',
    subjectId: 'public-1',
    observedAt: new Date('2026-01-02T00:00:00Z'),
  }
  const version = 'fixture-version'
  await fixture.insert(schema.catalogObservation).values([
    {
      ...origin,
      id: 'public-entry-1',
      targetKind: 'playlist-entry',
      targetId: 'public-entry-1',
      relationshipRole: 'playlist_entry',
      position: 1,
      details: {
        version,
        trackId: 'track-1',
        title: 'Song 1',
        artist: 'Band 1',
        isrc: null,
      },
    },
    {
      ...origin,
      id: 'public-entry-2',
      targetKind: 'playlist-entry',
      targetId: 'public-entry-2',
      relationshipRole: 'playlist_entry',
      position: 2,
      details: {
        version,
        trackId: 'not-in-library',
        title: 'Outside Song',
        artist: 'Outside Band',
        isrc: 'QZFX20000099',
      },
    },
    {
      ...origin,
      id: 'public-snapshot',
      targetKind: 'playlist',
      targetId: 'public-1',
      relationshipRole: 'playlist_snapshot',
      details: { version, complete: true, total: 2 },
    },
  ])
  return { kind: 'playlist' as const, id: 'public-1' }
}

it('uses the ISRC of an unlinked public entry without importing the track', async () => {
  const params = await publicPlaylistWithUnlinkedEntry()
  await configureSoundcharts()
  const recording = randomUUID()
  const results = () =>
    getPlaylistOverlap(params, PlaylistOverlapQuerySchema.parse({}), userId)
  const initial = await results()
  expect(initial).toMatchObject({ lookups: 1, pending: 1 })
  const playlist = {
    uuid: randomUUID(),
    identifier: 'p'.repeat(22),
    platform: 'spotify',
    name: 'Another playlist',
  }
  request.mockImplementation(async (input) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    if (url.hostname === 'account.soundcharts.com')
      return Response.json({
        token_type: 'Bearer',
        access_token: 'fixture',
        expires_in: 3600,
      })
    if (url.pathname.endsWith('/by-isrc/QZFX20000099'))
      return Response.json({
        object: {
          uuid: recording,
          name: 'Outside Song',
          creditName: 'Outside Band',
          isrc: { value: 'QZFX20000099' },
        },
      })
    expect(url.pathname).toContain(
      '/' + recording + '/playlist/current/spotify',
    )
    return Response.json({
      related: { uuid: recording },
      items: [{ position: 2, playlist }],
      page: { offset: 0, limit: 1, total: 1 },
    })
  })
  const job = await readPlaylistOverlap(params, userId, initial.confirmation)
  await run(job.jobId, 'soundcharts')
  expect((await jobOf(PLAYLIST_OVERLAP_TASK)).status).toBe('succeeded')
  const after = await results()
  expect(after).toMatchObject({
    pending: 0,
    items: [
      { name: playlist.name, links: 1, evidence: [{ track: 1, position: 2 }] },
    ],
  })
  expect(after.tracks[1]).toMatchObject({
    id: null,
    title: 'Outside Song',
    state: 'read',
  })
  expect(
    await fixture
      .select({ id: schema.libraryTrack.mediaItemId })
      .from(schema.libraryTrack),
  ).toEqual([{ id: 'track-1' }])
})

it('reads a public playlist, asking Last.fm for an entry outside the library by its snapshot names', async () => {
  const params = await publicPlaylistWithUnlinkedEntry()
  const before = await getPlaylistExplore(params)
  expect(request).not.toHaveBeenCalled()
  expect(
    before.tracks.map(({ trackId, title, artists, tidal, lastfm }) => [
      trackId,
      title,
      artists,
      tidal,
      lastfm,
    ]),
  ).toEqual([
    ['track-1', 'Song 1', ['Band 1'], 'missing', 'missing'],
    [null, 'Outside Song', ['Outside Band'], 'skipped', 'missing'],
  ])
  await readPlaylistExplore(params, userId)
  await run((await jobOf(TIDAL_PLAYLIST_EXPLORE_TASK)).id, 'tidal')
  await run((await jobOf(LASTFM_PLAYLIST_EXPLORE_TASK)).id, 'lastfm')
  expect(tidalReads()).toEqual([tidalOf(1)])
  expect(lastfmReads()).toEqual([
    ['Band 1', 'Song 1'],
    ['Outside Band', 'Outside Song'],
  ])
  const after = await getPlaylistExplore(params)
  expect(after.tracks.map(({ tidal, lastfm }) => [tidal, lastfm])).toEqual([
    ['read', 'read'],
    ['skipped', 'read'],
  ])
  const count = request.mock.calls.length
  const quote = await quotePlaylistExplore(params, userId)
  expect(quote).toMatchObject({ rows: 2, sonovault: 2 })
  await fixture
    .update(schema.catalogObservation)
    .set({
      details: sql`jsonb_set(${schema.catalogObservation.details},'{version}','"next-version"')`,
    })
    .where(eq(schema.catalogObservation.subjectId, 'public-1'))
  await expect(
    matchPlaylistExplore(params, userId, quote),
  ).rejects.toMatchObject({ response: { statusCode: 409 } })
  expect(
    await matchPlaylistExplore(
      params,
      userId,
      await quotePlaylistExplore(params, userId),
    ),
  ).toHaveLength(1)
  expect(request).toHaveBeenCalledTimes(count)
})

it("reads the snapshot of the owner's chosen provider, not the newest one", async () => {
  await fixture.insert(schema.playlist).values({
    id: 'public-2',
    name: 'Chosen fixture',
    kind: 'playlist',
    catalogProvider: 'spotify',
  })
  // The owner chose Soundcharts; the newer snapshot is from the default
  // provider, which they did not choose.
  await fixture.insert(schema.catalogObservation).values({
    id: playlistChoiceId(userId, 'public-2'),
    targetKind: 'playlist-reader',
    targetId: 'public-2',
    operation: 'playlist-listing-choice',
    provider: 'soundcharts',
  })
  const snapshot = (
    provider: string,
    version: string,
    observedAt: Date,
    entries: readonly [string, string][],
  ) => [
    ...entries.map(([title, artist], index) => ({
      id: `${version}-entry-${index + 1}`,
      provider,
      operation: 'playlist-contents',
      subjectKind: 'playlist',
      subjectId: 'public-2',
      observedAt,
      targetKind: 'playlist-entry',
      targetId: `${version}-entry-${index + 1}`,
      relationshipRole: 'playlist_entry',
      position: index + 1,
      details: {
        version,
        trackId: `${version}-not-in-library-${index + 1}`,
        title,
        artist,
        isrc: null,
      },
    })),
    {
      id: `${version}-snapshot`,
      provider,
      operation: 'playlist-contents',
      subjectKind: 'playlist',
      subjectId: 'public-2',
      observedAt,
      targetKind: 'playlist',
      targetId: 'public-2',
      relationshipRole: 'playlist_snapshot',
      details: { version, complete: true, total: entries.length },
    },
  ]
  await fixture.insert(schema.catalogObservation).values([
    ...snapshot(
      'soundcharts',
      'chosen-version',
      new Date('2026-01-02T00:00:00Z'),
      [
        ['Chosen Song 1', 'Chosen Band'],
        ['Chosen Song 2', 'Chosen Band'],
      ],
    ),
    ...snapshot(
      'groundsocial',
      'newer-version',
      new Date('2026-01-03T00:00:00Z'),
      [['Newer Song', 'Newer Band']],
    ),
  ])
  const params = { kind: 'playlist' as const, id: 'public-2' }
  const before = await getPlaylistExplore(params, {}, userId)
  expect(before.tracks.map(({ title, position }) => [title, position])).toEqual(
    [
      ['Chosen Song 1', 1],
      ['Chosen Song 2', 2],
    ],
  )
  await readPlaylistExplore(params, userId)
  await run((await jobOf(LASTFM_PLAYLIST_EXPLORE_TASK)).id, 'lastfm')
  expect(lastfmReads()).toEqual([
    ['Chosen Band', 'Chosen Song 1'],
    ['Chosen Band', 'Chosen Song 2'],
  ])
})

it('uses the current smart music view in Browse order for Explore and Listening', async () => {
  await playlistTrack(1)
  await playlistTrack(2)
  await playlistTrack(3)
  await fixture.insert(schema.libraryPlaylist).values({
    id: 'smart-1',
    library: 'tracks',
    type: 'smart',
    name: 'Smart fixture',
    view: {
      q: 'Song',
      sortBy: 'title',
      direction: 'desc',
      limitResults: '2',
      groupRecordings: 'true',
    },
  })
  const params = appParams('smart-1')
  const before = await getPlaylistExplore(params)
  expect(
    before.tracks.map(({ trackId, position }) => [trackId, position]),
  ).toEqual([
    ['track-3', 1],
    ['track-2', 2],
  ])
  await fixture.execute(sql`
    insert into lastfm_track_link (username,artist_key,track_key,track_media_item_id,strategy)
    values ('fixture','band','one','track-1','manual'), ('fixture','band','two','track-2','manual');
    insert into lastfm_scrobble (id,username,artist_key,track_key,artist_name,track_name,listened_at)
    values ('play-1','fixture','band','one','Band','One','2026-01-01'),
           ('play-2','fixture','band','two','Band','Two','2026-01-02');
  `)
  const listening = () =>
    getPlaylistListeningSeries(
      params.id,
      new Date('2026-01-10'),
      undefined,
      'library',
    )
  expect((await listening()).total).toBe(1)
  await playlistTrack(4)
  expect((await listening()).total).toBe(0)
  expect(
    (await getPlaylistExplore(params)).tracks.map(({ trackId }) => trackId),
  ).toEqual(['track-4', 'track-3'])
  expect(await jobs()).toEqual([])
  expect(request).not.toHaveBeenCalled()
})

it('expands album tracklists in order and counts each recording once', async () => {
  for (const n of [1, 2, 3]) await playlistTrack(n)
  await fixture.execute(sql`
    insert into media_item (id,slug,title,media_type,source_label,in_library)
      values ('album-1','album-1','Album A','album','spotify',true),
             ('album-2','album-2','Album B','album','spotify',true);
    insert into album (media_item_id) values ('album-1'), ('album-2');
    update library_track set version_group_id='group-1' where media_item_id in ('track-1','track-3');
    insert into track (id,album_media_item_id,track_media_item_id,title,position)
      values ('a','album-1','track-1','Song 1',1), ('b','album-1','track-2','Song 2',2),
             ('c','album-2','track-2','Song 2',1), ('d','album-2','track-3','Song 3',2);
    insert into lastfm_scrobble (id,username,artist_key,track_key,artist_name,track_name,listened_at,album_media_item_id)
      values ('play-1','fixture','band','one','Band','One','2026-01-01','album-1'),
             ('play-2','fixture','band','two','Band','Two','2026-01-02','album-2');
  `)
  await fixture.insert(schema.libraryPlaylist).values({
    id: 'albums',
    type: 'playlist',
    library: 'albums',
    name: 'Album list',
  })
  await fixture.insert(schema.libraryPlaylistEntry).values({
    id: 'entry-1',
    playlistId: 'albums',
    mediaItemId: 'album-1',
    position: 1,
    batchId: 'batch',
  })
  await fixture.insert(schema.libraryPlaylist).values({
    id: 'smart-albums',
    type: 'smart',
    library: 'albums',
    name: 'Album view',
    view: { sortBy: 'title', direction: 'desc' },
  })
  const tracks = async (id: string) =>
    (await getPlaylistExplore(appParams(id))).tracks.map(
      ({ trackId, position }) => [trackId, position],
    )
  expect(await tracks('albums')).toEqual([
    ['track-1', 1],
    ['track-2', 2],
  ])
  expect(await tracks('smart-albums')).toEqual([
    ['track-2', 1],
    ['track-3', 2],
  ])
  const listening = (id: string) =>
    getPlaylistListeningSeries(id, new Date('2026-01-10'), undefined, 'library')
  expect((await listening('albums')).total).toBe(1)
  expect((await listening('smart-albums')).total).toBe(2)
  await fixture.insert(schema.playlist).values({
    id: 'legacy',
    name: 'Legacy',
    kind: 'playlist',
    source: 'spotify',
    addedToLibrary: true,
  })
  await fixture.insert(schema.playlistItem).values({
    playlistId: 'legacy',
    mediaItemId: 'album-1',
    position: 0,
  })
  const imported = () => getPlaylistExplore({ kind: 'playlist', id: 'legacy' })
  expect((await imported()).tracks.map(({ trackId }) => trackId)).toEqual([
    'track-1',
    'track-2',
  ])
  await fixture
    .delete(schema.track)
    .where(eq(schema.track.albumMediaItemId, 'album-1'))
  await fixture
    .update(schema.libraryTrack)
    .set({ albumMediaItemId: 'album-1' })
    .where(eq(schema.libraryTrack.mediaItemId, 'track-3'))
  expect((await imported()).tracks.map(({ trackId }) => trackId)).toEqual([
    'track-3',
  ])
  expect(await jobs()).toEqual([])
  expect(request).not.toHaveBeenCalled()
})

it('pins smart playlist read requests to the lists chosen before a view change', async () => {
  await playlistTrack(1)
  await playlistTrack(2)
  await fixture.insert(schema.libraryPlaylist).values({
    id: 'smart',
    library: 'tracks',
    type: 'smart',
    name: 'Smart',
    view: { q: 'Song 1' },
  })
  await readPlaylistExplore(appParams('smart'), userId, 'lastfm')
  await fixture
    .update(schema.libraryPlaylist)
    .set({ view: { q: 'Song' } })
    .where(eq(schema.libraryPlaylist.id, 'smart'))
  await run((await jobOf(LASTFM_PLAYLIST_EXPLORE_TASK)).id, 'lastfm')
  expect(lastfmReads()).toEqual([['Band 1', 'Song 1']])
})
