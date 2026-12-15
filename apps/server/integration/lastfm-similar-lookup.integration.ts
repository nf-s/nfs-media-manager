import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { and, eq, sql } from 'drizzle-orm'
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
import type {
  MusicBrainzLocalLookupUnavailableReason,
  MusicBrainzLocalRecordingIdentifiers,
  MusicBrainzLocalRecordingLookupInput,
  MusicBrainzLocalRecordingLookupResult,
} from '@repo/schemas/musicbrainz-local'
import { SONOVAULT_SIMILAR_LOOKUP_TASK } from '@repo/schemas/sonovault'
import {
  LASTFM_SIMILAR_TASK,
  LastfmSuggestionSchema,
  SPOTIFY_SIMILAR_LOOKUP_TASK,
} from '@repo/schemas/tidal'
import { env } from '@/env'
import { slugifyParts } from '@/lib/media-utils'
import { lastfmPlugin } from '@/plugins/builtin/lastfm'
import { sonovaultPlugin } from '@/plugins/builtin/sonovault'
import { spotifyPlugin } from '@/plugins/builtin/spotify'
import {
  sonovaultBulkFixture,
  sonovaultLinksFixture,
  sonovaultMatchedLine,
  sonovaultMissLine,
  sonovaultTrackFixture,
} from '@/plugins/builtin/__tests__/fixtures/sonovault'
import { spotifyTokenFixture } from '@/plugins/builtin/__tests__/fixtures/spotify'
import * as schema from '@/schemas/db'

const database = `lastfm_similar_lookup_${randomUUID().replaceAll('-', '')}`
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
const { musicbrainz } = vi.hoisted(() => ({
  musicbrainz:
    vi.fn<
      (
        inputs: readonly MusicBrainzLocalRecordingLookupInput[],
        options: { timeoutMs?: number },
      ) => Promise<MusicBrainzLocalRecordingLookupResult>
    >(),
}))
vi.mock('@/lib/db', () => ({
  get db() {
    return fixture
  },
}))
vi.mock('@/plugins/registry', () => ({
  getScrapePlugin: async (id: string) =>
    id === 'lastfm'
      ? lastfmPlugin
      : id === 'spotify'
        ? spotifyPlugin
        : id === 'sonovault'
          ? sonovaultPlugin
          : null,
  listLoadedScrapePlugins: async () => [
    lastfmPlugin,
    spotifyPlugin,
    sonovaultPlugin,
  ],
}))
vi.mock('@/lib/provider-secrets', () => ({
  resolveProviderSecrets: (provider: string) =>
    provider === 'lastfm'
      ? { apiKey: 'offline-fixture-lastfm-key' }
      : provider === 'sonovault'
        ? { apiKey: sonovaultKey }
        : {
            clientId: 'offline-spotify-client',
            clientSecret: 'offline-spotify-secret',
            market: 'AU',
          },
}))
// The owner's local MusicBrainz database, at the module boundary.
vi.mock('@/services/musicbrainz-local/lookup', () => ({
  lookupMusicBrainzLocalRecordings: musicbrainz,
}))

import {
  getJob,
  processQueuedJobs,
  recoverInterruptedSimilarReads,
} from '@/services/jobs'
import {
  CLOUD_JOB_LEASE_MS,
  CloudJobCoordinator,
  type CloudJobCoordinatorState,
} from '@/services/cloud-job-coordinator'
import type { CloudJobMessage } from '@/services/cloud-job-contract'
import { consumeCloudJobMessage } from '@/services/cloud-job-queue'
import {
  listCloudQueuedJobIds,
  recoverCloudJobById,
} from '@/services/cloud-job-store'
import {
  getLastfmSimilar,
  refreshLastfmSimilar,
} from '@/services/lastfm-similar'
import {
  getJobProviderResponse,
  readProviderResponseAttempt,
} from '@/services/provider-response-history'
import {
  ProviderTaskReplayStepsSchema,
  replayProviderTask,
} from '@/services/provider-task-replay'
import { queueSonovaultRefresh } from '@/services/sonovault-album-lookup'
import { removeSonovaultData } from '@/services/sonovault-track-lookup'
import { storeSpotifyCodeLookup } from '@/services/spotify-similar-lookup'
import { getTidalSimilar } from '@/services/tidal-similar'

const userId = 'fixture-owner'
const seed = 'seed-track'
const sonovaultKey = 'offline-fixture-sonovault-key'
const spotifyId = (n: number) => `fixturespotify${String(n).padStart(8, '0')}`
const isrc = (n: number) => `QZFX2${2800000 + n}`
const mbid = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`

type Similar = {
  name: string
  artist: string
  duration?: number
  mbid?: string
}
let similar: Similar[] = []

type Answer = {
  outcome: 'matched' | 'unmatched' | 'skipped'
  truncated?: boolean
  recordings?: MusicBrainzLocalRecordingIdentifiers[]
}
/** What the local MusicBrainz database answers, by MBID or `artist|title`. */
let byMbid = new Map<string, Answer>()
let byName = new Map<string, Answer>()
let unavailable: MusicBrainzLocalLookupUnavailableReason | null = null
let lookups: {
  inputs: MusicBrainzLocalRecordingLookupInput[]
  timeoutMs?: number
}[] = []

/** Reasons MusicBrainz answered nothing that a longer deadline would not change. */
const notRetried: MusicBrainzLocalLookupUnavailableReason[] = [
  'not-configured',
  'unreachable',
  'out-of-date',
  'error',
]

const recording = (
  n: number,
  facts: Partial<MusicBrainzLocalRecordingIdentifiers> = {},
): MusicBrainzLocalRecordingIdentifiers => ({
  mbid: mbid(n),
  method: 'name',
  lengthMs: 200_000,
  isrcs: [],
  spotifyTrackIds: [],
  tidalTrackIds: [],
  ...facts,
})
const matched = (
  ...recordings: MusicBrainzLocalRecordingIdentifiers[]
): Answer => ({ outcome: 'matched', recordings })

let sonovaultLines = new Map<string, ReturnType<typeof sonovaultMissLine>>()
let isrcSearches = new Map<string, unknown[]>()
let textSearches = new Map<string, unknown[]>()
let spotifySearchFails = false
let holdSpotifySearch: Promise<void> | null = null

const sonovaultHit = (
  code: string,
  title: string,
  duration: number,
  n: number,
) =>
  sonovaultMatchedLine(
    code,
    sonovaultTrackFixture(n, { title, duration, isrc: code }),
    sonovaultLinksFixture(n, spotifyId(n)),
  )
const spotifyTrack = (
  n: number,
  facts: { title: string; artist: string; durationSec?: number; code?: string },
) => ({
  type: 'track',
  id: spotifyId(n),
  name: facts.title,
  duration_ms: (facts.durationSec ?? 200) * 1000,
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
const lastfmUrl = (artist: string, track: string) =>
  `https://www.last.fm/music/${encodeURIComponent(artist).replaceAll('%20', '+')}/_/${encodeURIComponent(track).replaceAll('%20', '+')}`
