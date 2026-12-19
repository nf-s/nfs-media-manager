import '@hono/zod-openapi'
import { randomUUID } from 'node:crypto'
import { ne, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import pg from 'pg'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import {
  ItemAppearanceQuerySchema,
  type AppearanceSubject,
  type ItemAppearancePage,
} from '@repo/schemas/appearances'
import { env } from '@/env'
import { ServerError } from '@/lib/error'
import * as schema from '@/schemas/db'
import {
  publishSoundchartsPlacements,
  publishSoundchartsSnapshot,
} from '@/services/soundcharts-catalogue'
import { observeSoundchartsPlaylists } from '@/services/soundcharts-playlists'
import { listItemAppearances } from '@/services/item-appearances'
import { getArtist } from '@/services/creators'
import { setCatalogMediaAlias } from '@/services/catalog-discoveries'

const database = `item_appearances_${randomUUID().replaceAll('-', '')}`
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
const earlier = new Date('2026-04-18T12:30:00Z')
const later = new Date('2026-04-19T12:30:00Z')

/** Every subject a test read, so the last test can read them all again. */
const subjects: { kind: AppearanceSubject; id: string }[] = []

async function appearances(
  kind: AppearanceSubject,
  id: string,
  query: Record<string, string | number> = {},
) {
  subjects.push({ kind, id })
  // Both scopes unless a case asks for one; absent means the library, as in Browse.
  return listItemAppearances(
    kind,
    id,
    ItemAppearanceQuerySchema.parse({ libraryScope: 'all', ...query }),
  )
}

/** The fields each case checks, in name order. */
function rows(page: ItemAppearancePage) {
  return page.items
    .map(
      ({
        name,
        entity,
        appearanceType,
        inLibrary,
        itemTrackCount,
        itemAlbumCount,
      }) => ({
        name,
        entity,
        appearanceType,
        inLibrary,
        itemTrackCount,
        itemAlbumCount,
      }),
    )
    .sort((a, b) => a.name.localeCompare(b.name))
}

function sortedByName<T extends { name: string }>(expected: T[]) {
  return [...expected].sort((a, b) => a.name.localeCompare(b.name))
}

async function addAlbum(inLibrary = true) {
  const id = `album_${randomUUID()}`
  await fixture.insert(schema.mediaItem).values({
    id,
    mediaType: 'album',
    slug: id,
    title: unique('Invented album'),
    inLibrary,
  })
  await fixture.insert(schema.album).values({ mediaItemId: id })
  return id
}

async function addTrack({
  albumId = null,
  inLibrary = true,
}: { albumId?: string | null; inLibrary?: boolean } = {}) {
  const id = `track_${randomUUID()}`
  const spotifyTrackId = nativeId()
  await fixture.insert(schema.mediaItem).values({
    id,
    mediaType: 'track',
    slug: id,
    title: unique('Invented song'),
    inLibrary,
  })
  await fixture.insert(schema.libraryTrack).values({
    mediaItemId: id,
    spotifyTrackId,
    albumMediaItemId: albumId,
  })
  return { id, spotifyTrackId }
}

async function addFilm() {
  const id = `film_${randomUUID()}`
  await fixture.insert(schema.mediaItem).values({
    id,
    mediaType: 'film',
    slug: id,
    title: unique('Invented film'),
    inLibrary: true,
  })
  await fixture.insert(schema.film).values({ mediaItemId: id })
  return id
}

/** An imported Spotify playlist or a saved collection holding `members`. */
async function addPlaylist(
  kind: 'playlist' | 'collection',
  name: string,
  members: string[],
  fields: Partial<typeof schema.playlist.$inferInsert> = {},
) {
  const id = `playlist_${randomUUID()}`
  await fixture.insert(schema.playlist).values({
    id,
    name,
    kind,
    ...(kind === 'playlist'
      ? { source: 'spotify', spotifyId: nativeId(), addedToLibrary: true }
      : {}),
    ...fields,
  })
  if (members.length)
    await fixture.insert(schema.playlistItem).values(
      members.map((mediaItemId, index) => ({
        playlistId: id,
        mediaItemId,
        position: index + 1,
      })),
    )
  return id
}

/** A playlist made in the app; a removed entry stays as an undoable removal. */
async function addLibraryPlaylist(
  library: 'albums' | 'tracks' | 'films',
  name: string,
  members: string[],
  {
    type = 'playlist',
    removed = [],
  }: {
    type?: 'playlist' | 'smart'
    removed?: string[]
  } = {},
) {
  const id = `library_playlist_${randomUUID()}`
  await fixture.insert(schema.libraryPlaylist).values({
    id,
    library,
    type,
    name,
    view: type === 'smart' ? {} : null,
  })
  const entries = [
    ...members.map((mediaItemId) => ({ mediaItemId, removed: false })),
    ...removed.map((mediaItemId) => ({ mediaItemId, removed: true })),
  ]
  if (entries.length)
    await fixture.insert(schema.libraryPlaylistEntry).values(
      entries.map((entry, index) => ({
        id: randomUUID(),
        playlistId: id,
        mediaItemId: entry.mediaItemId,
        position: index + 1,
        batchId: randomUUID(),
        removedBatchId: entry.removed ? randomUUID() : null,
        removedAt: entry.removed ? earlier : null,
      })),
    )
  return id
}

/** A finished Soundcharts job and its retained reply, as provider writes need. */
async function evidence(
  observedAt = later,
  text = '{"marker":"invented reply"}',
) {
  const jobId = randomUUID()
  const responseId = randomUUID()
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
    retainedBytes: Buffer.byteLength(text),
    body: { state: 'captured', text },
  })
  return { jobId, responseId, observedAt }
}

