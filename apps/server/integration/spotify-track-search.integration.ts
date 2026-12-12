import '@hono/zod-openapi'
import { createHash, randomUUID } from 'node:crypto'
import pg from 'pg'
import { and, eq, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { TrackMatchDiagnosticsQuerySchema } from '@repo/schemas/match-diagnostics'
import type {
  MusicBrainzLocalRecordingLookupInput,
  MusicBrainzLocalRecordingLookupResult,
} from '@repo/schemas/musicbrainz-local'
import {
  SPOTIFY_TRACK_SEARCH_TASK,
  SpotifyInteractiveTrackSearchResultSchema,
  SpotifyTrackSearchTargetConflictSchema,
  type SpotifyTrackSearchFreshness,
} from '@repo/schemas/spotify-track-search'
import { env } from '@/env'
import { decryptSecretValue, encryptSecretValue } from '@/lib/crypto'
import { spotifyClientToken, spotifyPlugin } from '@/plugins/builtin/spotify'
import { createProviderRequest } from '@/services/provider-requests'
import { invalidateSpotifyClientToken } from '@/services/spotify-client-token'
import { spotifyTokenFixture } from '@/plugins/builtin/__tests__/fixtures/spotify'
import * as schema from '@/schemas/db'

const database = `spotify_track_search_${randomUUID().replaceAll('-', '')}`
const connection = {
  host: env.DATABASE_HOST,
  port: env.DATABASE_PORT,
  user: env.DATABASE_USER,
  password: env.DATABASE_PASSWORD,
}
const admin = new pg.Client({ ...connection, database: env.DATABASE_NAME })
const pool = new pg.Pool({
  ...connection,
  database,
  max: 4,
  connectionTimeoutMillis: 5000,
})
const fixture = drizzle(pool, { schema })
const request = vi.fn<typeof fetch>()
const userId = 'fixture-owner'
const otherUserId = 'fixture-other'
const recordingId = 'fixture-track'
const candidateId = 'catalogtrack0000000000'
const otherCandidateId = 'catalogtrack0000000001'
const title = 'Night Signal: Live'
const artistName = 'Example Artist'
const catalogArtistId = 'catalogartist000000000'
let market: string | undefined
let clientSecret: string | undefined
const catalogTrack = {
  type: 'track',
  id: candidateId,
  name: title,
  duration_ms: 174000,
  artists: [{ id: catalogArtistId, name: artistName }],
  album: {
    id: 'catalogalbum0000000000',
    name: 'Example Album',
    images: [{ url: 'https://i.scdn.co/image/fixture' }],
  },
  external_ids: { isrc: 'aa-fi1-20-00001' },
}
const otherEdition = {
  ...catalogTrack,
  id: otherCandidateId,
  album: {
    ...catalogTrack.album,
    id: 'catalogalbum0000000001',
    name: 'The Other Edition',
  },
}
const searchBody = {
  tracks: { offset: 0, items: [catalogTrack, { type: 'track', id: null }] },
  catalogEvidence: { revision: 7 },
}

const lookupMusicBrainz = vi.hoisted(() =>
  vi.fn<
    (
      inputs: readonly MusicBrainzLocalRecordingLookupInput[],
    ) => Promise<MusicBrainzLocalRecordingLookupResult>
  >(),
)
vi.mock('@/services/musicbrainz-local/lookup', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('@/services/musicbrainz-local/lookup')
  >()),
  lookupMusicBrainzLocalRecordings: lookupMusicBrainz,
}))

vi.mock('@/lib/load-workspace-env', () => ({ loadWorkspaceEnv: () => {} }))
vi.mock('@/lib/db', () => ({
  get db() {
    return fixture
  },
}))
vi.mock('@/lib/auth', () => ({
  auth: {
    api: {
      async getSession({ headers }: { headers: Headers }) {
        if (!headers.has('cookie')) return null
        return {
          user: { id: userId, email: 'owner@example.test' },
          session: { userId },
        }
      },
    },
  },
}))
vi.mock('@/plugins/registry', () => ({
  getScrapePlugin: async (id: string) =>
    id === 'spotify' ? spotifyPlugin : null,
  listLoadedScrapePlugins: async () => [spotifyPlugin],
}))
vi.mock('@/lib/provider-secrets', () => ({
  resolveProviderSecrets: () => ({
    clientId: 'fixture-client',
    redirectUri: 'https://fixture.example.test/api/v1/spotify/callback',
    ...(clientSecret === undefined ? {} : { clientSecret }),
    ...(market === undefined ? {} : { market }),
  }),
}))

import {
  bulkCancelJobs,
  getJob,
  getJobActivity,
  listJobs,
  processQueuedJobs,
  retryJob,
} from '@/services/jobs'
import { listJobEntries } from '@/services/job-entries'
import { readProviderResponseAttempt } from '@/services/provider-response-history'
import {
  ProviderTaskReplayStepsSchema,
  replayProviderTask,
} from '@/services/provider-task-replay'
import { replaceAlbumTracks } from '@/services/album-library-tracks'
import { refreshTrackLinks } from '@/services/track-links'
import { removeScrobbleTrackMatch } from '@/services/track-merges'
import { listTrackMatchDiagnostics } from '@/services/track-match-diagnostics'
import { getTrackDetail } from '@/services/tracks'
import {
  promoteCatalogMedia,
  resolveCatalogMediaId,
} from '@/services/catalog-discoveries'
import {
  getMediaSourceSnapshot,
  listMediaSourceSnapshots,
} from '@/services/history'
import {
  redoLibraryChange,
  undoLibraryChange,
} from '@/services/library-changes'
import {
  acceptSpotifyTrackSearch,
  reconcileSavedSpotifyTrackSearch,
} from '@/services/spotify-track-search-acceptance'
import {
  getSpotifyTrackSearch,
  listSpotifyTrackSearchStatuses,
  queueSpotifyTrackSearches,
  readSpotifyTrackSearchCandidate,
  searchSpotifyTrackInRequest,
} from '@/services/spotify-track-search'

let created = false
beforeAll(async () => {
  vi.stubGlobal('fetch', request)
  await admin.connect()
  await admin.query(`create database ${database}`)
  created = true
  await migrate(fixture, { migrationsFolder: './drizzle' })
  await fixture.insert(schema.user).values([
    { id: userId, name: 'Fixture Owner', email: 'owner@example.test' },
    { id: otherUserId, name: 'Other Fixture', email: 'other@example.test' },
  ])
})
afterAll(async () => {
  await pool.end()
  if (created) await admin.query(`drop database ${database}`)
  await admin.end()
  vi.unstubAllGlobals()
})
beforeEach(async () => {
  market = 'AU'
  clientSecret = 'fixture-secret'
  lookupMusicBrainz.mockReset()
  lookupMusicBrainz.mockResolvedValue({
    status: 'unavailable',
    reason: 'not-configured',
    retryAfterMs: null,
  })
  request.mockReset()
  request.mockImplementation(async (input) => {
    const url = new URL(String(input))
    if (url.hostname === 'accounts.spotify.com')
      return Response.json(spotifyTokenFixture)
    if (
      url.origin === 'https://api.spotify.com' &&
      url.pathname === '/v1/search'
    )
      return Response.json(searchBody)
    throw new Error('Unexpected offline provider request')
  })
  await fixture.delete(schema.scrapeJob)
  await fixture.delete(schema.matchDecision)
  await fixture.delete(schema.libraryMatchRejection)
  await fixture.delete(schema.libraryKeepSeparate)
  await fixture.delete(schema.libraryChange)
  await fixture.delete(schema.lastfmScrobble)
  await fixture.delete(schema.track)
  await fixture.delete(schema.mediaItem)
  await fixture.delete(schema.artist)
  await fixture.delete(schema.providerRequestState)
  await fixture.delete(schema.providerRequestEvent)
  await fixture.delete(schema.providerSecret)
  await fixture
    .insert(schema.artist)
    .values({ id: 'fixture-artist', name: artistName })
  await addTrack(recordingId, title)
})

async function addTrack(id: string, name: string, spotifyTrackId?: string) {
  await fixture.insert(schema.mediaItem).values({
    id,
    slug: id,
    title: name,
    mediaType: 'track',
    sourceLabel: 'album',
  })
  await fixture
    .insert(schema.libraryTrack)
    .values({ mediaItemId: id, spotifyTrackId })
  await fixture
    .insert(schema.mediaCredit)
    .values({ mediaItemId: id, artistId: 'fixture-artist', role: 'artist' })
}

function memberTracks() {
  return fixture.select().from(schema.libraryTrack).where(sql`
    exists (select 1 from media_item m where m.id = ${schema.libraryTrack.mediaItemId}
      and m.in_library and m.metadata->>'legacyHidden' is distinct from 'true')`)
}

async function queueOne(freshness?: SpotifyTrackSearchFreshness) {
  await queueSpotifyTrackSearches(
    { trackIds: [recordingId], batchId: 'fixture-batch', freshness },
    userId,
  )
  const [job] = (await listJobs({ mediaType: 'track' })).items
  if (!job) throw new Error('Expected a queued Spotify track search')
  return job
}

async function connectFixtureSpotifyAccount() {
  const ownerHash = createHash('sha256').update(userId).digest('hex')
  await fixture.insert(schema.providerSecret).values({
    id: 'fixture-spotify-tokens',
    provider: `spotify-account-${ownerHash}`,
    key: 'tokens',
    encryptedValue: encryptSecretValue(
      JSON.stringify({
        accessToken: 'fixture-owner-token',
        refreshToken: 'fixture-refresh-token',
        expiresAt: Date.now() + 3600 * 1000,
        scope: 'user-library-read',
        clientId: 'fixture-client',
      }),
    ),
    lastUpdatedByUserId: userId,
  })
}

function mockCandidates(
  ...items: (typeof catalogTrack & { popularity?: number })[]
) {
  request.mockImplementationOnce(async () => Response.json(spotifyTokenFixture))
  request.mockImplementationOnce(async () =>
    Response.json({ tracks: { items, offset: 0 } }),
  )
}

const credentials = {
  clientId: 'fixture-client',
  clientSecret: 'fixture-secret',
}

it('shares one app grant between concurrent requests and independent searches', async () => {
  const grant = () =>
    spotifyClientToken(credentials, createProviderRequest(spotifyPlugin))
  const grants = await Promise.allSettled(Array.from({ length: 12 }, grant))
  expect(grants.map((result) => result.status)).toEqual(
    Array(12).fill('fulfilled'),
  )
  const job = await queueOne()
  await fixture
    .update(schema.providerRequestState)
    .set({ nextAllowedAt: new Date(0) })
  await processQueuedJobs()
  expect((await getJob(job.id))?.status).toBe('succeeded')
  expect(
    request.mock.calls.map(([url]) => new URL(String(url)).pathname),
  ).toEqual(['/api/token', '/v1/search'])
  const evidence = await readProviderResponseAttempt({
    jobId: job.id,
    attempt: 1,
  })
  expect(evidence).toHaveLength(1)
  expect(JSON.stringify(evidence)).not.toContain(
    spotifyTokenFixture.access_token,
  )
})

it('binds the encrypted app token to both credentials and the returned expiry', async () => {
  const grant = (values = credentials) =>
    spotifyClientToken(values, createProviderRequest(spotifyPlugin))
  request.mockResolvedValueOnce(
    Response.json({ ...spotifyTokenFixture, expires_in: 0 }),
  )
  await expect(grant()).rejects.toThrow(
    'Spotify returned an invalid token response',
  )
  expect(await fixture.$count(schema.providerSecret)).toBe(0)
  request.mockResolvedValueOnce(
    Response.json({ ...spotifyTokenFixture, expires_in: 45 }),
  )
  await grant()
  request.mockResolvedValueOnce(
    Response.json({ ...spotifyTokenFixture, access_token: 'replacement' }),
  )
  expect(await grant()).toBe('replacement')
  expect(await grant()).toBe('replacement')
  await invalidateSpotifyClientToken(spotifyTokenFixture.access_token)
  expect(await grant()).toBe('replacement')
  expect(request).toHaveBeenCalledTimes(3)
  const changed = { ...credentials, clientSecret: 'rotated' }
  await grant(changed)
  await grant({ ...changed, clientId: 'other-app' })
  expect(request).toHaveBeenCalledTimes(5)
  const rows = await fixture.select().from(schema.providerSecret)
  expect(rows).toHaveLength(1)
  const [row] = rows
  if (!row) throw new Error('Missing encrypted app grant')
  expect(JSON.stringify(row)).not.toContain(spotifyTokenFixture.access_token)
  const saved = decryptSecretValue(row.encryptedValue)
  expect(saved).not.toContain(spotifyTokenFixture.refresh_token)
  expect(saved).not.toContain(changed.clientSecret)
  expect(saved).not.toContain('other-app')
})

it('evicts a rejected app bearer without retrying or touching the account', async () => {
  await connectFixtureSpotifyAccount()
  const live = createProviderRequest(spotifyPlugin)
  const token = await spotifyClientToken(credentials, live)
  request.mockResolvedValueOnce(Response.json({}, { status: 401 }))
  await expect(
    live('https://api.spotify.com/v1/search', {
      headers: { Authorization: `Bearer ${token}` },
    }),
  ).rejects.toMatchObject({ code: 'access-denied' })
  expect(request).toHaveBeenCalledTimes(2)
  expect(await fixture.select().from(schema.providerSecret)).toMatchObject([
    { id: 'fixture-spotify-tokens' },
  ])
})

it('queues explicit tracks once across concurrent selections and keeps the batch in Tracks Jobs', async () => {
  const second = 'fixture-second'
  const covered = 'fixture-covered'
  await addTrack(second, 'Second Recording')
  await addTrack(covered, 'Already Covered', candidateId)
  const results = await Promise.all([
    queueSpotifyTrackSearches(
      {
        trackIds: [recordingId, second, covered, 'missing', recordingId],
        batchId: 'fixture-batch',
      },
      userId,
    ),
    queueSpotifyTrackSearches(
      { trackIds: [second], batchId: 'fixture-batch' },
      userId,
    ),
  ])
  expect(results.reduce((total, result) => total + result.queued, 0)).toBe(2)
  expect(results.reduce((total, result) => total + result.skipped, 0)).toBe(4)
  expect((await listJobs({ mediaType: 'album' })).items).toEqual([])
  expect(
    (await listJobs({ mediaType: 'track', q: 'night signal' })).items,
  ).toMatchObject([
    {
      scope: { mediaType: 'track', mediaItemIds: [recordingId] },
      options: { task: SPOTIFY_TRACK_SEARCH_TASK, trackId: recordingId },
      items: [],
    },
  ])
  expect((await listJobEntries({ mediaType: 'track' })).items).toMatchObject([
    { kind: 'batch', batchId: 'fixture-batch', mediaType: 'track', total: 2 },
  ])
  expect(
    (await getJobActivity()).libraries.find(
      (entry) => entry.mediaType === 'track',
    ),
  ).toMatchObject({ queued: 2, running: 0, failed: 0 })
  expect(
    (
      await listSpotifyTrackSearchStatuses(
        { trackIds: [recordingId, covered] },
        userId,
      )
    ).items,
  ).toMatchObject([
    {
      trackId: recordingId,
      job: { status: 'queued' },
      lastAttemptAt: null,
      lastSuccessfulAt: null,
    },
    { trackId: covered, job: null },
  ])
  expect(request).not.toHaveBeenCalled()
})

it('reads a saved native Spotify reference directly instead of searching the title', async () => {
  await fixture.insert(schema.providerReference).values({
    id: 'saved-native-spotify-track',
    mediaItemId: recordingId,
    provider: 'spotify',
    referenceType: 'track',
    externalId: candidateId,
  })
  request.mockImplementationOnce(async () => Response.json(spotifyTokenFixture))
  request.mockImplementationOnce(async () => Response.json(catalogTrack))
  const job = await queueOne()
  await processQueuedJobs()
  const calls = request.mock.calls.filter(([input]) =>
    new URL(String(input)).pathname.startsWith('/v1/'),
  )
  expect(calls.map(([input]) => new URL(String(input)).pathname)).toEqual([
    `/v1/tracks/${candidateId}`,
  ])
  expect((await getJob(job.id))?.status).toBe('succeeded')
})

