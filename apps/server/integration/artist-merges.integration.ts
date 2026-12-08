import '@hono/zod-openapi'
import { randomUUID } from 'node:crypto'
import { asc, eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import pg from 'pg'
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import {
  ArtistQuerySchema,
  ArtistTrackQuerySchema,
} from '@repo/schemas/creators'
import { LibraryChangeListQuerySchema } from '@repo/schemas/library-changes'
import { env } from '@/env'
import { albumNameKey } from '@/lib/album-import-candidates'
import { createStableId } from '@/lib/media-utils'
import * as schema from '@/schemas/db'

const database = 'artist_merges_' + randomUUID().replaceAll('-', '')
const connection = {
  host: env.DATABASE_HOST,
  port: env.DATABASE_PORT,
  user: env.DATABASE_USER,
  password: env.DATABASE_PASSWORD,
}
const admin = new pg.Client({ ...connection, database: env.DATABASE_NAME })
const pool = new pg.Pool({ ...connection, database })
const fixture = drizzle(pool, { schema })

vi.mock('@/lib/db', () => ({
  get db() {
    return fixture
  },
}))

import { mergeArtists } from '@/services/artist-merges'
import { observeTidalSuggestion } from '@/services/music-catalog-observations'
import {
  reconcileTidalJobArtists,
  repairMatchedTidalArtists,
} from '@/services/tidal-artist-reconciliation'
import { observeCatalogMedia } from '@/services/catalog-discoveries'
import { storeSpotifyCodeLookup } from '@/services/spotify-similar-lookup'
import {
  reconcileSimilarArtistCredits,
  repairScopedSpotifyCredits,
  repairStoredSimilarArtists,
} from '@/services/catalog-artist-reconciliation'
import {
  TidalSuggestionSchema,
  SpotifyCodeMatchSchema,
} from '@repo/schemas/tidal'
import { planArtistMerge } from '@/services/artist-merge-plan'
import {
  countArtistBrowse,
  listArtistBrowsePage,
} from '@/services/artist-browse'
import { refreshArtistListeningTotals } from '@/services/artist-listening'
import {
  listCatalogObservations,
  observeCatalogOccurrences,
  promoteNativeResource,
} from '@/services/catalog-discoveries'
import { getArtist, listArtistTracks } from '@/services/creators'
import { importLastfmLibraryTracks } from '@/services/lastfm-library-tracks'
import {
  listLibraryChanges,
  redoLibraryChange,
  undoLibraryChange,
} from '@/services/library-changes'
import { replaceSpotifyTrackCredits } from '@/services/spotify-playlists'
import { repairLibrarySpotifyArtists } from '@/services/catalog-artist-identities'
import { linkScrobblesToTracks } from '@/services/track-links'

const account = 'fixture-artist-merges'
// Synthetic names: an accented artist with a Spotify profile, and the
// unaccented spelling Last.fm scrobbles create.
const KEPT = 'Fixture Beyoncé'
const SPELLING = 'Fixture Beyonce'
const keptId = 'artist-kept'
const spellingId = createStableId('artist', SPELLING.toLowerCase())
const otherId = 'artist-other'
const spotifyTrack = 'track-spotify'
const spellingAlbum = 'album-spelling'
const playlistId = 'fixture-playlist'

// Recreate the artist evidence written by older players for the repair tests.
function legacyPlaybackCredit(
  trackId: string,
  artistId: string,
  operation: 'playback' | 'playback-queue',
) {
  return fixture.insert(schema.catalogObservation).values({
    id: 'fixture-legacy-playback-credit-' + trackId,
    targetKind: 'artist',
    targetId: artistId,
    provider: 'spotify',
    operation,
    subjectKind: 'track',
    subjectId: trackId,
    relationshipRole: 'artist',
    position: 1,
  })
}

const scrobbles = (
  artistName: string,
  trackName: string,
  count: number,
  albumMediaItemId: string | null = null,
) =>
  Array.from({ length: count }, (_, index) => ({
    id: `${artistName}-${trackName}-${index}`,
    username: account,
    artistName,
    artistKey: albumNameKey(artistName),
    trackName,
    trackKey: albumNameKey(trackName),
    albumName: albumMediaItemId ? 'Spelling Album' : null,
    albumKey: albumMediaItemId ? albumNameKey('Spelling Album') : null,
    albumMediaItemId,
    listenedAt: new Date(Date.UTC(2023, 0, 1 + index)),
  }))

const credits = () =>
  fixture
    .select()
    .from(schema.mediaCredit)
    .orderBy(
      asc(schema.mediaCredit.mediaItemId),
      asc(schema.mediaCredit.artistId),
      asc(schema.mediaCredit.role),
    )

const artistRows = () =>
  fixture
    .select({
      id: schema.artist.id,
      name: schema.artist.name,
      mergedIntoId: schema.artist.mergedIntoId,
      scrobbleCount: schema.artist.scrobbleCount,
    })
    .from(schema.artist)
    .orderBy(asc(schema.artist.id))

const artistOf = async (id: string) =>
  (await artistRows()).find((row) => row.id === id)

const browseIds = async () => {
  const query = ArtistQuerySchema.parse({ size: 100 })
  const [page, count] = await Promise.all([
    listArtistBrowsePage(query),
    countArtistBrowse(query),
  ])
  return {
    ids: page.items.map((item) => item.id).sort(),
    count: count.totalCount,
  }
}

const artistChanges = (recordId?: string) =>
  listLibraryChanges(
    LibraryChangeListQuerySchema.parse({ kind: 'artist', recordId }),
  )

async function addProfile(
  artistId: string,
  provider: string,
  externalId: string,
) {
  const id = `${artistId}-${provider}`
  await fixture.insert(schema.artistProviderSnapshot).values({
    id,
    artistId,
    provider,
    payload: {},
    normalizedData: { externalId, tags: [] },
  })
  await fixture
    .insert(schema.artistProviderCurrentState)
    .values({ artistId, provider, latestSnapshotId: id })
}

async function addArtist(id: string, name: string, items: string[]) {
  await fixture.insert(schema.artist).values({ id, name, sortName: name })
  await fixture.insert(schema.mediaItem).values(
    items.map((item) => ({
      id: item,
      slug: item,
      title: item,
      mediaType: 'track',
      sourceLabel: 'spotify',
    })),
  )
  await fixture.insert(schema.libraryTrack).values(
    items.map((mediaItemId) => ({
      mediaItemId,
      spotifyTrackId: mediaItemId.replace(/\W/g, '').padEnd(22, '0'),
    })),
  )
  // A Spotify track stays in the library through its playlist entry.
  await fixture.insert(schema.playlistItem).values(
    items.map((mediaItemId, position) => ({
      playlistId,
      mediaItemId,
      position,
      addedAt: new Date('2024-01-01'),
    })),
  )
  await fixture.insert(schema.mediaCredit).values(
    items.map((mediaItemId) => ({
      mediaItemId,
      artistId: id,
      role: 'artist',
    })),
  )
}

const mockFetch = vi.fn<typeof fetch>(async () => {
  throw new Error('Unexpected provider request')
})
let created = false
const owner = 'fixture-owner'
const readDecisions = () => fixture.select().from(schema.matchDecision)

beforeAll(async () => {
  vi.stubGlobal('fetch', mockFetch)
  await admin.connect()
  await admin.query('create database ' + database)
  created = true
  await migrate(fixture, { migrationsFolder: './drizzle' })
  await fixture
    .insert(schema.user)
    .values({ id: owner, name: 'Fixture Owner', email: 'owner@example.test' })
})
afterAll(async () => {
  await pool.end()
  if (created) await admin.query('drop database ' + database)
  await admin.end()
  vi.unstubAllGlobals()
})

beforeEach(async () => {
  await fixture.delete(schema.matchDecision)
  await fixture.delete(schema.catalogObservation)
  await fixture.delete(schema.catalogNativeAddition)
  await fixture.delete(schema.libraryChange)
  await fixture.delete(schema.libraryKeepSeparate)
  await fixture.delete(schema.lastfmScrobble)
  await fixture.delete(schema.track)
  await fixture.delete(schema.mediaItem)
  await fixture.execute('update artist set merged_into_id = null')
  await fixture.delete(schema.artist)
  await fixture.delete(schema.playlist)
  await fixture
    .insert(schema.playlist)
    .values({ id: playlistId, name: 'Fixture', kind: 'playlist' })
  await addArtist(keptId, KEPT, [spotifyTrack])
  await addProfile(keptId, 'spotify', 'spotify-kept')
  await fixture.insert(schema.mediaItem).values({
    id: spellingAlbum,
    slug: spellingAlbum,
    title: 'Spelling Album',
    mediaType: 'album',
  })
  await fixture.insert(schema.album).values({ mediaItemId: spellingAlbum })
  await fixture
    .insert(schema.lastfmScrobble)
    .values([
      ...scrobbles(SPELLING, 'Halo', 3),
      ...scrobbles(SPELLING, 'Baby Boy', 2, spellingAlbum),
    ])
  // The Last.fm import creates the spelling as an artist of its own.
  await importLastfmLibraryTracks(account)
  await linkScrobblesToTracks(account)
  await fixture.insert(schema.mediaCredit).values({
    mediaItemId: spellingAlbum,
    artistId: spellingId,
    role: 'artist',
  })
  await refreshArtistListeningTotals(fixture)
})

it('plans a merge into the artist with a Spotify profile', async () => {
  const plan = await planArtistMerge({ artistIds: [spellingId, keptId] })
  expect(plan).toMatchObject({
    targetId: keptId,
    blocked: false,
    cautions: [],
    moves: { credits: 3, albums: 1, tracks: 2, shared: 0, names: [SPELLING] },
    scrobbles: { target: 0, total: 5 },
  })
  expect(plan.artists.map(({ id, spotify }) => ({ id, spotify }))).toEqual([
    { id: keptId, spotify: true },
    { id: spellingId, spotify: false },
  ])
})

it('keeps a discovered TIDAL artist separate until a first-party recording match supplies a corroborated artist ID', async () => {
  const code = 'USABC2300001'
  const nativeId = 'A'.repeat(22)
  const suggestion = TidalSuggestionSchema.parse({
    title: 'Fixture recording',
    artists: [KEPT],
    artistCredits: [{ id: '12345', name: KEPT }],
    tidalId: '56789',
    code,
    version: null,
    durationSec: 200,
    releaseDate: null,
    url: 'https://tidal.com/track/56789',
  })
  const source = { operation: 'similar', key: 'page', position: 1 }
  const track = await fixture.transaction((tx) =>
    observeTidalSuggestion(tx, 'track', suggestion, source),
  )
  const shadow = createStableId(
    'catalog-artist',
    JSON.stringify(['tidal', '12345']),
  )
  const match = SpotifyCodeMatchSchema.parse({
    spotifyId: 'B'.repeat(22),
    url: 'https://open.spotify.com/track/' + 'B'.repeat(22),
    title: suggestion.title,
    artists: [KEPT],
    durationSec: 200,
    albumName: null,
    spotifyAlbumId: null,
    artworkUrl: null,
    trackCount: null,
  })
  const [job] = await fixture
    .insert(schema.scrapeJob)
    .values({
      id: 'fixture-lookup',
      provider: 'spotify',
      scope: {},
      options: {},
      status: 'succeeded',
    })
    .returning({ id: schema.scrapeJob.id })
  if (!job) throw new Error('Expected lookup job')
  await fixture.insert(schema.tidalSimilar).values({
    mediaItemId: spotifyTrack,
    kind: 'track',
    items: [suggestion],
    readAt: new Date(),
  })
  const lookup = {
    kind: 'track',
    key: code,
    itemId: spotifyTrack,
    jobId: job.id,
  } satisfies Omit<Parameters<typeof storeSpotifyCodeLookup>[0], 'match'>
  await storeSpotifyCodeLookup({ ...lookup, match })
  expect((await artistOf(shadow))?.mergedIntoId).toBeNull()
  await fixture
    .update(schema.artistProviderSnapshot)
    .set({ normalizedData: { tags: [], externalId: nativeId } })
    .where(eq(schema.artistProviderSnapshot.artistId, keptId))
  const identified = { ...match, artistCredits: [{ id: nativeId, name: KEPT }] }
  await storeSpotifyCodeLookup({
    ...lookup,
    match: identified,
    sonovault: { responseId: 'recording-link', fetchedAt: new Date() },
  })
  expect(
    await fixture.transaction((tx) =>
      reconcileSimilarArtistCredits(tx, [suggestion]),
    ),
  ).toBe(0)
  await storeSpotifyCodeLookup({ ...lookup, match: identified })
  expect((await artistOf(shadow))?.mergedIntoId).toBe(keptId)
  expect((await getArtist(shadow)).id).toBe(keptId)
  expect(
    (await credits())
      .filter((c) => c.mediaItemId === track)
      .map((c) => c.artistId),
  ).toEqual([keptId])
  await fixture.transaction((tx) =>
    observeTidalSuggestion(tx, 'track', suggestion, source),
  )
  expect(
    await fixture.transaction((tx) =>
      reconcileSimilarArtistCredits(tx, [suggestion]),
    ),
  ).toBe(0)
  const [change] = await fixture
    .select()
    .from(schema.libraryChange)
    .where(eq(schema.libraryChange.actor, 'automatic'))
  if (!change) throw new Error('Expected an automatic change')
  await undoLibraryChange(change.id)
  expect((await artistOf(shadow))?.mergedIntoId).toBeNull()
  expect(
    await fixture.transaction((tx) =>
      reconcileSimilarArtistCredits(tx, [suggestion]),
    ),
  ).toBe(0)
})

it('uses exact library Spotify ISRC evidence for TIDAL Similar artist repair', async () => {
  const code = 'USABC2300002'
  const spotifyArtistId = 'M'.repeat(22)
  const suggestion = TidalSuggestionSchema.parse({
    title: 'Fixture recording',
    artists: [KEPT],
    artistCredits: [{ id: '12346', name: KEPT }],
    tidalId: '56790',
    code,
    version: null,
    durationSec: 200,
    releaseDate: null,
    url: 'https://tidal.com/track/56790',
  })
  const shadow = createStableId(
    'catalog-artist',
    JSON.stringify(['tidal', '12346']),
  )
  await fixture.transaction((tx) =>
    observeTidalSuggestion(tx, 'track', suggestion, {
      operation: 'similar',
      key: 'isrc',
      position: 1,
    }),
  )
  await fixture.insert(schema.tidalSimilar).values({
    mediaItemId: spotifyTrack,
    kind: 'track',
    items: [suggestion],
    readAt: new Date(),
  })
  await fixture
    .update(schema.artistProviderSnapshot)
    .set({ normalizedData: { tags: [], externalId: spotifyArtistId } })
    .where(eq(schema.artistProviderSnapshot.artistId, keptId))
  await fixture
    .update(schema.mediaItem)
    .set({
      title: suggestion.title,
      inLibrary: true,
      metadata: { spotifyArtistCredits: [{ id: spotifyArtistId, name: KEPT }] },
    })
    .where(eq(schema.mediaItem.id, spotifyTrack))
  await fixture
    .update(schema.libraryTrack)
    .set({ durationSec: 201, spotifyTrackId: 'N'.repeat(22) })
    .where(eq(schema.libraryTrack.mediaItemId, spotifyTrack))
  const ref = {
    id: 'fixture-tidal-similar-isrc',
    mediaItemId: spotifyTrack,
    provider: 'spotify',
    referenceType: 'isrc',
    externalId: code,
    metadata: { source: 'spotify-track-lookup', rejected: true },
  }
  await fixture.insert(schema.providerReference).values(ref)
  expect(await repairStoredSimilarArtists(false, fixture)).toBe(0)
  await fixture
    .update(schema.providerReference)
    .set({ metadata: { source: 'spotify-track-lookup' } })
    .where(eq(schema.providerReference.id, ref.id))
  expect(
    await fixture.transaction((tx) =>
      reconcileSimilarArtistCredits(tx, [{ ...suggestion, version: 'Live' }]),
    ),
  ).toBe(0)

  const otherCode = 'USABC2300003'
  const otherTrack = 'fixture-other-isrc-track'
  const otherSuggestion = {
    ...suggestion,
    title: 'Other fixture recording',
    tidalId: '56791',
    code: otherCode,
  }
  const reconcile = () =>
    fixture.transaction((tx) => reconcileSimilarArtistCredits(tx, [suggestion]))
  const setSuggestions = (items: (typeof suggestion)[]) =>
    fixture
      .update(schema.tidalSimilar)
      .set({ items })
      .where(eq(schema.tidalSimilar.mediaItemId, spotifyTrack))

  await fixture.insert(schema.spotifyCodeLookup).values({
    codeType: 'isrc',
    code: otherCode,
    spotifyId: 'O'.repeat(22),
    source: 'spotify',
    searchedAt: new Date(),
    result: {
      spotifyId: 'O'.repeat(22),
      url: `https://open.spotify.com/track/${'O'.repeat(22)}`,
      title: otherSuggestion.title,
      artists: [KEPT],
      artistCredits: [{ id: 'P'.repeat(22), name: KEPT }],
      durationSec: 200,
      albumName: null,
      spotifyAlbumId: null,
      artworkUrl: null,
      trackCount: null,
    },
  })
  await setSuggestions([suggestion, otherSuggestion])
  expect(await reconcile()).toBe(0)
  await fixture
    .delete(schema.spotifyCodeLookup)
    .where(eq(schema.spotifyCodeLookup.code, otherCode))

  await fixture.insert(schema.mediaItem).values({
    id: otherTrack,
    slug: otherTrack,
    title: otherSuggestion.title,
    mediaType: 'track',
    inLibrary: true,
    metadata: { spotifyArtistCredits: [{ id: spotifyArtistId, name: KEPT }] },
  })
  await fixture.insert(schema.libraryTrack).values({
    mediaItemId: otherTrack,
    durationSec: 200,
    spotifyTrackId: 'O'.repeat(22),
  })
  await fixture
    .insert(schema.mediaCredit)
    .values({ mediaItemId: otherTrack, artistId: keptId, role: 'artist' })
  const secondRef = {
    ...ref,
    id: 'fixture-other-isrc',
    mediaItemId: otherTrack,
    metadata: { source: 'spotify-track-lookup' },
  }
  await fixture.insert(schema.providerReference).values(secondRef)
  expect(await reconcile()).toBe(0)
  await fixture
    .update(schema.providerReference)
    .set({ externalId: otherCode })
    .where(eq(schema.providerReference.id, secondRef.id))
  await setSuggestions([
    suggestion,
    { ...otherSuggestion, artistCredits: [{ id: '12347', name: KEPT }] },
  ])
  expect(await reconcile()).toBe(0)
  await setSuggestions([suggestion])
  const alternateBilling = 'Fixture Artist Alias'
  await fixture
    .update(schema.mediaItem)
    .set({
      metadata: {
        spotifyArtistCredits: [{ id: spotifyArtistId, name: alternateBilling }],
      },
    })
    .where(eq(schema.mediaItem.id, otherTrack))
  await fixture
    .update(schema.mediaCredit)
    .set({ creditedAs: alternateBilling })
    .where(eq(schema.mediaCredit.mediaItemId, otherTrack))
  await fixture.insert(schema.tidalSimilar).values({
    mediaItemId: otherTrack,
    kind: 'track',
    items: [
      {
        ...otherSuggestion,
        artists: [alternateBilling],
        artistCredits: [{ id: '12347', name: alternateBilling }],
      },
    ],
    readAt: new Date(),
  })
  expect(await reconcile()).toBe(0)
  await fixture
    .delete(schema.tidalSimilar)
    .where(eq(schema.tidalSimilar.mediaItemId, otherTrack))

  await fixture
    .update(schema.tidalSimilar)
    .set({ items: [{ title: 'Incomplete legacy item' }, suggestion] })
    .where(eq(schema.tidalSimilar.mediaItemId, spotifyTrack))
  expect(await repairStoredSimilarArtists(false, fixture)).toBe(1)
  expect((await artistOf(shadow))?.mergedIntoId).toBeNull()
  await setSuggestions([])
  const jobId = 'older-similar-artists'
  await fixture.insert(schema.scrapeJob).values({
    id: jobId,
    provider: 'tidal',
    scope: {},
    status: 'succeeded',
    options: { task: 'tidal-similar', itemId: spotifyTrack },
  })
  const text = JSON.stringify({
    data: [{ type: 'tracks', id: suggestion.tidalId }],
    included: [
      {
        type: 'tracks',
        id: suggestion.tidalId,
        attributes: {
          title: suggestion.title,
          isrc: code,
          duration: 'PT3M20S',
        },
        relationships: {
          artists: { data: [{ type: 'artists', id: '12346' }] },
        },
      },
      { type: 'artists', id: '12346', attributes: { name: KEPT } },
    ],
  })
  await fixture.insert(schema.providerResponse).values({
    id: 'older-similar-artist-receipt',
    jobId,
    provider: 'tidal',
    attempt: 1,
    ordinal: 1,
    phase: 'task',
    method: 'GET',
    status: 200,
    requestUrl:
      'https://openapi.tidal.com/v2/tracks/999/relationships/similarTracks',
    bodyState: 'captured',
    body: { state: 'captured', text },
    retainedBytes: Buffer.byteLength(text),
  })
  expect(await repairStoredSimilarArtists(true, fixture)).toBe(1)
  expect((await artistOf(shadow))?.mergedIntoId).toBe(keptId)
  expect(await repairStoredSimilarArtists(true, fixture)).toBe(0)
})

it('corroborates a legacy ISRC with the exact Spotify search retained for the recording', async () => {
  const code = 'USABC2300004'
  const spotifyArtistId = 'Q'.repeat(22)
  const spotifyTrackId = 'R'.repeat(22)
  const artistCredits = [{ id: spotifyArtistId, name: KEPT }]
  const suggestion = TidalSuggestionSchema.parse({
    title: 'Recorded fixture',
    artists: [KEPT],
    artistCredits: [{ id: '12348', name: KEPT }],
    tidalId: '56792',
    code,
    version: null,
    durationSec: 200,
    releaseDate: null,
    url: 'https://tidal.com/track/56792',
  })
  await fixture.transaction((tx) =>
    observeTidalSuggestion(tx, 'track', suggestion, {
      operation: 'similar',
      key: 'legacy-isrc',
      position: 1,
    }),
  )
  await fixture
    .update(schema.artistProviderSnapshot)
    .set({ normalizedData: { tags: [], externalId: spotifyArtistId } })
    .where(eq(schema.artistProviderSnapshot.artistId, keptId))
  await fixture
    .update(schema.mediaItem)
    .set({
      inLibrary: true,
      title: suggestion.title,
      metadata: { spotifyArtistCredits: artistCredits },
    })
    .where(eq(schema.mediaItem.id, spotifyTrack))
  await fixture
    .update(schema.libraryTrack)
    .set({ spotifyTrackId, durationSec: 200 })
    .where(eq(schema.libraryTrack.mediaItemId, spotifyTrack))
  const ref = {
    id: 'fixture-generic-isrc',
    mediaItemId: spotifyTrack,
    provider: 'spotify',
    referenceType: 'isrc',
    externalId: code,
    metadata: { source: 'library-track' },
  }
  await fixture.insert(schema.providerReference).values(ref)
  const reconcile = () =>
    fixture.transaction((tx) => reconcileSimilarArtistCredits(tx, [suggestion]))
  expect(await reconcile()).toBe(0)

  const job = 'fixture-search-legacy-isrc'
  const log = 'fixture-search-legacy-isrc-result'
  const jobOptions = {
    task: 'spotify-track-search',
    trackId: 'fixture-source-track',
    acceptedSpotifyTrackId: spotifyTrackId,
  }
  const candidate = {
    spotifyTrackId,
    isrc: code,
    title: suggestion.title,
    artists: [KEPT],
    artistCredits,
    durationSec: 200,
    albumName: null,
    spotifyAlbumId: null,
    artworkUrl: null,
    spotifyUrl: 'https://open.spotify.com/track/' + spotifyTrackId,
  }
  const diagnostics = (results: (typeof candidate)[]) => ({
    diagnostics: [
      {
        kind: 'spotify-track-search',
        query: 'fixture search',
        candidates: results,
      },
    ],
  })
  await fixture.insert(schema.scrapeJob).values({
    id: job,
    provider: 'spotify',
    status: 'succeeded',
    scope: {},
    options: jobOptions,
  })
  await fixture.insert(schema.scrapeJobLog).values({
    id: log,
    jobId: job,
    level: 'info',
    message: 'Fixture search results',
    metadata: diagnostics([candidate]),
  })
  expect(await reconcile()).toBe(0)
  await fixture
    .update(schema.scrapeJob)
    .set({ options: { ...jobOptions, acceptedTrackId: spotifyTrack } })
    .where(eq(schema.scrapeJob.id, job))
  for (const altered of [
    { ...candidate, isrc: 'USABC2300005' },
    { ...candidate, spotifyTrackId: 'S'.repeat(22) },
    { ...candidate, title: 'Recorded fixture (Live)' },
    { ...candidate, durationSec: 203 },
    { ...candidate, artistCredits: [{ id: 'S'.repeat(22), name: KEPT }] },
  ]) {
    await fixture
      .update(schema.scrapeJobLog)
      .set({ metadata: diagnostics([altered]) })
      .where(eq(schema.scrapeJobLog.id, log))
    expect(await reconcile()).toBe(0)
  }
  await fixture
    .update(schema.scrapeJobLog)
    .set({ metadata: diagnostics([candidate]) })
    .where(eq(schema.scrapeJobLog.id, log))
  expect(await reconcile()).toBe(1)
  expect(await reconcile()).toBe(0)
  expect(
    await fixture.query.providerReference.findFirst({
      where: eq(schema.providerReference.id, ref.id),
    }),
  ).toMatchObject(ref)
})

it('keeps a manually merged provisional artist credit on the survivor when its recording is discovered again', async () => {
  const media = {
    kind: 'track',
    title: 'Fixture provisional',
    provider: 'spotify',
    referenceType: 'track',
    externalId: 'C'.repeat(22),
    credits: [{ name: KEPT }],
  } satisfies Parameters<typeof observeCatalogMedia>[1]
  const source = {
    provider: 'spotify',
    operation: 'playback',
    occurrenceKey: 'fixture-provisional',
  }
  const track = await fixture.transaction((tx) =>
    observeCatalogMedia(tx, media, source),
  )
  const [credit] = (await credits()).filter((c) => c.mediaItemId === track)
  if (!credit) throw new Error('Expected provisional credit')
  await promoteNativeResource('artist', credit.artistId)
  await mergeArtists({
    artistIds: [credit.artistId, keptId],
    targetId: keptId,
    follow: false,
    reviewed: true,
  })
  await fixture.transaction((tx) => observeCatalogMedia(tx, media, source))
  expect(
    (await credits())
      .filter((c) => c.mediaItemId === track)
      .map((c) => c.artistId),
  ).toEqual([keptId])
  expect((await getArtist(credit.artistId)).inLibrary).toBe(true)
  expect(await promoteNativeResource('artist', keptId)).toEqual({
    mediaItemId: keptId,
    created: false,
  })
})

it.each(['profile', 'catalog credit', 'reordered collaboration'])(
  'repairs an old TIDAL artist link using a directly matched recording and its Spotify %s',
  async (identity) => {
    const nativeId = 'F'.repeat(22)
    const collaboration = identity === 'reordered collaboration'
    const guest = { id: 'H'.repeat(22), name: 'Fixture Guest' }
    const jobId = `fixture-tidal-evidence-${identity}`
    const responseId = `fixture-tidal-capture-${identity}`
    const item = TidalSuggestionSchema.parse({
      title: 'Discovered fixture',
      artists: [KEPT],
      artistCredits: [{ id: '901', name: KEPT }],
      tidalId: '902',
      code: null,
      version: null,
      durationSec: null,
      releaseDate: null,
      url: 'https://tidal.com/track/902',
    })
    const shadow = createStableId(
      'catalog-artist',
      JSON.stringify(['tidal', '901']),
    )
    const outside = await fixture.transaction((tx) =>
      observeTidalSuggestion(tx, 'track', item, {
        operation: 'similar',
        key: 'fixture',
        position: 1,
      }),
    )
    const [recording] = await fixture
      .select()
      .from(schema.mediaItem)
      .where(eq(schema.mediaItem.id, spotifyTrack))
    if (!recording) throw new Error('Missing fixture recording')
    await fixture
      .update(schema.mediaItem)
      .set({
        metadata: {
          spotifyArtistCredits: [
            { id: nativeId, name: KEPT },
            ...(collaboration ? [guest] : []),
          ],
        },
      })
      .where(eq(schema.mediaItem.id, spotifyTrack))
    if (collaboration) {
      await fixture
        .insert(schema.artist)
        .values({ id: otherId, name: guest.name, sortName: guest.name })
      await fixture.insert(schema.mediaCredit).values({
        artistId: otherId,
        mediaItemId: spotifyTrack,
        role: 'artist',
        billingOrder: 1,
      })
      await addProfile(otherId, 'spotify', guest.id)
    }
    if (identity !== 'catalog credit') {
      await fixture
        .update(schema.artistProviderSnapshot)
        .set({ normalizedData: { tags: [], externalId: nativeId } })
        .where(eq(schema.artistProviderSnapshot.artistId, keptId))
    } else {
      await fixture.delete(schema.artistProviderSnapshot)
      await fixture
        .update(schema.artist)
        .set({ catalogProvider: 'spotify', catalogExternalId: nativeId })
        .where(eq(schema.artist.id, keptId))
    }
    await fixture
      .update(schema.libraryTrack)
      .set({ spotifyTrackId: 'G'.repeat(22) })
      .where(eq(schema.libraryTrack.mediaItemId, spotifyTrack))
    await fixture.insert(schema.scrapeJob).values({
      id: jobId,
      provider: 'tidal',
      scope: {},
      options: {},
      status: 'succeeded',
    })
    const text = JSON.stringify({
      data: [],
      included: [
        {
          type: 'tracks',
          id: '903',
          attributes: { title: recording.title },
          relationships: {
            artists: {
              data: [
                ...(collaboration ? [{ id: '905', type: 'artists' }] : []),
                { id: '901', type: 'artists' },
              ],
            },
          },
        },
        { id: '901', type: 'artists', attributes: { name: KEPT } },
        ...(collaboration
          ? [{ id: '905', type: 'artists', attributes: { name: guest.name } }]
          : []),
      ],
    })
    await fixture.insert(schema.providerResponse).values({
      id: responseId,
      jobId,
      provider: 'tidal',
      attempt: 1,
      ordinal: 1,
      phase: 'task',
      method: 'GET',
      status: 200,
      bodyState: 'captured',
      retainedBytes: Buffer.byteLength(text),
      body: { state: 'captured', text },
    })
    expect(await repairMatchedTidalArtists(false, fixture)).toBe(0)
    await fixture.insert(schema.providerReference).values({
      id: 'fixture-accepted-tidal',
      mediaItemId: spotifyTrack,
      provider: 'tidal',
      referenceType: 'track',
      externalId: '903',
      isPrimary: true,
      metadata: { source: 'tidal-track-match' },
    })
    if (identity === 'catalog credit') {
      await addProfile(spellingId, 'spotify', nativeId)
      expect(await repairMatchedTidalArtists(false, fixture)).toBe(0)
      await fixture
        .delete(schema.artistProviderSnapshot)
        .where(eq(schema.artistProviderSnapshot.artistId, spellingId))
    }
    expect(await repairMatchedTidalArtists(false, fixture)).toBe(1)
    expect((await artistOf(shadow))?.mergedIntoId).toBeNull()
    if (identity === 'catalog credit')
      await fixture.transaction((tx) => reconcileTidalJobArtists(tx, jobId))
    else expect(await repairMatchedTidalArtists(true, fixture)).toBe(1)
    expect((await getArtist(shadow)).id).toBe(keptId)
    expect(
      (await credits()).find((c) => c.mediaItemId === outside)?.artistId,
    ).toBe(keptId)
    expect(
      (await listCatalogObservations(shadow, { page: 1, size: 20 }, 'artist'))
        .items,
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          responseId,
          subjectId: spotifyTrack,
        }),
      ]),
    )
    expect(await repairMatchedTidalArtists(true, fixture)).toBe(0)
  },
)

