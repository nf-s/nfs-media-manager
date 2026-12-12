import { randomUUID } from 'node:crypto'
import { and, eq, inArray, sql, TransactionRollbackError } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import pg from 'pg'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import type { JsonValue } from '@repo/schemas/common'
import {
  MusicBrainzLocalLookupUnavailableReasonSchema,
  type MusicBrainzLocalAlbumCreditAnswer,
  type MusicBrainzLocalAlbumCreditLookupResult,
} from '@repo/schemas/musicbrainz-local'
import { env } from '@/env'
import { createStableId } from '@/lib/media-utils'
import type { SpotifyListingEntry } from '@/plugins/builtin/public-spotify'
import * as schema from '@/schemas/db'
// Load the Soundcharts services in the order the app loads them.
import '@/services/soundcharts-catalogue'
import * as catalogue from '@/services/album-catalogue'
import { mergeArtists } from '@/services/artist-merges'
import { listKeptArtistNames } from '@/services/artist-names'
import { undoLibraryChange } from '@/services/library-changes'
import {
  listCatalogObservations,
  provisionalCatalogArtistId,
  type CatalogOrigin,
} from '@/services/catalog-discoveries'
import {
  followPublicListingMergedNames,
  linkPublicListingAlbums,
  PublicListingArtistRecordSchema,
  repairPublicListingArtists,
  undoPublicListingArtistRepair,
  upgradePublicListingArtists,
  type PublicListingAlbumLinkUndo,
  type PublicListingArtistUndo,
} from '@/services/public-listing-artist-repair'
import {
  choosePlaylistProvider,
  publicPlaylistSource,
} from '@/services/public-playlist-source'
import {
  lookUpListingAlbumCredits,
  type ListingAlbumCreditLookup,
  type ListingAlbumCredits,
  type ListingCreditedArtist,
  type ListingTrackCredit,
} from '@/services/public-spotify-album-credits'
import {
  listingArtistId,
  observeSpotifyListingRecordings,
} from '@/services/public-spotify-recordings'
import { stageSpotifyListingPage } from '@/services/public-spotify-worker'
import { observeSoundchartsPlaylists } from '@/services/soundcharts-playlists'
import { observeSoundchartsRecordings } from '@/services/soundcharts-recordings'
import {
  createMusicBrainzLocalFixture,
  type MusicBrainzLocalFixture,
} from './fixtures/musicbrainz-local'

const local = { url: '' }

vi.mock('@/env', async (importOriginal) => {
  const { env: actual } = await importOriginal<typeof import('@/env')>()
  return {
    env: {
      ...actual,
      RUNTIME_KIND: 'node',
      get MUSICBRAINZ_LOCAL_DATABASE_URL() {
        return local.url
      },
    },
  }
})

const database = `listing_artists_${randomUUID().replaceAll('-', '')}`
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
  occurrenceKey: 'synthetic-listing',
}

const nativeId = () => randomUUID().replaceAll('-', '').slice(0, 22)
const unique = (name: string) => `${name} ${randomUUID().slice(0, 8)}`

function entry(
  position: number,
  options: Partial<SpotifyListingEntry> = {},
): SpotifyListingEntry {
  return {
    position,
    spotifyId: nativeId(),
    title: `Synthetic song ${position}`,
    artists: ['Synthetic artist'],
    album: 'Synthetic album',
    spotifyAlbumId: null,
    artworkUrl: null,
    durationSec: 200,
    isrc: null,
    unavailableReason: null,
    ...options,
  }
}

async function observe(entries: SpotifyListingEntry[]) {
  return fixture.transaction((tx) =>
    observeSpotifyListingRecordings(tx, entries, origin),
  )
}

async function credits(trackId: string) {
  return fixture
    .select({
      artistId: schema.mediaCredit.artistId,
      position: schema.mediaCredit.billingOrder,
      creditedAs: schema.mediaCredit.creditedAs,
    })
    .from(schema.mediaCredit)
    .where(eq(schema.mediaCredit.mediaItemId, trackId))
    .orderBy(schema.mediaCredit.billingOrder)
}

async function libraryArtist(name: string, mergedIntoId?: string) {
  const id = `artist_${randomUUID()}`
  await fixture.insert(schema.artist).values({ id, name, mergedIntoId })
  return id
}

async function artistRow(id: string) {
  const [row] = await fixture
    .select()
    .from(schema.artist)
    .where(eq(schema.artist.id, id))
  return row
}

it('lists each kept name once and leaves out repeats of the artist name', async () => {
  const target = await libraryArtist(unique('Kept Band'))
  const name = (await artistRow(target))?.name ?? ''
  const insert = (id: string, value: string) =>
    fixture.insert(schema.artist).values({
      id,
      name: value,
      catalogProvider: 'spotify',
      mergedIntoId: target,
    })
  await insert('catalog-artist_kept-a', name)
  await insert('catalog-artist_kept-b', name.toUpperCase())
  await insert('catalog-artist_kept-c', 'The Former Spelling')
  await insert('catalog-artist_kept-d', 'the former spelling')
  expect(await listKeptArtistNames(fixture, target)).toEqual([
    { id: 'catalog-artist_kept-c', name: 'The Former Spelling' },
  ])
})

it('credits library artists by exact name and shares one provisional artist per album', async () => {
  const known = unique('Library Band')
  const knownId = await libraryArtist(known)
  const survivorId = await libraryArtist(unique('Survivor Band'))
  const formerName = unique('Former Band')
  await libraryArtist(formerName, survivorId)
  const unknown = unique('Unknown Band')
  const albumA = nativeId()
  const albumB = nativeId()
  const before = await fixture
    .select({ id: schema.artist.id })
    .from(schema.artist)
  const tracks = await observe([
    entry(1, { artists: [unknown, known], spotifyAlbumId: albumA }),
    entry(2, { artists: [unknown], spotifyAlbumId: albumA }),
    entry(3, { artists: [unknown], spotifyAlbumId: albumB }),
    entry(4, { artists: [formerName], spotifyAlbumId: albumB }),
    entry(5, { artists: [unknown] }),
  ])
  const [first, second, third, fourth, fifth] = tracks
  if (!first || !second || !third || !fourth || !fifth)
    throw new Error('Missing listing shadow')
  const albumArtist = (album: string) =>
    listingArtistId({
      recordingId: '',
      name: unknown,
      position: 0,
      spotifyAlbumId: album,
    })
  expect(await credits(first)).toEqual([
    { artistId: albumArtist(albumA), position: 0, creditedAs: null },
    { artistId: knownId, position: 1, creditedAs: null },
  ])
  expect(await credits(second)).toEqual([
    { artistId: albumArtist(albumA), position: 0, creditedAs: null },
  ])
  // The same unknown name on another album stays a separate artist.
  expect(await credits(third)).toEqual([
    { artistId: albumArtist(albumB), position: 0, creditedAs: null },
  ])
  expect(albumArtist(albumA)).not.toBe(albumArtist(albumB))
  expect(await credits(fourth)).toEqual([
    { artistId: survivorId, position: 0, creditedAs: formerName },
  ])
  expect(await credits(fifth)).toEqual([
    {
      artistId: provisionalCatalogArtistId(
        'spotify',
        fifth,
        'artist',
        0,
        unknown,
      ),
      position: 0,
      creditedAs: null,
    },
  ])
  const after = await fixture
    .select({
      id: schema.artist.id,
      provider: schema.artist.catalogProvider,
      added: schema.artist.addedToLibrary,
    })
    .from(schema.artist)
  const added = after.filter(({ id }) => !before.some((row) => row.id === id))
  // Only the three provisional artists are new; no library artist is made or added.
  expect(added).toHaveLength(3)
  expect(added.every(({ provider }) => provider === 'spotify')).toBe(true)
  expect((await artistRow(knownId))?.addedToLibrary).toBe(false)
})

it('credits a name on a later album to the artist the owner merged it into', async () => {
  const name = unique('Merged Name')
  const [albumA, albumB, albumC, albumD] = [
    nativeId(),
    nativeId(),
    nativeId(),
    nativeId(),
  ]
  const placeholder = (album: string) =>
    listingArtistId({
      recordingId: '',
      name,
      position: 0,
      spotifyAlbumId: album,
    })
  const [first, second] = await observe([
    entry(1, { artists: [name], spotifyAlbumId: albumA }),
    entry(2, { artists: [name], spotifyAlbumId: albumB }),
  ])
  if (!first || !second) throw new Error('Missing listing shadow')
  // One name on two albums: two placeholder artists, never joined by name.
  expect(await credits(first)).toEqual([
    { artistId: placeholder(albumA), position: 0, creditedAs: null },
  ])
  expect(await credits(second)).toEqual([
    { artistId: placeholder(albumB), position: 0, creditedAs: null },
  ])

  // The owner merges album A's placeholder into album B's.
  const firstMerge = await mergeArtists({
    artistIds: [placeholder(albumA), placeholder(albumB)],
    targetId: placeholder(albumB),
    follow: false,
    reviewed: true,
  })
  const [third] = await observe([
    entry(3, { artists: [name], spotifyAlbumId: albumC }),
  ])
  if (!third) throw new Error('Missing listing shadow')
  expect(await credits(third)).toEqual([
    { artistId: placeholder(albumB), position: 0, creditedAs: null },
  ])
  expect(await artistRow(placeholder(albumC))).toBeUndefined()
  // The credit's evidence names the listed name and opens the merge.
  const evidence = async (artistId: string, trackId: string) =>
    (
      await listCatalogObservations(artistId, { page: 1, size: 50 }, 'artist')
    ).items.filter(
      (item) =>
        item.subjectId === trackId &&
        item.details.some(
          ({ label, value }) => label === 'source' && value === 'artist-merge',
        ),
    )
  expect(await evidence(placeholder(albumB), third)).toEqual([
    expect.objectContaining({
      relationshipRole: 'artist',
      libraryChangeId: firstMerge.id,
      details: expect.arrayContaining([
        { label: 'listedName', value: name },
        { label: 'Merged artist', value: name },
      ]),
    }),
  ])
  // The merged artist is shown by name, never by its ID.
  expect(
    (await evidence(placeholder(albumB), third)).flatMap(({ details }) =>
      details.filter(
        ({ label, value }) =>
          label === 'mergedArtistId' || value === placeholder(albumA),
      ),
    ),
  ).toEqual([])

  // Merged on into a library artist of another spelling, the name follows.
  const libraryId = await libraryArtist(unique('Library Spelling'))
  const secondMerge = await mergeArtists({
    artistIds: [placeholder(albumB), libraryId],
    targetId: libraryId,
    follow: false,
    reviewed: true,
  })
  const [fourth] = await observe([
    entry(4, { artists: [name], spotifyAlbumId: albumD }),
  ])
  if (!fourth) throw new Error('Missing listing shadow')
  expect(await credits(fourth)).toEqual([
    { artistId: libraryId, position: 0, creditedAs: name },
  ])
  expect(await artistRow(placeholder(albumD))).toBeUndefined()
  expect(await evidence(libraryId, fourth)).toEqual([
    expect.objectContaining({ libraryChangeId: secondMerge.id }),
  ])

  // Undoing the second merge leaves album A's placeholder merged into album
  // B's, so the later track follows that merge again.
  await undoLibraryChange(secondMerge.id)
  expect(await credits(fourth)).toEqual([
    { artistId: placeholder(albumB), position: 0, creditedAs: null },
  ])
  expect(await credits(third)).toEqual([
    { artistId: placeholder(albumB), position: 0, creditedAs: null },
  ])
  expect(await evidence(libraryId, fourth)).toEqual([])
  expect(await evidence(placeholder(albumB), fourth)).toEqual([
    expect.objectContaining({ libraryChangeId: firstMerge.id }),
  ])
  // Undoing the first, each later track returns to its own album's
  // placeholder, never another album's, and its evidence goes.
  await undoLibraryChange(firstMerge.id)
  for (const [track, album] of [
    [first, albumA],
    [third, albumC],
    [fourth, albumD],
  ] as const)
    expect(await credits(track)).toEqual([
      { artistId: placeholder(album), position: 0, creditedAs: null },
    ])
  expect(await evidence(placeholder(albumB), third)).toEqual([])
  expect(await evidence(placeholder(albumB), fourth)).toEqual([])
})

it('keeps a credit on the artist and renews its evidence when one of two merges of its name is undone', async () => {
  const name = unique('Twice Merged')
  const [albumA, albumB, albumC] = [nativeId(), nativeId(), nativeId()]
  const placeholder = (album: string) =>
    listingArtistId({
      recordingId: '',
      name,
      position: 0,
      spotifyAlbumId: album,
    })
  await observe([
    entry(1, { artists: [name], spotifyAlbumId: albumA }),
    entry(2, { artists: [name], spotifyAlbumId: albumB }),
  ])
  const target = await libraryArtist(unique('Twice Target'))
  const merges = new Map<string, string>()
  for (const album of [albumA, albumB]) {
    const change = await mergeArtists({
      artistIds: [placeholder(album), target],
      targetId: target,
      follow: false,
      reviewed: true,
    })
    merges.set(placeholder(album), change.id)
  }
  const [third] = await observe([
    entry(3, { artists: [name], spotifyAlbumId: albumC }),
  ])
  if (!third) throw new Error('Missing listing shadow')
  const evidence = async () =>
    (
      await listCatalogObservations(target, { page: 1, size: 50 }, 'artist')
    ).items.filter(({ subjectId }) => subjectId === third)
  const [citedChange] = (await evidence()).map(
    ({ libraryChangeId }) => libraryChangeId,
  )
  const cited = [...merges].find(([, id]) => id === citedChange)?.[0]
  const other = [placeholder(albumA), placeholder(albumB)].find(
    (id) => id !== cited,
  )
  if (!cited || !other) throw new Error('Missing merge evidence')
  await undoLibraryChange(merges.get(cited) ?? '')
  expect(await credits(third)).toEqual([
    { artistId: target, position: 0, creditedAs: name },
  ])
  expect(await evidence()).toEqual([
    expect.objectContaining({
      libraryChangeId: merges.get(other),
      details: expect.arrayContaining([
        { label: 'Merged artist', value: name },
      ]),
    }),
  ])
})