/** An outside-library public playlist known from a Soundcharts source. */
async function publicPlaylist(name: string) {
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
  if (!observed) throw new Error('Missing public playlist')
  return observed.playlistId
}

/** The published public playlist entries, in order. */
async function publishSnapshot(
  playlistId: string,
  spotifyTrackIds: string[],
  observedAt: Date,
  total = spotifyTrackIds.length,
) {
  await publishSoundchartsSnapshot({
    ...(await evidence(observedAt)),
    playlistId,
    total,
    entries: spotifyTrackIds.map((platformTrackId, index) => ({
      position: index + 1,
      recordingId: null,
      platformTrackId,
      title: `Invented entry ${index + 1}`,
      artist: 'Invented artist',
      artworkUrl: null,
      durationSec: 200,
    })),
  })
}

/** A stored Soundcharts placement of the track on a new public playlist. */
async function placeTrack(trackId: string, title: string) {
  await publishSoundchartsPlacements({
    ...(await evidence()),
    itemId: trackId,
    recordingId: null,
    platform: 'spotify',
    offset: 0,
    total: 1,
    nextOffset: null,
    placements: [
      {
        providerPlaylistId: randomUUID(),
        platformPlaylistId: nativeId(),
        title,
        territory: null,
        curator: 'Invented curator',
        artworkUrl: null,
        sourceUrl: null,
        reportedPosition: 4,
        reportedTrackCount: 20,
        sourceObservedAt: earlier,
      },
    ],
  })
}

/**
 * A library album with three tracks, held by an imported playlist, playlists
 * made in the app, a smart playlist and two outside-library playlists.
 */
async function albumScene() {
  const albumId = await addAlbum()
  const first = await addTrack({ albumId })
  const second = await addTrack({ albumId })
  const third = await addTrack({ albumId })
  const names = {
    imported: unique('Alpha imported'),
    tracks: unique('Bravo tracks'),
    albums: unique('Charlie albums'),
    snapshot: unique('Delta public'),
    placement: unique('Echo placement'),
    smart: unique('Foxtrot smart'),
  }
  await addPlaylist('playlist', names.imported, [first.id, second.id])
  await addLibraryPlaylist('tracks', names.tracks, [first.id], {
    removed: [third.id],
  })
  await addLibraryPlaylist('albums', names.albums, [albumId])
  await addLibraryPlaylist('tracks', names.smart, [first.id], {
    type: 'smart',
  })
  const publicId = await publicPlaylist(names.snapshot)
  // The older version listed the third track too; only the latest counts.
  await publishSnapshot(
    publicId,
    [second.spotifyTrackId, third.spotifyTrackId],
    earlier,
  )
  await publishSnapshot(publicId, [second.spotifyTrackId], later)
  await placeTrack(first.id, names.placement)
  return { albumId, names }
}

it('lists the collection holding a track’s album and an imported playlist holding the track', async () => {
  const albumId = await addAlbum()
  const outsideAlbumId = await addAlbum(false)
  const track = await addTrack({ albumId })
  const otherTrack = await addTrack({ albumId: outsideAlbumId })
  const collection = unique('Saved collection')
  const outsideCollection = unique('Outside collection')
  const imported = unique('Imported playlist')
  await addPlaylist('collection', collection, [albumId])
  await addPlaylist('collection', outsideCollection, [outsideAlbumId])
  await addPlaylist('playlist', imported, [track.id])

  const page = await appearances('track', track.id)
  expect(rows(page)).toEqual(
    sortedByName([
      {
        name: collection,
        entity: 'collection',
        appearanceType: 'collection',
        inLibrary: true,
        itemTrackCount: 0,
        itemAlbumCount: 1,
      },
      {
        name: imported,
        entity: 'playlist',
        appearanceType: 'playlist',
        inLibrary: true,
        itemTrackCount: 1,
        itemAlbumCount: 0,
      },
    ]),
  )
  expect(page).toMatchObject({
    totalCount: 2,
    pageCount: 1,
    scopeCounts: { library: 2, outside: 0 },
  })

  // A collection whose album is not in the library is outside it.
  const other = await appearances('track', otherTrack.id)
  expect(rows(other)).toEqual([
    {
      name: outsideCollection,
      entity: 'collection',
      appearanceType: 'collection',
      inLibrary: false,
      itemTrackCount: 0,
      itemAlbumCount: 1,
    },
  ])
  expect(other.scopeCounts).toEqual({ library: 0, outside: 1 })
})

