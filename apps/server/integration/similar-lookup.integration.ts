import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { eq, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { z } from 'zod'
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest'
import { SONOVAULT_SIMILAR_LOOKUP_TASK } from '@repo/schemas/sonovault'
import {
  LastfmSuggestionSchema,
  SPOTIFY_SIMILAR_LOOKUP_TASK,
  SimilarLookupResultSchema,
  TidalSuggestionSchema,
  type LastfmMusicBrainzOutcome,
  type LastfmSuggestion,
  type SimilarLookupRow,
  type TidalSuggestion,
} from '@repo/schemas/tidal'
import { env } from '@/env'
import { slugifyParts } from '@/lib/media-utils'
import { lastfmPlugin } from '@/plugins/builtin/lastfm'
import { sonovaultPlugin } from '@/plugins/builtin/sonovault'
import { spotifyPlugin } from '@/plugins/builtin/spotify'
import { tidalPlugin } from '@/plugins/builtin/tidal'
import {
  sonovaultBulkFixture,
  sonovaultLinksFixture,
  sonovaultMatchedLine,
  sonovaultMissLine,
  sonovaultTrackFixture,
} from '@/plugins/builtin/__tests__/fixtures/sonovault'
import { spotifyTokenFixture } from '@/plugins/builtin/__tests__/fixtures/spotify'
import * as schema from '@/schemas/db'

const database = `similar_lookup_${randomUUID().replaceAll('-', '')}`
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
const { musicbrainz } = vi.hoisted(() => ({ musicbrainz: vi.fn() }))
vi.mock('@/lib/db', () => ({
  get db() {
    return fixture
  },
}))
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
// A click never asks MusicBrainz again; the tests show it is not called.
vi.mock('@/services/musicbrainz-local/lookup', () => ({
  lookupMusicBrainzLocalRecordings: musicbrainz,
}))

import { processQueuedJobs } from '@/services/jobs'
import { getLastfmSimilar } from '@/services/lastfm-similar'
import { getSimilarHops } from '@/services/similar-hops'
import { lookUpSimilarRows, planSimilarLookup } from '@/services/similar-lookup'
import { latestSimilarJob } from '@/services/tidal-similar'

const userId = 'fixture-owner'
const seed = 'seed-track'
const seedTidalId = '900000'
const isrc = (n: number) => `QZFX2${2900000 + n}`
const spotifyId = (n: number) => `fixturespotify${String(n).padStart(8, '0')}`
const mbid = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const range = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, index) => from + index)
const at = '2026-01-01T00:00:00.000Z'

const lastfmUrl = (artist: string, track: string) =>
  `https://www.last.fm/music/${encodeURIComponent(artist).replaceAll('%20', '+')}/_/${encodeURIComponent(track).replaceAll('%20', '+')}`

const tidalItem = (
  tidalId: string,
  title: string,
  extra: Partial<TidalSuggestion> = {},
): TidalSuggestion =>
  TidalSuggestionSchema.parse({
    tidalId,
    title,
    version: null,
    artists: ['Tide Band'],
    code: null,
    durationSec: 200,
    releaseDate: null,
    url: `https://tidal.com/browse/track/${tidalId}`,
    ...extra,
  })

const lastfmItem = (
  artist: string,
  title: string,
  musicbrainzOutcome?: LastfmMusicBrainzOutcome,
): LastfmSuggestion =>
  LastfmSuggestionSchema.parse({
    provider: 'lastfm',
    lastfmPath: `${artist.toLowerCase()}/${title.toLowerCase()}`,
    title,
    artists: [artist],
    durationSec: null,
    url: lastfmUrl(artist, title),
    match: 0.5,
    ...(musicbrainzOutcome ? { musicbrainz: musicbrainzOutcome } : {}),
  })

const matchedIsrc = (n: number, code: string): LastfmMusicBrainzOutcome => ({
  status: 'matched',
  at,
  recordingMbid: mbid(n),
  method: 'name',
  lengthMs: 200_000,
  isrc: code,
  spotifyTrackId: null,
})

