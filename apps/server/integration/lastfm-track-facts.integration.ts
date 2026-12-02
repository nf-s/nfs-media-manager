import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { and, eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { LASTFM_TRACK_STATS_TASK } from '@repo/schemas/lastfm'
import { env } from '@/env'
import { slugifyParts } from '@/lib/media-utils'
import { lastfmPlugin } from '@/plugins/builtin/lastfm'
import * as schema from '@/schemas/db'

const database = `lastfm_track_facts_${randomUUID().replaceAll('-', '')}`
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

import { processQueuedJobs } from '@/services/jobs'
import {
  applyStoredLastfmTrackFacts,
  queueLastfmTrackStats,
  storedLastfmTrackCounts,
} from '@/services/lastfm-track-facts'

const userId = 'fixture-owner'
const apiKey = 'offline-fixture-lastfm-key'
const storedJobId = 'fixture-lastfm-artist-job'

/** What the mocked `track.getInfo` answers, by `artist|track`. */
let catalog = new Map<
  string,
  { name: string; artist: string; listeners: string; playcount: string }
>()
let asked: string[] = []

function mockLastfm() {
  request.mockImplementation(async (input) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    if (url.origin + url.pathname !== 'https://ws.audioscrobbler.com/2.0/')
      throw new Error('Unexpected request')
    if (url.searchParams.get('api_key') !== apiKey)
      return Response.json({ error: 10, message: 'Invalid API key' })
    if (url.searchParams.get('method') !== 'track.getInfo')
      throw new Error('Unexpected method')
    const key = `${url.searchParams.get('artist')}|${url.searchParams.get('track')}`
    asked.push(key)
    const found = catalog.get(key)
    if (!found) return Response.json({ error: 6, message: 'Track not found' })
    return Response.json({
      track: {
        name: found.name,
        url: 'https://www.last.fm/music/Fixture/_/Fixture',
        listeners: found.listeners,
        playcount: found.playcount,
        artist: {
          name: found.artist,
          url: 'https://www.last.fm/music/Fixture',
        },
      },
    })
  })
}

