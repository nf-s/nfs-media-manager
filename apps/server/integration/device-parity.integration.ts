import '@hono/zod-openapi'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import {
  deviceQueryKeys,
  LibraryItemQuerySchema,
  type LibraryItemQuery,
  type LibraryMethod,
  type UnsupportedReason,
} from '@repo/library-source'
import {
  ArchivableBrowseFacetQuerySchema,
  BrowseFacetQuerySchema,
  LIBRARY_PLAYLIST_FILTER_FIELD,
  LibraryPlaylistLibrarySchema,
} from '@repo/schemas/browse'
import type { JsonValue } from '@repo/schemas/common'
import {
  ArtistListeningHistogramQuerySchema,
  ArtistQuerySchema,
} from '@repo/schemas/creators'
import { LibraryPlaylistListQuerySchema } from '@repo/schemas/library-playlists'
import {
  AlbumListeningHistogramQuerySchema,
  AlbumQuerySchema,
  FilmQuerySchema,
} from '@repo/schemas/media'
import {
  PlaylistBrowseQuerySchema,
  TrackListeningHistogramQuerySchema,
  TrackPositionsQuerySchema,
  TrackQuerySchema,
} from '@repo/schemas/tracks'
import {
  apiRequest,
  apiSend,
  buildFeed,
  readDevice,
  openParityStore,
  parityCollation,
  parityPool,
  renderMarks,
  setUpParityDatabase,
  syncParityStore,
  tearDownParityDatabase,
  type ParityStore,
} from './device-parity/harness'
import {
  absentValue,
  apiPath,
  directions,
  libraries,
  listeningPeriods,
  tagLocations,
  type LibraryRoutes,
  type Params,
} from './device-parity/matrix'
import {
  ParityRunner,
  runItemMatrix,
  runLibraryMatrix,
  unresolved,
  unresolvedPaths,
} from './device-parity/runner'
import {
  PARITY_NOW,
  seedFoldLibrary,
  type FoldLetters,
} from './fixtures/device-parity-library'

/**
 * Device parity (docs/requirements/device-store.md, DEVICE-32 and 33): the
 * synthetic library through the real feed into a SQLite store, and for a
 * generated matrix of queries per library the API route's answer against
 * the device's answer for the same path, with one fixed clock on both
 * sides. Then edits through the services, a sync of the changes and a
 * reduced matrix again.
 */

const fixture = vi.hoisted(() => ({
  ownerId: 'fixture-owner',
  ownerEmail: 'owner@example.test',
  origin: 'https://media.example.test',
  /** A plugin field the API lists after the store synced its field list. */
  lateField: false,
}))

vi.mock('@/lib/load-workspace-env', () => ({
  loadWorkspaceEnv: () => {},
  findWorkspaceRootPath: () => null,
}))
vi.mock('@/env', async (importOriginal) => {
  const { env } = await importOriginal<typeof import('@/env')>()
  return {
    env: {
      ...env,
      NODE_ENV: 'production',
      RUNTIME_KIND: 'node',
      APP_URL: fixture.origin,
      AUTH_BASE_URL: fixture.origin,
      TRUSTED_ORIGINS: [fixture.origin],
      OWNER_USER_ID: fixture.ownerId,
      OWNER_EMAIL: fixture.ownerEmail,
    },
  }
})
vi.mock('@/lib/db', async () => {
  const { parityDatabase } = await import('./device-parity/harness')
  return { db: parityDatabase }
})
vi.mock('@/plugins/registry', async (importOriginal) => {
  const { parityPluginFields: browseFields } =
    await import('./fixtures/device-parity-library')
  return {
    ...(await importOriginal<typeof import('@/plugins/registry')>()),
    listLoadedScrapePlugins: async () => [
      {
        manifest: {
          id: 'fixture-fields',
          displayName: 'Fixture fields',
          mediaTypes: ['album', 'film'],
          browseFields: fixture.lateField
            ? [
                ...browseFields,
                { key: 'fixtureLate', label: 'Fixture late', type: 'text' },
              ]
            : browseFields,
        },
      },
    ],
  }
})

const network = vi.fn(() => {
  throw new Error('Outbound requests are blocked in the parity suite')
})

let store: ParityStore | undefined
let letters: FoldLetters | undefined
const started = performance.now()

function currentStore(): ParityStore {
  if (store === undefined) throw new Error('The store is not open')
  return store
}

function foldLetters(): FoldLetters {
  if (letters === undefined) throw new Error('No fold letters were chosen')
  return letters
}

const FoldRowsSchema = z.array(
  z.object({ code_point: z.number().int(), lower: z.string() }),
)

/**
 * Letters for the fold rows, from the test database's own `lower()`, so the
 * suite is right on any PostgreSQL version: the highest capital it maps
 * outside Latin, Greek and Cyrillic, and a capital this engine lower-cases
 * that it leaves alone (a newer Unicode), else a letter without case.
 */
async function chooseFoldLetters(): Promise<FoldLetters> {
  const rows = FoldRowsSchema.parse(
    (
      await parityPool.query(`select c as code_point, lower(chr(c)) as lower
        from (select generate_series(1, 1114111) as c) code_point
        where (c < 55296 or c > 57343) and lower(chr(c)) <> chr(c)
        order by c desc`)
    ).rows,
  )
  const mapping = new Map(rows.map((row) => [row.code_point, row.lower]))
  const mapped = rows.find(
    (row) => row.code_point > 0x52f && [...row.lower].length === 1,
  )
  if (mapped === undefined) throw new Error('The database maps no such letter')
  let unmapped = 0x4e00
  for (let codePoint = 0x80; codePoint <= 0x10ffff; codePoint += 1) {
    if (codePoint >= 0xd800 && codePoint <= 0xdfff) continue
    const letter = String.fromCodePoint(codePoint)
    const lower = letter.toLowerCase()
    if (
      lower !== letter &&
      [...lower].length === 1 &&
      !mapping.has(codePoint)
    ) {
      unmapped = codePoint
      break
    }
  }
  const unmappedLetter = String.fromCodePoint(unmapped)
  process.stdout.write(
    `device parity: fold letters U+${mapped.code_point.toString(16)} (mapped), U+${unmapped.toString(16)} (not mapped)\n`,
  )
  return {
    mapped: String.fromCodePoint(mapped.code_point),
    mappedLower: mapped.lower,
    unmapped: unmappedLetter,
    unmappedLower: unmappedLetter.toLowerCase(),
  }
}

beforeAll(async () => {
  vi.stubGlobal('fetch', network)
  // One clock for the API and the device: services read `new Date()`, the
  // device source its `now` option, which reads the same faked Date.
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(PARITY_NOW)
  await setUpParityDatabase()
  letters = await chooseFoldLetters()
  await seedFoldLibrary(parityPool, letters)
  await buildFeed()
  store = openParityStore()
  const synced = await syncParityStore(store)
  if (synced.status !== 'synced') throw new Error('The store did not fill')
  process.stdout.write(
    `device parity: ${parityCollation}, ${synced.rowsApplied} rows synced\n`,
  )
})

afterAll(async () => {
  await store?.driver.close()
  await tearDownParityDatabase()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  process.stdout.write(
    `device parity: ${Math.round((performance.now() - started) / 1000)} s\n`,
  )
})

const extraValues: Record<string, string[]> = {
  title: ['Aurora', 'aurora', 'Échelle', 'İstanbul Night', 'Harbor', 'Orbit'],
  name: ['Aster Vale', 'ivy lane', 'İris Hollow'],
  album: ['Loose Single', 'quiet Fields', 'Drift EP'],
  artist: ['Aster Vale', 'birch unit', 'IVY LANE', 'Fern Ålund'],
  musicalKey: ['8A', '8a', '11B'],
  fixtureMood: ['Blue', 'blue', 'Red'],
  fixtureCode: ['12', 'B7', '9', 'alpha'],
}

function expectParity(run: ParityRunner, label: string) {
  for (const line of run.report.summary())
    process.stdout.write(`device parity, ${label}, ${line}\n`)
  process.stdout.write(
    `device parity, ${label}: ${run.report.compared} reads compared\n`,
  )
  expect(
    {
      failures: run.report.failures,
      moreOnRoute: Object.fromEntries(run.report.dropped),
    },
    label,
  ).toEqual({ failures: [], moreOnRoute: {} })
}