// The seed's own TIDAL list: T1 within the paid limit, the rest past it.
const T1 = tidalItem('910001', 'Tide One', {
  catalogPosition: 1,
  code: isrc(1),
})
const T25 = tidalItem('910025', 'Tide Outside', {
  catalogPosition: 25,
  code: isrc(25),
})
const T26 = tidalItem('910026', 'Tide Owned', {
  catalogPosition: 26,
  code: isrc(26),
})
const T27 = tidalItem('910027', 'Tide Without Code', { catalogPosition: 27 })
const T28 = tidalItem('910028', 'Tide Missed', {
  catalogPosition: 28,
  code: isrc(28),
})
const T29 = tidalItem('910029', 'Tide Shared', {
  catalogPosition: 29,
  code: isrc(50),
})
// The seed's own Last.fm list: 100 fillers, then the rows clicked.
const fillers = range(1, 100).map((n) =>
  lastfmItem(`Filler Band ${n}`, `Filler Song ${n}`),
)
const L101 = lastfmItem('Echo Band', 'Echo Coded', matchedIsrc(101, isrc(101)))
const L102 = lastfmItem('Echo Band', 'Echo Uncoded', {
  status: 'unmatched',
  at,
})
const L103 = lastfmItem('Echo Band', 'Tide Shared', matchedIsrc(103, isrc(50)))
const L104 = lastfmItem('Echo Band', 'Echo Late', { status: 'skipped', at })
// Hop-only rows on branch lists.
const H1 = tidalItem('940001', 'Hop Tide', { code: isrc(201) })
const HL1 = lastfmItem('Hop Band', 'Hop Song')

const tidalRow = (item: TidalSuggestion): SimilarLookupRow => ({
  provider: 'tidal',
  key: item.tidalId,
})
const lastfmRow = (item: LastfmSuggestion): SimilarLookupRow => ({
  provider: 'lastfm',
  key: item.lastfmPath,
})
const mixedRows = [
  tidalRow(T25),
  tidalRow(T26),
  tidalRow(T27),
  tidalRow(T28),
  tidalRow(T29),
  tidalRow(H1),
  lastfmRow(L101),
  lastfmRow(L102),
  lastfmRow(L103),
  lastfmRow(L104),
  lastfmRow(HL1),
]

let sonovaultLines = new Map<string, ReturnType<typeof sonovaultMissLine>>()
let isrcSearches = new Map<string, unknown[]>()
let textSearches = new Map<string, unknown[]>()
let spotifySearchFails = false
const ResolveBodySchema = z.object({ items: z.array(z.string()) })

const sonovaultHit = (code: string, title: string, n: number) =>
  sonovaultMatchedLine(
    code,
    sonovaultTrackFixture(n, { title, duration: 200, isrc: code }),
    sonovaultLinksFixture(n, spotifyId(n)),
  )
const spotifyTrack = (
  n: number,
  facts: { title: string; artist: string; code?: string },
) => ({
  type: 'track',
  id: spotifyId(n),
  name: facts.title,
  duration_ms: 200_000,
  artists: [{ id: spotifyId(900), name: facts.artist }],
  album: {
    id: spotifyId(n + 500),
    name: `Release ${n}`,
    album_type: 'album',
    release_date: '2021-01-01',
    images: [{ url: `https://i.scdn.co/image/fixture${n}` }],
  },
  external_ids: facts.code ? { isrc: facts.code } : {},
})
const textQuery = (title: string, artist: string) =>
  `track:"${title}" artist:"${artist}"`

function mockProviders() {
  request.mockImplementation(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    if (url.href === 'https://api.sonovault.now/v1/tracks/resolve') {
      const body = ResolveBodySchema.parse(JSON.parse(String(init?.body)))
      return Response.json(
        sonovaultBulkFixture(
          body.items.map(
            (item) => sonovaultLines.get(item) ?? sonovaultMissLine(item),
          ),
          31000,
        ),
      )
    }
    if (url.hostname === 'accounts.spotify.com')
      return Response.json(spotifyTokenFixture)
    if (url.href.startsWith('https://api.spotify.com/v1/search')) {
      if (spotifySearchFails) throw new Error('Spotify search cut short')
      const q = url.searchParams.get('q') ?? ''
      const items = q.startsWith('isrc:')
        ? (isrcSearches.get(q.slice(5)) ?? [])
        : (textSearches.get(q) ?? [])
      return Response.json({
        tracks: { items, offset: 0, total: items.length },
      })
    }
    throw new Error(`Unexpected request ${url.href}`)
  })
}

