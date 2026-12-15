import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { and, eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { env } from '@/env'
import { getJobActivityStage } from '@repo/schemas/job'
import { LastfmSuggestionSchema } from '@repo/schemas/tidal'
import { albumNameKey } from '@/lib/album-import-candidates'
import { artistNameKey } from '@/lib/lastfm-album-matching'
import { slugifyParts } from '@/lib/media-utils'
import { standaloneLastfmTrackId, trackBaseKey } from '@/lib/track-matching'
import { lastfmPlugin } from '@/plugins/builtin/lastfm'
import * as schema from '@/schemas/db'

const database = `lastfm_similar_${randomUUID().replaceAll('-', '')}`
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
const secrets: Record<string, string> = {}
vi.mock('@/lib/db', () => ({
  get db() {
    return fixture
  },
}))
vi.mock('@/plugins/registry', () => ({
  getScrapePlugin: async (id: string) =>
    id === 'lastfm' ? lastfmPlugin : null,
  listLoadedScrapePlugins: async () => [lastfmPlugin],
}))
vi.mock('@/lib/provider-secrets', () => ({
  resolveProviderSecrets: () => ({ ...secrets }),
}))
/** Held steps of a read, so a test can look at it while it is open. */
const held = vi.hoisted(
  (): { lastfm: Promise<void> | null; musicbrainz: Promise<void> | null } => ({
    lastfm: null,
    musicbrainz: null,
  }),
)
// No local MusicBrainz database here; its lookups have their own tests.
vi.mock('@/services/musicbrainz-local/lookup', () => ({
  lookupMusicBrainzLocalRecordings: async () => {
    if (held.musicbrainz) await held.musicbrainz
    return {
      status: 'unavailable',
      reason: 'not-configured',
      retryAfterMs: null,
    }
  },
}))

import {
  getLastfmSimilar,
  parseLastfmSimilarTracks,
  refreshLastfmSimilar,
} from '@/services/lastfm-similar'
import { importLastfmLibraryTracks } from '@/services/lastfm-library-tracks'
import { getJob } from '@/services/jobs'
import { getJobProviderResponse } from '@/services/provider-response-history'
import { linkScrobblesToTracks } from '@/services/track-links'
import { removeScrobbleTrackMatch } from '@/services/track-merges'
import { lastfmNameCandidates } from '@/services/similar-library-matches'

const userId = 'fixture-owner'
const apiKey = 'offline-fixture-lastfm-key'
const account = 'fixture-account'

type Similar = {
  name: string
  artist: string
  duration?: number
  match?: number
  mbid?: string
}
/** What the mocked `track.getSimilar` answers, by `artist|track`. */
let answers = new Map<string, Similar[] | { error: number; message: string }>()
let asked: URL[] = []

const lastfmUrl = (artist: string, track: string) =>
  `https://www.last.fm/music/${encodeURIComponent(artist).replaceAll('%20', '+')}/_/${encodeURIComponent(track).replaceAll('%20', '+')}`

function mockLastfm() {
  request.mockImplementation(async (input) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    if (url.origin + url.pathname !== 'https://ws.audioscrobbler.com/2.0/')
      throw new Error('Unexpected request')
    if (url.searchParams.get('method') !== 'track.getSimilar')
      throw new Error('Unexpected method')
    asked.push(url)
    if (held.lastfm) await held.lastfm
    const key = `${url.searchParams.get('artist')}|${url.searchParams.get('track')}`
    const answer = answers.get(key) ?? []
    if (!Array.isArray(answer)) return Response.json(answer)
    return Response.json({
      similartracks: {
        track: answer.map((item, index) => ({
          name: item.name,
          playcount: 1000 - index,
          ...(item.mbid ? { mbid: item.mbid } : {}),
          match: item.match ?? Math.max(0, 1 - index / 100),
          url: lastfmUrl(item.artist, item.name),
          streamable: { '#text': '0', fulltrack: '0' },
          ...(item.duration === undefined ? {} : { duration: item.duration }),
          artist: {
            name: item.artist,
            url: `https://www.last.fm/music/${encodeURIComponent(item.artist)}`,
          },
          image: [],
        })),
        '@attr': { artist: url.searchParams.get('artist') },
      },
    })
  })
}