it('uses a library recording’s Spotify artist ID across discoveries without a separately scraped artist profile', async () => {
  const nativeId = 'P'.repeat(22)
  await fixture.delete(schema.artistProviderCurrentState)
  await fixture
    .update(schema.mediaItem)
    .set({
      metadata: { spotifyArtistCredits: [{ id: nativeId, name: KEPT }] },
    })
    .where(eq(schema.mediaItem.id, spotifyTrack))
  for (const [position, name] of [KEPT, 'Fixture renamed artist'].entries()) {
    const id = await fixture.transaction((tx) =>
      observeCatalogMedia(
        tx,
        {
          kind: 'track',
          provider: 'spotify',
          referenceType: 'track',
          title: 'Fixture recording',
          externalId: String(position).repeat(22),
          credits: [{ externalId: nativeId, name }],
        },
        { provider: 'spotify', operation: 'playback', occurrenceKey: name },
      ),
    )
    expect(
      (await credits())
        .filter((c) => c.mediaItemId === id)
        .map((c) => c.artistId),
    ).toEqual([keptId])
  }
})

it('previews and journals a scoped name-only discovery only when the exact recording supplies its artist identifier', async () => {
  const media = {
    kind: 'track',
    provider: 'spotify',
    title: 'Fixture source',
    referenceType: 'track',
    externalId: 'D'.repeat(22),
    credits: [{ name: KEPT }],
  } satisfies Parameters<typeof observeCatalogMedia>[1]
  const source = {
    provider: 'spotify',
    operation: 'playback',
    occurrenceKey: 'fixture-repair',
  }
  const track = await fixture.transaction((tx) =>
    observeCatalogMedia(tx, media, source),
  )
  const [credit] = (await credits()).filter((c) => c.mediaItemId === track)
  if (!credit) throw new Error('Expected provisional credit')
  await legacyPlaybackCredit(track, credit.artistId, 'playback')
  expect(await repairScopedSpotifyCredits(false, fixture)).toBe(0)
  const externalId = 'E'.repeat(22)
  await fixture
    .update(schema.mediaItem)
    .set({
      metadata: { spotifyArtistCredits: [{ id: externalId, name: KEPT }] },
    })
    .where(eq(schema.mediaItem.id, track))
  await fixture
    .update(schema.artistProviderSnapshot)
    .set({ normalizedData: { tags: [], externalId } })
    .where(eq(schema.artistProviderSnapshot.artistId, keptId))
  expect(await repairScopedSpotifyCredits(false, fixture)).toBe(1)
  expect((await artistOf(credit.artistId))?.mergedIntoId).toBeNull()
  expect(await repairScopedSpotifyCredits(true, fixture)).toBe(1)
  expect((await getArtist(credit.artistId)).id).toBe(keptId)
  expect(await repairScopedSpotifyCredits(true, fixture)).toBe(0)
})