const ResolveBodySchema = z.object({ items: z.array(z.string()) })

function mockProviders() {
  request.mockImplementation(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    if (url.origin + url.pathname === 'https://ws.audioscrobbler.com/2.0/')
      return Response.json({
        similartracks: {
          track: similar.map((item, index) => ({
            name: item.name,
            // Last.fm's similarity stays within 0 to 1 past position 100.
            match: Math.max(0, 1 - index / 100),
            url: lastfmUrl(item.artist, item.name),
            ...(item.mbid ? { mbid: item.mbid } : {}),
            ...(item.duration === undefined ? {} : { duration: item.duration }),
            artist: { name: item.artist },
          })),
        },
      })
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
      if (holdSpotifySearch) await holdSpotifySearch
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

const requested = () =>
  request.mock.calls.flatMap(([input, init]) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    if (url.hostname === 'ws.audioscrobbler.com') return ['lastfm']
    if (url.pathname === '/v1/search')
      return [`spotify ${url.searchParams.get('q') ?? ''}`]
    if (url.hostname === 'api.sonovault.now')
      return [
        `sonovault ${ResolveBodySchema.parse(JSON.parse(String(init?.body))).items.join(',')}`,
      ]
    return []
  })

async function libraryTrack(
  id: string,
  title: string,
  artist: string,
  spotifyTrackId: string | null = null,
) {
  await fixture.insert(schema.mediaItem).values({
    id,
    slug: slugifyParts(id),
    title,
    mediaType: 'track',
    sourceLabel: 'spotify',
    inLibrary: true,
    metadata: { spotifyTrackManualAddedAt: '2026-01-01T00:00:00.000Z' },
  })
  await fixture
    .insert(schema.libraryTrack)
    .values({ mediaItemId: id, spotifyTrackId })
  const artistId = `artist-${slugifyParts(artist)}`
  await fixture
    .insert(schema.artist)
    .values({ id: artistId, name: artist })
    .onConflictDoNothing()
  await fixture
    .insert(schema.mediaCredit)
    .values({ mediaItemId: id, artistId, role: 'artist' })
}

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

const jobsByTask = (task: string) =>
  fixture
    .select({
      id: schema.scrapeJob.id,
      status: schema.scrapeJob.status,
      options: schema.scrapeJob.options,
    })
    .from(schema.scrapeJob)
    .where(sql`${schema.scrapeJob.options}->>'task' = ${task}`)
    .orderBy(schema.scrapeJob.createdAt, schema.scrapeJob.id)

async function readJobId() {
  const [job] = await jobsByTask(LASTFM_SIMILAR_TASK)
  if (!job) throw new Error('Missing Last.fm read')
  return job.id
}

async function storedPage() {
  const [row] = await fixture
    .select({ items: schema.tidalSimilar.items })
    .from(schema.tidalSimilar)
    .where(
      and(
        eq(schema.tidalSimilar.mediaItemId, seed),
        eq(schema.tidalSimilar.provider, 'lastfm'),
      ),
    )
  return z.array(LastfmSuggestionSchema).parse(row?.items)
}

const lookupRows = () =>
  fixture
    .select({
      codeType: schema.spotifyCodeLookup.codeType,
      code: schema.spotifyCodeLookup.code,
      spotifyId: schema.spotifyCodeLookup.spotifyId,
      source: schema.spotifyCodeLookup.source,
      responseId: schema.spotifyCodeLookup.responseId,
      scrapeJobId: schema.spotifyCodeLookup.scrapeJobId,
    })
    .from(schema.spotifyCodeLookup)
    .orderBy(schema.spotifyCodeLookup.codeType, schema.spotifyCodeLookup.code)

/** How each item plays: a Spotify match found for it, or its track's. */
const plays = (items: Awaited<ReturnType<typeof getLastfmSimilar>>['items']) =>
  items.map((item) => [
    item.title,
    item.state,
    item.spotifySource,
    item.spotify?.spotifyId ?? item.track?.spotifyTrackId ?? null,
  ])

let created = false
beforeAll(async () => {
  vi.stubGlobal('fetch', request)
  await admin.connect()
  await admin.query(`create database ${database}`)
  created = true
  await migrate(fixture, { migrationsFolder: './drizzle' })
  await fixture
    .insert(schema.user)
    .values({ id: userId, name: 'Fixture Owner', email: 'owner@example.test' })
})
beforeEach(async () => {
  similar = []
  byMbid = new Map()
  byName = new Map()
  unavailable = null
  lookups = []
  sonovaultLines = new Map()
  isrcSearches = new Map()
  textSearches = new Map()
  spotifySearchFails = false
  holdSpotifySearch = null
  request.mockReset()
  mockProviders()
  musicbrainz.mockReset()
  musicbrainz.mockImplementation(async (inputs, options) => {
    lookups.push({ inputs: [...inputs], timeoutMs: options.timeoutMs })
    // A call that answered nothing before its deadline may be asked again at once.
    if (unavailable)
      return {
        status: 'unavailable',
        reason: unavailable,
        retryAfterMs: unavailable === 'timeout' ? 0 : null,
      }
    return {
      status: 'ok',
      exportName: 'fixture-export',
      elapsedMs: 1,
      results: inputs.map((input) => {
        const answer = (input.mbid && byMbid.get(input.mbid)) ||
          byName.get(`${input.artist}|${input.title}`) || {
            outcome: 'unmatched',
          }
        return {
          key: input.key,
          outcome: answer.outcome,
          truncated: answer.truncated ?? false,
          recordings: answer.recordings ?? [],
        }
      }),
    }
  })
  await fixture.delete(schema.scrapeJob)
  await fixture.delete(schema.spotifyCodeLookup)
  await fixture.delete(schema.providerResponse)
  await fixture.delete(schema.providerRequestState)
  await fixture.delete(schema.providerRequestEvent)
  await fixture.delete(schema.mediaItem)
  await fixture.delete(schema.artist)
  await libraryTrack(seed, 'Seed Song', 'Seed Band')
})
afterAll(async () => {
  await pool.end()
  if (created) await admin.query(`drop database ${database}`)
  await admin.end()
  vi.unstubAllGlobals()
})

describe('SIMILAR-14 to SIMILAR-17: Last.fm suggestions identified for playback', () => {
  it('maps an MBID’s ISRC through Sonovault in the Read and plays a MusicBrainz Spotify ID with no request', async () => {
    await libraryTrack(
      'plays',
      'Harbour Lights',
      'Fixture Band',
      '4uLU6hMCjMI75M1A2tKUQC',
    )
    similar = [
      {
        name: 'Afterhours Telex',
        artist: 'Halcyon Grid',
        mbid: mbid(1),
        duration: 999,
      },
      { name: 'Glass Arcade', artist: 'Halcyon Grid' },
      { name: 'Harbour Lights', artist: 'Fixture Band' },
    ]
    byMbid.set(
      mbid(1),
      matched(
        recording(10, {
          method: 'track',
          lengthMs: 348_000,
          isrcs: [isrc(1)],
        }),
      ),
    )
    byName.set(
      'Halcyon Grid|Glass Arcade',
      matched(recording(11, { spotifyTrackIds: [spotifyId(11)] })),
    )
    // Checked against MusicBrainz's length, not Last.fm's duration.
    sonovaultLines.set(
      isrc(1),
      sonovaultHit(isrc(1), 'Afterhours Telex', 349, 20),
    )

    const read = await refreshLastfmSimilar({ id: seed }, userId)
    expect(requested()).toEqual(['lastfm', `sonovault ${isrc(1)}`])
    expect(lookups).toEqual([
      {
        inputs: [
          {
            key: '0',
            mbid: mbid(1),
            artist: 'Halcyon Grid',
            title: 'Afterhours Telex',
          },
          { key: '1', artist: 'Halcyon Grid', title: 'Glass Arcade' },
        ],
        timeoutMs: 2500,
      },
    ])
    expect(plays(read.items)).toEqual([
      ['Afterhours Telex', 'spotify', 'sonovault', spotifyId(20)],
      ['Glass Arcade', 'spotify', 'musicbrainz', spotifyId(11)],
      ['Harbour Lights', 'library', null, '4uLU6hMCjMI75M1A2tKUQC'],
    ])
    expect(read.lookupJob).toBeNull()
    expect(await jobsByTask(SPOTIFY_SIMILAR_LOOKUP_TASK)).toEqual([])
    expect(await jobsByTask(SONOVAULT_SIMILAR_LOOKUP_TASK)).toEqual([])
    const [first, second, third] = await storedPage()
    expect(first?.musicbrainz).toEqual({
      status: 'matched',
      at: expect.any(String),
      recordingMbid: mbid(10),
      method: 'track',
      lengthMs: 348_000,
      isrc: isrc(1),
      spotifyTrackId: null,
    })
    expect(second?.musicbrainz).toMatchObject({
      status: 'matched',
      spotifyTrackId: spotifyId(11),
    })
    expect(third?.musicbrainz).toBeUndefined()

    // DETAIL-12: both responses are stored with the read's job and read back.
    const jobId = await readJobId()
    expect(read.job?.jobId).toBe(jobId)
    const responses = await fixture
      .select({
        id: schema.providerResponse.id,
        provider: schema.providerResponse.provider,
        ordinal: schema.providerResponse.ordinal,
      })
      .from(schema.providerResponse)
      .where(eq(schema.providerResponse.jobId, jobId))
      .orderBy(schema.providerResponse.ordinal)
    expect(
      responses.map(({ provider, ordinal }) => [provider, ordinal]),
    ).toEqual([
      ['lastfm', 1],
      ['sonovault', 2],
    ])
    const sonovaultResponse = await getJobProviderResponse(
      jobId,
      responses[1]?.id ?? '',
    )
    expect(JSON.stringify(sonovaultResponse.body)).toContain(isrc(1))
    expect(JSON.stringify(sonovaultResponse)).not.toContain(sonovaultKey)
    expect(
      (await readProviderResponseAttempt({ jobId, attempt: 1 })).map(
        ({ capture }) => capture.response.status,
      ),
    ).toEqual([200, 200])
    expect(await lookupRows()).toEqual([
      {
        codeType: 'isrc',
        code: isrc(1),
        spotifyId: spotifyId(20),
        source: 'sonovault',
        responseId: responses[1]?.id,
        scrapeJobId: jobId,
      },
    ])

    // Reading the list makes no request and no lookup.
    const calls = request.mock.calls.length
    const list = await getLastfmSimilar({ id: seed })
    expect(plays(list.items)).toEqual(plays(read.items))
    expect(request.mock.calls).toHaveLength(calls)
    expect(lookups).toHaveLength(1)

    // A second Read does not look up what already plays.
    await refreshLastfmSimilar({ id: seed }, userId)
    expect(requested()).toEqual(['lastfm', `sonovault ${isrc(1)}`, 'lastfm'])
    expect(lookups).toHaveLength(1)
    expect((await storedPage())[0]?.musicbrainz).toMatchObject({
      isrc: isrc(1),
    })
  }, 30000)

  it('sends the first 20 ISRCs in the Read, queues the rest, and searches each Sonovault miss on Spotify', async () => {
    const titles = Array.from({ length: 23 }, (_, index) => index + 1)
    similar = titles.map((n) => ({
      name: `Batch Track ${n}`,
      artist: 'Batch Band',
    }))
    for (const n of titles) {
      byName.set(
        `Batch Band|Batch Track ${n}`,
        matched(recording(100 + n, { isrcs: [isrc(100 + n)] })),
      )
      if (n !== 5 && n !== 22)
        sonovaultLines.set(
          isrc(100 + n),
          sonovaultHit(isrc(100 + n), `Batch Track ${n}`, 200, 100 + n),
        )
    }
    isrcSearches.set(isrc(105), [
      spotifyTrack(205, {
        title: 'Batch Track 5',
        artist: 'Batch Band',
        code: isrc(105),
      }),
    ])

    const read = await refreshLastfmSimilar({ id: seed }, userId)
    const jobId = await readJobId()
    const first = titles.slice(0, 20).map((n) => isrc(100 + n))
    expect(requested()).toEqual(['lastfm', `sonovault ${first.join(',')}`])
    const [batch] = await jobsByTask(SONOVAULT_SIMILAR_LOOKUP_TASK)
    expect(batch).toMatchObject({
      status: 'queued',
      options: {
        similarProvider: 'lastfm',
        itemId: seed,
        originJobId: jobId,
        tracks: [21, 22, 23].map((n) => ({
          code: isrc(100 + n),
          title: `Batch Track ${n}`,
          durationSec: 200,
        })),
      },
    })
    const [search] = await jobsByTask(SPOTIFY_SIMILAR_LOOKUP_TASK)
    expect(search).toMatchObject({
      status: 'queued',
      options: {
        originJobId: jobId,
        codes: [],
        searches: [{ lastfmPath: 'batch band/batch track 5', isrc: isrc(105) }],
      },
    })
    expect(read.lookupJob?.status).toBe('queued')
    // Each lookup is named by its own task, and the read by its steps.
    expect(read.lookupJobs).toMatchObject({
      sonovault: { jobId: batch?.id, status: 'queued' },
      spotify: { jobId: search?.id, status: 'queued' },
    })
    expect(read.job?.steps).toEqual(['lastfm', 'musicbrainz', 'sonovault'])
    expect(read.items.filter(({ state }) => state === 'spotify')).toHaveLength(
      19,
    )

    await runQueued()
    expect(requested().slice(2).sort()).toEqual(
      [
        `sonovault ${[121, 122, 123].map(isrc).join(',')}`,
        `spotify isrc:${isrc(105)}`,
        `spotify isrc:${isrc(122)}`,
      ].sort(),
    )
    // The batch's miss has its own Spotify search; neither swallowed the other.
    const searches = await jobsByTask(SPOTIFY_SIMILAR_LOOKUP_TASK)
    expect(
      searches.map(({ status, options }) => [
        status,
        options.originJobId,
        options.codes,
        options.searches,
      ]),
    ).toEqual(
      expect.arrayContaining([
        [
          'succeeded',
          jobId,
          [],
          [expect.objectContaining({ isrc: isrc(105) })],
        ],
        ['succeeded', batch?.id, [isrc(122)], []],
      ]),
    )
    expect(searches).toHaveLength(2)
    // The queued batch stored its response with its own job.
    expect(
      await readProviderResponseAttempt({ jobId: batch?.id ?? '', attempt: 1 }),
    ).toHaveLength(1)
    const list = await getLastfmSimilar({ id: seed })
    expect(list.lookupJob?.status).toBe('succeeded')
    expect(
      list.items.map(({ state, spotifySource }) => `${state}:${spotifySource}`),
    ).toEqual(
      // The ISRC search observed its result as a catalog track, which the
      // suggestion now maps to and plays through.
      titles.map((n) =>
        n === 22 ? 'none:null' : n === 5 ? 'spotify:null' : 'spotify:sonovault',
      ),
    )
    expect(list.items[4]?.track?.spotifyTrackId).toBe(spotifyId(205))
  }, 60000)

  it('searches Spotify by name for suggestions with no ISRC, then reads again without repeating the lookups', async () => {
    similar = [
      { name: 'Paper Plane', artist: 'Kite Club' },
      { name: 'Glow', artist: 'Kite Club' },
      { name: 'Echo', artist: 'Twin Rivers' },
      { name: 'Mirror', artist: 'Twin Rivers', duration: 300 },
    ]
    byName.set('Kite Club|Glow', {
      outcome: 'matched',
      recordings: [
        recording(1, { lengthMs: 180_000 }),
        recording(2, { lengthMs: 260_000 }),
      ],
    })
    byName.set('Twin Rivers|Echo', matched(recording(3, { lengthMs: 250_000 })))
    textSearches.set(textQuery('Paper Plane', 'Kite Club'), [
      spotifyTrack(301, { title: 'Paper Plane', artist: 'Kite Club' }),
      spotifyTrack(302, { title: 'Paper Plane (Live)', artist: 'Kite Club' }),
      spotifyTrack(303, { title: 'Paper Plane', artist: 'Other Band' }),
    ])
    // Two editions MusicBrainz's length cannot tell apart.
    textSearches.set(textQuery('Echo', 'Twin Rivers'), [
      spotifyTrack(311, {
        title: 'Echo',
        artist: 'Twin Rivers',
        durationSec: 250,
      }),
      spotifyTrack(312, {
        title: 'Echo',
        artist: 'Twin Rivers',
        durationSec: 251,
      }),
    ])
    // Last.fm's duration settles two editions.
    textSearches.set(textQuery('Mirror', 'Twin Rivers'), [
      spotifyTrack(321, {
        title: 'Mirror',
        artist: 'Twin Rivers',
        durationSec: 240,
      }),
      spotifyTrack(322, {
        title: 'Mirror',
        artist: 'Twin Rivers',
        durationSec: 301,
      }),
    ])

    const read = await refreshLastfmSimilar({ id: seed }, userId)
    const jobId = await readJobId()
    expect(requested()).toEqual(['lastfm'])
    expect(read.items.map(({ musicbrainz }) => musicbrainz?.status)).toEqual([
      'unmatched',
      'ambiguous',
      'matched',
      'unmatched',
    ])
    const [search] = await jobsByTask(SPOTIFY_SIMILAR_LOOKUP_TASK)
    expect(search?.options).toMatchObject({
      similarProvider: 'lastfm',
      originJobId: jobId,
      codes: [],
      searches: [
        { lastfmPath: 'kite club/paper plane', durationSec: null },
        { lastfmPath: 'kite club/glow', durationSec: null },
        // MusicBrainz's length, where it has one.
        { lastfmPath: 'twin rivers/echo', durationSec: 250 },
        { lastfmPath: 'twin rivers/mirror', durationSec: 300 },
      ],
    })
    // TIDAL's list does not follow Last.fm's lookups.
    expect(
      (await getTidalSimilar({ kind: 'tracks', id: seed })).lookupJob,
    ).toBeNull()

    await runQueued()
    expect(requested().slice(1)).toEqual([
      `spotify ${textQuery('Paper Plane', 'Kite Club')}`,
      `spotify ${textQuery('Glow', 'Kite Club')}`,
      `spotify ${textQuery('Echo', 'Twin Rivers')}`,
      `spotify ${textQuery('Mirror', 'Twin Rivers')}`,
    ])
    const list = await getLastfmSimilar({ id: seed })
    expect(plays(list.items)).toEqual([
      ['Paper Plane', 'spotify', 'spotify', spotifyId(301)],
      ['Glow', 'none', null, null],
      ['Echo', 'none', null, null],
      ['Mirror', 'spotify', 'spotify', spotifyId(322)],
    ])
    expect(list.lookupJob).toMatchObject({
      jobId: search?.id,
      status: 'succeeded',
    })
    expect(await lookupRows()).toEqual(
      [
        'kite club/glow',
        'kite club/paper plane',
        'twin rivers/echo',
        'twin rivers/mirror',
      ].map((code) => ({
        codeType: 'lastfm',
        code,
        spotifyId:
          code === 'kite club/paper plane'
            ? spotifyId(301)
            : code === 'twin rivers/mirror'
              ? spotifyId(322)
              : null,
        source: 'spotify',
        responseId: null,
        scrapeJobId: search?.id,
      })),
    )
    // DETAIL-12: the searches' responses are stored with the job and replay.
    const captures = (
      await readProviderResponseAttempt({ jobId: search?.id ?? '', attempt: 1 })
    ).map(({ capture }) => capture)
    expect(captures.length).toBeGreaterThanOrEqual(4)
    const [finished] = await jobsByTask(SPOTIFY_SIMILAR_LOOKUP_TASK)
    const replay = await replayProviderTask(
      SPOTIFY_SIMILAR_LOOKUP_TASK,
      'spotify',
      ProviderTaskReplayStepsSchema.parse(
        finished?.options.providerReplaySteps,
      ),
      captures,
    )
    expect(replay).toHaveLength(4)

    // Mapped and recently missed suggestions are not looked up again.
    await refreshLastfmSimilar({ id: seed }, userId)
    expect(requested().slice(5)).toEqual(['lastfm'])
    expect(lookups).toHaveLength(1)
    expect(await jobsByTask(SPOTIFY_SIMILAR_LOOKUP_TASK)).toHaveLength(1)
  }, 60000)

  it('searches a mixed page one suggestion at a time in Last.fm’s order, whichever kind each needs', async () => {
    similar = [
      { name: 'Amber Gate', artist: 'Mixed Band' },
      { name: 'Brass Moon', artist: 'Mixed Band' },
      { name: 'Cold Signal', artist: 'Mixed Band' },
      { name: 'Dune Static', artist: 'Mixed Band' },
      { name: 'Ember Line', artist: 'Mixed Band' },
    ]
    byName.set(
      'Mixed Band|Amber Gate',
      matched(recording(501, { isrcs: [isrc(501)] })),
    )
    byName.set(
      'Mixed Band|Cold Signal',
      matched(recording(503, { isrcs: [isrc(503)] })),
    )
    byName.set('Mixed Band|Dune Static', { outcome: 'skipped' })
    await refreshLastfmSimilar({ id: seed }, userId)
    // Sonovault knows neither ISRC.
    expect(requested()).toEqual([
      'lastfm',
      `sonovault ${isrc(501)},${isrc(503)}`,
    ])

    byName.set(
      'Mixed Band|Dune Static',
      matched(recording(504, { isrcs: [isrc(504)] })),
    )
    await runQueued()
    expect(
      lookups.map(({ timeoutMs, inputs }) => [timeoutMs, inputs.length]),
    ).toEqual([
      [2500, 5],
      [15000, 1],
    ])
    expect(requested().slice(2)).toEqual([
      `spotify isrc:${isrc(501)}`,
      `spotify ${textQuery('Brass Moon', 'Mixed Band')}`,
      `spotify isrc:${isrc(503)}`,
      `spotify isrc:${isrc(504)}`,
      `spotify ${textQuery('Ember Line', 'Mixed Band')}`,
    ])
  }, 30000)

  it('looks up a suggestion MusicBrainz skipped once more in the Spotify job', async () => {
    similar = [
      { name: 'Halogen', artist: 'Halcyon Grid' },
      { name: 'Lantern Code', artist: 'Halcyon Grid' },
      { name: 'Quiet Relay', artist: 'Halcyon Grid' },
    ]
    for (const { name } of similar)
      byName.set(`Halcyon Grid|${name}`, { outcome: 'skipped' })
    const read = await refreshLastfmSimilar({ id: seed }, userId)
    expect(read.items.map(({ state }) => state)).toEqual([
      'unsearched',
      'unsearched',
      'unsearched',
    ])
    const [search] = await jobsByTask(SPOTIFY_SIMILAR_LOOKUP_TASK)
    expect(search?.options).toMatchObject({
      codes: [],
      searches: similar.map(({ name }) => ({ title: name, retry: true })),
    })

    byName.set(
      'Halcyon Grid|Halogen',
      matched(recording(40, { spotifyTrackIds: [spotifyId(40)] })),
    )
    byName.set(
      'Halcyon Grid|Lantern Code',
      matched(recording(41, { isrcs: [isrc(41)] })),
    )
    isrcSearches.set(isrc(41), [
      spotifyTrack(41, {
        title: 'Lantern Code',
        artist: 'Halcyon Grid',
        code: isrc(41),
      }),
    ])
    await runQueued()
    expect(
      lookups.map(({ timeoutMs, inputs }) => [timeoutMs, inputs.length]),
    ).toEqual([
      [2500, 3],
      [15000, 3],
    ])
    // The ISRC goes to Spotify directly; a Spotify ID needs no request.
    expect(requested()).toEqual([
      'lastfm',
      `spotify isrc:${isrc(41)}`,
      `spotify ${textQuery('Quiet Relay', 'Halcyon Grid')}`,
    ])
    const list = await getLastfmSimilar({ id: seed })
    expect(plays(list.items)).toEqual([
      ['Halogen', 'spotify', 'musicbrainz', spotifyId(40)],
      // Through the catalog track its ISRC search observed.
      ['Lantern Code', 'spotify', null, spotifyId(41)],
      ['Quiet Relay', 'none', null, null],
    ])
    expect(
      (await storedPage()).map(({ musicbrainz }) => musicbrainz?.status),
    ).toEqual(['matched', 'matched', 'skipped'])
  }, 30000)

  it('looks up the suggestions once more in the Spotify job when the whole MusicBrainz call ran out of time', async () => {
    unavailable = 'timeout'
    similar = [
      { name: 'Halogen', artist: 'Halcyon Grid' },
      { name: 'Lantern Code', artist: 'Halcyon Grid' },
      { name: 'Quiet Relay', artist: 'Halcyon Grid' },
    ]
    await refreshLastfmSimilar({ id: seed }, userId)
    expect(
      (await storedPage()).map(({ musicbrainz }) => musicbrainz?.status),
    ).toEqual(['unavailable', 'unavailable', 'unavailable'])
    const [search] = await jobsByTask(SPOTIFY_SIMILAR_LOOKUP_TASK)
    expect(search?.options).toMatchObject({
      codes: [],
      searches: similar.map(({ name }) => ({ title: name, retry: true })),
    })

    unavailable = null
    byName.set(
      'Halcyon Grid|Halogen',
      matched(recording(40, { spotifyTrackIds: [spotifyId(40)] })),
    )
    byName.set(
      'Halcyon Grid|Lantern Code',
      matched(recording(41, { isrcs: [isrc(41)] })),
    )
    isrcSearches.set(isrc(41), [
      spotifyTrack(41, {
        title: 'Lantern Code',
        artist: 'Halcyon Grid',
        code: isrc(41),
      }),
    ])
    await runQueued()
    // Asked once more with the long deadline before any Spotify search.
    expect(
      lookups.map(({ timeoutMs, inputs }) => [timeoutMs, inputs.length]),
    ).toEqual([
      [2500, 3],
      [15000, 3],
    ])
    expect(requested()).toEqual([
      'lastfm',
      `spotify isrc:${isrc(41)}`,
      `spotify ${textQuery('Quiet Relay', 'Halcyon Grid')}`,
    ])
    expect(plays((await getLastfmSimilar({ id: seed })).items)).toEqual([
      ['Halogen', 'spotify', 'musicbrainz', spotifyId(40)],
      ['Lantern Code', 'spotify', null, spotifyId(41)],
      ['Quiet Relay', 'none', null, null],
    ])
    expect(
      (await storedPage()).map(({ musicbrainz }) => musicbrainz?.status),
    ).toEqual(['matched', 'matched', 'unmatched'])
  }, 30000)

  it('keeps the second MusicBrainz answers when the Spotify job is cut short', async () => {
    unavailable = 'timeout'
    similar = [
      { name: 'Halogen', artist: 'Halcyon Grid' },
      { name: 'Lantern Code', artist: 'Halcyon Grid' },
    ]
    await refreshLastfmSimilar({ id: seed }, userId)
    unavailable = null
    byName.set(
      'Halcyon Grid|Halogen',
      matched(recording(40, { spotifyTrackIds: [spotifyId(40)] })),
    )
    byName.set(
      'Halcyon Grid|Lantern Code',
      matched(recording(41, { isrcs: [isrc(41)] })),
    )
    spotifySearchFails = true
    await runQueued()
    const [search] = await jobsByTask(SPOTIFY_SIMILAR_LOOKUP_TASK)
    expect(search?.status).toBe('failed')
    expect(
      (await storedPage()).map(({ musicbrainz }) => musicbrainz?.status),
    ).toEqual(['matched', 'matched'])
    expect(plays((await getLastfmSimilar({ id: seed })).items)).toEqual([
      ['Halogen', 'spotify', 'musicbrainz', spotifyId(40)],
      ['Lantern Code', 'unsearched', null, null],
    ])
  }, 30000)

  it('recovers a lost queued Spotify lookup at the hosted lease deadline without searching again', async () => {
    unavailable = 'timeout'
    similar = [
      { name: 'Halogen', artist: 'Halcyon Grid' },
      { name: 'Lantern Code', artist: 'Halcyon Grid' },
    ]
    const read = await refreshLastfmSimilar({ id: seed }, userId)
    unavailable = null
    byName.set(
      'Halcyon Grid|Halogen',
      matched(recording(40, { spotifyTrackIds: [spotifyId(40)] })),
    )
    byName.set(
      'Halcyon Grid|Lantern Code',
      matched(recording(41, { isrcs: [isrc(41)] })),
    )

    const [queued] = await jobsByTask(SPOTIFY_SIMILAR_LOOKUP_TASK)
    if (!queued) throw new Error('Expected a queued Spotify search')
    let state: CloudJobCoordinatorState | undefined
    let now = Date.now()
    const messages: CloudJobMessage[] = []
    const coordinator = new CloudJobCoordinator({
      storage: {
        load: async () => structuredClone(state),
        save: async (next) => {
          state = structuredClone(next)
        },
      },
      send: async (message) => {
        messages.push(message)
      },
      policy: async () => ({ maxConcurrent: 1, blocked: false, wakeAt: null }),
      queued: listCloudQueuedJobIds,
      recover: recoverCloudJobById,
      now: () => now,
    })
    await coordinator.setPaused('spotify', false, [queued.id])
    await coordinator.alarm()
    const [body] = messages
    if (!body) throw new Error('Expected a Spotify queue delivery')
    let releaseSpotifySearch = () => {}
    holdSpotifySearch = new Promise<void>((resolve) => {
      releaseSpotifySearch = resolve
    })
    const delivery = { body, ack: vi.fn(), retry: vi.fn() }
    const work = consumeCloudJobMessage(delivery, {
      getByName: () => coordinator,
    })
    try {
      const expectedRequests = ['lastfm', `spotify isrc:${isrc(41)}`]
      await vi.waitFor(() => expect(requested()).toEqual(expectedRequests))
      await fixture
        .update(schema.scrapeJob)
        .set({ updatedAt: new Date(Date.now() - 15 * 60_000 - 1) })
        .where(eq(schema.scrapeJob.id, queued.id))
      await recoverInterruptedSimilarReads()
      expect((await getJob(queued.id))?.status).toBe('running')

      now += CLOUD_JOB_LEASE_MS
      await coordinator.alarm()
      expect(await getJob(queued.id)).toMatchObject({
        status: 'failed',
        logs: expect.arrayContaining([
          expect.objectContaining({
            metadata: expect.objectContaining({ reason: 'worker_interrupted' }),
          }),
        ]),
      })
      releaseSpotifySearch()
      await work
      await coordinator.alarm()
      expect(delivery.ack).toHaveBeenCalledOnce()
      expect(delivery.retry).not.toHaveBeenCalled()
      expect(messages).toEqual([body])
      expect(requested()).toEqual(expectedRequests)
      expect((await getJob(queued.id))?.status).toBe('failed')
      const recovered = await getLastfmSimilar({ id: seed })
      expect(recovered.job?.jobId).toBe(read.job?.jobId)
      expect(plays(recovered.items)).toEqual([
        ['Halogen', 'spotify', 'musicbrainz', spotifyId(40)],
        ['Lantern Code', 'unsearched', null, null],
      ])
    } finally {
      releaseSpotifySearch()
      await work
    }
  }, 30000)

  it.each(notRetried)(
    'answers MusicBrainz unavailable (%s) without storing a miss and searches those suggestions by name',
    async (reason) => {
      unavailable = reason
      similar = [
        { name: 'Night', artist: 'Day', mbid: mbid(70) },
        { name: 'Dawn', artist: 'Day' },
      ]
      const read = await refreshLastfmSimilar({ id: seed }, userId)
      expect(read.job?.status).toBe('succeeded')
      expect(read.items.map(({ state }) => state)).toEqual([
        'unsearched',
        'unsearched',
      ])
      expect(
        (await storedPage()).map(({ musicbrainz }) => musicbrainz),
      ).toEqual([
        { status: 'unavailable', at: expect.any(String), reason },
        { status: 'unavailable', at: expect.any(String), reason },
      ])
      expect(await lookupRows()).toEqual([])
      const [search] = await jobsByTask(SPOTIFY_SIMILAR_LOOKUP_TASK)
      expect(search?.options).toMatchObject({
        codes: [],
        searches: [
          { lastfmPath: 'day/night', mbid: mbid(70) },
          { lastfmPath: 'day/dawn' },
        ],
      })

      // The next Read asks MusicBrainz again; a search already made is not repeated.
      await refreshLastfmSimilar({ id: seed }, userId)
      expect(lookups).toHaveLength(2)
      await runQueued()
      expect(requested().filter((line) => line.startsWith('spotify'))).toEqual([
        `spotify ${textQuery('Night', 'Day')}`,
        `spotify ${textQuery('Dawn', 'Day')}`,
      ])
      // The Spotify jobs did not ask MusicBrainz again.
      expect(lookups).toHaveLength(2)
      expect(await jobsByTask(SPOTIFY_SIMILAR_LOOKUP_TASK)).toHaveLength(2)
    },
    30000,
  )

  it('keeps the owner’s choice over every other source, through later lookups, Reads and maintenance', async () => {
    similar = [{ name: 'Afterglow', artist: 'Fixture Band' }]
    byName.set(
      'Fixture Band|Afterglow',
      matched(
        recording(60, { isrcs: [isrc(60)], spotifyTrackIds: [spotifyId(60)] }),
      ),
    )
    const read = await refreshLastfmSimilar({ id: seed }, userId)
    expect(plays(read.items)).toEqual([
      ['Afterglow', 'spotify', 'musicbrainz', spotifyId(60)],
    ])
    const jobId = await readJobId()
    const match = (n: number) => ({
      spotifyId: spotifyId(n),
      url: `https://open.spotify.com/track/${spotifyId(n)}`,
      title: 'Afterglow',
      artists: ['Fixture Band'],
      albumName: null,
      spotifyAlbumId: null,
      artworkUrl: null,
      durationSec: 200,
      trackCount: null,
    })
    await storeSpotifyCodeLookup({
      kind: 'track',
      key: isrc(60),
      match: match(61),
      jobId,
      sonovault: { responseId: 'fixture-response', fetchedAt: new Date() },
    })
    await storeSpotifyCodeLookup({
      kind: 'lastfm',
      key: 'fixture band/afterglow',
      match: match(62),
      jobId,
    })
    expect(plays((await getLastfmSimilar({ id: seed })).items)).toEqual([
      ['Afterglow', 'spotify', 'sonovault', spotifyId(61)],
    ])
    await storeSpotifyCodeLookup({
      kind: 'lastfm',
      key: 'fixture band/afterglow',
      match: match(63),
      jobId: null,
      manual: { responseId: null },
    })
    expect(plays((await getLastfmSimilar({ id: seed })).items)).toEqual([
      ['Afterglow', 'spotify', 'manual', spotifyId(63)],
    ])
    // A later search's result or miss does not replace it.
    await storeSpotifyCodeLookup({
      kind: 'lastfm',
      key: 'fixture band/afterglow',
      match: null,
      jobId,
    })
    await removeSonovaultData()
    await fixture
      .update(schema.spotifyCodeLookup)
      .set({ searchedAt: sql`now() - interval '2 years'` })
    await queueSonovaultRefresh(userId)
    await refreshLastfmSimilar({ id: seed }, userId)
    expect(lookups).toHaveLength(1)
    expect(plays((await getLastfmSimilar({ id: seed })).items)).toEqual([
      ['Afterglow', 'spotify', 'manual', spotifyId(63)],
    ])
    expect(await lookupRows()).toEqual([
      {
        codeType: 'lastfm',
        code: 'fixture band/afterglow',
        spotifyId: spotifyId(63),
        source: 'manual',
        responseId: null,
        scrapeJobId: null,
      },
    ])
    expect(await jobsByTask(SPOTIFY_SIMILAR_LOOKUP_TASK)).toEqual([])
  }, 30000)
})

describe('a 250-track Last.fm read', () => {
  /** Position n (from 1): every tenth has no recording in MusicBrainz; the rest have ISRC isrc(1000 + n). */
  const wide = (count: number) => {
    const positions = Array.from({ length: count }, (_, index) => index + 1)
    similar = positions.map((n) => ({
      name: `Long Track ${n}`,
      artist: 'Long Band',
    }))
    for (const n of positions) {
      if (n % 10 === 0) continue
      byName.set(
        `Long Band|Long Track ${n}`,
        matched(recording(1000 + n, { isrcs: [isrc(1000 + n)] })),
      )
      // Sonovault misses positions 3 and 7.
      if (n !== 3 && n !== 7)
        sonovaultLines.set(
          isrc(1000 + n),
          sonovaultHit(isrc(1000 + n), `Long Track ${n}`, 200, 1000 + n),
        )
    }
  }
  /** Everything the read sent or queued for Sonovault and Spotify. */
  const paidLookups = async () => ({
    inRequest: requested().filter((line) => line.startsWith('sonovault ')),
    batches: (await jobsByTask(SONOVAULT_SIMILAR_LOOKUP_TASK)).map(
      ({ options }) =>
        z
          .array(z.object({ code: z.string() }))
          .parse(options.tracks)
          .map(({ code }) => code),
    ),
    spotify: (await jobsByTask(SPOTIFY_SIMILAR_LOOKUP_TASK)).map(
      ({ options }) =>
        z
          .object({
            codes: z.array(z.string()),
            searches: z.array(
              z.object({ lastfmPath: z.string(), isrc: z.string().optional() }),
            ),
          })
          .parse(options),
    ),
  })
  const codes = (positions: number[]) => positions.map((n) => isrc(1000 + n))
  const withIsrc = (from: number, to: number) =>
    Array.from({ length: to - from + 1 }, (_, index) => from + index).filter(
      (n) => n % 10 !== 0,
    )

  it('sends only positions 1 to 100 to Sonovault and Spotify, as a 100-track read does', async () => {
    // The same first 100 positions alone, as Last.fm's 100 were before.
    wide(100)
    await refreshLastfmSimilar({ id: seed }, userId)
    const hundred = await paidLookups()
    await fixture.delete(schema.scrapeJob)
    await fixture.delete(schema.spotifyCodeLookup)
    await fixture.delete(schema.providerResponse)
    await fixture.delete(schema.providerRequestState)
    await fixture.delete(schema.providerRequestEvent)
    await fixture.delete(schema.tidalSimilar)
    request.mockClear()
    lookups = []

    wide(250)
    const read = await refreshLastfmSimilar({ id: seed }, userId)
    expect(read.items).toHaveLength(250)
    const paid = await paidLookups()
    expect(paid).toEqual(hundred)
    // 90 of the first 100 have an ISRC: 20 in the Read, 70 in four batches.
    expect(paid.inRequest).toEqual([
      `sonovault ${codes(withIsrc(1, 22)).join(',')}`,
    ])
    const queued = withIsrc(23, 100)
    expect(paid.batches).toEqual([
      codes(queued.slice(0, 20)),
      codes(queued.slice(20, 40)),
      codes(queued.slice(40, 60)),
      codes(queued.slice(60)),
    ])
    expect(paid.batches.flat()).toHaveLength(70)
    // One Spotify lookup: the two Sonovault misses and the ten with no ISRC.
    expect(paid.spotify).toHaveLength(1)
    expect(paid.spotify[0]?.codes).toEqual([])
    expect(
      paid.spotify[0]?.searches.map(({ lastfmPath, isrc: code }) => [
        lastfmPath,
        code ?? null,
      ]),
    ).toEqual(
      [3, 7, 10, 20, 30, 40, 50, 60, 70, 80, 90, 100].map((n) => [
        `long band/long track ${n}`,
        n % 10 === 0 ? null : isrc(1000 + n),
      ]),
    )
    // Positions 101 to 250 keep MusicBrainz's ISRC, unsent to paid lookups.
    const sent = new Set([
      ...paid.inRequest.flatMap((line) => line.slice(10).split(',')),
      ...paid.batches.flat(),
    ])
    const stored = await storedPage()
    expect(stored).toHaveLength(250)
    for (const n of withIsrc(101, 250)) {
      expect(stored[n - 1]?.musicbrainz).toMatchObject({ isrc: isrc(1000 + n) })
      expect(sent.has(isrc(1000 + n))).toBe(false)
    }
    expect(
      read.items
        .slice(100)
        .filter(({ spotifySource }) => spotifySource !== null),
    ).toEqual([])
  }, 60000)

  it('asks MusicBrainz about positions 101 to 250 in a second call of at most 200', async () => {
    wide(250)
    await refreshLastfmSimilar({ id: seed }, userId)
    expect(lookups).toHaveLength(2)
    const [first, second] = lookups
    expect(first?.inputs.map(({ title }) => title)).toEqual(
      Array.from({ length: 100 }, (_, index) => `Long Track ${index + 1}`),
    )
    expect(second?.inputs.map(({ title }) => title)).toEqual(
      Array.from({ length: 150 }, (_, index) => `Long Track ${index + 101}`),
    )
    for (const call of lookups)
      expect(call.inputs.length).toBeLessThanOrEqual(200)
    // The second call has what is left of the 2.5 s deadline.
    expect(first?.timeoutMs).toBeLessThanOrEqual(2500)
    expect(second?.timeoutMs).toBeGreaterThan(0)
    expect(second?.timeoutMs).toBeLessThanOrEqual(first?.timeoutMs ?? 0)
    const stored = await storedPage()
    expect(stored[150]?.musicbrainz).toMatchObject({
      status: 'matched',
      isrc: isrc(1151),
    })
    expect(stored[149]?.musicbrainz).toMatchObject({ status: 'unmatched' })
  }, 60000)
})