it('counts an album’s tracks per playlist, reads only the latest public snapshot and skips smart playlists', async () => {
  const { albumId, names } = await albumScene()
  const page = await appearances('album', albumId)
  expect(rows(page)).toEqual(
    sortedByName([
      {
        name: names.imported,
        entity: 'playlist',
        appearanceType: 'playlist',
        inLibrary: true,
        itemTrackCount: 2,
        itemAlbumCount: 1,
      },
      {
        name: names.tracks,
        entity: 'library-playlist',
        appearanceType: 'playlist',
        inLibrary: true,
        itemTrackCount: 1,
        itemAlbumCount: 1,
      },
      {
        name: names.albums,
        entity: 'library-playlist',
        appearanceType: 'playlist',
        inLibrary: true,
        itemTrackCount: 0,
        itemAlbumCount: 1,
      },
      {
        name: names.snapshot,
        entity: 'playlist',
        appearanceType: 'playlist',
        inLibrary: false,
        itemTrackCount: 1,
        itemAlbumCount: 1,
      },
      {
        name: names.placement,
        entity: 'playlist',
        appearanceType: 'playlist',
        inLibrary: false,
        itemTrackCount: 1,
        itemAlbumCount: 1,
      },
    ]),
  )
  expect(page).toMatchObject({
    totalCount: 5,
    pageCount: 1,
    scopeCounts: { library: 3, outside: 2 },
  })
})

it('counts an artist’s credited tracks and albums per playlist and collection', async () => {
  const artistId = `artist_${randomUUID()}`
  await fixture
    .insert(schema.artist)
    .values({ id: artistId, name: unique('Invented band') })
  const albumId = await addAlbum()
  const first = await addTrack()
  const second = await addTrack({ inLibrary: false })
  // On the credited album but credited to someone else.
  const albumTrack = await addTrack({ albumId })
  await fixture.insert(schema.mediaCredit).values(
    [first.id, second.id, albumId].map((mediaItemId) => ({
      mediaItemId,
      artistId,
      role: 'artist',
    })),
  )
  const both = unique('Both songs')
  const mixed = unique('Song and album track')
  const collection = unique('Artist collection')
  const imported = unique('Imported songs')
  const publicName = unique('Public songs')
  await addLibraryPlaylist('tracks', both, [first.id, second.id])
  await addLibraryPlaylist('tracks', mixed, [first.id, albumTrack.id])
  await addPlaylist('collection', collection, [albumId])
  await addPlaylist('playlist', imported, [first.id, second.id])
  const publicId = await publicPlaylist(publicName)
  await publishSnapshot(
    publicId,
    [first.spotifyTrackId, second.spotifyTrackId, second.spotifyTrackId],
    later,
  )
  const formerPublicId = await publicPlaylist(unique('Former appearance'))
  await publishSnapshot(formerPublicId, [second.spotifyTrackId], earlier)
  const unrelated = await addTrack()
  await publishSnapshot(formerPublicId, [unrelated.spotifyTrackId], later)
  await addPlaylist('playlist', unique('Hidden songs'), [first.id], {
    source: null,
    addedToLibrary: false,
  })

  const page = await appearances('artist', artistId)
  expect(rows(page)).toEqual(
    sortedByName([
      {
        name: both,
        entity: 'library-playlist',
        appearanceType: 'playlist',
        inLibrary: true,
        itemTrackCount: 2,
        itemAlbumCount: 0,
      },
      {
        name: mixed,
        entity: 'library-playlist',
        appearanceType: 'playlist',
        inLibrary: true,
        itemTrackCount: 1,
        itemAlbumCount: 1,
      },
      {
        name: collection,
        entity: 'collection',
        appearanceType: 'collection',
        inLibrary: true,
        itemTrackCount: 0,
        itemAlbumCount: 1,
      },
      {
        name: imported,
        entity: 'playlist',
        appearanceType: 'playlist',
        inLibrary: true,
        itemTrackCount: 2,
        itemAlbumCount: 0,
      },
      {
        name: publicName,
        entity: 'playlist',
        appearanceType: 'playlist',
        inLibrary: false,
        itemTrackCount: 2,
        itemAlbumCount: 0,
      },
    ]),
  )
  expect(page.scopeCounts).toEqual({ library: 4, outside: 1 })
  const artist = await getArtist(artistId, { includeHistory: 'false' })
  expect(artist.playlistCount).toBe(4)
  expect(artist.playlistCount).toBe(
    page.items.filter(({ appearanceType }) => appearanceType === 'playlist')
      .length,
  )
  const trackPage = await appearances('track', second.id)
  expect(trackPage.items.map(({ id }) => id)).toContain(publicId)
  expect(trackPage.items.map(({ id }) => id)).not.toContain(formerPublicId)
})

