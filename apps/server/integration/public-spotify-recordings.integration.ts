import { randomUUID } from 'node:crypto'
import { and, eq, inArray } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import pg from 'pg'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { env } from '@/env'
import type { SpotifyListingEntry } from '@/plugins/builtin/public-spotify'
import * as schema from '@/schemas/db'
import {
  newCatalogMediaId,
  type CatalogOrigin,
} from '@/services/catalog-discoveries'
import { observeSpotifyListingRecordings } from '@/services/public-spotify-recordings'

const database = `playlist_recordings_${randomUUID().replaceAll('-', '')}`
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

const origin: CatalogOrigin = {
  provider: 'social-fetch',
  operation: 'playlist-contents',
  occurrenceKey: 'synthetic-page',
}

const nativeId = () => randomUUID().replaceAll('-', '').slice(0, 22)

function occurrence(
  position: number,
  spotifyId: string | null,
  options: Partial<SpotifyListingEntry> = {},
): SpotifyListingEntry {
  return {
    position,
    spotifyId,
    title: 'Synthetic recording',
    artists: ['Synthetic artist'],
    album: null,
    spotifyAlbumId: null,
    artworkUrl: null,
    durationSec: 182,
    isrc: 'AAXXX2600001',
    unavailableReason: null,
    ...options,
  }
}

async function observe(entries: SpotifyListingEntry[], source = origin) {
  return fixture.transaction((tx) =>
    observeSpotifyListingRecordings(tx, entries, source),
  )
}

async function ownedTrack(
  spotifyTrackId: string | null,
  title = 'Synthetic recording',
) {
  const id = randomUUID()
  await fixture
    .insert(schema.mediaItem)
    .values({ id, title, slug: id, mediaType: 'track', inLibrary: true })
  await fixture
    .insert(schema.libraryTrack)
    .values({ mediaItemId: id, spotifyTrackId, durationSec: 83 })
  return id
}

async function reference(id: string, spotifyId: string, metadata = {}) {
  await fixture.insert(schema.providerReference).values({
    id: randomUUID(),
    mediaItemId: id,
    provider: 'spotify',
    referenceType: 'track',
    externalId: spotifyId,
    metadata,
  })
}

it('reuses one native shadow across repeated positions, concurrent pages and providers', async () => {
  const spotifyId = nativeId()
  const spotifyAlbumId = nativeId()
  const missingId = nativeId()
  const matchingTitle = await ownedTrack(nativeId())
  const entries = [
    occurrence(1, spotifyId, { title: null }),
    occurrence(2, null, { unavailableReason: 'Unavailable' }),
    occurrence(3, spotifyId, { album: 'Synthetic album', spotifyAlbumId }),
    occurrence(4, missingId, { unavailableReason: 'Restricted' }),
  ]
  const [first, second] = await Promise.all([
    observe(entries),
    observe(entries, { ...origin, provider: 'groundsocial' }),
  ])
  const shadowId = first[0]
  if (!shadowId) throw new Error('Missing native shadow')
  expect(shadowId).not.toBe(matchingTitle)
  expect(first).toEqual([shadowId, null, shadowId, null])
  expect(second).toEqual(first)
  expect(await observe(entries.slice(2))).toEqual([shadowId, null])
  const rows = await fixture
    .select({
      id: schema.mediaItem.id,
      inLibrary: schema.mediaItem.inLibrary,
      album: schema.libraryTrack.spotifyAlbumId,
    })
    .from(schema.libraryTrack)
    .innerJoin(
      schema.mediaItem,
      eq(schema.mediaItem.id, schema.libraryTrack.mediaItemId),
    )
    .where(inArray(schema.libraryTrack.spotifyTrackId, [spotifyId, missingId]))
  expect(rows).toEqual([
    { id: shadowId, inLibrary: false, album: spotifyAlbumId },
  ])
  const credits = await fixture
    .select({ name: schema.artist.name })
    .from(schema.mediaCredit)
    .innerJoin(schema.artist, eq(schema.artist.id, schema.mediaCredit.artistId))
    .where(eq(schema.mediaCredit.mediaItemId, shadowId))
  expect(credits).toEqual([{ name: 'Synthetic artist' }])
  expect(
    await fixture
      .select()
      .from(schema.catalogAddition)
      .where(eq(schema.catalogAddition.mediaItemId, shadowId)),
  ).toEqual([])
})

it('preserves owned metadata, ignores excluded claims and leaves conflicting identities unresolved', async () => {
  const exactSpotifyId = nativeId()
  const excludedSpotifyId = nativeId()
  const conflictingSpotifyId = nativeId()
  const exactId = await ownedTrack(exactSpotifyId, 'Local title')
  const excludedId = await ownedTrack(excludedSpotifyId)
  const otherId = await ownedTrack(null)
  const conflictingId = await ownedTrack(conflictingSpotifyId)
  await reference(otherId, exactSpotifyId, { selection: 'alternate' })
  await reference(excludedId, excludedSpotifyId, { rejected: true })
  await reference(conflictingId, conflictingSpotifyId)
  await reference(otherId, conflictingSpotifyId)

  expect(
    await observe([
      occurrence(1, exactSpotifyId),
      occurrence(2, excludedSpotifyId),
      occurrence(3, conflictingSpotifyId),
      occurrence(4, exactSpotifyId, { unavailableReason: 'Unavailable' }),
    ]),
  ).toEqual([exactId, null, null, exactId])
  const [stored] = await fixture
    .select({
      title: schema.mediaItem.title,
      duration: schema.libraryTrack.durationSec,
      inLibrary: schema.mediaItem.inLibrary,
    })
    .from(schema.mediaItem)
    .innerJoin(
      schema.libraryTrack,
      eq(schema.libraryTrack.mediaItemId, schema.mediaItem.id),
    )
    .where(eq(schema.mediaItem.id, exactId))
  expect(stored).toEqual({
    title: 'Local title',
    duration: 83,
    inLibrary: true,
  })
  const references = await fixture
    .select({ metadata: schema.providerReference.metadata })
    .from(schema.providerReference)
    .where(
      and(
        eq(schema.providerReference.mediaItemId, excludedId),
        eq(schema.providerReference.externalId, excludedSpotifyId),
      ),
    )
  expect(references).toEqual([{ metadata: { rejected: true } }])
})

