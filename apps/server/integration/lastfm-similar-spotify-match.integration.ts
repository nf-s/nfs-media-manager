import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { eq, inArray, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest'
import type { MusicBrainzLocalRecordingLookupInput } from '@repo/schemas/musicbrainz-local'
import { SPOTIFY_SIMILAR_LOOKUP_TASK } from '@repo/schemas/tidal'
import type { TrackPlaybackSimilar } from '@repo/schemas/track-playlist-additions'
import { env } from '@/env'
import { slugifyParts } from '@/lib/media-utils'
import { lastfmPlugin } from '@/plugins/builtin/lastfm'
import { sonovaultPlugin } from '@/plugins/builtin/sonovault'
import { spotifyPlugin } from '@/plugins/builtin/spotify'
import { spotifyTokenFixture } from '@/plugins/builtin/__tests__/fixtures/spotify'
import * as schema from '@/schemas/db'

const database = `lastfm_similar_spotify_match_${randomUUID().replaceAll('-', '')}`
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
  musicbrainz: vi.fn(
    async (inputs: readonly MusicBrainzLocalRecordingLookupInput[]) => ({
      status: 'ok' as const,
      exportName: 'fixture-export',
      elapsedMs: 1,
      results: inputs.map((input) => ({
        key: input.key,
        outcome: 'unmatched' as const,
        truncated: false,
        recordings: [],
      })),
    }),
  ),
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
        ? { apiKey: 'offline-fixture-sonovault-key' }
        : {
            clientId: 'offline-spotify-client',
            clientSecret: 'offline-spotify-secret',
            market: 'AU',
          },
}))
// The owner's local MusicBrainz database, at the module boundary: it knows
// none of the suggestions.
vi.mock('@/services/musicbrainz-local/lookup', () => ({
  lookupMusicBrainzLocalRecordings: musicbrainz,
}))

import { processQueuedJobs } from '@/services/jobs'
import {
  getMediaSourceSnapshot,
  listMediaSourceSnapshots,
} from '@/services/history'
import {
  getLastfmSimilar,
  refreshLastfmSimilar,
} from '@/services/lastfm-similar'
import {
  matchLastfmSimilarSpotify,
  searchLastfmSimilarSpotify,
} from '@/services/lastfm-similar-spotify-match'
import { removeSonovaultData } from '@/services/sonovault-track-lookup'
import { storeSpotifyCodeLookup } from '@/services/spotify-similar-lookup'
import { listSpotifyTrackSearchStatuses } from '@/services/spotify-track-search'
import { checkSpotifyTrackPlaylistAddition } from '@/services/spotify-track-playlist-additions'
import { observePlaybackCatalog } from '@/services/playback-catalog'

const userId = 'fixture-owner'
const otherUserId = 'fixture-other'
const seed = 'seed-track'
const spotifyId = (n: number) => `fixturespotify${String(n).padStart(8, '0')}`
const paperPlane = 'kite club/paper plane'
const glow = 'kite club/glow'

const similar = [
  { name: 'Paper Plane', artist: 'Kite Club' },
  { name: 'Glow', artist: 'Kite Club' },
]
let searches = new Map<string, unknown[]>()

const spotifyTrack = (n: number, title: string, durationSec: number) => ({
  type: 'track',
  id: spotifyId(n),
  name: title,
  duration_ms: durationSec * 1000,
  artists: [{ id: spotifyId(900), name: 'Kite Club' }],
  album: {
    id: spotifyId(n + 500),
    name: `Release ${n}`,
    album_type: 'album',
    release_date: '2021-01-01',
    images: [{ url: `https://i.scdn.co/image/fixture${n}` }],
  },
  external_ids: {},
})
const defaultQuery = 'track:"Paper Plane" artist:"Kite Club"'
const lastfmUrl = (artist: string, track: string) =>
  `https://www.last.fm/music/${artist.replaceAll(' ', '+')}/_/${track.replaceAll(' ', '+')}`