it('returns nothing for an item in no playlist or collection', async () => {
  const albumId = await addAlbum()
  await addTrack({ albumId })
  const page = await appearances('album', albumId)
  expect(page).toMatchObject({
    items: [],
    totalCount: 0,
    pageCount: 0,
    scopeCounts: { library: 0, outside: 0 },
  })
  expect(page.playlistLookups).toBeUndefined()
})

it('resumes playlist lookup progress from stored pages without asking a provider', async () => {
  const track = await addTrack()
  const recordingId = randomUUID()
  const total = 125
  const completedAt = new Date('2026-04-20T12:30:00Z')
  const query = { libraryScope: 'library', q: 'No matching playlist' }
  const lookups = async () =>
    (await appearances('track', track.id, query)).playlistLookups

  expect(await lookups()).toEqual([])

  async function savePage(
    offset: number,
    count: number,
    nextOffset: number | null,
    observedAt: Date,
  ) {
    const raw = await evidence(observedAt)
    await publishSoundchartsPlacements({
      ...raw,
      itemId: track.id,
      recordingId,
      lookupResponseId: raw.responseId,
      platform: 'spotify',
      offset,
      total,
      nextOffset,
      placements: Array.from({ length: count }, (_, index) => ({
        providerPlaylistId: randomUUID(),
        platformPlaylistId: nativeId(),
        title: `Invented playlist ${offset + index + 1}`,
        curator: null,
        artworkUrl: null,
        sourceUrl: null,
        territory: null,
        reportedPosition: 1,
        reportedTrackCount: 20,
      })),
    })
  }
  const spotify = {
    platform: 'spotify',
    observedAt: earlier.toISOString(),
    total,
    nextOffset: 20,
  }

  // An older 20-result starting page is still a valid starting point.
  await savePage(0, 20, 20, earlier)
  expect(await lookups()).toEqual([spotify])

  await savePage(20, 100, 120, later)
  expect(await lookups()).toEqual([{ ...spotify, nextOffset: 120 }])
  await savePage(120, 5, null, later)
  expect(await lookups()).toEqual([{ ...spotify, nextOffset: null }])

  // The two platforms keep independent progress, including a saved zero.
  await publishSoundchartsPlacements({
    ...(await evidence(completedAt)),
    itemId: `occurrence_${randomUUID()}`,
    publicEntry: true,
    recordingId,
    platform: 'apple-music',
    offset: 0,
    total: 0,
    nextOffset: null,
    placements: [],
  })
  const apple = {
    platform: 'apple-music',
    observedAt: completedAt.toISOString(),
    total: 0,
    nextOffset: null,
  }
  expect(await lookups()).toEqual([{ ...spotify, nextOffset: null }, apple])
  const secondPage = await appearances('track', track.id, { page: 2 })
  expect(secondPage.playlistLookups).toBeUndefined()

  const edition = await addTrack()
  await fixture.insert(schema.providerReference).values({
    id: randomUUID(),
    mediaItemId: edition.id,
    provider: 'soundcharts',
    referenceType: 'track',
    externalId: recordingId,
  })
  expect((await appearances('track', edition.id)).playlistLookups).toEqual([
    { ...spotify, nextOffset: null },
    apple,
  ])
  const shared = await appearances('track', edition.id, { libraryScope: 'all' })
  expect(shared.totalCount).toBe(total)
  expect(shared.items[0]?.position).toBe(1)

  // A newer first page disconnects both older trailing pages.
  await savePage(0, 20, 20, completedAt)
  expect(await lookups()).toEqual([
    { ...spotify, observedAt: completedAt.toISOString() },
    apple,
  ])
})

it('finds the position of a playlist beyond the loaded page using the selected sort and scope', async () => {
  const track = await addTrack()
  await addPlaylist('playlist', 'Z synthetic list', [track.id])
  await addPlaylist('playlist', 'M synthetic list', [track.id])
  const last = await addPlaylist('playlist', 'A synthetic list', [track.id])
  const query = {
    size: 1,
    sortBy: 'name',
    direction: 'desc',
    revealPlaylistId: last,
  }
  const page = await appearances('track', track.id, query)
  expect(page.items.map(({ name }) => name)).toEqual(['Z synthetic list'])
  expect(page.revealIndex).toBe(2)
  expect(
    (await appearances('track', track.id, { ...query, direction: 'asc' }))
      .revealIndex,
  ).toBe(0)
  expect(
    (await appearances('track', track.id, { ...query, q: 'Z synthetic' }))
      .revealIndex,
  ).toBeNull()
  expect(
    (
      await appearances('track', track.id, {
        ...query,
        revealPlaylistId: 'missing-playlist',
      })
    ).revealIndex,
  ).toBeNull()
  expect(
    (await appearances('track', track.id, { ...query, page: 2 })).revealIndex,
  ).toBeUndefined()
})