it('keeps a queued MusicBrainz conflict visible with earlier Spotify results', async () => {
  await queueSpotifyTrackSearches(
    { trackIds: [recordingId], query: 'Earlier search' },
    userId,
  )
  await processQueuedJobs()
  const earlier = await getSpotifyTrackSearch(recordingId, userId)
  expect(earlier.candidates).toHaveLength(1)
  const mbids = [
    '4427fcbe-4645-4c03-b16d-cfdf4b4d58d2',
    '6f202cae-a32b-474e-b022-56e0c1ba23d6',
  ]
  await fixture.insert(schema.providerReference).values(
    mbids.map((mbid, index) => ({
      id: `fixture-musicbrainz-${index}`,
      mediaItemId: recordingId,
      provider: 'musicbrainz',
      referenceType: 'recording',
      externalId: mbid,
    })),
  )
  lookupMusicBrainz.mockImplementation(async (inputs) => ({
    status: 'ok',
    exportName: 'fixture-export',
    elapsedMs: 1,
    results: inputs.flatMap(({ key, mbid }) =>
      mbid
        ? [
            {
              key,
              outcome: 'matched',
              truncated: false,
              recordings: [
                {
                  mbid,
                  method: 'mbid',
                  lengthMs: 174000,
                  spotifyTrackIds: [candidateId],
                  isrcs: [],
                  tidalTrackIds: [],
                },
              ],
            },
          ]
        : [],
    ),
  }))
  const outbound = request.mock.calls.length
  const job = await queueOne()
  await fixture
    .update(schema.providerRequestState)
    .set({ nextAllowedAt: new Date(0) })
  await processQueuedJobs()
  expect(request).toHaveBeenCalledTimes(outbound)
  expect(await getJob(job.id)).toMatchObject({
    status: 'succeeded',
    errorMessage: null,
  })
  const search = await getSpotifyTrackSearch(recordingId, userId)
  expect(search).toMatchObject({
    job: { jobId: job.id, resultCount: 0 },
    resultJob: { jobId: earlier.job?.jobId },
    candidates: [{ spotifyTrackId: candidateId }],
    latestJobMusicBrainzEvidence: { status: 'conflict' },
  })
  expect(search.musicBrainzEvidence).toBeUndefined()
  const snapshotId = search.latestJobMusicBrainzEvidence?.snapshotId
  if (!snapshotId) throw new Error('Expected retained MusicBrainz evidence')
  expect(
    await fixture.query.providerSnapshot.findFirst({
      where: eq(schema.providerSnapshot.id, snapshotId),
    }),
  ).toMatchObject({
    provider: 'musicbrainz',
    scrapeJobId: job.id,
    mediaItemId: recordingId,
  })
})

it('keeps an exact queued Spotify result in review when its ISRC was rejected', async () => {
  const mbid = '4427fcbe-4645-4c03-b16d-cfdf4b4d58d2'
  await fixture.insert(schema.providerReference).values([
    {
      id: 'fixture-musicbrainz',
      mediaItemId: recordingId,
      provider: 'musicbrainz',
      referenceType: 'recording',
      externalId: mbid,
    },
    {
      id: 'fixture-rejected-isrc',
      mediaItemId: recordingId,
      provider: 'spotify',
      referenceType: 'isrc',
      externalId: catalogTrack.external_ids.isrc,
      metadata: { rejected: true },
    },
  ])
  lookupMusicBrainz.mockImplementation(async (inputs) => ({
    status: 'ok',
    exportName: 'fixture-export',
    elapsedMs: 1,
    results: inputs.map(({ key }) => ({
      key,
      outcome: 'matched',
      truncated: false,
      recordings: [
        {
          mbid,
          method: 'mbid',
          isrcs: [],
          lengthMs: 174000,
          spotifyTrackIds: [candidateId],
          tidalTrackIds: [],
        },
      ],
    })),
  }))
  request.mockImplementationOnce(async () => Response.json(spotifyTokenFixture))
  request.mockImplementationOnce(async () => Response.json(catalogTrack))
  const job = await queueOne()
  await processQueuedJobs()
  const search = await getSpotifyTrackSearch(recordingId, userId)
  expect(search).toMatchObject({
    job: { jobId: job.id, resultCount: 1 },
    candidates: [{ spotifyTrackId: candidateId }],
    latestJobMusicBrainzEvidence: { status: 'confirmed' },
  })
  const paths = request.mock.calls.map(
    ([input]) => new URL(String(input)).pathname,
  )
  expect(paths).toContain(`/v1/tracks/${candidateId}`)
  expect(search.job?.acceptedTrackId).toBeUndefined()
  expect(await memberTracks()).toMatchObject([{ spotifyTrackId: null }])
  await fixture
    .delete(schema.providerReference)
    .where(eq(schema.providerReference.id, 'fixture-rejected-isrc'))
  await fixture
    .update(schema.providerReference)
    .set({ externalId: '00000000-0000-4000-8000-000000000004' })
    .where(eq(schema.providerReference.id, 'fixture-musicbrainz'))
  expect(
    await reconcileSavedSpotifyTrackSearch(
      { trackId: recordingId, jobId: job.id, userId },
      { dryRun: true },
    ),
  ).toEqual({ status: 'stale' })
})

it('uses a recording ISRC as the queued search key when its Spotify ID is missing', async () => {
  await fixture
    .update(schema.libraryTrack)
    .set({ isrc: 'AAFI12000001' })
    .where(eq(schema.libraryTrack.mediaItemId, recordingId))
  mockCandidates(catalogTrack)
  await queueOne()
  await processQueuedJobs()
  const calls = request.mock.calls.filter(
    ([input]) => new URL(String(input)).pathname === '/v1/search',
  )
  expect(
    calls.map(([input]) => new URL(String(input)).searchParams.get('q')),
  ).toEqual(['isrc:AAFI12000001'])
})

it('does not switch to a title search after an ISRC miss', async () => {
  await fixture
    .update(schema.libraryTrack)
    .set({ isrc: 'AAFI12000002' })
    .where(eq(schema.libraryTrack.mediaItemId, recordingId))
  mockCandidates(catalogTrack)
  const job = await queueOne()
  await processQueuedJobs()
  expect(request).toHaveBeenCalledTimes(2)
  const url = new URL(String(request.mock.calls[1]?.[0]))
  expect(url.searchParams.get('q')).toBe('isrc:AAFI12000002')
  expect((await getJob(job.id))?.options).toMatchObject({ resultCount: 0 })
})

it.each([
  [{ externalId: candidateId, metadata: { rejected: true } }],
  [{ externalId: candidateId }, { externalId: otherCandidateId }],
])(
  'leaves rejected or competing saved Spotify IDs for review without a request',
  async (...refs) => {
    await fixture.insert(schema.providerReference).values(
      refs.map((ref, index) => ({
        id: `blocked-track-id-${index}`,
        mediaItemId: recordingId,
        provider: 'spotify',
        referenceType: 'track',
        ...ref,
      })),
    )
    const job = await queueOne()
    await processQueuedJobs()
    expect(request).not.toHaveBeenCalled()
    expect((await getJob(job.id))?.options).toMatchObject({ resultCount: 0 })
  },
)

it('keeps an explicitly typed review query even when the track has an ISRC', async () => {
  await fixture
    .update(schema.libraryTrack)
    .set({ isrc: 'AAFI12000001' })
    .where(eq(schema.libraryTrack.mediaItemId, recordingId))
  mockCandidates(catalogTrack)
  await queueSpotifyTrackSearches(
    { trackIds: [recordingId], query: 'Owner query' },
    userId,
  )
  await processQueuedJobs()
  const url = new URL(String(request.mock.calls[1]?.[0]))
  expect(url.searchParams.get('q')).toBe('Owner query')
})

it('links an exact catalog result at completion and keeps the saved results', async () => {
  await fixture
    .update(schema.mediaItem)
    .set({ title: 'night  signal: LIVE' })
    .where(eq(schema.mediaItem.id, recordingId))
  const job = await queueOne()
  await processQueuedJobs()
  const url = new URL(String(request.mock.calls[1]?.[0]))
  expect(request).toHaveBeenCalledTimes(2)
  expect(url.searchParams.get('q')).toBe(
    'track:"night signal LIVE" artist:"Example Artist"',
  )
  expect(url.searchParams.get('type')).toBe('track')
  expect(url.searchParams.get('limit')).toBe('10')
  expect(url.searchParams.get('market')).toBe('AU')

  const stored = await getSpotifyTrackSearch(recordingId, userId)
  expect(stored).toMatchObject({
    job: {
      jobId: job.id,
      status: 'succeeded',
      resultCount: 1,
      acceptedTrackId: recordingId,
      matchMethod: 'automatic',
    },
    candidates: [
      {
        spotifyTrackId: candidateId,
        title,
        artists: [artistName],
        artistCredits: [{ id: 'catalogartist000000000', name: artistName }],
        albumName: 'Example Album',
        spotifyAlbumId: 'catalogalbum0000000000',
        artworkUrl: 'https://i.scdn.co/image/fixture',
        durationSec: 174,
        isrc: 'AA-FI1-20-00001',
        spotifyUrl: `https://open.spotify.com/track/${candidateId}`,
      },
    ],
  })
  const savedJob = await getJob(job.id)
  const steps = ProviderTaskReplayStepsSchema.parse(
    savedJob?.options.providerReplaySteps,
  )
  const responses = await readProviderResponseAttempt({
    jobId: job.id,
    attempt: 1,
  })
  expect(responses).toHaveLength(1)
  const captures = responses.map(({ capture }) => capture)
  expect(captures[0]).toMatchObject({
    phase: 'task',
    request: { url: 'https://api.spotify.com/v1/search' },
    response: {
      body: {
        state: 'captured',
        text: expect.stringContaining('catalogEvidence'),
      },
    },
  })
  expect(JSON.stringify(captures)).not.toContain(
    spotifyTokenFixture.access_token,
  )
  // Source comparisons depend on library evidence, not the provider response.
  expect(stored.candidates[0]?.declineReasons).toEqual([])
  const providerCandidates = stored.candidates.map(
    ({ catalogMediaItemId, inLibrary, declineReasons, ...candidate }) =>
      candidate,
  )
  expect(
    await replayProviderTask(
      SPOTIFY_TRACK_SEARCH_TASK,
      'spotify',
      steps,
      captures,
    ),
  ).toEqual([providerCandidates])
  // A legacy title-search capture cannot satisfy a new keyed request.
  await expect(
    replayProviderTask(
      SPOTIFY_TRACK_SEARCH_TASK,
      'spotify',
      [
        {
          operation: 'track-lookup',
          args: { spotifyTrackId: candidateId, market: 'AU' },
        },
      ],
      captures,
    ),
  ).rejects.toThrow('differs from the recorded request')
  expect(request).toHaveBeenCalledTimes(2)
  expect(await getSpotifyTrackSearch(recordingId, userId)).toEqual(stored)

  expect(
    (await listSpotifyTrackSearchStatuses({ trackIds: [recordingId] }, userId))
      .items,
  ).toMatchObject([
    {
      trackId: recordingId,
      lastAttemptAt: stored.job?.startedAt,
      lastSuccessfulAt: stored.job?.finishedAt,
    },
  ])
  expect(await getSpotifyTrackSearch(recordingId, otherUserId)).toMatchObject({
    job: null,
    candidates: [],
  })
  const selection = {
    trackId: recordingId,
    jobId: job.id,
    spotifyTrackId: candidateId,
    userId,
  }
  expect(
    await fixture.transaction((tx) =>
      readSpotifyTrackSearchCandidate(tx, selection),
    ),
  ).toEqual({ ...providerCandidates[0], declineReasons: [] })
  await expect(
    fixture.transaction((tx) =>
      readSpotifyTrackSearchCandidate(tx, {
        ...selection,
        userId: otherUserId,
      }),
    ),
  ).rejects.toMatchObject({ response: { statusCode: 409 } })
  expect(
    await queueSpotifyTrackSearches(
      { trackIds: [recordingId], batchId: 'fixture-batch' },
      userId,
    ),
  ).toMatchObject({ queued: 0, skipped: 1 })
  expect(await memberTracks()).toMatchObject([
    { mediaItemId: recordingId, spotifyTrackId: candidateId },
  ])
  expect(await reconcileSavedSpotifyTrackSearch(selection)).toEqual({
    status: 'stale',
  })
  expect(await acceptSpotifyTrackSearch(selection)).toEqual({
    targetId: recordingId,
  })
  expect(
    (await getSpotifyTrackSearch(recordingId, userId)).job?.matchMethod,
  ).toBe('automatic')
  // Neither the automatic match nor accepting it again is a decision.
  expect(await decisions()).toEqual([])
  expect(request).toHaveBeenCalledTimes(2)
})

it.each([
  {
    reason: 'another artist',
    candidate: {
      ...catalogTrack,
      artists: [{ id: 'anotherartist000000000', name: 'Another Artist' }],
    },
  },
  {
    reason: 'a radio edit',
    candidate: { ...catalogTrack, name: `${title} (Radio Edit)` },
  },
])(
  'keeps a catalog result for $reason available for review',
  async ({ candidate }) => {
    mockCandidates(candidate)
    const job = await queueOne()
    await processQueuedJobs()

    const result = await getSpotifyTrackSearch(recordingId, userId)
    expect(result).toMatchObject({
      job: { jobId: job.id, status: 'succeeded', resultCount: 1 },
      candidates: [
        { spotifyTrackId: candidateId, catalogMediaItemId: expect.any(String) },
      ],
    })
    const candidateMediaId = result.candidates[0]?.catalogMediaItemId
    if (!candidateMediaId) throw new Error('Expected a catalog candidate')
    expect(
      await fixture.query.providerReference.findFirst({
        where: and(
          eq(schema.providerReference.mediaItemId, candidateMediaId),
          eq(schema.providerReference.referenceType, 'isrc'),
        ),
      }),
    ).toMatchObject({ provider: 'spotify', externalId: 'AAFI12000001' })
    expect(
      await fixture.$count(
        schema.providerReference,
        and(
          eq(schema.providerReference.mediaItemId, recordingId),
          eq(schema.providerReference.referenceType, 'isrc'),
        ),
      ),
    ).toBe(0)
    expect(
      (await getSpotifyTrackSearch(recordingId, userId)).job?.acceptedTrackId,
    ).toBeUndefined()
    expect(await memberTracks()).toMatchObject([
      { mediaItemId: recordingId, spotifyTrackId: null },
    ])
    await queueSpotifyTrackSearches({ trackIds: [recordingId] }, userId)
    const selection = {
      trackId: recordingId,
      jobId: job.id,
      spotifyTrackId: candidateId,
      userId,
    }
    await expect(
      fixture.transaction((tx) =>
        readSpotifyTrackSearchCandidate(tx, selection),
      ),
    ).rejects.toMatchObject({ response: { statusCode: 409 } })
  },
)

it.each([
  {
    ...catalogTrack,
    artists: [
      ...catalogTrack.artists,
      { id: 'anotherartist000000000', name: 'Another Artist' },
    ],
  },
  { ...catalogTrack, name: title.replace(':', '-') },
])(
  'automatically links a sole result with compatible billing or punctuation',
  async (candidate) => {
    mockCandidates(candidate)
    const job = await queueOne()
    await processQueuedJobs()
    expect(await getJob(job.id)).toMatchObject({
      status: 'succeeded',
      options: {
        matchMethod: 'automatic',
        acceptedSpotifyTrackId: candidateId,
      },
    })
  },
)

async function addListedRecording(spotifyTrackId?: string) {
  const albumId = 'fixture-catalog-release'
  const trackId = 'fixture-album-recording'
  await fixture.insert(schema.mediaItem).values({
    id: albumId,
    slug: albumId,
    title: catalogTrack.album.name,
    mediaType: 'album',
  })
  await fixture.insert(schema.album).values({
    mediaItemId: albumId,
    spotifyUrl: `https://open.spotify.com/album/${catalogTrack.album.id}`,
  })
  await addTrack(trackId, title, spotifyTrackId)
  await fixture
    .update(schema.libraryTrack)
    .set({
      albumMediaItemId: albumId,
      albumLinkStrategy: 'album-track-list',
      durationSec: 174,
    })
    .where(eq(schema.libraryTrack.mediaItemId, trackId))
  await fixture.insert(schema.track).values({
    id: 'fixture-release-position',
    title,
    albumMediaItemId: albumId,
    trackMediaItemId: trackId,
    position: 2,
    externalId: spotifyTrackId,
    durationSec: 174,
  })
  return { albumId, trackId }
}

async function addScrobbledRecording(
  albums: string[] = [],
  recordedTitle = title,
) {
  const username = 'fixture-listener'
  const scrobble = {
    id: 'fixture-listen',
    username,
    listenedAt: new Date('2025-01-02T00:00:00Z'),
    artistName,
    artistKey: artistName.toLowerCase(),
    trackName: recordedTitle,
    trackKey: recordedTitle.toLowerCase(),
  }
  await fixture
    .delete(schema.mediaItem)
    .where(eq(schema.mediaItem.id, recordingId))
  const scrobbles = albums.length
    ? albums.map((album, index) => ({
        ...scrobble,
        id: `fixture-listen-${index}`,
        listenedAt: new Date(scrobble.listenedAt.getTime() + index * 1000),
        albumName: album,
        albumKey: album.toLowerCase(),
      }))
    : [scrobble]
  await fixture.insert(schema.lastfmScrobble).values(scrobbles)
  await refreshTrackLinks(username)
  const [source] = await fixture.select().from(schema.lastfmTrackSource)
  if (!source) throw new Error('Expected a Last.fm recording')
  return { source, scrobble, scrobbles, username }
}

const decisions = () => fixture.select().from(schema.matchDecision)

async function latestChangeId() {
  const [change] = await fixture
    .select({ id: schema.libraryChange.id })
    .from(schema.libraryChange)
    .orderBy(sql`${schema.libraryChange.createdAt} desc`)
    .limit(1)
  return change?.id
}