const routesOf = (library: LibraryRoutes['library']): LibraryRoutes => {
  const routes = libraries.find((entry) => entry.library === library)
  if (routes === undefined) throw new Error(`No routes for ${library}`)
  return routes
}

const artistIds = [
  'artist-aster',
  'artist-birch',
  'artist-cedar',
  'artist-delta',
  'artist-echo',
  'artist-fern',
  'artist-gale',
  'artist-jade',
  'artist-kite',
  'artist-lumen',
  'artist-missing',
]
const recordingTrackIds = [
  'track-aurora',
  'track-aurora-live',
  'track-hum-a',
  'track-hum-lastfm',
  'track-drift-a',
  'track-drift-c',
  'track-orbit-a',
  'track-bright',
  'track-delta',
  'track-outside',
  'track-missing',
]

/** The Tracks library playlist with entries (PL-18), as a Browse filter. */
const nightDrive = {
  field: LIBRARY_PLAYLIST_FILTER_FIELD,
  value: 'library-playlist-night',
}

/** Grouped Tracks, recordings lists, positions and creator scopes. */
async function trackSpecifics(run: ParityRunner, reduced: boolean) {
  const routes = routesOf('track')
  const sorts = [
    'title',
    'artist',
    'dateAdded',
    'releaseDate',
    'scrobbles',
    'lastListenedAt',
    'durationSec',
    'genre',
    'listeningScrobbles',
  ]
  for (const sortBy of reduced ? sorts.slice(0, 3) : sorts)
    for (const direction of directions) {
      await run.pages(
        routes.page,
        { groupRecordings: true, sortBy, direction },
        3,
      )
      await run.pages(
        routes.list ?? routes.page,
        { groupRecordings: 'true', sortBy, direction },
        4,
      )
    }
  const groupedFilters: Params[] = [
    { filters: [{ field: 'artist', value: 'Kite' }] },
    { filters: [{ field: 'title', value: 'drift', mode: 'exclude' }] },
    { q: 'aurora' },
    { ranges: [{ field: 'durationSec', min: 200, includeMissing: true }] },
    { ranges: [{ field: 'scrobbles', min: 1 }] },
    { ranges: [{ field: 'dateAdded', max: Date.UTC(2023, 6, 2) }] },
    {
      listening: { match: 'all', rules: [{ period: { kind: 'all' }, min: 2 }] },
    },
    {
      sortBy: 'listeningScrobbles',
      listeningSort: { kind: 'rolling', amount: 1, unit: 'years' },
    },
    { filters: [{ field: 'genre', value: 'Rock' }], tagLevels: ['track'] },
    { limitResults: 3 },
    { filters: [nightDrive] },
  ]
  for (const params of groupedFilters) {
    await run.query(routes, { ...params, groupRecordings: true })
    await run.read(
      apiPath('tracks/listening-histogram', {
        ...params,
        groupRecordings: true,
        period: { kind: 'all' },
      }),
    )
  }

  // Positions: plain, grouped, filtered, capped, past the end, repeated.
  const positionQueries: Params[] = [
    {},
    { groupRecordings: true },
    { sortBy: 'title', direction: 'asc' },
    { sortBy: 'genre', tagLevels: ['album'] },
    { filters: [{ field: 'artist', value: 'Aster Vale', mode: 'exclude' }] },
    { limitResults: 4 },
    { q: 'drift', groupRecordings: true },
    { creatorId: 'artist-kite' },
    { creatorId: 'artist-kite', groupRecordings: true },
    { filters: [{ field: 'provider', value: 'musicbrainz' }] },
    { filters: [nightDrive] },
    { filters: [{ ...nightDrive, mode: 'exclude' }], groupRecordings: true },
  ]
  for (const params of reduced ? positionQueries.slice(0, 3) : positionQueries)
    for (const positions of ['0', '0,1,2', '9,3,0,3', '5,100,1000', '19,18,17'])
      await run.read(apiPath('tracks/positions', { ...params, positions }))

  // Recordings lists of tracks in and out of groups.
  const recordingQueries: Params[] = [
    {},
    { sortBy: 'title', direction: 'asc' },
    { sortBy: 'releaseDate', direction: 'desc' },
    { sortBy: 'genre' },
    { sortBy: 'genre', tagLevels: ['track', 'album'] },
    { q: 'live' },
    { filters: [{ field: 'provider', value: 'discogs' }] },
    { creatorId: 'artist-kite' },
    { filters: [{ ...nightDrive, mode: 'required' }] },
  ]
  for (const id of recordingTrackIds)
    for (const params of reduced
      ? recordingQueries.slice(0, 2)
      : recordingQueries)
      await run.read(apiPath(`tracks/${id}/recordings`, { ...params, size: 2 }))

  // Creator scopes.
  for (const creatorId of reduced ? artistIds.slice(0, 4) : artistIds) {
    await run.pages(routes.page, { creatorId }, 2)
    await run.query(routes, { creatorId, sortBy: 'title', direction: 'asc' })
    await run.query(routes, { creatorId, sortBy: 'genre' })
    await run.query(routes, {
      creatorId,
      sortBy: 'genre',
      tagLevels: ['album'],
    })
    await run.query(routes, { creatorId, groupRecordings: true })
    await run.query(routes, { creatorId, q: 'drift' })
    await run.query(routes, { creatorId, filters: [nightDrive] })
    await run.read(
      apiPath('tracks/listening-histogram', {
        creatorId,
        period: { kind: 'rolling', amount: 1, unit: 'years' },
      }),
    )
  }

  // The Last.fm placeholder rule: Last.fm sources and required playlists show them.
  for (const params of [
    { filters: [{ field: 'source', value: 'Last.fm' }] },
    { filters: [{ field: 'source', value: 'last.FM', mode: 'required' }] },
    { filters: [{ field: 'source', value: 'Last.fm', mode: 'exclude' }] },
    {
      filters: [{ field: 'playlist', value: 'Hourly Picks', mode: 'required' }],
    },
    { filters: [{ field: 'playlist', value: 'Hourly Picks' }] },
    { q: 'hum' },
  ])
    await run.query(routes, params)
}

/** Archived and edition toggles and creator scopes of Albums and Films. */
async function mediaSpecifics(run: ParityRunner, reduced: boolean) {
  const albums = routesOf('album')
  for (const includeArchived of [undefined, 'true', 'false'])
    for (const editions of [undefined, 'true', 'false']) {
      await run.pages(
        albums.page,
        { includeArchived, editions, sortBy: 'title' },
        3,
      )
      await run.query(albums, { includeArchived, editions, q: 'orbit' })
      await run.read(
        apiPath('albums/listening-histogram', {
          includeArchived,
          editions,
          period: { kind: 'all' },
        }),
      )
    }
  for (const creatorId of reduced ? artistIds.slice(0, 3) : artistIds) {
    await run.query(albums, { creatorId })
    await run.query(albums, {
      creatorId,
      includeArchived: 'true',
      editions: 'true',
    })
  }
  for (const tag of ['Ambient', 'pop', 'Electronica', 'Hidden Noise'])
    await run.query(albums, { tag })

  const films = routesOf('film')
  for (const includeArchived of [undefined, 'true', 'false']) {
    await run.pages(films.page, { includeArchived, sortBy: 'title' }, 2)
    await run.query(films, { includeArchived, q: 'noir' })
  }
  for (const creatorId of ['artist-delta', 'artist-jade', 'artist-echo'])
    for (const creatorRole of [undefined, 'director', 'actor', 'writer'])
      await run.query(films, { creatorId, creatorRole })
  for (const tag of ['Noir', 'Drama', 'Hidden Film'])
    await run.query(films, { tag })
  for (const sourceKind of ['plex', 'none'])
    await run.query(films, { sourceKind })
  // The API rejects listening controls on Films.
  await run.query(films, {
    listening: { match: 'all', rules: [{ period: { kind: 'all' }, min: 1 }] },
  })
}