async function track(
  id: string,
  title: string,
  artist: string,
  {
    inLibrary = true,
    durationSec = null,
    sourceLabel = 'spotify',
    spotifyTrackId = null,
  }: {
    inLibrary?: boolean
    durationSec?: number | null
    sourceLabel?: string
    spotifyTrackId?: string | null
  } = {},
) {
  await fixture.insert(schema.mediaItem).values({
    id,
    slug: slugifyParts(id),
    title,
    mediaType: 'track',
    sourceLabel,
    inLibrary,
    // Added by hand, so the scrobble sync keeps it.
    ...(inLibrary
      ? { metadata: { spotifyTrackManualAddedAt: '2026-01-01T00:00:00.000Z' } }
      : {}),
  })
  await fixture
    .insert(schema.libraryTrack)
    .values({ mediaItemId: id, durationSec, spotifyTrackId })
  const artistId = `artist-${slugifyParts(artist)}`
  await fixture
    .insert(schema.artist)
    .values({ id: artistId, name: artist })
    .onConflictDoNothing()
  await fixture
    .insert(schema.mediaCredit)
    .values({ mediaItemId: id, artistId, role: 'artist' })
}

/** A scrobbled name owned by a track, as the scrobble sync records it. */
async function scrobbledName(
  artist: string,
  title: string,
  trackId: string,
  manuallyMatched = false,
) {
  await fixture.insert(schema.lastfmTrackSource).values({
    username: account,
    artistKey: artist.trim().toLowerCase(),
    trackKey: title.trim().toLowerCase(),
    trackMediaItemId: trackId,
    manuallyMatched,
  })
}

/** One scrobble, then the scrobble sync's naming and linking. */
async function scrobbleAndSync(artist: string, title: string) {
  await fixture.insert(schema.lastfmScrobble).values({
    id: `scrobble-${slugifyParts(artist, title)}`,
    username: account,
    listenedAt: new Date('2026-01-01T12:00:00Z'),
    artistName: artist,
    trackName: title,
    artistKey: albumNameKey(artist),
    trackKey: albumNameKey(title),
  })
  await importLastfmLibraryTracks(account)
  await linkScrobblesToTracks(account)
}

const seed = 'seed-track'

beforeAll(async () => {
  vi.stubGlobal('fetch', request)
  await admin.connect()
  await admin.query(`create database ${database}`)
  await migrate(fixture, { migrationsFolder: './drizzle' })
  await fixture
    .insert(schema.user)
    .values({ id: userId, name: 'Fixture Owner', email: 'owner@example.test' })
})

afterAll(async () => {
  await pool.end()
  await admin.query(`drop database if exists ${database}`)
  await admin.end()
  vi.unstubAllGlobals()
})

beforeEach(async () => {
  for (const key of Object.keys(secrets)) delete secrets[key]
  secrets['apiKey'] = apiKey
  answers = new Map()
  asked = []
  held.lastfm = null
  held.musicbrainz = null
  request.mockReset()
  mockLastfm()
  await fixture.delete(schema.scrapeJob)
  await fixture.delete(schema.lastfmScrobble)
  await fixture.delete(schema.libraryMatchRejection)
  await fixture.delete(schema.mediaItem)
  await fixture.delete(schema.artist)
  await fixture.delete(schema.providerRequestState)
  await track(seed, 'Seed Song', 'Seed Band')
})