/** The Sonovault ISRCs and Spotify searches requested, in order. */
const requested = () =>
  request.mock.calls.flatMap(([input, init]) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    if (url.pathname === '/v1/search')
      return [`spotify ${url.searchParams.get('q') ?? ''}`]
    if (url.hostname === 'api.sonovault.now')
      return ResolveBodySchema.parse(JSON.parse(String(init?.body))).items.map(
        (item) => `sonovault ${item}`,
      )
    return []
  })

/** Runs queued jobs, waiting out each provider's request spacing. */
async function runQueued() {
  for (let round = 0; round < 20; round += 1) {
    const [queued] = await fixture
      .select({ provider: schema.scrapeJob.provider })
      .from(schema.scrapeJob)
      .where(eq(schema.scrapeJob.status, 'queued'))
      .limit(1)
    if (!queued) return
    const [gate] = await fixture
      .select({ nextAllowedAt: schema.providerRequestState.nextAllowedAt })
      .from(schema.providerRequestState)
      .where(eq(schema.providerRequestState.provider, queued.provider))
    const wait = (gate?.nextAllowedAt?.getTime() ?? 0) - Date.now()
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait + 50))
    await processQueuedJobs()
  }
  throw new Error('Queued jobs did not finish')
}

const jobs = () =>
  fixture
    .select({
      id: schema.scrapeJob.id,
      task: sql<string>`${schema.scrapeJob.options}->>'task'`,
      status: schema.scrapeJob.status,
      options: schema.scrapeJob.options,
    })
    .from(schema.scrapeJob)
    .orderBy(schema.scrapeJob.createdAt, schema.scrapeJob.id)

const SonovaultJobSchema = z.object({
  similarProvider: z.literal('explore'),
  originJobId: z.string(),
  batch: z.number(),
  tracks: z.array(
    z.object({
      code: z.string(),
      title: z.string(),
      durationSec: z.number().nullable(),
    }),
  ),
})
const SpotifyJobSchema = z.object({
  similarProvider: z.literal('explore'),
  originJobId: z.string(),
  codes: z.array(z.string()),
  searches: z.array(
    z.object({
      lastfmPath: z.string(),
      isrc: z.string().optional(),
      retry: z.literal(true).optional(),
    }),
  ),
})