it('recovers a queue artist from the exact track in a stored legacy Spotify album', async () => {
  const nativeId = 'R'.repeat(22)
  const recordingId = 'J'.repeat(22)
  const id = await fixture.transaction((tx) =>
    observeCatalogMedia(
      tx,
      {
        kind: 'track',
        provider: 'spotify',
        referenceType: 'track',
        externalId: recordingId,
        title: 'Fixture legacy recording',
        credits: [{ name: KEPT }],
        albumId: spellingAlbum,
      },
      {
        provider: 'spotify',
        operation: 'playback-queue',
        occurrenceKey: recordingId,
      },
    ),
  )
  const [old] = (await credits()).filter((c) => c.mediaItemId === id)
  if (!old) throw new Error('Missing queue artist')
  await legacyPlaybackCredit(id, old.artistId, 'playback-queue')
  await fixture.insert(schema.mediaItem).values({
    id: 'legacy-film-role',
    slug: 'legacy-film-role',
    title: 'Fixture performer film',
    mediaType: 'film',
  })
  await fixture.insert(schema.mediaCredit).values({
    mediaItemId: 'legacy-film-role',
    artistId: keptId,
    role: 'actor',
  })
  await fixture
    .update(schema.artistProviderSnapshot)
    .set({ normalizedData: { tags: [], externalId: nativeId } })
    .where(eq(schema.artistProviderSnapshot.artistId, keptId))
  await fixture.insert(schema.providerCurrentState).values({
    id: 'fixture-legacy-album',
    mediaItemId: spellingAlbum,
    provider: 'spotify',
    status: 'ready',
    checksum: 'fixture',
    payload: {
      spotify: {
        tracks: {
          items: [
            {
              id: 'K'.repeat(22),
              artists: [{ id: 'V'.repeat(22), name: KEPT }],
            },
            {
              id: recordingId,
              artists: [
                { id: nativeId, name: KEPT },
                { id: 'G'.repeat(22), name: 'Fixture guest' },
              ],
            },
          ],
        },
      },
    },
  })
  expect(await repairScopedSpotifyCredits(true, fixture)).toBe(1)
  expect((await artistOf(old.artistId))?.mergedIntoId).toBe(keptId)
})