it('parses similar tracks by their Last.fm path and leaves out malformed entries', () => {
  const entry = {
    name: 'Second Light',
    match: '0.5',
    playcount: '12',
    duration: '201',
    mbid: '',
    url: 'https://www.last.fm/music/The+Example/_/Second+Light',
    artist: {
      name: 'The Example',
      url: 'https://www.last.fm/music/The+Example',
    },
  }
  expect(
    parseLastfmSimilarTracks({
      similartracks: {
        track: [
          entry,
          { ...entry, name: 'No URL', url: 'https://example.test/x' },
          { ...entry, name: 'Bad match', match: 'high' },
          // The same path twice is one suggestion.
          { ...entry, match: 0.4 },
        ],
      },
    }),
  ).toEqual([
    {
      provider: 'lastfm',
      lastfmPath: 'the example/second light',
      title: 'Second Light',
      artists: ['The Example'],
      url: entry.url,
      durationSec: 201,
      match: 0.5,
      playcount: 12,
    },
  ])
  // One similar track is an object rather than a list.
  expect(
    parseLastfmSimilarTracks({ similartracks: { track: entry } }),
  ).toHaveLength(1)
  expect(parseLastfmSimilarTracks({ similartracks: { track: [] } })).toEqual([])
  expect(() => parseLastfmSimilarTracks({ toptracks: {} })).toThrow()
})

it('reads one page in the request, stores it with its response and maps it to library tracks', async () => {
  await track('scrobbled', 'Night Drive', 'Glass Choir')
  await scrobbledName('Glass Choir', 'Night Drive (Live)', 'scrobbled')
  await track('normalized', 'Café Lights', 'The Neon Arcade', {
    durationSec: 200,
  })
  await track('catalog', 'Far Signal', 'Paper Moons', { inLibrary: false })
  answers.set('Seed Band|Seed Song', [
    { name: 'Night Drive (Live)', artist: 'Glass Choir' },
    { name: 'Cafe Lights - Remastered', artist: 'Neon Arcade', duration: 999 },
    { name: 'Far Signal', artist: 'Paper Moons' },
    {
      name: 'Unknown Song',
      artist: 'Unknown Band',
      mbid: '0b3a8f7e-31a2-4c6e-9d4b-6f3f2c1a9e10',
    },
  ])
  const result = await refreshLastfmSimilar({ id: seed }, userId)
  expect(asked).toHaveLength(1)
  const [url] = asked
  expect(url?.searchParams.get('autocorrect')).toBe('1')
  expect(url?.searchParams.get('artist')).toBe('Seed Band')
  expect(url?.searchParams.get('track')).toBe('Seed Song')
  expect(result.job?.status).toBe('succeeded')
  expect(result.readAt).not.toBeNull()
  expect(result.savedReadCreatedAt).toBe(result.job?.createdAt)
  expect(result.response?.jobId).toBe(result.job?.jobId)
  const [stored] = await fixture
    .select()
    .from(schema.providerResponse)
    .where(eq(schema.providerResponse.id, result.response?.responseId ?? ''))
  expect(stored?.provider).toBe('lastfm')
  expect(stored?.requestUrl).not.toContain(apiKey)
  // The evidence the list links to reads back through the job's responses.
  const evidence = await getJobProviderResponse(
    result.response?.jobId ?? '',
    result.response?.responseId ?? '',
  )
  expect(evidence.status).toBe(200)
  expect(JSON.stringify(evidence.body)).toContain('Night Drive (Live)')
  expect(JSON.stringify(evidence.body)).toContain('Unknown Band')
  expect(JSON.stringify(evidence)).not.toContain(apiKey)
  expect(
    result.items.map((item) => [
      item.title,
      item.state,
      item.libraryMatch?.basis ?? null,
      item.track?.id ?? null,
    ]),
  ).toEqual([
    ['Night Drive (Live)', 'library', 'lastfm-scrobble', 'scrobbled'],
    // Never rejected on Last.fm's duration.
    ['Cafe Lights - Remastered', 'library', 'track-name', 'normalized'],
    ['Far Signal', 'unsearched', 'track-name', 'catalog'],
    ['Unknown Song', 'unsearched', null, null],
  ])
  expect(result.items[3]?.mbid).toBe('0b3a8f7e-31a2-4c6e-9d4b-6f3f2c1a9e10')
  expect(result.items[2]?.track?.inLibrary).toBe(false)

  // A later library track counts on the next read without a request.
  await track('later', 'Unknown Song', 'Unknown Band')
  const again = await getLastfmSimilar({ id: seed })
  expect(asked).toHaveLength(1)
  expect(again.items[3]?.library?.id).toBe('later')
  expect(again.job?.jobId).toBe(result.job?.jobId)
})