async function artistSpecifics(run: ParityRunner) {
  const artists = routesOf('artist')
  for (const playlistIds of [
    ['playlist-morning'],
    ['playlist-picks', 'playlist-weekly'],
    ['playlist-missing'],
  ]) {
    await run.query(artists, { playlistIds })
    await run.read(
      apiPath('artists/listening-histogram', {
        playlistIds,
        period: { kind: 'all' },
      }),
    )
  }
  // A Provider filter other than exclude adds per-request links to items.
  for (const mode of [undefined, 'required', 'exclude'])
    await run.query(artists, {
      filters: [{ field: 'provider', value: 'lastfm', mode }],
    })
}

const playlistSorts = [
  'name',
  'source',
  'owner',
  'tracks',
  'linkedTracks',
  'albums',
  'duration',
  'imported',
  'schedule',
  'checked',
  'added',
  'description',
  'nextSync',
  'type',
  'count',
  'updated',
]

/**
 * DEVICE-34: each read's query schema, as the route parses it; for
 * `trackRecordings`, the schema of its `query`. `fields` takes a library
 * name, which has no keys.
 */
const queryKeySchemas: Record<LibraryMethod, { shape: object } | null> = {
  trackPage: TrackQuerySchema,
  trackCount: TrackQuerySchema,
  trackList: TrackQuerySchema,
  trackPositions: TrackPositionsQuerySchema,
  trackRecordings: TrackQuerySchema,
  trackFacets: BrowseFacetQuerySchema,
  trackHistogram: TrackListeningHistogramQuerySchema,
  albumPage: AlbumQuerySchema,
  albumCount: AlbumQuerySchema,
  albumList: AlbumQuerySchema,
  albumFacets: ArchivableBrowseFacetQuerySchema,
  albumHistogram: AlbumListeningHistogramQuerySchema,
  filmPage: FilmQuerySchema,
  filmCount: FilmQuerySchema,
  filmList: FilmQuerySchema,
  filmFacets: ArchivableBrowseFacetQuerySchema,
  artistPage: ArtistQuerySchema,
  artistCount: ArtistQuerySchema,
  artistFacets: BrowseFacetQuerySchema,
  artistHistogram: ArtistListeningHistogramQuerySchema,
  playlistPage: PlaylistBrowseQuerySchema,
  playlistCount: PlaylistBrowseQuerySchema,
  libraryPlaylistList: LibraryPlaylistListQuerySchema,
  fields: null,
  item: LibraryItemQuerySchema,
}

/** Every column filter of the Playlists directory but the ranges, each with values that match some, all and none. */
const playlistColumnFilters: Params[] = [
  { owner: 'owner' },
  { owner: 'Fixture' },
  { owner: 'OWNER' },
  { owner: absentValue },
  { description: 'weekly' },
  { description: 'nothing' },
  { description: 'PICKS' },
  { savedView: 'present' },
  { savedView: 'absent' },
  { types: ['playlist'] },
  { types: ['smart'] },
  { types: ['playlist', 'smart'] },
  { types: [] },
  { schedules: ['daily'] },
  { schedules: ['weekly', '1h'] },
  { schedules: ['off'] },
  { schedules: ['6h', '3h'] },
  { timeZone: 'Australia/Sydney' },
  { timeZone: 'EST' },
  { keyNotation: 'camelot' },
  // savedViewText: a field label, a value, a playlist name inside an "In
  // playlist" part, case variants, a missing playlist, a non-ASCII needle
  // the fold settles and one it cannot, and no match.
  { savedViewText: 'mix' },
  { savedViewText: '' },
  { savedViewText: 'title' },
  { savedViewText: 'Artist' },
  { savedViewText: 'drift' },
  { savedViewText: 'Kite' },
  { savedViewText: 'in playlist' },
  { savedViewText: 'night drive' },
  { savedViewText: 'NIGHT DRIVE' },
  { savedViewText: 'shelf picks' },
  { savedViewText: 'removed' },
  { savedViewText: 'search' },
  { savedViewText: 'all albums' },
  { savedViewText: 'échelle' },
  { savedViewText: 'ÉCHELLE' },
  { savedViewText: 'Σ' },
  { savedViewText: 'ΟΔΟΣ', types: ['playlist'] },
  { savedViewText: 'listen' },
  { savedViewText: 'year' },
  { savedViewText: 'jan', timeZone: 'Pacific/Kiritimati' },
  { savedViewText: 'a minor' },
  { savedViewText: '8a', keyNotation: 'camelot' },
  { savedViewText: '1m', keyNotation: 'open' },
  { savedViewText: 'a minor', keyNotation: 'musical' },
  { savedViewText: 'rock', types: ['smart'] },
  { savedViewText: 'drift', savedView: 'present' },
  { savedViewText: 'drift', columnRanges: { count: { min: 1 } } },
  { savedViewText: 'a', columnRanges: { updated: { min: '2025-11-03' } } },
  { savedViewText: absentValue },
]

/** Number ranges of every column with a minimum, a maximum and both. */
const playlistNumberRanges: Params[] = [
  { count: { min: 1 } },
  { count: { max: 2 } },
  { count: { min: 2, max: 4 } },
  { count: { min: 0 } },
  { count: { max: 0 } },
  { tracks: { min: 2 } },
  { tracks: { max: 0 } },
  { tracks: { min: 1, max: 2 } },
  { linkedTracks: { max: 1 } },
  { linkedTracks: { min: 1 } },
  { linkedTracks: { min: 0, max: 0 } },
  { albums: { min: 1 } },
  { albums: { max: 0 } },
  { albums: { min: 1, max: 1 } },
  { duration: { max: 5 } },
  { duration: { min: 3 } },
  { duration: { min: 0, max: 4.5 } },
]

/**
 * Days at whose edges the fixture's times fall, per date column: times
 * within an hour of midnight UTC, and of midnight in Havana on 8 March 2026.
 */
const playlistDateBounds: Record<string, string[]> = {
  imported: ['2026-01-01', '2025-12-31'],
  checked: ['2026-03-30', '2026-03-29'],
  updated: ['2026-01-15', '2026-03-08'],
  added: ['2026-01-15', '2026-03-08', '2025-07-01'],
  nextSync: ['2026-03-31'],
}

/**
 * Zones: UTC by default and by name, east and west of UTC, Havana (its
 * clocks move at midnight), and names PostgreSQL may read by other rules
 * than the device (`time-zone`).
 */
const playlistZones = [
  undefined,
  'UTC',
  'Asia/Tokyo',
  'Pacific/Kiritimati',
  'America/Los_Angeles',
  'America/Havana',
  'EST',
  'Etc/GMT+3',
  'etc/GMT+3',
  'GMT',
]

const playlistLibraries = [undefined, ...LibraryPlaylistLibrarySchema.options]

/** Every date column with a minimum, a maximum and both, at each edge day. */
function playlistDateRanges(): Params[] {
  return Object.entries(playlistDateBounds).flatMap(([column, days]) =>
    days.flatMap((day) => [
      { [column]: { min: day } },
      { [column]: { max: day } },
      { [column]: { min: day, max: day } },
    ]),
  )
}

/** A page and a count of the directory. */
async function directoryRead(run: ParityRunner, params: Params) {
  await run.read(apiPath('playlists/browse-page', params))
  await run.read(apiPath('playlists/browse-count', params))
}