it('keeps legacy lookup order and alias history, and prefers current order', async () => {
  const track = await addTrack()
  const survivor = await addTrack()
  const raw = await evidence(earlier)
  await publishSoundchartsPlacements({
    ...raw,
    itemId: track.id,
    recordingId: null,
    platform: 'spotify',
    offset: 0,
    total: 40,
    nextOffset: 20,
    placements: [],
  })
  await fixture.execute(sql`
    update catalog_observation set details = details - 'placementSort'
    where job_id = ${raw.jobId} and operation = 'soundcharts-placement-page'`)
  await fixture.transaction((tx) =>
    setCatalogMediaAlias(tx, track.id, survivor.id),
  )
  expect((await appearances('track', survivor.id)).playlistLookups).toEqual([
    {
      platform: 'spotify',
      observedAt: earlier.toISOString(),
      total: 40,
      nextOffset: 20,
      legacyOrder: true,
    },
  ])
  await publishSoundchartsPlacements({
    ...(await evidence(later)),
    itemId: survivor.id,
    recordingId: null,
    platform: 'spotify',
    offset: 0,
    total: 0,
    nextOffset: null,
    sort: { sortBy: 'position', sortOrder: 'asc' },
    placements: [],
  })
  expect((await appearances('track', track.id)).playlistLookups).toEqual([
    {
      platform: 'spotify',
      observedAt: earlier.toISOString(),
      total: 40,
      nextOffset: 20,
      legacyOrder: true,
    },
  ])
  // Current subscriber order wins even over a newer legacy-order marker.
  await publishSoundchartsPlacements({
    ...(await evidence(new Date(earlier.getTime() - 1_000))),
    itemId: survivor.id,
    recordingId: null,
    platform: 'spotify',
    offset: 0,
    total: 0,
    nextOffset: null,
    placements: [],
  })
  expect((await appearances('track', track.id)).playlistLookups).toEqual([
    {
      platform: 'spotify',
      observedAt: new Date(earlier.getTime() - 1_000).toISOString(),
      total: 0,
      nextOffset: null,
    },
  ])
})

it('shows a newly observed track from a limited read in Appears in', async () => {
  const albumId = await addAlbum()
  const track = await addTrack({ albumId })
  const id = await publicPlaylist(unique('Limited preview'))
  await publishSnapshot(id, [], earlier)
  await publishSnapshot(id, [track.spotifyTrackId], later, 350)
  const page = await appearances('track', track.id)
  expect(page.items.map((item) => item.id)).toContain(id)
})

it('lists an outside-library album only in outside-library playlists', async () => {
  const albumId = await addAlbum(false)
  const track = await addTrack({ albumId, inLibrary: false })
  const name = unique('Outside only public')
  const publicId = await publicPlaylist(name)
  await publishSnapshot(publicId, [track.spotifyTrackId], later)

  const page = await appearances('album', albumId)
  expect(rows(page)).toEqual([
    {
      name,
      entity: 'playlist',
      appearanceType: 'playlist',
      inLibrary: false,
      itemTrackCount: 1,
      itemAlbumCount: 1,
    },
  ])
  expect(page.scopeCounts).toEqual({ library: 0, outside: 1 })

  const library = await appearances('album', albumId, {
    libraryScope: 'library',
  })
  expect(library).toMatchObject({
    items: [],
    totalCount: 0,
    pageCount: 0,
    scopeCounts: { library: 0, outside: 1 },
  })
})