it('repairs scoped Spotify billing only from exact and consistent retained recording evidence', async () => {
  const nativeId = 'R'.repeat(22)
  const otherId = 'X'.repeat(22)
  const releaseId = 'A'.repeat(22)
  const playlistId = 'P'.repeat(22)
  const cases = [
    'snapshot',
    'lookup',
    'track',
    'search',
    'playlist',
    'album',
    'conflict',
    'nested',
    'wrong-slot',
    'wrong-track',
    'invalid',
  ]
  const evidence = new Map<
    string,
    { id: string; spotifyId: string; artistId: string }
  >()
  for (const [index, name] of cases.entries()) {
    const spotifyId = `recording${String(index).padStart(2, '0')}`.padEnd(
      22,
      '0',
    )
    const id = await fixture.transaction((tx) =>
      observeCatalogMedia(
        tx,
        {
          kind: 'track',
          provider: 'spotify',
          referenceType: 'track',
          externalId: spotifyId,
          title: name,
          credits: [{ name: KEPT }],
          albumId: name === 'snapshot' ? spellingAlbum : undefined,
        },
        {
          provider: 'spotify',
          operation: 'playback-queue',
          occurrenceKey: spotifyId,
        },
      ),
    )
    const [credit] = (await credits()).filter((row) => row.mediaItemId === id)
    if (!credit) throw new Error('Expected a scoped artist credit')
    await legacyPlaybackCredit(id, credit.artistId, 'playback-queue')
    evidence.set(name, { id, spotifyId, artistId: credit.artistId })
  }
  const entry = (name: string) => {
    const track = evidence.get(name)
    if (!track) throw new Error(`Missing fixture ${name}`)
    return track
  }
  const song = (name: string, artistId = nativeId) => ({
    id: entry(name).spotifyId,
    artists: [{ id: artistId, name: KEPT }],
  })
  await fixture
    .update(schema.artistProviderSnapshot)
    .set({ normalizedData: { tags: [], externalId: nativeId } })
    .where(eq(schema.artistProviderSnapshot.artistId, keptId))
  await fixture.insert(schema.providerSnapshot).values({
    id: 'fixture-scoped-album-snapshot',
    mediaItemId: spellingAlbum,
    provider: 'spotify',
    source: 'legacy-import',
    checksum: 'fixture',
    normalizedData: {},
    payload: { spotify: { tracks: { items: [song('snapshot')] } } },
  })
  await fixture.insert(schema.spotifyCodeLookup).values(
    ['lookup', 'conflict'].map((name, index) => {
      const spotifyId = entry(name).spotifyId
      return {
        codeType: 'isrc',
        code: `USXYZ240010${index}`,
        spotifyId,
        searchedAt: new Date(),
        result: SpotifyCodeMatchSchema.parse({
          spotifyId,
          url: `https://open.spotify.com/track/${spotifyId}`,
          title: name,
          artists: [KEPT],
          artistCredits: [{ id: nativeId, name: KEPT }],
          spotifyAlbumId: null,
          albumName: null,
          durationSec: 180,
          artworkUrl: null,
          trackCount: null,
        }),
      }
    }),
  )
  await fixture.insert(schema.scrapeJob).values({
    id: 'fixture-scoped-receipts',
    provider: 'spotify',
    scope: {},
    options: {},
  })
  const sources: { name: string; path: string; body: string }[] = [
    {
      name: 'track',
      path: `tracks/${entry('track').spotifyId}`,
      body: JSON.stringify(song('track')),
    },
    {
      name: 'search',
      path: 'search?type=track',
      body: JSON.stringify({
        tracks: { items: [song('wrong-track'), song('search')] },
      }),
    },
    {
      name: 'playlist',
      path: `playlists/${playlistId}/items`,
      body: JSON.stringify({ items: [{ track: song('playlist') }] }),
    },
    {
      name: 'album',
      path: `albums/${releaseId}/tracks`,
      body: JSON.stringify({ items: [song('album')] }),
    },
    {
      name: 'conflict',
      path: 'search?type=track',
      body: JSON.stringify({ tracks: { items: [song('conflict', otherId)] } }),
    },
    {
      name: 'nested',
      path: 'search?type=track',
      body: JSON.stringify({
        tracks: { items: [{ arbitrary: song('nested') }] },
      }),
    },
    {
      name: 'wrong-slot',
      path: `tracks/${entry('wrong-slot').spotifyId}`,
      body: JSON.stringify({
        ...song('wrong-slot'),
        artists: [{ name: 'Fixture Guest' }, ...song('wrong-slot').artists],
      }),
    },
    {
      name: 'wrong-track',
      path: 'search?type=track',
      body: JSON.stringify({ tracks: { items: [song('search')] } }),
    },
    {
      name: 'invalid',
      path: 'search?type=track',
      body: '{"tracks":{"items":[',
    },
  ]
  for (const [index, { name, path, body }] of sources.entries()) {
    const receipt = `fixture-scoped-receipt-${name}`
    await fixture.insert(schema.providerResponse).values({
      id: receipt,
      jobId: 'fixture-scoped-receipts',
      provider: 'spotify',
      attempt: 1,
      ordinal: index + 1,
      phase: 'task',
      method: 'GET',
      requestUrl: `https://api.spotify.com/v1/${path}`,
      status: 200,
      bodyState: 'captured',
      retainedBytes: Buffer.byteLength(body),
      body: { state: 'captured', text: body },
    })
    await fixture.transaction((tx) =>
      observeCatalogOccurrences(tx, [
        {
          target: { kind: 'track', id: entry(name).id },
          origin: {
            provider: 'spotify',
            operation: 'provider-result',
            occurrenceKey: receipt,
            responseId: receipt,
          },
        },
      ]),
    )
  }
  const supported = [
    'snapshot',
    'lookup',
    'track',
    'search',
    'playlist',
    'album',
  ]
  expect(await repairScopedSpotifyCredits(false, fixture)).toBe(
    supported.length,
  )
  expect(await repairScopedSpotifyCredits(true, fixture)).toBe(supported.length)
  for (const name of cases)
    expect((await artistOf(entry(name).artistId))?.mergedIntoId, name).toBe(
      supported.includes(name) ? keptId : null,
    )
  expect(await repairScopedSpotifyCredits(true, fixture)).toBe(0)
})