it('keeps a name the owner merged into two different artists on its album placeholder', async () => {
  const name = unique('Split Name')
  const [albumA, albumB, albumC] = [nativeId(), nativeId(), nativeId()]
  const placeholder = (album: string) =>
    listingArtistId({
      recordingId: '',
      name,
      position: 0,
      spotifyAlbumId: album,
    })
  await observe([
    entry(1, { artists: [name], spotifyAlbumId: albumA }),
    entry(2, { artists: [name], spotifyAlbumId: albumB }),
  ])
  const one = await libraryArtist(unique('First Artist'))
  const two = await libraryArtist(unique('Second Artist'))
  await mergeArtists({
    artistIds: [placeholder(albumA), one],
    targetId: one,
    follow: false,
    reviewed: true,
  })
  await mergeArtists({
    artistIds: [placeholder(albumB), two],
    targetId: two,
    follow: false,
    reviewed: true,
  })
  const [third] = await observe([
    entry(3, { artists: [name], spotifyAlbumId: albumC }),
  ])
  if (!third) throw new Error('Missing listing shadow')
  expect(await credits(third)).toEqual([
    { artistId: placeholder(albumC), position: 0, creditedAs: null },
  ])
})

it('credits a new Soundcharts shadow only when its whole artist text names a library artist', async () => {
  const known = unique('Chart Band')
  const knownId = await libraryArtist(known)
  const before = await fixture
    .select({ id: schema.artist.id })
    .from(schema.artist)
  const shadows = await fixture.transaction((tx) =>
    observeSoundchartsRecordings(
      tx,
      'spotify',
      [known, `${known}, Guest`, unique('Chart Stranger')].map(
        (artist, index) => ({
          position: index + 1,
          recordingId: randomUUID(),
          title: `Chart song ${index}`,
          artist,
          artworkUrl: null,
          durationSec: null,
        }),
      ),
      {
        provider: 'soundcharts',
        operation: 'playlist-contents',
        occurrenceKey: 'synthetic-chart',
      },
    ),
  )
  const [named, joint, stranger] = shadows
  if (!named || !joint || !stranger) throw new Error('Missing chart shadow')
  expect(await credits(named)).toEqual([
    { artistId: knownId, position: 0, creditedAs: null },
  ])
  expect(await credits(joint)).toEqual([])
  expect(await credits(stranger)).toEqual([])
  expect(
    await fixture.select({ id: schema.artist.id }).from(schema.artist),
  ).toHaveLength(before.length)
})

/** A shadow and its per-recording artists, as listings wrote them before. */
async function legacyShadow(
  names: string[],
  options: { album?: string | null; inLibrary?: boolean } = {},
) {
  const id = `library-track_${randomUUID()}`
  await fixture.insert(schema.mediaItem).values({
    id,
    title: 'Listed song',
    slug: id,
    mediaType: 'track',
    sourceLabel: 'spotify',
    inLibrary: options.inLibrary ?? false,
  })
  await fixture.insert(schema.libraryTrack).values({
    mediaItemId: id,
    spotifyTrackId: nativeId(),
    spotifyAlbumId: options.album ?? null,
  })
  await fixture.insert(schema.catalogObservation).values({
    id: randomUUID(),
    targetKind: 'track',
    targetId: id,
    provider: 'social-fetch',
    operation: 'playlist-contents',
    relationshipRole: 'playlist_entry',
  })
  const artists = names.map((name, position) => ({
    id: provisionalCatalogArtistId('spotify', id, 'artist', position, name),
    name,
    position,
  }))
  await fixture.insert(schema.artist).values(
    artists.map(({ id: artistId, name }) => ({
      id: artistId,
      name,
      sortName: name,
      catalogProvider: 'spotify',
    })),
  )
  await fixture.insert(schema.mediaCredit).values(
    artists.map(({ id: artistId, position }) => ({
      mediaItemId: id,
      artistId,
      role: 'artist',
      billingOrder: position,
    })),
  )
  return { id, artists: artists.map(({ id: artistId }) => artistId) }
}

it('repairs listing artists in pages, skipping protected tracks, and records each move', async () => {
  const album = nativeId()
  const unknown = unique('Repair Band')
  const known = unique('Repair Library Band')
  const knownId = await libraryArtist(known)
  const first = await legacyShadow([unknown, known], { album })
  const second = await legacyShadow([unknown], { album })
  const loose = await legacyShadow([unknown])
  const owned = await legacyShadow([unknown], { album, inLibrary: true })
  const edited = await legacyShadow([unknown], { album })
  await fixture.insert(schema.mediaOverride).values({
    id: randomUUID(),
    mediaItemId: edited.id,
    field: 'title',
    value: 'Edited title',
  })
  const observed = await legacyShadow([unique('Observed Band')], { album })
  await fixture.insert(schema.catalogObservation).values({
    id: randomUUID(),
    targetKind: 'artist',
    targetId: observed.artists[0] ?? '',
    provider: 'spotify',
    operation: 'catalog',
  })
  const albumArtist = listingArtistId({
    recordingId: '',
    name: unknown,
    position: 0,
    spotifyAlbumId: album,
  })
  const snapshot = async () => ({
    artists: await fixture
      .select({
        id: schema.artist.id,
        name: schema.artist.name,
        merged: schema.artist.mergedIntoId,
      })
      .from(schema.artist)
      .orderBy(schema.artist.id),
    credits: await fixture
      .select()
      .from(schema.mediaCredit)
      .orderBy(schema.mediaCredit.mediaItemId, schema.mediaCredit.artistId),
  })

  const initial = await snapshot()
  const preview = await repairPublicListingArtists(fixture, { pageSize: 2 })
  expect(preview).toMatchObject({
    apply: false,
    candidates: 4,
    toLibraryArtist: 1,
    toAlbumArtist: 2,
    unchanged: 1,
    albumArtistsCreated: 1,
    creditsMoved: 3,
    artistsDeleted: 3,
    next: null,
  })
  expect(await snapshot()).toEqual(initial)

  const recorded: PublicListingArtistUndo[] = []
  const applied = await repairPublicListingArtists(fixture, {
    apply: true,
    pageSize: 2,
    onApplied: async (entries) => {
      recorded.push(...entries)
    },
  })
  expect(applied).toMatchObject({
    apply: true,
    candidates: 4,
    toLibraryArtist: 1,
    toAlbumArtist: 2,
    unchanged: 1,
    albumArtistsCreated: 1,
    creditsMoved: 3,
    artistsDeleted: 3,
  })
  expect(await credits(first.id)).toEqual([
    { artistId: albumArtist, position: 0, creditedAs: null },
    { artistId: knownId, position: 1, creditedAs: null },
  ])
  expect(await credits(second.id)).toEqual([
    { artistId: albumArtist, position: 0, creditedAs: null },
  ])
  expect(await credits(loose.id)).toEqual([
    { artistId: loose.artists[0], position: 0, creditedAs: null },
  ])
  for (const protectedTrack of [owned, edited, observed])
    expect(await credits(protectedTrack.id)).toEqual([
      { artistId: protectedTrack.artists[0], position: 0, creditedAs: null },
    ])
  const remaining = await fixture
    .select({ id: schema.artist.id })
    .from(schema.artist)
    .where(
      inArray(schema.artist.id, [
        ...first.artists,
        ...second.artists,
        ...loose.artists,
        ...owned.artists,
        ...edited.artists,
        ...observed.artists,
      ]),
    )
  expect(remaining.map(({ id }) => id).sort()).toEqual(
    [
      ...loose.artists,
      ...owned.artists,
      ...edited.artists,
      ...observed.artists,
    ].sort(),
  )
  expect((await artistRow(knownId))?.addedToLibrary).toBe(false)
  const byTrack = (
    left: { trackId: string; position: number },
    right: { trackId: string; position: number },
  ) =>
    `${left.trackId}${left.position}`.localeCompare(
      `${right.trackId}${right.position}`,
    )
  expect(
    recorded
      .map((move) => ({
        oldArtist: move.oldArtist.id,
        name: move.oldArtist.name,
        trackId: move.trackId,
        position: move.position,
        newArtistId: move.newArtistId,
        newPosition: move.newPosition,
        newCreditedAs: move.newCreditedAs,
        oldCreditedAs: move.oldCreditedAs,
        alreadyCredited: move.alreadyCredited,
      }))
      .sort(byTrack),
  ).toEqual(
    [
      [first.artists[0], unknown, first.id, 0, albumArtist],
      [first.artists[1], known, first.id, 1, knownId],
      [second.artists[0], unknown, second.id, 0, albumArtist],
    ]
      .map(([oldArtist, name, trackId, position, newArtistId]) => ({
        oldArtist,
        name,
        trackId,
        position,
        newArtistId,
        newPosition: position,
        newCreditedAs: null,
        oldCreditedAs: null,
        alreadyCredited: false,
      }))
      .sort(byTrack),
  )
  // Only the album artist made by the repair may be removed on undo.
  expect(
    recorded.some(
      ({ createdArtist, newArtistId }) =>
        createdArtist && newArtistId === albumArtist,
    ),
  ).toBe(true)
  expect(
    recorded.some(
      ({ createdArtist, newArtistId }) =>
        createdArtist && newArtistId === knownId,
    ),
  ).toBe(false)

  const again = await repairPublicListingArtists(fixture, { apply: true })
  expect(again).toMatchObject({ creditsMoved: 0, artistsDeleted: 0 })
  const [kept] = await fixture
    .select({ name: schema.artist.name })
    .from(schema.artist)
    .where(
      and(
        eq(schema.artist.id, albumArtist),
        eq(schema.artist.catalogProvider, 'spotify'),
      ),
    )
  expect(kept).toEqual({ name: unknown })
})

/** Full rows, with timestamps as text so microseconds count. */
async function rows(artistIds: string[], trackIds: string[]) {
  const artists = await fixture.execute(sql`
    select id, name, sort_name, catalog_provider, catalog_external_id, added_to_library,
      scrobble_count, merged_into_id, created_at::text, updated_at::text
    from artist where id = any(${sql.param(artistIds)}::text[]) order by id`)
  const creditRows = await fixture.execute(sql`
    select * from media_credit where media_item_id = any(${sql.param(trackIds)}::text[])
    order by media_item_id, billing_order, artist_id`)
  return { artists: artists.rows, credits: creditRows.rows }
}

async function applyRepair() {
  const recorded: PublicListingArtistUndo[] = []
  await repairPublicListingArtists(fixture, {
    apply: true,
    limit: 5000,
    onApplied: async (entries) => {
      recorded.push(...entries)
    },
  })
  return recorded
}

it('undoes a repair exactly and only once', async () => {
  const album = nativeId()
  const unknown = unique('Undo Band')
  const known = unique('Undo Library Band')
  const knownId = await libraryArtist(known)
  const first = await legacyShadow([unknown, known], { album })
  const second = await legacyShadow([unknown], { album })
  const albumArtist = listingArtistId({
    recordingId: '',
    name: unknown,
    position: 0,
    spotifyAlbumId: album,
  })
  // Values a fresh row would not have, so a restore must copy them.
  await fixture.execute(sql`
    update artist set scrobble_count = 7, sort_name = 'Sorted, Undo',
      created_at = '2025-03-04 05:06:07.123456', updated_at = '2026-01-02 03:04:05.654321'
    where id = ${first.artists[0] ?? ''}`)
  const artistIds = [...first.artists, ...second.artists, albumArtist, knownId]
  const trackIds = [first.id, second.id]
  const before = await rows(artistIds, trackIds)

  const recorded = (await applyRepair()).filter(({ trackId }) =>
    trackIds.includes(trackId),
  )
  expect(recorded).toHaveLength(3)
  const repaired = await rows(artistIds, trackIds)
  expect(repaired).not.toEqual(before)

  expect(await undoPublicListingArtistRepair(fixture, recorded)).toEqual({
    apply: false,
    entries: 3,
    restored: 3,
    alreadyUndone: 0,
    changed: 0,
    artistsRemoved: 1,
    artistsKept: 0,
  })
  expect(await rows(artistIds, trackIds)).toEqual(repaired)

  expect(
    await undoPublicListingArtistRepair(fixture, recorded, {
      apply: true,
      pageSize: 2,
    }),
  ).toEqual({
    apply: true,
    entries: 3,
    restored: 3,
    alreadyUndone: 0,
    changed: 0,
    artistsRemoved: 1,
    artistsKept: 0,
  })
  expect(await rows(artistIds, trackIds)).toEqual(before)

  expect(
    await undoPublicListingArtistRepair(fixture, recorded, { apply: true }),
  ).toEqual({
    apply: true,
    entries: 3,
    restored: 0,
    alreadyUndone: 3,
    changed: 0,
    artistsRemoved: 0,
    artistsKept: 0,
  })
  expect(await rows(artistIds, trackIds)).toEqual(before)
})