/** The stored candidate as a match decision lists it. */
const listedCandidate = (rank: number, spotifyTrackId = candidateId) => ({
  rank,
  referenceType: 'track',
  externalId: spotifyTrackId,
  title,
  credits: [artistName],
})

async function confirmStoredSpotifyCandidate(trackId: string, resultCount = 1) {
  const search = await getSpotifyTrackSearch(trackId, userId)
  expect(search.job).toMatchObject({ status: 'succeeded', resultCount })
  expect(search.job?.acceptedTrackId).toBeUndefined()
  const jobId = search.job?.jobId
  if (!jobId) throw new Error('Expected a saved Spotify search')
  const { default: app } = await import('@/app')
  request.mockClear()
  return app.request(`/api/v1/spotify/tracks/search/${trackId}/accept`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      cookie: 'session=fixture',
      origin: 'http://localhost:3000',
    },
    body: JSON.stringify({ jobId, spotifyTrackId: candidateId }),
  })
}

async function addCompilationRecording() {
  const recording = await addListedRecording(candidateId)
  const genericArtistId = 'fixture-various-artists'
  await fixture
    .update(schema.libraryTrack)
    .set({ durationSec: null })
    .where(eq(schema.libraryTrack.mediaItemId, recording.trackId))
  await fixture
    .insert(schema.artist)
    .values({ id: genericArtistId, name: 'Various Artists' })
  await fixture
    .update(schema.mediaCredit)
    .set({ artistId: genericArtistId })
    .where(eq(schema.mediaCredit.mediaItemId, recording.trackId))
  await fixture.insert(schema.mediaCredit).values({
    mediaItemId: recording.albumId,
    artistId: genericArtistId,
    role: 'artist',
  })
  return { ...recording, genericArtistId }
}

it.each(['automatic', 'manual', 'saved search'])(
  'repairs a corroborated compilation fallback through %s confirmation',
  async (confirmationPath) => {
    const { source, scrobble } = await addScrobbledRecording([
      catalogTrack.album.name,
    ])
    const sourceId = source.trackMediaItemId
    const { albumId, trackId, genericArtistId } =
      await addCompilationRecording()
    await fixture
      .update(schema.lastfmScrobble)
      .set({ albumMediaItemId: albumId })
      .where(eq(schema.lastfmScrobble.username, source.username))
    const prior = {
      username: 'fixture-another-listener',
      artistKey: source.artistKey,
      trackKey: source.trackKey,
    }
    await fixture.insert(schema.lastfmScrobble).values({
      ...scrobble,
      ...prior,
      id: 'compilation-target-listen',
      albumMediaItemId: albumId,
      albumName: catalogTrack.album.name,
      albumKey: catalogTrack.album.name.toLowerCase(),
    })
    await fixture
      .insert(schema.lastfmTrackSource)
      .values({ ...prior, trackMediaItemId: trackId })
    await fixture
      .insert(schema.lastfmTrackLink)
      .values({ ...prior, trackMediaItemId: trackId, strategy: 'exact' })
    const rawScrobbles = await fixture
      .select()
      .from(schema.lastfmScrobble)
      .orderBy(schema.lastfmScrobble.id)
    expect(await getTrackDetail(trackId)).toMatchObject({
      artists: ['Various Artists'],
      spotifyTrackId: candidateId,
    })
    const marker = {
      albumId,
      position: 2,
      previousArtist: 'Various Artists',
      spotifyTrackId: candidateId,
    }

    if (confirmationPath === 'manual')
      await fixture
        .update(schema.lastfmTrackSource)
        .set({ manuallyMatched: true })
        .where(eq(schema.lastfmTrackSource.trackMediaItemId, sourceId))
    if (confirmationPath === 'saved search')
      await fixture
        .update(schema.libraryTrack)
        .set({ durationSec: 175 })
        .where(eq(schema.libraryTrack.mediaItemId, trackId))
    expect(
      await queueSpotifyTrackSearches({ trackIds: [sourceId] }, userId),
    ).toMatchObject({ queued: 1 })
    await processQueuedJobs()
    expect(request).toHaveBeenCalledTimes(2)
    if (confirmationPath === 'manual') {
      const confirmation = await confirmStoredSpotifyCandidate(sourceId)
      expect(confirmation.status).toBe(200)
      expect(await confirmation.json()).toMatchObject({
        data: { targetId: trackId },
      })
      expect(request).not.toHaveBeenCalled()
    }
    if (confirmationPath === 'saved search') {
      const saved = (await getSpotifyTrackSearch(sourceId, userId)).job
      if (!saved) throw new Error('Expected a stored Spotify search')
      expect(saved.acceptedTrackId).toBeUndefined()
      expect((await getJob(saved.jobId))?.options).not.toHaveProperty(
        'albumFallbackArtistCreditCorrection',
      )
      await fixture
        .update(schema.libraryTrack)
        .set({ durationSec: null })
        .where(eq(schema.libraryTrack.mediaItemId, trackId))
      request.mockClear()
      const selection = { trackId: sourceId, jobId: saved.jobId, userId }
      const catalogIsrc = await fixture.query.providerReference.findFirst({
        where: eq(schema.providerReference.mediaItemId, trackId),
      })
      if (!catalogIsrc) throw new Error('Expected a retained Spotify ISRC')
      expect(catalogIsrc).toMatchObject({
        provider: 'spotify',
        referenceType: 'isrc',
        externalId: 'AAFI12000001',
        metadata: {
          source: 'spotify-search-response',
          responseId: expect.any(String),
        },
      })

      const independentReferenceId = 'fixture-compilation-independent-isrc'
      await fixture.insert(schema.providerReference).values({
        id: independentReferenceId,
        mediaItemId: trackId,
        provider: 'tidal',
        referenceType: 'isrc',
        externalId: catalogIsrc.externalId,
      })
      expect(
        await reconcileSavedSpotifyTrackSearch(selection, { dryRun: true }),
      ).toEqual({ status: 'unmatched' })
      await fixture
        .delete(schema.providerReference)
        .where(eq(schema.providerReference.id, independentReferenceId))

      await fixture
        .update(schema.providerReference)
        .set({
          metadata: { ...catalogIsrc.metadata, verified: false },
        })
        .where(eq(schema.providerReference.id, catalogIsrc.id))
      expect(
        await reconcileSavedSpotifyTrackSearch(selection, { dryRun: true }),
      ).toEqual({ status: 'unmatched' })
      await fixture
        .update(schema.providerReference)
        .set({
          metadata: catalogIsrc.metadata,
        })
        .where(eq(schema.providerReference.id, catalogIsrc.id))

      const matched = {
        status: 'matched',
        targetId: trackId,
        albumFallbackArtistCreditCorrection: marker,
      }
      expect(
        await reconcileSavedSpotifyTrackSearch(selection, { dryRun: true }),
      ).toEqual(matched)
      expect(await getTrackDetail(trackId)).toMatchObject({
        artists: ['Various Artists'],
      })
      expect(await reconcileSavedSpotifyTrackSearch(selection)).toEqual(matched)
      expect(
        await fixture.query.providerReference.findFirst({
          where: eq(schema.providerReference.id, catalogIsrc.id),
        }),
      ).toMatchObject({
        provider: catalogIsrc.provider,
        referenceType: catalogIsrc.referenceType,
        externalId: catalogIsrc.externalId,
        metadata: catalogIsrc.metadata,
      })
      expect(request).not.toHaveBeenCalled()
    }
    const { job } = await getSpotifyTrackSearch(sourceId, userId)
    const matchMethod = confirmationPath === 'manual' ? 'manual' : 'automatic'
    expect(job).toMatchObject({
      status: 'succeeded',
      acceptedTrackId: trackId,
      matchMethod,
    })
    if (!job) throw new Error('Expected a completed Spotify search')
    expect(
      (await getJob(job.jobId))?.options.albumFallbackArtistCreditCorrection,
    ).toEqual(marker)
    const [retained] = await fixture
      .select()
      .from(schema.mediaItem)
      .where(eq(schema.mediaItem.id, trackId))
    expect(retained).toMatchObject({
      title,
      sourceLabel: 'album',
      metadata: {
        albumFallbackArtistCreditCorrection: marker,
        spotifyArtistCredits: catalogTrack.artists,
        spotifyArtistCreditsSource: {
          source: 'spotify-search',
          jobId: job.jobId,
        },
      },
    })
    expect(
      await fixture
        .select()
        .from(schema.libraryTrack)
        .where(eq(schema.libraryTrack.mediaItemId, trackId)),
    ).toMatchObject([
      {
        albumMediaItemId: albumId,
        albumLinkStrategy: 'album-track-list',
        durationSec: 174,
        spotifyTrackId: candidateId,
      },
    ])

    await fixture.transaction((tx) =>
      replaceAlbumTracks(tx, albumId, [
        {
          title,
          durationSec: 174,
          position: 4,
          externalId: candidateId,
          artists: ['Various Artists'],
        },
      ]),
    )
    expect(await getTrackDetail(sourceId)).toBeNull()
    expect(await getTrackDetail(trackId)).toMatchObject({
      title,
      artists: [artistName],
      scrobbles: 2,
    })
    expect(
      await fixture
        .select()
        .from(schema.mediaCredit)
        .where(eq(schema.mediaCredit.mediaItemId, albumId)),
    ).toMatchObject([{ artistId: genericArtistId, role: 'artist' }])
    expect(await fixture.select().from(schema.track)).toMatchObject([
      {
        albumMediaItemId: albumId,
        trackMediaItemId: trackId,
        title,
        externalId: candidateId,
        position: 4,
      },
    ])
    const secondAlbumId = 'fixture-second-compilation'
    await fixture.insert(schema.mediaItem).values({
      id: secondAlbumId,
      slug: secondAlbumId,
      title: 'Another Compilation',
      mediaType: 'album',
    })
    await fixture.insert(schema.album).values({ mediaItemId: secondAlbumId })
    await fixture.insert(schema.mediaCredit).values({
      mediaItemId: secondAlbumId,
      artistId: genericArtistId,
      role: 'artist',
    })
    await fixture.transaction((tx) =>
      replaceAlbumTracks(tx, secondAlbumId, [
        {
          title,
          position: 1,
          externalId: candidateId,
          durationSec: 174,
          artists: ['Various Artists'],
        },
        {
          title: 'Second Recording',
          position: 2,
          artists: ['Another Performer'],
        },
      ]),
    )
    expect(await getTrackDetail(trackId)).toMatchObject({
      artists: [artistName],
      scrobbles: 2,
    })
    expect(
      await fixture
        .select()
        .from(schema.track)
        .where(eq(schema.track.albumMediaItemId, secondAlbumId))
        .orderBy(schema.track.position),
    ).toMatchObject([
      {
        trackMediaItemId: trackId,
        title,
        externalId: candidateId,
        position: 1,
      },
      { title: 'Second Recording', position: 2 },
    ])
    expect(
      await fixture
        .select()
        .from(schema.lastfmScrobble)
        .orderBy(schema.lastfmScrobble.id),
    ).toEqual(rawScrobbles)
    expect(
      await fixture
        .select()
        .from(schema.lastfmTrackSource)
        .orderBy(schema.lastfmTrackSource.username),
    ).toMatchObject([
      { ...prior, trackMediaItemId: trackId, manuallyMatched: false },
      {
        username: source.username,
        trackMediaItemId: trackId,
        manuallyMatched: matchMethod === 'manual',
      },
    ])
  },
)

type CompilationRecording = Awaited<ReturnType<typeof addCompilationRecording>>

it.each<{
  reason: string
  change: (recording: CompilationRecording) => Promise<void>
  expectedArtist?: string
}>([
  {
    reason: 'no native position ID',
    change: async ({ trackId }) => {
      await fixture
        .update(schema.track)
        .set({ externalId: null })
        .where(eq(schema.track.trackMediaItemId, trackId))
    },
  },
  {
    reason: 'no physical duration',
    change: async ({ trackId }) => {
      await fixture
        .update(schema.track)
        .set({ durationSec: null })
        .where(eq(schema.track.trackMediaItemId, trackId))
    },
  },
  {
    reason: 'multiple physical positions',
    change: async ({ albumId, trackId }) => {
      await fixture.insert(schema.track).values({
        id: 'fixture-second-position',
        albumMediaItemId: albumId,
        trackMediaItemId: trackId,
        title,
        externalId: candidateId,
        durationSec: 174,
        position: 3,
      })
    },
  },
  {
    reason: 'a different release',
    change: async ({ albumId }) => {
      await fixture
        .update(schema.album)
        .set({
          spotifyUrl: `https://open.spotify.com/album/${otherEdition.album.id}`,
        })
        .where(eq(schema.album.mediaItemId, albumId))
    },
  },
  {
    reason: 'the release has independently named credits',
    change: async ({ albumId }) => {
      await fixture
        .insert(schema.artist)
        .values({ id: 'fixture-guest-artist', name: 'Guest Performer' })
      await fixture.insert(schema.mediaCredit).values({
        mediaItemId: albumId,
        artistId: 'fixture-guest-artist',
        role: 'artist',
        billingOrder: 2,
      })
    },
  },
  {
    reason: 'the existing recording has a named credit',
    expectedArtist: 'Another Performer',
    change: async ({ trackId }) => {
      await fixture
        .insert(schema.artist)
        .values({ id: 'fixture-named-artist', name: 'Another Performer' })
      await fixture
        .update(schema.mediaCredit)
        .set({ artistId: 'fixture-named-artist' })
        .where(eq(schema.mediaCredit.mediaItemId, trackId))
    },
  },
  {
    reason: 'the existing recording carries an override',
    change: async ({ trackId }) => {
      await fixture.insert(schema.mediaOverride).values({
        id: 'fixture-compilation-override',
        mediaItemId: trackId,
        field: 'title',
        value: title,
      })
    },
  },
  {
    reason: 'the candidate lacks a native artist ID',
    change: async () => {
      mockCandidates({
        ...catalogTrack,
        artists: [{ id: 'invalid-artist-id', name: artistName }],
      })
    },
  },
  {
    reason: 'the existing scrobbled version conflicts',
    change: async ({ trackId }) => {
      const prior = {
        username: 'fixture-compilation-other-listener',
        trackKey: 'night signal: instrumental',
        artistKey: artistName.toLowerCase(),
      }
      await fixture.insert(schema.lastfmScrobble).values({
        ...prior,
        id: 'fixture-conflicting-target-listen',
        listenedAt: new Date('2025-01-02T00:00:00Z'),
        artistName,
        trackName: 'Night Signal: Instrumental',
      })
      await fixture
        .insert(schema.lastfmTrackSource)
        .values({ ...prior, trackMediaItemId: trackId })
    },
  },
])(
  'keeps a compilation match in review when $reason',
  async ({ change, expectedArtist }) => {
    const { source } = await addScrobbledRecording([catalogTrack.album.name])
    const target = await addCompilationRecording()
    await change(target)
    const rawScrobbles = await fixture
      .select()
      .from(schema.lastfmScrobble)
      .orderBy(schema.lastfmScrobble.id)

    await queueSpotifyTrackSearches(
      { trackIds: [source.trackMediaItemId] },
      userId,
    )
    await processQueuedJobs()
    const response = await confirmStoredSpotifyCandidate(
      source.trackMediaItemId,
    )
    expect(response.status).toBe(409)
    const payload = z
      .object({ data: SpotifyTrackSearchTargetConflictSchema })
      .parse(await response.json())
    expect(payload.data).toMatchObject({
      trackId: target.trackId,
    })
    expect(request).not.toHaveBeenCalled()
    expect(await getTrackDetail(target.trackId)).toMatchObject({
      artists: [expectedArtist ?? 'Various Artists'],
    })
    expect(await getTrackDetail(source.trackMediaItemId)).not.toBeNull()
    expect(
      await fixture
        .select()
        .from(schema.lastfmScrobble)
        .orderBy(schema.lastfmScrobble.id),
    ).toEqual(rawScrobbles)
  },
)