async function playlistMatrix(run: ParityRunner, reduced: boolean) {
  const sourceSets = [
    undefined,
    ['library'],
    ['spotify'],
    ['spotify-liked'],
    ['library', 'spotify-liked'],
    ['library', 'spotify', 'spotify-liked'],
  ]
  for (const sortBy of playlistSorts)
    for (const direction of reduced ? ['asc' as const] : directions)
      for (const sources of reduced ? sourceSets.slice(0, 3) : sourceSets) {
        await run.pages(
          'playlists/browse-page',
          { sortBy, direction, sources },
          2,
        )
        await run.read(apiPath('playlists/browse-count', { sortBy, sources }))
      }
  const filters: Params[] = [
    { q: 'mix' },
    { q: 'MIX' },
    { q: 'owner' },
    { q: 'found' },
    { q: 'night' },
    { q: 'WEEKLY' },
    { q: '%' },
    { q: '_' },
    { q: 'ëmpty' },
    { q: 'É' },
    { name: 'picks' },
    { name: 'weekly', q: 'found' },
    { name: 'Drive' },
    { ids: ['playlist-morning', 'playlist-weekly'] },
    { ids: ['playlist-missing'] },
    {
      ids: [
        'library-playlist-night',
        'playlist-weekly',
        'library-playlist-calm',
        'library-playlist-feeds',
      ],
    },
    { ids: ['library-playlist-gone', 'library-playlist-old-smart'] },
    { acceptsAdditions: 'true' },
    { acceptsAdditions: 'false' },
    { acceptsAdditions: 'true', sources: ['spotify'] },
    { size: 1 },
    { libraryScope: 'all' },
  ]
  // Each library's directory (PL-17), and the directory without one:
  // every sort in both directions paged to the end, and the filters.
  for (const library of playlistLibraries) {
    if (library !== undefined)
      for (const sortBy of playlistSorts)
        for (const direction of reduced ? ['asc' as const] : directions)
          await run.pages(
            'playlists/browse-page',
            { library, sortBy, direction },
            3,
          )
    for (const params of library === undefined || !reduced
      ? filters
      : filters.slice(0, 4))
      await directoryRead(run, { ...params, library })
    if (library !== undefined)
      for (const sources of sourceSets)
        await directoryRead(run, { library, sources })
  }
  // Every column filter, with `library` and without, alone and with `q`.
  const columnFilters = [
    ...playlistColumnFilters,
    ...[...playlistNumberRanges, ...playlistDateRanges()].map(
      (columnRanges) => ({ columnRanges }),
    ),
  ]
  for (const library of playlistLibraries)
    for (const [index, params] of columnFilters.entries()) {
      if (reduced && index % 4 !== 0) continue
      for (const q of [undefined, 'mix'])
        await directoryRead(run, { ...params, library, q })
    }
  // Date ranges in each zone.
  for (const library of playlistLibraries)
    for (const timeZone of reduced ? playlistZones.slice(0, 6) : playlistZones)
      for (const [index, columnRanges] of playlistDateRanges().entries()) {
        if (reduced && index % 3 !== 0) continue
        await directoryRead(run, { columnRanges, timeZone, library })
      }
  // The count sort with and without a count range, which reads the smart
  // playlists' live counts.
  for (const library of playlistLibraries)
    for (const columnRanges of [
      undefined,
      { count: { min: 0 } },
      { count: { min: 1, max: 3 } },
    ])
      for (const direction of reduced ? ['asc' as const] : directions) {
        await run.pages(
          'playlists/browse-page',
          { library, sortBy: 'count', direction, columnRanges },
          3,
        )
        await run.read(
          apiPath('playlists/browse-count', { library, columnRanges }),
        )
        for (const types of [['smart'], ['playlist'], []])
          await directoryRead(run, {
            library,
            sortBy: 'count',
            direction,
            columnRanges,
            types,
          })
      }
}

/** Values of `itemId` per library: a held item, one outside the library, a removed entry and an unknown item. */
const listItemIds: Record<string, string[]> = {
  tracks: ['track-aurora', 'track-outside', 'track-drift-a', absentValue],
  albums: ['album-orbit', 'album-outside', 'album-ridge', absentValue],
  films: ['film-kestrel', 'film-lagoon'],
  subscriptions: [absentValue],
  mixes: [absentValue],
}

/** `GET /library-playlists` (PL-10): paging, `type`, `q` and `itemId`, for every library. */
async function libraryPlaylistListMatrix(run: ParityRunner, reduced: boolean) {
  for (const library of LibraryPlaylistLibrarySchema.options) {
    for (const type of [undefined, 'playlist', 'smart']) {
      for (const size of reduced ? [2] : [1, 3, 100])
        await run.pages('library-playlists', { library, type }, size)
      for (const q of reduced
        ? ['night', 'NIGHT']
        : ['night', 'NIGHT', 'ight d', 'e', 'É', 'é', '%', '_', absentValue])
        await run.read(apiPath('library-playlists', { library, type, q }))
      for (const itemId of listItemIds[library] ?? [])
        await run.pages('library-playlists', { library, type, itemId }, 4)
    }
  }
}

/**
 * IDs no API list holds, for the item read (DEVICE-35): items outside the
 * library, an unknown ID of each entity, and IDs of one entity asked as
 * another.
 */
const missingItems: LibraryItemQuery[] = [
  { entity: 'track', id: 'track-outside' },
  { entity: 'album', id: 'album-outside' },
  { entity: 'track', id: 'album-orbit' },
  { entity: 'album', id: 'track-aurora' },
  { entity: 'film', id: 'artist-aster' },
  { entity: 'artist', id: 'film-kestrel' },
  { entity: 'playlist', id: 'library-playlist-night' },
  { entity: 'library_playlist', id: 'playlist-morning' },
  ...LibraryItemQuerySchema.shape.entity.options.map((entity) => ({
    entity,
    id: absentValue,
  })),
]