it('shows the running read and its step while the request is still open', async () => {
  answers.set('Seed Band|Seed Song', [
    { name: 'Unknown Song', artist: 'Unknown Band' },
  ])
  let releaseLastfm = () => {}
  let releaseMusicBrainz = () => {}
  held.lastfm = new Promise((resolve) => (releaseLastfm = resolve))
  held.musicbrainz = new Promise((resolve) => (releaseMusicBrainz = resolve))
  const read = refreshLastfmSimilar({ id: seed }, userId)

  // Waiting on Last.fm: the job row is already there, running.
  await vi.waitFor(() => expect(asked).toHaveLength(1))
  const [row] = await fixture.select().from(schema.scrapeJob)
  const jobId = row?.id ?? ''
  expect((await getJob(jobId))?.status).toBe('running')
  const open = await getLastfmSimilar({ id: seed })
  expect(open.job).toMatchObject({ jobId, status: 'running' })

  // Waiting on MusicBrainz: the job says which step it is on.
  releaseLastfm()
  await vi.waitFor(async () =>
    expect(
      getJobActivityStage((await getJob(jobId))?.options ?? {})?.stage,
    ).toBe('Looking up similar tracks in MusicBrainz'),
  )
  expect((await getLastfmSimilar({ id: seed })).job?.status).toBe('running')

  releaseMusicBrainz()
  const result = await read
  expect(result.job).toMatchObject({ jobId, status: 'succeeded' })
})

it('settles several matches by duration and leaves a standing tie unmapped', async () => {
  await track('short', 'Echo', 'Twin Rivers', { durationSec: 180 })
  await track('long', 'Echo', 'Twin Rivers', { durationSec: 300 })
  await track('a', 'Mirror', 'Twin Rivers', { durationSec: 240 })
  await track('b', 'Mirror', 'Twin Rivers', { durationSec: 241 })
  answers.set('Seed Band|Seed Song', [
    { name: 'Echo', artist: 'Twin Rivers', duration: 302 },
    { name: 'Mirror', artist: 'Twin Rivers', duration: 240 },
    { name: 'Echo', artist: 'Twin Rivers.', duration: undefined },
  ])
  const result = await refreshLastfmSimilar({ id: seed }, userId)
  expect(result.items.map((item) => item.library?.id ?? null)).toEqual([
    'long',
    null,
    null,
  ])
  expect(result.items.map((item) => item.state)).toEqual([
    'library',
    'unsearched',
    'unsearched',
  ])
})

it('requires the full normalized artist credit for a title match', async () => {
  await track('solo', 'Blue Hour', 'Echo', {
    spotifyTrackId: '4uLU6hMCjMI75M1A2tKUQC',
  })
  await track('band', 'Silver Hour', 'Echo & The Fixtures')
  answers.set('Seed Band|Seed Song', [
    { name: 'Blue Hour', artist: 'Echo & The Fixtures' },
    { name: 'Silver Hour - Remastered', artist: 'Echo & The Fixtures' },
  ])
  const result = await refreshLastfmSimilar({ id: seed }, userId)
  expect(
    result.items.map((item) => [
      item.state,
      item.libraryMatch?.basis ?? null,
      item.track?.id ?? null,
    ]),
  ).toEqual([
    ['unsearched', null, null],
    ['library', 'track-name', 'band'],
  ])
  const saved = await getLastfmSimilar({ id: seed })
  expect(saved.items.map((item) => item.track?.id ?? null)).toEqual([
    null,
    'band',
  ])
  expect(asked).toHaveLength(1)
})

