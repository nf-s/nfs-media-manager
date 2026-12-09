import '@hono/zod-openapi'
import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import pg from 'pg'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import {
  ArtistOutsideTrackQuerySchema,
  ArtistTrackQuerySchema,
} from '@repo/schemas/creators'
import { TrackQuerySchema } from '@repo/schemas/tracks'
import { env } from '@/env'
import type { SpotifyListingEntry } from '@/plugins/builtin/public-spotify'
import * as schema from '@/schemas/db'
// Load the Soundcharts services in the order the app loads them.
import '@/services/soundcharts-catalogue'
import {
  choosePlaylistProvider,
  publicPlaylistSource,
} from '@/services/public-playlist-source'
import { stageSpotifyListingPage } from '@/services/public-spotify-worker'
import { observeSoundchartsPlaylists } from '@/services/soundcharts-playlists'
import { mergeArtists } from '@/services/artist-merges'
import { queryBrowseIds } from '@/services/browse'
import { promoteCatalogMedia } from '@/services/catalog-discoveries'
import {
  getArtist,
  listArtistOutsideTracks,
  listArtistTracks,
} from '@/services/creators'

const database = `artist_outside_${randomUUID().replaceAll('-', '')}`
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

const nativeId = () => randomUUID().replaceAll('-', '').slice(0, 22)
const unique = (name: string) => `${name} ${randomUUID().slice(0, 8)}`

/** A public playlist read by a listing job, its entries staged as one page. */
async function listPublicPlaylist(
  name: string,
  entries: Omit<SpotifyListingEntry, 'position'>[],
) {
  const userId = `listener_${randomUUID()}`
  await fixture.insert(schema.user).values({
    id: userId,
    name: 'Invented listener',
    email: `${userId}@example.test`,
  })
  const [observed] = await fixture.transaction((tx) =>
    observeSoundchartsPlaylists(
      tx,
      [
        {
          providerPlaylistId: randomUUID(),
          platform: 'spotify',
          platformPlaylistId: nativeId(),
          storefront: null,
          name,
          curator: null,
          artworkUrl: null,
          sourceUrl: null,
        },
      ],
      {
        provider: 'soundcharts',
        occurrenceKey: randomUUID(),
        operation: 'discover',
      },
    ),
  )
  if (!observed) throw new Error('Missing public source')
  const provider = 'social-fetch'
  const source = await publicPlaylistSource(
    fixture,
    observed.playlistId,
    userId,
  )
  await choosePlaylistProvider(source, provider, true)
  const jobId = randomUUID()
  await fixture.insert(schema.scrapeJob).values({
    id: jobId,
    status: 'running',
    provider,
    requestedByUserId: userId,
    scope: {},
    options: {},
  })
  const responseId = randomUUID()
  await fixture.insert(schema.providerResponse).values({
    id: responseId,
    jobId,
    provider,
    attempt: 1,
    ordinal: 1,
    phase: 'task',
    method: 'GET',
    status: 200,
    bodyState: 'captured',
    retainedBytes: 2,
    body: { state: 'captured', text: '{}' },
  })
  const listed = entries.map((entry, index) => ({
    ...entry,
    position: index + 1,
  }))
  await fixture.transaction((tx) =>
    stageSpotifyListingPage(
      tx,
      jobId,
      { playlistId: observed.playlistId, provider },
      {
        entries: listed,
        total: listed.length,
        nextCursor: null,
        revision: 'invented-revision',
        creditsCharged: 1,
        sourceRequestId: null,
      },
      {
        loaded: listed.length,
        total: listed.length,
        nextCursor: null,
        revision: 'invented-revision',
        seen: [],
        pages: 1,
        credits: 1,
        estimated: false,
        responseId,
        spotifyId: nativeId(),
      },
      responseId,
    ),
  )
  return observed.playlistId
}

function entry(
  title: string,
  artists: string[],
  album: string,
  spotifyAlbumId: string | null,
): Omit<SpotifyListingEntry, 'position'> {
  return {
    spotifyId: nativeId(),
    title,
    artists,
    album,
    spotifyAlbumId,
    artworkUrl: null,
    durationSec: 200,
    isrc: null,
    unavailableReason: null,
  }
}

/** The artist credited on the listing track titled `title`. */
async function creditedArtist(title: string) {
  const [row] = await fixture
    .select({ artistId: schema.mediaCredit.artistId })
    .from(schema.mediaCredit)
    .innerJoin(
      schema.mediaItem,
      eq(schema.mediaItem.id, schema.mediaCredit.mediaItemId),
    )
    .where(eq(schema.mediaItem.title, title))
  if (!row) throw new Error(`No credit for ${title}`)
  return row.artistId
}

it('reproduces: an outside-library artist from a public playlist reads as empty', async () => {
  const name = unique('Outside Band')
  const albumId = nativeId()
  await listPublicPlaylist(unique('Invented public playlist'), [
    entry('Outside one', [name], 'Outside album', albumId),
    entry('Outside two', [name], 'Outside album', albumId),
  ])
  const artistId = await creditedArtist('Outside one')
  const artist = await getArtist(artistId)
  expect(artist).toMatchObject({ inLibrary: false, trackCount: 0 })
  const tracks = await listArtistTracks(
    artistId,
    ArtistTrackQuerySchema.parse({}),
  )
  expect(tracks.totalCount).toBe(0)
})

const firstPage = ArtistOutsideTrackQuerySchema.parse({})

async function outside(artistId: string, query = firstPage) {
  return listArtistOutsideTracks(artistId, query)
}