it.each([
  {
    reason: 'different recording and credits',
    targetTitle: 'Daylight Chimes',
    positionTitle: 'Daylight Chimes (Instrumental)',
    durationSec: 265,
    changeArtist: true,
  },
  { reason: 'unrelated billed artist', changeArtist: true },
  {
    reason: 'different native artist ID for the same credit',
    conflictingArtistId: 'anotherartist000000000',
  },
  {
    reason: 'different Spotify ID on the stored album position',
    positionSpotifyId: otherCandidateId,
  },
  { reason: 'different known ISRC', isrc: 'AA-FI1-20-00002' },
  {
    reason: 'radio edit position',
    positionTitle: 'Night Signal (Radio Edit)',
  },
  {
    reason: 'remix position',
    positionTitle: 'Night Signal - Example Remix',
  },
  {
    reason: 'studio title with live candidate',
    targetTitle: 'Night Signal',
  },
  {
    reason: 'missing display title',
    targetTitle: ' ',
    positionTitle: 'Daylight Chimes',
  },
  {
    reason: 'overlong display title',
    targetTitle: 'Alternate title '.repeat(40),
  },
])(
  'rejects manual confirmation with contradictory target evidence for $reason',
  async ({
    targetTitle = title,
    positionTitle = title,
    durationSec = 174,
    changeArtist,
    conflictingArtistId,
    positionSpotifyId,
    isrc,
  }) => {
    const { source } = await addScrobbledRecording([
      catalogTrack.album.name,
      catalogTrack.album.name,
    ])
    const sourceId = source.trackMediaItemId
    const { trackId: targetId } = await addListedRecording(candidateId)
    await fixture
      .update(schema.mediaItem)
      .set({
        title: targetTitle,
        ...(conflictingArtistId
          ? {
              metadata: {
                spotifyArtistCredits: [
                  { id: conflictingArtistId, name: artistName },
                ],
              },
            }
          : {}),
      })
      .where(eq(schema.mediaItem.id, targetId))
    await fixture
      .update(schema.libraryTrack)
      .set({ durationSec, isrc })
      .where(eq(schema.libraryTrack.mediaItemId, targetId))
    await fixture
      .update(schema.track)
      .set({ title: positionTitle, durationSec, externalId: positionSpotifyId })
      .where(eq(schema.track.trackMediaItemId, targetId))
    if (changeArtist) {
      await fixture
        .insert(schema.artist)
        .values({ id: 'second-fixture-artist', name: 'Second Fixture Artist' })
      await fixture
        .update(schema.mediaCredit)
        .set({ artistId: 'second-fixture-artist' })
        .where(eq(schema.mediaCredit.mediaItemId, targetId))
    }
    expect(
      await queueSpotifyTrackSearches({ trackIds: [sourceId] }, userId),
    ).toMatchObject({ queued: 1 })
    await processQueuedJobs()
    expect(request).toHaveBeenCalledTimes(2)

    const scrobbles = await fixture
      .select()
      .from(schema.lastfmScrobble)
      .orderBy(schema.lastfmScrobble.id)
    const names = await fixture.select().from(schema.lastfmTrackSource)
    const positions = await fixture.select().from(schema.track)
    const response = await confirmStoredSpotifyCandidate(sourceId)
    expect(response.status).toBe(409)
    const payload = z
      .object({ data: SpotifyTrackSearchTargetConflictSchema })
      .parse(await response.json())
    expect(payload.data).toEqual({
      code: 'spotify-track-target-conflict',
      trackId: targetId,
      title: targetTitle.trim().slice(0, 500).trimEnd() || 'Library track',
    })
    expect(
      await fixture
        .select()
        .from(schema.lastfmScrobble)
        .orderBy(schema.lastfmScrobble.id),
    ).toEqual(scrobbles)
    expect(await fixture.select().from(schema.lastfmTrackSource)).toEqual(names)
    expect(await fixture.select().from(schema.track)).toEqual(positions)
    expect(await decisions()).toEqual([])
    expect(await getTrackDetail(sourceId)).toMatchObject({
      scrobbles: 2,
      spotifyTrackId: null,
    })
    expect(await getTrackDetail(targetId)).toMatchObject({
      scrobbles: 0,
      spotifyTrackId: candidateId,
    })
    expect(
      (await getSpotifyTrackSearch(sourceId, userId)).job?.acceptedTrackId,
    ).toBeUndefined()
    expect(request).not.toHaveBeenCalled()
  },
)

it('confirms a manual alias with another stored alias, release variant and rounded duration on the retained track', async () => {
  const { source, username, scrobble } = await addScrobbledRecording(
    [catalogTrack.album.name],
    'The Signal on a Misty Night',
  )
  const { albumId, trackId: targetId } = await addListedRecording(candidateId)
  const sourceId = source.trackMediaItemId
  const targetTitle = 'Night Signal - Live (2019 Remaster)'
  await fixture
    .update(schema.mediaItem)
    .set({ title: targetTitle })
    .where(eq(schema.mediaItem.id, targetId))
  await fixture
    .update(schema.libraryTrack)
    .set({ durationSec: 175 })
    .where(eq(schema.libraryTrack.mediaItemId, targetId))
  await fixture
    .update(schema.track)
    .set({ title: targetTitle, durationSec: 175 })
    .where(eq(schema.track.trackMediaItemId, targetId))
  await fixture
    .update(schema.album)
    .set({
      spotifyUrl: `https://open.spotify.com/album/${otherEdition.album.id}`,
    })
    .where(eq(schema.album.mediaItemId, albumId))
  const priorName = {
    username,
    artistKey: scrobble.artistKey,
    trackKey: 'previous recording alias',
  }
  await fixture.insert(schema.lastfmScrobble).values({
    ...scrobble,
    ...priorName,
    id: 'previous-alias-scrobble',
    trackName: 'Previous Recording Alias',
    albumName: 'Previous Album Tag',
    albumKey: 'previous album tag',
  })
  await fixture
    .insert(schema.lastfmTrackSource)
    .values({ ...priorName, trackMediaItemId: targetId, manuallyMatched: true })
  await fixture
    .insert(schema.lastfmTrackLink)
    .values({ ...priorName, trackMediaItemId: targetId, strategy: 'manual' })
  await refreshTrackLinks(username)

  await queueSpotifyTrackSearches({ trackIds: [sourceId] }, userId)
  await processQueuedJobs()
  const scrobbles = await fixture
    .select()
    .from(schema.lastfmScrobble)
    .orderBy(schema.lastfmScrobble.id)
  const [subject] = await fixture
    .select({ title: schema.mediaItem.title })
    .from(schema.mediaItem)
    .where(eq(schema.mediaItem.id, sourceId))
  const savedJobId = (await getSpotifyTrackSearch(sourceId, userId)).job?.jobId
  const response = await confirmStoredSpotifyCandidate(sourceId)
  expect(response.status).toBe(200)
  expect(await response.json()).toMatchObject({ data: { targetId } })
  expect(await decisions()).toMatchObject([
    {
      subjectKind: 'track',
      subjectId: sourceId,
      subjectIdentity: { title: subject?.title, credits: [artistName] },
      provider: 'spotify',
      step: 'track-search',
      action: 'choose-candidate',
      origin: 'job-candidates',
      chosenReferenceType: 'track',
      chosenExternalId: candidateId,
      chosenIdentity: { title, credits: [artistName] },
      jobId: savedJobId,
      classification: null,
      reasonCode: 'source-title',
      candidates: [
        {
          ...listedCandidate(1),
          reason: expect.stringContaining('source-title'),
        },
      ],
      details: { libraryChangeId: await latestChangeId(), targetId },
      decidedByUserId: userId,
    },
  ])
  await refreshTrackLinks(username)
  expect(
    await fixture
      .select()
      .from(schema.lastfmTrackSource)
      .orderBy(schema.lastfmTrackSource.trackKey),
  ).toMatchObject([
    { ...priorName, trackMediaItemId: targetId, manuallyMatched: true },
    {
      trackKey: source.trackKey,
      trackMediaItemId: targetId,
      manuallyMatched: true,
    },
  ])
  expect(
    await fixture
      .select()
      .from(schema.lastfmScrobble)
      .orderBy(schema.lastfmScrobble.id),
  ).toEqual(scrobbles)
  expect(await getTrackDetail(targetId)).toMatchObject({
    title: targetTitle,
    scrobbles: 2,
    durationSec: 175,
    album: { id: albumId },
  })
  expect(await getTrackDetail(sourceId)).toBeNull()
  expect(request).not.toHaveBeenCalled()
})

it('links a standalone Last.fm name when one exact Spotify release supports its playback tags', async () => {
  const { source, scrobbles, username } = await addScrobbledRecording([
    catalogTrack.album.name,
    'Synthetic EP',
  ])
  await queueSpotifyTrackSearches(
    { trackIds: [source.trackMediaItemId] },
    userId,
  )
  await processQueuedJobs()
  const search = await getSpotifyTrackSearch(source.trackMediaItemId, userId)
  expect(search.job).toMatchObject({
    status: 'succeeded',
    resultCount: 1,
    matchMethod: 'automatic',
  })
  const targetId = search.job?.acceptedTrackId
  if (!targetId) throw new Error('Expected the retained Spotify recording')

  await refreshTrackLinks(username)
  expect(await fixture.select().from(schema.lastfmTrackSource)).toMatchObject([
    { trackMediaItemId: targetId, manuallyMatched: false },
  ])
  expect(await memberTracks()).toMatchObject([
    { mediaItemId: targetId, spotifyTrackId: candidateId, scrobbleCount: 2 },
  ])
  expect(await fixture.select().from(schema.lastfmScrobble)).toMatchObject(
    scrobbles,
  )
  const editedTitle = `${title} (Radio Edit)`
  await fixture.insert(schema.lastfmScrobble).values({
    id: 'fixture-radio-edit',
    username,
    artistName,
    artistKey: artistName.toLowerCase(),
    trackName: editedTitle,
    trackKey: editedTitle.toLowerCase(),
    listenedAt: new Date('2025-01-03T00:00:00Z'),
    albumName: catalogTrack.album.name,
    albumKey: catalogTrack.album.name.toLowerCase(),
  })
  await refreshTrackLinks(username)
  expect(await fixture.select().from(schema.lastfmTrackSource)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        trackKey: source.trackKey,
        trackMediaItemId: targetId,
      }),
      expect.objectContaining({
        trackKey: editedTitle.toLowerCase(),
        trackMediaItemId: expect.not.stringMatching(targetId),
      }),
    ]),
  )
  await removeScrobbleTrackMatch(targetId, {
    artistKey: source.artistKey,
    trackKey: source.trackKey,
    mode: 'separate',
  })
  await refreshTrackLinks(username)
  expect(
    await fixture
      .select()
      .from(schema.lastfmTrackSource)
      .where(eq(schema.lastfmTrackSource.trackKey, source.trackKey)),
  ).toMatchObject([
    { trackMediaItemId: source.trackMediaItemId, manuallyMatched: true },
  ])
  expect(await fixture.select().from(schema.lastfmScrobble)).toEqual(
    expect.arrayContaining(
      scrobbles.map((scrobble) => expect.objectContaining(scrobble)),
    ),
  )
  expect(request).toHaveBeenCalledTimes(2)
})

it.each([
  {
    albums: [catalogTrack.album.name, otherEdition.album.name],
    candidates: [catalogTrack, otherEdition],
    chosen: candidateId,
  },
  {
    albums: ['Fixture Single', 'Fixture EP'],
    candidates: [catalogTrack],
    chosen: candidateId,
  },
  {
    albums: [otherEdition.album.name],
    candidates: [catalogTrack, otherEdition],
    chosen: otherCandidateId,
  },
])(
  'prefers observed releases and permits ordinary standalone album tags to differ',
  async ({ albums, candidates, chosen }) => {
    const { source, scrobbles } = await addScrobbledRecording(albums)
    mockCandidates(...candidates)
    await queueSpotifyTrackSearches(
      { trackIds: [source.trackMediaItemId] },
      userId,
    )
    await processQueuedJobs()
    const { job } = await getSpotifyTrackSearch(source.trackMediaItemId, userId)
    expect(job?.matchMethod).toBe('automatic')
    expect(await memberTracks()).toMatchObject([{ spotifyTrackId: chosen }])
    expect(await fixture.select().from(schema.lastfmScrobble)).toMatchObject(
      scrobbles,
    )
  },
)

it.each([
  {
    reason: 'an unmatched live release',
    albums: [catalogTrack.album.name, 'Fixture Live Sessions'],
    candidates: [catalogTrack],
  },
  {
    reason: 'a different recording on the other observed release',
    albums: [catalogTrack.album.name, otherEdition.album.name],
    candidates: [catalogTrack, { ...otherEdition, name: `${title}: Acoustic` }],
  },
])(
  'keeps standalone album observations reviewable with $reason',
  async ({ albums, candidates }) => {
    const { source, scrobbles } = await addScrobbledRecording(albums)
    mockCandidates(...candidates)
    await queueSpotifyTrackSearches(
      { trackIds: [source.trackMediaItemId] },
      userId,
    )
    await processQueuedJobs()

    const search = await getSpotifyTrackSearch(source.trackMediaItemId, userId)
    expect(search.job).toMatchObject({
      status: 'succeeded',
      resultCount: candidates.length,
    })
    expect(search.job?.acceptedTrackId).toBeUndefined()
    expect(await memberTracks()).toMatchObject([
      { mediaItemId: source.trackMediaItemId, spotifyTrackId: null },
    ])
    expect(await fixture.select().from(schema.lastfmScrobble)).toMatchObject(
      scrobbles,
    )
  },
)

it('protects a concrete album association even when a raw album tag agrees with Spotify', async () => {
  const { source } = await addScrobbledRecording([
    catalogTrack.album.name,
    'Fixture EP',
  ])
  const { albumId, trackId } = await addListedRecording()
  await fixture
    .update(schema.album)
    .set({
      spotifyUrl: `https://open.spotify.com/album/${otherEdition.album.id}`,
    })
    .where(eq(schema.album.mediaItemId, albumId))
  await fixture
    .update(schema.track)
    .set({ trackMediaItemId: source.trackMediaItemId })
    .where(eq(schema.track.trackMediaItemId, trackId))
  await queueSpotifyTrackSearches(
    { trackIds: [source.trackMediaItemId] },
    userId,
  )
  await processQueuedJobs()
  expect(
    (await getSpotifyTrackSearch(source.trackMediaItemId, userId)).job
      ?.acceptedTrackId,
  ).toBeUndefined()
  expect(await fixture.select().from(schema.track)).toMatchObject([
    {
      albumMediaItemId: albumId,
      trackMediaItemId: source.trackMediaItemId,
      position: 2,
    },
  ])
})

it('keeps a retained Spotify recording with conflicting release evidence separate', async () => {
  const { source, scrobble } = await addScrobbledRecording([
    catalogTrack.album.name,
    'Fixture EP',
  ])
  const { trackId: retainedId, albumId } = await addListedRecording(candidateId)
  const username = 'other-fixture-listener'
  await fixture.insert(schema.lastfmTrackSource).values({
    username,
    artistKey: source.artistKey,
    trackKey: source.trackKey,
    trackMediaItemId: retainedId,
  })
  await fixture.insert(schema.lastfmScrobble).values({
    ...scrobble,
    username,
    albumName: 'Fixture EP',
    albumKey: 'fixture ep',
  })
  await queueSpotifyTrackSearches(
    { trackIds: [source.trackMediaItemId] },
    userId,
  )
  await processQueuedJobs()

  const { job } = await getSpotifyTrackSearch(source.trackMediaItemId, userId)
  expect(job).toMatchObject({ status: 'succeeded', resultCount: 1 })
  expect(job?.acceptedTrackId).toBeUndefined()
  expect(await fixture.select().from(schema.track)).toMatchObject([
    { albumMediaItemId: albumId, trackMediaItemId: retainedId, position: 2 },
  ])
  expect(await fixture.select().from(schema.lastfmTrackSource)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ trackMediaItemId: source.trackMediaItemId }),
      expect.objectContaining({ trackMediaItemId: retainedId }),
    ]),
  )
})

it('reconciles a saved standalone match with alternative album tags offline', async () => {
  const { source, scrobbles } = await addScrobbledRecording([
    catalogTrack.album.name,
    'Fixture EP',
  ])
  const trackId = source.trackMediaItemId
  await fixture
    .update(schema.libraryTrack)
    .set({ durationSec: 900 })
    .where(eq(schema.libraryTrack.mediaItemId, trackId))
  await queueSpotifyTrackSearches({ trackIds: [trackId] }, userId)
  await processQueuedJobs()
  const saved = (await getSpotifyTrackSearch(trackId, userId)).job
  if (!saved) throw new Error('Expected a completed Spotify search')
  expect(saved.acceptedTrackId).toBeUndefined()
  await fixture
    .update(schema.libraryTrack)
    .set({ durationSec: null })
    .where(eq(schema.libraryTrack.mediaItemId, trackId))
  request.mockClear()

  const selection = { trackId, jobId: saved.jobId, userId }
  expect(
    await reconcileSavedSpotifyTrackSearch(selection, { dryRun: true }),
  ).toMatchObject({ status: 'matched' })
  expect(await reconcileSavedSpotifyTrackSearch(selection)).toMatchObject({
    status: 'matched',
  })
  expect(await reconcileSavedSpotifyTrackSearch(selection)).toEqual({
    status: 'stale',
  })
  expect(await fixture.select().from(schema.lastfmScrobble)).toMatchObject(
    scrobbles,
  )
  expect(request).not.toHaveBeenCalled()
})

it.each([undefined, candidateId])(
  'reuses the exact album position for a Last.fm recording with existing Spotify ID %s',
  async (spotifyTrackId) => {
    const { source, scrobble, username } = await addScrobbledRecording()
    const { albumId, trackId } = await addListedRecording(spotifyTrackId)
    await queueSpotifyTrackSearches(
      { trackIds: [source.trackMediaItemId] },
      userId,
    )
    await processQueuedJobs()

    const { job } = await getSpotifyTrackSearch(source.trackMediaItemId, userId)
    expect(job).toMatchObject({
      status: 'succeeded',
      acceptedTrackId: trackId,
      matchMethod: 'automatic',
    })
    if (!job) throw new Error('Expected a completed Spotify search')
    expect(
      (await getJob(job.jobId))?.options.matchedExistingSpotifyTrackId,
    ).toBe(spotifyTrackId)
    expect(await memberTracks()).toMatchObject([
      {
        mediaItemId: trackId,
        albumMediaItemId: albumId,
        spotifyTrackId: candidateId,
        scrobbleCount: 1,
      },
    ])
    expect(await fixture.select().from(schema.track)).toMatchObject([
      { trackMediaItemId: trackId, albumMediaItemId: albumId, position: 2 },
    ])
    await refreshTrackLinks(username)
    expect(await fixture.select().from(schema.lastfmTrackSource)).toMatchObject(
      [{ trackMediaItemId: trackId, manuallyMatched: false }],
    )
    expect(await fixture.select().from(schema.lastfmScrobble)).toMatchObject([
      scrobble,
    ])
    expect(request).toHaveBeenCalledTimes(2)
  },
)