describe('device parity', () => {
  it('maps no read for paths outside LibrarySource', () => {
    for (const path of unresolvedPaths)
      expect(unresolved(path), path).toBe(true)
  })

  it("names every key of each read's query schema in the device's tables", () => {
    const methods = Object.keys(deviceQueryKeys).filter(
      (key): key is LibraryMethod => key in queryKeySchemas,
    )
    expect(methods.sort()).toEqual(Object.keys(queryKeySchemas).sort())
    for (const method of methods) {
      const schema = queryKeySchemas[method]
      expect(
        Object.keys(deviceQueryKeys[method]).sort(),
        `${method}: the table and the schema name different keys`,
      ).toEqual(schema === null ? [] : Object.keys(schema.shape).sort())
    }
  })

  it('answers the first reason in the order when a read holds two', async () => {
    const run = new ParityRunner(currentStore())
    const unknown = { field: 'reviewNoSuchField', value: 'x' }
    const night = {
      field: LIBRARY_PLAYLIST_FILTER_FIELD,
      value: 'library-playlist-night',
    }
    const estRange = { added: { max: '2026-01-15' } }
    // Queries the API rejects, holding an earlier reason or none.
    const rejected: [string, Params, UnsupportedReason][] = [
      ['tracks/browse-page', { filters: [night, unknown] }, 'invalid-query'],
      [
        'albums/listening-histogram',
        {
          period: { kind: 'all' },
          filters: [
            { field: LIBRARY_PLAYLIST_FILTER_FIELD, value: 'x' },
            unknown,
          ],
        },
        'invalid-query',
      ],
      [
        'tracks/browse-count',
        { libraryScope: 'all', filters: [unknown] },
        'catalog-scope',
      ],
    ]
    for (const [route, params, reason] of rejected) {
      const path = apiPath(route, params)
      expect((await apiRequest(path)).status, path).not.toBe(200)
      expect((await run.read(path))?.outcome, path).toEqual({
        kind: 'fell-through',
        reason,
      })
    }
    // Directory reads the API answers.
    const answered: [Params, UnsupportedReason][] = [
      [
        {
          libraryScope: 'all',
          columnRanges: estRange,
          timeZone: 'EST',
          library: 'tracks',
        },
        'catalog-scope',
      ],
      [
        {
          library: 'mixes',
          columnRanges: { ...estRange, count: { min: 1 } },
          timeZone: 'EST',
        },
        'time-zone',
      ],
      [
        {
          library: 'films',
          savedViewText: 'Σ',
          columnRanges: { count: { min: 1 } },
        },
        'server-lower-case',
      ],
      // Albums lists Queued Mix, whose import is queued.
      [
        { library: 'albums', columnRanges: { count: { min: 0 } } },
        'smart-count',
      ],
    ]
    for (const [params, reason] of answered) {
      const path = apiPath('playlists/browse-page', params)
      expect((await apiRequest(path)).status, path).toBe(200)
      expect((await run.read(path))?.outcome, path).toEqual({
        kind: 'fell-through',
        reason,
      })
    }
    const queued = await run.read(
      apiPath('playlists/browse-page', { library: 'albums' }),
    )
    expect(queued?.outcome).toEqual({
      kind: 'fell-through',
      reason: 'active-import',
    })
    expectParity(run, 'two reasons')
  })

  it('serves the field lists as the API lists them', async () => {
    const run = new ParityRunner(currentStore())
    for (const routes of libraries) await run.read(apiPath(routes.fields))
    expectParity(run, 'fields')
    const fields = z
      .array(z.object({ key: z.string() }))
      .parse(await apiFieldKeys('albums/fields'))
      .map((field) => field.key)
    expect(fields).toEqual(
      expect.arrayContaining(['fixtureMood', 'fixtureScore', 'fixtureCode']),
    )
  })

  it("answers each item's list row by its ID", async () => {
    const run = new ParityRunner(currentStore())
    await runItemMatrix(run, missingItems)
    expectParity(run, 'items')
  })

  it('facets from the live query, before a vocabulary is built', async () => {
    const ready = async () =>
      z.object({ ready: z.boolean() }).parse(
        (
          await parityPool.query(`select coalesce((select bool_or(ready) from track_facet_state), false)
              or coalesce((select bool_or(ready) from album_facet_state), false) as ready`)
        ).rows[0],
      ).ready
    expect(await ready()).toBe(false)
    const run = new ParityRunner(currentStore())
    // Words of three or more letters are selective: the service reads live rows.
    for (const routes of libraries)
      for (const q of [
        'pop',
        'dream pop',
        'rock',
        'aster vale',
        'orbit',
        'noir',
      ])
        for (const tagLevels of routes.tagLevels
          ? [undefined, ['album'], ['track', 'artist']]
          : [undefined])
          await run.read(
            apiPath(routes.facets, { q, tagLevels, limitPerField: 5 }),
          )
    expect(await ready()).toBe(false)
    expectParity(run, 'live facets')
  })

  it('reads the clock once per read', async () => {
    const { createDeviceLibrarySource, resolveLibraryRead } =
      await import('@repo/library-source')
    let reads = 0
    const source = createDeviceLibrarySource(currentStore().driver, {
      now: () => {
        reads += 1
        return new Date()
      },
    })
    const period = { kind: 'rolling', amount: 1, unit: 'years' }
    for (const path of [
      apiPath('tracks/browse-page', {
        listening: { match: 'all', rules: [{ period, min: 1 }] },
        sortBy: 'listeningScrobbles',
        listeningSort: period,
        groupRecordings: true,
      }),
      apiPath('albums/listening-histogram', { period }),
      apiPath('artists/browse-page', {
        listening: { match: 'any', rules: [{ period, min: 1 }] },
      }),
      // The live counts of the smart playlists, one with a rolling rule.
      apiPath('playlists/browse-page', {
        library: 'tracks',
        types: ['smart'],
        columnRanges: { count: { min: 0 } },
      }),
    ]) {
      const read = resolveLibraryRead(path)
      if (read === undefined) throw new Error(`${path} maps no read`)
      reads = 0
      const result = await readDevice(source, read)
      expect(result.served, path).toBe(true)
      expect(reads, path).toBe(1)
    }
  })

  it('finds the same scrobble maximum as the full matching track list', async () => {
    const run = new ParityRunner(currentStore())
    const page = z.object({
      items: z.array(z.object({ scrobbles: z.number() })),
      hasMore: z.boolean(),
    })
    const read = async (params: Params) =>
      page.parse((await run.read(apiPath('tracks/browse-page', params)))?.data)
    for (const params of [
      {},
      { filters: [nightDrive] },
      { q: 'drift', groupRecordings: true },
      { ranges: [{ field: 'scrobbles', min: 1 }], groupRecordings: true },
      { creatorId: 'artist-kite', groupRecordings: true },
      { libraryScope: 'all' },
      { libraryScope: 'outside' },
    ]) {
      const full = await read({ ...params, size: 100, sortBy: 'title' })
      expect(full.hasMore).toBe(false)
      const top = await read({
        ...params,
        size: 1,
        sortBy: 'scrobbles',
        direction: 'desc',
      })
      expect(top.items[0]?.scrobbles ?? 0).toBe(
        Math.max(0, ...full.items.map((item) => item.scrobbles)),
      )
    }
    expectParity(run, 'track scrobble maximum')
  })

  it('Tracks', { timeout: 900_000 }, async () => {
    const run = new ParityRunner(currentStore())
    await runLibraryMatrix(run, routesOf('track'), {
      reduced: false,
      extraValues,
    })
    await trackSpecifics(run, false)
    const ids = (params: Params) => trackIds(run, params)
    // The fixture holds a redundant Last.fm placeholder: hidden by default,
    // listed under the Last.fm source.
    expect(await ids({ q: 'hum' })).not.toContain('track-hum-lastfm')
    expect(
      await ids({ filters: [{ field: 'source', value: 'Last.fm' }] }),
    ).toContain('track-hum-lastfm')
    // Only a track outside the library holds Shoegaze from Sonovault, so
    // Drift C, with a tag of its own, does not inherit it from its artist
    // at Auto. The device serves that from the tag row.
    const holders =
      await parityPool.query(`select tt.media_item_id, mi.in_library
      from track_tag tt join media_item mi on mi.id = tt.media_item_id
      where tt.tag_id = 'tag-shoegaze' and tt.in_browse and tt.sonovault`)
    expect(holders.rows).toEqual([
      { media_item_id: 'track-outside', in_library: false },
    ])
    const shoegaze = [{ field: 'genre', value: 'Shoegaze' }]
    expect(await ids({ filters: shoegaze })).not.toContain('track-drift-c')
    expect(await ids({ filters: shoegaze, tagLevels: ['artist'] })).toContain(
      'track-drift-c',
    )
    for (const params of [
      { filters: shoegaze },
      { filters: shoegaze, tagLevels: ['artist'] },
    ])
      expect(
        (await run.read(apiPath('tracks/browse-count', params)))?.outcome,
      ).toEqual({ kind: 'served' })
    for (const q of ['shoegaze', 'rock', 'drone'])
      expect(
        (await run.read(apiPath('tracks/facets', { q })))?.outcome,
        q,
      ).toEqual({ kind: 'served' })
    // TAGP-16: the device holds no tag presence. Suggestions without text
    // or with text that does not name the fields are served as before;
    // text naming them, and any filter or sort on them, go to the API.
    for (const q of [undefined, 'yes'])
      expect(
        (await run.read(apiPath('tracks/facets', { q })))?.outcome,
        q,
      ).toEqual({ kind: 'served' })
    for (const path of [
      apiPath('tracks/facets', { q: 'has tags' }),
      apiPath('tracks/facets', { q: 'has album tags no' }),
      apiPath('tracks/browse-page', {
        filters: [{ field: 'hasTags', value: 'Yes', mode: 'required' }],
      }),
      apiPath('tracks/browse-count', {
        filters: [{ field: 'hasArtistTags', value: 'No', mode: 'exclude' }],
      }),
      apiPath('tracks/browse-page', { sortBy: 'hasAlbumTags' }),
    ])
      expect((await run.read(path))?.outcome, path).toEqual({
        kind: 'fell-through',
        reason: 'unknown-field',
      })
    // Night Drive's listed entries in the library, from the stored members.
    const night = await run.read(
      apiPath('tracks/browse-page', { filters: [nightDrive], size: 50 }),
    )
    expect(night?.outcome).toEqual({ kind: 'served' })
    expect(
      z
        .object({ items: z.array(z.object({ id: z.string() })) })
        .parse(night?.data)
        .items.map((item) => item.id)
        .sort(),
    ).toEqual(['track-aurora', 'track-hum-a'])
    expectParity(run, 'Tracks')
  })

  it('Albums and Films', { timeout: 900_000 }, async () => {
    const run = new ParityRunner(currentStore())
    await runLibraryMatrix(run, routesOf('album'), {
      reduced: false,
      extraValues,
    })
    await runLibraryMatrix(run, routesOf('film'), {
      reduced: false,
      extraValues,
    })
    await mediaSpecifics(run, false)
    // Vault, archived, is the only album of Lumen, who has artist tags.
    // Text naming a tag presence field leaves the read to the API first.
    expect(
      (await run.read(apiPath('albums/facets', { includeArchived: 'true' })))
        ?.outcome,
    ).toEqual({ kind: 'fell-through', reason: 'archived-artist-tags' })
    expect(
      (
        await run.read(
          apiPath('albums/facets', { includeArchived: 'true', q: 'has' }),
        )
      )?.outcome,
    ).toEqual({ kind: 'fell-through', reason: 'unknown-field' })
    for (const path of [
      apiPath('albums/browse-count', {
        filters: [{ field: 'hasTags', value: 'No', mode: 'required' }],
      }),
      apiPath('films/browse-page', {
        filters: [{ field: 'hasTags', value: 'Yes' }],
      }),
      apiPath('films/facets', { q: 'has tags' }),
    ])
      expect((await run.read(path))?.outcome, path).toEqual({
        kind: 'fell-through',
        reason: 'unknown-field',
      })
    expect(
      (await run.read(apiPath('films/facets', { q: 'noir' })))?.outcome,
    ).toEqual({ kind: 'served' })
    expectParity(run, 'Albums and Films')
  })

  it('Artists and Playlists', { timeout: 900_000 }, async () => {
    const run = new ParityRunner(currentStore())
    await runLibraryMatrix(run, routesOf('artist'), {
      reduced: false,
      extraValues,
    })
    await artistSpecifics(run)
    await playlistMatrix(run, false)
    await libraryPlaylistListMatrix(run, false)
    const outcome = async (params: Params) =>
      (await run.read(apiPath('playlists/browse-page', params)))?.outcome
    const served = { kind: 'served' }
    // Night Drive in the Tracks directory.
    const directory = await run.read(
      apiPath('playlists/browse-page', { library: 'tracks', q: 'night' }),
    )
    expect(directory?.outcome).toEqual(served)
    expect(
      z
        .object({ items: z.array(z.object({ id: z.string() })) })
        .parse(directory?.data)
        .items.map((item) => item.id),
    ).toContain('library-playlist-night')
    // The playlists whose owner holds the text.
    const owner = await run.read(
      apiPath('playlists/browse-count', { owner: 'owner' }),
    )
    expect(owner?.outcome).toEqual(served)
    expect(owner?.data).toEqual({ totalCount: 3 })
    // Each smart view of Tracks is counted on the device, as a count range
    // shows it; Albums, Films and Mixes hold a view the device cannot count.
    // Every smart view of Tracks that parses is counted on the device as the
    // service counts it (queryBrowseCount): groups, limits and listening
    // rules included.
    expect(Object.fromEntries(await smartCounts(run, 'tracks'))).toEqual({
      'library-playlist-calm': expect.any(Number),
      'library-playlist-echelle': expect.any(Number),
      'library-playlist-grouped-heard': expect.any(Number),
      'library-playlist-in-night': 2,
      'library-playlist-key': expect.any(Number),
      'library-playlist-kite': expect.any(Number),
      'library-playlist-long': expect.any(Number),
      'library-playlist-not-gone': expect.any(Number),
      'library-playlist-nowhere': 0,
      'library-playlist-provider': expect.any(Number),
      'library-playlist-recent': expect.any(Number),
      'library-playlist-rock': expect.any(Number),
      'library-playlist-top': 3,
    })
    const counted = {
      columnRanges: { count: { min: 0 } },
      sortBy: 'count',
      types: ['smart'],
    }
    expect(await outcome({ ...counted, library: 'subscriptions' })).toEqual(
      served,
    )
    for (const library of ['films', 'mixes'])
      expect(await outcome({ ...counted, library })).toEqual({
        kind: 'fell-through',
        reason: 'smart-count',
      })
    // A text the fold settles in Tracks; a sentence it cannot in Films,
    // unless no smart row of Films passes the other filters.
    expect(
      await outcome({ library: 'tracks', savedViewText: 'ÉCHELLE' }),
    ).toEqual(served)
    expect(await outcome({ library: 'films', savedViewText: 'e' })).toEqual({
      kind: 'fell-through',
      reason: 'server-lower-case',
    })
    expect(
      await outcome({ library: 'films', savedViewText: 'e', q: 'kept' }),
    ).toEqual(served)
    // Dates in a zone the device reads, and in one it leaves to the API.
    const added = { columnRanges: { added: { min: '2026-01-15' } } }
    expect(
      await outcome({
        ...added,
        library: 'tracks',
        timeZone: 'America/Havana',
      }),
    ).toEqual(served)
    expect(
      await outcome({ ...added, library: 'tracks', timeZone: 'Etc/GMT+3' }),
    ).toEqual({ kind: 'fell-through', reason: 'time-zone' })
    expectParity(run, 'Artists and Playlists')
  })

  it(
    "folds text as the server's database does",
    { timeout: 300_000 },
    async () => {
      const { mapped, mappedLower, unmapped, unmappedLower } = foldLetters()
      const run = new ParityRunner(currentStore())
      const tracks = routesOf('track')
      const artists = routesOf('artist')
      const titles = [
        'ΟΔΟΣ ΣΑΣ',
        'οδοσ σασ',
        'οδος σας',
        'İNDIGO',
        'i̇ndigo',
        'indigo',
        `${mapped} Wave`,
        `${mappedLower} WAVE`,
        `${unmapped} Signal`,
        `${unmappedLower} signal`,
      ]
      const names = [
        'ΣΕΛΗΝΗΣ',
        'σεληνησ',
        'σεληνης',
        `${mapped} Ensemble`,
        `${mappedLower} ensemble`,
        `${unmapped} Trio`,
        `${unmappedLower} trio`,
      ]
      const tags = [
        'Βροχής',
        'ΒΡΟΧΗΣ',
        'βροχησ',
        `${mapped} Tag`,
        `${mappedLower} tag`,
        `${unmapped} Tag`,
        `${unmappedLower} tag`,
      ]
      for (const mode of [undefined, 'required', 'exclude']) {
        for (const value of titles)
          await run.query(tracks, {
            filters: [{ field: 'title', value, mode }],
          })
        for (const value of names) {
          await run.query(tracks, {
            filters: [{ field: 'artist', value, mode }],
          })
          await run.query(artists, {
            filters: [{ field: 'name', value, mode }],
          })
        }
        for (const value of tags) {
          for (const field of ['genre', 'trackTag', 'artistTag'])
            await run.query(tracks, { filters: [{ field, value, mode }] })
          await run.query(artists, {
            filters: [{ field: 'genre', value, mode }],
          })
        }
      }
      const words = [
        'ΣΑΣ',
        'σας',
        'σασ',
        'ΟΔΟΣ ΣΑΣ',
        'İNDIGO',
        'indigo',
        mapped,
        mappedLower,
        `${mapped} wave`,
        unmapped,
        unmappedLower,
        `${unmappedLower} signal`,
        'βροχής',
      ]
      for (const q of words) {
        await run.query(tracks, { q })
        await run.query(artists, { q })
        for (const routes of libraries)
          for (const limitPerField of [3, 50])
            await run.read(apiPath(routes.facets, { q, limitPerField }))
      }
      for (const [routes, sorts] of [
        [tracks, ['title', 'artist', 'genre']],
        [artists, ['name', 'genre']],
      ] as const)
        for (const sortBy of sorts)
          for (const direction of directions)
            await run.pages(routes.page, { sortBy, direction }, 5)

      const outcome = async (path: string) => (await run.read(path))?.outcome
      // The reviewer's case: the engine lower-cases the letter, the database
      // does not, and both sides find nothing.
      for (const path of [
        apiPath('tracks/browse-count', {
          filters: [{ field: 'title', value: `${unmappedLower} signal` }],
        }),
        apiPath('tracks/browse-count', { q: unmappedLower }),
        apiPath('tracks/browse-count', { q: mappedLower }),
        apiPath('tracks/facets', { q: mapped }),
        apiPath('tracks/facets', { q: 'σας' }),
        apiPath('artists/facets', { q: 'σεληνησ' }),
      ])
        expect(await outcome(path), path).toEqual({ kind: 'served' })
      // Unsettled text may name a Tracks tag presence field, which goes first.
      expect(await outcome(apiPath('tracks/facets', { q: 'ΣΑΣ' }))).toEqual({
        kind: 'fell-through',
        reason: 'unknown-field',
      })
      for (const path of [
        apiPath('artists/facets', { q: 'ΣΑΣ' }),
        apiPath('artists/browse-count', {
          filters: [{ field: 'genre', value: 'ΒΡΟΧΗΣ' }],
        }),
      ])
        expect(await outcome(path), path).toEqual({
          kind: 'fell-through',
          reason: 'server-lower-case',
        })
      expectParity(run, 'fold')
    },
  )

  it('leaves text the API rejects to it', { timeout: 300_000 }, async () => {
    const run = new ParityRunner(currentStore())
    const tracks = routesOf('track')
    const histogram = { kind: 'rolling', amount: 1, unit: 'years' }
    const controls = [0, 1, 8, 9, 10, 13, 27, 31, 127].map((code) =>
      String.fromCharCode(code),
    )
    for (const control of [...controls, '\ud800', '\udc00x']) {
      const text = `hum${control}`
      const filters = [{ field: 'title', value: text }]
      for (const routes of libraries) {
        await run.query(routes, { q: text })
        await run.read(apiPath(routes.facets, { q: text }))
      }
      await run.query(tracks, { filters })
      await run.query(routesOf('artist'), {
        filters: [{ field: 'name', value: text }],
      })
      await run.query(routesOf('album'), { tag: text })
      await run.read(
        apiPath('tracks/listening-histogram', { filters, period: histogram }),
      )
      await run.read(apiPath('tracks/positions', { filters, positions: '0,1' }))
      await run.read(apiPath('tracks/track-hum-a/recordings', { q: text }))
      for (const params of [{ q: text }, { name: text }]) {
        await run.read(apiPath('playlists/browse-page', params))
        await run.read(apiPath('playlists/browse-count', params))
      }
    }
    // PostgreSQL text cannot hold U+0000: the API rejects such text where it
    // reaches the database and answers where the service compares it in
    // TypeScript. The device leaves both to the API.
    const nul = apiPath('tracks/browse-count', { q: 'hum\u0000' })
    expect((await apiRequest(nul)).status).not.toBe(200)
    expect((await run.read(nul))?.outcome).toEqual({
      kind: 'fell-through',
      reason: 'nul-text',
    })
    const comparedInTypeScript = [
      apiPath('tracks/browse-page', {
        filters: [{ field: 'source', value: 'Last.fm\u0000' }],
      }),
      apiPath('tracks/browse-count', {
        filters: [{ field: 'source', value: 'x\u0000', mode: 'exclude' }],
      }),
      apiPath('albums/browse-page', {
        filters: [{ field: 'edition', value: 'Edition\u0000' }],
      }),
    ]
    for (const filter of [
      { field: 'musicalKey', value: '8A\u0000' },
      { field: 'musicalKey', value: '8A\u0000', mode: 'exclude' },
      { field: 'hasTrackTags', value: 'Yes\u0000' },
      { field: 'hasTrackTags', value: 'No\u0000', mode: 'required' },
    ])
      comparedInTypeScript.push(
        apiPath('tracks/browse-page', { filters: [filter] }),
        apiPath('tracks/browse-count', { filters: [filter] }),
      )
    for (const path of comparedInTypeScript)
      expect((await run.read(path))?.outcome, path).toEqual({
        kind: 'fell-through',
        reason: 'nul-text',
      })
    expect(
      (await apiRequest(comparedInTypeScript[0] ?? nul)).status,
      'the API answers a source filter holding U+0000',
    ).toBe(200)
    // A malformed escape maps no read, whatever the API answers.
    for (const path of [
      '/api/v1/tracks/browse-page?q=%E0%A4%A',
      '/api/v1/tracks/browse-count?q=%ED%A0%80',
      '/api/v1/albums/facets?q=%C3',
    ])
      expect((await run.read(path))?.outcome.kind, path).toBe('unresolved')
    expectParity(run, 'rejected text')
  })

  it('facets from the stored vocabularies', { timeout: 300_000 }, async () => {
    const {
      refreshAlbumFacetVocabularyForMaintenance,
      refreshTrackFacetVocabularyForMaintenance,
    } = await import('@/services/browse')
    await refreshTrackFacetVocabularyForMaintenance()
    await refreshAlbumFacetVocabularyForMaintenance()
    const run = new ParityRunner(currentStore())
    for (const routes of libraries)
      for (const q of [undefined, 'a', 'pop', 'dream pop'])
        for (const limitPerField of [1, 25])
          for (const tagLevels of routes.tagLevels ? tagLocations : [undefined])
            await run.read(
              apiPath(routes.facets, { q, limitPerField, tagLevels }),
            )
    expectParity(run, 'stored facet vocabularies')
  })

  it('leaves a field the store has not synced to the API', async () => {
    const { resolveLibraryRead } = await import('@repo/library-source')
    fixture.lateField = true
    try {
      for (const path of [
        apiPath('albums/browse-page', {
          filters: [{ field: 'fixtureLate', value: 'x' }],
        }),
        apiPath('films/browse-count', { sortBy: 'fixtureLate' }),
      ]) {
        const read = resolveLibraryRead(path)
        if (read === undefined) throw new Error(`${path} maps no read`)
        const result = await readDevice(currentStore().source, read)
        // The device judges a query by the field list it synced, which
        // does not have the field yet: as the API would reject it there.
        expect(result, path).toEqual({ served: false, reason: 'invalid-query' })
        expect((await apiRequest(path)).status, path).toBe(200)
      }
    } finally {
      fixture.lateField = false
    }
  })

  it(
    'still holds after edits and a sync of the changes',
    { timeout: 900_000 },
    async () => {
      const edited = await applyEdits()
      await renderMarks()
      const synced = await syncParityStore(currentStore())
      expect(synced).toMatchObject({ status: 'synced', refilled: false })
      const run = new ParityRunner(currentStore())
      await run.refreshFacts()
      for (const routes of libraries)
        await runLibraryMatrix(run, routes, { reduced: true, extraValues })
      // Items deleted, merged away or removed from the library by the edits.
      await runItemMatrix(run, [
        ...missingItems,
        { entity: 'track', id: 'track-hum-b' },
        { entity: 'track', id: 'track-liked' },
        { entity: 'film', id: 'film-moth' },
        { entity: 'artist', id: 'artist-cedar' },
        { entity: 'library_playlist', id: edited.deleted },
        { entity: 'library_playlist', id: 'library-playlist-rejected' },
      ])
      await trackSpecifics(run, true)
      await mediaSpecifics(run, true)
      await playlistMatrix(run, true)
      await libraryPlaylistListMatrix(run, true)
      // The playlist made, renamed and edited, and the one made and deleted.
      const tracks = routesOf('track')
      for (const value of [edited.playlist, edited.deleted])
        for (const mode of [undefined, 'required', 'exclude'])
          await run.query(tracks, {
            filters: [{ field: LIBRARY_PLAYLIST_FILTER_FIELD, value, mode }],
          })
      expect(
        await trackIds(run, {
          filters: [
            { field: LIBRARY_PLAYLIST_FILTER_FIELD, value: edited.playlist },
          ],
        }),
      ).toEqual(
        expect.arrayContaining([
          'track-drift-a',
          'track-hum-a',
          'track-glitch',
        ]),
      )
      for (const itemId of ['track-glitch', 'track-hum-a', 'track-echelle'])
        await run.read(
          apiPath('library-playlists', { library: 'tracks', itemId }),
        )
      for (const params of [
        { q: 'edit' },
        { ids: [edited.playlist, edited.deleted] },
        { savedViewText: 'version' },
      ])
        await directoryRead(run, { ...params, library: 'tracks' })
      // The changed and deleted views leave Albums and Films countable:
      // archived and edition toggles, listening rules and a limit.
      expect(Object.fromEntries(await smartCounts(run, 'albums'))).toEqual({
        'library-playlist-album-heard': expect.any(Number),
        'library-playlist-albums-everywhere': expect.any(Number),
        'library-playlist-ambient-albums': expect.any(Number),
        'library-playlist-archive': expect.any(Number),
        'library-playlist-in-shelf': 1,
        'library-playlist-orbit-albums': expect.any(Number),
      })
      expect([...(await smartCounts(run, 'films')).keys()].sort()).toEqual([
        'library-playlist-films-kept',
        'library-playlist-greek',
      ])
      for (const period of listeningPeriods.slice(0, 4))
        await run.read(apiPath('artists/listening-histogram', { period }))
      // Only Liked One, now outside the library, holds Dream Pop from
      // Sonovault: Orbit Song, with tags of its own, no longer inherits it
      // from its album at Auto.
      const dreamPop = [{ field: 'genre', value: 'Dream Pop' }]
      expect(await trackIds(run, { filters: dreamPop })).not.toContain(
        'track-orbit-a',
      )
      expect(
        await trackIds(run, { filters: dreamPop, tagLevels: ['album'] }),
      ).toContain('track-orbit-a')
      for (const q of [undefined, 'dream', 'shoegaze'])
        expect(
          (await run.read(apiPath('tracks/facets', { q })))?.outcome,
          q,
        ).toEqual({ kind: 'served' })
      // Lumen is now on Ridge too, so no archived album holds an artist
      // that no listed album credits: Album facets with archived albums
      // are served.
      for (const tagLevels of [undefined, ['album'], ['artist']])
        expect(
          (
            await run.read(
              apiPath('albums/facets', { includeArchived: 'true', tagLevels }),
            )
          )?.outcome,
        ).toEqual({ kind: 'served' })
      expectParity(run, 'after edits')
    },
  )
})