it('merges, undoes and makes the merge again', async () => {
  const before = await credits()
  const artistsBefore = await artistRows()
  expect((await browseIds()).ids).toEqual([keptId, spellingId].sort())

  const merged = await mergeArtists(
    { artistIds: [spellingId, keptId], reviewed: false },
    owner,
  )
  const [mergeDecision, ...otherDecisions] = await readDecisions()
  expect(otherDecisions).toEqual([])
  expect(mergeDecision).toMatchObject({
    subjectKind: 'artist',
    subjectId: spellingId,
    subjectIdentity: { title: SPELLING, credits: [], year: null },
    provider: 'library',
    step: 'artist-merge',
    action: 'choose-candidate',
    origin: 'unspecified',
    chosenReferenceType: 'library-artist',
    chosenExternalId: keptId,
    chosenIdentity: { title: KEPT, credits: [], year: null },
    decidedByUserId: owner,
    details: { libraryChangeId: merged.id },
    supersededById: null,
  })
  expect(merged).toMatchObject({
    kind: 'artist',
    action: 'merge',
    target: { id: keptId, title: KEPT, exists: true },
    sources: [{ id: spellingId, title: SPELLING, exists: true }],
    details: { counts: { credit: 3, 'artist-name': 1 }, labels: [SPELLING] },
    canUndo: true,
  })
  const after = await credits()
  expect(after.filter((row) => row.artistId === spellingId)).toEqual([])
  expect(after.filter((row) => row.creditedAs === SPELLING)).toHaveLength(3)
  expect(await artistOf(spellingId)).toMatchObject({
    mergedIntoId: keptId,
    scrobbleCount: 0,
  })
  expect((await artistOf(keptId))?.scrobbleCount).toBe(5)
  expect(await browseIds()).toEqual({ ids: [keptId], count: 1 })
  // An old link reads as the artist kept.
  const read = await getArtist(spellingId)
  expect(read).toMatchObject({
    id: keptId,
    name: KEPT,
    trackCount: 3,
    albumCount: 1,
    keptNames: [{ id: spellingId, name: SPELLING }],
  })
  expect(
    (await listArtistTracks(spellingId, ArtistTrackQuerySchema.parse({})))
      .totalCount,
  ).toBe(3)
  expect((await artistChanges(spellingId)).items.map(({ id }) => id)).toEqual([
    merged.id,
  ])

  const undone = await undoLibraryChange(merged.id, undefined, {
    userId: owner,
  })
  expect(undone).toMatchObject({ canUndo: false, canRedo: true })
  expect(await credits()).toEqual(before)
  expect(await artistRows()).toEqual(artistsBefore)
  expect((await browseIds()).ids).toEqual([keptId, spellingId].sort())
  const undoDecision = (await readDecisions()).find(
    ({ action }) => action === 'undo',
  )
  expect(undoDecision).toMatchObject({
    subjectKind: 'artist',
    subjectId: keptId,
    subjectIdentity: { title: KEPT, credits: [], year: null },
    provider: 'library',
    step: 'artist-change',
    origin: 'current-match',
    decidedByUserId: owner,
    details: {
      libraryChangeId: merged.id,
      changeAction: 'merge',
      actor: 'owner',
      rule: null,
    },
  })
  expect(await readDecisions()).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        id: mergeDecision?.id,
        supersededById: undoDecision?.id,
      }),
    ]),
  )

  await redoLibraryChange(merged.id)
  expect(await credits()).toEqual(after)
  expect(await artistOf(spellingId)).toMatchObject({ mergedIntoId: keptId })
  expect((await artistOf(keptId))?.scrobbleCount).toBe(5)
  await undoLibraryChange(merged.id)
  expect(await credits()).toEqual(before)
})