it('reuses a preidentified Spotify track with only destination diacritics and one second of rounding', async () => {
  const { source, scrobble } = await addScrobbledRecording([
    catalogTrack.album.name,
  ])
  const sourceId = source.trackMediaItemId
  const { albumId, trackId } = await addListedRecording(candidateId)
  const destinationTitle = 'Night Sïgnal: Live'
  await fixture
    .update(schema.mediaItem)
    .set({
      title: destinationTitle,
      metadata: { spotifyArtistCredits: catalogTrack.artists },
    })
    .where(eq(schema.mediaItem.id, trackId))
  await fixture
    .update(schema.track)
    .set({ title: destinationTitle, durationSec: 175 })
    .where(eq(schema.track.trackMediaItemId, trackId))
  await fixture
    .update(schema.libraryTrack)
    .set({
      durationSec: 175,
      spotifyUrl: `https://open.spotify.com/track/${candidateId}`,
      spotifyAlbumId: catalogTrack.album.id,
    })
    .where(eq(schema.libraryTrack.mediaItemId, trackId))
  await fixture
    .update(schema.lastfmScrobble)
    .set({ albumMediaItemId: albumId })
    .where(eq(schema.lastfmScrobble.username, source.username))
  const prior = {
    username: 'fixture-another-listener',
    artistKey: source.artistKey,
    trackKey: source.trackKey,
  }
  await fixture.insert(schema.lastfmScrobble).values({
    ...scrobble,
    ...prior,
    id: 'fixture-target-listen',
    trackName: 'NIGHT  SIGNAL: LIVE',
    listenedAt: new Date('2025-01-01T00:00:00Z'),
    albumName: catalogTrack.album.name,
    albumKey: catalogTrack.album.name.toLowerCase(),
    albumMediaItemId: albumId,
  })
  await fixture
    .insert(schema.lastfmTrackSource)
    .values({ ...prior, trackMediaItemId: trackId })
  await fixture
    .insert(schema.lastfmTrackLink)
    .values({ ...prior, trackMediaItemId: trackId, strategy: 'exact' })
  const rawBefore = await fixture
    .select()
    .from(schema.lastfmScrobble)
    .orderBy(schema.lastfmScrobble.id)

  expect(
    await queueSpotifyTrackSearches({ trackIds: [sourceId] }, userId),
  ).toMatchObject({ queued: 1 })
  await processQueuedJobs()
  const { job } = await getSpotifyTrackSearch(sourceId, userId)
  expect(job).toMatchObject({
    status: 'succeeded',
    acceptedTrackId: trackId,
    matchMethod: 'automatic',
  })
  if (!job) throw new Error('Expected a completed Spotify search')
  expect((await getJob(job.jobId))?.options.matchedExistingSpotifyTrackId).toBe(
    candidateId,
  )
  expect(await getTrackDetail(sourceId)).toBeNull()
  expect(await getTrackDetail(trackId)).toMatchObject({
    title: destinationTitle,
    durationSec: 175,
    scrobbles: 2,
  })
  expect(
    await fixture
      .select()
      .from(schema.lastfmTrackSource)
      .orderBy(schema.lastfmTrackSource.username),
  ).toMatchObject([
    { ...prior, trackMediaItemId: trackId, manuallyMatched: false },
    {
      username: source.username,
      trackMediaItemId: trackId,
      manuallyMatched: false,
    },
  ])
  expect(
    await fixture
      .select()
      .from(schema.lastfmScrobble)
      .orderBy(schema.lastfmScrobble.id),
  ).toEqual(rawBefore)
  expect(await fixture.select().from(schema.track)).toMatchObject([
    { title: destinationTitle, position: 2, trackMediaItemId: trackId },
  ])
  expect(request).toHaveBeenCalledTimes(2)
})

it.each([
  { reason: 'the destination lacks a direct Spotify ID', idless: true },
  {
    reason: 'the album position has a different version',
    positionTitle: 'Night Sïgnal: Remix',
  },
  {
    reason: 'the album position has different punctuation',
    positionTitle: 'Night Sïgnal - Live',
  },
  {
    reason: 'the album position has a different Spotify ID',
    positionSpotifyId: otherCandidateId,
  },
  {
    reason: 'the destination has a conflicting native artist credit',
    artistId: 'anotherartist000000000',
  },
  {
    reason: 'the destination has a different release',
    spotifyAlbumId: otherEdition.album.id,
  },
  { reason: 'the destination differs by two seconds', durationSec: 176 },
  { reason: 'the destination has a conflicting ISRC', isrc: 'AA-FI1-20-00002' },
  { reason: 'the destination title is manually overridden', overridden: true },
])(
  'keeps the saved search unmatched when $reason',
  async ({
    idless,
    destinationTitle = 'Night Sïgnal: Live',
    positionTitle = destinationTitle,
    positionSpotifyId,
    durationSec = 175,
    artistId = catalogArtistId,
    spotifyAlbumId = catalogTrack.album.id,
    isrc,
    overridden,
  }) => {
    const { source } = await addScrobbledRecording(
      [catalogTrack.album.name],
      title,
    )
    const sourceId = source.trackMediaItemId
    const { albumId, trackId } = await addListedRecording(
      idless ? undefined : candidateId,
    )
    await fixture
      .update(schema.mediaItem)
      .set({
        title: idless ? title : destinationTitle,
        metadata: {
          spotifyArtistCredits: [{ id: artistId, name: artistName }],
        },
      })
      .where(eq(schema.mediaItem.id, trackId))
    await fixture
      .update(schema.track)
      .set({ title: positionTitle, durationSec, externalId: positionSpotifyId })
      .where(eq(schema.track.trackMediaItemId, trackId))
    await fixture
      .update(schema.libraryTrack)
      .set({ durationSec, isrc })
      .where(eq(schema.libraryTrack.mediaItemId, trackId))
    await fixture
      .update(schema.album)
      .set({ spotifyUrl: `https://open.spotify.com/album/${spotifyAlbumId}` })
      .where(eq(schema.album.mediaItemId, albumId))
    if (overridden)
      await fixture.insert(schema.mediaOverride).values({
        id: 'fixture-title-override',
        mediaItemId: trackId,
        field: 'title',
        value: destinationTitle,
      })

    expect(
      await queueSpotifyTrackSearches({ trackIds: [sourceId] }, userId),
    ).toMatchObject({ queued: 1 })
    await processQueuedJobs()
    const { job } = await getSpotifyTrackSearch(sourceId, userId)
    expect(job).toMatchObject({
      status: 'succeeded',
      resultCount: 1,
    })
    if (!job) throw new Error('Expected a completed Spotify search')
    expect(job.acceptedTrackId).toBeUndefined()
    expect(
      (await getJob(job.jobId))?.options.matchedExistingSpotifyTrackId,
    ).toBeUndefined()
    expect(await getTrackDetail(sourceId)).toMatchObject({
      spotifyTrackId: null,
      scrobbles: 1,
    })
    expect(await fixture.select().from(schema.lastfmTrackSource)).toMatchObject(
      [{ trackMediaItemId: sourceId, manuallyMatched: false }],
    )
    expect(request).toHaveBeenCalledTimes(2)
  },
)

it('respects the explicit choice to keep a recorded name separate', async () => {
  const { source } = await addScrobbledRecording()
  await fixture
    .update(schema.lastfmTrackSource)
    .set({ manuallyMatched: true })
    .where(
      eq(schema.lastfmTrackSource.trackMediaItemId, source.trackMediaItemId),
    )
  await queueSpotifyTrackSearches(
    { trackIds: [source.trackMediaItemId] },
    userId,
  )
  await processQueuedJobs()

  expect(
    await getSpotifyTrackSearch(source.trackMediaItemId, userId),
  ).toMatchObject({
    job: { status: 'succeeded', resultCount: 1 },
  })
  expect(await memberTracks()).toMatchObject([
    { mediaItemId: source.trackMediaItemId, spotifyTrackId: null },
  ])
})

it('previews and applies a saved exact match offline, and respects newer searches', async () => {
  await fixture
    .update(schema.libraryTrack)
    .set({ durationSec: 144 })
    .where(eq(schema.libraryTrack.mediaItemId, recordingId))
  const job = await queueOne()
  await processQueuedJobs()
  expect(await memberTracks()).toMatchObject([{ spotifyTrackId: null }])
  await fixture
    .update(schema.libraryTrack)
    .set({ durationSec: 174 })
    .where(eq(schema.libraryTrack.mediaItemId, recordingId))
  await fixture
    .update(schema.scrapeJob)
    .set({ options: sql`${schema.scrapeJob.options} - 'trackArtists'` })
    .where(eq(schema.scrapeJob.id, job.id))
  request.mockClear()
  const selection = { trackId: recordingId, jobId: job.id, userId }
  expect(
    await reconcileSavedSpotifyTrackSearch({
      ...selection,
      userId: otherUserId,
    }),
  ).toEqual({
    status: 'stale',
  })
  expect(
    await reconcileSavedSpotifyTrackSearch(selection, { dryRun: true }),
  ).toEqual({
    status: 'matched',
    targetId: recordingId,
  })
  expect(await memberTracks()).toMatchObject([{ spotifyTrackId: null }])
  await queueSpotifyTrackSearches({ trackIds: [recordingId] }, otherUserId)
  expect(await reconcileSavedSpotifyTrackSearch(selection)).toEqual({
    status: 'stale',
  })
  expect(await memberTracks()).toMatchObject([{ spotifyTrackId: null }])
  await fixture
    .delete(schema.scrapeJob)
    .where(eq(schema.scrapeJob.requestedByUserId, otherUserId))
  expect(await reconcileSavedSpotifyTrackSearch(selection)).toEqual({
    status: 'matched',
    targetId: recordingId,
  })
  expect(await reconcileSavedSpotifyTrackSearch(selection)).toEqual({
    status: 'stale',
  })
  expect(await memberTracks()).toMatchObject([{ spotifyTrackId: candidateId }])
  expect(request).not.toHaveBeenCalled()
})

it.each([false, true])(
  'selects the known release or the first Spotify result among equivalent editions (known release = %s)',
  async (knownRelease) => {
    if (knownRelease)
      await fixture
        .update(schema.libraryTrack)
        .set({
          spotifyAlbumId: otherEdition.album.id,
          albumName: 'An older release title',
        })
        .where(eq(schema.libraryTrack.mediaItemId, recordingId))
    mockCandidates(catalogTrack, otherEdition)
    const job = await queueOne()
    await processQueuedJobs()

    expect(await getSpotifyTrackSearch(recordingId, userId)).toMatchObject({
      job: { jobId: job.id, status: 'succeeded', resultCount: 2 },
      candidates: [
        { spotifyTrackId: candidateId },
        { spotifyTrackId: otherCandidateId },
      ],
    })
    expect(await memberTracks()).toMatchObject([
      {
        mediaItemId: recordingId,
        spotifyTrackId: knownRelease ? otherCandidateId : candidateId,
      },
    ])
  },
)

it.each(['library album', 'popularity', 'conflicting library recording'])(
  'selects an edition for an albumless track using %s',
  async (rule) => {
    if (rule === 'library album') {
      await fixture.insert(schema.mediaItem).values({
        id: 'fixture-release',
        slug: 'fixture-release',
        title: otherEdition.album.name,
        mediaType: 'album',
      })
      await fixture.insert(schema.album).values({
        mediaItemId: 'fixture-release',
        spotifyUrl: `https://open.spotify.com/album/${otherEdition.album.id}`,
      })
    }
    if (rule === 'conflicting library recording')
      await addTrack('fixture-conflict', 'A Different Track', candidateId)
    mockCandidates(
      { ...catalogTrack, popularity: rule === 'popularity' ? 10 : 90 },
      { ...otherEdition, popularity: rule === 'popularity' ? 90 : 10 },
    )
    const job = await queueOne()
    await processQueuedJobs()
    expect(await getJob(job.id)).toMatchObject({
      status: 'succeeded',
      options: {
        acceptedTrackId: recordingId,
        acceptedSpotifyTrackId: otherCandidateId,
        matchMethod: 'automatic',
      },
    })
    const [linked] = await fixture
      .select()
      .from(schema.libraryTrack)
      .where(eq(schema.libraryTrack.mediaItemId, recordingId))
    expect(linked).toMatchObject({
      spotifyTrackId: otherCandidateId,
      albumMediaItemId: rule === 'library album' ? 'fixture-release' : null,
    })
    expect(request).toHaveBeenCalledTimes(2)
  },
)

it('prefers the requested title version over a more popular remaster', async () => {
  const { source } = await addScrobbledRecording([], 'Night Signal')
  mockCandidates(
    { ...otherEdition, name: 'Night Signal - 2019 Remaster', popularity: 95 },
    { ...catalogTrack, name: 'Night Signal', popularity: 10 },
  )
  await queueSpotifyTrackSearches(
    { trackIds: [source.trackMediaItemId] },
    userId,
  )
  await processQueuedJobs()
  const { job } = await getSpotifyTrackSearch(source.trackMediaItemId, userId)
  expect(job?.matchMethod).toBe('automatic')
  expect(await memberTracks()).toMatchObject([{ spotifyTrackId: candidateId }])
})

it('skips a recording that gains a Spotify ID while queued', async () => {
  const job = await queueOne()
  await fixture
    .update(schema.libraryTrack)
    .set({ spotifyTrackId: candidateId })
    .where(eq(schema.libraryTrack.mediaItemId, recordingId))
  await processQueuedJobs()
  expect(await getJob(job.id)).toMatchObject({
    status: 'succeeded',
    summary: { headline: expect.stringMatching(/^Search skipped/) },
  })
  expect(
    (await listSpotifyTrackSearchStatuses({ trackIds: [recordingId] }, userId))
      .items,
  ).toMatchObject([
    {
      trackId: recordingId,
      job: { status: 'succeeded', resultCount: null },
      lastAttemptAt: null,
      lastSuccessfulAt: null,
    },
  ])
  expect(request).not.toHaveBeenCalled()
})

it.each([
  ['lastfm', '02 - Night Signal (Radio Edit)', 'Night Signal (Radio Edit)'],
  ['lastfm', '99 Red Balloons', '99 Red Balloons'],
  ['lastfm', '1979 - Radio Edit', '1979 - Radio Edit'],
  ['album', '02 - Night Signal (Radio Edit)', '02 - Night Signal (Radio Edit)'],
])(
  'uses the conservative numbered-title query for %s recording %s',
  async (sourceLabel, storedTitle, searchedTitle) => {
    await fixture
      .update(schema.mediaItem)
      .set({ title: storedTitle, sourceLabel })
      .where(eq(schema.mediaItem.id, recordingId))
    const job = await queueOne()
    expect(job.options.trackTitle).toBe(storedTitle)
    await processQueuedJobs()

    const url = new URL(String(request.mock.calls[1]?.[0]))
    expect(url.searchParams.get('q')).toBe(
      `track:"${searchedTitle}" artist:"${artistName}"`,
    )
    expect(await getSpotifyTrackSearch(recordingId, userId)).toMatchObject({
      job: { jobId: job.id, status: 'succeeded', resultCount: 1 },
      candidates: [{ spotifyTrackId: candidateId }],
    })
    expect(await memberTracks()).toMatchObject([
      { mediaItemId: recordingId, spotifyTrackId: null },
    ])
  },
)

it('records a real zero-result search as a successful attempt', async () => {
  const job = await queueOne()
  request.mockImplementationOnce(async () => Response.json(spotifyTokenFixture))
  request.mockImplementationOnce(async () =>
    Response.json({ tracks: { items: [], offset: 0 } }),
  )
  await processQueuedJobs()
  expect(await getSpotifyTrackSearch(recordingId, userId)).toMatchObject({
    job: { jobId: job.id, status: 'succeeded', resultCount: 0 },
    candidates: [],
  })
  expect(await memberTracks()).toMatchObject([
    { mediaItemId: recordingId, spotifyTrackId: null },
  ])
  expect(
    (await listSpotifyTrackSearchStatuses({ trackIds: [recordingId] }, userId))
      .items,
  ).toMatchObject([
    {
      trackId: recordingId,
      lastAttemptAt: expect.any(String),
      lastSuccessfulAt: expect.any(String),
    },
  ])
  expect(request).toHaveBeenCalledTimes(2)
})