async function track(
  id: string,
  title: string,
  artist: string,
  inLibrary = true,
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

async function storeList(
  provider: 'tidal' | 'lastfm',
  items: readonly (TidalSuggestion | LastfmSuggestion)[],
) {
  await fixture.insert(schema.tidalSimilar).values({
    mediaItemId: seed,
    provider,
    kind: 'track',
    items: [...items],
    readAt: new Date(at),
  })
}

const branchLists = () =>
  fixture
    .select()
    .from(schema.similarBranchList)
    .orderBy(
      schema.similarBranchList.provider,
      schema.similarBranchList.branchKey,
    )

const lookupRows = () =>
  fixture
    .select({
      codeType: schema.spotifyCodeLookup.codeType,
      code: schema.spotifyCodeLookup.code,
      spotifyId: schema.spotifyCodeLookup.spotifyId,
      source: schema.spotifyCodeLookup.source,
    })
    .from(schema.spotifyCodeLookup)

let created = false
let sonovaultMinTimeMs = 0
let spotifyMinTimeMs = 0
beforeAll(async () => {
  vi.stubGlobal('fetch', request)
  // Request spacing has its own tests.
  sonovaultMinTimeMs = sonovaultPlugin.manifest.rateLimit.minTimeMs
  spotifyMinTimeMs = spotifyPlugin.manifest.rateLimit.minTimeMs
  sonovaultPlugin.manifest.rateLimit.minTimeMs = 0
  spotifyPlugin.manifest.rateLimit.minTimeMs = 0
  await admin.connect()
  await admin.query(`create database ${database}`)
  created = true
  await migrate(fixture, { migrationsFolder: './drizzle' })
  await fixture
    .insert(schema.user)
    .values({ id: userId, name: 'Fixture Owner', email: 'owner@example.test' })
})

beforeEach(async () => {
  sonovaultLines = new Map()
  isrcSearches = new Map()
  textSearches = new Map()
  spotifySearchFails = false
  request.mockReset()
  mockProviders()
  musicbrainz.mockReset()
  await fixture.delete(schema.similarBranchList)
  await fixture.delete(schema.scrapeJob)
  await fixture.delete(schema.spotifyCodeLookup)
  await fixture.delete(schema.providerResponse)
  await fixture.delete(schema.providerRequestState)
  await fixture.delete(schema.providerRequestEvent)
  await fixture.delete(schema.mediaItem)
  await fixture.delete(schema.artist)
  await track(seed, 'Seed Song', 'Seed Band')
  await reference(seed, 'tidal', 'track', seedTidalId)
  // T26 is a library track by its TIDAL ID.
  await track('owned', 'Tide Owned', 'Tide Band')
  await reference('owned', 'tidal', 'track', T26.tidalId)
  await storeList('tidal', [T1, T25, T26, T27, T28, T29])
  await storeList('lastfm', [...fillers, L101, L102, L103, L104])
  // T1's TIDAL list names H1; the first filler's Last.fm list names HL1.
  await fixture.insert(schema.similarBranchList).values([
    {
      provider: 'tidal',
      branchKey: T1.tidalId,
      items: [H1],
      readAt: new Date('2026-02-01T00:00:00Z'),
    },
    {
      provider: 'lastfm',
      branchKey: fillers[0]?.lastfmPath ?? '',
      items: [HL1],
      readAt: new Date('2026-02-01T00:00:00Z'),
    },
  ])
  // A Spotify search for T28's ISRC found nothing a day ago.
  await fixture.insert(schema.spotifyCodeLookup).values({
    codeType: 'isrc',
    code: isrc(28),
    spotifyId: null,
    searchedAt: new Date(Date.now() - 24 * 60 * 60 * 1000),
  })
})

afterAll(async () => {
  sonovaultPlugin.manifest.rateLimit.minTimeMs = sonovaultMinTimeMs
  spotifyPlugin.manifest.rateLimit.minTimeMs = spotifyMinTimeMs
  await pool.end()
  if (created) await admin.query(`drop database ${database}`)
  await admin.end()
  vi.unstubAllGlobals()
})

describe('SIMILAR-24: Match on Explore rows', () => {
  it('plans each row by the paid rules, each ISRC once, with no request and no job', async () => {
    const plan = await planSimilarLookup({ id: seed, rows: mixedRows })
    // Credits: T25, T29 and L103 (one ISRC), H1, L101. Name searches:
    // L102, L104 (out of time, by name) and HL1. Skipped: T26 in the
    // library, T27 without an ISRC, T28 missed recently.
    expect(plan).toEqual({
      rows: 8,
      skipped: 3,
      sonovault: 4,
      spotify: 3,
      spotifyMax: 7,
    })
    const hops = await getSimilarHops({ id: seed })
    expect(hops.lookups).toEqual({
      job: null,
      pending: { isrcs: [], paths: [] },
      failed: { isrcs: [], paths: [], error: null },
    })
    expect(request).not.toHaveBeenCalled()
    expect(musicbrainz).not.toHaveBeenCalled()
    expect(await jobs()).toEqual([])
  })

  it('queues what the plan counts, spends no more than it says and shows the matches', async () => {
    const before = await branchLists()
    const result = SimilarLookupResultSchema.parse(
      await lookUpSimilarRows(userId, { id: seed, rows: mixedRows }),
    )
    expect(result).toMatchObject({
      rows: 8,
      sonovault: 4,
      spotify: 3,
      refused: null,
    })
    const queued = await jobs()
    expect(queued.map(({ task }) => task)).toEqual([
      SONOVAULT_SIMILAR_LOOKUP_TASK,
      SPOTIFY_SIMILAR_LOOKUP_TASK,
    ])
    expect(result.jobs.map(({ jobId }) => jobId)).toEqual(
      queued.map(({ id }) => id),
    )
    const sonovaultJob = SonovaultJobSchema.parse(queued[0]?.options)
    const spotifyJob = SpotifyJobSchema.parse(queued[1]?.options)
    expect(sonovaultJob.originJobId).toBe(spotifyJob.originJobId)
    expect(sonovaultJob.tracks).toEqual([
      { code: isrc(25), title: 'Tide Outside', durationSec: 200 },
      { code: isrc(50), title: 'Tide Shared', durationSec: 200 },
      { code: isrc(201), title: 'Hop Tide', durationSec: 200 },
      { code: isrc(101), title: 'Echo Coded', durationSec: 200 },
    ])
    expect(spotifyJob.codes).toEqual([])
    expect(spotifyJob.searches.map(({ lastfmPath }) => lastfmPath)).toEqual([
      L102.lastfmPath,
      L104.lastfmPath,
      HL1.lastfmPath,
    ])
    expect(
      spotifyJob.searches.some(({ retry, isrc: code }) => retry ?? code),
    ).toBe(false)

    // Pending while queued.
    const pending = (await getSimilarHops({ id: seed })).lookups
    expect(pending.job?.status).toBe('queued')
    expect([...pending.pending.isrcs].sort()).toEqual(
      [isrc(25), isrc(50), isrc(101), isrc(201)].sort(),
    )
    expect([...pending.pending.paths].sort()).toEqual(
      [L102, L104, HL1].map(({ lastfmPath }) => lastfmPath).sort(),
    )
    // Neither stored list follows a click's jobs.
    expect(
      await latestSimilarJob(
        fixture,
        [SPOTIFY_SIMILAR_LOOKUP_TASK, SONOVAULT_SIMILAR_LOOKUP_TASK],
        seed,
      ),
    ).toBeUndefined()
    expect((await getLastfmSimilar({ id: seed })).lookupJob).toBeNull()

    // Sonovault maps T25 and H1; Spotify finds T29's ISRC and HL1 by name.
    sonovaultLines.set(isrc(25), sonovaultHit(isrc(25), 'Tide Outside', 25))
    sonovaultLines.set(isrc(201), sonovaultHit(isrc(201), 'Hop Tide', 201))
    isrcSearches.set(isrc(50), [
      spotifyTrack(50, {
        title: 'Tide Shared',
        artist: 'Tide Band',
        code: isrc(50),
      }),
    ])
    textSearches.set(textQuery('Hop Song', 'Hop Band'), [
      spotifyTrack(60, { title: 'Hop Song', artist: 'Hop Band' }),
    ])
    await runQueued()
    const sent = requested()
    const sonovault = sent.filter((line) => line.startsWith('sonovault'))
    const spotify = sent.filter((line) => line.startsWith('spotify'))
    expect(sonovault).toHaveLength(result.sonovault)
    // The name searches, then the ISRCs Sonovault did not map.
    expect(spotify).toEqual([
      `spotify ${textQuery('Echo Uncoded', 'Echo Band')}`,
      `spotify ${textQuery('Echo Late', 'Echo Band')}`,
      `spotify ${textQuery('Hop Song', 'Hop Band')}`,
      `spotify isrc:${isrc(50)}`,
      `spotify isrc:${isrc(101)}`,
    ])
    expect(spotify.length).toBe(result.spotify + 2)
    expect(spotify.length).toBeLessThanOrEqual(result.spotifyMax)
    expect(musicbrainz).not.toHaveBeenCalled()
    const done = await jobs()
    expect(done.map(({ status }) => status)).toEqual([
      'succeeded',
      'succeeded',
      'succeeded',
    ])
    // The Sonovault job's fallback search is a click's too.
    expect(SpotifyJobSchema.parse(done[2]?.options).codes).toEqual([
      isrc(50),
      isrc(101),
    ])
    const byKey = (rows: { codeType: string; code: string }[]) =>
      [...rows].sort((a, b) =>
        `${a.codeType} ${a.code}`.localeCompare(`${b.codeType} ${b.code}`),
      )
    expect(byKey(await lookupRows())).toEqual(
      byKey([
        {
          codeType: 'isrc',
          code: isrc(25),
          spotifyId: spotifyId(25),
          source: 'sonovault',
        },
        {
          codeType: 'isrc',
          code: isrc(28),
          spotifyId: null,
          source: 'spotify',
        },
        {
          codeType: 'isrc',
          code: isrc(50),
          spotifyId: spotifyId(50),
          source: 'spotify',
        },
        {
          codeType: 'isrc',
          code: isrc(101),
          spotifyId: null,
          source: 'spotify',
        },
        {
          codeType: 'isrc',
          code: isrc(201),
          spotifyId: spotifyId(201),
          source: 'sonovault',
        },
        {
          codeType: 'lastfm',
          code: L102.lastfmPath,
          spotifyId: null,
          source: 'spotify',
        },
        {
          codeType: 'lastfm',
          code: L104.lastfmPath,
          spotifyId: null,
          source: 'spotify',
        },
        {
          codeType: 'lastfm',
          code: HL1.lastfmPath,
          spotifyId: spotifyId(60),
          source: 'spotify',
        },
      ]),
    )

    request.mockClear()
    const hops = await getSimilarHops({ id: seed })
    expect(request).not.toHaveBeenCalled()
    const hop = hops.tidalItems.find(({ tidalId }) => tidalId === H1.tidalId)
    expect(hop).toMatchObject({ state: 'spotify' })
    expect(hop?.spotify?.spotifyId).toBe(spotifyId(201))
    const hopLastfm = hops.lastfmItems.find(
      ({ lastfmPath }) => lastfmPath === HL1.lastfmPath,
    )
    expect(hopLastfm).toMatchObject({ state: 'spotify' })
    expect(hopLastfm?.spotify?.spotifyId).toBe(spotifyId(60))
    // Cleared once every job succeeded.
    expect(hops.lookups).toMatchObject({
      job: { status: 'succeeded' },
      pending: { isrcs: [], paths: [] },
      failed: { isrcs: [], paths: [], error: null },
    })
    // The branch lists are links only: nothing was written onto them.
    expect(await branchLists()).toEqual(before)

    // Looked up now: a second plan spends nothing on these rows.
    expect(await planSimilarLookup({ id: seed, rows: mixedRows })).toEqual({
      rows: 0,
      skipped: 11,
      sonovault: 0,
      spotify: 0,
      spotifyMax: 0,
    })
  }, 30000)

  it("plans nothing for rows an earlier click's queued jobs still hold", async () => {
    const first = await lookUpSimilarRows(userId, {
      id: seed,
      rows: mixedRows,
    })
    expect(first).toMatchObject({ rows: 8, sonovault: 4, spotify: 3 })
    const queued = await jobs()
    expect(queued.map(({ status }) => status)).toEqual(['queued', 'queued'])

    const nothing = {
      rows: 0,
      skipped: 11,
      sonovault: 0,
      spotify: 0,
      spotifyMax: 0,
    }
    expect(await planSimilarLookup({ id: seed, rows: mixedRows })).toEqual(
      nothing,
    )
    expect(
      await lookUpSimilarRows(userId, { id: seed, rows: mixedRows }),
    ).toEqual({ ...nothing, jobs: [], refused: null })
    expect(await jobs()).toEqual(queued)
    expect(request).not.toHaveBeenCalled()
  })

  it("skips rows a read's queued or running lookups hold, whatever their age, and shows them as pending", async () => {
    const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000)
    await fixture.insert(schema.scrapeJob).values([
      {
        // A Last.fm read's Sonovault job for a later position: L101's ISRC.
        id: 'lastfm-read-sonovault',
        provider: 'sonovault',
        status: 'queued',
        scope: {},
        options: {
          task: SONOVAULT_SIMILAR_LOOKUP_TASK,
          similarProvider: 'lastfm',
          kind: 'track',
          itemId: seed,
          originJobId: 'lastfm-read',
          batch: 1,
          tracks: [{ code: isrc(101), title: L101.title, durationSec: 200 }],
        },
        createdAt: twoDaysAgo,
      },
      {
        // A TIDAL read's Spotify search, running: T25's ISRC.
        id: 'tidal-read-spotify',
        provider: 'spotify',
        status: 'running',
        scope: {},
        options: {
          task: SPOTIFY_SIMILAR_LOOKUP_TASK,
          kind: 'track',
          itemId: seed,
          codes: [isrc(25)],
        },
        createdAt: twoDaysAgo,
      },
    ])
    const rows = [tidalRow(T25), lastfmRow(L101), lastfmRow(L102)]
    const plan = await planSimilarLookup({ id: seed, rows })
    expect(plan).toEqual({
      rows: 1,
      skipped: 2,
      sonovault: 0,
      spotify: 1,
      spotifyMax: 1,
    })
    const lookups = (await getSimilarHops({ id: seed })).lookups
    expect(lookups.job).toBeNull()
    expect([...lookups.pending.isrcs].sort()).toEqual([isrc(25), isrc(101)])
    expect(lookups.pending.paths).toEqual([])

    const before = await jobs()
    const result = await lookUpSimilarRows(userId, { id: seed, rows })
    expect(result).toMatchObject({ ...plan, refused: null })
    const queued = (await jobs()).slice(before.length)
    expect(queued.map(({ task }) => task)).toEqual([
      SPOTIFY_SIMILAR_LOOKUP_TASK,
    ])
    const options = SpotifyJobSchema.parse(queued[0]?.options)
    expect(options.codes).toEqual([])
    expect(options.searches.map(({ lastfmPath }) => lastfmPath)).toEqual([
      L102.lastfmPath,
    ])
    expect(request).not.toHaveBeenCalled()
  })

  it('counts and queues nothing for rows only the plan can rule out', async () => {
    // No title Spotify can search by, and an ISRC two library tracks share.
    const unsearchable = lastfmItem('Echo Band', ':', {
      status: 'unmatched',
      at,
    })
    const shared = tidalItem('910030', 'Tide Twice', {
      catalogPosition: 30,
      code: isrc(30),
    })
    await fixture.delete(schema.tidalSimilar)
    await storeList('tidal', [T1, T25, T26, T27, T28, T29, shared])
    await storeList('lastfm', [
      ...fillers,
      L101,
      L102,
      L103,
      L104,
      unsearchable,
    ])
    for (const id of ['twice-a', 'twice-b']) {
      await track(id, 'Tide Twice', 'Tide Band')
      await reference(id, 'spotify', 'isrc', isrc(30))
    }
    const rows = [tidalRow(shared), lastfmRow(unsearchable)]
    const nothing = {
      rows: 0,
      skipped: 2,
      sonovault: 0,
      spotify: 0,
      spotifyMax: 0,
    }
    expect(await planSimilarLookup({ id: seed, rows })).toEqual(nothing)
    expect(await lookUpSimilarRows(userId, { id: seed, rows })).toEqual({
      ...nothing,
      jobs: [],
      refused: null,
    })
    expect(await jobs()).toEqual([])
    // Beside a row that needs a lookup, the plan counts what the click queues.
    const mixed = [...rows, lastfmRow(L102)]
    const plan = await planSimilarLookup({ id: seed, rows: mixed })
    expect(plan).toEqual({
      rows: 1,
      skipped: 2,
      sonovault: 0,
      spotify: 1,
      spotifyMax: 1,
    })
    expect(
      await lookUpSimilarRows(userId, { id: seed, rows: mixed }),
    ).toMatchObject(plan)
    const options = SpotifyJobSchema.parse((await jobs())[0]?.options)
    expect(options).toMatchObject({ codes: [] })
    expect(options.searches.map(({ lastfmPath }) => lastfmPath)).toEqual([
      L102.lastfmPath,
    ])
  })

  it('shows a failed lookup until a later one for the same row succeeds', async () => {
    spotifySearchFails = true
    await lookUpSimilarRows(userId, { id: seed, rows: [lastfmRow(L102)] })
    await runQueued()
    const failed = (await getSimilarHops({ id: seed })).lookups
    expect(failed.job?.status).toBe('failed')
    expect(failed.failed.paths).toEqual([L102.lastfmPath])
    expect(failed.failed.error).toEqual(expect.any(String))
    expect(failed.pending).toEqual({ isrcs: [], paths: [] })

    spotifySearchFails = false
    await lookUpSimilarRows(userId, { id: seed, rows: [lastfmRow(L102)] })
    expect((await getSimilarHops({ id: seed })).lookups.pending.paths).toEqual([
      L102.lastfmPath,
    ])
    await runQueued()
    expect((await getSimilarHops({ id: seed })).lookups).toMatchObject({
      job: { status: 'succeeded' },
      pending: { isrcs: [], paths: [] },
      failed: { isrcs: [], paths: [], error: null },
    })
  }, 30000)

  it('searches the ISRCs on Spotify while Sonovault is halted and queues no Sonovault job', async () => {
    await fixture
      .insert(schema.providerRequestState)
      .values({ provider: 'sonovault', halted: true })
    const rows = [tidalRow(T25), lastfmRow(L101), lastfmRow(L102)]
    expect(await planSimilarLookup({ id: seed, rows })).toEqual({
      rows: 3,
      skipped: 0,
      sonovault: 0,
      spotify: 3,
      spotifyMax: 3,
    })
    await lookUpSimilarRows(userId, { id: seed, rows })
    const queued = await jobs()
    expect(queued.map(({ task }) => task)).toEqual([
      SPOTIFY_SIMILAR_LOOKUP_TASK,
    ])
    const options = SpotifyJobSchema.parse(queued[0]?.options)
    expect(options.codes).toEqual([isrc(25), isrc(101)])
    expect(options.searches.map(({ lastfmPath }) => lastfmPath)).toEqual([
      L102.lastfmPath,
    ])
  })

  it('says why Spotify refused its job when Sonovault jobs were queued, and counts only the queued rows', async () => {
    await fixture
      .insert(schema.providerRequestState)
      .values({ provider: 'spotify', halted: true })
    const result = await lookUpSimilarRows(userId, {
      id: seed,
      rows: mixedRows,
    })
    // T25, T29, L103, H1 and L101 go to Sonovault; the name searches of
    // L102, L104 and HL1 were the refused Spotify job's.
    expect(result).toMatchObject({
      rows: 5,
      sonovault: 4,
      refused: 'Provider requests are halted after access denial',
    })
    const queued = await jobs()
    expect(queued.map(({ task }) => task)).toEqual([
      SONOVAULT_SIMILAR_LOOKUP_TASK,
    ])
    expect(result.jobs.map(({ jobId }) => jobId)).toEqual(
      queued.map(({ id }) => id),
    )
    // The refused rows hold no job, so the next click counts them again.
    expect(await planSimilarLookup({ id: seed, rows: mixedRows })).toEqual({
      rows: 3,
      skipped: 8,
      sonovault: 0,
      spotify: 3,
      spotifyMax: 3,
    })
    expect(request).not.toHaveBeenCalled()
  })

  it('queues nothing when no row needs a lookup', async () => {
    const result = await lookUpSimilarRows(userId, {
      id: seed,
      rows: [tidalRow(T26), tidalRow(T27), tidalRow(T28)],
    })
    expect(result).toEqual({
      rows: 0,
      skipped: 3,
      sonovault: 0,
      spotify: 0,
      spotifyMax: 0,
      jobs: [],
      refused: null,
    })
    expect(await jobs()).toEqual([])
  })

  it('refuses a row on no stored list, and a seed outside the library', async () => {
    for (const row of [
      { provider: 'tidal' as const, key: '999999' },
      { provider: 'lastfm' as const, key: 'nobody/nothing' },
      // A TIDAL ID as a Last.fm path is not on the Last.fm lists.
      { provider: 'lastfm' as const, key: T25.tidalId },
    ]) {
      await expect(
        planSimilarLookup({ id: seed, rows: [row] }),
      ).rejects.toMatchObject({ response: { statusCode: 404 } })
      await expect(
        lookUpSimilarRows(userId, { id: seed, rows: [tidalRow(T25), row] }),
      ).rejects.toMatchObject({ response: { statusCode: 404 } })
    }
    await expect(
      planSimilarLookup({ id: 'owned-missing', rows: [tidalRow(T25)] }),
    ).rejects.toMatchObject({ response: { statusCode: 404 } })
    expect(await jobs()).toEqual([])
    expect(request).not.toHaveBeenCalled()
  })
})