it('opens both names’ Sources and adds the current artist through an old address', async () => {
  await fixture.transaction((tx) =>
    observeCatalogOccurrences(tx, [
      {
        target: { kind: 'artist', id: keptId },
        origin: {
          provider: 'spotify',
          operation: 'album-credits',
          occurrenceKey: keptId,
        },
      },
      {
        target: { kind: 'artist', id: spellingId },
        origin: {
          provider: 'lastfm',
          operation: 'scrobbled-credit',
          occurrenceKey: spellingId,
        },
      },
      {
        target: { kind: 'person', id: spellingId },
        origin: {
          provider: 'tmdb',
          operation: 'film-credits',
          occurrenceKey: spellingId,
        },
      },
    ]),
  )
  const change = await mergeArtists({
    artistIds: [spellingId, keptId],
    reviewed: false,
  })
  const sources = (id: string, kind: 'artist' | 'person') =>
    listCatalogObservations(id, { page: 1, size: 10 }, kind)
  expect((await sources(keptId, 'artist')).items).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ targetId: keptId, provider: 'spotify' }),
      expect.objectContaining({ targetId: spellingId, provider: 'lastfm' }),
    ]),
  )
  expect(await sources(spellingId, 'artist')).toMatchObject({ totalCount: 2 })
  expect(await sources(keptId, 'person')).toMatchObject({
    totalCount: 1,
    items: [{ targetId: spellingId, provider: 'tmdb' }],
  })
  expect(await promoteNativeResource('artist', spellingId)).toEqual({
    mediaItemId: keptId,
    created: true,
  })
  expect(await promoteNativeResource('artist', keptId)).toEqual({
    mediaItemId: keptId,
    created: false,
  })
  expect(await promoteNativeResource('person', spellingId)).toEqual({
    mediaItemId: keptId,
    created: true,
  })
  expect(await fixture.select().from(schema.catalogNativeAddition)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ targetKind: 'artist', targetId: keptId }),
      expect.objectContaining({ targetKind: 'person', targetId: keptId }),
    ]),
  )

  await undoLibraryChange(change.id)
  expect(await sources(keptId, 'artist')).toMatchObject({
    totalCount: 1,
    items: [{ targetId: keptId }],
  })
  expect(await sources(spellingId, 'artist')).toMatchObject({
    totalCount: 1,
    items: [{ targetId: spellingId }],
  })
  await redoLibraryChange(change.id)
  expect(await sources(spellingId, 'artist')).toMatchObject({ totalCount: 2 })
})

