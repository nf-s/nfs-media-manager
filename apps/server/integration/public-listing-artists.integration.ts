import { randomUUID } from 'node:crypto'
import { and, eq, inArray, sql, TransactionRollbackError } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import pg from 'pg'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import {
  MusicBrainzLocalLookupUnavailableReasonSchema,
  type MusicBrainzLocalAlbumCreditLookupResult,
} from '@repo/schemas/musicbrainz-local'
import { env } from '@/env'
import { createStableId } from '@/lib/media-utils'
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
  choosePlaylistProvider,
  publicPlaylistSource,
} from '@/services/public-playlist-source'
import {
  lookUpListingAlbumCredits,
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
    ),
  )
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
