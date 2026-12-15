import '@hono/zod-openapi'
import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { eq, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { SONOVAULT_SIMILAR_LOOKUP_TASK } from '@repo/schemas/sonovault'
import {
  LASTFM_SIMILAR_HOPS_TASK,
  LastfmSuggestionSchema,
  SimilarBranchResultSchema,
  SPOTIFY_SIMILAR_LOOKUP_TASK,
  TIDAL_SIMILAR_HOPS_TASK,
  TidalSuggestionSchema,
  type LastfmSuggestion,
  type TidalSuggestion,
} from '@repo/schemas/tidal'
import type { TrackPlaybackSimilar } from '@repo/schemas/track-playlist-additions'
import { env } from '@/env'
import { ServerError } from '@/lib/error'
import { clearTidalTokenCache } from '@/lib/tidal-api'
import { slugifyParts } from '@/lib/media-utils'
import { createOpenAPIApp } from '@/lib/openapi'
import { lastfmPlugin } from '@/plugins/builtin/lastfm'
import { sonovaultPlugin } from '@/plugins/builtin/sonovault'
import { spotifyPlugin } from '@/plugins/builtin/spotify'
import { tidalPlugin } from '@/plugins/builtin/tidal'
import * as schema from '@/schemas/db'

const database = `similar_hops_${randomUUID().replaceAll('-', '')}`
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
// Spotify and Sonovault are loaded, so a paid lookup could be queued and
// sent; the tests show that none is.
vi.mock('@/plugins/registry', () => ({
  getScrapePlugin: async (id: string) =>
    id === 'tidal'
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

import {
  getSimilarBranch,
  getSimilarHops,
  refreshSimilarBranch,
  refreshSimilarHops,
} from '@/services/similar-hops'
import { checkSpotifyTrackPlaylistAddition } from '@/services/spotify-playlist-pending-additions'
import * as tidalSimilarLookup from '@/services/tidal-similar-lookup'

type BranchInput = Parameters<typeof getSimilarBranch>[0]

const userId = 'fixture-owner'
const branchResponse = z.object({ data: SimilarBranchResultSchema })
const seed = 'seed-track'
const seedTidalId = '900000'
const seedIsrc = 'QZFX22900000'
const branchId = (n: number) => String(910000 + n)
const hopId = (n: number, k: number) => String(940000 + n * 100 + k)
const hopIsrc = (n: number, k: number) => `QZFX2${3000000 + n * 100 + k}`
const range = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, index) => from + index)

const tidalTrack = (id: string, title: string, code: string) => ({
  id,
  type: 'tracks',
  attributes: {
    title,
    isrc: code,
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

/** A branch track's first page of similar tracks, with a next page offered. */
const hopPage = (tidalId: string) => {
  const n = Number(tidalId) - 910000
  const tracks = range(1, 3).map((k) =>
    tidalTrack(hopId(n, k), `Hop ${n}.${k}`, hopIsrc(n, k)),
  )
  return Response.json({
    data: tracks.map(({ id, type }) => ({ id, type })),
    included: [
      ...tracks,
      { id: '700001', type: 'artists', attributes: { name: 'Hop Band' } },
    ],
    links: {
      self: '/similar',
      next: `/tracks/${tidalId}/relationships/similarTracks?page%5Bcursor%5D=cursor-1`,
      meta: { nextCursor: 'cursor-1' },
    },
  })
}

type Similar = { name: string; artist: string }
/** What the mocked `track.getSimilar` answers, by `artist|track`. */
let lastfmAnswers = new Map<
  string,
  Similar[] | { error: number; message: string }
>()
/** Answers TIDAL's similar tracks of one branch; the call counts from 1. */
let tidalAnswer: (tidalId: string, call: number) => Response = hopPage

const lastfmUrl = (artist: string, track: string) =>
  `https://www.last.fm/music/${encodeURIComponent(artist).replaceAll('%20', '+')}/_/${encodeURIComponent(track).replaceAll('%20', '+')}`

const urls = () =>
  request.mock.calls.map(
    ([input]) => new URL(input instanceof Request ? input.url : String(input)),
  )

const similarTracksPath = /^\/v2\/tracks\/(\d+)\/relationships\/similarTracks$/

/** The TIDAL ID of each similar-tracks request, in order. */
const tidalReads = () =>
  urls().flatMap((url) => {
    const match = similarTracksPath.exec(url.pathname)
    return url.hostname === 'openapi.tidal.com' && match?.[1] ? [match[1]] : []
  })

const lastfmReads = () =>
  urls().filter((url) => url.searchParams.get('method') === 'track.getSimilar')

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
      const key = `${url.searchParams.get('artist')}|${url.searchParams.get('track')}`
      const answer = lastfmAnswers.get(key) ?? []
      if (!Array.isArray(answer)) return Response.json(answer)
      return Response.json({
        similartracks: {
          track: answer.map((item, index) => ({
            name: item.name,
            playcount: 1000 - index,
            match: Math.max(0, 1 - index / 100),
            url: lastfmUrl(item.artist, item.name),
            streamable: { '#text': '0', fulltrack: '0' },
            artist: {
              name: item.artist,
              url: `https://www.last.fm/music/${encodeURIComponent(item.artist)}`,
            },
            image: [],
          })),
          '@attr': { artist: url.searchParams.get('artist') },
        },
      })
    }
    throw new Error(`Unexpected request ${url.href}`)
  })
}

async function track(
  id: string,
  title: string,
  artist: string,
  {
    inLibrary = true,
    versionGroupId = null,
  }: { inLibrary?: boolean; versionGroupId?: string | null } = {},
) {
  await fixture.insert(schema.mediaItem).values({
    id,
    slug: slugifyParts(id),
    title,
    mediaType: 'track',
    sourceLabel: 'spotify',
    inLibrary,
  })
  if (inLibrary)
    await fixture
      .insert(schema.libraryTrack)
      .values({ mediaItemId: id, versionGroupId })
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

/** The seed's first TIDAL results 1..count, stored out of position order. */
const seedTidalItems = (count: number) =>
  range(1, count)
    .reverse()
    .map((n) =>
      tidalItem(branchId(n), `Branch ${n}`, {
        catalogPosition: n,
        code: hopIsrc(0, n),
      }),
    )

const seedLastfmItems = (count: number) =>
  range(1, count).map((n) => lastfmItem(`Branch Band ${n}`, `Branch Song ${n}`))

async function storeList(
  mediaItemId: string,
  provider: 'tidal' | 'lastfm',
  items: readonly (TidalSuggestion | LastfmSuggestion)[],
  readAt = new Date('2026-01-01T00:00:00Z'),
) {
  await fixture.insert(schema.tidalSimilar).values({
    mediaItemId,
    provider,
    kind: 'track',
    items: [...items],
    readAt,
  })
}

async function storeBranch(
  provider: 'tidal' | 'lastfm',
  branchKey: string,
  items: readonly (TidalSuggestion | LastfmSuggestion)[],
  readAt = new Date('2026-02-01T00:00:00Z'),
) {
  await fixture
    .insert(schema.similarBranchList)
    .values({ provider, branchKey, items: [...items], readAt })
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
      task: sql<string>`${schema.scrapeJob.options}->>'task'`,
      status: schema.scrapeJob.status,
    })
    .from(schema.scrapeJob)
    .orderBy(schema.scrapeJob.createdAt)

let tidalMinTimeMs = 0
let lastfmMinTimeMs = 0
beforeAll(async () => {
  vi.stubGlobal('fetch', request)
  // Request spacing has its own tests; these read 20 lists at a time.
  tidalMinTimeMs = tidalPlugin.manifest.rateLimit.minTimeMs
  lastfmMinTimeMs = lastfmPlugin.manifest.rateLimit.minTimeMs
  tidalPlugin.manifest.rateLimit.minTimeMs = 0
  lastfmPlugin.manifest.rateLimit.minTimeMs = 0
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
  await pool.end()
  await admin.query(`drop database if exists ${database}`)
  await admin.end()
  vi.unstubAllGlobals()
})

beforeEach(async () => {
  vi.restoreAllMocks()
  clearTidalTokenCache()
  lastfmAnswers = new Map()
  tidalAnswer = hopPage
  request.mockReset()
  mockProviders()
  await fixture.delete(schema.similarBranchList)
  await fixture.delete(schema.scrapeJob)
  await fixture.delete(schema.mediaItem)
  await fixture.delete(schema.artist)
  await fixture.delete(schema.providerRequestState)
  await fixture.delete(schema.providerRequestEvent)
  await track(seed, 'Seed Song', 'Seed Band')
  await reference(seed, 'tidal', 'track', seedTidalId)
  await reference(seed, 'spotify', 'isrc', seedIsrc)
})

it('reads the first page of the first 20 TIDAL results only, one request each, and stores each by TIDAL ID', async () => {
  await storeList(seed, 'tidal', seedTidalItems(25))
  const lookup = vi.spyOn(tidalSimilarLookup, 'lookupTidalSimilar')
  const result = await refreshSimilarHops(
    { id: seed, provider: 'tidal' },
    userId,
  )
  const first20 = range(1, 20).map(branchId)
  // Depth two: the 20 branches in position order, nothing their lists name.
  expect(tidalReads()).toEqual(first20)
  expect(lookup).toHaveBeenCalledTimes(20)
  for (const [, , input] of lookup.mock.calls)
    expect(input).toMatchObject({ kind: 'track', pages: 1 })
  // TIDAL offered a next page every time; none was asked for.
  expect(urls().some((url) => url.searchParams.has('page[cursor]'))).toBe(false)
  expect(result.tidal.job?.status).toBe('succeeded')
  const rows = await branchLists('tidal')
  expect(rows.map(({ branchKey }) => branchKey)).toEqual(first20)
  for (const row of rows) {
    const n = Number(row.branchKey) - 910000
    expect(row.known).toBe(true)
    expect(row.scrapeJobId).toBe(result.tidal.job?.jobId)
    expect(
      TidalSuggestionSchema.array()
        .parse(row.items)
        .map(({ tidalId }) => tidalId),
    ).toEqual(range(1, 3).map((k) => hopId(n, k)))
  }
  expect(result.tidal.branches.map(({ key }) => key)).toEqual(first20)
  expect(result.tidal.branches.every(({ readAt }) => readAt !== null)).toBe(
    true,
  )
  expect(result.tidalItems).toHaveLength(60)

  // Everything is stored: a second read asks TIDAL nothing.
  request.mockClear()
  await refreshSimilarHops({ id: seed, provider: 'tidal' }, userId)
  expect(tidalReads()).toEqual([])
})

it('does not read a branch again whose list is stored, in either table', async () => {
  await track('catalog-3', 'Branch 3', 'Branch Band', { inLibrary: false })
  await track('library-4', 'Branch 4', 'Branch Band')
  await reference('library-4', 'tidal', 'track', branchId(4))
  const items = seedTidalItems(25).map((item) =>
    item.tidalId === branchId(3)
      ? { ...item, catalogMediaItemId: 'catalog-3' }
      : item,
  )
  await storeList(seed, 'tidal', items)
  // Branches 1 and 2 were read by Two hops for another seed.
  await storeBranch('tidal', branchId(1), [tidalItem(hopId(1, 1), 'Hop 1.1')])
  await storeBranch('tidal', branchId(2), [tidalItem(hopId(2, 1), 'Hop 2.1')])
  // Branch 3 (by its catalog track) and branch 4 (by its library track)
  // have full lists of their own.
  const fullRead = new Date('2026-03-01T00:00:00Z')
  await storeList(
    'catalog-3',
    'tidal',
    range(1, 25).map((k) =>
      tidalItem(hopId(3, k), `Hop 3.${k}`, { catalogPosition: k }),
    ),
    fullRead,
  )
  await storeList(
    'library-4',
    'tidal',
    range(1, 2).map((k) => tidalItem(hopId(4, k), `Hop 4.${k}`)),
    fullRead,
  )

  const before = await getSimilarHops({ id: seed })
  expect(request).not.toHaveBeenCalled()
  const readAt = new Map(
    before.tidal.branches.map(({ key, readAt }) => [key, readAt]),
  )
  expect(readAt.get(branchId(1))).toBe('2026-02-01T00:00:00.000Z')
  expect(readAt.get(branchId(2))).toBe('2026-02-01T00:00:00.000Z')
  expect(readAt.get(branchId(3))).toBe(fullRead.toISOString())
  expect(readAt.get(branchId(4))).toBe(fullRead.toISOString())
  // The cost of a read: the branches with no stored list.
  expect(before.tidal.branches.filter((branch) => !branch.readAt)).toHaveLength(
    16,
  )
  // A full list counts its first page only.
  expect(
    before.tidal.branches.find(({ key }) => key === branchId(3))?.rows,
  ).toHaveLength(20)

  const after = await refreshSimilarHops(
    { id: seed, provider: 'tidal' },
    userId,
  )
  expect(tidalReads()).toEqual(range(5, 20).map(branchId))
  expect(
    (await branchLists('tidal')).map(({ branchKey }) => branchKey),
  ).toEqual([1, 2, ...range(5, 20)].map(branchId))
  expect(after.tidal.branches.every(({ readAt }) => readAt !== null)).toBe(true)
})

it('keeps the lists read before a TIDAL rate limit and reads only the rest next time', async () => {
  await storeList(seed, 'tidal', seedTidalItems(20))
  tidalAnswer = (tidalId, call) =>
    call === 6
      ? Response.json(
          { errors: [{ status: '429', code: 'RATE_LIMITED' }] },
          { status: 429 },
        )
      : hopPage(tidalId)
  await expect(
    refreshSimilarHops({ id: seed, provider: 'tidal' }, userId),
  ).rejects.toMatchObject({ response: { statusCode: 429 } })
  expect(tidalReads()).toEqual(range(1, 6).map(branchId))
  expect(
    (await branchLists('tidal')).map(({ branchKey }) => branchKey),
  ).toEqual(range(1, 5).map(branchId))
  expect(await jobs()).toMatchObject([
    { task: TIDAL_SIMILAR_HOPS_TASK, status: 'failed' },
  ])
  const [gate] = await fixture
    .select({ cooldownUntil: schema.providerRequestState.cooldownUntil })
    .from(schema.providerRequestState)
    .where(eq(schema.providerRequestState.provider, 'tidal'))
  expect(gate?.cooldownUntil?.getTime()).toBeGreaterThan(Date.now())

  // Once the cooldown has passed, the next read asks for the rest only.
  await fixture
    .delete(schema.providerRequestState)
    .where(eq(schema.providerRequestState.provider, 'tidal'))
  tidalAnswer = hopPage
  request.mockClear()
  const result = await refreshSimilarHops(
    { id: seed, provider: 'tidal' },
    userId,
  )
  expect(tidalReads()).toEqual(range(6, 20).map(branchId))
  expect(result.tidal.job?.status).toBe('succeeded')
  expect(await branchLists('tidal')).toHaveLength(20)
})

it('makes no Sonovault or Spotify request and queues no paid lookup', async () => {
  await storeList(seed, 'tidal', seedTidalItems(20))
  await storeList(seed, 'lastfm', seedLastfmItems(20))
  for (const n of range(1, 20))
    lastfmAnswers.set(`Branch Band ${n}|Branch Song ${n}`, [
      { name: `Hop Song ${n}`, artist: 'Hop Band' },
    ])
  await refreshSimilarHops({ id: seed, provider: 'tidal' }, userId)
  await refreshSimilarHops({ id: seed, provider: 'lastfm' }, userId)
  expect(tidalReads()).toHaveLength(20)
  expect(lastfmReads()).toHaveLength(20)
  expect([...new Set(urls().map(({ hostname }) => hostname))].sort()).toEqual([
    'auth.tidal.com',
    'openapi.tidal.com',
    'ws.audioscrobbler.com',
  ])
  const queued = await jobs()
  expect(queued.map(({ task }) => task)).toEqual([
    TIDAL_SIMILAR_HOPS_TASK,
    LASTFM_SIMILAR_HOPS_TASK,
  ])
  expect(queued.map(({ task }) => task)).not.toContain(
    SPOTIFY_SIMILAR_LOOKUP_TASK,
  )
  expect(queued.map(({ task }) => task)).not.toContain(
    SONOVAULT_SIMILAR_LOOKUP_TASK,
  )
})

it("reads up to 100 Last.fm tracks for each of the seed's 20 strongest results and stores an unknown one as empty", async () => {
  const seedItems = seedLastfmItems(30)
  await storeList(seed, 'lastfm', seedItems)
  for (const n of range(1, 20))
    lastfmAnswers.set(`Branch Band ${n}|Branch Song ${n}`, [
      { name: `Hop Song ${n}`, artist: 'Hop Band' },
      { name: `Hop Song ${n}b`, artist: 'Hop Band' },
    ])
  lastfmAnswers.set('Branch Band 7|Branch Song 7', {
    error: 6,
    message: 'Track not found',
  })
  const result = await refreshSimilarHops(
    { id: seed, provider: 'lastfm' },
    userId,
  )
  const reads = lastfmReads()
  expect(
    reads.map((url) => [
      url.searchParams.get('artist'),
      url.searchParams.get('track'),
      url.searchParams.get('limit'),
    ]),
  ).toEqual(
    range(1, 20).map((n) => [`Branch Band ${n}`, `Branch Song ${n}`, '100']),
  )
  expect(result.lastfm.job?.status).toBe('succeeded')
  const first20 = seedItems.slice(0, 20).map(({ lastfmPath }) => lastfmPath)
  const rows = await branchLists('lastfm')
  expect(rows.map(({ branchKey }) => branchKey).sort()).toEqual(
    [...first20].sort(),
  )
  const unknown = rows.find(({ branchKey }) => branchKey === first20[6])
  expect(unknown).toMatchObject({ known: false, items: [] })
  const known = rows.find(({ branchKey }) => branchKey === first20[0])
  expect(known?.known).toBe(true)
  expect(
    LastfmSuggestionSchema.array()
      .parse(known?.items)
      .map(({ title }) => title),
  ).toEqual(['Hop Song 1', 'Hop Song 1b'])
  expect(result.lastfm.branches.every(({ readAt }) => readAt !== null)).toBe(
    true,
  )
})

it('leaves the seed out of the second hop and maps version groups', async () => {
  await track('lib-a', 'Library A', 'Other Band', { versionGroupId: 'group-a' })
  await reference('lib-a', 'tidal', 'track', '930003')
  await track('lib-b', 'Branch 2', 'Branch Band', { versionGroupId: 'group-b' })
  await reference('lib-b', 'tidal', 'track', branchId(2))
  await track('lib-c', 'Other Song', 'Other Band', {
    versionGroupId: 'group-c',
  })
  await track('lib-d', 'Ungrouped', 'Other Band')
  await reference('lib-d', 'tidal', 'track', '930005')
  await storeList(seed, 'tidal', seedTidalItems(2))
  await storeList(seed, 'lastfm', seedLastfmItems(1))
  await storeBranch('tidal', branchId(1), [
    // The seed by its TIDAL ID, by its ISRC under another ID, and by name.
    tidalItem(seedTidalId, 'Seed Song', { artists: ['Seed Band'] }),
    tidalItem('930001', 'Seed Song (Remastered)', { code: seedIsrc }),
    tidalItem('930002', 'Seed Song', { artists: ['Seed Band'] }),
    tidalItem('930003', 'Library A', { artists: ['Other Band'] }),
    tidalItem('930004', 'Outside', { artists: ['Other Band'] }),
    tidalItem('930005', 'Ungrouped', { artists: ['Other Band'] }),
  ])
  await storeBranch('lastfm', seedLastfmItems(1)[0]?.lastfmPath ?? '', [
    lastfmItem('Seed Band', 'Seed Song'),
    lastfmItem('Other Band', 'Other Song'),
  ])
  const result = await getSimilarHops({ id: seed })
  expect(result.tidalItems.map(({ tidalId }) => tidalId)).toEqual([
    '930003',
    '930004',
    '930005',
  ])
  expect(result.lastfmItems.map(({ title }) => title)).toEqual(['Other Song'])
  expect(
    result.tidal.branches.find(({ key }) => key === branchId(1))?.rows,
  ).toEqual([
    { key: '930003', position: 4 },
    { key: '930004', position: 5 },
    { key: '930005', position: 6 },
  ])
  expect(result.lastfm.branches[0]?.rows).toEqual([
    { key: 'other band/other song', position: 2 },
  ])
  const shown = JSON.stringify([result.tidalItems, result.lastfmItems])
  expect(shown).not.toContain(seedTidalId)
  expect(shown).not.toContain(seedIsrc)
  expect(shown).not.toContain(`"${seed}"`)
  expect(result.versionGroups).toEqual({
    'lib-a': 'group-a',
    'lib-b': 'group-b',
    'lib-c': 'group-c',
  })
})

it('leaves out another library version of the seed by its version group', async () => {
  await fixture
    .update(schema.libraryTrack)
    .set({ versionGroupId: 'group-seed' })
    .where(eq(schema.libraryTrack.mediaItemId, seed))
  await track('lib-remaster', 'Seed Song (2015 Remaster)', 'Seed Band', {
    versionGroupId: 'group-seed',
  })
  await reference('lib-remaster', 'tidal', 'track', '930010')
  await storeList(seed, 'tidal', seedTidalItems(1))
  await storeBranch('tidal', branchId(1), [
    tidalItem('930010', 'Seed Song', {
      version: '2015 Remaster',
      code: 'QZFX22930010',
    }),
    tidalItem('930004', 'Outside', { artists: ['Other Band'] }),
  ])
  const result = await getSimilarHops({ id: seed })
  expect(result.tidalItems.map(({ tidalId }) => tidalId)).toEqual(['930004'])
  expect(result.versionGroups[seed]).toBe('group-seed')
})

it('a Spotify recording without a stored track cannot seed Explore', async () => {
  await expect(
    getSimilarHops({ id: '0000000000000HOPLASTFM' }),
  ).rejects.toMatchObject({
    response: { statusCode: 404 },
    message: 'Library track not found.',
  })
  expect(request).not.toHaveBeenCalled()
  expect(await jobs()).toEqual([])
})

it('opens the second hop from stored lists without a provider request', async () => {
  await storeList(seed, 'tidal', seedTidalItems(25))
  await storeList(seed, 'lastfm', seedLastfmItems(30))
  const result = await getSimilarHops({ id: seed })
  expect(request).not.toHaveBeenCalled()
  expect(await jobs()).toEqual([])
  expect(result.tidal.job).toBeNull()
  expect(result.lastfm.job).toBeNull()
  expect(result.tidal.branches).toHaveLength(20)
  expect(result.lastfm.branches).toHaveLength(20)
  expect(
    [...result.tidal.branches, ...result.lastfm.branches].every(
      ({ readAt }) => readAt === null,
    ),
  ).toBe(true)
  expect(result.tidalItems).toEqual([])
  expect(result.lastfmItems).toEqual([])
})

it('Explore branch: reads only the requested missing TIDAL list and reuses it', async () => {
  await storeList(seed, 'tidal', seedTidalItems(25))
  await track('mapped-result', 'Hop 25.1', 'Hop Band')
  await reference('mapped-result', 'tidal', 'track', hopId(25, 1))
  const input: BranchInput = { id: seed, provider: 'tidal', key: branchId(25) }
  expect(await getSimilarBranch(input)).toEqual({
    readAt: null,
    tidalItems: [],
    lastfmItems: [],
  })
  expect(request).not.toHaveBeenCalled()
  expect(await jobs()).toEqual([])

  const saved = await refreshSimilarBranch(input, userId)
  expect(saved.readAt).not.toBeNull()
  expect(saved.tidalItems.map(({ tidalId }) => tidalId)).toEqual(
    range(1, 3).map((at) => hopId(25, at)),
  )
  expect(saved.tidalItems[0]?.track).toMatchObject({
    id: 'mapped-result',
    browseMetadata: true,
  })
  expect(saved.lastfmItems).toEqual([])
  expect(await getSimilarBranch(input)).toEqual(saved)
  expect(await refreshSimilarBranch(input, userId)).toEqual(saved)
  expect(tidalReads()).toEqual([branchId(25)])
  expect(await jobs()).toMatchObject([
    { task: TIDAL_SIMILAR_HOPS_TASK, status: 'succeeded' },
  ])
  expect((await getSimilarHops({ id: seed })).tidal.job).toBeNull()
  expect(
    (await fixture.select().from(schema.mediaItem)).map(({ id }) => id).sort(),
  ).toEqual(['mapped-result', seed])
})

it('Explore branch: opens saved children from Two hops and onward from a full-list parent', async () => {
  const parent = branchId(1)
  const child = '920001'
  const further = '920002'
  await track('fallback-parent', 'Parent track', 'Branch Band', {
    inLibrary: false,
  })
  await storeList(seed, 'tidal', [
    tidalItem(parent, 'Parent track', {
      catalogMediaItemId: 'fallback-parent',
    }),
  ])
  await storeList('fallback-parent', 'tidal', [tidalItem(child, 'Child track')])
  await storeBranch('tidal', child, [tidalItem(further, 'Further track')])
  const input: Omit<BranchInput, 'key'> = { id: seed, provider: 'tidal' }
  const saved = await getSimilarBranch({ ...input, key: parent })
  expect(saved.trackId).toBe('fallback-parent')
  expect(saved.tidalItems.map(({ tidalId }) => tidalId)).toEqual([child])
  expect(
    (await branchLists('tidal')).map(({ branchKey }) => branchKey),
  ).toEqual([child])
  const next = await getSimilarBranch({ ...input, key: child, from: parent })
  expect(next.tidalItems.map(({ tidalId }) => tidalId)).toEqual([further])
  expect(await getSimilarBranch({ ...input, key: child })).toEqual(next)
  expect(
    await getSimilarBranch({ ...input, key: further, from: child }),
  ).toMatchObject({ readAt: null })
  await expect(
    getSimilarBranch({ ...input, key: further }),
  ).rejects.toMatchObject({ response: { statusCode: 404 } })
  await expect(
    refreshSimilarBranch({ ...input, key: further, from: parent }, userId),
  ).rejects.toMatchObject({ response: { statusCode: 404 } })
  expect(request).not.toHaveBeenCalled()
  expect(await jobs()).toEqual([])
})

it('Explore branch: verifies a child through its deeper parent’s saved track list', async () => {
  const first = branchId(1)
  const second = '920010'
  const parent = '920011'
  const child = '920012'
  await storeList(seed, 'tidal', [tidalItem(first, 'First branch')])
  await storeBranch('tidal', first, [tidalItem(second, 'Second branch')])
  await storeBranch('tidal', second, [
    tidalItem(parent, 'Borrowed list', { catalogMediaItemId: 'borrowed-list' }),
  ])
  await track('borrowed-list', 'Borrowed list', 'Branch Band', {
    inLibrary: false,
  })
  await storeList('borrowed-list', 'tidal', [tidalItem(child, 'Saved child')])
  const input: Omit<BranchInput, 'key'> = { id: seed, provider: 'tidal' }

  const saved = await getSimilarBranch({ ...input, key: parent, from: second })
  expect(saved.trackId).toBe('borrowed-list')
  expect(saved.tidalItems.map(({ tidalId }) => tidalId)).toEqual([child])
  await expect(
    getSimilarBranch({ ...input, key: child, from: parent }),
  ).rejects.toMatchObject({ response: { statusCode: 404 } })
  await expect(
    getSimilarBranch({ ...input, key: child, from: parent, fromTrack: seed }),
  ).rejects.toMatchObject({ response: { statusCode: 404 } })
  expect(
    await getSimilarBranch({
      ...input,
      key: child,
      from: parent,
      fromTrack: saved.trackId,
    }),
  ).toEqual({ readAt: null, tidalItems: [], lastfmItems: [] })
  expect(request).not.toHaveBeenCalled()
  expect(await jobs()).toEqual([])
})

it('Explore branch: reads Last.fm by the stored child’s names and refuses keys absent from its parent', async () => {
  const [parent] = seedLastfmItems(1)
  if (!parent) throw new Error('Missing fixture parent')
  const child = lastfmItem('Child Artist', 'Child Song')
  await storeList(seed, 'lastfm', [parent])
  await storeBranch('lastfm', parent.lastfmPath, [child])
  lastfmAnswers.set('Child Artist|Child Song', [
    { artist: 'Other Artist', name: 'Other Song' },
  ])
  const input: Omit<BranchInput, 'key'> = {
    id: seed,
    provider: 'lastfm',
    from: parent.lastfmPath,
  }
  await expect(
    refreshSimilarBranch({ ...input, key: 'absent/recording' }, userId),
  ).rejects.toMatchObject({ response: { statusCode: 404 } })
  expect(request).not.toHaveBeenCalled()

  const saved = await refreshSimilarBranch(
    { ...input, key: child.lastfmPath },
    userId,
  )
  expect(saved).toMatchObject({
    tidalItems: [],
    lastfmItems: [{ title: 'Other Song', artists: ['Other Artist'] }],
  })
  expect(
    lastfmReads().map((url) => [
      url.searchParams.get('artist'),
      url.searchParams.get('track'),
    ]),
  ).toEqual([['Child Artist', 'Child Song']])
  expect(await jobs()).toMatchObject([
    { task: LASTFM_SIMILAR_HOPS_TASK, status: 'succeeded' },
  ])
})

it('Explore branch: exposes provider rate limits on the explicit read', async () => {
  await storeList(seed, 'tidal', seedTidalItems(2))
  tidalAnswer = () =>
    Response.json(
      { errors: [{ status: '429', code: 'RATE_LIMITED' }] },
      { status: 429 },
    )
  const input: BranchInput = { id: seed, provider: 'tidal', key: branchId(2) }
  await expect(refreshSimilarBranch(input, userId)).rejects.toMatchObject({
    response: { statusCode: 429 },
  })
  expect(await getSimilarBranch(input)).toMatchObject({ readAt: null })
  expect(tidalReads()).toEqual([branchId(2)])
  expect(await jobs()).toMatchObject([
    { task: TIDAL_SIMILAR_HOPS_TASK, status: 'failed' },
  ])
  expect((await getSimilarHops({ id: seed })).tidal.job).toBeNull()
})

it('Explore branch: protects both HTTP methods and reads a list only on an authorized POST', async () => {
  const { default: routes } = await import('@/routes/tidal')
  const app = createOpenAPIApp().route('/api/v1/tidal', routes)
  app.onError((error, context) => {
    if (error instanceof ServerError)
      return context.json(error.response, error.response.statusCode)
    throw error
  })
  const item = lastfmItem('Branch Artist', 'Branch Song')
  await storeList(seed, 'lastfm', [item])
  lastfmAnswers.set('Branch Artist|Branch Song', [
    { artist: 'Next Artist', name: 'Next Song' },
  ])
  const url = new URL(
    `/api/v1/tidal/similar/tracks/${seed}/branch/lastfm`,
    'http://localhost:3001',
  )
  url.searchParams.set('key', item.lastfmPath)
  const headers = { 'x-test-owner': '1', origin: url.origin }

  expect((await app.request(url)).status).toBe(401)
  expect((await app.request(url, { method: 'POST' })).status).toBe(401)
  expect(
    (
      await app.request(url, {
        method: 'POST',
        headers: { ...headers, origin: 'https://other.example.test' },
      })
    ).status,
  ).toBe(403)
  const unknownQuery = new URL(url)
  unknownQuery.searchParams.set('artist', 'Arbitrary name')
  expect(
    (await app.request(unknownQuery, { method: 'POST', headers })).status,
  ).toBe(422)
  const missingParent = new URL(url)
  missingParent.searchParams.set('fromTrack', seed)
  expect((await app.request(missingParent, { headers })).status).toBe(422)
  const before = await app.request(url, { headers })
  expect(before.status).toBe(200)
  expect(branchResponse.parse(await before.json()).data.readAt).toBeNull()
  expect(request).not.toHaveBeenCalled()

  const response = await app.request(url, { method: 'POST', headers })
  expect(response.status).toBe(200)
  const saved = branchResponse.parse(await response.json()).data
  expect(saved.lastfmItems.map(({ title }) => title)).toEqual(['Next Song'])
  const after = await app.request(url, { headers })
  expect(branchResponse.parse(await after.json()).data).toEqual(saved)
  expect(lastfmReads()).toHaveLength(1)
})

it('Explore: a track only a branch list names is added with the recording its row plays', async () => {
  const lastfmRecording = '0000000000000HOPLASTFM'
  const tidalRecording = '00000000000000HOPTIDAL'
  const tidalCode = 'QZFX22930020'
  // Library tracks with no Spotify ID of their own, named only by branch lists.
  await track('lib-hop-lastfm', 'Other Song', 'Other Band')
  await track('lib-hop-tidal', 'Other Tidal', 'Other Band')
  await reference('lib-hop-tidal', 'tidal', 'track', '930020')
  await storeList(seed, 'tidal', seedTidalItems(1))
  await storeList(seed, 'lastfm', seedLastfmItems(1))
  const lastfmBranch = seedLastfmItems(1)[0]?.lastfmPath ?? ''
  await storeBranch('tidal', branchId(1), [
    tidalItem('930020', 'Other Tidal', {
      artists: ['Other Band'],
      code: tidalCode,
    }),
  ])
  await storeBranch('lastfm', lastfmBranch, [
    lastfmItem('Other Band', 'Other Song'),
  ])
  const lookup = (
    codeType: 'isrc' | 'lastfm',
    code: string,
    spotifyId: string,
  ) =>
    fixture.insert(schema.spotifyCodeLookup).values({
      codeType,
      code,
      source: 'spotify',
      spotifyId,
      result: {
        spotifyId,
        url: `https://open.spotify.com/track/${spotifyId}`,
        title: 'Hop recording',
        artists: ['Other Band'],
        albumName: null,
        spotifyAlbumId: null,
        artworkUrl: null,
        durationSec: 200,
        trackCount: null,
      },
      searchedAt: new Date(),
    })
  await lookup('lastfm', 'other band/other song', lastfmRecording)
  await lookup('isrc', tidalCode, tidalRecording)
  const hops = await getSimilarHops({ id: seed })
  expect(hops.lastfmItems).toMatchObject([
    {
      lastfmPath: 'other band/other song',
      track: { id: 'lib-hop-lastfm', spotifyTrackId: null },
      spotify: { spotifyId: lastfmRecording },
    },
  ])
  expect(hops.tidalItems).toMatchObject([
    {
      tidalId: '930020',
      library: { id: 'lib-hop-tidal', spotifyId: null },
      spotify: { spotifyId: tidalRecording },
    },
  ])
  const playlistId = 'fixture-hops-destination'
  await fixture.insert(schema.playlist).values({
    id: playlistId,
    name: playlistId,
    kind: 'playlist',
    source: 'spotify',
    spotifyId: '000000000000HOPSPLAYLS',
  })
  const rows: [string, string, TrackPlaybackSimilar][] = [
    [
      'lib-hop-lastfm',
      lastfmRecording,
      { source: 'lastfm', seedId: seed, key: 'other band/other song' },
    ],
    [
      'lib-hop-tidal',
      tidalRecording,
      { source: 'tidal', seedId: seed, key: '930020' },
    ],
  ]
  request.mockClear()
  for (const [trackId, spotifyTrackId, similar] of rows) {
    // The web sends the root seed with the branch row's key.
    expect(
      await checkSpotifyTrackPlaylistAddition(trackId, {
        playlistId,
        spotifyTrackId,
        similar,
      }),
    ).toEqual({ total: 1, present: 0, sample: [] })
    // Nothing else links the recording to the track.
    await expect(
      checkSpotifyTrackPlaylistAddition(trackId, {
        playlistId,
        spotifyTrackId,
      }),
    ).rejects.toMatchObject({
      message:
        'The recording playing is not linked to this track. Open the track again before adding it.',
    })
  }
  expect(request).not.toHaveBeenCalled()
})