const CountedPageSchema = z.object({
  items: z.array(z.object({ id: z.string(), itemCount: z.number() })),
})

/**
 * The live count of each smart playlist of a library that has one, from
 * the directory with a count range, which the device must serve.
 */
async function smartCounts(run: ParityRunner, library: string) {
  const result = await run.read(
    apiPath('playlists/browse-page', {
      library,
      types: ['smart'],
      sortBy: 'count',
      columnRanges: { count: { min: 0 } },
    }),
  )
  expect(result?.outcome, library).toEqual({ kind: 'served' })
  return new Map(
    CountedPageSchema.parse(result?.data).items.map((item) => [
      item.id,
      item.itemCount,
    ]),
  )
}

/** The IDs of the first 50 tracks of a Browse query, read through the runner. */
async function trackIds(run: ParityRunner, params: Params) {
  const result = await run.read(
    apiPath('tracks/browse-page', { ...params, size: 50 }),
  )
  return z
    .object({ items: z.array(z.object({ id: z.string() })) })
    .parse(result?.data)
    .items.map((item) => item.id)
}

async function apiFieldKeys(route: string): Promise<unknown> {
  const response = await apiRequest(apiPath(route))
  return z.object({ data: z.unknown() }).parse(await response.json()).data
}

const query = (statement: string, values: unknown[] = []) =>
  parityPool.query(statement, values).then(() => undefined)