it('pages, filters by scope and name, and rejects an unknown item', async () => {
  const { albumId, names } = await albumScene()
  const all = await appearances('album', albumId)
  const paged: string[] = []
  for (let page = 1; page <= 5; page++) {
    const result = await appearances('album', albumId, { size: 1, page })
    expect(result).toMatchObject({
      page,
      size: 1,
      totalCount: 5,
      pageCount: 5,
      scopeCounts: { library: 3, outside: 2 },
    })
    expect(result.items).toHaveLength(1)
    paged.push(...result.items.map((item) => item.name))
  }
  expect(paged).toEqual(all.items.map((item) => item.name))
  const past = await appearances('album', albumId, { size: 1, page: 6 })
  expect(past).toMatchObject({
    items: [],
    totalCount: 5,
    pageCount: 5,
    scopeCounts: { library: 3, outside: 2 },
  })
  const defaultScope = await listItemAppearances(
    'album',
    albumId,
    ItemAppearanceQuerySchema.parse({}),
  )
  expect(defaultScope).toMatchObject({
    totalCount: 3,
    scopeCounts: { library: 3, outside: 2 },
  })
  expect(defaultScope.items.every((item) => item.inLibrary)).toBe(true)

  const outside = await appearances('album', albumId, {
    libraryScope: 'outside',
  })
  expect(outside.items.map((item) => item.name).sort()).toEqual(
    [names.snapshot, names.placement].sort(),
  )
  expect(outside).toMatchObject({
    totalCount: 2,
    pageCount: 1,
    scopeCounts: { library: 3, outside: 2 },
  })

  const named = await appearances('album', albumId, { q: 'echo placement' })
  expect(named.items.map((item) => item.name)).toEqual([names.placement])
  expect(named).toMatchObject({
    totalCount: 1,
    scopeCounts: { library: 0, outside: 1 },
  })

  const kinds: AppearanceSubject[] = ['track', 'album', 'artist', 'film']
  for (const kind of kinds) {
    const missing = listItemAppearances(
      kind,
      `missing_${randomUUID()}`,
      ItemAppearanceQuerySchema.parse({}),
    )
    await expect(missing).rejects.toBeInstanceOf(ServerError)
    await expect(missing).rejects.toMatchObject({
      response: { statusCode: 404 },
    })
  }
})

it('lists a film’s collection and Films playlist without counts', async () => {
  const filmId = await addFilm()
  const collection = unique('Film collection')
  const films = unique('Film night')
  await addPlaylist('collection', collection, [filmId])
  await addLibraryPlaylist('films', films, [filmId])
  const page = await appearances('film', filmId)
  expect(rows(page)).toEqual(
    sortedByName([
      {
        name: collection,
        entity: 'collection',
        appearanceType: 'collection',
        inLibrary: true,
        itemTrackCount: null,
        itemAlbumCount: null,
      },
      {
        name: films,
        entity: 'library-playlist',
        appearanceType: 'playlist',
        inLibrary: true,
        itemTrackCount: null,
        itemAlbumCount: null,
      },
    ]),
  )
  expect(page.scopeCounts).toEqual({ library: 2, outside: 0 })
})

it('lists a MusicBrainz series as its collection, or as the series when the library has none', async () => {
  const albumId = await addAlbum()
  const collected = `series_${randomUUID()}`
  const uncollected = `series_${randomUUID()}`
  const collectedName = unique('Collected series')
  const uncollectedName = unique('Uncollected series')
  await fixture.insert(schema.musicBrainzSeries).values(
    [
      { id: collected, name: collectedName },
      { id: uncollected, name: uncollectedName },
    ].map((row) => ({
      ...row,
      type: 'Release group series',
      typeId: randomUUID(),
      entityType: 'release_group',
      ordering: 'Manual',
      disambiguation: '',
      aliases: [],
      revision: 'invented-revision',
      snapshotDate: '2026-04-18',
    })),
  )
  await fixture.insert(schema.typedSeriesMember).values(
    [collected, uncollected].map((seriesId) => ({
      seriesId,
      relationId: 1,
      ordinal: 1,
      entityType: 'release_group',
      entityId: randomUUID(),
      title: 'Invented release group',
      linkOrder: 0,
      ended: false,
      albumId,
      linkBasis: 'release-group',
    })),
  )
  await addPlaylist('collection', collectedName, [], {
    catalogProvider: 'musicbrainz',
    catalogExternalId: collected,
    addedToLibrary: true,
  })

  const page = await appearances('album', albumId)
  expect(rows(page)).toEqual(
    sortedByName([
      {
        name: collectedName,
        entity: 'collection',
        appearanceType: 'series',
        inLibrary: true,
        itemTrackCount: 0,
        itemAlbumCount: 1,
      },
      {
        name: uncollectedName,
        entity: 'musicbrainz-series',
        appearanceType: 'series',
        inLibrary: false,
        itemTrackCount: 0,
        itemAlbumCount: 1,
      },
    ]),
  )
  expect(page.items.map((item) => item.seriesId).sort()).toEqual(
    [collected, uncollected].sort(),
  )
  expect(page.scopeCounts).toEqual({ library: 1, outside: 1 })
})

