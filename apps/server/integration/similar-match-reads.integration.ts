import { randomUUID } from 'node:crypto'
import { and, eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import pg from 'pg'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import type {
  LastfmSuggestion,
  SimilarMatchRequest,
  TidalSuggestion,
} from '@repo/schemas/tidal'
import { env } from '@/env'
import * as schema from '@/schemas/db'

const database = `similar_match_reads_${randomUUID().replaceAll('-', '')}`
const connection = {
  host: env.DATABASE_HOST,
  port: env.DATABASE_PORT,
  user: env.DATABASE_USER,
  password: env.DATABASE_PASSWORD,
}
const admin = new pg.Client({ ...connection, database: env.DATABASE_NAME })
const pool = new pg.Pool({ ...connection, database })
const fixture = drizzle(pool, { schema })
const request = vi
  .fn<typeof fetch>()
  .mockRejectedValue(new Error('Unexpected provider request'))
vi.mock('@/lib/db', () => ({
  get db() {
    return fixture
  },
}))

import {
  findStoredLastfmMatchReview,
  getLastfmSimilar,
} from '@/services/lastfm-similar'
import {
  saveSimilarTrackMatch,
  undoSimilarTrackMatch,
} from '@/services/similar-track-review'
import { storeSpotifyCodeLookup } from '@/services/spotify-similar-lookup'
import {
  findStoredTidalMatchReview,
  getTidalSimilar,
} from '@/services/tidal-similar'

const seedId = 'review-seed'
const preferredId = 'review-preferred'
const playableId = 'review-playable'
const rejectedId = 'review-rejected'
const hiddenId = 'review-hidden'
const shadowId = 'review-tidal-catalog'
const artist = 'Fixture Quartet'
const title = 'Fixture Track'
const isrc = 'XZDEM2600001'
const spotifyTrackId = '00000000000000000000PL'
const tidalId = '980001'
const exactTidalId = '980002'
const lastfmPath = 'Fixture+Quartet/_/Fixture+Track'
const tidalSuggestion = (id: string, code: string | null): TidalSuggestion => ({
  tidalId: id,
  title,
  version: null,
  artists: [artist],
  code,
  durationSec: 240,
  releaseDate: null,
  url: `https://tidal.com/browse/track/${id}`,
})
const lastfmSuggestion: LastfmSuggestion = {
  provider: 'lastfm',
  lastfmPath,
  title,
  artists: [artist],
  durationSec: 240,
  url: `https://www.last.fm/music/${lastfmPath}`,
  match: 0.9,
}

let created = false
beforeAll(async () => {
  vi.stubGlobal('fetch', request)
  await admin.connect()
  await admin.query(`create database ${database}`)
  created = true
  await migrate(fixture, { migrationsFolder: './drizzle' })
  await fixture.insert(schema.mediaItem).values([
    {
      id: seedId,
      mediaType: 'track',
      slug: seedId,
      title: 'Seed',
      inLibrary: true,
    },
    {
      id: shadowId,
      mediaType: 'track',
      slug: shadowId,
      title,
      inLibrary: false,
    },
    ...[preferredId, playableId, rejectedId, hiddenId].map(
      (id): typeof schema.mediaItem.$inferInsert => ({
        id,
        mediaType: 'track',
        slug: id,
        title,
        inLibrary: true,
        sourceLabel: 'spotify',
        metadata: id === hiddenId ? { legacyHidden: true } : {},
      }),
    ),
  ])
  await fixture.insert(schema.libraryTrack).values([
    { mediaItemId: seedId },
    { mediaItemId: shadowId },
    {
      mediaItemId: preferredId,
      albumName: 'First release',
      durationSec: 242,
      isrc,
      versionShown: true,
    },
    {
      mediaItemId: playableId,
      albumName: 'Second release',
      durationSec: 240,
      isrc,
      spotifyTrackId,
    },
    {
      mediaItemId: rejectedId,
      albumName: 'Rejected release',
      durationSec: 238,
      isrc,
    },
    {
      mediaItemId: hiddenId,
      albumName: 'Archived release',
      durationSec: 242,
      isrc,
    },
  ])
  await fixture
    .insert(schema.artist)
    .values({ id: 'fixture-quartet', name: artist })
  await fixture.insert(schema.mediaCredit).values(
    [preferredId, playableId, rejectedId, hiddenId].map((mediaItemId) => ({
      mediaItemId,
      artistId: 'fixture-quartet',
      role: 'artist',
    })),
  )
  await fixture.insert(schema.providerReference).values([
    ...[preferredId, playableId, rejectedId, hiddenId].map((mediaItemId) => ({
      id: `${mediaItemId}-isrc`,
      mediaItemId,
      provider: 'spotify',
      referenceType: 'isrc',
      externalId: isrc,
    })),
    ...[preferredId, playableId, hiddenId].map((mediaItemId) => ({
      id: `${mediaItemId}-tidal`,
      mediaItemId,
      provider: 'tidal',
      referenceType: 'track',
      externalId: exactTidalId,
    })),
    {
      id: 'tidal-rejection',
      mediaItemId: rejectedId,
      provider: 'tidal',
      referenceType: 'track',
      externalId: tidalId,
      metadata: { rejected: true },
    },
    {
      id: 'tidal-discovery',
      mediaItemId: shadowId,
      provider: 'tidal',
      referenceType: 'track',
      externalId: tidalId,
    },
  ])
  await fixture.insert(schema.libraryMatchRejection).values({
    username: 'fixture-account',
    artistKey: 'fixture quartet',
    trackKey: 'fixture track',
    recordId: rejectedId,
    reason: 'separate',
  })
  await fixture.insert(schema.tidalSimilar).values([
    {
      mediaItemId: seedId,
      provider: 'tidal',
      kind: 'track',
      readAt: new Date(),
      items: [
        { ...tidalSuggestion(tidalId, isrc), catalogMediaItemId: shadowId },
        tidalSuggestion(exactTidalId, null),
      ],
    },
    {
      mediaItemId: seedId,
      provider: 'lastfm',
      kind: 'track',
      readAt: new Date(),
      items: [lastfmSuggestion],
    },
  ])
})

afterAll(async () => {
  await pool.end()
  if (created) await admin.query(`drop database ${database}`)
  await admin.end()
  vi.unstubAllGlobals()
})

const provisional = {
  state: 'unsearched',
  library: null,
  libraryMatch: null,
  track: { id: playableId, spotifyTrackId, albumName: 'Second release' },
  matchReview: {
    targetId: playableId,
    decision: null,
    candidates: [
      {
        id: preferredId,
        artist,
        albumName: 'First release',
        preferred: true,
        spotifyTrackId: null,
      },
      {
        id: playableId,
        artist,
        albumName: 'Second release',
        preferred: false,
        spotifyTrackId,
      },
    ],
  },
}

it('presents TIDAL ISRC and exact ID candidates without persisting a provisional link', async () => {
  const response = await getTidalSimilar({
    kind: 'tracks',
    id: seedId,
    browse: true,
  })
  expect(response.items).toHaveLength(2)
  expect(response.items[0]).toMatchObject({
    ...provisional,
    track: { ...provisional.track, browseMetadata: true },
  })
  expect(response.items[0]?.matchReview).toMatchObject({
    basis: 'isrc',
    value: isrc,
  })
  expect(response.items[1]).toMatchObject(provisional)
  expect(response.items[1]?.matchReview).toMatchObject({
    basis: 'tidal-id',
    value: exactTidalId,
  })
  expect(await findStoredTidalMatchReview(fixture, seedId, tidalId)).toEqual(
    response.items[0]?.matchReview,
  )
  const references = await fixture
    .select({ id: schema.providerReference.id })
    .from(schema.providerReference)
    .where(
      and(
        eq(schema.providerReference.provider, 'tidal'),
        eq(schema.providerReference.externalId, tidalId),
      ),
    )
  expect(references.map(({ id }) => id).sort()).toEqual([
    'tidal-discovery',
    'tidal-rejection',
  ])
  expect(request).not.toHaveBeenCalled()
})

it('presents a Last.fm tie after filtering out a rejected name and an archived entry', async () => {
  const response = await getLastfmSimilar({ id: seedId })
  expect(response.items).toHaveLength(1)
  expect(response.items[0]).toMatchObject(provisional)
  expect(response.items[0]?.matchReview).toMatchObject({
    basis: 'track-name',
    value: `${artist} – ${title}`,
  })
  expect(
    await findStoredLastfmMatchReview(fixture, seedId, lastfmPath),
  ).toEqual(response.items[0]?.matchReview)
  expect(request).not.toHaveBeenCalled()
})

it('respects a manual Spotify choice until a playable library edition is verified', async () => {
  const manualId = '00000000000000000000MP'
  await storeSpotifyCodeLookup({
    kind: 'lastfm',
    key: lastfmPath,
    jobId: null,
    manual: { responseId: null },
    match: {
      spotifyId: manualId,
      url: `https://open.spotify.com/track/${manualId}`,
      title,
      artists: [artist],
      albumName: 'Spotify release',
      spotifyAlbumId: null,
      artworkUrl: null,
      durationSec: 240,
      trackCount: null,
    },
  })
  const input = { id: seedId }
  const identity = { source: 'lastfm', key: lastfmPath } satisfies Pick<
    SimilarMatchRequest,
    'source' | 'key'
  >
  const manual = { spotifySource: 'manual', spotify: { spotifyId: manualId } }
  try {
    const [ambiguous] = (await getLastfmSimilar(input)).items
    expect(ambiguous).toMatchObject({
      ...provisional,
      ...manual,
      state: 'spotify',
    })

    await saveSimilarTrackMatch(seedId, {
      ...identity,
      targetId: preferredId,
      trackIds: [preferredId],
      expectedChangeId: null,
    })
    const [unplayable] = (await getLastfmSimilar(input)).items
    expect(unplayable).toMatchObject({
      ...manual,
      state: 'library',
      library: { id: preferredId },
      track: { id: preferredId, spotifyTrackId: null },
    })
    const previous = unplayable?.matchReview?.decision?.changeId
    if (!previous) throw new Error('Missing saved library choice')

    await saveSimilarTrackMatch(seedId, {
      ...identity,
      targetId: playableId,
      trackIds: [playableId],
      expectedChangeId: previous,
    })
    const [playable] = (await getLastfmSimilar(input)).items
    expect(playable).toMatchObject({
      state: 'library',
      library: { id: playableId },
      track: { id: playableId, spotifyTrackId },
      spotify: null,
      spotifySource: null,
      matchReview: { decision: { targetId: playableId } },
    })
    const opted = playable?.matchReview?.decision?.changeId
    if (!opted) throw new Error('Missing replacement library choice')

    await undoSimilarTrackMatch(seedId, {
      ...identity,
      expectedChangeId: opted,
    })
    const [restored] = (await getLastfmSimilar(input)).items
    expect(restored).toMatchObject({
      ...manual,
      matchReview: { decision: null },
    })
  } finally {
    await fixture
      .delete(schema.similarMatchDecision)
      .where(
        and(
          eq(schema.similarMatchDecision.source, 'lastfm'),
          eq(schema.similarMatchDecision.seedTrackId, seedId),
        ),
      )
    await fixture
      .delete(schema.spotifyCodeLookup)
      .where(
        and(
          eq(schema.spotifyCodeLookup.codeType, 'lastfm'),
          eq(schema.spotifyCodeLookup.code, lastfmPath),
        ),
      )
  }
  expect(request).not.toHaveBeenCalled()
})

it('honours an explicit Last.fm owner ahead of other recorded-name links', async () => {
  const name = {
    username: 'fixture-manual-account',
    artistKey: 'fixture quartet',
    trackKey: 'fixture track',
  }
  const scrobbleSource = and(
    eq(schema.lastfmTrackSource.username, name.username),
    eq(schema.lastfmTrackSource.artistKey, name.artistKey),
    eq(schema.lastfmTrackSource.trackKey, name.trackKey),
  )
  await fixture
    .insert(schema.lastfmTrackSource)
    .values({ ...name, trackMediaItemId: preferredId })
  await fixture.insert(schema.lastfmTrackLink).values(
    [playableId, rejectedId].map((trackMediaItemId) => ({
      ...name,
      trackMediaItemId,
      strategy: 'exact',
    })),
  )
  try {
    const [ambiguous] = (await getLastfmSimilar({ id: seedId })).items
    expect(ambiguous).toMatchObject(provisional)
    expect(ambiguous?.matchReview?.basis).toBe('lastfm-scrobble')
    await fixture
      .update(schema.lastfmTrackSource)
      .set({ manuallyMatched: true })
      .where(scrobbleSource)
    const [matched] = (await getLastfmSimilar({ id: seedId })).items
    expect(matched).toMatchObject({
      state: 'library',
      library: { id: preferredId },
    })
    expect(matched?.matchReview).toBeUndefined()
    expect(
      await findStoredLastfmMatchReview(fixture, seedId, lastfmPath),
    ).toBeNull()
  } finally {
    await fixture.delete(schema.lastfmTrackSource).where(scrobbleSource)
    await fixture
      .delete(schema.lastfmTrackLink)
      .where(
        and(
          eq(schema.lastfmTrackLink.username, name.username),
          eq(schema.lastfmTrackLink.artistKey, name.artistKey),
          eq(schema.lastfmTrackLink.trackKey, name.trackKey),
        ),
      )
  }
})

it('reads the saved match by source and keeps past and current candidates alongside the kept track', async () => {
  const archivedEvent = {
    id: 'archived-listening',
    username: 'fixture-account',
    artistKey: 'fixture quartet',
    trackKey: 'older name',
    artistName: artist,
    trackName: 'Older name',
    listenedAt: new Date('2026-01-01T12:00:00Z'),
  }
  const laterEvent = {
    ...archivedEvent,
    id: 'later-listening',
    trackKey: 'later name',
    trackName: 'Later name',
    listenedAt: new Date('2026-01-03T12:00:00Z'),
  }
  await fixture
    .insert(schema.lastfmScrobble)
    .values([archivedEvent, laterEvent])
  await fixture.insert(schema.lastfmTrackSource).values(
    [archivedEvent, laterEvent].map(({ username, artistKey, trackKey }) => ({
      username,
      artistKey,
      trackKey,
      trackMediaItemId: hiddenId,
    })),
  )
  await fixture.insert(schema.lastfmTrackLink).values({
    username: archivedEvent.username,
    artistKey: archivedEvent.artistKey,
    trackKey: archivedEvent.trackKey,
    trackMediaItemId: preferredId,
    strategy: 'exact',
  })
  const decision = {
    targetId: preferredId,
    trackIds: [preferredId, hiddenId],
    changeId: 'fixture-merge',
    scrobbles: 2,
  }
  await fixture.insert(schema.similarMatchDecision).values({
    source: 'tidal',
    seedTrackId: seedId,
    suggestionKey: tidalId,
    targetId: decision.targetId,
    trackIds: decision.trackIds,
    revision: decision.changeId,
    basis: 'isrc',
    value: isrc,
  })

  const tidal = await getTidalSimilar({
    kind: 'tracks',
    id: seedId,
    browse: true,
  })
  expect(tidal.items[0]).toMatchObject({
    state: 'library',
    library: { id: preferredId },
    libraryMatch: { basis: 'isrc', value: isrc },
    track: {
      id: preferredId,
      spotifyTrackId: null,
      scrobbles: 2,
      listeningTimes: [
        archivedEvent.listenedAt.getTime(),
        laterEvent.listenedAt.getTime(),
      ],
      lastListenedAt: laterEvent.listenedAt.toISOString(),
    },
    matchReview: {
      targetId: preferredId,
      decision,
      candidates: expect.arrayContaining([
        expect.objectContaining(provisional.matchReview.candidates[0]),
        expect.objectContaining({ id: playableId, spotifyTrackId }),
        expect.objectContaining({
          id: hiddenId,
          albumName: 'Archived release',
        }),
      ]),
    },
  })
  expect(tidal.items[1]).toMatchObject(provisional)
  expect((await getLastfmSimilar({ id: seedId })).items[0]).toMatchObject(
    provisional,
  )
  expect(
    (await findStoredTidalMatchReview(fixture, seedId, tidalId))?.decision,
  ).toBeNull()
  expect(request).not.toHaveBeenCalled()
})