/** A library artist with one library track of its own. */
async function libraryArtist(name: string) {
  const artistId = `artist_${randomUUID()}`
  const trackId = `track_${randomUUID()}`
  await fixture.insert(schema.artist).values({ id: artistId, name })
  await fixture.insert(schema.mediaItem).values({
    id: trackId,
    mediaType: 'track',
    slug: trackId,
    title: 'Library song',
    inLibrary: true,
  })
  await fixture.insert(schema.libraryTrack).values({ mediaItemId: trackId })
  await fixture
    .insert(schema.mediaCredit)
    .values({ mediaItemId: trackId, artistId, role: 'artist' })
  return { artistId, trackId }
}

async function owner() {
  const id = `owner_${randomUUID()}`
  await fixture.insert(schema.user).values({
    id,
    name: 'Invented owner',
    email: `${id}@example.test`,
  })
  return id
}

it('lists the tracks of an outside-library artist on one album with the playlist that listed them', async () => {
  const name = unique('Album Band')
  const albumId = nativeId()
  const playlistName = unique('Listed playlist')
  const playlistId = await listPublicPlaylist(playlistName, [
    entry('Song B', [name], 'Shared album', albumId),
    entry('Song A', [name], 'Shared album', albumId),
    entry('Song C', [name], 'Shared album', albumId),
  ])
  const artistId = await creditedArtist('Song A')
  expect(await getArtist(artistId)).toMatchObject({
    inLibrary: false,
    albumCount: 0,
    trackCount: 0,
    outsideTrackCount: 3,
  })
  const listed = await outside(artistId)
  expect(listed).toMatchObject({ totalCount: 3, pageCount: 1 })
  expect(listed.items.map((track) => track.title)).toEqual([
    'Song A',
    'Song B',
    'Song C',
  ])
  for (const track of listed.items) {
    expect(track.inLibrary).toBe(false)
    expect(track.albumName).toBe('Shared album')
    expect(track.foundIn).toEqual([{ id: playlistId, name: playlistName }])
  }
  const paged = await outside(
    artistId,
    ArtistOutsideTrackQuerySchema.parse({ page: '2', size: '2' }),
  )
  expect(paged).toMatchObject({ totalCount: 3, pageCount: 2, page: 2 })
  expect(paged.items.map((track) => track.title)).toEqual(['Song C'])
  // Tracks Browse lists the same tracks at the Outside library scope.
  const browse = await queryBrowseIds(
    'track',
    TrackQuerySchema.parse({ creatorId: artistId, libraryScope: 'outside' }),
  )
  expect(browse.totalCount).toBe(3)
})

it("keeps a library artist's outside-library tracks apart, and moves one when it is added", async () => {
  const name = unique('Library Band')
  const { artistId, trackId } = await libraryArtist(name)
  const playlistId = await listPublicPlaylist(unique('Mixed playlist'), [
    entry('Outside song 1', [name], 'Elsewhere', nativeId()),
    entry('Outside song 2', [name], 'Elsewhere', nativeId()),
  ])
  expect(await creditedArtist('Outside song 1')).toBe(artistId)
  expect(await getArtist(artistId)).toMatchObject({
    inLibrary: true,
    trackCount: 1,
    outsideTrackCount: 2,
  })
  const listed = await outside(artistId)
  expect(listed.totalCount).toBe(2)
  expect(listed.items.map((track) => track.id)).not.toContain(trackId)
  const library = await listArtistTracks(
    artistId,
    ArtistTrackQuerySchema.parse({}),
  )
  expect(library.items.map((track) => track.id)).toEqual([trackId])

  const added = listed.items.find((track) => track.title === 'Outside song 1')
  if (!added) throw new Error('Missing outside track')
  await promoteCatalogMedia(added.id, await owner())
  expect(await getArtist(artistId)).toMatchObject({
    trackCount: 2,
    outsideTrackCount: 1,
  })
  const after = await outside(artistId)
  expect(after.items.map((track) => track.title)).toEqual(['Outside song 2'])
  expect(after.items[0]?.foundIn.map((playlist) => playlist.id)).toEqual([
    playlistId,
  ])
  const libraryAfter = await listArtistTracks(
    artistId,
    ArtistTrackQuerySchema.parse({}),
  )
  expect(libraryAfter.items.map((track) => track.id).sort()).toEqual(
    [trackId, added.id].sort(),
  )
})

it("lists a kept name's outside-library tracks under the artist it was merged into", async () => {
  const kept = await libraryArtist(unique('Kept Band'))
  const formerName = unique('Former Spelling')
  await listPublicPlaylist(unique('Former playlist'), [
    entry('Former song', [formerName], 'Former album', nativeId()),
  ])
  const formerId = await creditedArtist('Former song')
  expect(formerId).not.toBe(kept.artistId)
  await mergeArtists({
    artistIds: [formerId, kept.artistId],
    targetId: kept.artistId,
    follow: false,
    reviewed: true,
  })
  expect(await getArtist(kept.artistId)).toMatchObject({
    trackCount: 1,
    outsideTrackCount: 1,
  })
  const listed = await outside(kept.artistId)
  expect(listed.items.map((track) => track.title)).toEqual(['Former song'])
  // The merged name's address reads as the kept artist.
  expect((await outside(formerId)).items.map((track) => track.id)).toEqual(
    listed.items.map((track) => track.id),
  )
})

it('counts and lists nothing for an artist without outside-library tracks', async () => {
  const { artistId } = await libraryArtist(unique('Only Library Band'))
  expect(await getArtist(artistId)).toMatchObject({ outsideTrackCount: 0 })
  expect(await outside(artistId)).toMatchObject({
    totalCount: 0,
    pageCount: 0,
    items: [],
  })
})