it('leaves and counts an entry changed after the repair', async () => {
  const album = nativeId()
  const unknown = unique('Changed Band')
  const edited = await legacyShadow([unknown], { album })
  const kept = await legacyShadow([unknown], { album })
  const albumArtist = listingArtistId({
    recordingId: '',
    name: unknown,
    position: 0,
    spotifyAlbumId: album,
  })
  const trackIds = [edited.id, kept.id]
  const before = await rows([...kept.artists], [kept.id])
  const recorded = (await applyRepair()).filter(({ trackId }) =>
    trackIds.includes(trackId),
  )
  await fixture
    .update(schema.mediaCredit)
    .set({ creditedAs: 'Edited credit' })
    .where(eq(schema.mediaCredit.mediaItemId, edited.id))

  expect(
    await undoPublicListingArtistRepair(fixture, recorded, { apply: true }),
  ).toEqual({
    apply: true,
    entries: 2,
    restored: 1,
    alreadyUndone: 0,
    changed: 1,
    artistsRemoved: 0,
    artistsKept: 1,
  })
  expect(await rows([...kept.artists], [kept.id])).toEqual(before)
  expect(await credits(edited.id)).toEqual([
    { artistId: albumArtist, position: 0, creditedAs: 'Edited credit' },
  ])
  expect(await artistRow(edited.artists[0] ?? '')).toBeUndefined()
  expect((await artistRow(albumArtist))?.name).toBe(unknown)
})

it.each([1, undefined])(
  'undoes two names that moved to one credit, in pages of %s',
  async (pageSize) => {
    const known = unique('Shared Library Band')
    const knownId = await libraryArtist(known)
    const alias = unique('Shared Former Band')
    const aliasId = await libraryArtist(alias, knownId)
    const shadow = await legacyShadow([known, alias])
    const artistIds = [...shadow.artists, knownId, aliasId]
    const before = await rows(artistIds, [shadow.id])
    expect(before.credits).toHaveLength(2)

    const recorded = (await applyRepair()).filter(
      ({ trackId }) => trackId === shadow.id,
    )
    expect(recorded).toHaveLength(2)
    expect(await credits(shadow.id)).toEqual([
      { artistId: knownId, position: 0, creditedAs: null },
    ])

    expect(
      await undoPublicListingArtistRepair(fixture, recorded, {
        apply: true,
        pageSize,
      }),
    ).toEqual({
      apply: true,
      entries: 2,
      restored: 2,
      alreadyUndone: 0,
      changed: 0,
      artistsRemoved: 0,
      artistsKept: 0,
    })
    expect(await rows(artistIds, [shadow.id])).toEqual(before)
    expect(
      await undoPublicListingArtistRepair(fixture, recorded, {
        apply: true,
        pageSize,
      }),
    ).toMatchObject({ restored: 0, alreadyUndone: 2, changed: 0 })
    expect(await rows(artistIds, [shadow.id])).toEqual(before)
  },
)

it('keeps an album artist that gained a reference after the repair', async () => {
  const album = nativeId()
  const unknown = unique('Profiled Band')
  const shadow = await legacyShadow([unknown], { album })
  const albumArtist = listingArtistId({
    recordingId: '',
    name: unknown,
    position: 0,
    spotifyAlbumId: album,
  })
  const recorded = (await applyRepair()).filter(
    ({ trackId }) => trackId === shadow.id,
  )
  expect(recorded[0]?.createdArtist?.id).toBe(albumArtist)
  await fixture.insert(schema.artistProviderSnapshot).values({
    id: randomUUID(),
    artistId: albumArtist,
    provider: 'spotify',
    payload: {},
    normalizedData: {},
  })
  expect(
    await undoPublicListingArtistRepair(fixture, recorded, { apply: true }),
  ).toEqual({
    apply: true,
    entries: 1,
    restored: 1,
    alreadyUndone: 0,
    changed: 0,
    artistsRemoved: 0,
    artistsKept: 1,
  })
  expect((await artistRow(albumArtist))?.name).toBe(unknown)
  expect(await credits(shadow.id)).toEqual([
    { artistId: shadow.artists[0], position: 0, creditedAs: null },
  ])
})

/** A library artist whose current profile from `provider` holds `externalId`. */
async function profiledArtist(
  name: string,
  provider: string,
  externalId: string,
) {
  const id = await libraryArtist(name)
  const snapshot = randomUUID()
  await fixture.execute(sql`
    insert into artist_provider_snapshot (id, artist_id, provider, payload, normalized_data)
    values (${snapshot}, ${id}, ${provider}, '{}'::jsonb, ${JSON.stringify({ externalId })}::jsonb)`)
  await fixture.execute(sql`
    insert into artist_provider_current_state (artist_id, provider, latest_snapshot_id)
    values (${id}, ${provider}, ${snapshot})`)
  return id
}

function credited(
  name: string,
  spotifyArtistIds: string[] = [],
  creditedAs = name,
): ListingCreditedArtist {
  return {
    mbid: randomUUID(),
    name,
    creditedAs,
    joinPhrase: '',
    spotifyArtistIds,
  }
}

/** A hand-built MusicBrainz answer pairing each entry with a track crediting `artists`. */
function answered(
  pairs: [SpotifyListingEntry, ListingCreditedArtist[]][],
): ListingAlbumCredits {
  return new Map(
    pairs.flatMap(([item, artists]): [string, ListingTrackCredit][] =>
      item.spotifyId && item.spotifyAlbumId
        ? [
            [
              item.spotifyId,
              {
                exportName: 'invented-export',
                spotifyAlbumId: item.spotifyAlbumId,
                releaseMbid: randomUUID(),
                trackMbid: randomUUID(),
                method: 'spotify-track',
                artists,
              },
            ],
          ]
        : [],
    ),
  )
}

/** Every artist row without its timestamps. */
async function artistRows(reader: Pick<typeof fixture, 'execute'> = fixture) {
  const { rows } = await reader.execute(sql`
    select id, name, sort_name, catalog_provider, catalog_external_id,
      added_to_library, merged_into_id
    from artist order by id`)
  return rows
}

/** Existing artists are unchanged; new ones are outside the library and unmerged. */
async function expectNoMergeOrAddition(before: Record<string, unknown>[]) {
  const after = await artistRows()
  const kept = new Set(before.map(({ id }) => id))
  expect(after.filter(({ id }) => kept.has(id))).toEqual(before)
  for (const row of after.filter(({ id }) => !kept.has(id)))
    expect(row).toMatchObject({
      added_to_library: false,
      merged_into_id: null,
    })
}

async function creditEvidence(trackId: string) {
  return fixture
    .select({
      artistId: schema.catalogObservation.targetId,
      role: schema.catalogObservation.relationshipRole,
      position: schema.catalogObservation.position,
      details: schema.catalogObservation.details,
    })
    .from(schema.catalogObservation)
    .where(
      and(
        eq(schema.catalogObservation.targetKind, 'artist'),
        eq(schema.catalogObservation.subjectKind, 'track'),
        eq(schema.catalogObservation.subjectId, trackId),
      ),
    )
    .orderBy(schema.catalogObservation.position)
}

async function observeAnswered(
  entries: SpotifyListingEntry[],
  albumCredits: ListingAlbumCredits,
) {
  return fixture.transaction((tx) =>
    observeSpotifyListingRecordings(tx, entries, origin, albumCredits),
  )
}

it('credits the artist that holds the MusicBrainz artist’s Spotify ID or MBID, whatever its name', async () => {
  const album = nativeId()
  const spotifyArtist = nativeId()
  const holder = await profiledArtist(
    unique('Spotify Holder'),
    'spotify',
    spotifyArtist,
  )
  const mbOnly = credited('Pell Marrow', [], 'P. Marrow')
  const mbHolder = await profiledArtist(
    unique('Profile Holder'),
    'musicbrainz',
    mbOnly.mbid,
  )
  const catalogMb = credited('Catalog Person')
  const catalogHolder = `catalog-artist_${randomUUID()}`
  await fixture.insert(schema.artist).values({
    id: catalogHolder,
    name: 'Catalog Person',
    catalogProvider: 'musicbrainz',
    catalogExternalId: catalogMb.mbid,
  })
  const before = await artistRows()
  const entries = [
    entry(1, { artists: ['Lumen Choir'], spotifyAlbumId: album }),
    entry(2, { artists: ['P. Marrow'], spotifyAlbumId: album }),
    entry(3, { artists: ['Catalog Person'], spotifyAlbumId: album }),
  ]
  const [first, second, third] = entries
  if (!first || !second || !third) throw new Error('Missing entry')
  const onSpotify = credited('Lumen Choir', [spotifyArtist])
  const tracks = await observeAnswered(
    entries,
    answered([
      [first, [onSpotify]],
      [second, [mbOnly]],
      [third, [catalogMb]],
    ]),
  )
  const [one, two, three] = tracks
  if (!one || !two || !three) throw new Error('Missing listing shadow')
  // The listed name is kept where the artist's own name differs.
  expect(await credits(one)).toEqual([
    { artistId: holder, position: 0, creditedAs: 'Lumen Choir' },
  ])
  expect(await credits(two)).toEqual([
    { artistId: mbHolder, position: 0, creditedAs: 'P. Marrow' },
  ])
  expect(await credits(three)).toEqual([
    { artistId: catalogHolder, position: 0, creditedAs: null },
  ])
  expect(await creditEvidence(one)).toEqual([
    {
      artistId: holder,
      role: 'artist',
      position: 1,
      details: {
        source: 'musicbrainz-local',
        exportName: 'invented-export',
        listedName: 'Lumen Choir',
        spotifyAlbumId: album,
        releaseMbid: expect.any(String),
        releaseTrackMbid: expect.any(String),
        pairedBy: 'spotify-track',
        artistMbid: onSpotify.mbid,
        spotifyArtistId: spotifyArtist,
        chosenBy: 'existing-artist-identity',
      },
    },
  ])
  expect(await creditEvidence(two)).toMatchObject([
    {
      artistId: mbHolder,
      details: {
        artistMbid: mbOnly.mbid,
        spotifyArtistId: null,
        chosenBy: 'existing-artist-identity',
      },
    },
  ])
  // Nothing new: no provisional artist for names MusicBrainz resolved.
  expect(await artistRows()).toEqual(before)
  await expectNoMergeOrAddition(before)
})

it('credits the library artist of the exact name when no artist holds the identity', async () => {
  const album = nativeId()
  const known = unique('Exact Name Band')
  const knownId = await libraryArtist(known)
  const before = await artistRows()
  const listed = entry(1, { artists: [known], spotifyAlbumId: album })
  const [track] = await observeAnswered(
    [listed],
    answered([[listed, [credited(known, [nativeId()])]]]),
  )
  if (!track) throw new Error('Missing listing shadow')
  expect(await credits(track)).toEqual([
    { artistId: knownId, position: 0, creditedAs: null },
  ])
  expect(await creditEvidence(track)).toEqual([])
  expect(await artistRows()).toEqual(before)
})

it('creates one outside-library artist per identity, shared across albums', async () => {
  const spotifyArtist = nativeId()
  const onSpotify = credited(unique('New Spotify Band'), [spotifyArtist])
  const unlinked = credited(unique('MusicBrainz Only'))
  const twoLinks = credited(unique('Two Links'), [nativeId(), nativeId()])
  const before = await artistRows()
  const entries = [
    entry(1, { artists: [onSpotify.name], spotifyAlbumId: nativeId() }),
    entry(2, { artists: [onSpotify.name], spotifyAlbumId: nativeId() }),
    entry(3, { artists: [unlinked.name], spotifyAlbumId: nativeId() }),
    entry(4, { artists: [twoLinks.name], spotifyAlbumId: nativeId() }),
  ]
  const [first, second, third, fourth] = entries
  if (!first || !second || !third || !fourth) throw new Error('Missing entry')
  const tracks = await observeAnswered(
    entries,
    answered([
      [first, [onSpotify]],
      [second, [onSpotify]],
      [third, [unlinked]],
      [fourth, [twoLinks]],
    ]),
  )
  const [one, two, three, four] = tracks
  if (!one || !two || !three || !four) throw new Error('Missing listing shadow')
  const spotifyRow = createStableId(
    'catalog-artist',
    JSON.stringify(['spotify', spotifyArtist]),
  )
  const mbRow = (mbid: string) =>
    createStableId('catalog-artist', JSON.stringify(['musicbrainz', mbid]))
  for (const track of [one, two])
    expect(await credits(track)).toEqual([
      { artistId: spotifyRow, position: 0, creditedAs: null },
    ])
  expect(await credits(three)).toEqual([
    { artistId: mbRow(unlinked.mbid), position: 0, creditedAs: null },
  ])
  expect(await credits(four)).toEqual([
    { artistId: mbRow(twoLinks.mbid), position: 0, creditedAs: null },
  ])
  expect(await artistRow(spotifyRow)).toMatchObject({
    name: onSpotify.name,
    catalogProvider: 'spotify',
    catalogExternalId: spotifyArtist,
    addedToLibrary: false,
  })
  expect(await artistRow(mbRow(unlinked.mbid))).toMatchObject({
    name: unlinked.name,
    catalogProvider: 'musicbrainz',
    catalogExternalId: unlinked.mbid,
    addedToLibrary: false,
  })
  expect(await creditEvidence(one)).toMatchObject([
    {
      artistId: spotifyRow,
      details: {
        spotifyArtistId: spotifyArtist,
        chosenBy: 'new-artist-identity',
      },
    },
  ])
  expect(await creditEvidence(four)).toMatchObject([
    { details: { spotifyArtistId: null, chosenBy: 'new-artist-identity' } },
  ])
  const added = (await artistRows()).filter(
    ({ id }) => !before.some((row) => row.id === id),
  )
  expect(added.map(({ id }) => id).sort()).toEqual(
    [spotifyRow, mbRow(unlinked.mbid), mbRow(twoLinks.mbid)].sort(),
  )
  await expectNoMergeOrAddition(before)
})