async function track(id: string, title: string, artist: string) {
  await fixture.insert(schema.mediaItem).values({
    id,
    slug: slugifyParts(id),
    title,
    mediaType: 'track',
    sourceLabel: 'spotify',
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

let ordinal = 0
async function stored(receivedAt: string, body: unknown) {
  ordinal += 1
  const text = JSON.stringify(body)
  await fixture.insert(schema.providerResponse).values({
    id: `fixture-lastfm-response-${ordinal}`,
    jobId: storedJobId,
    provider: 'lastfm',
    attempt: 1,
    ordinal,
    phase: 'artist',
    method: 'GET',
    requestUrl: 'https://ws.audioscrobbler.com/2.0/',
    status: 200,
    receivedAt: new Date(receivedAt),
    bodyState: 'captured',
    retainedBytes: text.length,
    body: { state: 'captured', text },
  })
}

const topTrack = (name: string, artist: string, listeners: string) => ({
  name,
  url: 'https://www.last.fm/music/Fixture/_/Fixture',
  listeners,
  playcount: String(Number(listeners) * 4),
  artist: { name: artist, url: 'https://www.last.fm/music/Fixture' },
  '@attr': { rank: '1' },
})

async function fact(mediaItemId: string) {
  const [row] = await fixture
    .select({
      listeners: schema.trackFact.listeners,
      playcount: schema.trackFact.playcount,
      verified: schema.trackFact.verified,
      responseId: schema.trackFact.responseId,
      fetchedAt: schema.trackFact.fetchedAt,
    })
    .from(schema.trackFact)
    .where(
      and(
        eq(schema.trackFact.mediaItemId, mediaItemId),
        eq(schema.trackFact.provider, 'lastfm'),
      ),
    )
  return row
}

async function runQueued() {
  for (let round = 0; round < 10; round += 1) {
    const [queued] = await fixture
      .select({ id: schema.scrapeJob.id })
      .from(schema.scrapeJob)
      .where(eq(schema.scrapeJob.status, 'queued'))
      .limit(1)
    if (!queued) return
    await processQueuedJobs()
  }
  throw new Error('Queued jobs did not finish')
}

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

afterAll(async () => {
  await pool.end()
  if (created) await admin.query(`drop database ${database}`)
  await admin.end()
  vi.unstubAllGlobals()
})

beforeEach(async () => {
  for (const key of Object.keys(secrets)) delete secrets[key]
  secrets['apiKey'] = apiKey
  catalog = new Map()
  asked = []
  request.mockReset()
  mockLastfm()
  await fixture.delete(schema.scrapeJob)
  await fixture.delete(schema.mediaItem)
  await fixture.delete(schema.artist)
  await fixture.delete(schema.lastfmScrobble)
  await fixture.delete(schema.providerRequestState)
  await fixture.insert(schema.scrapeJob).values({
    id: storedJobId,
    mediaType: 'artist',
    provider: 'lastfm',
    status: 'succeeded',
    scope: {},
    options: {},
  })
})

it('reads counts from top-track and track bodies only', () => {
  expect(
    storedLastfmTrackCounts(
      JSON.stringify({
        toptracks: {
          track: [
            topTrack('One', 'Fixture Band', '10'),
            { name: 'Broken entry' },
            { ...topTrack('Two', 'Fixture Band', '5'), listeners: 'many' },
          ],
        },
      }),
    ),
  ).toEqual([
    {
      trackName: 'One',
      artistName: 'Fixture Band',
      listeners: 10,
      playcount: 40,
    },
  ])
  // One top track is an object rather than a list.
  expect(
    storedLastfmTrackCounts(
      JSON.stringify({ toptracks: { track: topTrack('Solo', 'A', '3') } }),
    ),
  ).toHaveLength(1)
  expect(
    storedLastfmTrackCounts(
      JSON.stringify({ album: { name: 'Album', listeners: '9' } }),
    ),
  ).toEqual([])
  expect(storedLastfmTrackCounts('not json')).toEqual([])
})

it('applies stored responses to tracks by credited artist and title', async () => {
  await track('track-exact', 'Everyday Song', 'Fixture Band')
  await track('track-version', 'Warm Song - 2011 Remaster', 'Fixture Band')
  await track('track-other-artist', 'Everyday Song', 'Another Band')
  await track('track-unknown', 'Unscrobbled Song', 'Fixture Band')
  await track('track-profile', 'Profile Song', 'Profile Band')

  await stored('2026-10-01T00:00:00.000Z', {
    toptracks: {
      track: [
        topTrack('Everyday Song', 'Fixture Band', '100'),
        topTrack('Warm Song', 'Fixture Band', '50'),
        // The same recording again, less played: the busier entry is kept.
        topTrack('Warm Song - Remastered', 'Fixture Band', '4'),
      ],
    },
  })
  // An artist profile keeps top tracks whose response was not saved.
  await fixture.insert(schema.artistProviderSnapshot).values({
    id: 'fixture-lastfm-snapshot',
    artistId: `artist-${slugifyParts('Profile Band')}`,
    provider: 'lastfm',
    payload: {
      topTracks: {
        toptracks: { track: [topTrack('Profile Song', 'Profile Band', '30')] },
      },
    },
    normalizedData: {
      externalId: 'https://www.last.fm/music/Profile+Band',
      name: 'Profile Band',
      tags: [],
    },
    createdAt: new Date('2026-09-01T00:00:00.000Z'),
  })
  // A later profile repeating a saved response keeps the response's link.
  await fixture.insert(schema.artistProviderSnapshot).values({
    id: 'fixture-lastfm-snapshot-repeat',
    artistId: `artist-${slugifyParts('Fixture Band')}`,
    provider: 'lastfm',
    payload: {
      topTracks: {
        toptracks: { track: [topTrack('Warm Song', 'Fixture Band', '50')] },
      },
    },
    normalizedData: { name: 'Fixture Band', tags: [] },
    createdAt: new Date('2026-10-02T00:00:00.000Z'),
  })
  // A later track lookup replaces the earlier top-track count.
  await stored('2026-11-01T00:00:00.000Z', {
    track: topTrack('Everyday Song', 'Fixture Band', '120'),
  })
  await stored('2026-11-02T00:00:00.000Z', {
    album: { name: 'Album fixture', listeners: '999' },
  })

  const dryRun = await applyStoredLastfmTrackFacts(fixture)
  expect(dryRun).toMatchObject({
    apply: false,
    responses: 2,
    snapshots: 2,
    entriesRead: 6,
    entriesMatched: 6,
    tracks: 3,
    byStrategy: { exact: 2, normalized: 0, version: 1 },
    written: 0,
  })
  expect(await fact('track-exact')).toBeUndefined()

  const applied = await applyStoredLastfmTrackFacts(fixture, { apply: true })
  expect(applied.written).toBe(3)
  expect(await fact('track-exact')).toMatchObject({
    listeners: 120,
    playcount: 480,
    verified: true,
    responseId: 'fixture-lastfm-response-2',
  })
  expect(await fact('track-version')).toMatchObject({
    listeners: 50,
    playcount: 200,
    verified: true,
    responseId: 'fixture-lastfm-response-1',
  })
  expect(await fact('track-profile')).toMatchObject({
    listeners: 30,
    playcount: 120,
    verified: true,
    responseId: null,
  })
  expect(await fact('track-other-artist')).toBeUndefined()
  expect(await fact('track-unknown')).toBeUndefined()

  // A second run changes nothing.
  const before = await fact('track-exact')
  await applyStoredLastfmTrackFacts(fixture, { apply: true })
  expect(await fact('track-exact')).toEqual(before)
  expect(request).not.toHaveBeenCalled()
})

it('reads due tracks from Last.fm, stores misses and keeps verified counts', async () => {
  await track('track-fresh', 'Fresh Song', 'Fixture Band')
  await track('track-new', 'New Song', 'Fixture Band')
  await track(
    'track-scrobbled',
    'Scrobbled Song (Spotify title)',
    'Fixture Band',
  )
  await track('track-missing', 'Missing Song', 'Fixture Band')
  await track('track-stale', 'Stale Song', 'Fixture Band')
  await track('track-corrected', 'Corrected Song', 'Fixture Band')

  // The scrobbled track's plays were recorded under another spelling.
  await fixture.insert(schema.lastfmScrobble).values(
    [1, 2].map((index) => ({
      id: `fixture-scrobble-${index}`,
      username: 'fixture-user',
      listenedAt: new Date(`2026-11-0${index}T00:00:00.000Z`),
      artistName: 'Fixture Band',
      trackName: 'Scrobbled Song',
      artistKey: 'fixture band',
      trackKey: 'scrobbled song',
    })),
  )
  await fixture.insert(schema.lastfmTrackLink).values({
    username: 'fixture-user',
    artistKey: 'fixture band',
    trackKey: 'scrobbled song',
    trackMediaItemId: 'track-scrobbled',
    strategy: 'manual',
  })

  const now = Date.now()
  await fixture.insert(schema.trackFact).values([
    {
      mediaItemId: 'track-fresh',
      provider: 'lastfm',
      listeners: 7,
      playcount: 8,
      verified: true,
      fetchedAt: new Date(now - 2 * 24 * 60 * 60 * 1000),
    },
    {
      mediaItemId: 'track-stale',
      provider: 'lastfm',
      listeners: 70,
      playcount: 80,
      verified: true,
      fetchedAt: new Date(now - 60 * 24 * 60 * 60 * 1000),
    },
  ])

  catalog.set('Fixture Band|New Song', {
    name: 'New Song',
    artist: 'Fixture Band',
    listeners: '1234',
    playcount: '5678',
  })
  catalog.set('Fixture Band|Scrobbled Song', {
    name: 'Scrobbled Song',
    artist: 'Fixture Band',
    listeners: '42',
    playcount: '420',
  })
  // Last.fm answers with another track: stored, but not shown in Browse.
  catalog.set('Fixture Band|Corrected Song', {
    name: 'Something Else',
    artist: 'Fixture Band',
    listeners: '9',
    playcount: '90',
  })

  const ids = [
    'track-fresh',
    'track-new',
    'track-scrobbled',
    'track-missing',
    'track-stale',
    'track-corrected',
  ]
  const queued = await queueLastfmTrackStats({ trackIds: ids }, userId)
  expect(queued).toMatchObject({ queued: 5, skipped: 1 })
  // Queued tracks are not queued twice.
  expect(await queueLastfmTrackStats({ trackIds: ids }, userId)).toMatchObject({
    queued: 0,
    skipped: 6,
  })

  await runQueued()

  expect(asked.sort()).toEqual([
    'Fixture Band|Corrected Song',
    'Fixture Band|Missing Song',
    'Fixture Band|New Song',
    'Fixture Band|Scrobbled Song',
    'Fixture Band|Stale Song',
  ])
  const [job] = await fixture
    .select({
      id: schema.scrapeJob.id,
      status: schema.scrapeJob.status,
      options: schema.scrapeJob.options,
      scope: schema.scrapeJob.scope,
    })
    .from(schema.scrapeJob)
    .where(eq(schema.scrapeJob.provider, 'lastfm'))
    .orderBy(schema.scrapeJob.createdAt)
    .offset(1)
  expect(job).toMatchObject({
    status: 'succeeded',
    options: { task: LASTFM_TRACK_STATS_TASK, read: 5, matched: 2 },
    scope: { mediaType: 'track' },
  })

  const answered = await fact('track-new')
  expect(answered).toMatchObject({
    listeners: 1234,
    playcount: 5678,
    verified: true,
  })
  expect(answered?.responseId).toEqual(expect.any(String))
  expect(await fact('track-scrobbled')).toMatchObject({
    listeners: 42,
    playcount: 420,
    verified: true,
  })
  expect(await fact('track-missing')).toMatchObject({
    listeners: null,
    playcount: null,
    verified: false,
    responseId: null,
  })
  expect(await fact('track-corrected')).toMatchObject({
    listeners: 9,
    verified: false,
  })
  // A miss does not replace counts that were verified before.
  expect(await fact('track-stale')).toMatchObject({
    listeners: 70,
    playcount: 80,
    verified: true,
  })
  expect(await fact('track-fresh')).toMatchObject({ listeners: 7 })

  const responses = await fixture
    .select({ body: schema.providerResponse.body })
    .from(schema.providerResponse)
    .where(eq(schema.providerResponse.jobId, job?.id ?? ''))
  expect(responses).toHaveLength(5)
  expect(JSON.stringify(responses)).not.toContain(apiKey)

  // Read tracks are skipped for 30 days unless refreshed, including a track
  // whose older verified counts were kept after a miss.
  expect(
    await queueLastfmTrackStats(
      { trackIds: ['track-new', 'track-stale', 'track-missing'] },
      userId,
    ),
  ).toMatchObject({ queued: 0, skipped: 3 })
  expect(
    await queueLastfmTrackStats(
      { trackIds: ['track-new'], refresh: true },
      userId,
    ),
  ).toMatchObject({ queued: 1, skipped: 0 })
})