it('shows an outside playlist’s stored subscribers, tracks, position and entry date, and sorts by them with unknown values last', async () => {
  const track = await addTrack()
  const names = {
    large: unique('Large public'),
    small: unique('Small public'),
    unknown: unique('Unknown public'),
  }
  const placement = (
    title: string,
    reportedPosition: number,
    reportedTrackCount: number | null,
    subscriberCount: number | null,
    enteredAt?: string,
  ) => ({
    providerPlaylistId: randomUUID(),
    platformPlaylistId: nativeId(),
    title,
    territory: null,
    curator: 'Invented curator',
    artworkUrl: null,
    sourceUrl: null,
    reportedPosition,
    reportedTrackCount,
    subscriberCount,
    enteredAt,
    sourceObservedAt: earlier,
  })
  await publishSoundchartsPlacements({
    ...(await evidence()),
    itemId: track.id,
    recordingId: null,
    platform: 'spotify',
    offset: 0,
    total: 3,
    nextOffset: null,
    placements: [
      placement(names.large, 3, 50, 900000, '2026-03-01T00:00:00.000Z'),
      placement(names.small, 7, 200, 1200),
      placement(names.unknown, 1, null, null),
    ],
  })
  const figures = (page: ItemAppearancePage) =>
    page.items.map(
      ({ name, subscriberCount, playlistTrackCount, position, enteredAt }) => ({
        name,
        subscriberCount,
        playlistTrackCount,
        position,
        enteredAt,
      }),
    )
  const large = {
    name: names.large,
    subscriberCount: 900000,
    playlistTrackCount: 50,
    position: 3,
    enteredAt: '2026-03-01T00:00:00.000Z',
  }
  const small = {
    name: names.small,
    subscriberCount: 1200,
    playlistTrackCount: 200,
    position: 7,
    enteredAt: null,
  }
  const unknown = {
    name: names.unknown,
    subscriberCount: null,
    playlistTrackCount: null,
    position: 1,
    enteredAt: null,
  }

  const bySubscribers = await appearances('track', track.id, {
    libraryScope: 'outside',
    sortBy: 'subscribers',
    direction: 'desc',
  })
  expect(figures(bySubscribers)).toEqual([large, small, unknown])

  const byTracks = await appearances('track', track.id, {
    libraryScope: 'outside',
    sortBy: 'playlistTracks',
    direction: 'desc',
  })
  expect(figures(byTracks)).toEqual([small, large, unknown])
})

it('fills an outside playlist’s curator and position date from stored placements, and sorts by position date', async () => {
  const track = await addTrack()
  const names = {
    newer: unique('Newer position'),
    older: unique('Older position'),
    unknown: unique('Unknown position'),
  }
  const placement = (
    title: string,
    curator: string | null,
    sourceObservedAt?: Date,
  ) => ({
    providerPlaylistId: randomUUID(),
    platformPlaylistId: nativeId(),
    title,
    territory: null,
    curator,
    artworkUrl: null,
    sourceUrl: null,
    reportedPosition: 1,
    reportedTrackCount: 10,
    subscriberCount: 100,
    sourceObservedAt,
  })
  await publishSoundchartsPlacements({
    ...(await evidence()),
    itemId: track.id,
    recordingId: null,
    platform: 'spotify',
    offset: 0,
    total: 3,
    nextOffset: null,
    placements: [
      placement(names.newer, 'Newer curator', later),
      placement(names.older, 'Older curator', earlier),
      placement(names.unknown, null),
    ],
  })
  const figures = (page: ItemAppearancePage) =>
    page.items.map(({ name, ownerName, positionAt }) => ({
      name,
      ownerName,
      positionAt,
    }))
  const newer = {
    name: names.newer,
    ownerName: 'Newer curator',
    positionAt: later.toISOString(),
  }
  const older = {
    name: names.older,
    ownerName: 'Older curator',
    positionAt: earlier.toISOString(),
  }
  const unknown = { name: names.unknown, ownerName: null, positionAt: null }

  const descending = await appearances('track', track.id, {
    libraryScope: 'outside',
    sortBy: 'positionAt',
    direction: 'desc',
  })
  expect(figures(descending)).toEqual([newer, older, unknown])

  const ascending = await appearances('track', track.id, {
    libraryScope: 'outside',
    sortBy: 'positionAt',
    direction: 'asc',
  })
  expect(figures(ascending)).toEqual([older, newer, unknown])
})