it('neither drops a listed artist nor adds one MusicBrainz credits alone', async () => {
  const album = nativeId()
  const ondine = credited(unique('Ondine Vale'), [nativeId()])
  const corwin = credited(unique('Corwin Ash'), [nativeId()])
  const guest = unique('Listed Guest')
  const entries = [
    entry(1, { artists: [ondine.name, guest], spotifyAlbumId: album }),
    entry(2, { artists: [ondine.name], spotifyAlbumId: album }),
  ]
  const [first, second] = entries
  if (!first || !second) throw new Error('Missing entry')
  const [one, two] = await observeAnswered(
    entries,
    answered([
      [first, [ondine]],
      [second, [ondine, corwin]],
    ]),
  )
  if (!one || !two) throw new Error('Missing listing shadow')
  const ondineRow = createStableId(
    'catalog-artist',
    JSON.stringify(['spotify', ondine.spotifyArtistIds[0]]),
  )
  expect(await credits(one)).toEqual([
    { artistId: ondineRow, position: 0, creditedAs: null },
    {
      artistId: listingArtistId({
        recordingId: one,
        name: guest,
        position: 1,
        spotifyAlbumId: album,
      }),
      position: 1,
      creditedAs: null,
    },
  ])
  expect(await credits(two)).toEqual([
    { artistId: ondineRow, position: 0, creditedAs: null },
  ])
  expect(await creditEvidence(one)).toHaveLength(1)
  expect(
    await fixture
      .select({ id: schema.artist.id })
      .from(schema.artist)
      .where(eq(schema.artist.name, corwin.name)),
  ).toEqual([])
})

it('leaves an artist whose identities two existing artists hold to its name, and uses MusicBrainz for the rest', async () => {
  const album = nativeId()
  const [firstId, secondId, cleanId] = [nativeId(), nativeId(), nativeId()]
  const firstHolder = await profiledArtist(
    unique('First Holder'),
    'spotify',
    firstId,
  )
  await profiledArtist(unique('Second Holder'), 'spotify', secondId)
  const cleanHolder = await profiledArtist(
    unique('Clean Holder'),
    'spotify',
    cleanId,
  )
  const disputed = credited(unique('Disputed'), [firstId, secondId])
  const clean = credited(unique('Clean'), [cleanId])
  const before = await artistRows()
  const listed = entry(1, {
    artists: [disputed.name, clean.name],
    spotifyAlbumId: album,
  })
  const [track] = await observeAnswered(
    [listed],
    answered([[listed, [disputed, clean]]]),
  )
  if (!track) throw new Error('Missing listing shadow')
  expect(await credits(track)).toEqual([
    {
      artistId: listingArtistId({
        recordingId: track,
        name: disputed.name,
        position: 0,
        spotifyAlbumId: album,
      }),
      position: 0,
      creditedAs: null,
    },
    { artistId: cleanHolder, position: 1, creditedAs: clean.name },
  ])
  expect((await creditEvidence(track)).map(({ artistId }) => artistId)).toEqual(
    [cleanHolder],
  )
  expect(
    (await credits(track)).some(({ artistId }) => artistId === firstHolder),
  ).toBe(false)
  await expectNoMergeOrAddition(before)
})

/** A page staged and rolled back, as rows without timestamps. */
async function stagedAndRolledBack(
  entries: SpotifyListingEntry[],
  albumCredits?: ListingAlbumCredits,
) {
  const results: Record<string, unknown>[] = []
  await fixture
    .transaction(async (tx) => {
      const tracks = await observeSpotifyListingRecordings(
        tx,
        entries,
        origin,
        albumCredits,
      )
      const ids = sql`${sql.param(tracks.flatMap((id) => id ?? []))}::text[]`
      const read = async (query: ReturnType<typeof sql>) =>
        (await tx.execute(query)).rows
      results.push({
        tracks,
        artists: await artistRows(tx),
        credits: await read(sql`
          select * from media_credit where media_item_id = any(${ids})
          order by media_item_id, billing_order, artist_id`),
        recordings: await read(sql`
          select media_item_id, spotify_track_id, spotify_album_id,
            album_media_item_id, album_link_strategy, album_name
          from library_track where media_item_id = any(${ids}) order by media_item_id`),
        references: await read(sql`
          select id, media_item_id, provider, reference_type, external_id, metadata
          from provider_reference where media_item_id = any(${ids}) order by id`),
        observations: await read(sql`
          select id, target_kind, target_id, subject_kind, subject_id,
            relationship_role, position, details
          from catalog_observation order by id`),
      })
      tx.rollback()
    })
    .catch((error: unknown) => {
      if (!(error instanceof TransactionRollbackError)) throw error
    })
  const [result] = results
  if (!result) throw new Error('Nothing was staged')
  return result
}

it('stages exactly as without MusicBrainz when it gives no usable answer', async () => {
  const album = nativeId()
  const known = unique('Unchanged Library Band')
  await libraryArtist(known)
  const linked = nativeId()
  await profiledArtist(unique('Unused Holder'), 'spotify', linked)
  const entries = [
    entry(1, {
      artists: [unique('Unchanged Band'), known],
      spotifyAlbumId: album,
    }),
    entry(2, { artists: [known], spotifyAlbumId: album }),
    entry(3, { artists: [unique('Loose Band')] }),
  ]
  const expected = await stagedAndRolledBack(entries)
  expect(await stagedAndRolledBack(entries, new Map())).toEqual(expected)
  // An answer for another album than the one the shadow lists is not used.
  const [first] = entries
  if (!first) throw new Error('Missing entry')
  expect(
    await stagedAndRolledBack(
      entries,
      answered([
        [{ ...first, spotifyAlbumId: nativeId() }, [credited(known, [linked])]],
      ]),
    ),
  ).toEqual(expected)
  // Unknown and conflicting albums, unpaired and ambiguous entries, and every
  // unavailable reason give no credits.
  const unanswered = async (
    respond: () => MusicBrainzLocalAlbumCreditLookupResult,
  ) => lookUpListingAlbumCredits(entries, async () => respond())
  const outcomes: MusicBrainzLocalAlbumCreditLookupResult[] = [
    ...MusicBrainzLocalLookupUnavailableReasonSchema.options.map(
      (reason): MusicBrainzLocalAlbumCreditLookupResult => ({
        status: 'unavailable',
        reason,
        retryAfterMs: null,
      }),
    ),
    {
      status: 'ok',
      exportName: 'invented-export',
      elapsedMs: 1,
      albums: [
        {
          spotifyAlbumId: album,
          outcome: 'conflict',
          linkedReleases: 2,
          release: null,
          entries: [],
        },
      ],
    },
    {
      status: 'ok',
      exportName: 'invented-export',
      elapsedMs: 1,
      albums: [
        {
          spotifyAlbumId: album,
          outcome: 'unmatched',
          linkedReleases: 0,
          release: null,
          entries: [],
        },
      ],
    },
    {
      status: 'ok',
      exportName: 'invented-export',
      elapsedMs: 1,
      albums: [
        {
          spotifyAlbumId: album,
          outcome: 'matched',
          linkedReleases: 1,
          release: {
            mbid: randomUUID(),
            releaseGroupMbid: randomUUID(),
            title: 'Invented release',
            artistCredit: { name: known, artists: [credited(known, [linked])] },
          },
          entries: entries.slice(0, 2).map(({ spotifyId }, index) => ({
            key: spotifyId ?? '',
            outcome: index ? 'ambiguous' : 'unpaired',
            method: null,
            track: null,
          })),
        },
      ],
    },
  ]
  for (const outcome of outcomes) {
    const albumCredits = await unanswered(() => outcome)
    expect(albumCredits.size).toBe(0)
    expect(await stagedAndRolledBack(entries, albumCredits)).toEqual(expected)
  }
})

it('does not throw for malformed IDs on a page', async () => {
  const entries = [
    entry(1, { spotifyAlbumId: 'not-a-spotify-album' }),
    entry(2, { spotifyId: 'short', spotifyAlbumId: nativeId() }),
    entry(3, { spotifyAlbumId: nativeId(), title: '   ' }),
  ]
  // Not configured here, so this only proves the request is valid.
  expect(await lookUpListingAlbumCredits(entries)).toEqual(new Map())
  await expect(
    stagedAndRolledBack(
      entries,
      await lookUpListingAlbumCredits(entries, async (albums) => ({
        status: 'ok',
        exportName: 'invented-export',
        elapsedMs: 1,
        albums: albums.map(({ spotifyAlbumId }) => ({
          spotifyAlbumId,
          outcome: 'unmatched',
          linkedReleases: 0,
          release: null,
          entries: [],
        })),
      })),
    ),
  ).resolves.toBeDefined()
})

it('passes the answer from the listing job into the page it stages', async () => {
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
          name: 'Invented public playlist',
          curator: null,
          artworkUrl: null,
          sourceUrl: null,
        },
      ],
      {
        provider: 'soundcharts',
        occurrenceKey: 'invented-playlist',
        operation: 'discover',
      },
    ),
  )
  if (!observed) throw new Error('Missing public source')
  const provider = 'groundsocial'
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
  const spotifyArtist = nativeId()
  const holder = await profiledArtist(
    unique('Staged Holder'),
    'spotify',
    spotifyArtist,
  )
  const listed = entry(1, {
    artists: ['Staged Name'],
    spotifyAlbumId: nativeId(),
  })
  await fixture.transaction((tx) =>
    stageSpotifyListingPage(
      tx,
      jobId,
      { playlistId: observed.playlistId, provider },
      {
        entries: [listed],
        total: 1,
        nextCursor: null,
        revision: 'invented-revision',
        creditsCharged: 1,
        sourceRequestId: null,
      },
      {
        loaded: 1,
        total: 1,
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
      answered([[listed, [credited('Staged Name', [spotifyArtist])]]]),
      {
        outcomes: new Map([[listed.spotifyId ?? '', 'paired']]),
        unavailable: null,
      },
    ),
  )
  const [occurrence] = await fixture
    .select({ details: schema.catalogObservation.details })
    .from(schema.catalogObservation)
    .where(
      and(
        eq(schema.catalogObservation.jobId, jobId),
        eq(schema.catalogObservation.targetKind, 'playlist-entry'),
      ),
    )
  expect(occurrence?.details?.['creditOutcome']).toBe('paired')
  const [track] = await fixture
    .select({ id: schema.libraryTrack.mediaItemId })
    .from(schema.libraryTrack)
    .where(eq(schema.libraryTrack.spotifyTrackId, listed.spotifyId ?? ''))
  if (!track) throw new Error('Missing listing shadow')
  expect(await credits(track.id)).toEqual([
    { artistId: holder, position: 0, creditedAs: 'Staged Name' },
  ])
  const [evidence] = await fixture
    .select({
      provider: schema.catalogObservation.provider,
      operation: schema.catalogObservation.operation,
      jobId: schema.catalogObservation.jobId,
      responseId: schema.catalogObservation.responseId,
    })
    .from(schema.catalogObservation)
    .where(
      and(
        eq(schema.catalogObservation.targetKind, 'artist'),
        eq(schema.catalogObservation.targetId, holder),
      ),
    )
  expect(evidence).toEqual({
    provider,
    operation: 'playlist-contents',
    jobId,
    responseId,
  })
})

/** Invented MBIDs and Spotify IDs for the local MusicBrainz copy. */
const mbid = (n: number) =>
  `00000000-0000-4000-8000-ee${String(n).padStart(10, '0')}`
const sp = (label: string) => label.padEnd(22, '0')
const e2e = {
  single: sp('ListingSingle'),
  various: sp('ListingVarious'),
  ondine: sp('ListingOndine'),
  ondineMbid: mbid(1),
  corwinMbid: mbid(2),
}

/**
 * "Shoreline Hours" by Ondine Vale, who links a Spotify artist, and the
 * various artists release "Night Market", whose tracks credit Ondine Vale and
 * Corwin Ash, who links none.
 */
const extraSql = `
  insert into musicbrainz.artist (id, gid, name, sort_name, type, area) values
    (500, '${e2e.ondineMbid}', 'Ondine Vale', 'Vale, Ondine', 2, null),
    (501, '${e2e.corwinMbid}', 'Corwin Ash', 'Ash, Corwin', 2, null),
    (502, '${mbid(3)}', 'Assorted Performers', 'Assorted Performers', 1, null);
  insert into musicbrainz.artist_credit (id, name, artist_count, gid) values
    (500, 'Ondine Vale', 1, '${mbid(10)}'),
    (501, 'Corwin Ash', 1, '${mbid(11)}'),
    (502, 'Assorted Performers', 1, '${mbid(12)}');
  insert into musicbrainz.artist_credit_name
    (artist_credit, position, artist, name, join_phrase) values
    (500, 0, 500, 'Ondine Vale', ''),
    (501, 0, 501, 'Corwin Ash', ''),
    (502, 0, 502, 'Assorted Performers', '');
  insert into musicbrainz.release_group (id, gid, name, artist_credit, type) values
    (500, '${mbid(20)}', 'Shoreline Hours', 500, 1),
    (501, '${mbid(21)}', 'Night Market', 502, 1);
  insert into musicbrainz.release
    (id, gid, name, artist_credit, release_group, status, packaging, barcode, comment)
    values
    (500, '${mbid(30)}', 'Shoreline Hours', 500, 500, 1, null, null, ''),
    (501, '${mbid(31)}', 'Night Market', 502, 501, 1, null, null, '');
  insert into musicbrainz.medium (id, release, position, format, track_count, gid) values
    (500, 500, 1, 2, 1, '${mbid(40)}'),
    (501, 501, 1, 2, 2, '${mbid(41)}');
  insert into musicbrainz.recording (id, gid, name, artist_credit, length) values
    (500, '${mbid(50)}', 'First Light', 500, 200000),
    (501, '${mbid(51)}', 'Lantern Song', 500, null),
    (502, '${mbid(52)}', 'Driftwood', 501, null);
  insert into musicbrainz.track
    (id, gid, recording, medium, position, number, name, artist_credit, length) values
    (500, '${mbid(60)}', 500, 500, 1, '1', 'First Light', 500, 200000),
    (501, '${mbid(61)}', 501, 501, 1, '1', 'Lantern Song', 500, null),
    (502, '${mbid(62)}', 502, 501, 2, '2', 'Driftwood', 501, null);
  insert into musicbrainz.link (id, link_type, attribute_count, ended) values
    (500, 1, 0, false), (502, 4, 0, false);
  insert into musicbrainz.url (id, gid, url) values
    (500, '${mbid(70)}', 'https://open.spotify.com/album/${e2e.single}'),
    (501, '${mbid(71)}', 'https://open.spotify.com/album/${e2e.various}'),
    (502, '${mbid(72)}', 'https://open.spotify.com/artist/${e2e.ondine}');
  insert into musicbrainz.l_release_url (id, link, entity0, entity1) values
    (500, 500, 500, 500), (501, 500, 501, 501);
  insert into musicbrainz.l_artist_url (id, link, entity0, entity1) values
    (500, 502, 500, 502);
`