it('resolves agreeing aliases and leaves a reserved address for a different edition alone', async () => {
  const spotifyId = nativeId()
  const otherEdition = nativeId()
  const owner = await ownedTrack(spotifyId)
  const formerOwner = await ownedTrack(null)
  await reference(formerOwner, spotifyId)
  const reservedAddress = newCatalogMediaId(
    {
      kind: 'track',
      title: 'Synthetic recording',
      provider: 'spotify',
      referenceType: 'track',
      externalId: otherEdition,
    },
    origin,
  )
  await fixture.insert(schema.catalogMediaAlias).values([
    { aliasId: formerOwner, mediaItemId: owner },
    { aliasId: reservedAddress, mediaItemId: owner },
  ])
  expect(
    await observe([occurrence(1, spotifyId), occurrence(2, otherEdition)]),
  ).toEqual([owner, null])
  expect(
    await fixture
      .select()
      .from(schema.libraryTrack)
      .where(eq(schema.libraryTrack.spotifyTrackId, otherEdition)),
  ).toEqual([])
})

it('prefers the one track that plays an ID over tracks that only hold an inferred reference', async () => {
  const spotifyId = nativeId()
  const owner = await ownedTrack(spotifyId)
  await reference(owner, spotifyId)
  const inferred = await ownedTrack(null)
  await reference(inferred, spotifyId, {
    musicBrainzLocal: { method: 'isrc', decidedBy: 'only' },
  })
  expect(await observe([occurrence(1, spotifyId)])).toEqual([owner])

  // A reference that was not inferred keeps the ID ambiguous.
  const contested = nativeId()
  await ownedTrack(contested)
  await reference(await ownedTrack(null), contested, {
    musicBrainzLocal: { method: 'name', decidedBy: 'only' },
  })
  await reference(await ownedTrack(null), contested)
  expect(await observe([occurrence(1, contested)])).toEqual([null])
})

/** An album holding a Spotify album ID by reference or by its stored address. */
async function storedAlbum(
  spotifyAlbumId: string,
  { inLibrary, byReference }: { inLibrary: boolean; byReference: boolean },
) {
  const id = randomUUID()
  await fixture.insert(schema.mediaItem).values({
    id,
    title: 'Synthetic album',
    slug: id,
    mediaType: 'album',
    inLibrary,
  })
  await fixture.insert(schema.album).values({
    mediaItemId: id,
    spotifyUrl: byReference
      ? null
      : `https://open.spotify.com/album/${spotifyAlbumId}`,
  })
  if (byReference)
    await fixture.insert(schema.providerReference).values({
      id: randomUUID(),
      mediaItemId: id,
      provider: 'spotify',
      referenceType: 'album',
      externalId: spotifyAlbumId,
    })
  return id
}

async function albumLink(trackId: string) {
  const [row] = await fixture
    .select({
      albumId: schema.libraryTrack.albumMediaItemId,
      strategy: schema.libraryTrack.albumLinkStrategy,
      spotifyAlbumId: schema.libraryTrack.spotifyAlbumId,
    })
    .from(schema.libraryTrack)
    .where(eq(schema.libraryTrack.mediaItemId, trackId))
  return row
}

it('links a new shadow to the one stored album of its Spotify album, and never creates one', async () => {
  const libraryAlbumId = nativeId()
  const outsideAlbumId = nativeId()
  const missingAlbumId = nativeId()
  const contestedAlbumId = nativeId()
  const libraryAlbum = await storedAlbum(libraryAlbumId, {
    inLibrary: true,
    byReference: true,
  })
  const outsideAlbum = await storedAlbum(outsideAlbumId, {
    inLibrary: false,
    byReference: false,
  })
  await storedAlbum(contestedAlbumId, { inLibrary: true, byReference: true })
  await storedAlbum(contestedAlbumId, { inLibrary: false, byReference: false })
  const albums = async () =>
    fixture.select({ id: schema.album.mediaItemId }).from(schema.album)
  const before = await albums()
  const tracks = await observe(
    [libraryAlbumId, outsideAlbumId, missingAlbumId, contestedAlbumId].map(
      (spotifyAlbumId, index) =>
        occurrence(index + 1, nativeId(), {
          album: 'Synthetic album',
          spotifyAlbumId,
        }),
    ),
  )
  const [inLibrary, outside, missing, contested] = tracks
  if (!inLibrary || !outside || !missing || !contested)
    throw new Error('Missing listing shadow')
  expect(await albumLink(inLibrary)).toEqual({
    albumId: libraryAlbum,
    strategy: 'spotify-album',
    spotifyAlbumId: libraryAlbumId,
  })
  expect(await albumLink(outside)).toEqual({
    albumId: outsideAlbum,
    strategy: 'spotify-album',
    spotifyAlbumId: outsideAlbumId,
  })
  expect(await albumLink(missing)).toEqual({
    albumId: null,
    strategy: null,
    spotifyAlbumId: missingAlbumId,
  })
  // Two albums hold the ID: neither is chosen.
  expect(await albumLink(contested)).toEqual({
    albumId: null,
    strategy: null,
    spotifyAlbumId: contestedAlbumId,
  })
  expect(await albums()).toHaveLength(before.length)
})