it.each([
  { is_playable: false },
  { restrictions: { reason: 'market' } },
  { restrictions: { reason: 'future-restriction' } },
])(
  'leaves an explicitly unavailable exact catalog track unlinked (%j)',
  async (availability) => {
    mockCandidates({ ...catalogTrack, ...availability })
    const job = await queueOne()
    await processQueuedJobs()

    expect(await getSpotifyTrackSearch(recordingId, userId)).toMatchObject({
      job: { jobId: job.id, status: 'succeeded', resultCount: 0 },
      candidates: [],
    })
    expect(await memberTracks()).toMatchObject([
      { mediaItemId: recordingId, spotifyTrackId: null },
    ])
  },
)

it('keeps older queued custom searches review-only and retryable', async () => {
  const { default: app } = await import('@/app')
  const post = (trackIds: string[], query: string) =>
    app.request('/api/v1/spotify/tracks/search', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: 'session=fixture',
        origin: 'http://localhost:3000',
      },
      body: JSON.stringify({ trackIds, query }),
    })
  const text = 'Signal Example Artist'
  expect((await post([recordingId], '  ')).status).toBe(422)
  expect((await post([recordingId, 'another-track'], text)).status).toBe(422)
  const queued = await post([recordingId], '  ' + text + '  ')
  expect(queued.status).toBe(200)
  const { job } = await getSpotifyTrackSearch(recordingId, userId)
  if (!job) throw new Error('Expected an interactive track search')
  await bulkCancelJobs({ jobIds: [job.jobId], confirmRunning: false }, userId)
  const retry = await retryJob(job.jobId, userId, false)
  mockCandidates(catalogTrack, otherEdition)
  await processQueuedJobs()
  expect(
    new URL(String(request.mock.calls[1]?.[0])).searchParams.get('q'),
  ).toBe(text)
  const search = await getSpotifyTrackSearch(recordingId, userId)
  expect(search).toMatchObject({
    query: text,
    job: { jobId: retry.id, status: 'succeeded', resultCount: 2 },
  })
  expect(search.job?.acceptedTrackId).toBeUndefined()
  const outsideId = search.candidates.find(
    (candidate) => candidate.spotifyTrackId === otherCandidateId,
  )?.catalogMediaItemId
  if (!outsideId) throw new Error('Expected outside catalog candidate')
  expect(
    await reconcileSavedSpotifyTrackSearch({
      trackId: recordingId,
      jobId: retry.id,
      userId,
    }),
  ).toEqual({ status: 'stale' })
  expect(
    await acceptSpotifyTrackSearch({
      trackId: recordingId,
      jobId: retry.id,
      spotifyTrackId: otherCandidateId,
      userId,
    }),
  ).toEqual({ targetId: recordingId })
  expect(await memberTracks()).toMatchObject([
    { spotifyTrackId: otherCandidateId },
  ])
  expect(await resolveCatalogMediaId(fixture, outsideId)).toBe(recordingId)
  const [change] = await fixture
    .select()
    .from(schema.libraryChange)
    .orderBy(sql`${schema.libraryChange.createdAt} desc`)
    .limit(1)
  if (!change) throw new Error('Expected a change for the match')
  await undoLibraryChange(change.id)
  expect(await resolveCatalogMediaId(fixture, outsideId)).toBe(outsideId)
  expect(await memberTracks()).toMatchObject([{ spotifyTrackId: null }])
  await redoLibraryChange(change.id)
  expect(await resolveCatalogMediaId(fixture, outsideId)).toBe(recordingId)
  expect(request).toHaveBeenCalledTimes(2)
})

it('returns manual matches in one request and keeps direct and legacy results readable', async () => {
  const { default: app } = await import('@/app')
  const path = `/api/v1/spotify/tracks/search/${recordingId}`
  const post = (body: object, suffix = '', authenticated = true) =>
    app.request(path + suffix, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'http://localhost:3000',
        ...(authenticated ? { cookie: 'session=fixture' } : {}),
      },
      body: JSON.stringify(body),
    })
  market = undefined
  expect((await post({ query: 'Search terms' }, '', false)).status).toBe(401)
  expect((await post({ query: ' ' })).status).toBe(422)
  expect((await post({ query: 'Search terms' })).status).toBe(422)
  expect(request).not.toHaveBeenCalled()

  mockCandidates(catalogTrack)
  const response = await post({ query: '  Search terms  ', market: 'AU' })
  expect(response.status).toBe(200)
  const direct = z
    .object({ data: SpotifyInteractiveTrackSearchResultSchema })
    .parse(await response.json()).data
  expect(direct).toMatchObject({
    query: 'Search terms',
    candidates: [{ spotifyTrackId: candidateId, inLibrary: false }],
  })
  expect(await memberTracks()).toMatchObject([{ spotifyTrackId: null }])
  expect(await fixture.select().from(schema.scrapeJob)).toHaveLength(0)
  expect(await getSpotifyTrackSearch(recordingId, userId)).toMatchObject({
    job: null,
    interactiveResults: [direct],
  })
  expect(
    (await getSpotifyTrackSearch(recordingId, otherUserId)).interactiveResults,
  ).toEqual([])
  const { listNeedsMatch } = await import('@/services/match-review')
  const pending = (owner: string) =>
    listNeedsMatch(
      { kind: 'track', provider: 'spotify', page: 1, size: 100 },
      owner,
    )
  expect((await pending(userId)).items).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        id: recordingId,
        jobId: null,
        candidateCount: 1,
        reason: 'not-linked',
      }),
    ]),
  )
  expect(
    (await pending(otherUserId)).items.some((row) => row.id === recordingId),
  ).toBe(false)
  const requested = { trackIds: [recordingId] }
  expect(await listSpotifyTrackSearchStatuses(requested, userId)).toEqual({
    items: [
      {
        trackId: recordingId,
        job: null,
        lastAttemptAt: direct.searchedAt,
        lastSuccessfulAt: direct.searchedAt,
        interactive: { status: 'succeeded', resultCount: 1 },
      },
    ],
  })
  expect(await listSpotifyTrackSearchStatuses(requested, otherUserId)).toEqual({
    items: [
      {
        trackId: recordingId,
        job: null,
        lastAttemptAt: null,
        lastSuccessfulAt: null,
      },
    ],
  })
  const freshness: SpotifyTrackSearchFreshness = [
    { provider: 'spotify', mode: 'never' },
  ]
  const never = TrackMatchDiagnosticsQuerySchema.parse({
    view: 'spotify-search-metadata',
    playability: 'unavailable',
    freshness,
  })
  expect((await listTrackMatchDiagnostics(never, userId)).items).toEqual([])
  expect(
    (await listTrackMatchDiagnostics(never, otherUserId)).items.map(
      ({ id }) => id,
    ),
  ).toEqual([recordingId])
  expect(
    await queueSpotifyTrackSearches(
      { ...requested, freshness, market: 'AU' },
      userId,
    ),
  ).toMatchObject({
    queued: 0,
    skipped: 1,
  })
  const anotherTrackId = 'unsearched-recording'
  await addTrack(anotherTrackId, 'A recording')
  const sorted = await listTrackMatchDiagnostics(
    TrackMatchDiagnosticsQuerySchema.parse({
      view: 'spotify-search-metadata',
      sortBy: 'spotifyLastSearch',
      direction: 'desc',
      playability: 'unavailable',
    }),
    userId,
  )
  expect(sorted.items.map(({ id }) => id)).toEqual([
    recordingId,
    anotherTrackId,
  ])

  const catalogId = direct.candidates[0]?.catalogMediaItemId
  if (!catalogId) throw new Error('Expected a navigable catalog result')
  await promoteCatalogMedia(catalogId, userId)
  expect(
    (await getSpotifyTrackSearch(recordingId, userId)).interactiveResults,
  ).toMatchObject([
    { candidates: [{ catalogMediaItemId: catalogId, inLibrary: true }] },
  ])
  await queueSpotifyTrackSearches(
    { trackIds: [recordingId], query: 'Older API search', market: 'AU' },
    userId,
  )
  await fixture
    .update(schema.providerRequestState)
    .set({ nextAllowedAt: new Date(0) })
  request.mockResolvedValueOnce(
    Response.json({ tracks: { items: [otherEdition], offset: 0 } }),
  )
  await processQueuedJobs()
  expect(await getSpotifyTrackSearch(recordingId, userId)).toMatchObject({
    query: 'Older API search',
    candidates: [
      { spotifyTrackId: otherCandidateId, declineReasons: expect.any(Array) },
    ],
    interactiveResults: [{ query: 'Search terms' }],
  })

  const outbound = request.mock.calls.length
  expect(
    (
      await post(
        { searchId: direct.searchId, spotifyTrackId: otherCandidateId },
        '/accept',
      )
    ).status,
  ).toBe(404)
  expect(await decisions()).toEqual([])
  expect(
    (
      await post(
        { searchId: direct.searchId, spotifyTrackId: candidateId },
        '/accept',
      )
    ).status,
  ).toBe(200)
  expect(await decisions()).toMatchObject([
    {
      subjectKind: 'track',
      subjectId: recordingId,
      subjectIdentity: { title, credits: [artistName] },
      provider: 'spotify',
      step: 'track-search',
      action: 'choose-candidate',
      origin: 'search',
      chosenReferenceType: 'track',
      chosenExternalId: candidateId,
      jobId: null,
      candidates: [listedCandidate(1)],
      details: {
        searchId: direct.searchId,
        libraryChangeId: await latestChangeId(),
      },
      decidedByUserId: userId,
    },
  ])
  expect(request).toHaveBeenCalledTimes(outbound)
})

it('automatically matches one corroborated interactive result and remembers Undo', async () => {
  const { source } = await addScrobbledRecording([catalogTrack.album.name])
  const trackId = source.trackMediaItemId
  const { default: app } = await import('@/app')
  const search = () =>
    app.request(`/api/v1/spotify/tracks/search/${trackId}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'http://localhost:3000',
        cookie: 'session=fixture',
      },
      body: JSON.stringify({
        query: `${title} ${artistName}`,
        intent: 'match',
      }),
    })

  const response = await search()
  expect(response.status).toBe(200)
  const { data: result } = z
    .object({ data: SpotifyInteractiveTrackSearchResultSchema })
    .parse(await response.json())
  expect(result).toMatchObject({
    acceptedTrackId: expect.any(String),
    automaticChangeId: expect.any(String),
  })
  const targetId = result.acceptedTrackId
  if (!targetId) throw new Error('Expected the retained Spotify recording')
  expect(targetId).not.toBe(trackId)
  expect(await memberTracks()).toMatchObject([
    { mediaItemId: targetId, spotifyTrackId: candidateId, scrobbleCount: 1 },
  ])
  expect(await getTrackDetail(targetId)).toMatchObject({
    spotifyMatch: 'spotify-search',
  })
  expect(await fixture.select().from(schema.scrapeJob)).toHaveLength(0)
  expect(request).toHaveBeenCalledTimes(2)
  const [change] = await fixture.select().from(schema.libraryChange)
  expect(change).toMatchObject({
    id: result.automaticChangeId,
    actor: 'automatic',
    rule: 'spotify-search',
  })
  expect(await getSpotifyTrackSearch(targetId, userId)).toMatchObject({
    interactiveResults: [
      {
        searchId: result.searchId,
        acceptedTrackId: targetId,
        automaticChangeId: change?.id,
      },
    ],
  })
  if (!change) throw new Error('Expected an undoable automatic match')
  await undoLibraryChange(change.id)
  expect(await memberTracks()).toMatchObject([
    { mediaItemId: trackId, spotifyTrackId: null, scrobbleCount: 1 },
  ])
  expect(
    (await getMediaSourceSnapshot(trackId, 'spotify', result.searchId))
      .normalizedData,
  ).not.toHaveProperty('automaticChangeId')
  await redoLibraryChange(change.id)
  expect(await memberTracks()).toMatchObject([
    { mediaItemId: targetId, spotifyTrackId: candidateId, scrobbleCount: 1 },
  ])
  expect(
    (await getMediaSourceSnapshot(targetId, 'spotify', result.searchId))
      .normalizedData,
  ).toMatchObject({ automaticChangeId: change.id })
  await undoLibraryChange(change.id)
  const repeated = await search()
  expect(repeated.status).toBe(200)
  expect(await repeated.json()).toMatchObject({
    data: { candidates: [{ spotifyTrackId: candidateId }] },
  })
  expect(await memberTracks()).toMatchObject([{ spotifyTrackId: null }])
  expect(await fixture.select().from(schema.libraryChange)).toHaveLength(1)
  expect(request).toHaveBeenCalledTimes(3)
})

it.each([
  {
    reason: 'edited query even with a match intent',
    query: 'A different search',
    albums: [catalogTrack.album.name],
    candidates: [catalogTrack],
  },
  {
    reason: 'compatible title and artists without corroboration',
    albums: [],
    candidates: [catalogTrack],
  },
  {
    reason: 'several compatible results',
    albums: [catalogTrack.album.name],
    candidates: [catalogTrack, otherEdition],
  },
  {
    reason: 'an unrequested remaster for the observed release',
    albums: [catalogTrack.album.name],
    candidates: [{ ...catalogTrack, name: `${title} - 2025 Remaster` }],
  },
])(
  'retains an interactive choice for $reason',
  async ({ query, albums, candidates }) => {
    const { source } = await addScrobbledRecording(albums)
    mockCandidates(...candidates)
    const result = await searchSpotifyTrackInRequest(
      source.trackMediaItemId,
      { query: query ?? `${title} ${artistName}`, intent: 'match' },
      userId,
    )
    expect(result.acceptedTrackId).toBeUndefined()
    expect(result.candidates).toHaveLength(candidates.length)
    expect(await memberTracks()).toMatchObject([{ spotifyTrackId: null }])
    expect(await fixture.select().from(schema.libraryChange)).toHaveLength(0)
    expect(request).toHaveBeenCalledTimes(2)
  },
)

it.each([
  { method: 'mbid-redirect', exact: true, truncated: false },
  { method: 'name', exact: false, truncated: false },
  { method: 'mbid', exact: true, truncated: true },
] satisfies {
  method: 'mbid-redirect' | 'mbid' | 'name'
  exact: boolean
  truncated: boolean
}[])(
  'uses $method MusicBrainz evidence with truncated=$truncated in an interactive search',
  async ({ method, exact, truncated }) => {
    const { source } = await addScrobbledRecording()
    const trackId = source.trackMediaItemId
    const mbid = '4427fcbe-4645-4c03-b16d-cfdf4b4d58d2'
    if (exact) {
      await fixture.update(schema.lastfmScrobble).set({ trackMbid: mbid })
    }
    lookupMusicBrainz.mockImplementation(async (inputs) => ({
      status: 'ok',
      exportName: 'fixture-export',
      elapsedMs: 1,
      results: inputs.map(({ key }) => ({
        key,
        outcome: 'matched',
        truncated,
        recordings: [
          {
            mbid:
              method === 'mbid-redirect'
                ? '6f202cae-a32b-474e-b022-56e0c1ba23d6'
                : mbid,
            method,
            lengthMs: 174000,
            spotifyTrackIds: [candidateId],
            isrcs: [],
            tidalTrackIds: [],
          },
        ],
      })),
    }))
    const result = await searchSpotifyTrackInRequest(
      trackId,
      { query: `${title} ${artistName}`, intent: 'match' },
      userId,
    )
    expect(result.musicBrainzEvidence).toMatchObject({
      exportName: 'fixture-export',
      status: truncated ? 'incomplete' : exact ? 'confirmed' : 'name',
    })
    expect(Boolean(result.acceptedTrackId)).toBe(exact && !truncated)
    const snapshotId = result.musicBrainzEvidence?.snapshotId
    if (!snapshotId) throw new Error('Expected retained MusicBrainz evidence')
    expect(
      await fixture.query.providerSnapshot.findFirst({
        where: eq(schema.providerSnapshot.id, snapshotId),
      }),
    ).toMatchObject({
      provider: 'musicbrainz',
      mediaItemId: result.acceptedTrackId ?? trackId,
      payload: { result: { status: 'ok' } },
    })
  },
)

it('offers the MusicBrainz-identified Spotify track when the title search misses it', async () => {
  const { source } = await addScrobbledRecording()
  const trackId = source.trackMediaItemId
  const mbid = '4427fcbe-4645-4c03-b16d-cfdf4b4d58d2'
  await fixture.insert(schema.providerReference).values({
    id: 'fixture-musicbrainz',
    mediaItemId: trackId,
    provider: 'musicbrainz',
    referenceType: 'recording',
    externalId: mbid,
  })
  lookupMusicBrainz.mockImplementation(async (inputs) => ({
    status: 'ok',
    exportName: 'fixture-export',
    elapsedMs: 1,
    results: inputs.map(({ key }) => ({
      key,
      outcome: 'matched',
      truncated: false,
      recordings: [
        {
          mbid,
          method: 'mbid',
          lengthMs: 174000,
          spotifyTrackIds: [candidateId],
          isrcs: [],
          tidalTrackIds: [],
        },
      ],
    })),
  }))
  const textMatches = Array.from({ length: 10 }, (_, index) => ({
    ...otherEdition,
    id: `catalogtrack${String(index + 1).padStart(10, '0')}`,
  }))
  request.mockImplementation(async (input) => {
    const url = new URL(String(input))
    if (url.hostname === 'accounts.spotify.com')
      return Response.json(spotifyTokenFixture)
    if (url.pathname === '/v1/search')
      return Response.json({ tracks: { offset: 0, items: textMatches } })
    if (url.pathname === `/v1/tracks/${candidateId}`)
      return Response.json(catalogTrack)
    throw new Error('Unexpected offline provider request')
  })
  const query = `${title} ${artistName}`
  const result = await searchSpotifyTrackInRequest(
    trackId,
    { query, intent: 'match' },
    userId,
  )
  expect(result).toMatchObject({
    query,
    exactSpotifySnapshotId: expect.any(String),
    candidates: [
      { spotifyTrackId: candidateId },
      ...textMatches.map(({ id }) => ({ spotifyTrackId: id })),
    ],
  })
  expect(result.acceptedTrackId).toBeUndefined()
  expect(
    (await getSpotifyTrackSearch(trackId, userId)).interactiveResults?.[0],
  ).toMatchObject({
    candidates: [
      { spotifyTrackId: candidateId, catalogMediaItemId: expect.any(String) },
      ...textMatches.map(({ id }) => ({
        spotifyTrackId: id,
        catalogMediaItemId: expect.any(String),
      })),
    ],
  })
  expect(
    await listSpotifyTrackSearchStatuses({ trackIds: [trackId] }, userId),
  ).toMatchObject({
    items: [{ interactive: { status: 'succeeded', resultCount: 11 } }],
  })
})

it('keeps a corroborated recording in review when the owner kept the pair separate', async () => {
  const { source } = await addScrobbledRecording([catalogTrack.album.name])
  const trackId = source.trackMediaItemId
  const query = `${title} ${artistName}`
  const review = await searchSpotifyTrackInRequest(trackId, { query }, userId)
  const catalogId = review.candidates[0]?.catalogMediaItemId
  if (!catalogId) throw new Error('Expected an outside Spotify recording')
  const [lowId, highId] = [trackId, catalogId].sort()
  if (!lowId || !highId) throw new Error('Expected a recording pair')
  await fixture.insert(schema.libraryKeepSeparate).values({
    kind: 'track',
    lowId,
    highId,
  })
  const result = await searchSpotifyTrackInRequest(
    trackId,
    { query, intent: 'match' },
    userId,
  )
  expect(result.acceptedTrackId).toBeUndefined()
  expect(result.candidates).toMatchObject([{ catalogMediaItemId: catalogId }])
  expect(await memberTracks()).toMatchObject([{ spotifyTrackId: null }])
  expect(request).toHaveBeenCalledTimes(3)
})

it('keeps a corroborated album recording in review when it would be matched in place', async () => {
  const { trackId } = await addListedRecording()
  const result = await searchSpotifyTrackInRequest(
    trackId,
    { query: `${title} ${artistName}`, intent: 'match' },
    userId,
  )
  expect(result.acceptedTrackId).toBeUndefined()
  expect(result.candidates).toMatchObject([{ spotifyTrackId: candidateId }])
  expect(await fixture.select().from(schema.libraryChange)).toHaveLength(0)
  expect(request).toHaveBeenCalledTimes(2)
})

it('leaves an interactive candidate in review when a stored identifier changes during the search', async () => {
  const { source } = await addScrobbledRecording([catalogTrack.album.name])
  const trackId = source.trackMediaItemId
  request.mockImplementationOnce(async () => Response.json(spotifyTokenFixture))
  request.mockImplementationOnce(async () => {
    await fixture
      .update(schema.libraryTrack)
      .set({ isrc: 'AA-FI1-20-00002' })
      .where(eq(schema.libraryTrack.mediaItemId, trackId))
    return Response.json(searchBody)
  })
  const result = await searchSpotifyTrackInRequest(
    trackId,
    { query: `${title} ${artistName}`, intent: 'match' },
    userId,
  )
  expect(result.acceptedTrackId).toBeUndefined()
  expect(result.candidates).toMatchObject([{ spotifyTrackId: candidateId }])
  expect(await memberTracks()).toMatchObject([{ spotifyTrackId: null }])
  expect(request).toHaveBeenCalledTimes(2)
})

it('shares Spotify cooldown between direct searches and keeps the last result', async () => {
  const { default: app } = await import('@/app')
  const post = (query: string) =>
    app.request(`/api/v1/spotify/tracks/search/${recordingId}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: 'session=fixture',
        origin: 'http://localhost:3000',
      },
      body: JSON.stringify({ query }),
    })
  mockCandidates()
  const direct = await searchSpotifyTrackInRequest(
    recordingId,
    { query: 'Earlier search' },
    userId,
  )
  expect(direct.candidates).toEqual([])
  request.mockImplementationOnce(async () =>
    Response.json({}, { status: 429, headers: { 'retry-after': '60' } }),
  )
  expect((await post('Limited search')).status).toBe(429)
  expect(request).toHaveBeenCalledTimes(3)
  expect((await post('Search during cooldown')).status).toBe(429)
  expect(request).toHaveBeenCalledTimes(3)
  expect(
    (await getSpotifyTrackSearch(recordingId, userId)).interactiveResults,
  ).toEqual([direct])
  const history = await listMediaSourceSnapshots(recordingId, 'spotify', {
    page: 1,
    size: 20,
  })
  const failureId = history.items[0]?.id
  if (!failureId) throw new Error('Expected a retained Spotify response')
  const failed = await getMediaSourceSnapshot(recordingId, 'spotify', failureId)
  expect(failed).toMatchObject({
    data: { response: { status: 429 } },
  })
  expect(failed.normalizedData).not.toHaveProperty('candidates')
  expect(
    await listSpotifyTrackSearchStatuses({ trackIds: [recordingId] }, userId),
  ).toEqual({
    items: [
      {
        trackId: recordingId,
        job: null,
        lastAttemptAt: failed.createdAt,
        lastSuccessfulAt: direct.searchedAt,
        interactive: { status: 'failed', resultCount: null },
      },
    ],
  })
  const byFailure = TrackMatchDiagnosticsQuerySchema.parse({
    view: 'spotify-search-metadata',
    freshness: [{ provider: 'spotify', mode: 'failed' }],
  })
  expect(
    (await listTrackMatchDiagnostics(byFailure, userId)).items.map(
      ({ id }) => id,
    ),
  ).toEqual([recordingId])
  expect(
    (await listTrackMatchDiagnostics(byFailure, otherUserId)).items,
  ).toEqual([])
  expect(await fixture.select().from(schema.scrapeJob)).toHaveLength(0)
})