it('credits a page through the local MusicBrainz copy, each track by its own credit', async () => {
  let musicBrainz: MusicBrainzLocalFixture | undefined
  try {
    musicBrainz = await createMusicBrainzLocalFixture(
      {
        host: env.DATABASE_HOST,
        port: env.DATABASE_PORT,
        user: env.DATABASE_USER,
        password: env.DATABASE_PASSWORD,
        database: env.DATABASE_NAME,
      },
      { extraSql },
    )
    local.url = musicBrainz.connectionString
    const holder = await profiledArtist(
      unique('Ondine (library spelling)'),
      'spotify',
      e2e.ondine,
    )
    const before = await artistRows()
    const entries = [
      entry(1, {
        title: 'First Light',
        artists: ['Ondine Vale'],
        spotifyAlbumId: e2e.single,
      }),
      entry(2, {
        title: 'Lantern Song',
        artists: ['Ondine Vale'],
        spotifyAlbumId: e2e.various,
      }),
      entry(3, {
        title: 'Driftwood',
        artists: ['Corwin Ash'],
        spotifyAlbumId: e2e.various,
      }),
    ]
    const albumCredits = await lookUpListingAlbumCredits(entries)
    expect(albumCredits.size).toBe(3)
    const [first, second, third] = await observeAnswered(entries, albumCredits)
    if (!first || !second || !third) throw new Error('Missing listing shadow')
    for (const track of [first, second])
      expect(await credits(track)).toEqual([
        { artistId: holder, position: 0, creditedAs: 'Ondine Vale' },
      ])
    const corwin = createStableId(
      'catalog-artist',
      JSON.stringify(['musicbrainz', e2e.corwinMbid]),
    )
    // The track's own artist, not the release's "Assorted Performers".
    expect(await credits(third)).toEqual([
      { artistId: corwin, position: 0, creditedAs: null },
    ])
    expect(await artistRow(corwin)).toMatchObject({
      name: 'Corwin Ash',
      catalogProvider: 'musicbrainz',
      addedToLibrary: false,
    })
    expect(await creditEvidence(third)).toMatchObject([
      {
        artistId: corwin,
        details: {
          source: 'musicbrainz-local',
          exportName: expect.any(String),
          spotifyAlbumId: e2e.various,
          releaseMbid: mbid(31),
          releaseTrackMbid: mbid(62),
          pairedBy: 'title',
          artistMbid: e2e.corwinMbid,
          chosenBy: 'new-artist-identity',
        },
      },
    ])
    expect(
      await fixture
        .select({ id: schema.artist.id })
        .from(schema.artist)
        .where(eq(schema.artist.name, 'Assorted Performers')),
    ).toEqual([])
    await expectNoMergeOrAddition(before)
  } finally {
    local.url = ''
    await musicBrainz?.end()
  }
})

let scopes = 0
/** A track ID prefix after every listing track made so far, so a pass can start there. */
function trackScope() {
  scopes += 1
  return `library-track_zz${String(scopes).padStart(3, '0')}`
}

/** A running listing job and its stored response, which credit evidence cites. */
async function listingJob() {
  const userId = `listener_${randomUUID()}`
  await fixture.insert(schema.user).values({
    id: userId,
    name: 'Invented listener',
    email: `${userId}@example.test`,
  })
  const jobId = randomUUID()
  await fixture.insert(schema.scrapeJob).values({
    id: jobId,
    status: 'running',
    provider: 'social-fetch',
    requestedByUserId: userId,
    scope: {},
    options: {},
  })
  const responseId = randomUUID()
  await fixture.insert(schema.providerResponse).values({
    id: responseId,
    jobId,
    provider: 'social-fetch',
    attempt: 1,
    ordinal: 1,
    phase: 'task',
    method: 'GET',
    status: 200,
    bodyState: 'captured',
    retainedBytes: 2,
    body: { state: 'captured', text: '{}' },
  })
  return { jobId, responseId, playlistId: `playlist_${randomUUID()}` }
}
type ListingJob = Awaited<ReturnType<typeof listingJob>>

/**
 * A listing track in `scope` with its stored entry, crediting the album-keyed
 * or per-recording artists a listing made, or the library artist given for a
 * position.
 */
async function listedShadow(
  scope: string,
  job: ListingJob,
  names: string[],
  {
    album,
    perRecording = false,
    title = 'Listed song',
    library = new Map<number, string>(),
  }: {
    album: string
    perRecording?: boolean
    title?: string
    library?: ReadonlyMap<number, string>
  },
) {
  const id = `${scope}_${randomUUID()}`
  const spotifyTrackId = nativeId()
  await fixture.insert(schema.mediaItem).values({
    id,
    title,
    slug: id,
    mediaType: 'track',
    sourceLabel: 'spotify',
    inLibrary: false,
  })
  await fixture.insert(schema.libraryTrack).values({
    mediaItemId: id,
    spotifyTrackId,
    spotifyAlbumId: album,
    durationSec: 200,
  })
  await fixture.insert(schema.catalogObservation).values({
    id: randomUUID(),
    targetKind: 'track',
    targetId: id,
    provider: 'social-fetch',
    operation: 'playlist-contents',
    relationshipRole: 'playlist_entry',
    subjectKind: 'playlist',
    subjectId: job.playlistId,
    page: 0,
    position: 1,
    jobId: job.jobId,
    responseId: job.responseId,
  })
  const credits = names.map((name, position) => ({
    name,
    position,
    artistId:
      library.get(position) ??
      (perRecording
        ? provisionalCatalogArtistId('spotify', id, 'artist', position, name)
        : listingArtistId({
            recordingId: id,
            name,
            position,
            spotifyAlbumId: album,
          })),
  }))
  const provisional = credits.filter(({ position }) => !library.has(position))
  if (provisional.length)
    await fixture
      .insert(schema.artist)
      .values(
        provisional.map(({ artistId, name }) => ({
          id: artistId,
          name,
          sortName: name,
          catalogProvider: 'spotify',
        })),
      )
      .onConflictDoNothing()
  await fixture.insert(schema.mediaCredit).values(
    credits.map(({ artistId, position }) => ({
      mediaItemId: id,
      artistId,
      role: 'artist',
      billingOrder: position,
    })),
  )
  return {
    id,
    spotifyTrackId,
    artists: credits.map(({ artistId }) => artistId),
  }
}

type Said =
  | { artists: ListingCreditedArtist[]; method?: 'spotify-track' | 'title' }
  | 'unpaired'
  | 'ambiguous'

/** A lookup answering each Spotify track as `tracks` says and each album in `albums` with its outcome. */
function saying(
  tracks: ReadonlyMap<string, Said>,
  albums: ReadonlyMap<string, 'unmatched' | 'conflict'> = new Map(),
): ListingAlbumCreditLookup {
  return async (asked) => ({
    status: 'ok',
    exportName: 'invented-export',
    elapsedMs: 1,
    albums: asked.map(
      ({ spotifyAlbumId, entries }): MusicBrainzLocalAlbumCreditAnswer => {
        const outcome = albums.get(spotifyAlbumId)
        if (outcome)
          return {
            spotifyAlbumId,
            outcome,
            linkedReleases: outcome === 'conflict' ? 2 : 0,
            release: null,
            entries: [],
          }
        return {
          spotifyAlbumId,
          outcome: 'matched',
          linkedReleases: 1,
          release: {
            mbid: randomUUID(),
            releaseGroupMbid: randomUUID(),
            title: 'Invented release',
            artistCredit: { name: 'Invented artists', artists: [] },
          },
          entries: entries.map(
            ({ key }): MusicBrainzLocalAlbumCreditAnswer['entries'][number] => {
              const said = tracks.get(key) ?? 'unpaired'
              return typeof said === 'string'
                ? { key, outcome: said, method: null, track: null }
                : {
                    key,
                    outcome: 'paired',
                    method: said.method ?? 'spotify-track',
                    track: {
                      mbid: randomUUID(),
                      recordingMbid: randomUUID(),
                      mediumPosition: 1,
                      position: 1,
                      title: 'Invented track',
                      lengthMs: null,
                      artistCredit: {
                        name: said.artists.map(({ name }) => name).join(' & '),
                        artists: said.artists,
                      },
                    },
                  }
            },
          ),
        }
      },
    ),
  })
}

/** Every row the passes and their undo touch, timestamps as text so microseconds count. */
async function allRows() {
  const read = async (query: ReturnType<typeof sql>) =>
    (await fixture.execute(query)).rows
  return {
    artists: await read(sql`
      select *, created_at::text as created_text, updated_at::text as updated_text
      from artist order by id`),
    credits: await read(sql`
      select * from media_credit order by media_item_id, role, billing_order, artist_id`),
    observations: await read(
      sql`select * from catalog_observation order by id`,
    ),
    media: await read(sql`
      select *, updated_at::text as updated_text from media_item order by id`),
    tracks: await read(sql`
      select *, updated_at::text as updated_text from library_track order by media_item_id`),
    albums: await read(sql`select * from album order by media_item_id`),
    coreMatches: await read(sql`
      select *, updated_at::text as updated_text from musicbrainz_core_match order by id`),
    profileSnapshots: await read(
      sql`select * from artist_provider_snapshot order by id`,
    ),
    currentProfiles: await read(sql`
      select * from artist_provider_current_state order by artist_id, provider`),
  }
}

/** Artists that remain are unchanged; new ones are outside the library and unmerged. */
async function expectSurvivorsUnchanged(before: Record<string, unknown>[]) {
  const after = await artistRows()
  const kept = new Set(after.map(({ id }) => id))
  const known = new Set(before.map(({ id }) => id))
  expect(after.filter(({ id }) => known.has(id))).toEqual(
    before.filter(({ id }) => kept.has(id)),
  )
  for (const row of after.filter(({ id }) => !known.has(id)))
    expect(row).toMatchObject({ added_to_library: false, merged_into_id: null })
}

async function evidenceOrigin(trackId: string) {
  return fixture
    .select({
      provider: schema.catalogObservation.provider,
      operation: schema.catalogObservation.operation,
      jobId: schema.catalogObservation.jobId,
      responseId: schema.catalogObservation.responseId,
    })
    .from(schema.catalogObservation)
    .where(
      and(
        eq(schema.catalogObservation.targetKind, 'artist'),
        eq(schema.catalogObservation.subjectId, trackId),
      ),
    )
}

const catalogArtist = (provider: string, externalId: string) =>
  createStableId('catalog-artist', JSON.stringify([provider, externalId]))

it('moves provisional listing credits to the artist that holds the MusicBrainz identity, with evidence', async () => {
  const scope = trackScope()
  const job = await listingJob()
  const spotifyArtist = nativeId()
  const holder = await profiledArtist(
    unique('Upgrade Holder'),
    'spotify',
    spotifyArtist,
  )
  const onSpotify = credited(unique('Upgrade Listed'), [spotifyArtist])
  const mbOnly = credited(unique('Upgrade Unlinked'))
  const mbHolder = await profiledArtist(
    unique('Upgrade Profile'),
    'musicbrainz',
    mbOnly.mbid,
  )
  const [shared, alone, unlinked] = [nativeId(), nativeId(), nativeId()]
  const first = await listedShadow(scope, job, [onSpotify.name], {
    album: shared,
  })
  const sibling = await listedShadow(scope, job, [onSpotify.name], {
    album: shared,
  })
  const single = await listedShadow(scope, job, [onSpotify.name], {
    album: alone,
  })
  const perRecording = await listedShadow(scope, job, [mbOnly.name], {
    album: unlinked,
    perRecording: true,
  })
  const before = await artistRows()
  const result = await upgradePublicListingArtists(fixture, {
    apply: true,
    after: scope,
    lookup: saying(
      new Map([
        [first.spotifyTrackId, { artists: [onSpotify] }],
        [single.spotifyTrackId, { artists: [onSpotify] }],
        [perRecording.spotifyTrackId, { artists: [mbOnly] }],
      ]),
    ),
  })
  expect(result).toEqual({
    apply: true,
    unavailable: null,
    tracks: 4,
    paired: 3,
    pairedBySpotifyTrack: 3,
    pairedByTitle: 0,
    albumUnmatched: 0,
    albumConflict: 0,
    entryUnpaired: 1,
    entryAmbiguous: 0,
    notAsked: 0,
    candidates: 3,
    toHeldArtistSameAsName: 0,
    toHeldArtistOtherThanName: 3,
    toLibraryArtist: 0,
    toNewArtist: 0,
    newArtistsCreated: 0,
    leftProvisional: 0,
    keptOtherArtist: 0,
    creditsMoved: 3,
    artistsDeleted: 2,
    next: null,
  })
  for (const track of [first, single])
    expect(await credits(track.id)).toEqual([
      { artistId: holder, position: 0, creditedAs: onSpotify.name },
    ])
  expect(await credits(perRecording.id)).toEqual([
    { artistId: mbHolder, position: 0, creditedAs: mbOnly.name },
  ])
  // The album artist stays while another track credits it.
  expect(await credits(sibling.id)).toEqual([
    { artistId: sibling.artists[0], position: 0, creditedAs: null },
  ])
  expect(await artistRow(first.artists[0] ?? '')).toBeDefined()
  expect(await artistRow(single.artists[0] ?? '')).toBeUndefined()
  expect(await artistRow(perRecording.artists[0] ?? '')).toBeUndefined()
  expect(await creditEvidence(first.id)).toEqual([
    {
      artistId: holder,
      role: 'artist',
      position: 1,
      details: {
        source: 'musicbrainz-local',
        exportName: 'invented-export',
        listedName: onSpotify.name,
        spotifyAlbumId: shared,
        releaseMbid: expect.any(String),
        releaseTrackMbid: expect.any(String),
        pairedBy: 'spotify-track',
        artistMbid: onSpotify.mbid,
        spotifyArtistId: spotifyArtist,
        chosenBy: 'existing-artist-identity',
      },
    },
  ])
  expect(await evidenceOrigin(first.id)).toEqual([
    {
      provider: 'social-fetch',
      operation: 'playlist-contents',
      jobId: job.jobId,
      responseId: job.responseId,
    },
  ])
  expect(await creditEvidence(perRecording.id)).toMatchObject([
    {
      artistId: mbHolder,
      details: {
        artistMbid: mbOnly.mbid,
        spotifyArtistId: null,
        chosenBy: 'existing-artist-identity',
      },
    },
  ])
  expect(await creditEvidence(sibling.id)).toEqual([])
  await expectSurvivorsUnchanged(before)
})