it('credits the artist kept when an import names the merged artist', async () => {
  const merged = await mergeArtists({
    artistIds: [spellingId, keptId],
    reviewed: false,
  })
  await fixture
    .insert(schema.lastfmScrobble)
    .values(scrobbles(SPELLING, 'Irreplaceable', 2))
  await importLastfmLibraryTracks(account)
  await fixture.transaction((tx) =>
    replaceSpotifyTrackCredits(tx, [
      { id: spotifyTrack, artists: [SPELLING, 'Fixture Guest'] },
    ]),
  )
  const now = await credits()
  const imported = now.filter((row) => row.mediaItemId !== spellingAlbum)
  expect(
    imported
      .filter((row) => row.artistId === keptId)
      .map((row) => row.creditedAs),
  ).toEqual([SPELLING, SPELLING, SPELLING, SPELLING])
  expect(now.some((row) => row.artistId === spellingId)).toBe(false)
  const guest = now.find(
    (row) => row.mediaItemId === spotifyTrack && row.artistId !== keptId,
  )
  expect(guest).toMatchObject({ billingOrder: 1, creditedAs: null })

  // Undo returns what was credited under the spelling since, too.
  await undoLibraryChange(merged.id)
  const undone = await credits()
  expect(undone.filter((row) => row.artistId === keptId)).toEqual([])
  expect(
    undone
      .filter((row) => row.artistId === spellingId)
      .map((row) => row.creditedAs),
  ).toEqual([null, null, null, null, null])
})

it('removes a credit both artists share and restores it on Undo', async () => {
  await fixture
    .update(schema.mediaCredit)
    .set({ billingOrder: 1 })
    .where(eq(schema.mediaCredit.mediaItemId, spotifyTrack))
  await fixture.insert(schema.mediaCredit).values({
    mediaItemId: spotifyTrack,
    artistId: spellingId,
    role: 'artist',
    billingOrder: 0,
  })
  const before = await credits()
  const plan = await planArtistMerge({ artistIds: [keptId, spellingId] })
  expect(plan.cautions).toEqual([{ code: 'together', items: 1 }])
  expect(plan.moves.shared).toBe(1)
  await expect(
    mergeArtists({ artistIds: [keptId, spellingId], reviewed: false }),
  ).rejects.toMatchObject({ response: { statusCode: 409 } })

  const merged = await mergeArtists({
    artistIds: [keptId, spellingId],
    reviewed: true,
  })
  expect(
    (await credits()).filter((row) => row.mediaItemId === spotifyTrack),
  ).toEqual([
    {
      mediaItemId: spotifyTrack,
      artistId: keptId,
      role: 'artist',
      billingOrder: 0,
      creditedAs: null,
    },
  ])
  await undoLibraryChange(merged.id)
  expect(await credits()).toEqual(before)
})