it('keeps a recorded name on its own track when a listening link only shares part of the artist credit', async () => {
  await track('solo', 'Blue Hour', 'Echo', {
    spotifyTrackId: '4uLU6hMCjMI75M1A2tKUQC',
  })
  await scrobbleAndSync('Echo & The Fixtures', 'Blue Hour')
  const [owner] = await fixture
    .select({ trackId: schema.lastfmTrackSource.trackMediaItemId })
    .from(schema.lastfmTrackSource)
  expect(owner?.trackId).toEqual(expect.any(String))
  expect(owner?.trackId).not.toBe('solo')
  expect(await fixture.select().from(schema.lastfmTrackLink)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        strategy: 'normalized',
        trackMediaItemId: 'solo',
      }),
    ]),
  )
  answers.set('Seed Band|Seed Song', [
    { name: 'Blue Hour', artist: 'Echo & The Fixtures' },
  ])
  const result = await refreshLastfmSimilar({ id: seed }, userId)
  expect(result.items[0]?.libraryMatch?.basis).toBe('lastfm-scrobble')
  expect(result.items[0]?.track?.id).toBe(owner?.trackId)

  await fixture
    .update(schema.lastfmTrackSource)
    .set({ trackMediaItemId: 'solo', manuallyMatched: true })
  const saved = await getLastfmSimilar({ id: seed })
  expect(saved.items[0]?.track?.id).toBe('solo')
  expect(asked).toHaveLength(1)
})

it('honours names kept separate and matches the owner undid', async () => {
  await track('spotify-copy', 'Paper Plane', 'Kite Club')
  const standalone = standaloneLastfmTrackId(account, {
    artistKey: 'kite club',
    trackKey: 'paper plane',
  })
  await track(standalone, 'Paper Plane', 'Kite Club', { sourceLabel: 'lastfm' })
  await scrobbledName('Kite Club', 'Paper Plane', standalone, true)
  await track('undone', 'Glow', 'Kite Club')
  await fixture.insert(schema.libraryMatchRejection).values({
    username: account,
    artistKey: 'kite club',
    trackKey: 'glow',
    recordId: 'undone',
    reason: 'separate',
  })
  answers.set('Seed Band|Seed Song', [
    { name: 'Paper Plane', artist: 'Kite Club' },
    { name: 'Glow', artist: 'Kite Club' },
  ])
  const result = await refreshLastfmSimilar({ id: seed }, userId)
  expect(result.items.map((item) => item.library?.id ?? null)).toEqual([
    standalone,
    null,
  ])
})

it('maps a scrobbled name to the linked track that can play, not its Last.fm-only track', async () => {
  await track('harbour', 'Harbour Lights', 'Fixture Band', {
    durationSec: 200,
    spotifyTrackId: '4uLU6hMCjMI75M1A2tKUQC',
  })
  await scrobbleAndSync('Fixture Band', 'Harbour Lights - 2011 Remaster')
  // The sync gives the name its own Last.fm-only track and also counts it
  // towards the Spotify track.
  const links = await fixture
    .select({
      trackId: schema.lastfmTrackLink.trackMediaItemId,
      strategy: schema.lastfmTrackLink.strategy,
      sourceLabel: schema.mediaItem.sourceLabel,
    })
    .from(schema.lastfmTrackLink)
    .innerJoin(
      schema.mediaItem,
      eq(schema.mediaItem.id, schema.lastfmTrackLink.trackMediaItemId),
    )
    .orderBy(schema.lastfmTrackLink.strategy)
  expect(links).toEqual([
    { trackId: expect.any(String), strategy: 'exact', sourceLabel: 'lastfm' },
    { trackId: 'harbour', strategy: 'version', sourceLabel: 'spotify' },
  ])
  answers.set('Seed Band|Seed Song', [
    { name: 'Harbour Lights - 2011 Remaster', artist: 'Fixture Band' },
  ])
  const result = await refreshLastfmSimilar({ id: seed }, userId)
  expect(
    result.items.map((item) => [
      item.state,
      item.libraryMatch?.basis ?? null,
      item.library?.id ?? null,
    ]),
  ).toEqual([['library', 'lastfm-scrobble', 'harbour']])

  // Once the owner keeps the name on its own track, it maps there.
  await removeScrobbleTrackMatch('harbour', {
    artistKey: 'fixture band',
    trackKey: 'harbour lights - 2011 remaster',
    mode: 'separate',
  })
  const [owner] = await fixture
    .select({ id: schema.lastfmTrackSource.trackMediaItemId })
    .from(schema.lastfmTrackSource)
  const separated = await getLastfmSimilar({ id: seed })
  expect(asked).toHaveLength(1)
  expect(separated.items.map((item) => item.library?.id ?? null)).toEqual([
    owner?.id,
  ])
  expect(owner?.id).not.toBe('harbour')
})