it('moves an aligned credit to the library artist of its name, else to one new artist per identity', async () => {
  const scope = trackScope()
  const job = await listingJob()
  const known = unique('Upgrade Exact')
  const knownId = await libraryArtist(known)
  const fresh = credited(unique('Upgrade Fresh'), [nativeId()])
  const named = await listedShadow(scope, job, [known], { album: nativeId() })
  const first = await listedShadow(scope, job, [fresh.name], {
    album: nativeId(),
  })
  const second = await listedShadow(scope, job, [fresh.name], {
    album: nativeId(),
    perRecording: true,
  })
  const before = await artistRows()
  const result = await upgradePublicListingArtists(fixture, {
    apply: true,
    after: scope,
    lookup: saying(
      new Map([
        [named.spotifyTrackId, { artists: [credited(known, [nativeId()])] }],
        [first.spotifyTrackId, { artists: [fresh] }],
        [second.spotifyTrackId, { artists: [fresh], method: 'title' }],
      ]),
    ),
  })
  expect(result).toMatchObject({
    tracks: 3,
    paired: 3,
    pairedBySpotifyTrack: 2,
    pairedByTitle: 1,
    candidates: 3,
    toHeldArtistSameAsName: 0,
    toHeldArtistOtherThanName: 0,
    toLibraryArtist: 1,
    toNewArtist: 2,
    newArtistsCreated: 1,
    leftProvisional: 0,
    creditsMoved: 3,
    artistsDeleted: 3,
  })
  expect(await credits(named.id)).toEqual([
    { artistId: knownId, position: 0, creditedAs: null },
  ])
  expect(await creditEvidence(named.id)).toEqual([])
  const freshRow = catalogArtist('spotify', fresh.spotifyArtistIds[0] ?? '')
  for (const track of [first, second])
    expect(await credits(track.id)).toEqual([
      { artistId: freshRow, position: 0, creditedAs: null },
    ])
  expect(await artistRow(freshRow)).toMatchObject({
    name: fresh.name,
    catalogProvider: 'spotify',
    catalogExternalId: fresh.spotifyArtistIds[0],
    addedToLibrary: false,
    mergedIntoId: null,
  })
  expect(await creditEvidence(second.id)).toMatchObject([
    {
      artistId: freshRow,
      details: { pairedBy: 'title', chosenBy: 'new-artist-identity' },
    },
  ])
  await expectSurvivorsUnchanged(before)
})

it('keeps a credit that is not on a provisional artist, whoever MusicBrainz names', async () => {
  const scope = trackScope()
  const job = await listingJob()
  const keep = unique('Upgrade Keep')
  const keepId = await libraryArtist(keep)
  const other = credited(unique('Upgrade Other'), [nativeId()])
  await profiledArtist(
    unique('Other Holder'),
    'spotify',
    other.spotifyArtistIds[0] ?? '',
  )
  const guest = credited(unique('Upgrade Guest'))
  const track = await listedShadow(scope, job, [keep, guest.name], {
    album: nativeId(),
    library: new Map([[0, keepId]]),
  })
  const before = await artistRows()
  const result = await upgradePublicListingArtists(fixture, {
    apply: true,
    after: scope,
    lookup: saying(
      new Map([[track.spotifyTrackId, { artists: [other, guest] }]]),
    ),
  })
  expect(result).toMatchObject({
    paired: 1,
    candidates: 1,
    keptOtherArtist: 1,
    toNewArtist: 1,
    newArtistsCreated: 1,
    creditsMoved: 1,
  })
  expect(await credits(track.id)).toEqual([
    { artistId: keepId, position: 0, creditedAs: null },
    {
      artistId: catalogArtist('musicbrainz', guest.mbid),
      position: 1,
      creditedAs: null,
    },
  ])
  await expectSurvivorsUnchanged(before)
})

it('leaves tracks alone when MusicBrainz does not pair them or answers nothing', async () => {
  const scope = trackScope()
  const job = await listingJob()
  const spotifyArtist = nativeId()
  await profiledArtist(
    unique('Unused Upgrade Holder'),
    'spotify',
    spotifyArtist,
  )
  const listed = credited(unique('Alone Band'), [spotifyArtist])
  const [unknown, disputed, matched] = [nativeId(), nativeId(), nativeId()]
  const tracks = [
    await listedShadow(scope, job, [listed.name], { album: unknown }),
    await listedShadow(scope, job, [listed.name], { album: disputed }),
    await listedShadow(scope, job, [listed.name], { album: matched }),
    await listedShadow(scope, job, [listed.name], {
      album: matched,
      perRecording: true,
    }),
  ]
  const [, , unpaired, ambiguous] = tracks
  if (!unpaired || !ambiguous) throw new Error('Missing listing shadow')
  const before = await allRows()
  expect(
    await upgradePublicListingArtists(fixture, {
      apply: true,
      after: scope,
      lookup: saying(
        new Map<string, Said>([
          [unpaired.spotifyTrackId, 'unpaired'],
          [ambiguous.spotifyTrackId, 'ambiguous'],
        ]),
        new Map([
          [unknown, 'unmatched'],
          [disputed, 'conflict'],
        ]),
      ),
    }),
  ).toMatchObject({
    tracks: 4,
    paired: 0,
    albumUnmatched: 1,
    albumConflict: 1,
    entryUnpaired: 1,
    entryAmbiguous: 1,
    candidates: 0,
    creditsMoved: 0,
    artistsDeleted: 0,
  })
  expect(await allRows()).toEqual(before)
  for (const reason of MusicBrainzLocalLookupUnavailableReasonSchema.options) {
    expect(
      await upgradePublicListingArtists(fixture, {
        apply: true,
        after: scope,
        lookup: async () => ({
          status: 'unavailable',
          reason,
          retryAfterMs: null,
        }),
      }),
    ).toMatchObject({
      unavailable: reason,
      tracks: 0,
      candidates: 0,
      creditsMoved: 0,
      next: scope,
    })
    expect(await allRows()).toEqual(before)
  }
  // Without the local copy configured, as a script run without it.
  expect(
    await upgradePublicListingArtists(fixture, { apply: true, after: scope }),
  ).toMatchObject({ unavailable: 'not-configured', creditsMoved: 0 })
  expect(await allRows()).toEqual(before)
})

it('previews exactly what it applies, pages through each track once and undoes exactly', async () => {
  const scope = trackScope()
  const job = await listingJob()
  const heldId = nativeId()
  const holder = await profiledArtist(unique('Paged Holder'), 'spotify', heldId)
  const held = credited(unique('Paged Held'), [heldId])
  const fresh = credited(unique('Paged Fresh'), [nativeId()])
  const known = unique('Paged Library')
  await libraryArtist(known)
  const shared = nativeId()
  const first = await listedShadow(scope, job, [held.name], { album: shared })
  const second = await listedShadow(scope, job, [held.name], {
    album: shared,
  })
  const third = await listedShadow(scope, job, [fresh.name], {
    album: nativeId(),
  })
  const fourth = await listedShadow(scope, job, [fresh.name], {
    album: nativeId(),
    perRecording: true,
  })
  const fifth = await listedShadow(scope, job, [known], { album: nativeId() })
  const sixth = await listedShadow(scope, job, [unique('Paged Stranger')], {
    album: nativeId(),
  })
  // Values a fresh row would not have, so a restore must copy them.
  await fixture.execute(sql`
    update artist set scrobble_count = 3, sort_name = 'Paged, Held',
      created_at = '2025-03-04 05:06:07.123456', updated_at = '2026-01-02 03:04:05.654321'
    where id = ${first.artists[0] ?? ''}`)
  const lookup = saying(
    new Map([
      [first.spotifyTrackId, { artists: [held] }],
      [second.spotifyTrackId, { artists: [held] }],
      [third.spotifyTrackId, { artists: [fresh] }],
      [fourth.spotifyTrackId, { artists: [fresh] }],
      [fifth.spotifyTrackId, { artists: [credited(known)] }],
    ]),
  )
  const tracks = [first, second, third, fourth, fifth, sixth]
    .map(({ id }) => id)
    .sort()
  const before = await allRows()

  // One track a run, each continuing from the last.
  const cursors: string[] = []
  let cursor = scope
  let candidates = 0
  for (;;) {
    const run = await upgradePublicListingArtists(fixture, {
      limit: 1,
      after: cursor,
      lookup,
    })
    candidates += run.candidates
    if (run.next === null) break
    expect(run.tracks).toBe(1)
    cursors.push(run.next)
    cursor = run.next
  }
  expect(cursors).toEqual(tracks)
  expect(candidates).toBe(5)
  expect(await allRows()).toEqual(before)

  const preview = await upgradePublicListingArtists(fixture, {
    pageSize: 2,
    after: scope,
    lookup,
  })
  expect(await allRows()).toEqual(before)
  const recorded: PublicListingArtistUndo[] = []
  const applied = await upgradePublicListingArtists(fixture, {
    apply: true,
    pageSize: 2,
    after: scope,
    lookup,
    onApplied: async (entries) => {
      recorded.push(...entries)
    },
  })
  expect(applied).toEqual({ ...preview, apply: true })
  expect(applied).toMatchObject({
    tracks: 6,
    paired: 5,
    entryUnpaired: 1,
    candidates: 5,
    toHeldArtistOtherThanName: 2,
    toNewArtist: 2,
    newArtistsCreated: 1,
    toLibraryArtist: 1,
    creditsMoved: 5,
    artistsDeleted: 4,
  })
  for (const track of [first, second])
    expect(await credits(track.id)).toEqual([
      { artistId: holder, position: 0, creditedAs: held.name },
    ])
  expect(await artistRow(first.artists[0] ?? '')).toBeUndefined()
  expect(recorded).toHaveLength(5)

  const repaired = await allRows()
  const record = PublicListingArtistRecordSchema.parse(
    JSON.parse(
      JSON.stringify({ version: 1, startedAt: 'invented', entries: recorded }),
    ),
  )
  const undone = {
    entries: 5,
    restored: 5,
    alreadyUndone: 0,
    changed: 0,
    artistsRemoved: 1,
    artistsKept: 0,
    evidenceRemoved: 4,
  }
  expect(await undoPublicListingArtistRepair(fixture, record.entries)).toEqual({
    apply: false,
    ...undone,
  })
  expect(await allRows()).toEqual(repaired)
  expect(
    await undoPublicListingArtistRepair(fixture, record.entries, {
      apply: true,
      pageSize: 1,
    }),
  ).toEqual({ apply: true, ...undone })
  expect(await allRows()).toEqual(before)
  expect(
    await undoPublicListingArtistRepair(fixture, record.entries, {
      apply: true,
    }),
  ).toMatchObject({ restored: 0, alreadyUndone: 5, evidenceRemoved: 0 })
  expect(await allRows()).toEqual(before)
})