it('keeps interactive responses with the retained recording and restores them on undo', async () => {
  const { source } = await addScrobbledRecording()
  const trackId = source.trackMediaItemId
  mockCandidates(otherEdition)
  const earlier = await searchSpotifyTrackInRequest(
    trackId,
    { query: 'Earlier search' },
    userId,
  )
  request.mockImplementationOnce(async () => Response.json(searchBody))
  const direct = await searchSpotifyTrackInRequest(
    trackId,
    { query: 'Current search' },
    userId,
  )
  const accept = {
    trackId,
    searchId: direct.searchId,
    spotifyTrackId: candidateId,
    userId,
  }
  await expect(
    acceptSpotifyTrackSearch({ ...accept, userId: otherUserId }),
  ).rejects.toMatchObject({ response: { statusCode: 404 } })
  const { targetId } = await acceptSpotifyTrackSearch(accept)
  expect(targetId).not.toBe(trackId)
  expect(await acceptSpotifyTrackSearch(accept)).toEqual({ targetId })
  expect(
    await getMediaSourceSnapshot(targetId, 'spotify', direct.searchId),
  ).toMatchObject({
    data: { response: { status: 200 } },
    normalizedData: { acceptedTrackId: targetId },
  })
  expect(
    await getMediaSourceSnapshot(targetId, 'spotify', earlier.searchId),
  ).toMatchObject({
    normalizedData: { query: 'Earlier search' },
  })
  const [change] = await fixture
    .select()
    .from(schema.libraryChange)
    .orderBy(sql`${schema.libraryChange.createdAt} desc`)
    .limit(1)
  if (!change) throw new Error('Expected an undoable match')
  await undoLibraryChange(change.id)
  expect(
    (await getSpotifyTrackSearch(trackId, userId)).interactiveResults,
  ).toMatchObject([
    { searchId: direct.searchId },
    { searchId: earlier.searchId },
  ])
  expect(
    (await getMediaSourceSnapshot(trackId, 'spotify', direct.searchId))
      .normalizedData,
  ).not.toHaveProperty('acceptedTrackId')
  await redoLibraryChange(change.id)
  expect(
    await getMediaSourceSnapshot(targetId, 'spotify', direct.searchId),
  ).toMatchObject({
    normalizedData: { acceptedTrackId: targetId },
  })
  expect(await fixture.select().from(schema.scrapeJob)).toHaveLength(0)
  expect(request).toHaveBeenCalledTimes(3)
})

it('accepts an explicit market over the API when only app credentials are configured', async () => {
  market = undefined
  const { default: app } = await import('@/app')
  const queue = (market?: string) =>
    app.request('/api/v1/spotify/tracks/search', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: 'session=fixture',
        origin: 'http://localhost:3000',
      },
      body: JSON.stringify({ trackIds: [recordingId], market }),
    })

  const missing = await queue()
  expect(missing.status).toBe(422)
  expect(await missing.json()).toMatchObject({
    message: expect.stringContaining('Set Spotify Market in Providers'),
  })
  expect((await queue('au')).status).toBe(422)
  expect(await fixture.select().from(schema.scrapeJob)).toHaveLength(0)
  expect(request).not.toHaveBeenCalled()

  const queued = await queue('AU')
  expect(queued.status).toBe(200)
  expect(await queued.json()).toMatchObject({ data: { queued: 1 } })
  const [job] = (await listJobs({ mediaType: 'track' })).items
  if (!job) throw new Error('Expected a queued Spotify track search')
  expect(job.options.market).toBe('AU')
  await bulkCancelJobs({ jobIds: [job.id], confirmRunning: false }, userId)
  const retried = await retryJob(job.id, userId, false)
  expect(retried.options.market).toBe('AU')
  expect(request).not.toHaveBeenCalled()

  await processQueuedJobs()
  expect(request).toHaveBeenCalledTimes(2)
  expect(
    new URL(String(request.mock.calls[1]?.[0])).searchParams.get('market'),
  ).toBe('AU')
  expect(await getSpotifyTrackSearch(recordingId, userId)).toMatchObject({
    job: { jobId: retried.id, status: 'succeeded', matchMethod: 'automatic' },
  })
  expect(await fixture.select().from(schema.providerSecret)).toMatchObject([
    { provider: 'spotify-client-credentials', key: 'token' },
  ])
})

it('keeps the configured market ahead of the requested fallback', async () => {
  await queueSpotifyTrackSearches(
    { trackIds: [recordingId], market: 'NZ' },
    userId,
  )
  await processQueuedJobs()
  expect(request).toHaveBeenCalledTimes(2)
  expect(
    new URL(String(request.mock.calls[1]?.[0])).searchParams.get('market'),
  ).toBe('AU')
})

it('keeps the connected account ahead of the requested fallback market', async () => {
  market = undefined
  await connectFixtureSpotifyAccount()
  await queueSpotifyTrackSearches(
    { trackIds: [recordingId], market: 'NZ' },
    userId,
  )
  await processQueuedJobs()
  expect(request).toHaveBeenCalledTimes(1)
  const [input, init] = request.mock.calls[0] ?? []
  expect(new URL(String(input)).searchParams.get('market')).toBeNull()
  expect(new Headers(init?.headers).get('authorization')).toBe(
    'Bearer fixture-owner-token',
  )
})

it.each([undefined, 'AU'])(
  'asks for missing credentials before a search with market %s',
  async (requestedMarket) => {
    market = undefined
    clientSecret = undefined
    await expect(
      queueSpotifyTrackSearches(
        { trackIds: [recordingId], market: requestedMarket },
        userId,
      ),
    ).rejects.toMatchObject({
      response: {
        statusCode: 422,
        message: expect.stringContaining('Configure Spotify Client ID'),
      },
    })
    expect(await fixture.select().from(schema.scrapeJob)).toHaveLength(0)
    expect(request).not.toHaveBeenCalled()
  },
)

it.each([undefined, 'AU'])(
  'uses a connected Spotify account with market %s when client credentials are unavailable',
  async (configuredMarket) => {
    market = configuredMarket
    clientSecret = undefined
    await expect(
      queueSpotifyTrackSearches({ trackIds: [recordingId] }, userId),
    ).rejects.toMatchObject({
      response: {
        statusCode: 422,
        message: expect.stringContaining('Configure Spotify Client ID'),
      },
    })
    expect(await fixture.select().from(schema.scrapeJob)).toHaveLength(0)
    expect(request).not.toHaveBeenCalled()

    await connectFixtureSpotifyAccount()
    const job = await queueOne()
    expect(request).not.toHaveBeenCalled()
    await processQueuedJobs()

    expect(request).toHaveBeenCalledTimes(1)
    const [input, init] = request.mock.calls[0] ?? []
    expect(new URL(String(input)).searchParams.get('market')).toBe(
      configuredMarket ?? null,
    )
    expect(new Headers(init?.headers).get('authorization')).toBe(
      'Bearer fixture-owner-token',
    )
    expect(await getSpotifyTrackSearch(recordingId, userId)).toMatchObject({
      job: { jobId: job.id, status: 'succeeded', resultCount: 1 },
    })
  },
)

it.each(['cancelled', 'covered'])(
  'honours a search becoming %s while the provider request is in flight',
  async (change) => {
    const job = await queueOne([{ provider: 'spotify', mode: 'never' }])
    let finishSearch: (response: Response) => void = () => {
      throw new Error('Search has not started')
    }
    const response = new Promise<Response>((resolve) => {
      finishSearch = resolve
    })
    let startSearch: () => void = () => {}
    const searching = new Promise<void>((resolve) => {
      startSearch = resolve
    })
    request.mockImplementationOnce(async () =>
      Response.json(spotifyTokenFixture),
    )
    request.mockImplementationOnce(async () => {
      startSearch()
      return response
    })
    const processing = processQueuedJobs()
    await Promise.race([
      searching,
      processing.then(() => {
        throw new Error('The job finished before the search request')
      }),
    ])
    try {
      if (change === 'cancelled')
        await bulkCancelJobs({ jobIds: [job.id], confirmRunning: true }, userId)
      else
        await fixture
          .update(schema.libraryTrack)
          .set({ spotifyTrackId: otherCandidateId })
          .where(eq(schema.libraryTrack.mediaItemId, recordingId))
    } finally {
      finishSearch(Response.json(searchBody))
      await processing
    }
    const search = await getSpotifyTrackSearch(recordingId, userId)
    expect(search.job?.acceptedTrackId).toBeUndefined()
    if (change === 'cancelled') {
      expect(search).toMatchObject({
        job: { jobId: job.id, status: 'cancelled', resultCount: null },
        candidates: [],
      })
      expect((await retryJob(job.id, userId, false)).status).toBe('queued')
    } else {
      expect(search).toMatchObject({
        job: { jobId: job.id, status: 'succeeded', resultCount: 1 },
        candidates: [{ spotifyTrackId: candidateId }],
      })
    }
    expect(await memberTracks()).toMatchObject([
      {
        mediaItemId: recordingId,
        spotifyTrackId: change === 'covered' ? otherCandidateId : null,
      },
    ])
    expect(
      await fixture.select().from(schema.providerRequestState),
    ).toMatchObject([{ failureCount: 0 }])
  },
)

it('keeps Spotify cooldowns and retries a cancelled search only once', async () => {
  market = undefined
  await queueSpotifyTrackSearches(
    { trackIds: [recordingId], market: 'AU' },
    userId,
  )
  const [original] = (await listJobs({ mediaType: 'track' })).items
  if (!original) throw new Error('Expected a queued Spotify track search')
  await bulkCancelJobs({ jobIds: [original.id], confirmRunning: false }, userId)
  const retried = await retryJob(original.id, userId, false)
  expect(retried.id).not.toBe(original.id)
  expect((await retryJob(original.id, userId, false)).id).toBe(retried.id)

  request.mockImplementationOnce(async () => Response.json(spotifyTokenFixture))
  request.mockImplementationOnce(async () =>
    Response.json(
      { error: { status: 429, message: 'Synthetic rate limit' } },
      { status: 429, headers: { 'Retry-After': '600' } },
    ),
  )
  await processQueuedJobs()
  expect(await getJob(retried.id)).toMatchObject({ status: 'failed' })
  await expect(retryJob(retried.id, userId, false)).rejects.toMatchObject({
    response: { statusCode: 429 },
  })
  expect(request).toHaveBeenCalledTimes(2)
})