it('keeps a scrobbled name on its own track when only the album rule links it to another title', async () => {
  await track('part-one', 'Suite (Part 1)', 'Fixture Band', {
    durationSec: 200,
    spotifyTrackId: '4uLU6hMCjMI75M1A2tKUQC',
  })
  await track('part-two', 'Suite (Part 2)', 'Fixture Band', {
    sourceLabel: 'lastfm',
  })
  await scrobbledName('Fixture Band', 'Suite (Part 2)', 'part-two')
  const name = {
    username: account,
    artistKey: 'fixture band',
    trackKey: 'suite (part 2)',
  }
  await fixture.insert(schema.lastfmTrackLink).values([
    { ...name, trackMediaItemId: 'part-two', strategy: 'exact' },
    { ...name, trackMediaItemId: 'part-one', strategy: 'album' },
  ])
  answers.set('Seed Band|Seed Song', [
    { name: 'Suite (Part 2)', artist: 'Fixture Band', duration: 200 },
  ])
  const result = await refreshLastfmSimilar({ id: seed }, userId)
  expect(
    result.items.map((item) => [
      item.libraryMatch?.basis ?? null,
      item.library?.id ?? null,
    ]),
  ).toEqual([['lastfm-scrobble', 'part-two']])
})

it('leaves Last.fm-only tracks out of the name match, as scrobble linking does', async () => {
  await track('harbour', 'Harbour Lights', 'Fixture Band', {
    durationSec: 200,
    spotifyTrackId: '4uLU6hMCjMI75M1A2tKUQC',
  })
  await scrobbleAndSync('Fixture Band', 'Harbour Lights - 2011 Remaster')
  answers.set('Seed Band|Seed Song', [
    { name: 'Harbour Lights - Remastered', artist: 'Fixture Band' },
  ])
  const result = await refreshLastfmSimilar({ id: seed }, userId)
  expect(
    result.items.map((item) => [
      item.state,
      item.libraryMatch?.basis ?? null,
      item.library?.id ?? null,
    ]),
  ).toEqual([['library', 'track-name', 'harbour']])
})

it('stores an unknown seed and an empty answer as empty lists without halting Last.fm', async () => {
  answers.set('Seed Band|Seed Song', { error: 6, message: 'Track not found' })
  const unknown = await refreshLastfmSimilar({ id: seed }, userId)
  expect(unknown.job?.status).toBe('succeeded')
  expect(unknown.readAt).not.toBeNull()
  expect(unknown.items).toEqual([])
  // Last.fm's answer is kept as the evidence for the empty list.
  const answer = await getJobProviderResponse(
    unknown.response?.jobId ?? '',
    unknown.response?.responseId ?? '',
  )
  expect(JSON.stringify(answer.body)).toContain('Track not found')
  const [state] = await fixture
    .select({
      halted: schema.providerRequestState.halted,
      cooldownUntil: schema.providerRequestState.cooldownUntil,
    })
    .from(schema.providerRequestState)
    .where(eq(schema.providerRequestState.provider, 'lastfm'))
  expect(state?.halted ?? false).toBe(false)
  expect(state?.cooldownUntil ?? null).toBeNull()

  answers.set('Seed Band|Seed Song', [])
  const empty = await refreshLastfmSimilar({ id: seed }, userId)
  expect(empty.job?.status).toBe('succeeded')
  expect(empty.job?.jobId).not.toBe(unknown.job?.jobId)
  expect(empty.items).toEqual([])
  const rows = await fixture
    .select({ provider: schema.tidalSimilar.provider })
    .from(schema.tidalSimilar)
    .where(eq(schema.tidalSimilar.mediaItemId, seed))
  expect(rows).toEqual([{ provider: 'lastfm' }])
})