it('moves stored listing credits of a merged name to the merged artist, with evidence, and undoes exactly', async () => {
  const scope = trackScope()
  const job = await listingJob()
  const name = unique('Stored Merged')
  const split = unique('Stored Split')
  const merged = await listedShadow(scope, job, [name], { album: nativeId() })
  const earlier = await listedShadow(scope, job, [name], { album: nativeId() })
  const later = await listedShadow(scope, job, [name], { album: nativeId() })
  const perRecording = await listedShadow(scope, job, [name], {
    album: nativeId(),
    perRecording: true,
  })
  const splitOne = await listedShadow(scope, job, [split], {
    album: nativeId(),
  })
  const splitTwo = await listedShadow(scope, job, [split], {
    album: nativeId(),
  })
  const splitLeft = await listedShadow(scope, job, [split], {
    album: nativeId(),
  })
  const target = await libraryArtist(unique('Stored Target'))
  const merge = await mergeArtists({
    artistIds: [merged.artists[0] ?? '', target],
    targetId: target,
    follow: false,
    reviewed: true,
  })
  for (const [shadow, artistName] of [
    [splitOne, 'Stored Split One'],
    [splitTwo, 'Stored Split Two'],
  ] as const) {
    const kept = await libraryArtist(unique(artistName))
    await mergeArtists({
      artistIds: [shadow.artists[0] ?? '', kept],
      targetId: kept,
      follow: false,
      reviewed: true,
    })
  }
  const before = await allRows()

  // The name pass leaves a merged name to this pass.
  expect(
    await repairPublicListingArtists(fixture, { after: scope }),
  ).toMatchObject({ candidates: 1, unchanged: 1, creditsMoved: 0 })
  const preview = await followPublicListingMergedNames(fixture, {
    pageSize: 2,
    after: scope,
  })
  expect(await allRows()).toEqual(before)
  expect(preview).toEqual({
    apply: false,
    tracks: 4,
    candidates: 4,
    toMergedArtist: 3,
    leftProvisional: 1,
    creditsMoved: 3,
    artistsDeleted: 3,
    next: null,
  })
  const recorded: PublicListingArtistUndo[] = []
  const applied = await followPublicListingMergedNames(fixture, {
    apply: true,
    pageSize: 2,
    after: scope,
    onApplied: async (entries) => {
      recorded.push(...entries)
    },
  })
  expect(applied).toEqual({ ...preview, apply: true })
  for (const track of [earlier, later, perRecording]) {
    expect(await credits(track.id)).toEqual([
      { artistId: target, position: 0, creditedAs: name },
    ])
    expect(await artistRow(track.artists[0] ?? '')).toBeUndefined()
  }
  expect(await credits(splitLeft.id)).toEqual([
    { artistId: splitLeft.artists[0], position: 0, creditedAs: null },
  ])
  const evidence = (
    await listCatalogObservations(target, { page: 1, size: 50 }, 'artist')
  ).items.filter(({ subjectId }) => subjectId === later.id)
  expect(evidence).toEqual([
    expect.objectContaining({
      jobId: job.jobId,
      libraryChangeId: merge.id,
      details: expect.arrayContaining([
        { label: 'source', value: 'artist-merge' },
        { label: 'listedName', value: name },
        { label: 'Merged artist', value: name },
      ]),
    }),
  ])
  expect(recorded).toHaveLength(3)
  expect(recorded.every(({ evidenceId }) => evidenceId)).toBe(true)

  const repaired = await allRows()
  const record = PublicListingArtistRecordSchema.parse(
    JSON.parse(
      JSON.stringify({ version: 1, startedAt: 'invented', entries: recorded }),
    ),
  )
  const undone = {
    entries: 3,
    restored: 3,
    alreadyUndone: 0,
    changed: 0,
    artistsRemoved: 0,
    artistsKept: 0,
    evidenceRemoved: 3,
  }
  expect(await undoPublicListingArtistRepair(fixture, record.entries)).toEqual({
    apply: false,
    ...undone,
  })
  expect(await allRows()).toEqual(repaired)
  expect(
    await undoPublicListingArtistRepair(fixture, record.entries, {
      apply: true,
    }),
  ).toEqual({ apply: true, ...undone })
  expect(await allRows()).toEqual(before)
})

it('still reads and undoes a record in the shape the name repair writes', async () => {
  const scope = trackScope()
  const job = await listingJob()
  const known = unique('Legacy Library Band')
  await libraryArtist(known)
  await listedShadow(scope, job, [unique('Legacy Band'), known], {
    album: nativeId(),
    perRecording: true,
  })
  const before = await allRows()
  const entries: PublicListingArtistUndo[] = []
  await repairPublicListingArtists(fixture, {
    apply: true,
    after: scope,
    onApplied: async (page) => {
      entries.push(...page)
    },
  })
  const text = JSON.stringify({
    version: 1,
    startedAt: '2026-12-01T00:00:00.000Z',
    entries,
  })
  for (const entry of entries)
    expect(Object.keys(entry).sort()).toEqual(
      [
        'oldArtist',
        'trackId',
        'role',
        'position',
        'oldCreditedAs',
        'newArtistId',
        'newPosition',
        'newCreditedAs',
        'createdArtist',
        'alreadyCredited',
      ].sort(),
    )
  const record = PublicListingArtistRecordSchema.parse(JSON.parse(text))
  expect(record).toEqual(JSON.parse(text))
  expect(
    await undoPublicListingArtistRepair(fixture, record.entries, {
      apply: true,
      albumLinks: record.albumLinks,
    }),
  ).toEqual({
    apply: true,
    entries: 2,
    restored: 2,
    alreadyUndone: 0,
    changed: 0,
    artistsRemoved: 1,
    artistsKept: 0,
  })
  expect(await allRows()).toEqual(before)
})

/** An album row holding `spotifyAlbumId` by its address. */
async function storedAlbum(spotifyAlbumId: string, inLibrary: boolean) {
  const id = `album_${randomUUID()}`
  await fixture.insert(schema.mediaItem).values({
    id,
    title: 'Stored album',
    slug: id,
    mediaType: 'album',
    sourceLabel: 'spotify',
    inLibrary,
  })
  await fixture.insert(schema.album).values({
    mediaItemId: id,
    spotifyUrl: `https://open.spotify.com/album/${spotifyAlbumId}`,
  })
  return id
}

it('links listing tracks to the one stored album of their Spotify album ID and undoes the links', async () => {
  const scope = trackScope()
  const job = await listingJob()
  const [owned, outside, twice, missing] = [
    nativeId(),
    nativeId(),
    nativeId(),
    nativeId(),
  ]
  const libraryAlbum = await storedAlbum(owned, true)
  const outsideAlbum = await storedAlbum(outside, false)
  await storedAlbum(twice, false)
  await storedAlbum(twice, true)
  const name = unique('Linked Band')
  const toLibrary = await listedShadow(scope, job, [name], { album: owned })
  const toOutside = await listedShadow(scope, job, [name], { album: outside })
  const linked = await listedShadow(scope, job, [name], { album: owned })
  await fixture
    .update(schema.libraryTrack)
    .set({
      albumMediaItemId: outsideAlbum,
      albumLinkStrategy: 'album-track-list',
    })
    .where(eq(schema.libraryTrack.mediaItemId, linked.id))
  const several = await listedShadow(scope, job, [name], { album: twice })
  const none = await listedShadow(scope, job, [name], { album: missing })
  const link = async (trackId: string) => {
    const [row] = await fixture
      .select({
        albumId: schema.libraryTrack.albumMediaItemId,
        strategy: schema.libraryTrack.albumLinkStrategy,
      })
      .from(schema.libraryTrack)
      .where(eq(schema.libraryTrack.mediaItemId, trackId))
    return row
  }
  const before = await allRows()
  const preview = await linkPublicListingAlbums(fixture, { after: scope })
  expect(preview).toEqual({
    apply: false,
    tracks: 5,
    alreadyLinked: 1,
    linked: 2,
    noAlbum: 1,
    severalAlbums: 1,
    next: null,
  })
  expect(await allRows()).toEqual(before)
  const links: PublicListingAlbumLinkUndo[] = []
  expect(
    await linkPublicListingAlbums(fixture, {
      apply: true,
      pageSize: 2,
      after: scope,
      onApplied: async (page) => {
        links.push(...page)
      },
    }),
  ).toEqual({ ...preview, apply: true })
  expect(await link(toLibrary.id)).toEqual({
    albumId: libraryAlbum,
    strategy: 'spotify-album',
  })
  expect(await link(toOutside.id)).toEqual({
    albumId: outsideAlbum,
    strategy: 'spotify-album',
  })
  expect(await link(linked.id)).toEqual({
    albumId: outsideAlbum,
    strategy: 'album-track-list',
  })
  for (const track of [several, none])
    expect(await link(track.id)).toEqual({ albumId: null, strategy: null })
  const repaired = await allRows()
  expect(repaired.albums).toEqual(before.albums)
  expect(links).toHaveLength(2)

  const record = PublicListingArtistRecordSchema.parse(
    JSON.parse(
      JSON.stringify({
        version: 1,
        startedAt: 'invented',
        entries: [],
        albumLinks: links,
      }),
    ),
  )
  const undone = {
    entries: 0,
    restored: 0,
    alreadyUndone: 0,
    changed: 0,
    artistsRemoved: 0,
    artistsKept: 0,
    albumLinksRemoved: 2,
    albumLinksAlreadyRemoved: 0,
    albumLinksChanged: 0,
  }
  const undo = (apply: boolean) =>
    undoPublicListingArtistRepair(fixture, record.entries, {
      apply,
      albumLinks: record.albumLinks,
    })
  expect(await undo(false)).toEqual({ apply: false, ...undone })
  expect(await allRows()).toEqual(repaired)
  expect(await undo(true)).toEqual({ apply: true, ...undone })
  expect(await allRows()).toEqual(before)
  expect(await undo(true)).toMatchObject({
    albumLinksRemoved: 0,
    albumLinksAlreadyRemoved: 2,
  })
})

it('runs only the name repair without a new option', async () => {
  const scope = trackScope()
  const job = await listingJob()
  const spotifyArtist = nativeId()
  const holder = await profiledArtist(
    unique('Default Holder'),
    'spotify',
    spotifyArtist,
  )
  const known = unique('Default Library Band')
  const knownId = await libraryArtist(known)
  const album = nativeId()
  await storedAlbum(album, true)
  const listed = unique('Default Listed')
  const byName = await listedShadow(scope, job, [known], {
    album,
    perRecording: true,
  })
  const perRecording = await listedShadow(scope, job, [listed], {
    album,
    perRecording: true,
  })
  const albumKeyed = await listedShadow(scope, job, [listed], {
    album: nativeId(),
  })
  expect(
    await repairPublicListingArtists(fixture, { apply: true, after: scope }),
  ).toEqual({
    apply: true,
    tracks: 3,
    candidates: 2,
    toLibraryArtist: 1,
    toAlbumArtist: 1,
    unchanged: 0,
    albumArtistsCreated: 1,
    creditsMoved: 2,
    artistsDeleted: 2,
    next: null,
  })
  expect(await credits(byName.id)).toEqual([
    { artistId: knownId, position: 0, creditedAs: null },
  ])
  expect(await credits(perRecording.id)).toEqual([
    {
      artistId: listingArtistId({
        recordingId: perRecording.id,
        name: listed,
        position: 0,
        spotifyAlbumId: album,
      }),
      position: 0,
      creditedAs: null,
    },
  ])
  expect(await credits(albumKeyed.id)).toEqual([
    { artistId: albumKeyed.artists[0], position: 0, creditedAs: null },
  ])
  for (const track of [byName, perRecording, albumKeyed]) {
    expect(await creditEvidence(track.id)).toEqual([])
    const [row] = await fixture
      .select({ albumId: schema.libraryTrack.albumMediaItemId })
      .from(schema.libraryTrack)
      .where(eq(schema.libraryTrack.mediaItemId, track.id))
    expect(row).toEqual({ albumId: null })
  }
  expect(
    await fixture
      .select({ id: schema.mediaCredit.mediaItemId })
      .from(schema.mediaCredit)
      .where(eq(schema.mediaCredit.artistId, holder)),
  ).toEqual([])
})

/** "Harbour Lights" by Marlow Quay, who links a Spotify artist, on the release "Tidewater". */
const upgrade = {
  album: sp('UpgradeTide'),
  artist: sp('UpgradeMarlow'),
  artistMbid: mbid(600),
}
const upgradeSql = `
  insert into musicbrainz.artist (id, gid, name, sort_name, type, area) values
    (600, '${upgrade.artistMbid}', 'Marlow Quay', 'Quay, Marlow', 1, null);
  insert into musicbrainz.artist_credit (id, name, artist_count, gid) values
    (600, 'Marlow Quay', 1, '${mbid(610)}');
  insert into musicbrainz.artist_credit_name
    (artist_credit, position, artist, name, join_phrase) values
    (600, 0, 600, 'Marlow Quay', '');
  insert into musicbrainz.release_group (id, gid, name, artist_credit, type) values
    (600, '${mbid(620)}', 'Tidewater', 600, 1);
  insert into musicbrainz.release
    (id, gid, name, artist_credit, release_group, status, packaging, barcode, comment)
    values (600, '${mbid(630)}', 'Tidewater', 600, 600, 1, null, null, '');
  insert into musicbrainz.medium (id, release, position, format, track_count, gid) values
    (600, 600, 1, 2, 1, '${mbid(640)}');
  insert into musicbrainz.recording (id, gid, name, artist_credit, length) values
    (600, '${mbid(650)}', 'Harbour Lights', 600, 200000);
  insert into musicbrainz.track
    (id, gid, recording, medium, position, number, name, artist_credit, length) values
    (600, '${mbid(660)}', 600, 600, 1, '1', 'Harbour Lights', 600, 200000);
  insert into musicbrainz.link (id, link_type, attribute_count, ended) values
    (600, 1, 0, false), (601, 4, 0, false);
  insert into musicbrainz.url (id, gid, url) values
    (600, '${mbid(670)}', 'https://open.spotify.com/album/${upgrade.album}'),
    (601, '${mbid(671)}', 'https://open.spotify.com/artist/${upgrade.artist}');
  insert into musicbrainz.l_release_url (id, link, entity0, entity1) values
    (600, 600, 600, 600);
  insert into musicbrainz.l_artist_url (id, link, entity0, entity1) values
    (600, 601, 600, 601);
`

