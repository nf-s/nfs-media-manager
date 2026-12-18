import { randomUUID } from 'node:crypto'
import { eq, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import pg from 'pg'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { DIRECT_PROVIDER_RESPONSE_SOURCE } from '@repo/schemas/provider-response'
import { SoundchartsPlaylistSchema } from '@repo/schemas/soundcharts'
import { SimilarMatchRequestSchema } from '@repo/schemas/tidal'
import { env } from '@/env'
import { spotifyInteractiveSearchMetadata } from '@/lib/spotify-interactive-search'
import * as schema from '@/schemas/db'

const database = `soundcharts_identity_${randomUUID().replaceAll('-', '')}`
const connection = {
  host: env.DATABASE_HOST,
  port: env.DATABASE_PORT,
  user: env.DATABASE_USER,
  password: env.DATABASE_PASSWORD,
}
const admin = new pg.Client({ ...connection, database: env.DATABASE_NAME })
const pool = new pg.Pool({ ...connection, database })
const fixture = drizzle(pool, { schema })
let created = false

vi.mock('@/lib/db', () => ({
  get db() {
    return fixture
  },
}))

import {
  getSoundchartsPlacements,
  getSoundchartsPlaylist,
  getSoundchartsSeed,
  persistSoundchartsSeed,
  publishSoundchartsPlacements,
  publishSoundchartsSnapshot,
  readPublicPlaylistEntries,
} from '@/services/soundcharts-catalogue'
import { setCatalogMediaAlias } from '@/services/catalog-discoveries'
import {
  redoLibraryChange,
  undoLibraryChange,
} from '@/services/library-changes'
import {
  planSimilarTrackMatch,
  saveSimilarTrackMatch,
  undoSimilarTrackMatch,
} from '@/services/similar-track-review'
import { readPublicPlaylist } from '@/services/soundcharts'
import { acceptSpotifyTrackSearch } from '@/services/spotify-track-search-acceptance'
import { listTracksNeedingSpotifyMatch } from '@/services/track-match-diagnostics'

beforeAll(async () => {
  vi.stubGlobal('fetch', () => {
    throw new Error('Network forbidden')
  })
  await admin.connect()
  await admin.query(`create database ${database}`)
  created = true
  await migrate(fixture, { migrationsFolder: './drizzle' })
})

afterAll(async () => {
  await pool.end()
  if (created) await admin.query(`drop database ${database}`)
  await admin.end()
  vi.unstubAllGlobals()
})

let generation = +new Date('2026-04-19T12:30:00Z')

async function evidence() {
  const jobId = randomUUID()
  const responseId = randomUUID()
  const observedAt = new Date(generation++)
  await fixture.insert(schema.scrapeJob).values({
    id: jobId,
    provider: 'soundcharts',
    status: 'succeeded',
    scope: {},
    options: {},
  })
  await fixture.insert(schema.providerResponse).values({
    id: responseId,
    jobId,
    provider: 'soundcharts',
    attempt: 1,
    ordinal: 1,
    phase: 'task',
    method: 'GET',
    status: 200,
    bodyState: 'captured',
    retainedBytes: 2,
    body: { state: 'captured', text: '{}' },
  })
  return { jobId, responseId, observedAt }
}

async function ownedTrack() {
  const id = randomUUID()
  const spotifyTrackId = id.replaceAll('-', '').slice(0, 22)
  await fixture.insert(schema.mediaItem).values({
    id,
    slug: id,
    title: 'Synthetic studio recording',
    mediaType: 'track',
    inLibrary: true,
  })
  await fixture
    .insert(schema.libraryTrack)
    .values({ mediaItemId: id, spotifyTrackId, durationSec: 190 })
  return { id, spotifyTrackId }
}

async function discovery() {
  const seed = await ownedTrack()
  const seedRecording = randomUUID()
  const raw = await evidence()
  await publishSoundchartsPlacements({
    ...raw,
    itemId: seed.id,
    recordingId: seedRecording,
    lookupResponseId: raw.responseId,
    platform: 'spotify',
    offset: 0,
    total: 1,
    nextOffset: null,
    placements: [
      {
        providerPlaylistId: randomUUID(),
        platformPlaylistId: null,
        title: 'Synthetic discovery',
        curator: null,
        artworkUrl: null,
        sourceUrl: null,
        territory: null,
        reportedPosition: 1,
        reportedTrackCount: 2,
      },
    ],
  })
  const { items } = await getSoundchartsPlacements(seed.id, 'spotify', 0)
  const playlistId = items[0]?.playlistId
  if (!playlistId) throw new Error('Missing playlist fixture')
  return playlistId
}

async function snapshot(
  playlistId: string,
  recordingId: string,
  platformTrackIds: string[] = [],
) {
  const raw = await evidence()
  const entries = (
    platformTrackIds.length ? platformTrackIds : [null, null]
  ).map((platformTrackId, index) => ({
    position: index + 1,
    recordingId,
    platformTrackId,
    title: 'Synthetic studio recording',
    artist: 'Synthetic artist',
    artworkUrl: null,
    durationSec: 190,
  }))
  await publishSoundchartsSnapshot({ ...raw, playlistId, entries })
  return raw.jobId
}

it('retains existing and refreshed playlist links when an owned track verifies a projected recording', async () => {
  const playlistId = await discovery()
  const recordingId = randomUUID()
  const firstVersion = await snapshot(playlistId, recordingId)
  const first = await getSoundchartsPlaylist(playlistId, undefined)
  const shadow = first?.snapshot?.entries[0]?.track
  expect(shadow?.inLibrary).toBe(false)
  if (!shadow) throw new Error('Missing shadow fixture')

  const owned = await ownedTrack()
  await persistSoundchartsSeed({
    ...(await evidence()),
    itemId: owned.id,
    recordingId,
  })
  await snapshot(playlistId, recordingId)

  const latest = await getSoundchartsPlaylist(playlistId, owned.id)
  expect(latest?.snapshot?.entries.map(({ track }) => track?.id)).toEqual([
    owned.id,
    owned.id,
  ])
  const earlier = await getSoundchartsPlaylist(
    playlistId,
    owned.id,
    0,
    firstVersion,
  )
  expect(earlier?.snapshot?.entries.map(({ track }) => track?.id)).toEqual([
    owned.id,
    owned.id,
  ])
  expect(earlier?.snapshot?.seedPositions).toEqual([1, 2])
  expect(await getSoundchartsSeed(shadow.id)).toMatchObject({
    itemId: owned.id,
    recordingId,
  })
})

it('hydrates track Browse data without changing repeated occurrences or filling missing identities by name', async () => {
  const playlistId = await discovery()
  const track = await ownedTrack()
  const alternate = await ownedTrack()
  const recordingId = randomUUID()
  const versionGroupId = randomUUID()
  const tag = { id: randomUUID(), name: 'Synthetic Recording Tag' }
  const artistId = randomUUID()
  const personalPlaylist = randomUUID()
  const spotifyPlaylist = randomUUID()
  const username = 'fixture-soundcharts-listening'
  const listenedAt = new Date('2026-04-18T00:00:00Z')
  const name = {
    username,
    artistKey: 'synthetic artist',
    trackKey: 'synthetic studio recording',
  }

  await fixture
    .update(schema.libraryTrack)
    .set({ versionGroupId, versionShown: false })
    .where(eq(schema.libraryTrack.mediaItemId, track.id))
  await fixture
    .update(schema.libraryTrack)
    .set({ versionGroupId, versionShown: true })
    .where(eq(schema.libraryTrack.mediaItemId, alternate.id))
  await fixture
    .insert(schema.artist)
    .values({ id: artistId, name: 'Synthetic artist' })
  await fixture.insert(schema.mediaCredit).values({
    artistId,
    mediaItemId: track.id,
    role: 'artist',
    billingOrder: 0,
  })
  await fixture.insert(schema.tag).values({ ...tag, mediaType: 'album' })
  await fixture
    .insert(schema.trackTag)
    .values({ mediaItemId: track.id, tagId: tag.id, owner: 'added' })
  await fixture.insert(schema.libraryPlaylist).values({
    id: personalPlaylist,
    name: 'Synthetic Personal Playlist',
    type: 'playlist',
    library: 'tracks',
  })
  await fixture.insert(schema.libraryPlaylistEntry).values({
    id: randomUUID(),
    playlistId: personalPlaylist,
    mediaItemId: track.id,
    position: 1,
    batchId: randomUUID(),
  })
  await fixture.insert(schema.playlist).values({
    id: spotifyPlaylist,
    name: 'Synthetic Spotify Import',
    kind: 'playlist',
    source: 'spotify',
    spotifyId: 'p'.repeat(22),
  })
  await fixture.insert(schema.playlistItem).values({
    playlistId: spotifyPlaylist,
    mediaItemId: track.id,
    position: 1,
  })
  await fixture.insert(schema.lastfmScrobble).values({
    ...name,
    id: randomUUID(),
    artistName: 'Synthetic artist',
    trackName: 'Synthetic studio recording',
    listenedAt,
  })
  await fixture.insert(schema.lastfmTrackSource).values({
    ...name,
    trackMediaItemId: track.id,
    manuallyMatched: true,
  })
  await fixture.insert(schema.lastfmTrackLink).values({
    ...name,
    trackMediaItemId: track.id,
    strategy: 'manual',
  })
  await fixture
    .update(schema.libraryTrack)
    .set({ scrobbleCount: 1, lastListenedAt: listenedAt })
    .where(eq(schema.libraryTrack.mediaItemId, track.id))
  await persistSoundchartsSeed({
    ...(await evidence()),
    itemId: track.id,
    recordingId,
  })
  const observed = {
    title: 'Synthetic studio recording',
    artist: 'Synthetic artist',
    durationSec: 190,
    artworkUrl: 'https://example.test/artwork',
  }
  await publishSoundchartsSnapshot({
    ...(await evidence()),
    playlistId,
    entries: [
      { ...observed, position: 1, recordingId },
      { ...observed, position: 2, recordingId: null },
      { ...observed, position: 3, recordingId },
    ],
  })
  const { snapshot: first } = SoundchartsPlaylistSchema.parse(
    await readPublicPlaylist(playlistId, track.id),
  )
  const [owned, unknown, repeated] = first?.entries ?? []
  if (!owned || !unknown || !repeated)
    throw new Error('Missing playlist occurrences')
  expect(first?.seedPositions).toEqual([1, 3])
  expect([owned.position, unknown.position, repeated.position]).toEqual([
    1, 2, 3,
  ])
  expect(new Set([owned.key, unknown.key, repeated.key]).size).toBe(3)
  expect(owned.track).toMatchObject({
    id: track.id,
    inLibrary: true,
    artists: ['Synthetic artist'],
    artistCredits: [{ id: artistId, name: 'Synthetic artist' }],
    spotifyTrackId: track.spotifyTrackId,
    browseMetadata: true,
    trackTags: [tag.name],
    libraryPlaylistIds: [personalPlaylist],
    playlists: [{ id: spotifyPlaylist, name: 'Synthetic Spotify Import' }],
    scrobbles: 1,
    listeningTimes: [listenedAt.getTime()],
  })
  expect(owned.matchReview).toMatchObject({
    basis: 'version-group',
    decision: null,
    candidates: expect.arrayContaining([
      expect.objectContaining({ id: track.id }),
      expect.objectContaining({ id: alternate.id }),
    ]),
  })
  expect(unknown).toMatchObject({ ...observed, recordingId: null, track: null })

  const choice = SimilarMatchRequestSchema.parse({
    source: 'soundcharts',
    key: owned.key,
    targetId: alternate.id,
    trackIds: [alternate.id],
    expectedChangeId: null,
  })
  expect(await planSimilarTrackMatch(playlistId, choice)).toEqual({
    scrobbles: 0,
  })
  await expect(
    saveSimilarTrackMatch(playlistId, { ...choice, key: unknown.key }),
  ).rejects.toMatchObject({ response: { statusCode: 409 } })
  await saveSimilarTrackMatch(playlistId, choice)
  const { snapshot: chosen } = await readPublicPlaylist(playlistId)
  expect(chosen?.entries.map((entry) => entry.track?.id ?? null)).toEqual([
    alternate.id,
    null,
    track.id,
  ])
  const decision = chosen?.entries[0]?.matchReview?.decision
  expect(decision).toMatchObject({
    targetId: alternate.id,
    trackIds: [alternate.id],
  })
  await undoSimilarTrackMatch(playlistId, {
    source: 'soundcharts',
    key: owned.key,
    expectedChangeId: decision?.changeId ?? null,
  })
  expect(
    (await readPublicPlaylist(playlistId)).snapshot?.entries[0]?.track?.id,
  ).toBe(track.id)

  const selected = { ...choice, trackIds: [track.id, alternate.id] }
  expect(await planSimilarTrackMatch(playlistId, selected)).toEqual({
    scrobbles: 1,
  })
  await saveSimilarTrackMatch(playlistId, selected)
  const mergedSnapshot = (await readPublicPlaylist(playlistId)).snapshot
  if (!mergedSnapshot) throw new Error('Missing merged playlist snapshot')
  const merged = mergedSnapshot.entries[0]
  expect(merged?.matchReview?.decision).toMatchObject({
    targetId: alternate.id,
    trackIds: [track.id, alternate.id],
    scrobbles: 1,
  })
  expect(merged?.track).toMatchObject({
    id: alternate.id,
    scrobbles: 1,
    listeningTimes: [listenedAt.getTime()],
  })
  const listeningSorts: ('scrobbles' | 'lastListened')[] = [
    'scrobbles',
    'lastListened',
  ]
  for (const sortBy of listeningSorts) {
    const page = await readPublicPlaylistEntries(
      playlistId,
      mergedSnapshot.jobId,
      0,
      {
        sortBy,
        direction: 'desc',
      },
    )
    expect(page).toMatchObject({ totalCount: 3, maxScrobbles: 1 })
    expect(page.entries[0]).toMatchObject({
      position: 1,
      track: { id: alternate.id, scrobbles: 1 },
    })
  }
  await undoSimilarTrackMatch(playlistId, {
    source: 'soundcharts',
    key: owned.key,
    expectedChangeId: merged?.matchReview?.decision?.changeId ?? null,
  })
  expect(
    (await readPublicPlaylist(playlistId)).snapshot?.entries[0]?.track?.id,
  ).toBe(track.id)
})

it('keeps a manually confirmed Spotify choice reversible across refreshed snapshots', async () => {
  const playlistId = await discovery()
  const recordingId = randomUUID()
  const firstVersion = await snapshot(playlistId, recordingId)
  const before = await readPublicPlaylist(playlistId)
  const shadow = before.snapshot?.entries[0]?.track
  if (!shadow) throw new Error('Missing Soundcharts discovery')
  expect(shadow).toMatchObject({ inLibrary: false, spotifyTrackId: null })
  const owned = await ownedTrack()
  const userId = 'fixture-playlist-owner'
  // The decision the acceptance records names the user who made it.
  await fixture.insert(schema.user).values({
    id: userId,
    name: 'Fixture Owner',
    email: 'owner@example.test',
  })
  const candidate = {
    spotifyTrackId: owned.spotifyTrackId,
    title: 'Synthetic studio recording',
    artists: ['Synthetic artist'],
    albumName: 'Synthetic release',
    spotifyAlbumId: null,
    durationSec: 190,
    isrc: null,
    artworkUrl: null,
    spotifyUrl: `https://open.spotify.com/track/${owned.spotifyTrackId}`,
  }
  const searchId = randomUUID()
  await fixture.insert(schema.providerSnapshot).values({
    id: searchId,
    mediaItemId: shadow.id,
    provider: 'spotify',
    source: DIRECT_PROVIDER_RESPONSE_SOURCE,
    checksum: randomUUID(),
    payload: {},
    normalizedData: {
      ...spotifyInteractiveSearchMetadata(userId),
      trackId: shadow.id,
      trackTitle: shadow.title,
      trackArtists: ['Synthetic artist'],
      query: 'Synthetic studio recording Synthetic artist',
      candidates: [candidate],
    },
  })
  const input = {
    trackId: shadow.id,
    searchId,
    spotifyTrackId: owned.spotifyTrackId,
    userId,
  }
  await expect(acceptSpotifyTrackSearch(input)).resolves.toEqual({
    targetId: owned.id,
  })
  expect(await listTracksNeedingSpotifyMatch(fixture, [shadow.id])).toEqual([])
  await expect(acceptSpotifyTrackSearch(input)).resolves.toEqual({
    targetId: owned.id,
  })
  const refreshed = await snapshot(playlistId, recordingId)
  async function mapped(version: string) {
    return (
      await readPublicPlaylist(playlistId, undefined, 0, version)
    ).snapshot?.entries.map(({ track }) => track?.id)
  }
  for (const version of [firstVersion, refreshed])
    expect(await mapped(version)).toEqual([owned.id, owned.id])
  const [receipt] = await fixture
    .select()
    .from(schema.providerSnapshot)
    .where(eq(schema.providerSnapshot.id, searchId))
  expect(receipt?.mediaItemId).toBe(owned.id)
  const [change] = await fixture
    .select()
    .from(schema.libraryChange)
    .where(sql`${schema.libraryChange.target}->>'id' = ${owned.id}`)
  if (!change) throw new Error('Missing reversible Spotify choice')
  await undoLibraryChange(change.id)
  expect(await listTracksNeedingSpotifyMatch(fixture, [shadow.id])).toEqual([
    shadow.id,
  ])
  for (const version of [firstVersion, refreshed])
    expect(await mapped(version)).toEqual([shadow.id, shadow.id])
  expect(await getSoundchartsSeed(shadow.id)).toMatchObject({
    recordingId,
    spotifyId: null,
  })
  await redoLibraryChange(change.id)
  expect(await mapped(refreshed)).toEqual([owned.id, owned.id])
  await fixture.insert(schema.providerReference).values({
    id: randomUUID(),
    mediaItemId: owned.id,
    provider: 'spotify',
    referenceType: 'track',
    externalId: owned.spotifyTrackId,
    metadata: { rejected: true },
  })
  expect(await mapped(refreshed)).toEqual([shadow.id, shadow.id])
})

it('reuses a retained Spotify ISRC result only for a recording with that verified code', async () => {
  const playlistId = await discovery()
  await snapshot(playlistId, randomUUID())
  const current = await readPublicPlaylist(playlistId)
  const shadow = current.snapshot?.entries[0]?.track
  if (!shadow) throw new Error('Missing Soundcharts discovery')
  const code = 'XZSND2600001'
  const spotifyId = 'c'.repeat(22)
  await fixture.insert(schema.spotifyCodeLookup).values({
    codeType: 'isrc',
    code,
    spotifyId,
    searchedAt: new Date('2026-04-20T00:00:00Z'),
    result: {
      spotifyId,
      url: `https://open.spotify.com/track/${spotifyId}`,
      title: shadow.title,
      artists: ['Synthetic artist'],
      albumName: null,
      spotifyAlbumId: null,
      artworkUrl: null,
      durationSec: 190,
      trackCount: null,
    },
  })
  async function playbackId() {
    return (await readPublicPlaylist(playlistId)).snapshot?.entries[0]?.track
      ?.playbackSpotifyTrackId
  }
  expect(await playbackId()).toBeUndefined()
  const referenceId = randomUUID()
  await fixture.insert(schema.providerReference).values({
    id: referenceId,
    mediaItemId: shadow.id,
    provider: 'spotify',
    referenceType: 'isrc',
    externalId: code,
    metadata: { verified: true },
  })
  expect(await playbackId()).toBe(spotifyId)
  await fixture
    .update(schema.providerReference)
    .set({ metadata: { rejected: true } })
    .where(eq(schema.providerReference.id, referenceId))
  expect(await playbackId()).toBeUndefined()
})

it('keeps verified native editions separate when the provider gives them the same recording ID', async () => {
  const playlistId = await discovery()
  const recordingId = randomUUID()
  const left = await ownedTrack()
  const right = await ownedTrack()
  for (const track of [left, right])
    await persistSoundchartsSeed({
      ...(await evidence()),
      itemId: track.id,
      recordingId,
    })
  await snapshot(playlistId, recordingId, [
    left.spotifyTrackId,
    right.spotifyTrackId,
  ])
  const detail = await getSoundchartsPlaylist(playlistId, undefined)
  expect(detail?.snapshot?.entries.map(({ track }) => track?.id)).toEqual([
    left.id,
    right.id,
  ])
  expect(
    await fixture.$count(
      schema.catalogMediaAlias,
      eq(schema.catalogMediaAlias.mediaItemId, left.id),
    ),
  ).toBe(0)
  expect(
    await fixture.$count(
      schema.catalogMediaAlias,
      eq(schema.catalogMediaAlias.mediaItemId, right.id),
    ),
  ).toBe(0)
})

it('resolves retained provider references at an existing alias to one track', async () => {
  const playlistId = await discovery()
  const recordingId = randomUUID()
  const earlier = await ownedTrack()
  const canonical = await ownedTrack()
  await persistSoundchartsSeed({
    ...(await evidence()),
    itemId: earlier.id,
    recordingId,
  })
  await fixture.transaction((tx) =>
    setCatalogMediaAlias(tx, earlier.id, canonical.id),
  )
  expect(await getSoundchartsSeed(canonical.id)).toMatchObject({
    itemId: canonical.id,
    recordingId,
  })
  await persistSoundchartsSeed({
    ...(await evidence()),
    itemId: canonical.id,
    recordingId,
  })
  await snapshot(playlistId, recordingId)
  const current = await getSoundchartsPlaylist(playlistId, canonical.id)
  expect(current?.snapshot?.entries.map(({ track }) => track?.id)).toEqual([
    canonical.id,
    canonical.id,
  ])
})

it('respects a decision to keep a projected recording and an owned track separate', async () => {
  const playlistId = await discovery()
  const recordingId = randomUUID()
  const version = await snapshot(playlistId, recordingId)
  const before = await getSoundchartsPlaylist(playlistId, undefined)
  const shadow = before?.snapshot?.entries[0]?.track
  if (!shadow) throw new Error('Missing shadow fixture')
  const owned = await ownedTrack()
  const [lowId, highId] = [shadow.id, owned.id].sort()
  if (!lowId || !highId) throw new Error('Missing pair fixture')
  await fixture
    .insert(schema.libraryKeepSeparate)
    .values({ kind: 'track', lowId, highId })
  await persistSoundchartsSeed({
    ...(await evidence()),
    itemId: owned.id,
    recordingId,
  })
  const earlier = await getSoundchartsPlaylist(
    playlistId,
    undefined,
    0,
    version,
  )
  expect(earlier?.snapshot?.entries.map(({ track }) => track?.id)).toEqual([
    shadow.id,
    shadow.id,
  ])
  expect(await getSoundchartsSeed(shadow.id)).toMatchObject({
    itemId: shadow.id,
  })
})

it('does not replace a rejected recording identity or reassign its existing links', async () => {
  const playlistId = await discovery()
  const recordingId = randomUUID()
  await snapshot(playlistId, recordingId)
  const before = await getSoundchartsPlaylist(playlistId, undefined)
  const shadow = before?.snapshot?.entries[0]?.track
  if (!shadow) throw new Error('Missing shadow fixture')
  const owned = await ownedTrack()
  await fixture.insert(schema.providerReference).values({
    id: randomUUID(),
    mediaItemId: owned.id,
    externalId: recordingId,
    provider: 'soundcharts',
    referenceType: 'track',
    metadata: { rejected: true },
  })
  await persistSoundchartsSeed({
    ...(await evidence()),
    itemId: owned.id,
    recordingId,
  })
  await snapshot(playlistId, recordingId)
  const latest = await getSoundchartsPlaylist(playlistId, undefined)
  expect(latest?.snapshot?.entries.map(({ track }) => track?.id)).toEqual([
    shadow.id,
    shadow.id,
  ])
  expect(await getSoundchartsSeed(owned.id)).toMatchObject({
    itemId: owned.id,
    recordingId: null,
  })
})