it('opens the review for profiles, names and a decision to keep separate', async () => {
  await addProfile(spellingId, 'spotify', 'spotify-spelling')
  // Last.fm profiles are keyed by name, so they never differ by identity.
  await addProfile(spellingId, 'lastfm', SPELLING)
  await addProfile(keptId, 'lastfm', KEPT)
  expect(
    (await planArtistMerge({ artistIds: [spellingId, keptId] })).cautions,
  ).toEqual([{ code: 'profiles', providers: ['spotify'] }])
  await expect(
    mergeArtists({ artistIds: [spellingId, keptId], reviewed: false }),
  ).rejects.toMatchObject({ response: { statusCode: 409 } })

  await addArtist(otherId, 'Fixture Other Band', ['track-other'])
  const names = await planArtistMerge({
    artistIds: [otherId, keptId],
    targetId: keptId,
  })
  expect(names.cautions).toEqual([
    { code: 'names', names: [KEPT, 'Fixture Other Band'] },
  ])
  await expect(
    mergeArtists({
      artistIds: [otherId, keptId],
      targetId: keptId,
      reviewed: false,
    }),
  ).rejects.toMatchObject({ response: { statusCode: 409 } })

  await addArtist('artist-national', 'Fixture National, The', ['track-n1'])
  await addArtist('artist-the-national', 'The Fixture National', ['track-n2'])
  const alike = await planArtistMerge({
    artistIds: ['artist-national', 'artist-the-national'],
  })
  expect(alike.cautions).toEqual([])
  await fixture.insert(schema.libraryKeepSeparate).values({
    kind: 'artist',
    lowId: 'artist-national',
    highId: 'artist-the-national',
  })
  const separate = await planArtistMerge({
    artistIds: ['artist-national', 'artist-the-national'],
  })
  expect(separate.cautions).toEqual([
    {
      code: 'separate',
      names: ['Fixture National, The', 'The Fixture National'],
    },
  ])
  await expect(
    mergeArtists({
      artistIds: ['artist-national', 'artist-the-national'],
      targetId: 'artist-the-national',
      reviewed: false,
    }),
  ).rejects.toMatchObject({ response: { statusCode: 409 } })
  const merged = await mergeArtists({
    artistIds: ['artist-national', 'artist-the-national'],
    targetId: 'artist-the-national',
    reviewed: true,
  })
  expect(await fixture.select().from(schema.libraryKeepSeparate)).toEqual([])
  await undoLibraryChange(merged.id)
  expect(
    (await fixture.select().from(schema.libraryKeepSeparate)).map(
      ({ lowId, highId }) => ({ lowId, highId }),
    ),
  ).toEqual([{ lowId: 'artist-national', highId: 'artist-the-national' }])
})

it('keeps no chains and undoes merges newest first', async () => {
  const before = await credits()
  const artistsBefore = await artistRows()
  const first = await mergeArtists({
    artistIds: [spellingId, keptId],
    reviewed: false,
  })
  const outerId = 'artist-outer'
  await addArtist(outerId, 'Fixture Beyoncé Knowles', ['track-outer'])
  const withMerged = await planArtistMerge({
    artistIds: [spellingId, outerId],
    targetId: outerId,
  })
  // The merged name counts as the artist it was merged into.
  expect(withMerged.artists.map(({ id }) => id)).toEqual([outerId, keptId])
  expect(withMerged.moves.names).toEqual([KEPT, SPELLING])
  const second = await mergeArtists({
    artistIds: [keptId, outerId],
    targetId: outerId,
    reviewed: true,
  })
  expect(await artistOf(spellingId)).toMatchObject({ mergedIntoId: outerId })
  expect(await artistOf(keptId)).toMatchObject({ mergedIntoId: outerId })
  const chained = await credits()
  expect(
    chained.filter(
      (row) => row.artistId !== outerId && row.mediaItemId !== 'track-outer',
    ),
  ).toEqual([])
  expect(
    chained
      .filter((row) => row.mediaItemId === spotifyTrack)
      .map((row) => row.creditedAs),
  ).toEqual([KEPT])

  const [blocked] = (await artistChanges(spellingId)).items.filter(
    ({ id }) => id === first.id,
  )
  expect(blocked).toMatchObject({
    canUndo: false,
    blocked:
      'The artist kept was merged into another artist since. Undo that change first.',
  })
  await expect(undoLibraryChange(first.id)).rejects.toMatchObject({
    response: {
      statusCode: 409,
      message:
        'The artist kept was merged into another artist since. Undo that change first.',
    },
  })
  await undoLibraryChange(second.id)
  expect(await artistOf(spellingId)).toMatchObject({ mergedIntoId: keptId })
  expect(await artistOf(keptId)).toMatchObject({ mergedIntoId: null })
  await undoLibraryChange(first.id)
  expect(
    (await credits()).filter((row) => row.mediaItemId !== 'track-outer'),
  ).toEqual(before)
  expect((await artistRows()).filter((row) => row.id !== outerId)).toEqual(
    artistsBefore,
  )
  // Made again oldest first, the second merge resolves no chain either.
  await redoLibraryChange(first.id)
  await redoLibraryChange(second.id)
  expect(await artistOf(spellingId)).toMatchObject({ mergedIntoId: outerId })
})

it('refuses to merge an artist with film credits', async () => {
  await fixture.insert(schema.mediaItem).values({
    id: 'film-fixture',
    slug: 'film-fixture',
    title: 'Fixture Film',
    mediaType: 'film',
  })
  await fixture.insert(schema.mediaCredit).values({
    mediaItemId: 'film-fixture',
    artistId: spellingId,
    role: 'director',
  })
  const plan = await planArtistMerge({ artistIds: [spellingId, keptId] })
  expect(plan.blocked).toBe(true)
  expect(plan.artists.find(({ id }) => id === spellingId)?.blocked).toBe('film')
  await expect(
    mergeArtists({ artistIds: [spellingId, keptId], reviewed: true }, owner),
  ).rejects.toMatchObject({ response: { statusCode: 409 } })
  expect(await artistOf(spellingId)).toMatchObject({ mergedIntoId: null })
  expect(await readDecisions()).toEqual([])
})

it('attaches an exact Spotify music identity to a film-credit holder without moving their film credit', async () => {
  await fixture.delete(schema.artistProviderCurrentState)
  const externalId = 'W'.repeat(22)
  const shadow = await fixture.transaction((tx) =>
    observeCatalogMedia(
      tx,
      {
        kind: 'track',
        provider: 'spotify',
        referenceType: 'track',
        externalId: 'S'.repeat(22),
        title: 'Fixture Spotify recording',
        credits: [{ name: KEPT, externalId }],
      },
      {
        provider: 'spotify',
        operation: 'playback',
        occurrenceKey: 'fixture-film-target',
      },
    ),
  )
  await fixture.insert(schema.mediaItem).values({
    id: 'fixture-role',
    slug: 'fixture-role',
    title: 'Fixture film',
    mediaType: 'film',
  })
  await fixture
    .insert(schema.mediaCredit)
    .values({ artistId: keptId, mediaItemId: 'fixture-role', role: 'actor' })
  await fixture
    .update(schema.mediaItem)
    .set({
      metadata: { spotifyArtistCredits: [{ id: externalId, name: KEPT }] },
    })
    .where(eq(schema.mediaItem.id, spotifyTrack))
  const before = await credits()
  expect(await repairLibrarySpotifyArtists(false, fixture)).toBe(1)
  expect(await repairLibrarySpotifyArtists(true, fixture)).toBe(1)
  const after = await credits()
  expect(after.filter((c) => c.mediaItemId === 'fixture-role')).toEqual(
    before.filter((c) => c.mediaItemId === 'fixture-role'),
  )
  expect(after.find((c) => c.mediaItemId === shadow)?.artistId).toBe(keptId)
  const [change] = (await artistChanges(keptId)).items
  if (!change) throw new Error('Expected a reversible artist correction')
  await undoLibraryChange(change.id)
  expect(await credits()).toEqual(before)
  expect(await repairLibrarySpotifyArtists(true, fixture)).toBe(0)
})
