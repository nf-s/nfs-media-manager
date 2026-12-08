import { randomUUID } from 'node:crypto'
import { and, eq, inArray, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import pg from 'pg'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { env } from '@/env'
import type { SpotifyListingEntry } from '@/plugins/builtin/public-spotify'
import * as schema from '@/schemas/db'
// Load the Soundcharts services in the order the app loads them.
import '@/services/soundcharts-catalogue'
import { listKeptArtistNames } from '@/services/artist-names'
import {
  provisionalCatalogArtistId,
  type CatalogOrigin,
} from '@/services/catalog-discoveries'
import {
  repairPublicListingArtists,
  undoPublicListingArtistRepair,
  type PublicListingArtistUndo,
} from '@/services/public-listing-artist-repair'
import {
  listingArtistId,
  observeSpotifyListingRecordings,
} from '@/services/public-spotify-recordings'
import { observeSoundchartsRecordings } from '@/services/soundcharts-recordings'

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