it('upgrades a stored listing track through the local MusicBrainz copy', async () => {
  let musicBrainz: MusicBrainzLocalFixture | undefined
  try {
    musicBrainz = await createMusicBrainzLocalFixture(
      {
        host: env.DATABASE_HOST,
        port: env.DATABASE_PORT,
        user: env.DATABASE_USER,
        password: env.DATABASE_PASSWORD,
        database: env.DATABASE_NAME,
      },
      { extraSql: upgradeSql },
    )
    local.url = musicBrainz.connectionString
    const scope = trackScope()
    const job = await listingJob()
    const holder = await profiledArtist(
      unique('Marlow (library spelling)'),
      'spotify',
      upgrade.artist,
    )
    const track = await listedShadow(scope, job, ['Marlow Quay'], {
      album: upgrade.album,
      title: 'Harbour Lights',
      perRecording: true,
    })
    // The lookup keeps the first local database it opens, so ask a fresh copy.
    vi.resetModules()
    const { lookupMusicBrainzLocalAlbumCredits } =
      await import('@/services/musicbrainz-local/lookup')
    const before = await artistRows()
    expect(
      await upgradePublicListingArtists(fixture, {
        apply: true,
        after: scope,
        lookup: lookupMusicBrainzLocalAlbumCredits,
      }),
    ).toMatchObject({
      unavailable: null,
      tracks: 1,
      paired: 1,
      pairedByTitle: 1,
      candidates: 1,
      toHeldArtistOtherThanName: 1,
      creditsMoved: 1,
      artistsDeleted: 1,
    })
    expect(await credits(track.id)).toEqual([
      { artistId: holder, position: 0, creditedAs: 'Marlow Quay' },
    ])
    expect(await creditEvidence(track.id)).toMatchObject([
      {
        artistId: holder,
        details: {
          source: 'musicbrainz-local',
          spotifyAlbumId: upgrade.album,
          releaseMbid: mbid(630),
          releaseTrackMbid: mbid(660),
          pairedBy: 'title',
          artistMbid: upgrade.artistMbid,
          spotifyArtistId: upgrade.artist,
          chosenBy: 'existing-artist-identity',
        },
      },
    ])
    await expectSurvivorsUnchanged(before)
  } finally {
    local.url = ''
    await musicBrainz?.end()
  }
})

/** A current profile from `provider` holding `externalId` for an existing artist. */
async function addProfile(
  artistId: string,
  provider: string,
  externalId: string,
) {
  const snapshot = randomUUID()
  await fixture.execute(sql`
    insert into artist_provider_snapshot (id, artist_id, provider, payload, normalized_data)
    values (${snapshot}, ${artistId}, ${provider}, '{}'::jsonb, ${JSON.stringify({ externalId })}::jsonb)`)
  await fixture.execute(sql`
    insert into artist_provider_current_state (artist_id, provider, latest_snapshot_id)
    values (${artistId}, ${provider}, ${snapshot})`)
}

it('credits by name two listed names MusicBrainz would put on one artist, as without an answer', async () => {
  const spotifyArtist = nativeId()
  const holder = await profiledArtist(
    unique('Collision Holder'),
    'spotify',
    spotifyArtist,
  )
  const alpha = credited(unique('Alpha Finch'), [spotifyArtist])
  const beta = credited(unique('Beta Wren'))
  await addProfile(holder, 'musicbrainz', beta.mbid)
  // Two names whose MusicBrainz artists share one Spotify artist no one holds.
  const shared = nativeId()
  const gamma = credited(unique('Gamma Reed'), [shared])
  const delta = credited(unique('Delta Moss'), [shared])
  const album = nativeId()
  const held = entry(1, {
    artists: [alpha.name, beta.name],
    spotifyAlbumId: album,
  })
  const fresh = entry(2, {
    artists: [gamma.name, delta.name],
    spotifyAlbumId: album,
  })
  const without = await stagedAndRolledBack([held, fresh])
  expect(without.credits).toHaveLength(4)
  // Same credits, no evidence and no artist made for the shared Spotify artist.
  expect(
    await stagedAndRolledBack(
      [held, fresh],
      answered([
        [held, [alpha, beta]],
        [fresh, [gamma, delta]],
      ]),
    ),
  ).toEqual(without)
})

it('gives up a MusicBrainz artist another listed name has by name, and keeps the rest', async () => {
  const known = unique('Kestrel Lane')
  const knownId = await libraryArtist(known)
  const takenId = nativeId()
  await addProfile(knownId, 'spotify', takenId)
  const other = credited(unique('Other Name'), [takenId])
  const cleanId = nativeId()
  const cleanHolder = await profiledArtist(
    unique('Clean Holder'),
    'spotify',
    cleanId,
  )
  const clean = credited(unique('Clean Name'), [cleanId])
  const album = nativeId()
  const listed = entry(1, {
    artists: [known, other.name, clean.name],
    spotifyAlbumId: album,
  })
  const answer = answered([[listed, [other, clean]]])
  const without = await stagedAndRolledBack([listed])
  expect(without.credits).toHaveLength(3)
  expect((await stagedAndRolledBack([listed], answer)).credits).toHaveLength(3)
  const [track] = await observeAnswered([listed], answer)
  if (!track) throw new Error('Missing listing shadow')
  expect(await credits(track)).toEqual([
    { artistId: knownId, position: 0, creditedAs: null },
    {
      artistId: listingArtistId({
        recordingId: track,
        name: other.name,
        position: 1,
        spotifyAlbumId: album,
      }),
      position: 1,
      creditedAs: null,
    },
    { artistId: cleanHolder, position: 2, creditedAs: clean.name },
  ])
  // Evidence only for the credit MusicBrainz chose.
  expect(await creditEvidence(track)).toMatchObject([
    { artistId: cleanHolder, position: 3 },
  ])
})

it('never moves a provisional credit onto an artist its track has or another credit takes', async () => {
  const scope = trackScope()
  const job = await listingJob()
  // Two MusicBrainz artists held by one existing artist.
  const heldId = nativeId()
  const holder = await profiledArtist(
    unique('Upgrade Collision'),
    'spotify',
    heldId,
  )
  const alpha = credited(unique('Alpha Finch'), [heldId])
  const beta = credited(unique('Beta Wren'))
  await addProfile(holder, 'musicbrainz', beta.mbid)
  const both = await listedShadow(scope, job, [alpha.name, beta.name], {
    album: nativeId(),
  })
  // Two names whose MusicBrainz artists share one Spotify artist no one holds.
  const shared = nativeId()
  const gamma = credited(unique('Gamma Reed'), [shared])
  const delta = credited(unique('Delta Moss'), [shared])
  const fresh = await listedShadow(scope, job, [gamma.name, delta.name], {
    album: nativeId(),
  })
  // A kept library credit, a name that is its merged spelling, a name whose
  // MusicBrainz artist it holds, and a name another artist holds.
  const zed = unique('Zed Moor')
  const zedId = await libraryArtist(zed)
  const alias = unique('Zed Former')
  await libraryArtist(alias, zedId)
  const zedHeld = nativeId()
  await addProfile(zedId, 'spotify', zedHeld)
  const other = credited(unique('Other Name'), [zedHeld])
  const cleanId = nativeId()
  const cleanHolder = await profiledArtist(
    unique('Upgrade Clean'),
    'spotify',
    cleanId,
  )
  const clean = credited(unique('Clean Name'), [cleanId])
  const kept = await listedShadow(
    scope,
    job,
    [zed, alias, other.name, clean.name],
    { album: nativeId(), library: new Map([[0, zedId]]) },
  )
  const before = await allRows()
  const result = await upgradePublicListingArtists(fixture, {
    apply: true,
    after: scope,
    lookup: saying(
      new Map([
        [both.spotifyTrackId, { artists: [alpha, beta] }],
        [fresh.spotifyTrackId, { artists: [gamma, delta] }],
        [
          kept.spotifyTrackId,
          {
            artists: [
              credited(zed),
              credited(alias, [nativeId()]),
              other,
              clean,
            ],
          },
        ],
      ]),
    ),
  })
  expect(result).toMatchObject({
    paired: 3,
    candidates: 7,
    keptOtherArtist: 1,
    toHeldArtistOtherThanName: 1,
    toLibraryArtist: 0,
    toNewArtist: 0,
    newArtistsCreated: 0,
    leftProvisional: 6,
    creditsMoved: 1,
  })
  // Each track keeps as many credits as without an answer.
  for (const track of [both, fresh])
    expect(await credits(track.id)).toEqual(
      track.artists.map((artistId, position) => ({
        artistId,
        position,
        creditedAs: null,
      })),
    )
  expect(await credits(kept.id)).toEqual([
    { artistId: zedId, position: 0, creditedAs: null },
    { artistId: kept.artists[1], position: 1, creditedAs: null },
    { artistId: kept.artists[2], position: 2, creditedAs: null },
    { artistId: cleanHolder, position: 3, creditedAs: clean.name },
  ])
  for (const track of [both, fresh])
    expect(await creditEvidence(track.id)).toEqual([])
  expect(await creditEvidence(kept.id)).toMatchObject([
    { artistId: cleanHolder, position: 4 },
  ])
  const after = await allRows()
  expect(after.artists).toEqual(
    before.artists.filter(({ id }) => id !== kept.artists[3]),
  )
})

/** A MusicBrainz Core catalogue that knows `spotifyArtist` as `mbid`, which no artist holds. */
function coreCatalogue(spotifyArtist: string, mbid: string, name: string) {
  const rows = new Map<string, JsonValue>([
    [
      `spotify-artist:${spotifyArtist}`,
      { kind: 'identities', ids: [mbid], truncated: false },
    ],
    [
      `artist:${mbid}`,
      {
        kind: 'artist',
        id: mbid,
        name,
        aliases: [],
        artists: [],
        durationMs: null,
        services: [{ provider: 'spotify', id: spotifyArtist }],
        isrcs: [],
      },
    ],
  ])
  return vi
    .spyOn(catalogue, 'musicBrainzCatalogueBatchLookup')
    .mockImplementation((lane) =>
      lane === 'core-entities'
        ? async (keys) =>
            new Map(
              keys.flatMap((key) => {
                const value = rows.get(key)
                return value === undefined
                  ? []
                  : [
                      [
                        key,
                        {
                          revision: 'invented-revision',
                          snapshotDate: '2026-11-28',
                          value,
                        },
                      ],
                    ]
              }),
            )
        : undefined,
    )
}

/** A listing track whose one name MusicBrainz pairs with an artist only the Core catalogue knows. */
async function coreUpgrade() {
  const scope = trackScope()
  const job = await listingJob()
  const spotifyArtist = nativeId()
  const listed = credited(unique('Nova Reed'), [spotifyArtist])
  const track = await listedShadow(scope, job, [listed.name], {
    album: nativeId(),
  })
  const spy = coreCatalogue(spotifyArtist, listed.mbid, listed.name)
  const lookup = saying(
    new Map([[track.spotifyTrackId, { artists: [listed] }]]),
  )
  return {
    scope,
    lookup,
    spy,
    created: catalogArtist('spotify', spotifyArtist),
  }
}

it('undoes an upgrade exactly when creating its artist saved a MusicBrainz Core match', async () => {
  const { scope, lookup, spy, created } = await coreUpgrade()
  try {
    const before = await allRows()
    const recorded: PublicListingArtistUndo[] = []
    expect(
      await upgradePublicListingArtists(fixture, {
        apply: true,
        after: scope,
        lookup,
        onApplied: async (entries) => {
          recorded.push(...entries)
        },
      }),
    ).toMatchObject({ toNewArtist: 1, newArtistsCreated: 1, creditsMoved: 1 })
    const repaired = await allRows()
    expect(
      repaired.coreMatches.filter(({ artist_id }) => artist_id === created),
    ).toHaveLength(1)
    expect(
      repaired.profileSnapshots.filter(
        ({ artist_id }) => artist_id === created,
      ),
    ).toHaveLength(1)
    expect(recorded[0]?.createdArtist).toMatchObject({
      id: created,
      coreMatches: [expect.any(Object)],
      profileSnapshots: [expect.any(Object)],
    })
    const record = PublicListingArtistRecordSchema.parse(
      JSON.parse(
        JSON.stringify({
          version: 1,
          startedAt: 'invented',
          entries: recorded,
        }),
      ),
    )
    const undone = {
      entries: 1,
      restored: 1,
      alreadyUndone: 0,
      changed: 0,
      artistsRemoved: 1,
      artistsKept: 0,
      evidenceRemoved: 1,
      coreMatchesRemoved: 1,
      coreMatchesKept: 0,
    }
    expect(
      await undoPublicListingArtistRepair(fixture, record.entries),
    ).toEqual({ apply: false, ...undone })
    expect(await allRows()).toEqual(repaired)
    expect(
      await undoPublicListingArtistRepair(fixture, record.entries, {
        apply: true,
      }),
    ).toEqual({ apply: true, ...undone })
    expect(await allRows()).toEqual(before)
  } finally {
    spy.mockRestore()
  }
})

it('keeps an upgrade’s new artist and its Core match when the match was confirmed since', async () => {
  const { scope, lookup, spy, created } = await coreUpgrade()
  try {
    const recorded: PublicListingArtistUndo[] = []
    await upgradePublicListingArtists(fixture, {
      apply: true,
      after: scope,
      lookup,
      onApplied: async (entries) => {
        recorded.push(...entries)
      },
    })
    await fixture.execute(sql`
      update musicbrainz_core_match set status = 'manual' where artist_id = ${created}`)
    const confirmed = await allRows()
    expect(
      await undoPublicListingArtistRepair(fixture, recorded, { apply: true }),
    ).toMatchObject({
      restored: 1,
      artistsRemoved: 0,
      artistsKept: 1,
      coreMatchesRemoved: 0,
      coreMatchesKept: 1,
    })
    const after = await allRows()
    expect(after.coreMatches).toEqual(confirmed.coreMatches)
    expect(after.profileSnapshots).toEqual(confirmed.profileSnapshots)
    expect(after.currentProfiles).toEqual(confirmed.currentProfiles)
    expect((await artistRow(created))?.addedToLibrary).toBe(false)
  } finally {
    spy.mockRestore()
  }
})