function mockProviders() {
  request.mockImplementation(async (input) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    if (url.origin + url.pathname === 'https://ws.audioscrobbler.com/2.0/')
      return Response.json({
        similartracks: {
          track: similar.map((item, index) => ({
            name: item.name,
            match: 1 - index / 100,
            url: lastfmUrl(item.artist, item.name),
            artist: { name: item.artist },
          })),
        },
      })
    if (url.hostname === 'accounts.spotify.com')
      return Response.json(spotifyTokenFixture)
    if (url.href.startsWith('https://api.spotify.com/v1/search')) {
      const items = searches.get(url.searchParams.get('q') ?? '') ?? []
      return Response.json({
        tracks: { items, offset: 0, total: items.length },
      })
    }
    throw new Error(`Unexpected request ${url.href}`)
  })
}

const spotifySearches = () =>
  request.mock.calls.flatMap(([input]) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    return url.pathname === '/v1/search'
      ? [url.searchParams.get('q') ?? '']
      : []
  })

async function libraryTrack(
  id: string,
  title: string,
  artist: string,
  options: { inLibrary?: boolean; spotifyTrackId?: string } = {},
) {
  await fixture.insert(schema.mediaItem).values({
    id,
    slug: slugifyParts(id),
    title,
    mediaType: 'track',
    sourceLabel: 'spotify',
    inLibrary: options.inLibrary ?? true,
    metadata: { spotifyTrackManualAddedAt: '2026-01-01T00:00:00.000Z' },
  })
  await fixture
    .insert(schema.libraryTrack)
    .values({ mediaItemId: id, spotifyTrackId: options.spotifyTrackId ?? null })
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

const spotifyJobs = () =>
  fixture
    .select({ id: schema.scrapeJob.id, status: schema.scrapeJob.status })
    .from(schema.scrapeJob)
    .where(
      sql`${schema.scrapeJob.options}->>'task' = ${SPOTIFY_SIMILAR_LOOKUP_TASK}`,
    )

const lookupRows = () =>
  fixture
    .select({
      code: schema.spotifyCodeLookup.code,
      spotifyId: schema.spotifyCodeLookup.spotifyId,
      source: schema.spotifyCodeLookup.source,
      responseId: schema.spotifyCodeLookup.responseId,
      scrapeJobId: schema.spotifyCodeLookup.scrapeJobId,
    })
    .from(schema.spotifyCodeLookup)
    .where(eq(schema.spotifyCodeLookup.codeType, 'lastfm'))
    .orderBy(schema.spotifyCodeLookup.code)

const plays = (items: Awaited<ReturnType<typeof getLastfmSimilar>>['items']) =>
  items.map((item) => [
    item.lastfmPath,
    item.state,
    item.spotifySource,
    item.spotify?.spotifyId ?? null,
  ])

const refusal = (statusCode: number) => ({ response: { statusCode } })

const decisions = () => fixture.select().from(schema.matchDecision)

let created = false
beforeAll(async () => {
  vi.stubGlobal('fetch', request)
  await admin.connect()
  await admin.query(`create database ${database}`)
  created = true
  await migrate(fixture, { migrationsFolder: './drizzle' })
  await fixture.insert(schema.user).values([
    { id: userId, name: 'Fixture Owner', email: 'owner@example.test' },
    { id: otherUserId, name: 'Fixture Other', email: 'other@example.test' },
  ])
})
beforeEach(async () => {
  searches = new Map([
    // Two editions that the automatic rule cannot choose between.
    [
      defaultQuery,
      [
        spotifyTrack(1, 'Paper Plane', 200),
        spotifyTrack(2, 'Paper Plane', 240),
      ],
    ],
    ['Paper Plane acoustic', [spotifyTrack(3, 'Paper Plane (Acoustic)', 180)]],
  ])
  request.mockReset()
  mockProviders()
  await fixture.delete(schema.scrapeJob)
  await fixture.delete(schema.matchDecision)
  await fixture.delete(schema.spotifyCodeLookup)
  await fixture.delete(schema.providerResponse)
  await fixture.delete(schema.providerRequestState)
  await fixture.delete(schema.providerRequestEvent)
  await fixture.delete(schema.mediaItem)
  await fixture.delete(schema.artist)
  await libraryTrack(seed, 'Seed Song', 'Seed Band')
  await refreshLastfmSimilar({ id: seed }, userId)
})
afterAll(async () => {
  await pool.end()
  if (created) await admin.query(`drop database ${database}`)
  await admin.end()
  vi.unstubAllGlobals()
})

describe('SIMILAR-18: manual Spotify search for a Last.fm suggestion', () => {
  it('searches in the request, stores the response on the track and saves the chosen candidate', async () => {
    const before = request.mock.calls.length
    const search = await searchLastfmSimilarSpotify(
      { id: seed, lastfmPath: paperPlane },
      userId,
    )
    expect(spotifySearches()).toEqual([defaultQuery])
    expect(request.mock.calls.length).toBeGreaterThan(before)
    expect(search).toMatchObject({
      lastfmPath: paperPlane,
      query: defaultQuery,
      candidates: [
        { spotifyTrackId: spotifyId(1) },
        { spotifyTrackId: spotifyId(2) },
      ],
    })
    // The results are not recorded as catalog tracks.
    expect(
      search.candidates.map(({ catalogMediaItemId }) => catalogMediaItemId),
    ).toEqual([undefined, undefined])
    // DETAIL-12: the response is stored on the track and reads back.
    expect(
      await getMediaSourceSnapshot(seed, 'spotify', search.searchId),
    ).toMatchObject({
      data: {
        request: { url: expect.stringContaining('/v1/search') },
        response: { status: 200, body: { state: 'captured' } },
      },
      normalizedData: {
        kind: 'lastfm-similar-spotify-search',
        trackId: seed,
        lastfmPath: paperPlane,
        query: defaultQuery,
      },
    })
    // It is not one of the track's own Spotify searches.
    expect(
      await listSpotifyTrackSearchStatuses({ trackIds: [seed] }, userId),
    ).toMatchObject({
      items: [{ lastAttemptAt: null, lastSuccessfulAt: null }],
    })
    expect((await spotifyJobs()).map(({ status }) => status)).toEqual([
      'queued',
    ])

    const list = await matchLastfmSimilarSpotify(
      {
        id: seed,
        lastfmPath: paperPlane,
        searchId: search.searchId,
        spotifyTrackId: spotifyId(2),
      },
      userId,
    )
    expect(plays(list.items)).toEqual([
      [paperPlane, 'spotify', 'manual', spotifyId(2)],
      [glow, 'unsearched', null, null],
    ])
    expect(await lookupRows()).toEqual([
      {
        code: paperPlane,
        spotifyId: spotifyId(2),
        source: 'manual',
        responseId: search.searchId,
        scrapeJobId: null,
      },
    ])
    const listed = (n: number) => ({
      referenceType: 'track',
      externalId: spotifyId(n),
      title: 'Paper Plane',
      credits: ['Kite Club'],
      year: 2021,
    })
    expect(await decisions()).toMatchObject([
      {
        subjectKind: 'similar-suggestion',
        subjectId: JSON.stringify(['lastfm', seed, paperPlane]),
        subjectIdentity: {
          title: 'Paper Plane',
          credits: ['Kite Club'],
          year: null,
        },
        provider: 'spotify',
        step: 'similar-spotify-match',
        action: 'choose-candidate',
        origin: 'search',
        chosenReferenceType: 'track',
        chosenExternalId: spotifyId(2),
        chosenIdentity: {
          title: 'Paper Plane',
          credits: ['Kite Club'],
          year: 2021,
        },
        jobId: null,
        candidates: [
          { rank: 1, ...listed(1) },
          { rank: 2, ...listed(2) },
        ],
        details: { searchId: search.searchId, responseId: search.searchId },
        decidedByUserId: userId,
      },
    ])
    expect(spotifySearches()).toEqual([defaultQuery])
  }, 30000)

  it('saves a Spotify choice for an unresolved recommendation with two unplayable library editions', async () => {
    const candidateIds = ['edition-paper-plane-a', 'edition-paper-plane-b']
    for (const id of candidateIds)
      await libraryTrack(id, 'Paper Plane', 'Kite Club')
    const [before] = (await getLastfmSimilar({ id: seed })).items
    expect(before).toMatchObject({
      library: null,
      libraryMatch: null,
      state: 'unsearched',
      matchReview: {
        decision: null,
        candidates: candidateIds.map((id) => ({ id, spotifyTrackId: null })),
      },
    })
    const editions = () =>
      fixture
        .select()
        .from(schema.libraryTrack)
        .where(inArray(schema.libraryTrack.mediaItemId, candidateIds))
        .orderBy(schema.libraryTrack.mediaItemId)
    const versionsBefore = await editions()
    const search = await searchLastfmSimilarSpotify(
      { id: seed, lastfmPath: paperPlane },
      userId,
    )
    expect(search).toMatchObject({
      lastfmPath: paperPlane,
      query: defaultQuery,
    })
    expect(await editions()).toEqual(versionsBefore)
    expect(await lookupRows()).toEqual([])

    const list = await matchLastfmSimilarSpotify(
      {
        id: seed,
        lastfmPath: paperPlane,
        searchId: search.searchId,
        spotifyTrackId: spotifyId(2),
      },
      userId,
    )
    expect(list.items[0]).toMatchObject({
      library: null,
      libraryMatch: null,
      state: 'spotify',
      spotifySource: 'manual',
      spotify: { spotifyId: spotifyId(2) },
      matchReview: {
        decision: null,
        candidates: candidateIds.map((id) => ({ id, spotifyTrackId: null })),
      },
    })
    expect(await editions()).toEqual(versionsBefore)
    expect(await fixture.select().from(schema.similarMatchDecision)).toEqual([])
    expect(await lookupRows()).toMatchObject([
      {
        code: paperPlane,
        spotifyId: spotifyId(2),
        source: 'manual',
        responseId: search.searchId,
      },
    ])
  }, 30000)

  it('changes nothing with a search alone, and plays the chosen track after a search found the exact name', async () => {
    // The default search finds one track with the suggestion's exact name.
    searches.set(defaultQuery, [spotifyTrack(1, 'Paper Plane', 200)])
    const tracks = () =>
      fixture
        .select({ id: schema.mediaItem.id })
        .from(schema.mediaItem)
        .orderBy(schema.mediaItem.id)
    const read = async () => (await getLastfmSimilar({ id: seed })).items
    const before = await read()
    const tracksBefore = await tracks()
    expect(plays(before)[0]).toEqual([paperPlane, 'unsearched', null, null])

    await searchLastfmSimilarSpotify(
      { id: seed, lastfmPath: paperPlane },
      userId,
    )
    const after = await read()
    expect(plays(after)).toEqual(plays(before))
    expect(after[0]?.track ?? null).toBeNull()
    expect(await tracks()).toEqual(tracksBefore)
    expect(await lookupRows()).toEqual([])

    const second = await searchLastfmSimilarSpotify(
      { id: seed, lastfmPath: paperPlane, query: 'Paper Plane acoustic' },
      userId,
    )
    const list = await matchLastfmSimilarSpotify(
      {
        id: seed,
        lastfmPath: paperPlane,
        searchId: second.searchId,
        spotifyTrackId: spotifyId(3),
      },
      userId,
    )
    const chosen = [paperPlane, 'spotify', 'manual', spotifyId(3)]
    expect(plays(list.items)[0]).toEqual(chosen)
    expect(plays(await read())[0]).toEqual(chosen)
  }, 30000)

  it('plays the chosen track over a catalog track mapped by name, but not over a library track that plays', async () => {
    await libraryTrack('catalog-paper-plane', 'Paper Plane', 'Kite Club', {
      inLibrary: false,
      spotifyTrackId: spotifyId(1),
    })
    await libraryTrack('library-glow', 'Glow', 'Kite Club', {
      spotifyTrackId: spotifyId(4),
    })
    const read = async () => (await getLastfmSimilar({ id: seed })).items
    expect(plays(await read())).toEqual([
      [paperPlane, 'spotify', null, null],
      [glow, 'library', null, null],
    ])

    const choose = async (lastfmPath: string, query: string, n: number) => {
      const search = await searchLastfmSimilarSpotify(
        { id: seed, lastfmPath, query },
        userId,
      )
      return matchLastfmSimilarSpotify(
        {
          id: seed,
          lastfmPath,
          searchId: search.searchId,
          spotifyTrackId: spotifyId(n),
        },
        userId,
      )
    }
    searches.set('Glow acoustic', [spotifyTrack(5, 'Glow (Acoustic)', 190)])
    await choose(paperPlane, 'Paper Plane acoustic', 3)
    await choose(glow, 'Glow acoustic', 5)
    const items = await read()
    expect(plays(items)).toEqual([
      [paperPlane, 'spotify', 'manual', spotifyId(3)],
      [glow, 'library', null, null],
    ])
    // The rows still open the tracks they map to.
    expect(items.map((item) => item.track?.id)).toEqual([
      'catalog-paper-plane',
      'library-glow',
    ])
  }, 30000)

  it('A: a library track with no Spotify ID of its own that plays from Similar can be added to a Spotify playlist', async () => {
    await libraryTrack('library-paper-plane', 'Paper Plane', 'Kite Club')
    const search = await searchLastfmSimilarSpotify(
      { id: seed, lastfmPath: paperPlane, query: 'Paper Plane acoustic' },
      userId,
    )
    const list = await matchLastfmSimilarSpotify(
      {
        id: seed,
        lastfmPath: paperPlane,
        searchId: search.searchId,
        spotifyTrackId: spotifyId(3),
      },
      userId,
    )
    // The row opens the library track and plays the owner's choice.
    expect(list.items[0]).toMatchObject({
      track: { id: 'library-paper-plane', spotifyTrackId: null },
      spotifySource: 'manual',
      spotify: { spotifyId: spotifyId(3) },
    })
    const playlistId = 'fixture-lastfm-destination'
    await fixture.insert(schema.playlist).values({
      id: playlistId,
      name: 'Fixture destination',
      kind: 'playlist',
      source: 'spotify',
      spotifyId: '00000000000000LASTFMPL',
    })
    request.mockClear()
    expect(
      await checkSpotifyTrackPlaylistAddition('library-paper-plane', {
        playlistId,
        spotifyTrackId: spotifyId(3),
        similar: { source: 'lastfm', seedId: seed, key: paperPlane },
      }),
    ).toEqual({ total: 1, present: 0, sample: [] })
    // The choice links the recording only through the row it was made on.
    for (const evidence of [
      {},
      { similar: { source: 'lastfm', seedId: seed, key: glow } },
    ] satisfies { similar?: TrackPlaybackSimilar }[])
      await expect(
        checkSpotifyTrackPlaylistAddition('library-paper-plane', {
          playlistId,
          spotifyTrackId: spotifyId(3),
          ...evidence,
        }),
      ).rejects.toMatchObject({
        message:
          'The recording playing is not linked to this track. Open the track again before adding it.',
      })
    expect(request).not.toHaveBeenCalled()
  }, 30000)

  it('B: an outside-library Last.fm track with no TIDAL reference that plays from Similar can be added to a Spotify playlist', async () => {
    await libraryTrack('catalog-paper-plane', 'Paper Plane', 'Kite Club', {
      inLibrary: false,
    })
    const recording = spotifyId(1)
    await storeSpotifyCodeLookup({
      kind: 'lastfm',
      key: paperPlane,
      jobId: null,
      match: {
        spotifyId: recording,
        url: `https://open.spotify.com/track/${recording}`,
        title: 'Paper Plane',
        artists: ['Kite Club'],
        albumName: 'Release 1',
        spotifyAlbumId: spotifyId(501),
        artworkUrl: null,
        durationSec: 200,
        trackCount: null,
      },
    })
    const [row] = (await getLastfmSimilar({ id: seed })).items
    // The row opens the outside track and plays the stored lookup.
    expect(row).toMatchObject({
      lastfmPath: paperPlane,
      track: {
        id: 'catalog-paper-plane',
        inLibrary: false,
        spotifyTrackId: null,
      },
      spotify: { spotifyId: recording },
    })
    const playlistId = 'fixture-lastfm-outside-destination'
    await fixture.insert(schema.playlist).values({
      id: playlistId,
      name: playlistId,
      kind: 'playlist',
      source: 'spotify',
      spotifyId: '0000000000000LASTFMOUT',
    })
    request.mockClear()
    const empty = { total: 1, present: 0, sample: [] }
    expect(
      await checkSpotifyTrackPlaylistAddition('catalog-paper-plane', {
        playlistId,
        spotifyTrackId: recording,
        similar: { source: 'lastfm', seedId: seed, key: paperPlane },
      }),
    ).toEqual(empty)
    // From Now Playing, the add acts on the track playback recorded with the
    // recording as its own ID.
    const {
      items: [observed],
    } = await observePlaybackCatalog({
      operation: 'playback-queue',
      items: [
        {
          kind: 'track',
          spotifyId: recording,
          title: 'Paper Plane',
          artists: [{ name: 'Kite Club' }],
        },
      ],
    })
    if (!observed) throw new Error('Missing playback observation')
    expect(
      await checkSpotifyTrackPlaylistAddition(observed.item.id, {
        playlistId,
        spotifyTrackId: recording,
      }),
    ).toEqual(empty)
    expect(request).not.toHaveBeenCalled()
  }, 30000)

  it('replaces an earlier choice, and no Spotify job, lookup, Read or maintenance replaces it', async () => {
    const first = await searchLastfmSimilarSpotify(
      { id: seed, lastfmPath: paperPlane },
      userId,
    )
    await matchLastfmSimilarSpotify(
      {
        id: seed,
        lastfmPath: paperPlane,
        searchId: first.searchId,
        spotifyTrackId: spotifyId(1),
      },
      userId,
    )
    const second = await searchLastfmSimilarSpotify(
      { id: seed, lastfmPath: paperPlane, query: 'Paper Plane acoustic' },
      userId,
    )
    expect(second.searchId).not.toBe(first.searchId)
    expect(
      second.candidates.map(({ spotifyTrackId }) => spotifyTrackId),
    ).toEqual([spotifyId(3)])
    await matchLastfmSimilarSpotify(
      {
        id: seed,
        lastfmPath: paperPlane,
        searchId: second.searchId,
        spotifyTrackId: spotifyId(3),
      },
      userId,
    )
    const manual = {
      code: paperPlane,
      spotifyId: spotifyId(3),
      source: 'manual',
      responseId: second.searchId,
      scrapeJobId: null,
    }
    expect(await lookupRows()).toEqual([manual])

    // The Read's queued Spotify job searches the other suggestion only.
    await runQueued()
    expect(spotifySearches()).toEqual([
      defaultQuery,
      'Paper Plane acoustic',
      'track:"Glow" artist:"Kite Club"',
    ])
    // A lookup's result or miss stored later does not replace it.
    const [job] = await spotifyJobs()
    await storeSpotifyCodeLookup({
      kind: 'lastfm',
      key: paperPlane,
      match: null,
      jobId: job?.id ?? null,
    })
    await removeSonovaultData()
    await fixture
      .update(schema.spotifyCodeLookup)
      .set({ searchedAt: sql`now() - interval '2 years'` })
    // A later Read looks nothing up for it.
    await refreshLastfmSimilar({ id: seed }, userId)
    await runQueued()
    expect(spotifySearches()).toHaveLength(4)
    expect(spotifySearches()[3]).toBe('track:"Glow" artist:"Kite Club"')
    expect(plays((await getLastfmSimilar({ id: seed })).items)).toEqual([
      [paperPlane, 'spotify', 'manual', spotifyId(3)],
      [glow, 'none', null, null],
    ])
    expect((await lookupRows())[1]).toEqual(manual)
  }, 30000)

  it('refuses a suggestion, search or candidate that does not belong to the request', async () => {
    await expect(
      searchLastfmSimilarSpotify(
        { id: seed, lastfmPath: 'kite club/unknown' },
        userId,
      ),
    ).rejects.toMatchObject(refusal(404))
    await expect(
      searchLastfmSimilarSpotify(
        { id: 'missing-track', lastfmPath: paperPlane },
        userId,
      ),
    ).rejects.toMatchObject(refusal(404))
    expect(spotifySearches()).toEqual([])

    const search = await searchLastfmSimilarSpotify(
      { id: seed, lastfmPath: paperPlane },
      userId,
    )
    const choice = {
      id: seed,
      lastfmPath: paperPlane,
      searchId: search.searchId,
      spotifyTrackId: spotifyId(1),
    }
    await expect(
      matchLastfmSimilarSpotify({ ...choice, lastfmPath: glow }, userId),
    ).rejects.toMatchObject(refusal(409))
    await expect(
      matchLastfmSimilarSpotify(
        { ...choice, spotifyTrackId: spotifyId(3) },
        userId,
      ),
    ).rejects.toMatchObject(refusal(404))
    await expect(
      matchLastfmSimilarSpotify(
        { ...choice, searchId: 'fixture-missing-search' },
        userId,
      ),
    ).rejects.toMatchObject(refusal(404))
    await expect(
      matchLastfmSimilarSpotify(choice, otherUserId),
    ).rejects.toMatchObject(refusal(404))
    await libraryTrack('other-track', 'Other Song', 'Seed Band')
    await expect(
      matchLastfmSimilarSpotify({ ...choice, id: 'other-track' }, userId),
    ).rejects.toMatchObject(refusal(404))
    expect(await lookupRows()).toEqual([])
    expect(await decisions()).toEqual([])
  }, 30000)

  it('stores a failed search on the track without counting it as the track’s own', async () => {
    request.mockImplementationOnce(async () =>
      Response.json(spotifyTokenFixture),
    )
    request.mockImplementationOnce(async () =>
      Response.json({}, { status: 429, headers: { 'retry-after': '60' } }),
    )
    await expect(
      searchLastfmSimilarSpotify({ id: seed, lastfmPath: paperPlane }, userId),
    ).rejects.toMatchObject(refusal(429))
    const history = await listMediaSourceSnapshots(seed, 'spotify', {
      page: 1,
      size: 20,
    })
    const [failure] = history.items
    if (!failure) throw new Error('Expected a stored Spotify response')
    expect(
      await getMediaSourceSnapshot(seed, 'spotify', failure.id),
    ).toMatchObject({
      data: { response: { status: 429 } },
      normalizedData: { kind: 'lastfm-similar-spotify-search' },
    })
    expect(
      await listSpotifyTrackSearchStatuses({ trackIds: [seed] }, userId),
    ).toMatchObject({ items: [{ lastAttemptAt: null }] })
    expect(await lookupRows()).toEqual([])
  }, 30000)
})