it('asks Last.fm for 250 similar tracks and stores all 250 in its order', async () => {
  const titles = Array.from({ length: 250 }, (_, index) => `Wide ${index + 1}`)
  answers.set(
    'Seed Band|Seed Song',
    titles.map((name) => ({ name, artist: 'Wide Band' })),
  )
  const result = await refreshLastfmSimilar({ id: seed }, userId)
  expect(asked).toHaveLength(1)
  expect(asked[0]?.searchParams.get('limit')).toBe('250')
  expect(result.job?.status).toBe('succeeded')
  expect(result.items.map(({ title }) => title)).toEqual(titles)
  const [row] = await fixture
    .select({ items: schema.tidalSimilar.items })
    .from(schema.tidalSimilar)
    .where(
      and(
        eq(schema.tidalSimilar.mediaItemId, seed),
        eq(schema.tidalSimilar.provider, 'lastfm'),
      ),
    )
  expect(
    LastfmSuggestionSchema.array()
      .parse(row?.items)
      .map(({ title }) => title),
  ).toEqual(titles)
}, 30000)

it('keeps a TIDAL page beside the Last.fm one', async () => {
  const tidalItems = [{ tidalId: '1', title: 'Kept' }]
  await fixture.insert(schema.tidalSimilar).values({
    mediaItemId: seed,
    kind: 'track',
    items: tidalItems,
    readAt: new Date('2026-01-01T00:00:00Z'),
  })
  answers.set('Seed Band|Seed Song', [{ name: 'Night', artist: 'Day' }])
  await refreshLastfmSimilar({ id: seed }, userId)
  const rows = await fixture
    .select({
      provider: schema.tidalSimilar.provider,
      items: schema.tidalSimilar.items,
    })
    .from(schema.tidalSimilar)
    .where(eq(schema.tidalSimilar.mediaItemId, seed))
    .orderBy(schema.tidalSimilar.provider)
  expect(rows.map((row) => row.provider)).toEqual(['lastfm', 'tidal'])
  expect(rows[1]?.items).toEqual(tidalItems)
})

it('refuses a track that is not in the app', async () => {
  await expect(
    refreshLastfmSimilar({ id: 'missing' }, userId),
  ).rejects.toMatchObject({ response: { statusCode: 404 } })
  expect(asked).toHaveLength(0)
  const jobs = await fixture
    .select({ id: schema.scrapeJob.id })
    .from(schema.scrapeJob)
    .where(and(eq(schema.scrapeJob.provider, 'lastfm')))
  expect(jobs).toEqual([])
})

it('finds name candidates whose title key starts with the suggested title key, with no pattern characters', async () => {
  const titles = {
    other: 'Other Song',
    percent: '%',
    percents: '%%',
    underscore: '_',
    underscored: '_x_',
    hundred: '100%',
    days: '100 Days',
    backslash: '\\',
    backslashes: '\\\\',
    escaped: 'a\\b',
  }
  for (const [id, title] of Object.entries(titles))
    await track(id, title, 'Twin Rivers')
  for (const title of ['%', '_', '100%', '\\']) {
    const suggestion = LastfmSuggestionSchema.parse({
      provider: 'lastfm',
      title,
      artists: ['Twin Rivers'],
      durationSec: null,
      url: 'https://www.last.fm/music/Twin+Rivers/_/fixture',
      lastfmPath: 'twin rivers/fixture',
      match: 1,
    })
    // The app's comparison of the same keys.
    const prefix = artistNameKey(trackBaseKey(title))
    const expected = Object.entries(titles)
      .filter(([, candidate]) => artistNameKey(candidate).startsWith(prefix))
      .map(([id]) => id)
      .sort()
    expect(expected.length, title).toBeGreaterThan(0)
    expect(
      (await lastfmNameCandidates(fixture, [suggestion]))
        .map(({ id }) => id)
        .sort(),
      title,
    ).toEqual(expected)
  }
})