const CreatedPlaylistSchema = z.object({
  playlist: z.object({ id: z.string() }),
})

/** Creates a library playlist through the route and returns its ID. */
async function createLibraryPlaylist(body: JsonValue) {
  return CreatedPlaylistSchema.parse(
    await apiSend('POST', '/api/v1/library-playlists', body),
  ).playlist.id
}

/**
 * The edits of device-feed-end-to-end.integration.ts, through the services
 * and routes. Returns the library playlist made and edited, and the one
 * made and deleted.
 */
async function applyEdits() {
  // A title edit, of a track and of an album.
  await query(
    "update media_item set title = 'Bright Water (Remaster)' where id = 'track-bright'",
  )
  await apiSend('PATCH', '/api/v1/albums/album-quiet', {
    title: 'Quiet Fields Revisited',
  })
  // A tag rename and re-parent.
  await query("update tag set name = 'Ambient Works' where id = 'tag-ambient'")
  await apiSend('POST', '/api/v1/tags/parents', {
    mediaType: 'album',
    tagIds: ['tag-synth'],
    parentIds: ['tag-electronic'],
    mode: 'replace',
  })
  await apiSend('POST', '/api/v1/tracks/track-cold/tags', { tagId: 'tag-pop' })
  // An artist merge.
  await apiSend('POST', '/api/v1/library-changes/artist-merges', {
    artistIds: ['artist-cedar', 'artist-aster'],
    targetId: 'artist-aster',
    follow: false,
    reviewed: true,
  })
  // An artist of an archived album only is credited on a listed album.
  await query(`insert into media_credit (media_item_id, artist_id, role, billing_order)
    values ('album-ridge', 'artist-lumen', 'artist', 1)`)
  // A playlist change.
  await query(`insert into playlist_item (playlist_id, media_item_id, position)
    values ('playlist-morning', 'track-echo', 9)`)
  await query(
    "update playlist set name = 'Early Mix' where id = 'playlist-morning'",
  )
  // New scrobbles, recounted as a sync does.
  await query(`insert into lastfm_scrobble (id, username, listened_at, artist_name, track_name, artist_key, track_key, album_media_item_id)
    values ('scrobble-edit-1', 'fixture-listener', '2026-03-30 00:00:00', 'Kite', 'Drift', 'kite', 'drift', 'album-ridge'),
      ('scrobble-edit-2', 'fixture-listener', '2026-03-31 11:59:59', 'Aster Vale', 'Aurora', 'aster vale', 'aurora', null)`)
  const { refreshTrackLinks } = await import('@/services/track-links')
  await refreshTrackLinks('fixture-listener', 'sync')
  // An archive and a delete.
  await query(`update media_item set metadata = metadata || '{"legacyHidden": "true"}'
    where id in ('film-lagoon', 'track-orbit-b')`)
  await query(`begin;
    delete from track where track_media_item_id = 'track-hum-b';
    delete from media_item where id in ('track-hum-b', 'film-moth');
    commit`)
  // A track leaves the library and gains a Sonovault tag.
  await query(
    "update media_item set in_library = false where id = 'track-liked'",
  )
  await query(`insert into track_tag (media_item_id, tag_id, owner, sonovault, verified)
    values ('track-liked', 'tag-dream', null, true, true)`)
  // Library playlists (PL-11, PL-14, PL-15): one made with entries, renamed,
  // given more with a repeat and the repeat removed; one made and deleted;
  // an entry added to Night Drive; smart views changed and one deleted.
  const playlists = '/api/v1/library-playlists'
  const playlist = await createLibraryPlaylist({
    type: 'playlist',
    library: 'tracks',
    name: 'Edit Mix',
    selection: { ids: ['track-drift-a', 'track-hum-a'] },
  })
  await apiSend('PATCH', `${playlists}/${playlist}`, { name: 'edit MIX two' })
  await apiSend('POST', `${playlists}/${playlist}/entries`, {
    selection: { ids: ['track-hum-a', 'track-glitch'] },
    duplicates: 'again',
  })
  await apiSend('POST', `${playlists}/${playlist}/entries/remove`, {
    repeats: true,
  })
  const deleted = await createLibraryPlaylist({
    type: 'smart',
    library: 'tracks',
    name: 'Brief View',
    view: { q: 'hum' },
  })
  await apiSend('DELETE', `${playlists}/${deleted}`)
  await apiSend('POST', `${playlists}/library-playlist-night/entries`, {
    selection: { ids: ['track-istanbul'] },
    duplicates: 'skip',
  })
  await apiSend('PATCH', `${playlists}/library-playlist-calm`, {
    view: { q: 'drift', groupRecordings: 'true' },
  })
  await apiSend('PATCH', `${playlists}/library-playlist-albums-everywhere`, {
    view: { q: 'o', editions: 'false' },
  })
  await apiSend('DELETE', `${playlists}/library-playlist-rejected`)
  return { playlist, deleted }
}