it('validates and authenticates searches and status through the Spotify API', async () => {
  const { default: app } = await import('@/app')
  const path = '/api/v1/spotify/tracks/search'
  const headers = {
    'content-type': 'application/json',
    cookie: 'session=fixture',
    origin: 'http://localhost:3000',
  }
  const post = (suffix: string, body: unknown, origin = headers.origin) =>
    app.request(`${path}${suffix}`, {
      method: 'POST',
      headers: { ...headers, origin },
      body: JSON.stringify(body),
    })
  expect((await app.request(`${path}/${recordingId}`)).status).toBe(401)
  expect(
    (await post('', { trackIds: [recordingId] }, 'https://untrusted.example'))
      .status,
  ).toBe(403)
  expect(
    (await post('', { trackIds: Array.from({ length: 6 }, () => recordingId) }))
      .status,
  ).toBe(422)
  expect((await post('/status', { trackIds: [] })).status).toBe(422)
  expect(
    (
      await post('', {
        trackIds: [recordingId],
        freshness: [{ provider: 'lastfm', mode: 'never' }],
      })
    ).status,
  ).toBe(422)
  expect(
    (
      await post('', {
        trackIds: [recordingId],
        freshness: [{ provider: 'spotify', mode: 'never' }],
      })
    ).status,
  ).toBe(200)
  expect(
    await (await post('/status', { trackIds: [recordingId] })).json(),
  ).toMatchObject({
    data: { items: [{ trackId: recordingId, job: { status: 'queued' } }] },
  })
  expect(
    await (await app.request(`${path}/${recordingId}`, { headers })).json(),
  ).toMatchObject({ data: { job: { status: 'queued' }, candidates: [] } })
  expect(request).not.toHaveBeenCalled()
})

it('selects Metadata tracks by owner-scoped search freshness before sorting and capping the results', async () => {
  const older = 'older-recording'
  const zero = 'zero-results'
  const failed = 'failed-recording'
  const covered = 'covered-recording'
  await addTrack(older, 'Aged Search')
  await addTrack(zero, 'Zero Results')
  await addTrack(failed, 'Failed Search')
  await addTrack(covered, 'Already Covered', candidateId)

  function attempt(
    id: string,
    trackId: string,
    status: 'queued' | 'failed' | 'succeeded',
    daysAgo: number,
    options: { resultCount?: number; requester?: string } = {},
  ): typeof schema.scrapeJob.$inferInsert {
    const at = new Date(Date.now() - daysAgo * 86_400_000)
    return {
      id,
      provider: 'spotify',
      status,
      scope: { mediaType: 'track', mediaItemIds: [trackId], limit: 1 },
      options: {
        task: SPOTIFY_TRACK_SEARCH_TASK,
        trackId,
        ...(options.resultCount === undefined
          ? {}
          : { resultCount: options.resultCount }),
      },
      requestedByUserId: options.requester ?? userId,
      createdAt: at,
      startedAt: status === 'queued' ? null : at,
      finishedAt: status === 'queued' ? null : at,
    }
  }
  await fixture.insert(schema.scrapeJob).values([
    attempt('old-success', older, 'succeeded', 90, { resultCount: 1 }),
    attempt('newer-failure', older, 'failed', 1),
    attempt('empty-success', zero, 'succeeded', 2, { resultCount: 0 }),
    attempt('waiting-search', zero, 'queued', 0),
    attempt('only-failure', failed, 'failed', 1),
    attempt('newly-covered-skip', recordingId, 'succeeded', 1),
    attempt('other-owner-failure', recordingId, 'failed', 1, {
      requester: otherUserId,
    }),
  ])
  const view = (overrides: Record<string, unknown> = {}, requester = userId) =>
    listTrackMatchDiagnostics(
      TrackMatchDiagnosticsQuerySchema.parse({
        view: 'spotify-search-metadata',
        playability: 'unavailable',
        ...overrides,
      }),
      requester,
    )
  const ids = (page: Awaited<ReturnType<typeof view>>) =>
    page.items.map((item) => item.id)
  const withFreshness = (
    filter: { mode: string; olderThanDays?: number },
    requester?: string,
  ) => view({ freshness: [{ provider: 'spotify', ...filter }] }, requester)

  expect(ids(await view())).toEqual([older, failed, recordingId, zero])
  expect(ids(await withFreshness({ mode: 'never' }))).toEqual([recordingId])
  expect(ids(await withFreshness({ mode: 'failed' }))).toEqual([older, failed])
  expect(ids(await withFreshness({ mode: 'unscraped' }))).toEqual([
    failed,
    recordingId,
  ])
  expect(
    ids(await withFreshness({ mode: 'older', olderThanDays: 30 })),
  ).toEqual([older, failed, recordingId])
  expect(ids(await withFreshness({ mode: 'failed' }, otherUserId))).toEqual([
    recordingId,
  ])

  const order = {
    sortBy: 'spotifyLastSearch',
    direction: 'desc',
    size: 1,
    limitResults: 2,
  }
  const first = await view(order)
  expect(first).toMatchObject({ totalCount: 2, pageCount: 2, providers: [] })
  expect(ids(first)).toEqual([zero])
  expect(ids(await view({ ...order, page: 2 }))).toEqual([older])
  expect(ids(await view({ ...order, page: 3 }))).toEqual([])
  expect(request).not.toHaveBeenCalled()
})

it('skips Metadata selections whose search freshness changed before the queue request', async () => {
  const freshness: SpotifyTrackSearchFreshness = [
    { provider: 'spotify', mode: 'never' },
  ]
  const metadata = await listTrackMatchDiagnostics(
    TrackMatchDiagnosticsQuerySchema.parse({
      view: 'spotify-search-metadata',
      playability: 'unavailable',
      freshness,
    }),
    userId,
  )
  expect(metadata.items.map((item) => item.id)).toEqual([recordingId])

  const recent = await queueOne()
  await processQueuedJobs()
  expect((await getJob(recent.id))?.status).toBe('succeeded')
  request.mockClear()

  expect(
    await queueSpotifyTrackSearches(
      { trackIds: [recordingId], freshness },
      userId,
    ),
  ).toMatchObject({
    queued: 0,
    skipped: 1,
    warnings: [expect.stringContaining('freshness')],
  })
  expect(
    (await listJobs({ mediaType: 'track' })).items.map((job) => job.id),
  ).toEqual([recent.id])
  expect(request).not.toHaveBeenCalled()
})

it('reports saved search history on the retained track after acceptance changes the ID', async () => {
  mockCandidates({ ...catalogTrack, name: 'Retained Recording' })
  const original = await queueOne()
  await processQueuedJobs()
  const completed = await getSpotifyTrackSearch(recordingId, userId)
  expect(completed.job).toMatchObject({
    jobId: original.id,
    status: 'succeeded',
  })

  const retained = completed.candidates[0]?.catalogMediaItemId
  if (!retained) throw new Error('Expected an outside track')
  await fixture
    .update(schema.mediaItem)
    .set({ inLibrary: true })
    .where(eq(schema.mediaItem.id, retained))
  await fixture
    .update(schema.scrapeJob)
    .set({
      options: sql`${schema.scrapeJob.options} || ${JSON.stringify({ acceptedTrackId: retained, acceptedSpotifyTrackId: candidateId })}::jsonb`,
    })
    .where(eq(schema.scrapeJob.id, original.id))
  await fixture
    .delete(schema.mediaItem)
    .where(eq(schema.mediaItem.id, recordingId))
  request.mockClear()

  const result = {
    job: { jobId: original.id, status: 'succeeded', acceptedTrackId: retained },
    candidates: completed.candidates.map((candidate) => ({
      ...candidate,
      inLibrary: true,
    })),
  }
  expect(await getSpotifyTrackSearch(recordingId, userId)).toMatchObject(result)
  expect(await getSpotifyTrackSearch(retained, userId)).toMatchObject(result)
  const status = await listSpotifyTrackSearchStatuses(
    { trackIds: [retained, recordingId] },
    userId,
  )
  expect(status.items).toMatchObject([
    {
      trackId: retained,
      job: result.job,
      lastSuccessfulAt: completed.job?.finishedAt,
    },
    { trackId: recordingId, job: null },
  ])
  const query = TrackMatchDiagnosticsQuerySchema.parse({
    view: 'spotify-search-metadata',
    playability: 'all',
    freshness: [{ provider: 'spotify', mode: 'never' }],
  })
  expect((await listTrackMatchDiagnostics(query, userId)).items).toEqual([])
  expect(
    (await listTrackMatchDiagnostics(query, otherUserId)).items.map(
      (item) => item.id,
    ),
  ).toEqual([retained])
  await fixture.insert(schema.scrapeJob).values({
    id: 'earlier-fixture-search',
    status: 'failed',
    provider: 'spotify',
    scope: { mediaType: 'track', mediaItemIds: [recordingId], limit: 1 },
    options: { task: SPOTIFY_TRACK_SEARCH_TASK, trackId: recordingId },
    requestedByUserId: userId,
    createdAt: new Date('2024-01-01T00:00:00Z'),
  })
  expect(await getSpotifyTrackSearch(recordingId, userId)).toMatchObject(result)
  expect(request).not.toHaveBeenCalled()
})

it.each(['failed', 'empty', 'skipped'])(
  'reads and accepts saved results after a newer %s Spotify search',
  async (newerAttempt) => {
    const query = 'Fixture catalog search'
    await queueSpotifyTrackSearches({ trackIds: [recordingId], query }, userId)
    await processQueuedJobs()
    const saved = await getSpotifyTrackSearch(recordingId, userId)
    const jobId = saved.job?.jobId
    if (!jobId || !saved.job) throw new Error('Expected a saved search')
    expect(saved.candidates).toHaveLength(1)
    if (newerAttempt === 'skipped')
      await fixture
        .update(schema.scrapeJob)
        .set({
          options: sql`${schema.scrapeJob.options} - 'resultCount' - 'query'`,
        })
        .where(eq(schema.scrapeJob.id, jobId))
    const createdAt = new Date(Date.parse(saved.job.createdAt) + 1000)
    const newerJobId = 'newer-fixture-search'
    const newerQuery = 'Another fixture query'
    const status = newerAttempt === 'failed' ? 'failed' : 'succeeded'
    await fixture.insert(schema.scrapeJob).values({
      id: newerJobId,
      provider: 'spotify',
      status,
      scope: { mediaType: 'track', mediaItemIds: [recordingId], limit: 1 },
      options: {
        task: SPOTIFY_TRACK_SEARCH_TASK,
        trackId: recordingId,
        query: newerQuery,
        ...(newerAttempt === 'empty' ? { resultCount: 0 } : {}),
      },
      requestedByUserId: userId,
      createdAt,
      startedAt: createdAt,
      finishedAt: createdAt,
    })
    if (newerAttempt === 'empty')
      await fixture.insert(schema.scrapeJobLog).values({
        id: 'newer-empty-search-log',
        jobId: newerJobId,
        level: 'success',
        message: 'Fixture search returned no results.',
        metadata: {
          diagnostics: [
            {
              kind: SPOTIFY_TRACK_SEARCH_TASK,
              query: newerQuery,
              candidates: [],
            },
          ],
        },
      })
    request.mockClear()

    expect(await getSpotifyTrackSearch(recordingId, userId)).toMatchObject({
      job: { jobId: newerJobId, status },
      resultJob: { jobId, status: 'succeeded', resultCount: 1 },
      query,
      candidates: saved.candidates,
    })
    expect(await getSpotifyTrackSearch(recordingId, otherUserId)).toMatchObject(
      {
        job: null,
        resultJob: null,
        candidates: [],
      },
    )
    const selection = {
      trackId: recordingId,
      jobId,
      spotifyTrackId: candidateId,
    }
    await expect(
      acceptSpotifyTrackSearch({ ...selection, userId: otherUserId }),
    ).rejects.toMatchObject({ response: { statusCode: 409 } })
    expect(await acceptSpotifyTrackSearch({ ...selection, userId })).toEqual({
      targetId: recordingId,
    })
    expect(await memberTracks()).toMatchObject([
      { spotifyTrackId: candidateId },
    ])
    expect(request).not.toHaveBeenCalled()
  },
)

it('keeps older saved candidates read-only when a search or the recording has changed', async () => {
  const { source } = await addScrobbledRecording()
  const trackId = source.trackMediaItemId
  await queueSpotifyTrackSearches(
    { trackIds: [trackId], query: 'Fixture catalog search' },
    userId,
  )
  await processQueuedJobs()
  const saved = await getSpotifyTrackSearch(trackId, userId)
  if (!saved.job) throw new Error('Expected a saved search')
  const jobId = saved.job.jobId
  const newerId = 'newer-owner-fixture-search'
  await fixture.insert(schema.scrapeJob).values({
    id: newerId,
    provider: 'spotify',
    status: 'running',
    scope: { mediaType: 'track', mediaItemIds: [trackId], limit: 1 },
    options: { task: SPOTIFY_TRACK_SEARCH_TASK, trackId },
    requestedByUserId: otherUserId,
    createdAt: new Date(Date.parse(saved.job.createdAt) + 1000),
  })
  request.mockClear()
  const selection = { trackId, jobId, spotifyTrackId: candidateId, userId }
  await expect(acceptSpotifyTrackSearch(selection)).rejects.toMatchObject({
    response: { statusCode: 409 },
  })

  await fixture
    .update(schema.scrapeJob)
    .set({ status: 'failed', requestedByUserId: userId })
    .where(eq(schema.scrapeJob.id, newerId))
  await fixture
    .update(schema.mediaItem)
    .set({ title: 'A different recording' })
    .where(eq(schema.mediaItem.id, trackId))
  await expect(acceptSpotifyTrackSearch(selection)).rejects.toMatchObject({
    response: {
      statusCode: 409,
      message: 'The library recording has changed. Review the current track.',
    },
  })

  await fixture
    .update(schema.mediaItem)
    .set({ title })
    .where(eq(schema.mediaItem.id, trackId))
  await fixture
    .update(schema.lastfmTrackSource)
    .set({ manuallyMatched: true })
    .where(eq(schema.lastfmTrackSource.trackMediaItemId, trackId))
  await expect(acceptSpotifyTrackSearch(selection)).rejects.toMatchObject({
    response: {
      statusCode: 409,
      message: 'This recording has a manual match. Review its Sources.',
    },
  })
  expect(await fixture.select().from(schema.lastfmTrackSource)).toMatchObject([
    { trackMediaItemId: trackId, manuallyMatched: true },
  ])
  expect(await memberTracks()).toMatchObject([
    { mediaItemId: trackId, spotifyTrackId: null },
  ])
  expect(request).not.toHaveBeenCalled()
})

it('keeps distinct candidates from more than one successful search selectable', async () => {
  const earlierQuery = 'Fixture earlier catalog search'
  const latestQuery = 'Fixture latest catalog search'
  mockCandidates(catalogTrack, otherEdition)
  await queueSpotifyTrackSearches(
    { trackIds: [recordingId], query: earlierQuery },
    userId,
  )
  await processQueuedJobs()
  const earlier = await getSpotifyTrackSearch(recordingId, userId)
  if (!earlier.job) throw new Error('Expected an earlier search')

  const [previousJob] = await fixture
    .select()
    .from(schema.scrapeJob)
    .where(eq(schema.scrapeJob.id, earlier.job.jobId))
  if (!previousJob) throw new Error('Expected the earlier job to be retained')
  const latestJobId = 'fixture-latest-catalog-search'
  const createdAt = new Date(previousJob.createdAt.getTime() + 1000)
  await fixture.insert(schema.scrapeJob).values({
    ...previousJob,
    id: latestJobId,
    options: { ...previousJob.options, query: latestQuery, resultCount: 1 },
    createdAt,
    startedAt: createdAt,
    finishedAt: createdAt,
  })
  await fixture.insert(schema.scrapeJobLog).values({
    id: 'fixture-latest-candidate-log',
    jobId: latestJobId,
    level: 'success',
    message: 'Fixture search returned one candidate.',
    metadata: {
      diagnostics: [
        {
          kind: SPOTIFY_TRACK_SEARCH_TASK,
          query: latestQuery,
          candidates: earlier.candidates.filter(
            ({ spotifyTrackId }) => spotifyTrackId === candidateId,
          ),
        },
      ],
    },
  })
  request.mockClear()
  const latest = await getSpotifyTrackSearch(recordingId, userId)
  expect(latest).toMatchObject({
    job: { jobId: latestJobId, status: 'succeeded', resultCount: 1 },
    resultJob: {
      jobId: latestJobId,
      status: 'succeeded',
      resultCount: 1,
    },
    query: latestQuery,
    candidates: [{ spotifyTrackId: candidateId }],
    earlierResults: [
      {
        job: { jobId: earlier.job.jobId, status: 'succeeded', resultCount: 2 },
        query: earlierQuery,
        candidates: [{ spotifyTrackId: otherCandidateId }],
      },
    ],
  })
  expect(latest.job?.jobId).not.toBe(earlier.job.jobId)

  const selection = { trackId: recordingId, jobId: earlier.job.jobId, userId }
  await expect(
    acceptSpotifyTrackSearch({ ...selection, spotifyTrackId: candidateId }),
  ).rejects.toMatchObject({ response: { statusCode: 404 } })
  expect(
    await acceptSpotifyTrackSearch({
      ...selection,
      spotifyTrackId: otherCandidateId,
    }),
  ).toEqual({ targetId: recordingId })
  expect(await memberTracks()).toMatchObject([
    { spotifyTrackId: otherCandidateId },
  ])
  expect(request).not.toHaveBeenCalled()
})