it('reads an older placement’s subscribers and entry date from its saved response, on a track, its album and its artist', async () => {
  const artistId = `artist_${randomUUID()}`
  await fixture
    .insert(schema.artist)
    .values({ id: artistId, name: unique('Invented band') })
  const albumId = await addAlbum()
  const track = await addTrack({ albumId })
  await fixture
    .insert(schema.mediaCredit)
    .values({ mediaItemId: track.id, artistId, role: 'artist' })
  const placement = (
    title: string,
    subscriberCount: number | null,
    enteredAt: string | undefined,
  ) => ({
    providerPlaylistId: randomUUID(),
    platformPlaylistId: nativeId(),
    title: unique(title),
    territory: null,
    curator: null,
    artworkUrl: null,
    sourceUrl: null,
    reportedPosition: 2,
    reportedTrackCount: 40,
    subscriberCount,
    enteredAt,
    sourceObservedAt: earlier,
  })
  const saved = placement('Saved figures', null, undefined)
  const stored = placement('Stored figures', 900, '2026-03-01T00:00:00.000Z')
  const unmatched = placement('Unmatched reply', null, undefined)
  const unreadable = placement('Unreadable figures', null, undefined)
  // The saved page as Soundcharts returned it: the figures sit on each item,
  // and the third item names another playlist than the placement in that row.
  const reply = {
    items: [
      {
        playlist: saved,
        latestSubscriberCount: 64000,
        entryDate: '2025-02-01T00:00:00+00:00',
      },
      {
        playlist: stored,
        latestSubscriberCount: 900,
        entryDate: '2026-03-01T00:00:00+00:00',
      },
      {
        playlist: { ...unmatched, providerPlaylistId: randomUUID() },
        latestSubscriberCount: 5,
        entryDate: '2024-01-01T00:00:00+00:00',
      },
      // A count and a date the placement list would not accept.
      {
        playlist: unreadable,
        latestSubscriberCount: -5,
        entryDate: '2025-02-01',
      },
    ].map(({ playlist, latestSubscriberCount, entryDate }) => ({
      playlist: {
        uuid: playlist.providerPlaylistId,
        platform: 'spotify',
        name: playlist.title,
        latestSubscriberCount,
        latestTrackCount: 40,
      },
      entryDate,
    })),
  }
  await publishSoundchartsPlacements({
    ...(await evidence(later, JSON.stringify(reply))),
    itemId: track.id,
    recordingId: null,
    platform: 'spotify',
    offset: 0,
    total: 4,
    nextOffset: null,
    placements: [saved, stored, unmatched, unreadable],
  })
  // Placements stored before about 6 December 2026 kept none of these keys.
  await fixture.execute(sql`
    update catalog_observation
    set details = details - 'subscriberCount' - 'trackCount' - 'enteredAt'
      - 'exitedAt' - 'peakPosition' - 'peakPositionAt'
    where provider = 'soundcharts'
      and operation in ('soundcharts-placement', 'soundcharts-playlist-source')
      and details->>'providerPlaylistId' in (${saved.providerPlaylistId}, ${unmatched.providerPlaylistId}, ${unreadable.providerPlaylistId})`)

  const figures = (page: ItemAppearancePage) =>
    page.items.map(({ name, subscriberCount, enteredAt }) => ({
      name,
      subscriberCount,
      enteredAt,
    }))
  const fromReply = { name: saved.title, subscriberCount: 64000 }
  const fromPlacement = { name: stored.title, subscriberCount: 900 }
  const unknown = { name: unmatched.title, subscriberCount: null }
  // Unknown values sort last, by name: Unmatched before Unreadable.
  const unread = { name: unreadable.title, subscriberCount: null }
  const trackFigures = {
    saved: { ...fromReply, enteredAt: '2025-02-01T00:00:00.000Z' },
    stored: { ...fromPlacement, enteredAt: '2026-03-01T00:00:00.000Z' },
    unknown: { ...unknown, enteredAt: null },
    unread: { ...unread, enteredAt: null },
  }
  const bySubscribers = {
    libraryScope: 'outside',
    sortBy: 'subscribers',
    direction: 'desc',
  }

  expect(figures(await appearances('track', track.id, bySubscribers))).toEqual([
    trackFigures.saved,
    trackFigures.stored,
    trackFigures.unknown,
    trackFigures.unread,
  ])
  expect(
    figures(
      await appearances('track', track.id, {
        libraryScope: 'outside',
        sortBy: 'enteredAt',
        direction: 'desc',
      }),
    ),
  ).toEqual([
    trackFigures.stored,
    trackFigures.saved,
    trackFigures.unknown,
    trackFigures.unread,
  ])
  for (const [kind, id] of [
    ['album', albumId],
    ['artist', artistId],
  ] as const)
    expect(figures(await appearances(kind, id, bySubscribers))).toEqual(
      [fromReply, fromPlacement, unknown, unread].map((row) => ({
        ...row,
        enteredAt: null,
      })),
    )
  expect(await getArtist(artistId, { includeHistory: 'false' })).toMatchObject({
    playlistCount: 4,
  })
})

it('queues no job', async () => {
  const before = await fixture.$count(schema.scrapeJob)
  for (const { kind, id } of [...subjects]) await appearances(kind, id)
  expect(await fixture.$count(schema.scrapeJob)).toBe(before)
  // Every job is one the fixtures wrote as finished.
  expect(
    await fixture.$count(
      schema.scrapeJob,
      ne(schema.scrapeJob.status, 'succeeded'),
    ),
  ).toBe(0)
})
