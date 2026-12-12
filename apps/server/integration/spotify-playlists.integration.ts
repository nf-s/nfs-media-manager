import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { eq } from 'drizzle-orm'
import { z } from 'zod'
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest'
import { AlbumQuerySchema } from '@repo/schemas/media'
import { LIBRARY_JOB_PROVIDER } from '@repo/schemas/job'
import { SPOTIFY_LISTING_TASK } from '@repo/schemas/soundcharts'
import {
  PlaylistDetailQuerySchema,
  PlaylistBrowseQuerySchema,
  PlaylistBrowseSortSchema,
  PlaylistEntrySortSchema,
  SPOTIFY_PLAYLIST_ADD_ALBUM_TASK,
  SPOTIFY_PLAYLIST_IMPORT_TASK,
  SPOTIFY_PLAYLIST_ITEM_LIMIT,
  SPOTIFY_PLAYLIST_RECONCILIATION_TASK,
  TrackQuerySchema,
} from '@repo/schemas/tracks'
import { env } from '@/env'
import { replaceAlbumTracks } from '@/services/album-library-tracks'
import * as schema from '@/schemas/db'
import { spotifyPlugin } from '@/plugins/builtin/spotify'
import { lastfmPlugin } from '@/plugins/builtin/lastfm'
import { albumNameKey } from '@/lib/album-import-candidates'
import { createStableId } from '@/lib/media-utils'
import { normalizeSpotifyAlbum } from '@/lib/spotify-api'
import type { JsonValue } from '@repo/media-plugin-sdk'
import * as catalogue from '@/services/album-catalogue'
import {
  dismissCoreMatch,
  readMusicBrainzCoreStates,
  type MusicBrainzCoreScope,
} from '@/services/musicbrainz-core-state'

const database = `spotify_playlists_${randomUUID().replaceAll('-', '')}`
const connection = {
  host: env.DATABASE_HOST,
  port: env.DATABASE_PORT,
  user: env.DATABASE_USER,
  password: env.DATABASE_PASSWORD,
}
const admin = new pg.Client({ ...connection, database: env.DATABASE_NAME })
const pool = new pg.Pool({ ...connection, database })
const logQuery = vi.fn<(query: string, params: unknown[]) => void>()
const databaseClient = drizzle(pool, { schema, logger: { logQuery } })
const request = vi.fn<typeof fetch>()
const account = vi.hoisted(() => ({ playlistChanges: true }))
// The job each Spotify operation stores its responses on.
const operations = vi.hoisted(() => ({
  jobIds: new Array<string | undefined>(),
}))
vi.mock('@/lib/db', () => ({
  get db() {
    return databaseClient
  },
}))
vi.mock('@/env', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/env')>()
  return { ...original, env: { ...original.env, SCRAPING_ENABLED: true } }
})
vi.mock('@/plugins/registry', async (importOriginal) => {
  const { getScrapePlugin } =
    await importOriginal<typeof import('@/plugins/registry')>()
  return {
    getScrapePlugin: async (id: string) =>
      id === 'spotify'
        ? spotifyPlugin
        : id === 'lastfm'
          ? lastfmPlugin
          : id === LIBRARY_JOB_PROVIDER
            ? getScrapePlugin(id)
            : null,
    listLoadedScrapePlugins: async () => [],
  }
})
vi.mock('@/lib/provider-secrets', () => ({
  resolveProviderSecrets: () => ({
    apiKey: 'fixture-key',
    username: 'Fixture-Listener',
  }),
}))
// The account connection and the request gate have their own tests; this
// suite reads Spotify through the mocked fetch without request spacing.
vi.mock('@/services/spotify-oauth', () => ({
  getSpotifyAccountStatus: async () => ({
    configured: true,
    connected: true,
    playlists: true,
    playlistChanges: account.playlistChanges,
  }),
  spotifyPlaylistToken: async () => 'fixture-token',
  spotifyPlaylistChangeToken: async () => 'fixture-change-token',
  spotifyOperation: async (
    execute: (send: typeof fetch) => Promise<unknown>,
    jobId?: string,
  ) => {
    operations.jobIds.push(jobId)
    return execute((input, init) => request(input, init))
  },
}))
import {
  getSpotifyPlaylistImports,
  queuePublicSpotifyPlaylistImport,
  queueSpotifyPlaylistImports,
} from '@/services/spotify-playlists'
import { listCloudQueuedJobIds } from '@/services/cloud-job-store'
import { listPlaylistJobIds } from '@/services/device-rows/playlists'
import { playlistGroupKey } from '@/services/spotify-playlist-state'
import {
  choosePlaylistProvider,
  publicPlaylistSource,
} from '@/services/public-playlist-source'
import { ensurePublicSpotifyPlaylist } from '@/services/public-spotify-playlist-catalog'
import { stageSpotifyListingPage } from '@/services/public-spotify-worker'
import {
  getSpotifyPlaylists,
  queueSpotifyPlaylistListing,
} from '@/services/spotify-playlist-listing'
import {
  checkSpotifyPlaylistAlbum,
  listSpotifyPlaylistAdditions,
  queueSpotifyPlaylistAddition,
  storedSpotifyOccurrences,
} from '@/services/spotify-playlist-additions'
import { queueDueSpotifyPlaylistSyncs } from '@/services/spotify-playlist-sync'
import {
  addPendingAdditions,
  cancelPendingAddition,
  listPendingAdditions,
  undoPendingAddition,
} from '@/services/spotify-playlist-pending-additions'
import {
  bulkCancelJobs,
  getJob,
  processQueuedJobById,
  processQueuedJobs,
  retryJob,
} from '@/services/jobs'
import {
  getPlaylistDetail,
  getTrackDetail,
  listTrackFilterOptions,
  listTracks,
  removeImportedPlaylist,
  updatePlaylistSyncSchedule,
} from '@/services/tracks'
import {
  countPlaylists,
  listPlaylistBrowsePage,
  listPlaylists,
  updatePlaylistPresentation,
} from '@/services/playlist-directory'
import { getAlbumPlaylists } from '@/services/album-playlists'
import {
  getAlbumDetail,
  listAlbumFilterOptions,
  listAlbums,
} from '@/services/media'
import { relinkLastfmScrobbles } from '@/services/lastfm-scrobbles'
import { mergeLastfmTrack } from '@/services/track-merges'
import { SPOTIFY_PLAYLIST_ADD_TRACK_TASK } from '@repo/schemas/track-playlist-additions'
import {
  checkSpotifyTrackPlaylistAddition,
  listSpotifyTrackPlaylistAdditions,
  queueSpotifyTrackPlaylistAddition,
} from '@/services/spotify-track-playlist-additions'

const USER_ID = 'playlist-user'
const listener = 'fixture-listener'
const spotifyId = (name: string) => name.padEnd(22, '0')
const OWNED = spotifyId('owned')
const SHARED = spotifyId('shared')
const FOLLOWED = spotifyId('followed')
const ALBUM = spotifyId('album')
const ADDED_ALBUM = spotifyId('addedalbum')
// The ID every writer derives for this artist name.
const ARTIST_ID = createStableId('artist', 'the examples')

type Entry = Record<string, unknown>
const track = (
  name: string,
  options: {
    title?: string
    artists?: string[]
    album?: string
    albumId?: string
    addedAt?: string
  } = {},
): Entry => ({
  added_at: options.addedAt ?? '2024-03-01T10:00:00Z',
  item: {
    type: 'track',
    id: spotifyId(name),
    name: options.title ?? name,
    duration_ms: 200400,
    artists: (options.artists ?? ['The Examples']).map((artist) => ({
      name: artist,
    })),
    album: {
      id: options.albumId ?? spotifyId(`${name}album`),
      name: options.album ?? `${name} single`,
      images: [{ url: 'https://i.scdn.co/image/example' }],
      release_date: '2020-05-01',
    },
    external_ids: { isrc: 'aa-bb1-20-00001' },
  },
})

let playlists: Array<Record<string, unknown>> = []
let entries: Record<string, Entry[]> = {}
let liked: Entry[] = []
let reportedTotal: number | null = null
// Spotify's album track lists, and the tracks it can add to a playlist.
let albumTracks: Record<string, Entry[]> = {}
let catalog = new Map<string, Entry>()
// Answers an addition request: `applied` adds the tracks before the status.
let additionFailure: (call: number) => {
  status: number
  applied: boolean
} = () => ({
  status: 201,
  applied: true,
})

function page(items: Entry[], url: URL) {
  const offset = Number(url.searchParams.get('offset'))
  const limit = Number(url.searchParams.get('limit'))
  const slice = items.slice(offset, offset + limit)
  return Response.json({
    items: slice,
    total: reportedTotal ?? items.length,
    offset,
    next: offset + slice.length < items.length ? 'next' : null,
  })
}

const requestedPaths = () =>
  request.mock.calls.map(([input]) => new URL(String(input)).pathname)

/** The track URIs sent in each addition request, in order. */
const addedUris = () =>
  request.mock.calls.flatMap(([, init]) =>
    init?.method === 'POST'
      ? [
          z
            .object({ uris: z.array(z.string()) })
            .parse(JSON.parse(String(init.body))).uris,
        ]
      : [],
  )

const playlistJson = (id: string) => {
  const item = playlists.find((playlist) => playlist.id === id)
  if (!item) return null
  const owner = z.object({ id: z.string() }).parse(item.owner)
  const readable = owner.id === 'owner' || item.collaborative === true
  return Response.json({
    ...item,
    tracks: undefined,
    items: readable ? { total: entries[id]?.length ?? 0 } : undefined,
  })
}

function albumTrack(id: string, title: string, number: number): Entry {
  const entry = {
    id,
    name: title,
    disc_number: 1,
    track_number: number,
    duration_ms: 180000,
    artists: [{ name: 'The Examples' }],
  }
  catalog.set(id, {
    added_at: '2025-02-01T00:00:00Z',
    item: {
      ...entry,
      type: 'track',
      album: { id: ADDED_ALBUM, name: 'Added Album' },
    },
  })
  return entry
}

async function addAlbum(
  id: string,
  title: string,
  options: {
    spotifyAlbumId?: string
    tracks?: string[]
    trackIds?: string[]
    tag?: string
    artistId?: string
  } = {},
) {
  await databaseClient
    .insert(schema.mediaItem)
    .values({ id, slug: id, title, mediaType: 'album' })
  await databaseClient.insert(schema.album).values({ mediaItemId: id })
  const artistId = options.artistId ?? ARTIST_ID
  await databaseClient
    .insert(schema.artist)
    .values({ id: artistId, name: 'The Examples' })
    .onConflictDoNothing()
  await databaseClient.insert(schema.mediaCredit).values({
    mediaItemId: id,
    artistId,
    role: 'artist',
  })
  if (options.spotifyAlbumId)
    await databaseClient.insert(schema.providerReference).values({
      id: randomUUID(),
      mediaItemId: id,
      provider: 'spotify',
      referenceType: 'album',
      externalId: options.spotifyAlbumId,
    })
  await databaseClient.transaction((tx) =>
    replaceAlbumTracks(
      tx,
      id,
      (options.tracks ?? []).map((title, index) => ({
        title,
        position: index + 1,
        externalId: options.trackIds?.[index],
      })),
    ),
  )
  if (options.tag) {
    await databaseClient
      .insert(schema.tag)
      .values({ id: `tag-${id}`, mediaType: 'album', name: options.tag })
    await databaseClient
      .insert(schema.mediaItemTag)
      .values({ mediaItemId: id, tagId: `tag-${id}` })
  }
}

async function addScrobbles(artistName: string, trackName: string, count = 1) {
  await databaseClient.insert(schema.lastfmScrobble).values(
    Array.from({ length: count }, (_, index) => ({
      id: randomUUID(),
      username: listener,
      listenedAt: new Date(Date.UTC(2025, 0, 1 + index, 12)),
      artistName,
      trackName,
      artistKey: albumNameKey(artistName),
      trackKey: albumNameKey(trackName),
    })),
  )
}

async function listAll() {
  await queueSpotifyPlaylistListing(USER_ID)
  await processQueuedJobs()
  return getSpotifyPlaylists(USER_ID)
}

/** Lists the account's playlists, then imports the chosen ones. */
async function importAll(
  input: Parameters<typeof queueSpotifyPlaylistImports>[0],
) {
  await listAll()
  const result = await queueSpotifyPlaylistImports(input, USER_ID)
  await processQueuedJobs()
  return result
}

const chosen = (id: string, name: string) => ({ spotifyId: id, name })
const DAY = 24 * 60 * 60 * 1000
const detailQuery = (input: Record<string, unknown> = {}) =>
  PlaylistDetailQuerySchema.parse(input)

async function playlistId(name: string) {
  const found = (await listPlaylists()).find((item) => item.name === name)
  if (!found) throw new Error(`Missing playlist ${name}`)
  return found.id
}

const tasks = async (task: string) =>
  (await databaseClient.select().from(schema.scrapeJob)).filter(
    (row) => row.options.task === task,
  )

const entryIds = (list: Entry[]) =>
  list.flatMap((entry) => {
    const parsed = z
      .object({ item: z.object({ id: z.string() }) })
      .safeParse(entry)
    return parsed.success ? [parsed.data.item.id] : []
  })
const trackQuery = (input: Record<string, unknown> = {}) =>
  TrackQuerySchema.parse({ sortBy: 'title', direction: 'asc', ...input })
const required = (...names: string[]) =>
  JSON.stringify(
    names.map((value) => ({ field: 'playlist', value, mode: 'required' })),
  )
const titles = async (input: Record<string, unknown> = {}) =>
  (await listTracks(trackQuery(input))).items.map((item) => item.title)

let created = false
beforeAll(async () => {
  vi.stubGlobal('fetch', request)
  await admin.connect()
  await admin.query(`create database ${database}`)
  created = true
  await migrate(databaseClient, { migrationsFolder: './drizzle' })
  await databaseClient.insert(schema.user).values({
    id: USER_ID,
    name: 'Playlist owner',
    email: 'playlists@example.com',
  })
})
beforeEach(async () => {
  reportedTotal = null
  playlists = [
    {
      id: OWNED,
      name: 'Morning',
      snapshot_id: 'owned-1',
      owner: { id: 'owner', display_name: 'Owner' },
      items: { total: 3 },
      images: [{ url: 'https://i.scdn.co/image/morning' }],
    },
    {
      id: SHARED,
      name: 'Shared',
      snapshot_id: 'shared-1',
      collaborative: true,
      owner: { id: 'friend', display_name: 'Friend' },
      tracks: { total: 2 },
    },
    {
      id: FOLLOWED,
      name: 'Editorial',
      snapshot_id: 'followed-1',
      owner: { id: 'editor', display_name: 'Editor' },
      items: { total: 100 },
    },
  ]
  entries = {
    [OWNED]: [
      track('opening', {
        title: 'Opening',
        album: 'Example Album',
        albumId: ALBUM,
        addedAt: '2024-03-01T10:00:00Z',
      }),
      track('drive', { title: 'Night Drive - Other Remix' }),
      track('closing', { title: 'Closing', album: 'Second Album (Deluxe)' }),
      { added_at: '2024-03-02T10:00:00Z', is_local: true, item: null },
      { added_at: '2024-03-02T10:00:00Z', item: { type: 'episode', id: 'e' } },
      track('opening', { title: 'Opening', addedAt: '2023-01-01T00:00:00Z' }),
    ],
    [SHARED]: [
      track('opening', {
        title: 'Opening',
        album: 'Example Album',
        albumId: ALBUM,
        addedAt: '2022-06-01T00:00:00Z',
      }),
      track('other', { title: 'Elsewhere', artists: ['Someone Else'] }),
    ],
  }
  liked = [
    {
      added_at: '2021-01-01T00:00:00Z',
      track: track('closing', { title: 'Closing' }).item,
    },
  ]
  albumTracks = {}
  catalog = new Map()
  account.playlistChanges = true
  additionFailure = () => ({ status: 201, applied: true })
  let additions = 0
  request.mockReset()
  request.mockImplementation(async (input, init) => {
    const url = new URL(String(input))
    const target = /^\/v1\/playlists\/([^/]+)$/.exec(url.pathname)?.[1]
    if (target) {
      const found = playlistJson(target)
      if (found) return found
    }
    const adding = /^\/v1\/playlists\/([^/]+)\/items$/.exec(url.pathname)?.[1]
    if (adding && init?.method === 'POST') {
      additions += 1
      const outcome = additionFailure(additions)
      if (outcome.applied) {
        const { uris } = z
          .object({ uris: z.array(z.string()).max(100) })
          .parse(JSON.parse(String(init.body)))
        for (const uri of uris) {
          const entry = catalog.get(uri.replace('spotify:track:', ''))
          if (!entry) throw new Error('Unknown track URI')
          entries[adding] = [...(entries[adding] ?? []), entry]
        }
        playlists = playlists.map((item) =>
          item.id === adding
            ? { ...item, snapshot_id: `${adding}-${additions}` }
            : item,
        )
      }
      return Response.json(
        { snapshot_id: `${adding}-${additions}` },
        { status: outcome.status },
      )
    }
    const album = /^\/v1\/albums\/([^/]+)\/tracks$/.exec(url.pathname)?.[1]
    const listedAlbum = album ? albumTracks[album] : undefined
    if (listedAlbum) return page(listedAlbum, url)
    if (url.pathname === '/v1/me') return Response.json({ id: 'owner' })
    if (url.pathname === '/v1/me/playlists')
      return Response.json({
        items: playlists,
        total: playlists.length,
        offset: 0,
        next: null,
      })
    if (url.pathname === '/v1/me/tracks') return page(liked, url)
    const playlistId = /^\/v1\/playlists\/([^/]+)\/items$/.exec(
      url.pathname,
    )?.[1]
    const listed = playlistId ? entries[playlistId] : undefined
    if (listed) return page(listed, url)
    throw new Error('Unexpected offline provider request')
  })
  await databaseClient.delete(schema.scrapeJob)
  await databaseClient.delete(schema.spotifyPlaylistListing)
  await databaseClient.delete(schema.lastfmScrobble)
  await databaseClient.delete(schema.playlist)
  await databaseClient.delete(schema.mediaItem)
  await databaseClient.delete(schema.artist)
  await databaseClient.delete(schema.tag)
  await databaseClient.delete(schema.providerRequestState)
  await databaseClient.delete(schema.providerRequestEvent)
  await databaseClient.delete(schema.providerSecret)
})
afterAll(async () => {
  await pool.end()
  if (created) await admin.query(`drop database ${database}`)
  await admin.end()
  vi.unstubAllGlobals()
})

describe('Spotify playlist imports', () => {
  it('reuses one corroborated recording and separates a known duration conflict', async () => {
    const title = 'Core playlist recording'
    const otherTitle = 'Different length recording'
    const artist = 'The Examples'
    const rows = new Map<string, JsonValue>()
    const recordings = [
      { index: 1, name: title, durationSec: 200 },
      { index: 2, name: otherTitle, durationSec: 256 },
    ]
    for (const { index, name, durationSec } of recordings) {
      const id = `core-playlist-${index}`
      const spotify = spotifyId(`coreplaylist${index}`)
      const tidal = `85000${index}`
      const recording = randomUUID()
      const candidates = {
        kind: 'identities',
        ids: [recording],
        truncated: false,
      }
      const isrc = 'AABB12000001'
      rows.set(`spotify-track:${spotify}`, candidates)
      const codes =
        index === 1
          ? [recording]
          : [
              recording,
              ...z
                .object({ ids: z.array(z.string()) })
                .parse(rows.get(`isrc:${isrc}`)).ids,
            ]
      rows.set(`isrc:${isrc}`, { ...candidates, ids: codes })
      rows.set(`recording:${recording}`, {
        kind: 'recording',
        id: recording,
        name,
        aliases: [],
        artists: [artist],
        durationMs: 200000,
        isrcs: [isrc],
        services: [
          { provider: 'spotify', id: spotify },
          { provider: 'tidal', id: tidal },
        ],
      })
      await databaseClient.insert(schema.mediaItem).values({
        id,
        slug: id,
        title: name,
        mediaType: 'track',
        sourceLabel: 'tidal',
        artworkUrl: 'https://example.test/original.jpg',
        inLibrary: false,
      })
      await databaseClient
        .insert(schema.libraryTrack)
        .values({ mediaItemId: id, durationSec })
      await databaseClient.insert(schema.providerReference).values({
        id: `core-playlist-ref-${index}`,
        mediaItemId: id,
        provider: 'tidal',
        referenceType: 'track',
        externalId: tidal,
      })
      await databaseClient.insert(schema.catalogObservation).values({
        id: `core-playlist-observation-${index}`,
        targetKind: 'track',
        targetId: id,
        mediaItemId: id,
        provider: 'tidal',
        operation: 'similar',
      })
    }
    const lookup = vi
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
                            revision: 'fixture-revision',
                            snapshotDate: '2026-11-28',
                            value,
                          },
                        ],
                      ]
                }),
              )
          : null,
      )
    try {
      liked = [
        track('coreplaylist1', { title }),
        track('coreplaylist2', { title: otherTitle }),
      ]
      await importAll({ playlists: [], likedSongs: true })
      const versions = () => databaseClient.query.libraryTrack.findMany()
      const first = (await versions()).find(
        (row) => row.spotifyTrackId === spotifyId('coreplaylist1'),
      )
      const second = (await versions()).find(
        (row) => row.spotifyTrackId === spotifyId('coreplaylist2'),
      )
      expect(first).toMatchObject({
        mediaItemId: 'core-playlist-1',
        durationSec: 200,
      })
      expect(second?.mediaItemId).not.toBe('core-playlist-2')
      expect(
        (await versions()).find((row) => row.mediaItemId === 'core-playlist-2')
          ?.spotifyTrackId,
      ).toBeNull()
      expect(
        (
          await readMusicBrainzCoreStates(databaseClient, {
            mediaItemIds: ['core-playlist-1'],
          })
        ).media.get('core-playlist-1')?.evidence.revision,
      ).toBe('fixture-revision')
      await importAll({ playlists: [], likedSongs: true })
      expect(
        await databaseClient.query.mediaItem.findFirst({
          where: eq(schema.mediaItem.id, 'core-playlist-1'),
        }),
      ).toMatchObject({
        inLibrary: true,
        sourceLabel: 'tidal',
        artworkUrl: 'https://example.test/original.jpg',
      })
      expect(
        await databaseClient.query.playlistItem.findFirst({
          where: eq(schema.playlistItem.mediaItemId, 'core-playlist-1'),
        }),
      ).toMatchObject({ position: 1 })
      const scope: MusicBrainzCoreScope = {
        kind: 'track',
        id: 'core-playlist-1',
      }
      const state = (
        await readMusicBrainzCoreStates(databaseClient, {
          mediaItemIds: [scope.id],
        })
      ).media.get(scope.id)
      if (!state) throw new Error('Expected the recording match to be retained')
      await databaseClient.transaction((tx) =>
        dismissCoreMatch(tx, scope, state.updatedAt),
      )
      expect(
        (await versions()).find((row) => row.mediaItemId === scope.id)
          ?.spotifyTrackId,
      ).toBeNull()
      await importAll({ playlists: [], likedSongs: true })
      expect(
        (await versions()).find(
          (row) => row.spotifyTrackId === spotifyId('coreplaylist1'),
        )?.mediaItemId,
      ).not.toBe(scope.id)
      expect(
        (
          await readMusicBrainzCoreStates(databaseClient, {
            mediaItemIds: [scope.id],
          })
        ).media.get(scope.id)?.status,
      ).toBe('dismissed')
    } finally {
      lookup.mockRestore()
    }
  })

  it.each(['tidal', 'spotify'])(
    'matches a typed album track from %s before insertion',
    async (provider) => {
      await addAlbum('core-tracklist-album', 'Catalogue Example')
      const id = 'core-tracklist-recording'
      const title = 'Core tracklist recording'
      const spotify = spotifyId('coretracklist')
      const tidal = '870000'
      const native = provider === 'spotify' ? spotify : tidal
      const storedProvider = provider === 'spotify' ? 'tidal' : 'spotify'
      const recording = randomUUID()
      const rows = new Map<string, JsonValue>([
        [
          `${provider}-track:${native}`,
          { kind: 'identities', ids: [recording], truncated: false },
        ],
        [
          `recording:${recording}`,
          {
            kind: 'recording',
            id: recording,
            name: title,
            aliases: [],
            artists: ['The Examples'],
            durationMs: 200000,
            isrcs: [],
            services: [
              { provider: 'spotify', id: spotify },
              { provider: 'tidal', id: tidal },
            ],
          },
        ],
      ])
      await databaseClient.insert(schema.mediaItem).values({
        id,
        slug: id,
        title,
        mediaType: 'track',
        sourceLabel: storedProvider,
      })
      await databaseClient.insert(schema.libraryTrack).values({
        mediaItemId: id,
        spotifyTrackId: storedProvider === 'spotify' ? spotify : null,
        durationSec: 200,
      })
      if (storedProvider === 'tidal') {
        await databaseClient.insert(schema.providerReference).values({
          id: 'core-tracklist-tidal-ref',
          mediaItemId: id,
          provider: 'tidal',
          referenceType: 'track',
          externalId: tidal,
        })
        await databaseClient.insert(schema.catalogObservation).values({
          id: 'core-tracklist-tidal-observation',
          targetKind: 'track',
          targetId: id,
          mediaItemId: id,
          provider: 'tidal',
          operation: 'similar',
        })
      }
      const lookup = vi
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
                              revision: 'fixture-revision',
                              snapshotDate: '2026-11-28',
                              value,
                            },
                          ],
                        ]
                  }),
                )
            : null,
        )
      try {
        const input = [
          {
            title,
            position: 1,
            externalId: native,
            durationSec: 200,
            artists: ['The Examples'],
          },
          {
            title: 'Opaque ID recording',
            position: 2,
            externalId: spotifyId('opaque'),
            durationSec: 199,
            artists: ['The Examples'],
          },
        ]
        const project = () =>
          databaseClient.transaction((tx) =>
            replaceAlbumTracks(
              tx,
              'core-tracklist-album',
              provider === 'tidal' ? input : input.slice(0, 1),
              { provider },
            ),
          )
        await project()
        await project()
        const positions = await databaseClient.query.track.findMany({
          where: eq(schema.track.albumMediaItemId, 'core-tracklist-album'),
          orderBy: schema.track.position,
        })
        expect(positions[0]).toMatchObject({
          trackMediaItemId: id,
          position: 1,
          externalId: native,
        })
        if (provider === 'tidal') {
          const opaque = positions[1]
          if (!opaque) throw new Error('Expected second album position')
          expect(opaque).toMatchObject({
            position: 2,
            externalId: spotifyId('opaque'),
          })
          expect(
            await databaseClient.query.libraryTrack.findFirst({
              where: eq(
                schema.libraryTrack.mediaItemId,
                opaque.trackMediaItemId,
              ),
            }),
          ).toMatchObject({ spotifyTrackId: null })
          const references =
            await databaseClient.query.providerReference.findMany({
              where: eq(schema.providerReference.mediaItemId, id),
            })
          expect(
            references.find(
              (ref) =>
                ref.provider === 'tidal' && ref.referenceType === 'track',
            ),
          ).toMatchObject({
            externalId: tidal,
            metadata: { inferredByCore: true },
          })
        }
        const core = (
          await readMusicBrainzCoreStates(databaseClient, {
            mediaItemIds: [id],
          })
        ).media.get(id)
        if (!core)
          throw new Error(
            'Expected independent Spotify recording to have Core evidence',
          )
        expect(core.evidence.matchedBy).toBe(`${provider}-track`)
        await databaseClient.transaction((tx) =>
          dismissCoreMatch(tx, { kind: 'track', id }, core.updatedAt),
        )
        expect(
          await databaseClient.query.libraryTrack.findFirst({
            where: eq(schema.libraryTrack.mediaItemId, id),
          }),
        ).toMatchObject({
          spotifyTrackId: storedProvider === 'spotify' ? spotify : null,
        })
        await project()
        const first = await databaseClient.query.track.findFirst({
          where: eq(schema.track.albumMediaItemId, 'core-tracklist-album'),
          orderBy: schema.track.position,
        })
        expect(first?.trackMediaItemId).not.toBe(id)
        expect(
          (
            await readMusicBrainzCoreStates(databaseClient, {
              mediaItemIds: [id],
            })
          ).media.get(id)?.status,
        ).toBe('dismissed')
      } finally {
        lookup.mockRestore()
      }
    },
  )

  it('uses native album-track artists while preserving imported track credits', async () => {
    liked = [track('imported', { artists: ['Imported Artist'] })]
    await importAll({ playlists: [], likedSongs: true })
    await addAlbum('track-credit-album', 'Track Credit Album')
    const normalized = normalizeSpotifyAlbum({
      id: ALBUM,
      name: 'Track Credit Album',
      artists: [{ name: 'The Examples' }],
      tracks: {
        offset: 0,
        next: null,
        total: 2,
        items: ['albumonly', 'imported'].map((id, index) => ({
          id: spotifyId(id),
          name: id,
          disc_number: 1,
          track_number: index + 1,
          duration_ms: 100000,
          artists: [
            { name: 'The Examples' },
            { name: 'Featured Artist', id: spotifyId('featured') },
          ],
        })),
      },
    }).normalized
    await databaseClient.transaction((tx) =>
      replaceAlbumTracks(tx, 'track-credit-album', normalized.tracks),
    )
    const rows = (await listTracks(trackQuery())).items
    const albumOnly = rows.find((row) => row.title === 'albumonly')
    if (!albumOnly) throw new Error('Expected an album track')
    expect(albumOnly.artists).toEqual(['The Examples', 'Featured Artist'])
    expect(
      await databaseClient
        .select({ id: schema.artist.catalogExternalId })
        .from(schema.mediaCredit)
        .innerJoin(
          schema.artist,
          eq(schema.artist.id, schema.mediaCredit.artistId),
        )
        .where(eq(schema.mediaCredit.mediaItemId, albumOnly.id))
        .orderBy(schema.mediaCredit.billingOrder),
    ).toEqual([{ id: null }, { id: spotifyId('featured') }])
    expect(rows.find((row) => row.title === 'imported')?.artists).toEqual([
      'Imported Artist',
    ])
    await databaseClient.transaction((tx) =>
      replaceAlbumTracks(
        tx,
        'track-credit-album',
        normalized.tracks.map((track) => ({ ...track, artists: [] })),
      ),
    )
    const refreshed = (await listTracks(trackQuery())).items
    expect(refreshed.find((row) => row.title === 'albumonly')?.artists).toEqual(
      ['The Examples', 'Featured Artist'],
    )
  })

  it('retains artist IDs with their import origin without replacing unrelated track metadata', async () => {
    const artistCredits = [{ id: spotifyId('artist'), name: 'The Examples' }]
    const entry = {
      added_at: '2024-03-01T10:00:00Z',
      item: {
        type: 'track',
        id: spotifyId('identity'),
        name: 'Identity Fixture',
        duration_ms: 120000,
        artists: artistCredits,
      },
    }
    liked = [entry]
    await importAll({ playlists: [], likedSongs: true })
    const [stored] = await databaseClient.select().from(schema.mediaItem)
    expect(stored?.metadata).toMatchObject({
      spotifyArtistCredits: artistCredits,
      spotifyArtistCreditsSource: {
        source: 'spotify-liked',
        jobId: expect.any(String),
        playlistId: expect.any(String),
        recordedAt: expect.any(String),
      },
    })
    await databaseClient
      .update(schema.mediaItem)
      .set({ metadata: { unrelated: 'keep' } })
      .where(eq(schema.mediaItem.id, stored?.id ?? ''))
    await importAll({ playlists: [], likedSongs: true })
    const [updated] = await databaseClient.select().from(schema.mediaItem)
    expect(updated?.metadata).toMatchObject({
      unrelated: 'keep',
      spotifyArtistCredits: artistCredits,
    })
    liked = [
      {
        ...entry,
        item: { ...entry.item, artists: [{ name: 'The Examples' }] },
      },
    ]
    await importAll({ playlists: [], likedSongs: true })
    const [withoutIds] = await databaseClient.select().from(schema.mediaItem)
    expect(withoutIds?.metadata).toEqual(updated?.metadata)
  })

  it('credits distinct Spotify artist IDs even when their names are identical', async () => {
    const firstId = spotifyId('firstartist')
    const secondId = spotifyId('secondartist')
    const entry = {
      added_at: '2024-03-01T10:00:00Z',
      item: {
        type: 'track',
        id: spotifyId('sharedbilling'),
        name: 'Shared billing',
        duration_ms: 120000,
        artists: [
          { name: 'Lead without ID' },
          { id: firstId, name: 'The Examples' },
          { id: secondId, name: 'The Examples' },
        ],
      },
    }
    liked = [entry]
    await importAll({ playlists: [], likedSongs: true })
    const credits = () =>
      databaseClient
        .select({
          spotifyId: schema.artist.catalogExternalId,
          name: schema.artist.name,
        })
        .from(schema.mediaCredit)
        .innerJoin(
          schema.artist,
          eq(schema.artist.id, schema.mediaCredit.artistId),
        )
        .orderBy(schema.mediaCredit.billingOrder)
    const expected = [
      { spotifyId: null, name: 'Lead without ID' },
      { spotifyId: firstId, name: 'The Examples' },
      { spotifyId: secondId, name: 'The Examples' },
    ]
    expect(await credits()).toEqual(expected)
    liked = [
      {
        ...entry,
        item: {
          ...entry.item,
          artists: entry.item.artists.map(({ name }) => ({ name })),
        },
      },
    ]
    await importAll({ playlists: [], likedSongs: true })
    expect(await credits()).toEqual(expected)
  })

  it('reuses confirmed Spotify search recordings without replacing their metadata', async () => {
    const linkedId = spotifyId('confirmedlisted')
    const detachedId = spotifyId('confirmeddetached')
    const localAlbumId = spotifyId('confirmedrelease')
    await addAlbum('confirmed-release', 'Local Release', {
      spotifyAlbumId: localAlbumId,
      tracks: ['Local Recording'],
      trackIds: [linkedId],
    })
    const [position] = await databaseClient.select().from(schema.track)
    if (!position) throw new Error('Expected a local album position')
    await databaseClient.insert(schema.mediaItem).values({
      id: 'detached-recording',
      slug: 'detached-recording',
      mediaType: 'track',
      title: 'Detached Recording',
    })
    await databaseClient.insert(schema.libraryTrack).values({
      mediaItemId: 'detached-recording',
      spotifyTrackId: detachedId,
    })
    const localArtwork = 'https://example.com/local-artwork.jpg'
    const candidateMetadata = (spotifyTrackId: string) => ({
      title: 'Reviewed Spotify recording',
      artists: ['Reviewed Artist'],
      spotifyTrackId,
    })
    for (const { id, spotifyTrackId, spotifyAlbumId } of [
      {
        id: position.trackMediaItemId,
        spotifyTrackId: linkedId,
        spotifyAlbumId: localAlbumId,
      },
      {
        id: 'detached-recording',
        spotifyTrackId: detachedId,
        spotifyAlbumId: null,
      },
    ]) {
      await databaseClient
        .update(schema.mediaItem)
        .set({
          artworkUrl: localArtwork,
          releaseDate: new Date('2021-03-04T00:00:00Z'),
          sourceLabel: 'spotify-search',
          metadata: {
            spotifyTrackSearch: candidateMetadata(spotifyTrackId),
            localNote: 'Keep this',
          },
        })
        .where(eq(schema.mediaItem.id, id))
      await databaseClient
        .update(schema.libraryTrack)
        .set({
          albumName: 'Recorded release name',
          spotifyAlbumId,
          durationSec: 190,
          isrc: 'AA-BB1-21-00002',
        })
        .where(eq(schema.libraryTrack.mediaItemId, id))
    }
    const artistCredits = [
      { id: spotifyId('providerartist'), name: 'Provider Artist' },
    ]
    const incomingTracks = [linkedId, detachedId].map((id) => ({
      added_at: '2024-06-01T10:00:00Z',
      item: {
        type: 'track',
        id,
        name: 'Playlist recording',
        duration_ms: 201000,
        artists: artistCredits,
        album: {
          id: spotifyId('providerrelease'),
          name: 'Playlist release',
          images: [{ url: 'https://i.scdn.co/image/playlist-artwork' }],
          release_date: '2022-05-01',
        },
        external_ids: { isrc: 'AA-BB1-22-00003' },
      },
    }))
    entries[OWNED] = incomingTracks
    liked = incomingTracks
    await importAll({
      playlists: [chosen(OWNED, 'Morning')],
      likedSongs: false,
    })
    await importAll({ playlists: [], likedSongs: true })

    const linked = await getTrackDetail(position.trackMediaItemId)
    expect(linked).toMatchObject({
      title: 'Local Recording',
      artists: ['The Examples'],
      artworkUrl: localArtwork,
      releaseDate: '2021-03-04T00:00:00.000Z',
      durationSec: 190,
      albumName: 'Recorded release name',
      album: { id: 'confirmed-release', title: 'Local Release' },
      albumLinkStrategy: 'album-track-list',
      spotifyTrackId: linkedId,
      spotifyMatch: 'spotify-search',
      isrc: 'AA-BB1-21-00002',
      playlists: [{ name: 'Liked Songs' }, { name: 'Morning' }],
      sources: expect.arrayContaining([
        'album',
        'spotify',
        'spotify-liked',
        'spotify-search',
      ]),
    })
    expect(
      await titles({ filters: required('Morning', 'Liked Songs') }),
    ).toEqual(['Detached Recording', 'Local Recording'])
    const [stored] = await databaseClient
      .select()
      .from(schema.mediaItem)
      .where(eq(schema.mediaItem.id, position.trackMediaItemId))
    expect(stored?.metadata).toMatchObject({
      localNote: 'Keep this',
      spotifyTrackSearch: candidateMetadata(linkedId),
      spotifyArtistCredits: artistCredits,
      spotifyArtistCreditsSource: {
        source: 'spotify-liked',
        jobId: expect.any(String),
      },
    })

    expect(await removeImportedPlaylist(await playlistId('Morning'))).toEqual({
      removedTracks: 0,
    })
    expect(
      await removeImportedPlaylist(await playlistId('Liked Songs')),
    ).toEqual({ removedTracks: 0 })
    expect(await getTrackDetail('detached-recording')).toMatchObject({
      sources: ['spotify-search'],
      spotifyTrackId: detachedId,
      spotifyMatch: 'spotify-search',
      playlists: [],
    })
    expect(await databaseClient.select().from(schema.track)).toEqual([position])
  })

  it('bounds playlist pages and applies directory filters and sorts before paging', async () => {
    await databaseClient.insert(schema.playlist).values(
      Array.from(
        { length: 105 },
        (_, index): typeof schema.playlist.$inferInsert => ({
          id: `playlist-fixture-${index}`,
          name: `Fixture playlist ${String(index).padStart(3, '0')}`,
          kind: 'playlist',
          source: index === 102 ? 'spotify-liked' : 'spotify',
          spotifyId:
            index === 102
              ? null
              : spotifyId(`fixture${String(index).padStart(3, '0')}`),
          ownerName: index === 100 ? 'Has Needle' : null,
          description: index === 101 ? 'Has Needle' : null,
          spotifyEditable: index !== 100,
          syncSchedule: index === 0 ? '3h' : index >= 103 ? '1h' : 'off',
          importedAt: new Date(Date.UTC(2024, 0, index + 1)),
        }),
      ),
    )
    await databaseClient.insert(schema.scrapeJob).values({
      id: 'failed-fixture-import',
      provider: 'spotify',
      status: 'failed',
      scope: {},
      options: {
        task: SPOTIFY_PLAYLIST_IMPORT_TASK,
        groupKey: `spotify:${spotifyId('fixture104')}`,
      },
    })
    expect(await listPlaylists()).toHaveLength(100)
    const secondPage = await listPlaylistBrowsePage(
      PlaylistBrowseQuerySchema.parse({ page: 2 }),
    )
    expect(secondPage).toMatchObject({ page: 2, size: 100, hasMore: false })
    expect(secondPage.items.map((item) => item.id)).toEqual(
      [100, 101, 102, 103, 104].map((id) => `playlist-fixture-${id}`),
    )
    const q = PlaylistBrowseQuerySchema.parse({
      q: ' NEEDLE ',
      size: 1,
      page: 2,
    })
    expect(await countPlaylists(q)).toEqual({ totalCount: 2 })
    expect((await listPlaylistBrowsePage(q)).items[0]?.id).toBe(
      'playlist-fixture-101',
    )
    expect(
      await countPlaylists(PlaylistBrowseQuerySchema.parse({ q: '%' })),
    ).toEqual({ totalCount: 0 })
    const pick = PlaylistBrowseQuerySchema.parse({
      name: 'playlist 10',
      acceptsAdditions: 'true',
      ids: [
        'playlist-fixture-100',
        'playlist-fixture-101',
        'playlist-fixture-102',
      ],
    })
    expect(await countPlaylists(pick)).toEqual({ totalCount: 1 })
    expect((await listPlaylistBrowsePage(pick)).items[0]?.id).toBe(
      'playlist-fixture-101',
    )

    for (const sortBy of PlaylistBrowseSortSchema.options) {
      const result = await listPlaylistBrowsePage(
        PlaylistBrowseQuerySchema.parse({ sortBy, size: 1 }),
      )
      expect(result, sortBy).toMatchObject({
        hasMore: true,
        items: [expect.any(Object)],
      })
    }

    const next = await listPlaylistBrowsePage(
      PlaylistBrowseQuerySchema.parse({
        sortBy: 'nextSync',
        direction: 'desc',
        size: 3,
      }),
    )
    expect(next.items.map((item) => item.id)).toEqual([
      'playlist-fixture-103',
      'playlist-fixture-0',
      'playlist-fixture-1',
    ])
    expect(next.items[0]?.sync.nextScheduledAt).toBe('2024-04-13T01:00:00.000Z')
    expect(next.items[2]?.sync.nextScheduledAt).toBeNull()
    const liked = await listPlaylistBrowsePage(
      PlaylistBrowseQuerySchema.parse({ sources: ['spotify-liked'] }),
    )
    expect(liked.items.map((item) => item.id)).toEqual(['playlist-fixture-102'])
    expect(request).not.toHaveBeenCalled()
  })

  it('detects album playlists from stored positions, release groups and direct members', async () => {
    const ep = ['ep-one', 'ep-two', 'ep-three']
    const album = [
      'side-one',
      'side-two',
      'side-three',
      'side-four',
      'side-five',
    ]
    const unfetched = [
      'unknown-one',
      'unknown-two',
      'unknown-three',
      'unknown-four',
      'unknown-five',
    ]
    const secondUnfetched = unfetched.map((id) => `second-${id}`)
    const alternateEdition = unfetched.map((id) => `alternate-${id}`)
    const loose = ['loose-one', 'loose-two', 'loose-three', 'loose-four']
    const releases = [
      { id: 'short-ep', recordings: ep, stored: true },
      { id: 'complete-album', recordings: album, stored: true },
      { id: 'single', recordings: ['single-track'], stored: true },
      { id: 'unfetched-album', recordings: unfetched, stored: false },
      {
        id: 'second-unfetched-album',
        recordings: secondUnfetched,
        stored: false,
        strategy: 'album-title',
      },
      {
        id: 'alternate-library-edition',
        recordings: alternateEdition,
        stored: true,
        expected: 10,
        releaseId: spotifyId('alternateedition'),
      },
    ]
    await databaseClient.insert(schema.mediaItem).values([
      ...releases.map(({ id }): typeof schema.mediaItem.$inferInsert => ({
        id,
        slug: id,
        title: id,
        mediaType: 'album',
      })),
      ...[...releases.flatMap(({ recordings }) => recordings), ...loose].map(
        (id): typeof schema.mediaItem.$inferInsert => ({
          id,
          slug: id,
          title: id,
          mediaType: 'track',
        }),
      ),
    ])
    await databaseClient.insert(schema.album).values(
      releases.map(({ id, recordings, stored, expected }) => ({
        mediaItemId: id,
        trackCount: expected ?? (stored ? recordings.length : 0),
      })),
    )
    await databaseClient.insert(schema.libraryTrack).values([
      ...releases.flatMap(({ id, recordings, stored, strategy, releaseId }) =>
        recordings.map((mediaItemId) => ({
          mediaItemId,
          albumMediaItemId: mediaItemId === 'ep-one' ? null : id,
          spotifyAlbumId:
            releaseId ?? (stored ? null : spotifyId(id.replaceAll('-', ''))),
          albumLinkStrategy:
            mediaItemId === 'ep-one'
              ? null
              : stored
                ? 'album-track-list'
                : (strategy ?? 'spotify-album'),
        })),
      ),
      ...loose.map((mediaItemId) => ({ mediaItemId })),
    ])
    await databaseClient.insert(schema.track).values(
      releases
        .filter(({ stored }) => stored)
        .flatMap(({ id, recordings }) =>
          recordings.map((trackId, position) => ({
            id: `${id}-${position}`,
            albumMediaItemId: id,
            trackMediaItemId: trackId,
            title: trackId,
            position,
          })),
        ),
    )
    const examples = [
      { id: 'EP missing one', members: ep.slice(0, 2), expected: 'albums' },
      {
        id: 'Near-complete album with one extra',
        members: [...album.slice(0, 4), ...loose.slice(0, 1)],
        expected: 'albums',
      },
      {
        id: 'Album inside a mix',
        members: [...album, ...loose],
        expected: 'tracks',
      },
      {
        id: 'Singles and partial albums',
        members: ['single-track', ...album.slice(0, 3)],
        expected: 'tracks',
      },
      {
        id: 'Legacy album members',
        members: ['complete-album', 'single'],
        source: null,
        expected: 'albums',
      },
      {
        id: 'Legacy album collection with one extra track',
        members: [...releases.map(({ id }) => id), ...loose.slice(0, 1)],
        expected: 'albums',
      },
      {
        id: 'Legacy albums already counted through tracks',
        members: [
          'short-ep',
          'unfetched-album',
          'single',
          ...ep.slice(0, 1),
          ...unfetched.slice(0, 1),
          ...loose.slice(0, 1),
        ],
        expected: 'tracks',
      },
      {
        id: 'Clusters from unfetched releases',
        members: [...unfetched, ...secondUnfetched],
        expected: 'albums',
      },
      {
        id: 'Cluster from a different edition than the library track list',
        members: [...unfetched, ...alternateEdition],
        expected: 'albums',
      },
      {
        id: 'Few tracks from an unfetched release',
        members: unfetched.slice(0, 4),
        expected: 'tracks',
      },
      {
        id: 'Interleaved unfetched releases',
        members: unfetched.flatMap((id, position) => [
          id,
          ...secondUnfetched.slice(position, position + 1),
        ]),
        expected: 'tracks',
      },
      {
        id: 'Liked Songs with full album',
        members: album,
        source: 'spotify-liked',
        expected: 'tracks',
      },
      { id: 'Empty', members: [], expected: 'tracks' },
    ]
    await databaseClient.insert(schema.playlist).values(
      examples.map(({ id, source }) => ({
        id,
        name: id,
        kind: 'playlist',
        source: source === undefined ? 'spotify' : source,
      })),
    )
    await databaseClient.insert(schema.playlistItem).values(
      examples.flatMap(({ id, members }) =>
        members.map((mediaItemId, position) => ({
          playlistId: id,
          mediaItemId,
          position,
        })),
      ),
    )

    const summaries = new Map(
      (await listPlaylists()).map(({ id, presentation }) => [id, presentation]),
    )
    for (const { id, expected } of examples)
      expect(summaries.get(id), id).toBe(expected)
    expect(
      await updatePlaylistPresentation('Legacy album members', 'tracks'),
    ).toMatchObject({
      presentation: 'tracks',
      presentationOverride: 'tracks',
    })
    expect(
      await updatePlaylistPresentation('Legacy album members', null),
    ).toMatchObject({
      presentation: 'albums',
      presentationOverride: null,
    })
    expect(request).not.toHaveBeenCalled()
  })

  it('recognizes imported Spotify release groups before their library albums are linked', async () => {
    const firstRelease = spotifyId('firstrelease')
    const secondRelease = spotifyId('secondrelease')
    const first = Array.from({ length: 5 }, (_, index) =>
      track(`firstrelease${index}`, {
        album: 'First Release',
        albumId: firstRelease,
      }),
    )
    const second = Array.from({ length: 5 }, (_, index) =>
      track(`secondrelease${index}`, {
        album: 'Second Release',
        albumId: secondRelease,
      }),
    )
    entries[OWNED] = [...first, ...second, track('loosesingle')]
    entries[SHARED] = first.flatMap((entry, index) => [
      entry,
      ...second.slice(index, index + 1),
    ])
    await importAll({
      playlists: [chosen(OWNED, 'Morning'), chosen(SHARED, 'Shared')],
      likedSongs: false,
    })

    expect(await listPlaylists()).toMatchObject([
      {
        name: 'Morning',
        linkedTrackCount: 0,
        albumCount: 0,
        presentation: 'albums',
      },
      { name: 'Shared', albumCount: 0, presentation: 'tracks' },
    ])
  })

  it('uses a known Spotify release length when only a separate album position is stored', async () => {
    const releaseId = spotifyId('partialrelease')
    await addAlbum('partial-track-list', 'Partial Track List', {
      spotifyAlbumId: releaseId,
      tracks: ['Separate Legacy Position'],
    })
    await databaseClient
      .update(schema.album)
      .set({ trackCount: 5 })
      .where(eq(schema.album.mediaItemId, 'partial-track-list'))

    const releaseTracks = Array.from({ length: 4 }, (_, index) =>
      track(`partial${index}`, {
        album: 'Partial Track List',
        albumId: releaseId,
      }),
    )
    entries[OWNED] = releaseTracks
    entries[SHARED] = releaseTracks.slice(0, 3)
    await importAll({
      playlists: [chosen(OWNED, 'Morning'), chosen(SHARED, 'Shared')],
      likedSongs: false,
    })

    expect(await listPlaylists()).toMatchObject([
      {
        name: 'Morning',
        trackCount: 4,
        linkedTrackCount: 4,
        presentation: 'albums',
      },
      {
        name: 'Shared',
        trackCount: 3,
        linkedTrackCount: 3,
        presentation: 'tracks',
      },
    ])
  })

  it('preserves manual playlist types across a renamed Spotify import and can restore Automatic', async () => {
    await importAll({
      playlists: [chosen(OWNED, 'Morning')],
      likedSongs: false,
    })
    const id = await playlistId('Morning')
    expect(await getPlaylistDetail(id, detailQuery())).toMatchObject({
      presentation: 'tracks',
      presentationOverride: null,
    })

    request.mockClear()
    expect(await updatePlaylistPresentation(id, 'albums')).toMatchObject({
      presentation: 'albums',
      presentationOverride: 'albums',
    })
    expect(await listPlaylists()).toMatchObject([
      { id, presentation: 'albums', presentationOverride: 'albums' },
    ])
    expect(request).not.toHaveBeenCalled()

    playlists[0] = {
      ...playlists[0],
      name: 'Afternoon',
      snapshot_id: 'owned-2',
    }
    await importAll({
      playlists: [chosen(OWNED, 'Afternoon')],
      likedSongs: false,
    })
    expect(await getPlaylistDetail(id, detailQuery())).toMatchObject({
      name: 'Afternoon',
      presentation: 'albums',
      presentationOverride: 'albums',
    })
    expect(await updatePlaylistPresentation(id, 'tracks')).toMatchObject({
      presentation: 'tracks',
      presentationOverride: 'tracks',
    })
    expect(await updatePlaylistPresentation(id, null)).toMatchObject({
      presentation: 'tracks',
      presentationOverride: null,
    })

    await expect(
      updatePlaylistPresentation('missing', 'tracks'),
    ).rejects.toMatchObject({
      response: { statusCode: 404 },
    })
  })

  it('lists the account playlists in a job and marks the ones Spotify lets it read', async () => {
    const listed = await listAll()
    expect(listed.total).toBe(3)
    expect(
      listed.playlists.map((item) => [
        item.name,
        item.importable,
        item.trackTotal,
        item.stored,
      ]),
    ).toEqual([
      ['Morning', true, 3, null],
      ['Shared', true, 2, null],
      ['Editorial', false, 100, null],
    ])
    expect(listed.playlists[2]).toMatchObject({
      notImportableReason: expect.stringContaining('owns or collaborates'),
      spotifyUrl: `https://open.spotify.com/playlist/${FOLLOWED}`,
    })
    expect(listed.playlists[0]?.notImportableReason).toBeNull()
    expect(listed.listedAt).toEqual(expect.any(String))
    expect(listed.job).toMatchObject({
      status: 'succeeded',
      progress: { pagesRead: 1, totalPages: 1 },
    })
    // Only the listing job was created, and reading the list asks Spotify nothing.
    expect(await databaseClient.select().from(schema.scrapeJob)).toHaveLength(1)
    request.mockClear()
    expect(await getSpotifyPlaylists(USER_ID)).toEqual(listed)
    expect(request).not.toHaveBeenCalled()
  })

  it('keeps one listing job while one is queued, and reads no playlists before the first listing', async () => {
    expect(await getSpotifyPlaylists(USER_ID)).toMatchObject({
      playlists: [],
      total: 0,
      listedAt: null,
      job: null,
    })
    const first = await queueSpotifyPlaylistListing(USER_ID)
    const second = await queueSpotifyPlaylistListing(USER_ID)
    expect(first.job?.status).toBe('queued')
    expect(second.job?.jobId).toBe(first.job?.jobId)
    expect(await databaseClient.select().from(schema.scrapeJob)).toHaveLength(1)
    expect(request).not.toHaveBeenCalled()
    await processQueuedJobs()
    const third = await queueSpotifyPlaylistListing(USER_ID)
    expect(third.job?.jobId).not.toBe(first.job?.jobId)
  })

  it('imports a public followed playlist through Groundsocial by default, preserving repeat dates and identity', async () => {
    playlists[2] = { ...playlists[2], public: true, items: { total: 3 } }
    const privateId = spotifyId('privateshared')
    playlists.push({
      id: privateId,
      name: 'Private followed',
      public: false,
      owner: { id: 'someone-else' },
    })
    await databaseClient
      .insert(schema.playlist)
      .values({ id: 'legacy-editorial', kind: 'playlist', name: 'Editorial' })
    const listed = await listAll()
    const followed = listed.playlists.find(
      ({ spotifyId }) => spotifyId === FOLLOWED,
    )
    const id = followed?.catalogId
    expect(followed).toMatchObject({
      importable: true,
      requiresPublicSource: true,
      notImportableReason: null,
    })
    expect(
      listed.playlists.find(({ spotifyId }) => spotifyId === privateId)
        ?.importable,
    ).toBe(false)
    if (!id) throw new Error('Missing followed playlist identity')
    const source = await publicPlaylistSource(databaseClient, id, USER_ID)
    const provider = 'groundsocial'
    expect(source.choiceAt).toBeUndefined()
    await databaseClient.insert(schema.providerSecret).values({
      id: 'public-source-configured',
      provider,
      key: 'apiKey',
      encryptedValue: 'offline-fixture',
    })
    expect(await tasks(SPOTIFY_LISTING_TASK)).toEqual([])
    request.mockClear()
    const chosenPlaylists = {
      playlists: [
        chosen(FOLLOWED, 'Editorial'),
        chosen(FOLLOWED, 'Editorial'),
        chosen(privateId, 'Private followed'),
      ],
      likedSongs: false,
      confirmBroadRun: true,
    }
    expect(
      await queueSpotifyPlaylistImports(chosenPlaylists, USER_ID),
    ).toMatchObject({ queued: 1, skipped: 1 })
    const listingJobs = await tasks(SPOTIFY_LISTING_TASK)
    expect(listingJobs).toHaveLength(1)
    const [readJob] = listingJobs
    if (!readJob) throw new Error('Missing Groundsocial listing job')
    expect(readJob).toMatchObject({
      provider,
      status: 'queued',
      options: { playlistId: id },
    })
    const readJobId = readJob.id
    const [importJob] = await tasks(SPOTIFY_PLAYLIST_IMPORT_TASK)
    expect(importJob).toMatchObject({
      provider: LIBRARY_JOB_PROVIDER,
      status: 'queued',
      options: {
        publicSnapshot: {
          provider,
          playlistId: id,
          version: readJobId,
          jobId: readJobId,
        },
      },
    })
    const group = playlistGroupKey(FOLLOWED)
    expect.soft(await listPlaylistJobIds(null, 200)).toContain(group)
    const marks = await databaseClient
      .select({ entity: schema.deviceDirty.entity })
      .from(schema.deviceDirty)
      .where(eq(schema.deviceDirty.id, group))
    expect.soft(marks).toContainEqual({ entity: 'playlist_job' })
    expect(await listCloudQueuedJobIds(LIBRARY_JOB_PROVIDER, [], 5)).toEqual([])
    expect(await queuePublicSpotifyPlaylistImport(USER_ID, id)).toMatchObject({
      queued: 0,
      skipped: 1,
    })

    const responseId = randomUUID()
    const body = '{"fixture":"public contents"}'
    await databaseClient.insert(schema.providerResponse).values({
      id: responseId,
      jobId: readJobId,
      provider,
      attempt: 1,
      ordinal: 1,
      phase: 'task',
      method: 'GET',
      status: 200,
      bodyState: 'captured',
      retainedBytes: Buffer.byteLength(body),
      body: { state: 'captured', text: body },
    })
    const firstId = spotifyId('publicrepeat')
    const secondId = spotifyId('publicsecond')
    const publicTrack = {
      title: 'Repeated recording',
      spotifyId: firstId,
      artists: ['Fixture Band'],
      album: null,
      spotifyAlbumId: null,
      artworkUrl: null,
      durationSec: null,
      isrc: null,
      unavailableReason: null,
    }
    const page = {
      entries: [
        { ...publicTrack, position: 1, addedAt: '2024-08-02T10:00:00Z' },
        {
          ...publicTrack,
          position: 2,
          spotifyId: secondId,
          title: 'Second recording',
          addedAt: null,
        },
        { ...publicTrack, position: 3, addedAt: '2024-06-03T10:00:00Z' },
      ],
      total: 3,
      nextCursor: null,
      revision: 'followed-1',
      creditsCharged: 1,
      sourceRequestId: null,
    }
    await databaseClient.transaction((tx) =>
      stageSpotifyListingPage(
        tx,
        readJobId,
        { playlistId: id, provider },
        page,
        {
          loaded: 3,
          total: 3,
          nextCursor: null,
          revision: page.revision,
          seen: [],
          pages: 1,
          credits: 1,
          estimated: false,
          responseId,
          spotifyId: FOLLOWED,
        },
        responseId,
      ),
    )
    // A published marker must still wait until its job releases the dependency.
    expect(await listCloudQueuedJobIds(LIBRARY_JOB_PROVIDER, [], 5)).toEqual([])
    await databaseClient
      .update(schema.scrapeJob)
      .set({ status: 'succeeded', finishedAt: new Date() })
      .where(eq(schema.scrapeJob.id, readJobId))
    // Before its first import, the playlist shows the import it is waiting for.
    expect(
      await getPlaylistDetail(
        id,
        detailQuery({ kind: 'track', sortBy: 'position', direction: 'asc' }),
      ),
    ).toMatchObject({
      source: null,
      sync: {
        syncable: false,
        publicImport: true,
        job: {
          jobId: importJob?.id,
          status: 'queued',
          provider: LIBRARY_JOB_PROVIDER,
        },
      },
    })
    expect(await listCloudQueuedJobIds(LIBRARY_JOB_PROVIDER, [], 5)).toEqual([
      importJob?.id,
    ])
    await processQueuedJobs()
    expect(request).not.toHaveBeenCalled()
    expect((await getSpotifyPlaylistImports()).jobs[FOLLOWED]?.status).toBe(
      'succeeded',
    )
    const detail = await getPlaylistDetail(
      id,
      detailQuery({ kind: 'track', sortBy: 'position', direction: 'asc' }),
    )
    expect(detail).toMatchObject({
      acceptsAdditions: false,
      sync: {
        syncable: false,
        publicImport: true,
        schedule: 'off',
        nextScheduledAt: null,
        job: { jobId: importJob?.id, status: 'succeeded' },
      },
    })
    expect(
      detail.items.items.map(({ position, addedAt }) => [position, addedAt]),
    ).toEqual([
      [1, '2024-08-02T10:00:00.000Z'],
      [2, null],
      [3, '2024-06-03T10:00:00.000Z'],
    ])
    const projected = await databaseClient.select().from(schema.libraryTrack)
    expect(
      projected.map(({ spotifyTrackId }) => spotifyTrackId).sort(),
    ).toEqual([firstId, secondId].sort())
    const observations = await databaseClient
      .select()
      .from(schema.catalogObservation)
    expect(
      observations
        .filter(
          (row) =>
            row.jobId === importJob?.id &&
            row.relationshipRole === 'playlist_entry',
        )
        .map(({ responseId }) => responseId),
    ).toEqual([responseId, responseId, responseId])
    expect(
      (await getSpotifyPlaylists(USER_ID)).playlists.find(
        (row) => row.spotifyId === FOLLOWED,
      ),
    ).toMatchObject({ current: true, stored: { playlistId: id } })

    expect(await queuePublicSpotifyPlaylistImport(USER_ID, id)).toMatchObject({
      queued: 1,
    })
    await processQueuedJobs()
    expect(await tasks(SPOTIFY_LISTING_TASK)).toHaveLength(1)
    const stored = await databaseClient.select().from(schema.playlist)
    expect(
      stored
        .filter(({ spotifyId }) => spotifyId === FOLLOWED)
        .map(({ id }) => id),
    ).toEqual([id])
    expect(stored.some(({ id }) => id === 'legacy-editorial')).toBe(true)
    expect(detail.items.items).toEqual(
      (
        await getPlaylistDetail(
          id,
          detailQuery({ kind: 'track', sortBy: 'position', direction: 'asc' }),
        )
      ).items.items,
    )

    await choosePlaylistProvider(source, 'soundcharts', true)
    await expect(
      queuePublicSpotifyPlaylistImport(USER_ID, id),
    ).rejects.toMatchObject({
      response: {
        statusCode: 422,
        message: expect.stringContaining('Choose Social Fetch or Groundsocial'),
      },
    })
    expect(await tasks(SPOTIFY_LISTING_TASK)).toHaveLength(1)

    await choosePlaylistProvider(source, provider, true)
    expect(await queuePublicSpotifyPlaylistImport(USER_ID, id)).toMatchObject({
      queued: 1,
    })
    await databaseClient
      .update(schema.playlist)
      .set({ spotifyEditable: true, syncSchedule: 'daily' })
      .where(eq(schema.playlist.id, id))
    await processQueuedJobs()
    expect((await getSpotifyPlaylistImports()).jobs[FOLLOWED]?.status).toBe(
      'failed',
    )
    expect(
      (
        await databaseClient
          .select()
          .from(schema.playlist)
          .where(eq(schema.playlist.id, id))
      )[0],
    ).toMatchObject({ spotifyEditable: true, syncSchedule: 'daily' })

    // Sync now respects the new source choice when a fresh snapshot is required.
    const selected = 'social-fetch'
    await databaseClient.insert(schema.providerSecret).values({
      id: 'alternate-public-source-configured',
      provider: selected,
      key: 'apiKey',
      encryptedValue: 'offline-fixture',
    })
    await choosePlaylistProvider(source, selected, true)
    await databaseClient
      .update(schema.playlist)
      .set({ spotifyEditable: false })
      .where(eq(schema.playlist.id, id))
    expect(
      await queuePublicSpotifyPlaylistImport(USER_ID, id, true),
    ).toMatchObject({ queued: 1 })
    const reads = await tasks(SPOTIFY_LISTING_TASK)
    expect(reads).toHaveLength(2)
    const reread = reads.find((row) => row.id !== readJobId)
    expect(reread).toMatchObject({ provider: selected, status: 'queued' })
    expect(
      (await tasks(SPOTIFY_PLAYLIST_IMPORT_TASK)).find(
        (row) => row.status === 'queued',
      )?.options,
    ).toMatchObject({
      publicSnapshot: {
        provider: selected,
        playlistId: id,
        jobId: reread?.id,
      },
    })

    // A playlist the account imports keeps its account sync: no paid read.
    await databaseClient
      .update(schema.playlist)
      .set({ snapshotId: 'account-snapshot' })
      .where(eq(schema.playlist.id, id))
    expect(
      (
        await getPlaylistDetail(
          id,
          detailQuery({ kind: 'track', sortBy: 'position', direction: 'asc' }),
        )
      ).sync,
    ).toMatchObject({ syncable: true, publicImport: false })
    await expect(
      queuePublicSpotifyPlaylistImport(USER_ID, id, true),
    ).rejects.toMatchObject({
      response: {
        statusCode: 422,
        message: expect.stringContaining('syncs through the Spotify account'),
      },
    })
    expect(await tasks(SPOTIFY_LISTING_TASK)).toHaveLength(2)
    expect(request).not.toHaveBeenCalled()
  })

  it('keeps a public search result on the official import path when the account can edit it', async () => {
    await importAll({
      playlists: [chosen(SHARED, 'Shared')],
      likedSongs: false,
      confirmBroadRun: true,
    })
    const id = await ensurePublicSpotifyPlaylist({
      spotifyPlaylistId: SHARED,
      name: 'Shared',
      artworkUrl: null,
    })
    await updatePlaylistSyncSchedule(id, 'daily', USER_ID)
    request.mockClear()
    await expect(
      queuePublicSpotifyPlaylistImport(USER_ID, id),
    ).rejects.toMatchObject({
      response: {
        statusCode: 422,
        message: 'Import this playlist from Spotify playlists.',
      },
    })
    await databaseClient.delete(schema.spotifyPlaylistListing)
    await expect(
      queuePublicSpotifyPlaylistImport(USER_ID, id),
    ).rejects.toMatchObject({
      response: {
        statusCode: 422,
        message: 'Import this playlist from Spotify playlists.',
      },
    })
    expect(await tasks(SPOTIFY_LISTING_TASK)).toHaveLength(0)
    expect(request).not.toHaveBeenCalled()
    expect(await getPlaylistDetail(id, detailQuery())).toMatchObject({
      acceptsAdditions: true,
      sync: { syncable: true, schedule: 'daily' },
    })
  })

  it('refuses a formerly public search result after Spotify lists it as private', async () => {
    const id = await ensurePublicSpotifyPlaylist({
      spotifyPlaylistId: FOLLOWED,
      name: 'Editorial',
      artworkUrl: null,
    })
    playlists[2] = { ...playlists[2], public: false }
    await listAll()
    request.mockClear()
    await expect(
      queuePublicSpotifyPlaylistImport(USER_ID, id),
    ).rejects.toThrow()
    expect(request).not.toHaveBeenCalled()
    expect(await tasks(SPOTIFY_LISTING_TASK)).toHaveLength(0)
    expect(await tasks(SPOTIFY_PLAYLIST_IMPORT_TASK)).toHaveLength(0)
  })

  it('imports playlists and Liked Songs as separate sources, never requesting a playlist it cannot read', async () => {
    const result = await importAll({
      playlists: [
        chosen(OWNED, 'Morning'),
        chosen(SHARED, 'Shared'),
        chosen(FOLLOWED, 'Editorial'),
        chosen(spotifyId('gone'), 'Gone'),
      ],
      likedSongs: true,
    })
    expect(result).toMatchObject({ queued: 3, skipped: 2 })
    expect(result.warnings).toHaveLength(2)
    expect(requestedPaths()).not.toContain(`/v1/playlists/${FOLLOWED}/items`)
    expect(requestedPaths()).not.toContain(`/v1/playlists/${FOLLOWED}`)

    expect(await titles()).toEqual([
      'Closing',
      'Elsewhere',
      'Night Drive - Other Remix',
      'Opening',
    ])
    const summaries = await listPlaylists()
    expect(
      summaries.map((item) => [item.name, item.source, item.trackCount]),
    ).toEqual([
      ['Liked Songs', 'spotify-liked', 1],
      ['Morning', 'spotify', 3],
      ['Shared', 'spotify', 2],
    ])
    const [opening] = (await listTracks(trackQuery({ q: 'Opening' }))).items
    expect(opening).toMatchObject({
      artists: ['The Examples'],
      albumName: 'Example Album',
      durationSec: 200,
      isrc: 'AA-BB1-20-00001',
      // The earliest date across both playlists and the repeated entry.
      dateAdded: '2022-06-01T00:00:00.000Z',
      playlists: [
        { name: 'Morning', id: expect.any(String) },
        { name: 'Shared', id: expect.any(String) },
      ],
    })

    const state = await getSpotifyPlaylistImports()
    expect(state.likedSongs.stored).toMatchObject({
      trackCount: 1,
      summary: {
        id: expect.any(String),
        sync: { syncable: true, schedule: 'off', nextScheduledAt: null },
      },
    })
    expect(state.jobs[OWNED]?.status).toBe('succeeded')
    const job = await getJob(state.jobs[OWNED]?.jobId ?? '')
    expect(job?.logs.map((log) => log.message).join(' ')).toContain(
      'Imported 3 tracks from Morning. 2 entries were skipped',
    )
    const listed = await getSpotifyPlaylists(USER_ID)
    expect(listed.playlists[0]).toMatchObject({
      current: true,
      stored: {
        trackCount: 3,
        summary: {
          id: expect.any(String),
          albumCount: 0,
          linkedTrackCount: 0,
          durationSec: 600,
          createdAt: expect.any(String),
          sync: { syncable: true, schedule: 'off', nextScheduledAt: null },
        },
      },
    })
  })

  it('filters tracks by the intersection of playlists', async () => {
    await importAll({
      playlists: [chosen(OWNED, 'Morning'), chosen(SHARED, 'Shared')],
      likedSongs: true,
    })
    expect(await titles({ filters: required('Morning', 'Shared') })).toEqual([
      'Opening',
    ])
    expect(
      await titles({ filters: required('Morning', 'Liked Songs') }),
    ).toEqual(['Closing'])
    expect(
      await titles({
        filters: JSON.stringify([
          { field: 'playlist', value: 'Shared', mode: 'any' },
          { field: 'playlist', value: 'Liked Songs', mode: 'any' },
          { field: 'playlist', value: 'Morning', mode: 'exclude' },
        ]),
      }),
    ).toEqual(['Elsewhere'])
    const facets = await listTrackFilterOptions({ q: 'playlists' })
    expect(
      facets
        .filter((facet) => facet.field === 'playlist')
        .map((facet) => [facet.value, facet.count]),
    ).toEqual([
      ['Morning', 3],
      ['Shared', 2],
      ['Liked Songs', 1],
    ])
  })

  it('links tracks to library albums in both directions and shows the album tags', async () => {
    await addAlbum('album-by-id', 'Example Album (Remastered)', {
      spotifyAlbumId: ALBUM,
      tag: 'Dream Pop',
    })
    await addAlbum('album-by-title', 'Second Album', { tracks: ['Closing'] })
    await addAlbum('album-unrelated', 'Unrelated')
    await importAll({
      playlists: [chosen(OWNED, 'Morning'), chosen(SHARED, 'Shared')],
      likedSongs: false,
    })

    const items = (await listTracks(trackQuery())).items
    expect(
      items.map((item) => [
        item.title,
        item.album?.id ?? null,
        item.albumLinkStrategy,
      ]),
    ).toEqual([
      ['Closing', 'album-by-title', 'album-track-list'],
      ['Elsewhere', null, null],
      ['Night Drive - Other Remix', null, null],
      ['Opening', 'album-by-id', 'spotify-album'],
    ])
    expect(items[3]?.albumTags).toEqual(['Dream Pop'])
    expect(
      await titles({
        filters: JSON.stringify([
          { field: 'genre', value: 'Dream Pop', mode: 'required' },
        ]),
      }),
    ).toEqual(['Opening'])
    expect(
      await titles({
        filters: JSON.stringify([
          { field: 'albumLink', value: 'Not in library', mode: 'required' },
        ]),
      }),
    ).toEqual(['Elsewhere', 'Night Drive - Other Remix'])

    const albums = await listAlbums(
      AlbumQuerySchema.parse({
        filters: required('Shared'),
        sortBy: 'title',
        direction: 'asc',
      }),
    )
    expect(albums.items.map((item) => item.id)).toEqual(['album-by-id'])
    expect(albums.items[0]?.playlists.map((item) => item.name)).toEqual([
      'Morning',
      'Shared',
    ])
    expect(
      (await listAlbumFilterOptions({ q: 'playlist' }))
        .filter((facet) => facet.field === 'playlist')
        .map((facet) => [facet.value, facet.count]),
    ).toEqual([
      ['Morning', 2],
      ['Shared', 1],
    ])
    expect(await getAlbumPlaylists('album-by-id')).toEqual({
      playlists: [
        { id: expect.any(String), name: 'Morning', trackCount: 1 },
        { id: expect.any(String), name: 'Shared', trackCount: 1 },
      ],
      tracks: [
        {
          id: expect.any(String),
          title: 'Opening',
          spotifyTrackId: spotifyId('opening'),
          playlists: ['Morning', 'Shared'],
        },
      ],
    })
    expect(
      (await listPlaylists()).map((item) => [
        item.name,
        item.linkedTrackCount,
        item.albumCount,
      ]),
    ).toEqual([
      ['Morning', 2, 2],
      ['Shared', 1, 1],
    ])

    // An album added after the import picks up its tracks on the next relink.
    await addAlbum('album-later', 'Night Drive', {
      tracks: ['Night Drive (Other Remix)'],
    })
    await relinkLastfmScrobbles()
    const tracks = (await listTracks(trackQuery({ q: 'Night Drive' }))).items
    expect(
      tracks.find((item) => item.sources.includes('spotify'))?.album?.id,
    ).toBe('album-later')
  })

  it('keeps an album recording and its legacy artist when a playlist supplies the Spotify identity', async () => {
    await addAlbum('album-recording', 'Second Album', {
      tracks: ['Closing'],
      artistId: 'legacy-example-artist',
    })
    const [before] = (await listTracks(trackQuery({ q: 'Closing' }))).items
    if (!before) throw new Error('Expected a track from the stored album')
    const result = await importAll({
      playlists: [chosen(OWNED, 'Morning')],
      likedSongs: false,
    })
    expect(result.queued).toBe(1)
    const after = (await listTracks(trackQuery({ q: 'Closing' }))).items
    expect(after).toHaveLength(1)
    expect(after[0]).toMatchObject({
      id: before.id,
      artists: ['The Examples'],
      sources: ['album', 'spotify'],
      spotifyTrackId: spotifyId('closing'),
    })
    const credits = await databaseClient
      .select()
      .from(schema.mediaCredit)
      .where(eq(schema.mediaCredit.mediaItemId, before.id))
    expect(credits.map((credit) => credit.artistId)).toEqual([
      'legacy-example-artist',
    ])
  })

  it('keeps the album recording and its Last.fm history when Spotify imports the same track ID', async () => {
    const albumId = 'album-recording'
    await addAlbum(albumId, 'Example Album', {
      spotifyAlbumId: ALBUM,
      tracks: ['Opening', 'Closing'],
      trackIds: [spotifyId('opening'), spotifyId('closing')],
    })
    await addScrobbles('The Examples', 'Opening', 2)
    await databaseClient.update(schema.lastfmScrobble).set({
      albumName: 'Example Album',
      albumKey: albumNameKey('Example Album'),
    })
    await relinkLastfmScrobbles()
    const [opening, closing] = (await getAlbumDetail(albumId))?.tracks ?? []
    if (!opening || !closing) throw new Error('Expected both album tracks')
    expect(opening.track).toMatchObject({
      sources: ['album', 'lastfm'],
      scrobbles: 2,
    })

    entries[OWNED] = ['Closing', 'Opening'].map((title) =>
      track(title.toLowerCase(), {
        title,
        album: 'Example Album',
        albumId: ALBUM,
      }),
    )
    await importAll({
      playlists: [chosen(OWNED, 'Morning')],
      likedSongs: false,
    })

    expect((await listTracks(trackQuery())).items).toMatchObject([
      { id: closing.track.id, sources: ['album', 'spotify'], scrobbles: 0 },
      {
        id: opening.track.id,
        sources: ['album', 'lastfm', 'spotify'],
        scrobbles: 2,
      },
    ])
    expect((await getAlbumDetail(albumId))?.tracks).toMatchObject([
      { position: 1, track: { id: opening.track.id, scrobbles: 2 } },
      { position: 2, track: { id: closing.track.id, scrobbles: 0 } },
    ])
    const detail = await getPlaylistDetail(
      await playlistId('Morning'),
      detailQuery(),
    )
    expect(detail.items.items).toMatchObject([
      { position: 1, track: { id: closing.track.id, scrobbles: 0 } },
      { position: 2, track: { id: opening.track.id, scrobbles: 2 } },
    ])
  })

  it('reconciles a legacy track on the same Spotify release when only title spacing differs', async () => {
    await addAlbum('album-recording', 'Example Album', {
      spotifyAlbumId: ALBUM,
      tracks: ['First  Recording'],
    })
    const [legacy] = (await listTracks(trackQuery())).items
    if (!legacy) throw new Error('Expected a track from the stored album')
    entries[OWNED] = [
      track('opening', {
        title: 'First Recording',
        album: 'Example Album',
        albumId: ALBUM,
      }),
      track('openingep', {
        title: 'First Recording',
        album: 'Example EP',
        albumId: spotifyId('exampleep'),
      }),
      track('openingedit', {
        title: 'First Recording (Edit)',
        album: 'Example Album',
        albumId: ALBUM,
      }),
    ]
    await importAll({
      playlists: [chosen(OWNED, 'Morning')],
      likedSongs: false,
    })

    const result = await listTracks(trackQuery())
    expect(result.items).toHaveLength(3)
    expect(result.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          title: 'First Recording',
          sources: ['album', 'spotify'],
          spotifyTrackId: spotifyId('opening'),
        }),
        expect.objectContaining({
          albumName: 'Example EP',
          sources: ['spotify'],
          spotifyTrackId: spotifyId('openingep'),
        }),
        expect.objectContaining({
          title: 'First Recording (Edit)',
          sources: ['spotify'],
          spotifyTrackId: spotifyId('openingedit'),
        }),
      ]),
    )
    const [oldRecording] = await databaseClient
      .select({ id: schema.libraryTrack.mediaItemId })
      .from(schema.libraryTrack)
      .where(eq(schema.libraryTrack.mediaItemId, legacy.id))
    expect(oldRecording).toBeUndefined()
    expect(await getTrackDetail(legacy.id)).toMatchObject({
      id: result.items.find(
        (item) => item.spotifyTrackId === spotifyId('opening'),
      )?.id,
      spotifyTrackId: spotifyId('opening'),
      sources: ['album', 'spotify'],
    })
  })

  it('reconciles an album track list added after the Spotify playlist', async () => {
    entries[OWNED] = [
      track('opening', {
        title: 'First Recording',
        album: 'Example Album',
        albumId: ALBUM,
      }),
    ]
    await importAll({
      playlists: [chosen(OWNED, 'Morning')],
      likedSongs: false,
    })
    const [imported] = (await listTracks(trackQuery())).items
    if (!imported) throw new Error('Expected a track from Spotify')
    await addAlbum('album-recording', 'Example Album', {
      spotifyAlbumId: ALBUM,
      tracks: ['First  Recording'],
    })

    expect((await listTracks(trackQuery())).items).toEqual([
      expect.objectContaining({
        id: imported.id,
        sources: ['album', 'spotify'],
        spotifyTrackId: spotifyId('opening'),
      }),
    ])
    const [position] = await databaseClient.select().from(schema.track)
    expect(position).toMatchObject({
      title: 'First  Recording',
      position: 1,
      trackMediaItemId: imported.id,
    })
  })

  it('reconciles a stored duplicate after the album gains its Spotify release ID', async () => {
    await addAlbum('album-recording', 'Example Album', {
      tracks: ['First  Recording'],
    })
    const [legacy] = (await listTracks(trackQuery())).items
    if (!legacy) throw new Error('Expected a track from the stored album')
    entries[OWNED] = [
      track('opening', {
        title: 'First Recording',
        album: 'Example Album',
        albumId: ALBUM,
      }),
    ]
    await importAll({
      playlists: [chosen(OWNED, 'Morning')],
      likedSongs: false,
    })
    const split = (await listTracks(trackQuery())).items
    expect(split).toHaveLength(2)
    const imported = split.find((item) => item.spotifyTrackId)
    if (!imported) throw new Error('Expected a track from Spotify')
    const morning = await playlistId('Morning')
    await databaseClient.insert(schema.playlistItem).values({
      playlistId: morning,
      mediaItemId: legacy.id,
      position: 2,
      addedAt: new Date('2023-01-01T00:00:00Z'),
    })
    await addScrobbles('The Examples', 'First Recording', 2)
    const history = {
      username: listener,
      artistKey: 'the examples',
      trackKey: 'first recording',
      trackMediaItemId: legacy.id,
    }
    await databaseClient.insert(schema.lastfmTrackSource).values(history)
    await databaseClient.insert(schema.lastfmTrackLink).values({
      ...history,
      strategy: 'exact',
    })
    await databaseClient.insert(schema.providerReference).values({
      id: randomUUID(),
      mediaItemId: 'album-recording',
      provider: 'spotify',
      referenceType: 'album',
      externalId: ALBUM,
    })

    await relinkLastfmScrobbles()
    const result = await listTracks(trackQuery())
    expect(result.items).toEqual([
      expect.objectContaining({
        id: imported.id,
        sources: ['album', 'lastfm', 'spotify'],
        spotifyTrackId: spotifyId('opening'),
        dateAdded: '2023-01-01T00:00:00.000Z',
        scrobbles: 2,
      }),
    ])
    const [position] = await databaseClient.select().from(schema.track)
    expect(position).toMatchObject({
      title: 'First  Recording',
      position: 1,
      trackMediaItemId: imported.id,
    })
    await relinkLastfmScrobbles()
    expect((await listTracks(trackQuery())).items).toEqual(result.items)
  })

  it('keeps existing recordings separate when the same release has more than one matching Spotify ID', async () => {
    await addAlbum('album-recording', 'Example Album', {
      spotifyAlbumId: ALBUM,
      tracks: ['First  Recording'],
    })
    entries[OWNED] = ['opening', 'alternate'].map((id) =>
      track(id, {
        title: 'First Recording',
        album: 'Example Album',
        albumId: ALBUM,
      }),
    )
    await importAll({
      playlists: [chosen(OWNED, 'Morning')],
      likedSongs: false,
    })

    const result = await listTracks(trackQuery())
    expect(result.items).toHaveLength(3)
    expect(new Set(result.items.map((item) => item.spotifyTrackId))).toEqual(
      new Set([null, spotifyId('alternate'), spotifyId('opening')]),
    )
  })

  it('preserves generated album recordings with manual edits or conflicting durations', async () => {
    await addAlbum('album-recording', 'Example Album', {
      spotifyAlbumId: ALBUM,
      tracks: ['First  Recording', 'Second  Recording'],
    })
    const [edited, timed] = (await listTracks(trackQuery())).items
    if (!edited || !timed) throw new Error('Expected stored album tracks')
    await databaseClient.insert(schema.mediaOverride).values({
      id: 'track-override',
      mediaItemId: edited.id,
      field: 'title',
      value: 'First Recording',
    })
    await databaseClient
      .update(schema.libraryTrack)
      .set({ durationSec: 130 })
      .where(eq(schema.libraryTrack.mediaItemId, timed.id))
    entries[OWNED] = ['First Recording', 'Second Recording'].map(
      (title, index) =>
        track(`opening${index}`, {
          title,
          album: 'Example Album',
          albumId: ALBUM,
        }),
    )
    await importAll({
      playlists: [chosen(OWNED, 'Morning')],
      likedSongs: false,
    })

    expect((await listTracks(trackQuery())).items).toHaveLength(4)
    expect(await getTrackDetail(edited.id)).toMatchObject({
      sources: ['album'],
    })
    expect(await getTrackDetail(timed.id)).toMatchObject({
      sources: ['album'],
      durationSec: 130,
    })
    expect(await databaseClient.select().from(schema.mediaOverride)).toEqual([
      expect.objectContaining({
        mediaItemId: edited.id,
        value: 'First Recording',
      }),
    ])
  })

  it('counts scrobbles towards tracks by artist and title', async () => {
    await addScrobbles('the examples', 'opening', 3)
    await addScrobbles('Examples', 'Night Drive (Other Remix)', 2)
    await addScrobbles('The Examples', 'Night Drive', 4)
    await addScrobbles('Different Band', 'Closing', 5)
    await importAll({
      playlists: [chosen(OWNED, 'Morning')],
      likedSongs: false,
    })

    const filters = JSON.stringify([
      { field: 'source', value: 'Spotify playlists', mode: 'required' },
    ])
    const items = (
      await listTracks(
        trackQuery({ filters, sortBy: 'scrobbles', direction: 'desc' }),
      )
    ).items
    expect(items.map((item) => [item.title, item.scrobbles])).toEqual([
      ['Opening', 3],
      ['Night Drive - Other Remix', 2],
      ['Closing', 0],
    ])
    const detail = await getTrackDetail(items[0]?.id ?? '')
    expect(detail?.listening).toMatchObject({
      total: 3,
      firstListenedAt: '2025-01-01T12:00:00.000Z',
      lastListenedAt: '2025-01-03T12:00:00.000Z',
      months: [{ month: '2025-01', count: 3 }],
      sources: [
        {
          artistName: 'the examples',
          trackName: 'opening',
          count: 3,
          strategy: 'exact',
        },
      ],
    })

    // Scrobbles synced after the import are counted on the next relink.
    await addScrobbles('The Examples', 'Closing', 2)
    await relinkLastfmScrobbles()
    expect(
      (await listTracks(trackQuery({ filters, q: 'Closing' }))).items[0]
        ?.scrobbles,
    ).toBe(2)
  })

  it('keeps a manual Last.fm merge through changed playlist imports and final playlist removal', async () => {
    await addScrobbles('The Examples', 'Opening', 2)
    await databaseClient.update(schema.lastfmScrobble).set({
      albumName: 'Recorded Release',
      albumKey: albumNameKey('Recorded Release'),
    })
    await importAll({
      playlists: [chosen(OWNED, 'Morning')],
      likedSongs: false,
    })
    const opening = (await listTracks(trackQuery())).items.filter(
      (item) => item.title === 'Opening',
    )
    expect(opening).toHaveLength(2)
    const source = opening.find((item) => item.spotifyMatch === 'unmatched')
    const target = opening.find(
      (item) => item.spotifyMatch === 'spotify-import',
    )
    if (!source || !target)
      throw new Error('Expected duplicate fixture identities')
    request.mockClear()
    await mergeLastfmTrack(source.id, { targetId: target.id })
    expect(request).not.toHaveBeenCalled()

    playlists[0] = { ...playlists[0], snapshot_id: 'manual-merge-change' }
    entries[OWNED] = [
      track('opening', {
        title: 'Opening - Remastered',
        album: 'Changed Edition',
      }),
    ]
    await importAll({
      playlists: [chosen(OWNED, 'Morning')],
      likedSongs: false,
    })
    expect((await listTracks(trackQuery())).items).toMatchObject([
      {
        id: target.id,
        title: 'Opening - Remastered',
        spotifyTrackId: target.spotifyTrackId,
        scrobbles: 2,
      },
    ])
    expect((await getTrackDetail(target.id))?.lastfmSources).toEqual([
      {
        artistKey: 'the examples',
        trackKey: 'opening',
        artistName: 'The Examples',
        trackName: 'Opening',
        albumNames: ['Recorded Release'],
        count: 2,
        manuallyMatched: true,
        keptSeparate: false,
      },
    ])

    playlists[0] = { ...playlists[0], snapshot_id: 'manual-merge-empty' }
    entries[OWNED] = []
    await importAll({
      playlists: [chosen(OWNED, 'Morning')],
      likedSongs: false,
    })
    await relinkLastfmScrobbles()
    expect((await listTracks(trackQuery())).items).toMatchObject([
      {
        id: target.id,
        sources: ['lastfm'],
        playlists: [],
        scrobbles: 2,
      },
    ])
    expect(await getTrackDetail(source.id)).toBeNull()
  })

  it('skips an unchanged playlist and replaces a changed one, dropping tracks left in no playlist', async () => {
    await importAll({
      playlists: [chosen(OWNED, 'Morning'), chosen(SHARED, 'Shared')],
      likedSongs: false,
    })
    request.mockClear()
    await importAll({
      playlists: [chosen(OWNED, 'Morning')],
      likedSongs: false,
    })
    expect(requestedPaths()).not.toContain(`/v1/playlists/${OWNED}/items`)

    playlists[0] = { ...playlists[0], snapshot_id: 'owned-2', name: 'Mornings' }
    entries[OWNED] = [track('drive', { title: 'Night Drive - Other Remix' })]
    await importAll({
      playlists: [chosen(OWNED, 'Morning')],
      likedSongs: false,
    })
    // "Opening" stays through the other playlist; "Closing" is in none.
    expect(await titles()).toEqual([
      'Elsewhere',
      'Night Drive - Other Remix',
      'Opening',
    ])
    expect(
      (await listPlaylists()).map((item) => [item.name, item.trackCount]),
    ).toEqual([
      ['Mornings', 1],
      ['Shared', 2],
    ])
  })

  it('keeps the album members of a legacy playlist with the same name', async () => {
    await addAlbum('legacy-album', 'Legacy Album')
    await databaseClient
      .insert(schema.playlist)
      .values({ id: 'legacy-morning', name: 'Morning', kind: 'playlist' })
    await databaseClient
      .insert(schema.playlistItem)
      .values({ playlistId: 'legacy-morning', mediaItemId: 'legacy-album' })
    await importAll({
      playlists: [chosen(OWNED, 'Morning')],
      likedSongs: false,
    })

    const [morning] = await listPlaylists()
    expect(morning).toMatchObject({
      id: 'legacy-morning',
      source: 'spotify',
      trackCount: 3,
      albumCount: 1,
    })
    expect(await removeImportedPlaylist('legacy-morning')).toEqual({
      removedTracks: 3,
    })
    expect(await listPlaylists()).toMatchObject([
      { id: 'legacy-morning', source: null, trackCount: 0, albumCount: 1 },
    ])
    expect(await titles()).toEqual([])
  })

  it('removes an imported playlist and only the tracks in no other playlist', async () => {
    await importAll({
      playlists: [chosen(OWNED, 'Morning'), chosen(SHARED, 'Shared')],
      likedSongs: false,
    })
    const morning = (await listPlaylists()).find(
      (item) => item.name === 'Morning',
    )
    expect(await removeImportedPlaylist(morning?.id ?? '')).toEqual({
      removedTracks: 2,
    })
    expect(await titles()).toEqual(['Elsewhere', 'Opening'])
    await expect(removeImportedPlaylist('missing')).rejects.toMatchObject({
      response: { statusCode: 404 },
    })
  })

  it('keeps the failing save stage visible when playlist changes roll back', async () => {
    await pool.query(`
      create function reject_fixture_evidence() returns trigger language plpgsql as $$
      begin
        if new.operation = 'playlist-contents' and new.relationship_role = 'playlist_entry' then
          raise exception 'Fixture evidence write failed';
        end if;
        return new;
      end $$;
      create trigger reject_fixture_evidence before insert on catalog_observation
        for each row execute function reject_fixture_evidence()
    `)
    try {
      await importAll({
        playlists: [chosen(OWNED, 'Morning')],
        likedSongs: false,
      })
      const [job] = await tasks(SPOTIFY_PLAYLIST_IMPORT_TASK)
      expect(job).toMatchObject({
        status: 'failed',
        options: {
          progress: { pagesRead: 1, totalPages: 1 },
          activity: {
            stage: 'Saving track details and source evidence',
            done: 0,
            total: 1,
          },
        },
      })
      expect(await listPlaylists()).toHaveLength(0)
    } finally {
      await pool.query(
        'drop trigger reject_fixture_evidence on catalog_observation',
      )
      await pool.query('drop function reject_fixture_evidence()')
    }
  })

  it('stores nothing when a playlist is larger than one import reads', async () => {
    reportedTotal = SPOTIFY_PLAYLIST_ITEM_LIMIT + 1
    await importAll({
      playlists: [chosen(OWNED, 'Morning')],
      likedSongs: false,
    })
    const job = (await databaseClient.select().from(schema.scrapeJob)).find(
      (row) => row.options.task === SPOTIFY_PLAYLIST_IMPORT_TASK,
    )
    expect(job).toMatchObject({ status: 'failed' })
    expect(job?.errorMessage).toContain('more than 10,000 tracks')
    expect(await listPlaylists()).toEqual([])
    expect(
      await databaseClient
        .select()
        .from(schema.mediaItem)
        .where(eq(schema.mediaItem.mediaType, 'track')),
    ).toEqual([])
  })

  it('reports the pages an import has read while it runs', async () => {
    entries[OWNED] = Array.from({ length: 120 }, (_, index) =>
      track(`b${String(index).padStart(3, '0')}x`),
    )
    playlists[0] = { ...playlists[0], items: { total: 120 } }
    const seen: unknown[] = []
    const answer = request.getMockImplementation()
    request.mockImplementation(async (input, init) => {
      if (new URL(String(input)).pathname === `/v1/playlists/${OWNED}/items`) {
        const [job] = await tasks(SPOTIFY_PLAYLIST_IMPORT_TASK)
        seen.push(job?.options.progress)
      }
      if (!answer) throw new Error('Missing Spotify fixture')
      return answer(input, init)
    })
    await importAll({
      playlists: [chosen(OWNED, 'Morning')],
      likedSongs: false,
    })
    expect(seen).toEqual([
      { pagesRead: 0, totalPages: 3 },
      { pagesRead: 1, totalPages: 3 },
      { pagesRead: 2, totalPages: 3 },
    ])
    const done = { pagesRead: 3, totalPages: 3 }
    const [storedJob] = await tasks(SPOTIFY_PLAYLIST_IMPORT_TASK)
    const detail = await getJob(storedJob?.id ?? '')
    const timeline = detail?.logs.map(({ message }) => message).join('\n')
    for (const stage of [
      'Reading playlist tracks',
      'Matching playlist tracks to the library',
      'Saving track details and source evidence',
      'Saving playlist membership',
      'Playlist membership and source evidence saved.',
    ])
      expect(timeline).toContain(stage)
    expect(timeline).not.toContain('Linking tracks to albums')
    const [links] = await tasks(SPOTIFY_PLAYLIST_RECONCILIATION_TASK)
    expect(links?.status).toEqual('succeeded')
    expect(
      (await getJob(links?.id ?? ''))?.logs
        .map(({ message }) => message)
        .join('\n'),
    ).toContain('Linking tracks to albums')
    expect(
      (await getSpotifyPlaylists(USER_ID)).playlists[0]?.job,
    ).toMatchObject({ status: 'succeeded', progress: done })
    expect((await getSpotifyPlaylistImports()).jobs[OWNED]?.progress).toEqual(
      done,
    )
    const morning = await playlistId('Morning')
    const completedJob = (await getPlaylistDetail(morning, detailQuery())).sync
      .job
    expect(completedJob?.progress).toEqual(done)
    expect(completedJob).not.toHaveProperty('provider')
  })

  describe('pending playlist sync', () => {
    const selection = {
      playlists: [chosen(OWNED, 'Morning')],
      likedSongs: false,
    }
    const header = `/v1/playlists/${OWNED}`
    const items = `${header}/items`
    const mediaItemId = 'pending-fixture'
    const spotifyTrackId = spotifyId('pending')
    const one = { trackId: mediaItemId }
    const uri = `spotify:track:${spotifyTrackId}`
    let id = ''
    beforeEach(async () => {
      await importAll(selection)
      id = await playlistId('Morning')
      await databaseClient.insert(schema.mediaItem).values({
        id: mediaItemId,
        slug: mediaItemId,
        mediaType: 'track',
        title: 'Pending',
        inLibrary: false,
      })
      await databaseClient
        .insert(schema.libraryTrack)
        .values({ mediaItemId, spotifyTrackId })
      catalog.set(spotifyTrackId, track('pending'))
      request.mockClear()
    })

    const queue = async () => {
      await queueSpotifyPlaylistImports(selection, USER_ID)
      const queued = (await tasks(SPOTIFY_PLAYLIST_IMPORT_TASK)).find(
        (job) => job.status === 'queued',
      )
      if (!queued) throw new Error('Expected a queued playlist sync')
      return queued.id
    }
    const sync = async () => {
      const jobId = await queue()
      await processQueuedJobs()
      return getJob(jobId)
    }
    const stored = () =>
      databaseClient.query.playlist.findFirst({
        where: eq(schema.playlist.id, id),
      })
    const repeat = (copies: number) =>
      addPendingAdditions(USER_ID, id, {
        tracks: Array.from({ length: copies }, () => one),
        duplicates: 'again',
      })
    const externalEdit = (contents: Entry[]) => {
      playlists[0] = { ...playlists[0], snapshot_id: 'external-edit' }
      entries[OWNED] = contents
    }

    it('sends 250 repeats in three requests after the last addition with scheduling off', async () => {
      await repeat(250)
      expect(request).not.toHaveBeenCalled()
      const { sync: block } = await getPlaylistDetail(id, detailQuery())
      const due = Date.parse(block.nextScheduledAt ?? '')
      expect(block).toMatchObject({ schedule: 'off', pendingAdditions: 250 })
      expect(await queueDueSpotifyPlaylistSyncs(due - 1)).toBe(false)
      expect(await queueDueSpotifyPlaylistSyncs(due)).toBe(true)
      const job = (await tasks(SPOTIFY_PLAYLIST_IMPORT_TASK)).find(
        (row) => row.status === 'queued',
      )
      expect(job?.options.syncTrigger).toBe('pending')
      await processQueuedJobs()
      expect(await getJob(job?.id ?? '')).toMatchObject({
        status: 'succeeded',
        options: { exportedTracks: 250 },
      })
      expect(requestedPaths()).toEqual([header, items, items, items, header])
      expect(addedUris().map((batch) => batch.length)).toEqual([100, 100, 50])
      expect((await listPendingAdditions(id, ['sent'])).additions).toHaveLength(
        250,
      )
      expect((await stored())?.snapshotId).toBe(playlists[0]?.snapshot_id)
      request.mockClear()
      expect(await sync()).toMatchObject({
        status: 'succeeded',
        options: { syncTrigger: 'manual' },
      })
      expect(requestedPaths()).toEqual([header])
      externalEdit([track('closing')])
      request.mockClear()
      expect(await sync()).toMatchObject({ status: 'succeeded' })
      expect(requestedPaths()).toEqual([header, items])
      expect((await getPlaylistDetail(id, detailQuery())).trackCount).toBe(1)
    })

    it('imports a concurrent addition first and applies skip and again separately', async () => {
      await addPendingAdditions(USER_ID, id, { tracks: [one] })
      await repeat(1)
      externalEdit([track('pending'), track('closing')])
      expect(await sync()).toMatchObject({ status: 'succeeded' })
      expect(requestedPaths()).toEqual([header, items, items, header])
      expect(addedUris()).toEqual([[uri]])
      expect(
        (await listPendingAdditions(id, ['sent', 'skipped'])).additions.map(
          (row) => row.state,
        ),
      ).toEqual(['skipped', 'sent'])
      expect(
        (await getPlaylistDetail(id, detailQuery())).items.items.map(
          (row) => row.position,
        ),
      ).toEqual([1, 2, 3])
    })

    it('preserves local additions through a remote reorder and a mid-send 429', async () => {
      await repeat(101)
      externalEdit([track('closing'), track('opening')])
      additionFailure = (call) =>
        call === 2
          ? { status: 429, applied: false }
          : { status: 201, applied: true }
      expect(await sync()).toMatchObject({ status: 'failed' })
      expect(requestedPaths()).toEqual([header, items, items, items])
      expect((await listPendingAdditions(id, ['sent'])).additions).toHaveLength(
        100,
      )
      expect((await listPendingAdditions(id)).additions).toMatchObject([
        { state: 'pending', attemptedAt: null },
      ])
      expect((await stored())?.snapshotId).toBeNull()
      expect(await queueDueSpotifyPlaylistSyncs(Date.now() + DAY)).toBe(false)
      request.mockClear()
      expect(await sync()).toMatchObject({ status: 'succeeded' })
      expect(addedUris()).toEqual([[uri]])
      expect((await listPendingAdditions(id, ['sent'])).additions).toHaveLength(
        101,
      )
    })

    it.each([false, true])(
      'settles a lost answer for repeats when applied is %s',
      async (applied) => {
        await repeat(2)
        additionFailure = () => ({ status: 503, applied })
        expect(await sync()).toMatchObject({ status: 'failed' })
        expect(requestedPaths()).toEqual([header, items])
        expect((await listPendingAdditions(id)).additions).toHaveLength(2)
        request.mockClear()
        additionFailure = () => ({ status: 201, applied: true })
        expect(await sync()).toMatchObject({ status: 'succeeded' })
        expect(requestedPaths()).toEqual(
          applied ? [header, items] : [header, items, header],
        )
        expect(addedUris()).toEqual(applied ? [] : [[uri, uri]])
        expect(
          (await listPendingAdditions(id, ['sent'])).additions,
        ).toHaveLength(2)
      },
    )

    it('reconciles a lost POST by edition after a confirmed alternate Spotify append', async () => {
      // The actual playlist import stored two copies of the original.
      const original = spotifyId('opening')
      const alternate = spotifyId('playingEdition')
      const recording = await databaseClient.query.libraryTrack.findFirst({
        where: eq(schema.libraryTrack.spotifyTrackId, original),
      })
      if (!recording) throw new Error('Missing imported recording')
      const trackId = recording.mediaItemId
      const copies = (key: string) =>
        entryIds(entries[OWNED] ?? []).filter((item) => item === key).length
      expect(copies(original)).toBe(2)
      catalog.set(original, track('opening', { title: 'Opening' }))
      albumTrack(alternate, 'Opening', 1)

      // The player can use an edition linked by a stored ISRC lookup.
      const code = 'QZFX22800032'
      await databaseClient.insert(schema.providerReference).values({
        id: randomUUID(),
        mediaItemId: trackId,
        provider: 'tidal',
        referenceType: 'isrc',
        externalId: code,
      })
      await databaseClient.insert(schema.spotifyCodeLookup).values({
        codeType: 'isrc',
        code,
        spotifyId: alternate,
        result: {
          spotifyId: alternate,
          url: `https://open.spotify.com/track/${alternate}`,
          title: 'Opening',
          artists: ['The Examples'],
          albumName: 'Added Album',
          spotifyAlbumId: ADDED_ALBUM,
          artworkUrl: null,
          durationSec: null,
          trackCount: null,
        },
        searchedAt: new Date(),
      })
      await addPendingAdditions(USER_ID, id, {
        tracks: [{ trackId, spotifyTrackId: alternate }],
        duplicates: 'again',
      })
      expect(await sync()).toMatchObject({ status: 'succeeded' })
      expect(addedUris()).toEqual([[`spotify:track:${alternate}`]])
      expect(copies(alternate)).toBe(1)
      expect((await stored())?.snapshotId).toBe(playlists[0]?.snapshot_id)
      request.mockClear()
      const detail = await getPlaylistDetail(id, detailQuery())
      expect(detail.items.totalCount).toBe(5)
      expect(detail.items.items.map((item) => item.position)).toEqual([
        1, 2, 3, 6, 7,
      ])
      expect(
        await storedSpotifyOccurrences(id, [original, alternate], new Map()),
      ).toEqual(
        new Map([
          [original, 2],
          [alternate, 1],
        ]),
      )
      expect(
        await addPendingAdditions(USER_ID, id, {
          tracks: [{ trackId }, { trackId, spotifyTrackId: alternate }],
          duplicates: 'skip',
        }),
      ).toMatchObject({ added: 0, skipped: 2 })
      expect(request).not.toHaveBeenCalled()

      await addPendingAdditions(USER_ID, id, {
        tracks: [{ trackId }],
        duplicates: 'again',
      })
      additionFailure = () => ({ status: 503, applied: true })
      expect(await sync()).toMatchObject({ status: 'failed' })
      expect(requestedPaths()).toEqual([header, items])
      expect(addedUris()).toEqual([[`spotify:track:${original}`]])
      expect(copies(original)).toBe(3)
      const pending =
        await databaseClient.query.playlistPendingAddition.findFirst({
          where: eq(schema.playlistPendingAddition.state, 'pending'),
        })
      expect
        .soft(pending)
        .toMatchObject({ spotifyTrackId: original, heldBefore: 2 })
      request.mockClear()
      additionFailure = () => ({ status: 201, applied: true })
      expect(await sync()).toMatchObject({ status: 'succeeded' })
      expect.soft(addedUris()).toEqual([])
      expect(copies(original)).toBe(3)
      expect(copies(alternate)).toBe(1)
      expect((await listPendingAdditions(id)).additions).toHaveLength(0)
    })

    it.each([1, 100])(
      'reconciles a lost POST after Undo removes the occurrence before %i later repeats',
      async (later) => {
        await repeat(100)
        const earlier = await repeat(1)
        if (earlier.outcome !== 'added') throw new Error('Missing Undo batch')
        await repeat(later)
        const send = request.getMockImplementation()
        if (!send) throw new Error('Missing mock provider')
        // The first POST is already claimed. Undo #101 before its batch
        // is claimed, then lose the answer for the last accepted POST.
        const lostAt = later === 1 ? 2 : 3
        additionFailure = (call) => ({
          status: call === lostAt ? 503 : 201,
          applied: true,
        })
        let undone = 0
        request.mockImplementation(async (input, init) => {
          const response = await send(input, init)
          if (init?.method === 'POST' && !undone)
            undone = (await undoPendingAddition(id, earlier.batchId)).removed
          return response
        })
        expect(await sync()).toMatchObject({ status: 'failed' })
        expect(undone).toBe(1)
        expect(addedUris().map((batch) => batch.length)).toEqual(
          later === 1 ? [100, 1] : [100, 99, 1],
        )
        const pending =
          await databaseClient.query.playlistPendingAddition.findMany({
            where: eq(schema.playlistPendingAddition.state, 'pending'),
          })
        expect.soft(pending.map((row) => row.heldBefore)).toEqual([99 + later])
        request.mockClear()
        expect(await sync()).toMatchObject({ status: 'succeeded' })
        expect.soft(addedUris()).toEqual([])
        expect(
          entryIds(entries[OWNED] ?? []).filter(
            (trackId) => trackId === spotifyTrackId,
          ),
        ).toHaveLength(100 + later)
        expect((await listPendingAdditions(id)).additions).toHaveLength(0)
      },
    )

    it.each([201, 503])(
      'expands a missing album in place and imports unlinked tracks after HTTP %i',
      async (status) => {
        const first = spotifyId('unlistedA')
        const second = spotifyId('unlistedB')
        await addAlbum('pending-album', 'Pending album', {
          spotifyAlbumId: ADDED_ALBUM,
        })
        albumTracks[ADDED_ALBUM] = [
          albumTrack(first, 'First', 1),
          albumTrack(second, 'Second', 2),
        ]
        await addPendingAdditions(USER_ID, id, {
          albumId: 'pending-album',
          duplicates: 'again',
        })
        await repeat(1)
        additionFailure = () => ({ status, applied: true })
        expect(await sync()).toMatchObject({
          status: status === 201 ? 'succeeded' : 'failed',
        })
        expect(addedUris()).toEqual([
          [`spotify:track:${first}`, `spotify:track:${second}`, uri],
        ])
        expect(requestedPaths()).toEqual([
          header,
          `/v1/albums/${ADDED_ALBUM}/tracks`,
          items,
          ...(status === 201 ? [header] : []),
        ])
        if (status === 201) expect((await stored())?.snapshotId).toBeNull()
        request.mockClear()
        expect(await sync()).toMatchObject({ status: 'succeeded' })
        expect(requestedPaths()).toEqual([header, items])
        expect(
          (await listPendingAdditions(id, ['sent'])).additions,
        ).toHaveLength(3)
        expect((await listPendingAdditions(id)).additions).toHaveLength(0)
        expect(entryIds(entries[OWNED] ?? []).slice(-3)).toEqual([
          first,
          second,
          spotifyTrackId,
        ])
      },
    )

    it('stops after a cancellation during a successful request and keeps the unsent tail', async () => {
      await repeat(101)
      const jobId = await queue()
      const send = request.getMockImplementation()
      if (!send) throw new Error('Missing mock provider')
      request.mockImplementation(async (input, init) => {
        const result = await send(input, init)
        if (init?.method === 'POST')
          await bulkCancelJobs(
            { jobIds: [jobId], confirmRunning: true },
            USER_ID,
          )
        return result
      })
      await processQueuedJobs()
      expect(await getJob(jobId)).toMatchObject({ status: 'cancelled' })
      expect(requestedPaths()).toEqual([header, items])
      expect((await listPendingAdditions(id, ['sent'])).additions).toHaveLength(
        100,
      )
      expect((await listPendingAdditions(id)).additions).toHaveLength(1)
    })

    it('does not send when Spotify removes editing access', async () => {
      await repeat(1)
      playlists[0] = { ...playlists[0], owner: { id: 'another' } }
      expect(await sync()).toMatchObject({ status: 'failed' })
      expect(requestedPaths()).toEqual([header])
      expect((await stored())?.spotifyEditable).toBe(false)
      expect((await listPendingAdditions(id)).additions).toMatchObject([
        { state: 'not-sent', error: expect.any(String) },
      ])
    })

    const changeRecording = async () => {
      await databaseClient
        .update(schema.libraryTrack)
        .set({ spotifyTrackId: spotifyId('different') })
        .where(eq(schema.libraryTrack.mediaItemId, mediaItemId))
    }
    const membership = () =>
      databaseClient.query.playlistItem.findFirst({
        where: eq(schema.playlistItem.mediaItemId, mediaItemId),
      })

    it.each(['cancel', 'undo'])(
      'removes a not-sent recording after an identity change with %s',
      async (action) => {
        await repeat(1)
        await changeRecording()
        expect(await sync()).toMatchObject({ status: 'succeeded' })
        expect(requestedPaths()).toEqual([header])
        const [row] = (await listPendingAdditions(id)).additions
        if (!row) throw new Error('Missing not-sent recording')
        expect(row).toMatchObject({
          state: 'not-sent',
          attemptedAt: null,
          error: expect.any(String),
        })
        request.mockClear()
        expect(await membership()).toMatchObject({ playlistId: id })
        const add = () =>
          addPendingAdditions(USER_ID, id, {
            tracks: [one],
            duplicates: 'skip',
          })
        expect(await add()).toMatchObject({ added: 0, skipped: 1 })
        const result =
          action === 'cancel'
            ? await cancelPendingAddition(id, row.id)
            : await undoPendingAddition(id, row.batchId)
        expect.soft(result).toEqual({ removed: 1, kept: 0 })
        expect.soft((await listPendingAdditions(id)).additions).toHaveLength(0)
        expect.soft(await membership()).toBeUndefined()
        expect(await add()).toMatchObject({ added: 1, skipped: 0 })
        expect(request).not.toHaveBeenCalled()
      },
    )

    it('keeps a not-sent recording after an identity change if a POST was attempted', async () => {
      await repeat(1)
      additionFailure = () => ({ status: 503, applied: false })
      expect(await sync()).toMatchObject({ status: 'failed' })
      expect(addedUris()).toEqual([[uri]])
      await changeRecording()
      request.mockClear()
      expect(await sync()).toMatchObject({ status: 'succeeded' })
      expect(requestedPaths()).toEqual([header])
      const [row] = (await listPendingAdditions(id)).additions
      if (!row) throw new Error('Missing attempted recording')
      expect(row).toMatchObject({
        state: 'not-sent',
        attemptedAt: expect.any(String),
      })
      request.mockClear()
      expect(await cancelPendingAddition(id, row.id)).toEqual({
        removed: 0,
        kept: 1,
      })
      expect(await undoPendingAddition(id, row.batchId)).toEqual({
        removed: 0,
        kept: 1,
      })
      expect(await membership()).toMatchObject({ playlistId: id })
      expect(request).not.toHaveBeenCalled()
    })

    it('honours the header total when the playlist has reached its limit', async () => {
      await repeat(1)
      entries[OWNED] = Array.from({ length: SPOTIFY_PLAYLIST_ITEM_LIMIT }, () =>
        track('opening'),
      )
      expect(await sync()).toMatchObject({ status: 'succeeded' })
      expect(requestedPaths()).toEqual([header])
      expect((await listPendingAdditions(id)).additions).toMatchObject([
        { state: 'not-sent', error: expect.stringContaining('limit') },
      ])
    })

    it('leaves a mismatched confirmation for a full import and never resends the accepted row', async () => {
      await repeat(1)
      additionFailure = () => {
        entries[OWNED]?.push(track('concurrent'))
        return { status: 201, applied: true }
      }
      expect(await sync()).toMatchObject({ status: 'succeeded' })
      expect(requestedPaths()).toEqual([header, items, header])
      expect((await stored())?.snapshotId).toBeNull()
      request.mockClear()
      expect(await sync()).toMatchObject({ status: 'succeeded' })
      expect(requestedPaths()).toEqual([header, items])
      expect((await listPendingAdditions(id)).additions).toHaveLength(0)
    })
  })

  it('imports a playlist again on its schedule and counts an unchanged playlist as checked', async () => {
    await importAll({ playlists: [chosen(OWNED, 'Morning')], likedSongs: true })
    const morning = await playlistId('Morning')
    // Schedules are off until set.
    expect(await queueDueSpotifyPlaylistSyncs(Date.now() + 400 * DAY)).toBe(
      false,
    )
    const summary = await updatePlaylistSyncSchedule(morning, 'daily', USER_ID)
    expect(summary.sync).toMatchObject({
      syncable: true,
      schedule: 'daily',
      job: { status: 'succeeded' },
    })
    const checkedAt = Date.parse(summary.sync.lastCheckedAt ?? '')
    const due = Date.parse(summary.sync.nextScheduledAt ?? '')
    expect(due - checkedAt).toBe(DAY)
    expect(await queueDueSpotifyPlaylistSyncs(due - 1000)).toBe(false)
    expect(await queueDueSpotifyPlaylistSyncs(due)).toBe(true)
    // A queued import is not queued again.
    expect(await queueDueSpotifyPlaylistSyncs(due)).toBe(false)
    expect(
      (await tasks(SPOTIFY_PLAYLIST_IMPORT_TASK)).filter(
        (job) => job.status === 'queued',
      ),
    ).toHaveLength(1)
    expect(
      (await getPlaylistDetail(morning, detailQuery())).sync,
    ).toMatchObject({ nextScheduledAt: null, job: { status: 'queued' } })
    await new Promise((resolve) => setTimeout(resolve, 5))
    request.mockClear()
    const waiting = (await tasks(SPOTIFY_PLAYLIST_IMPORT_TASK)).find(
      (job) => job.status === 'queued',
    )
    if (!waiting) throw new Error('Missing scheduled playlist check')
    expect(waiting.options.syncTrigger).toBe('schedule')
    const blocker = await pool.connect()
    try {
      await blocker.query('select pg_advisory_lock(614106)')
      const recordOutcome = vi.fn(async () => undefined)
      await processQueuedJobById(waiting.id, 'spotify', {
        canContinue: async () => true,
        recordOutcome,
      })
      expect(await getJob(waiting.id)).toMatchObject({
        status: 'queued',
        options: { unchangedPlaylist: { snapshotId: 'owned-1' } },
      })
      expect(recordOutcome).toHaveBeenCalledWith('success')
    } finally {
      await blocker.query('select pg_advisory_unlock(614106)')
      blocker.release()
    }
    await processQueuedJobs()
    // Unchanged: one request for the playlist and none for its tracks.
    expect(requestedPaths()).toEqual([`/v1/playlists/${OWNED}`])
    const checked = await getPlaylistDetail(morning, detailQuery())
    expect(checked.importedAt).toBe(summary.importedAt)
    expect(Date.parse(checked.sync.lastCheckedAt ?? '')).toBeGreaterThan(
      checkedAt,
    )
    expect(await queueDueSpotifyPlaylistSyncs(due)).toBe(false)

    // A changed playlist is read again on the next due check.
    playlists[0] = { ...playlists[0], snapshot_id: 'owned-2' }
    entries[OWNED] = [track('drive', { title: 'Night Drive - Other Remix' })]
    const next = Date.parse(checked.sync.nextScheduledAt ?? '')
    expect(await queueDueSpotifyPlaylistSyncs(next)).toBe(true)
    await processQueuedJobs()
    expect((await getPlaylistDetail(morning, detailQuery())).trackCount).toBe(1)
  })

  it('queues nothing while Spotify cools down or after a failed import', async () => {
    await importAll({
      playlists: [chosen(OWNED, 'Morning')],
      likedSongs: false,
    })
    const morning = await playlistId('Morning')
    const { sync } = await updatePlaylistSyncSchedule(morning, '1h', USER_ID)
    const due = Date.parse(sync.nextScheduledAt ?? '')
    await databaseClient.insert(schema.providerRequestState).values({
      provider: 'spotify',
      cooldownUntil: new Date(Date.now() + DAY),
    })
    expect(await queueDueSpotifyPlaylistSyncs(due)).toBe(false)
    await databaseClient.delete(schema.providerRequestState)

    playlists[0] = { ...playlists[0], snapshot_id: 'owned-2' }
    reportedTotal = SPOTIFY_PLAYLIST_ITEM_LIMIT + 1
    await queueSpotifyPlaylistImports(
      { playlists: [chosen(OWNED, 'Morning')], likedSongs: false },
      USER_ID,
    )
    await processQueuedJobs()
    expect(
      (await getPlaylistDetail(morning, detailQuery())).sync,
    ).toMatchObject({ nextScheduledAt: null, job: { status: 'failed' } })
    expect(await queueDueSpotifyPlaylistSyncs(due + 365 * DAY)).toBe(false)
    await expect(
      updatePlaylistSyncSchedule('missing', 'daily', USER_ID),
    ).rejects.toMatchObject({ response: { statusCode: 404 } })
  })

  it('returns a playlist with its entries in playlist order, a page at a time', async () => {
    await addAlbum('legacy-album', 'Legacy Album')
    await databaseClient
      .insert(schema.playlist)
      .values({ id: 'legacy-morning', name: 'Morning', kind: 'playlist' })
    await databaseClient.insert(schema.playlistItem).values({
      playlistId: 'legacy-morning',
      mediaItemId: 'legacy-album',
      position: 1,
    })
    await importAll({
      playlists: [chosen(OWNED, 'Morning')],
      likedSongs: false,
    })

    await databaseClient
      .update(schema.libraryTrack)
      .set({ scrobbleCount: 17 })
      .where(eq(schema.libraryTrack.spotifyTrackId, spotifyId('closing')))
    const first = await getPlaylistDetail(
      'legacy-morning',
      detailQuery({ size: 2 }),
    )
    expect(first).toMatchObject({
      id: 'legacy-morning',
      source: 'spotify',
      trackCount: 3,
      albumCount: 1,
      acceptsAdditions: true,
      sync: { syncable: true, schedule: 'off', nextScheduledAt: null },
      items: {
        page: 1,
        size: 2,
        totalCount: 5,
        pageCount: 3,
        maxScrobbles: 17,
      },
    })
    const opening = await getPlaylistDetail(
      'legacy-morning',
      detailQuery({ size: 1, q: 'Opening' }),
    )
    expect(opening.items.maxScrobbles).toBe(0)
    const summarize = (detail: typeof first) =>
      detail.items.items.map((entry) =>
        entry.kind === 'track'
          ? [entry.kind, entry.position, entry.track.title, entry.addedAt]
          : [entry.kind, entry.position, entry.album.title, entry.addedAt],
      )
    expect(summarize(first)).toEqual([
      ['track', 1, 'Opening', '2024-03-01T10:00:00.000Z'],
      ['track', 2, 'Night Drive - Other Remix', '2024-03-01T10:00:00.000Z'],
    ])
    expect(first.items.items[0]).toMatchObject({
      track: { spotifyTrackId: spotifyId('opening') },
    })
    const second = await getPlaylistDetail(
      'legacy-morning',
      detailQuery({ size: 2, page: 2 }),
    )
    expect(second.items.maxScrobbles).toBeUndefined()
    expect(summarize(second)).toEqual([
      ['track', 3, 'Closing', '2024-03-01T10:00:00.000Z'],
      ['track', 6, 'Opening', '2023-01-01T00:00:00.000Z'],
    ])
    const third = await getPlaylistDetail(
      'legacy-morning',
      detailQuery({ size: 2, page: 3 }),
    )
    expect(third.items.items[0]).toMatchObject({
      album: { id: 'legacy-album', artists: ['The Examples'] },
    })
    const filtered = await getPlaylistDetail(
      'legacy-morning',
      detailQuery({ q: 'THE EXAMPLES', kind: 'track', size: 1, page: 3 }),
    )
    expect(filtered.items).toMatchObject({ totalCount: 4, pageCount: 4 })
    expect(summarize(filtered)).toEqual([
      ['track', 3, 'Closing', '2024-03-01T10:00:00.000Z'],
    ])
    for (const q of ['LEGACY', 'the examples']) {
      const albums = await getPlaylistDetail(
        'legacy-morning',
        detailQuery({ q, kind: 'album', size: 1 }),
      )
      expect(albums.items.totalCount).toBe(1)
      expect(summarize(albums)).toEqual([['album', 1, 'Legacy Album', null]])
    }
    const bothKinds = await getPlaylistDetail(
      'legacy-morning',
      detailQuery({
        kinds: JSON.stringify(['track', 'album']),
        size: 1,
        page: 5,
      }),
    )
    expect(bothKinds.items).toMatchObject({ totalCount: 5, pageCount: 5 })
    expect(summarize(bothKinds)).toEqual([['album', 1, 'Legacy Album', null]])
    const onlyAlbums = await getPlaylistDetail(
      'legacy-morning',
      detailQuery({ kinds: ['album'], size: 1 }),
    )
    expect(onlyAlbums.items.totalCount).toBe(1)
    expect(summarize(onlyAlbums)).toEqual([['album', 1, 'Legacy Album', null]])
    const albumSearch = await getPlaylistDetail(
      'legacy-morning',
      detailQuery({ q: 'Second Album', kind: 'track' }),
    )
    expect(albumSearch.items.items).toHaveLength(1)
    expect(albumSearch.items.items[0]).toMatchObject({
      track: { title: 'Closing' },
    })
    const titleSearch = await getPlaylistDetail(
      'legacy-morning',
      detailQuery({ q: 'CLOSING', size: 1 }),
    )
    expect(titleSearch.items).toMatchObject({ totalCount: 1, pageCount: 1 })
    expect(summarize(titleSearch)).toEqual([
      ['track', 3, 'Closing', '2024-03-01T10:00:00.000Z'],
    ])
    const literal = await getPlaylistDetail(
      'legacy-morning',
      detailQuery({ q: '%' }),
    )
    expect(literal.items).toMatchObject({
      totalCount: 0,
      pageCount: 0,
      items: [],
    })
    expect(first.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)
    const ascending = await getPlaylistDetail(
      'legacy-morning',
      detailQuery({ size: 1, sortBy: 'title', direction: 'asc' }),
    )
    expect(summarize(ascending)).toEqual([
      ['track', 3, 'Closing', '2024-03-01T10:00:00.000Z'],
    ])
    const nextTitle = await getPlaylistDetail(
      'legacy-morning',
      detailQuery({ size: 1, page: 2, sortBy: 'title', direction: 'asc' }),
    )
    expect(summarize(nextTitle)).toEqual([['album', 1, 'Legacy Album', null]])
    const descending = await getPlaylistDetail(
      'legacy-morning',
      detailQuery({ size: 1, sortBy: 'title', direction: 'desc' }),
    )
    expect(summarize(descending)).toEqual([
      ['track', 1, 'Opening', '2024-03-01T10:00:00.000Z'],
    ])
    for (const sortBy of PlaylistEntrySortSchema.options) {
      for (const direction of ['asc', 'desc']) {
        const sorted = await getPlaylistDetail(
          'legacy-morning',
          detailQuery({ sortBy, direction }),
        )
        expect(sorted.items.totalCount).toBe(5)
        expect(sorted.items.items).toHaveLength(5)
        if (sortBy === 'added')
          expect(sorted.items.items.at(-1)?.addedAt).toBeNull()
      }
    }
    await expect(
      getPlaylistDetail('missing', detailQuery()),
    ).rejects.toMatchObject({ response: { statusCode: 404 } })
  })

  it('groups playlist entries by library album before searching, sorting and paging', async () => {
    await addAlbum('zebra-album', 'Zebra Album')
    await addAlbum('alpha-album', 'Alpha Album')
    await addAlbum('legacy-release', 'Library % Album')
    await databaseClient.insert(schema.artist).values({
      id: 'alpha-artist',
      name: 'Quiet Hours',
    })
    await databaseClient.insert(schema.mediaCredit).values({
      mediaItemId: 'alpha-album',
      artistId: 'alpha-artist',
      role: 'artist',
    })
    const trackIds = ['first-track', 'second-track', 'unlinked-track']
    await databaseClient
      .insert(schema.mediaItem)
      .values(
        trackIds.map((id) => ({ id, slug: id, title: id, mediaType: 'track' })),
      )
    await databaseClient.insert(schema.libraryTrack).values([
      { mediaItemId: 'first-track', albumMediaItemId: 'zebra-album' },
      { mediaItemId: 'second-track', albumMediaItemId: 'zebra-album' },
      {
        mediaItemId: 'unlinked-track',
        albumName: 'Outside Release',
        spotifyAlbumId: spotifyId('outside'),
      },
    ])
    await databaseClient.insert(schema.track).values({
      id: 'alpha-track-1',
      albumMediaItemId: 'alpha-album',
      trackMediaItemId: 'second-track',
      title: 'second-track',
      position: 1,
    })
    const playlistId = 'fixture-album-entries'
    await databaseClient.insert(schema.playlist).values({
      id: playlistId,
      name: 'Album Entries',
      kind: 'playlist',
    })
    const firstAdded = new Date('2024-03-01T10:00:00Z')
    await databaseClient.insert(schema.playlistItem).values([
      {
        playlistId,
        mediaItemId: 'first-track',
        position: 2,
        addedAt: firstAdded,
      },
      {
        playlistId,
        mediaItemId: 'second-track',
        position: 4,
        addedAt: new Date('2023-01-01T00:00:00Z'),
      },
      { playlistId, mediaItemId: 'unlinked-track', position: 5 },
      { playlistId, mediaItemId: 'zebra-album', position: 7 },
      { playlistId, mediaItemId: 'legacy-release', position: 10 },
    ])

    const raw = await getPlaylistDetail(playlistId, detailQuery())
    expect(
      raw.items.items.map((entry) => [entry.kind, entry.position]),
    ).toEqual([
      ['track', 2],
      ['track', 4],
      ['track', 5],
      ['album', 7],
      ['album', 10],
    ])
    const grouped = (input: Record<string, unknown> = {}) =>
      getPlaylistDetail(playlistId, detailQuery({ groupBy: 'album', ...input }))
    const first = await grouped({ size: 1 })
    expect(first.items).toMatchObject({
      totalCount: 3,
      pageCount: 3,
      items: [
        {
          kind: 'album',
          position: 2,
          addedAt: firstAdded.toISOString(),
          album: { id: 'zebra-album' },
        },
      ],
    })
    expect((await grouped({ page: 2, size: 1 })).items.items).toMatchObject([
      { kind: 'album', position: 4, album: { id: 'alpha-album' } },
    ])
    expect(
      (await grouped({ sortBy: 'title', size: 1 })).items.items,
    ).toMatchObject([{ kind: 'album', album: { id: 'alpha-album' } }])
    expect((await grouped({ q: 'quiet hours' })).items.items).toMatchObject([
      { kind: 'album', album: { id: 'alpha-album' } },
    ])
    expect((await grouped({ q: '%' })).items.items).toMatchObject([
      { kind: 'album', album: { id: 'legacy-release' } },
    ])
    expect((await grouped({ q: 'outside release' })).items.totalCount).toBe(0)
    expect((await grouped({ kinds: ['track'] })).items.totalCount).toBe(0)
    expect(request).not.toHaveBeenCalled()
  })

  it.each([true, false])(
    'appends one track without downloading or importing a stale playlist (saved version %s)',
    async (versioned) => {
      await importAll({
        playlists: [chosen(OWNED, 'Morning'), chosen(SHARED, 'Shared')],
        likedSongs: false,
      })
      const morning = await playlistId('Morning')
      if (!versioned)
        await databaseClient
          .delete(schema.catalogObservation)
          .where(eq(schema.catalogObservation.targetId, morning))
      const item = (await listTracks(trackQuery())).items.find(
        (item) => item.title === 'Elsewhere',
      )
      if (!item) throw new Error('Expected imported fixture track')
      catalog.set(
        spotifyId('other'),
        track('other', { title: 'Elsewhere', artists: ['Someone Else'] }),
      )
      request.mockClear()
      const queued = await queueSpotifyTrackPlaylistAddition(
        item.id,
        { playlistId: morning },
        USER_ID,
      )
      expect(
        (
          await queueSpotifyTrackPlaylistAddition(
            item.id,
            { playlistId: morning },
            USER_ID,
          )
        ).job.jobId,
      ).toBe(queued.job.jobId)
      expect(request).not.toHaveBeenCalled()
      operations.jobIds.length = 0
      await databaseClient
        .update(schema.playlist)
        .set({ snapshotId: 'out-of-date' })
        .where(eq(schema.playlist.id, morning))
      logQuery.mockClear()
      await processQueuedJobs()
      expect(
        request.mock.calls.map(([, init]) => init?.method ?? 'GET'),
      ).toEqual(['POST'])
      expect(
        logQuery.mock.calls.some(([statement]) => statement.includes('614106')),
      ).toBe(false)
      expect(addedUris()).toEqual([[`spotify:track:${spotifyId('other')}`]])
      const addition = await getJob(queued.job.jobId)
      expect(addition).toMatchObject({
        status: 'succeeded',
        options: { added: 1, alreadyPresent: 0, importJobId: null },
      })
      expect(operations.jobIds).toEqual([queued.job.jobId])
      expect(
        (await getPlaylistDetail(morning, detailQuery())).items.items.at(-1),
      ).toMatchObject({
        kind: 'track',
        track: { id: item.id },
      })
      expect(
        (await getTrackDetail(item.id))?.playlists.map((item) => item.name),
      ).toEqual(['Morning', 'Shared'])
      expect(await listSpotifyTrackPlaylistAdditions(item.id)).toMatchObject({
        additions: [
          {
            trackId: item.id,
            playlistId: morning,
            job: { status: 'succeeded' },
          },
        ],
      })
      request.mockClear()
      await queueSpotifyTrackPlaylistAddition(
        item.id,
        { playlistId: morning },
        USER_ID,
      )
      await processQueuedJobs()
      // A later explicit add is a separate request, even for the same song.
      expect(addedUris()).toEqual([[`spotify:track:${spotifyId('other')}`]])
      expect(requestedPaths()).toEqual([`/v1/playlists/${OWNED}/items`])
      const detail = await getPlaylistDetail(morning, detailQuery())
      expect(detail.items.items.slice(-2)).toMatchObject([
        { kind: 'track', track: { id: item.id } },
        { kind: 'track', track: { id: item.id } },
      ])
    },
  )

  it('checks a track against the stored playlist only', async () => {
    await importAll({
      playlists: [chosen(OWNED, 'Morning'), chosen(SHARED, 'Shared')],
      likedSongs: false,
    })
    const morning = await playlistId('Morning')
    const tracks = (await listTracks(trackQuery())).items
    const opening = tracks.find((item) => item.title === 'Opening')
    const elsewhere = tracks.find((item) => item.title === 'Elsewhere')
    if (!opening || !elsewhere) throw new Error('Expected imported fixtures')
    request.mockClear()
    expect(
      await checkSpotifyTrackPlaylistAddition(opening.id, {
        playlistId: morning,
      }),
    ).toEqual({
      total: 1,
      present: 1,
      sample: [{ id: opening.id, title: 'Opening', creator: null }],
    })
    expect(
      await checkSpotifyTrackPlaylistAddition(elsewhere.id, {
        playlistId: morning,
      }),
    ).toEqual({ total: 1, present: 0, sample: [] })
    expect(request).not.toHaveBeenCalled()
  })

  it('retries a track from its own record without reading the playlist', async () => {
    await importAll({
      playlists: [chosen(OWNED, 'Morning')],
      likedSongs: false,
    })
    const morning = await playlistId('Morning')
    const OPENING = spotifyId('opening')
    const copies = () =>
      entryIds(entries[OWNED] ?? []).filter((id) => id === OPENING).length
    const before = copies()
    // The Spotify stand-in adds only tracks it knows.
    albumTrack(OPENING, 'Opening', 1)
    const item = (await listTracks(trackQuery())).items.find(
      (item) => item.title === 'Opening',
    )
    if (!item) throw new Error('Expected imported fixture track')
    // Spotify refuses the request with a 4xx answer, so nothing was added and
    // the retry sends it again.
    additionFailure = () => ({ status: 400, applied: false })
    const refused = await queueSpotifyTrackPlaylistAddition(
      item.id,
      { playlistId: morning },
      USER_ID,
    )
    await processQueuedJobs()
    expect(await getJob(refused.job.jobId)).toMatchObject({ status: 'failed' })
    additionFailure = () => ({ status: 201, applied: true })
    // The refused request backs Spotify off; a manual retry comes after it.
    await databaseClient.delete(schema.providerRequestState)
    request.mockClear()
    const added = await retryJob(refused.job.jobId, USER_ID, false)
    await processQueuedJobs()
    expect(await getJob(added.id)).toMatchObject({
      status: 'succeeded',
      errorMessage: null,
    })
    expect(requestedPaths()).toEqual([`/v1/playlists/${OWNED}/items`])
    expect(addedUris()).toEqual([[`spotify:track:${OPENING}`]])
    expect(copies()).toBe(before + 1)

    // A 5xx answer can follow an applied change: the retry stops without
    // sending or reading anything.
    additionFailure = () => ({ status: 500, applied: true })
    const lost = await queueSpotifyTrackPlaylistAddition(
      item.id,
      { playlistId: morning },
      USER_ID,
    )
    await processQueuedJobs()
    expect(await getJob(lost.job.jobId)).toMatchObject({ status: 'failed' })
    additionFailure = () => ({ status: 201, applied: true })
    request.mockClear()
    const retry = await retryJob(lost.job.jobId, USER_ID, false)
    await processQueuedJobs()
    expect(request).not.toHaveBeenCalled()
    expect(await getJob(retry.id)).toMatchObject({
      status: 'failed',
      errorMessage: expect.stringContaining('before adding it again'),
    })
    expect(copies()).toBe(before + 2)

    // Retrying the retry that stopped stops too: it kept the record.
    await databaseClient.delete(schema.providerRequestState)
    request.mockClear()
    const again = await retryJob(retry.id, USER_ID, false)
    await processQueuedJobs()
    expect(request).not.toHaveBeenCalled()
    expect(await getJob(again.id)).toMatchObject({
      status: 'failed',
      errorMessage: expect.stringContaining('before adding it again'),
    })
    expect(copies()).toBe(before + 2)

    // A retry cancelled while queued saved nothing; retrying it reads the
    // record further back and stops as well.
    const cancelled = await retryJob(again.id, USER_ID, false)
    await bulkCancelJobs(
      { jobIds: [cancelled.id], confirmRunning: false },
      USER_ID,
    )
    request.mockClear()
    const last = await retryJob(cancelled.id, USER_ID, false)
    await processQueuedJobs()
    expect(request).not.toHaveBeenCalled()
    expect(await getJob(last.id)).toMatchObject({
      status: 'failed',
      errorMessage: expect.stringContaining('before adding it again'),
    })
    expect(copies()).toBe(before + 2)
  })

  it('queues and appends the recording a track without its own Spotify ID plays', async () => {
    await importAll({
      playlists: [chosen(OWNED, 'Morning')],
      likedSongs: false,
    })
    const morning = await playlistId('Morning')
    await addScrobbles('Unknown Artist', 'Unmatched Recording')
    await relinkLastfmScrobbles()
    const item = (await listTracks(trackQuery())).items.find(
      (item) => item.title === 'Unmatched Recording',
    )
    if (!item) throw new Error('Expected fixture track')
    // A stored ISRC lookup links the recording the player plays to the track.
    const code = 'QZFX22800031'
    const playing = spotifyId('playing')
    albumTrack(playing, 'Unmatched Recording', 1)
    await databaseClient.insert(schema.providerReference).values({
      id: randomUUID(),
      mediaItemId: item.id,
      provider: 'tidal',
      referenceType: 'isrc',
      externalId: code,
    })
    await databaseClient.insert(schema.spotifyCodeLookup).values({
      codeType: 'isrc',
      code,
      source: 'sonovault',
      spotifyId: playing,
      result: {
        spotifyId: playing,
        url: `https://open.spotify.com/track/${playing}`,
        title: 'Unmatched Recording',
        artists: ['Unknown Artist'],
        albumName: 'Added Album',
        spotifyAlbumId: ADDED_ALBUM,
        artworkUrl: null,
        durationSec: null,
        trackCount: null,
      },
      searchedAt: new Date(),
    })
    request.mockClear()
    await expect(
      queueSpotifyTrackPlaylistAddition(
        item.id,
        { playlistId: morning, spotifyTrackId: spotifyId('unlinked') },
        USER_ID,
      ),
    ).rejects.toMatchObject({
      message:
        'The recording playing is not linked to this track. Open the track again before adding it.',
    })
    const queued = await queueSpotifyTrackPlaylistAddition(
      item.id,
      { playlistId: morning, spotifyTrackId: playing },
      USER_ID,
    )
    expect(
      (
        await queueSpotifyTrackPlaylistAddition(
          item.id,
          { playlistId: morning, spotifyTrackId: playing },
          USER_ID,
        )
      ).job.jobId,
    ).toBe(queued.job.jobId)
    expect(request).not.toHaveBeenCalled()
    await processQueuedJobs()
    expect(addedUris()).toEqual([[`spotify:track:${playing}`]])
    expect(await getJob(queued.job.jobId)).toMatchObject({
      status: 'succeeded',
      options: {
        added: 1,
        playingSpotifyTrackId: playing,
        spotifyTrackId: playing,
      },
    })
    expect(await listSpotifyTrackPlaylistAdditions(item.id)).toMatchObject({
      additions: [{ playlistId: morning, job: { status: 'succeeded' } }],
    })
  })

  it('adds an album-derived Last.fm Spotify identity without searching Spotify', async () => {
    await importAll({
      playlists: [chosen(OWNED, 'Morning')],
      likedSongs: false,
    })
    const morning = await playlistId('Morning')
    const derivedId = spotifyId('derived')
    await addAlbum('derived-album', 'Derived Album', {
      tracks: ['Derived Recording'],
      trackIds: [derivedId],
    })
    await addScrobbles('The Examples', 'Derived Recording')
    await databaseClient.update(schema.lastfmScrobble).set({
      albumName: 'Derived Album',
      albumKey: albumNameKey('Derived Album'),
      albumMediaItemId: 'derived-album',
    })
    await relinkLastfmScrobbles()
    const item = (await listTracks(trackQuery())).items.find(
      (item) => item.title === 'Derived Recording',
    )
    if (!item) throw new Error('Expected derived fixture track')
    expect(item.spotifyMatch).toBe('album-track-list')
    catalog.set(
      derivedId,
      track('derived', { title: 'Derived Recording', album: 'Derived Album' }),
    )
    request.mockClear()
    const queued = await queueSpotifyTrackPlaylistAddition(
      item.id,
      { playlistId: morning },
      USER_ID,
    )
    expect(queued.resolvedTrackId).toBe(item.id)
    await processQueuedJobs()
    expect(addedUris()).toEqual([[`spotify:track:${derivedId}`]])
    expect(
      requestedPaths().some(
        (path) => path.includes('/search') || path.includes('/albums/'),
      ),
    ).toBe(false)
    expect(await getJob(queued.job.jobId)).toMatchObject({
      status: 'succeeded',
    })
    expect(
      (await getPlaylistDetail(morning, detailQuery())).items.items.some(
        (entry) =>
          entry.kind === 'track' && entry.track.spotifyTrackId === derivedId,
      ),
    ).toBe(true)
    const retained = (await listTracks(trackQuery())).items.find(
      (track) => track.spotifyTrackId === derivedId,
    )
    expect(retained?.id).toBe(item.id)
    expect(await getTrackDetail(item.id)).toMatchObject({
      sources: ['album', 'lastfm', 'spotify'],
      spotifyMatch: 'album-track-list',
    })
    expect(await listSpotifyTrackPlaylistAdditions(item.id)).toMatchObject({
      additions: [
        { resolvedTrackId: retained?.id, job: { status: 'succeeded' } },
      ],
    })
    await removeImportedPlaylist(morning)
    expect(await getTrackDetail(item.id)).toMatchObject({
      sources: ['album', 'lastfm'],
    })
  })

  it.each([true, false])(
    'avoids claiming an uncertain append on a stale local copy (write applied %s)',
    async (applied) => {
      await importAll({
        playlists: [chosen(OWNED, 'Morning'), chosen(SHARED, 'Shared')],
        likedSongs: false,
      })
      const morning = await playlistId('Morning')
      const item = (await listTracks(trackQuery())).items.find(
        (item) => item.title === 'Elsewhere',
      )
      if (!item) throw new Error('Expected imported fixture track')
      catalog.set(
        spotifyId('other'),
        track('other', { title: 'Elsewhere', artists: ['Someone Else'] }),
      )
      if (!applied) {
        // Someone else added the song after our last import but before the POST.
        entries[OWNED] = [
          ...(entries[OWNED] ?? []),
          track('other', { title: 'Elsewhere' }),
        ]
        playlists = playlists.map((item) =>
          item.id === OWNED
            ? { ...item, snapshot_id: 'external-change' }
            : item,
        )
      }
      additionFailure = () => ({ status: 500, applied })
      const queued = await queueSpotifyTrackPlaylistAddition(
        item.id,
        { playlistId: morning },
        USER_ID,
      )
      await processQueuedJobs()
      expect(await getJob(queued.job.jobId)).toMatchObject({ status: 'failed' })
      request.mockClear()
      const retry = await retryJob(queued.job.jobId, USER_ID, false)
      logQuery.mockClear()
      await processQueuedJobs()
      expect(addedUris()).toEqual([])
      expect(
        logQuery.mock.calls.some(([statement]) => statement.includes('614106')),
      ).toBe(false)
      expect(await getJob(retry.id)).toMatchObject({
        status: 'failed',
        errorMessage: expect.stringContaining('before adding it again'),
      })
      expect(
        entryIds(entries[OWNED] ?? []).filter(
          (id) => id === spotifyId('other'),
        ),
      ).toHaveLength(1)
      expect(
        (await getTrackDetail(item.id))?.playlists.map((item) => item.name),
      ).toEqual(['Shared'])
    },
  )

  it('refuses unmatched tracks, unwritable playlists and stale queued identities before writing', async () => {
    await importAll({ playlists: [chosen(OWNED, 'Morning')], likedSongs: true })
    const morning = await playlistId('Morning')
    const liked = await playlistId('Liked Songs')
    await addScrobbles('Unknown Artist', 'Unmatched Recording')
    await relinkLastfmScrobbles()
    const items = (await listTracks(trackQuery())).items
    const unmatched = items.find((item) => item.title === 'Unmatched Recording')
    const imported = items.find((item) => item.title === 'Opening')
    if (!unmatched || !imported) throw new Error('Expected fixture identities')
    request.mockClear()
    await expect(
      queueSpotifyTrackPlaylistAddition(
        unmatched.id,
        { playlistId: morning },
        USER_ID,
      ),
    ).rejects.toMatchObject({ response: { statusCode: 422 } })
    await expect(
      queueSpotifyTrackPlaylistAddition(
        imported.id,
        { playlistId: liked },
        USER_ID,
      ),
    ).rejects.toMatchObject({ response: { statusCode: 422 } })
    account.playlistChanges = false
    await expect(
      queueSpotifyTrackPlaylistAddition(
        imported.id,
        { playlistId: morning },
        USER_ID,
      ),
    ).rejects.toMatchObject({ response: { statusCode: 422 } })
    account.playlistChanges = true
    expect(await tasks(SPOTIFY_PLAYLIST_ADD_TRACK_TASK)).toHaveLength(0)
    expect(request).not.toHaveBeenCalled()
    const queued = await queueSpotifyTrackPlaylistAddition(
      imported.id,
      { playlistId: morning },
      USER_ID,
    )
    await databaseClient
      .update(schema.libraryTrack)
      .set({ spotifyTrackId: spotifyId('different') })
      .where(eq(schema.libraryTrack.mediaItemId, imported.id))
    await processQueuedJobs()
    expect(await getJob(queued.job.jobId)).toMatchObject({
      status: 'failed',
      errorMessage: expect.stringContaining('identity changed'),
    })
    expect(request).not.toHaveBeenCalled()
  })

  it('checks the stored copy for an album, then appends it to the end without reading the playlist', async () => {
    await importAll({ playlists: [chosen(OWNED, 'Morning')], likedSongs: true })
    const morning = await playlistId('Morning')
    const NEW_ONE = spotifyId('newone')
    const NEW_TWO = spotifyId('newtwo')
    albumTrack(spotifyId('opening'), 'Opening', 1)
    albumTrack(NEW_ONE, 'New One', 2)
    albumTrack(NEW_TWO, 'New Two', 3)
    // The stored track list has Spotify IDs; Opening is already in the playlist.
    await addAlbum('added-album', 'Added Album', {
      spotifyAlbumId: ADDED_ALBUM,
      tracks: ['Opening', 'New One', 'New Two'],
      trackIds: [spotifyId('opening'), NEW_ONE, NEW_TWO],
    })
    request.mockClear()
    expect(
      await checkSpotifyPlaylistAlbum(morning, { albumId: 'added-album' }),
    ).toEqual({
      total: 3,
      present: 1,
      sample: [expect.objectContaining({ title: 'Opening' })],
    })
    expect(request).not.toHaveBeenCalled()
    const imports = (await tasks(SPOTIFY_PLAYLIST_IMPORT_TASK)).length

    const queued = await queueSpotifyPlaylistAddition(
      morning,
      { albumId: 'added-album', duplicates: 'skip' },
      USER_ID,
    )
    expect(queued).toMatchObject({
      playlistId: morning,
      albumId: 'added-album',
      job: { status: 'queued', progress: null },
    })
    const again = await queueSpotifyPlaylistAddition(
      morning,
      { albumId: 'added-album' },
      USER_ID,
    )
    expect(again.job.jobId).toBe(queued.job.jobId)
    await processQueuedJobs()

    // Nothing was read from the playlist and no import was queued.
    expect(addedUris()).toEqual([
      [`spotify:track:${NEW_ONE}`, `spotify:track:${NEW_TWO}`],
    ])
    expect(
      request.mock.calls.map(
        ([input, init]) =>
          `${init?.method ?? 'GET'} ${new URL(String(input)).pathname}`,
      ),
    ).toEqual([`POST /v1/playlists/${OWNED}/items`])
    expect(await tasks(SPOTIFY_PLAYLIST_IMPORT_TASK)).toHaveLength(imports)
    const job = await getJob(queued.job.jobId)
    expect(job).toMatchObject({
      status: 'succeeded',
      options: { added: 2, alreadyPresent: 1, importJobId: null },
    })
    expect(job?.logs.map((log) => log.message).join(' ')).toContain(
      'Added 2 tracks of Added Album to Morning. 1 were already in the playlist.',
    )
    // The stored copy shows them at the end.
    const titles = async () =>
      (await getPlaylistDetail(morning, detailQuery())).items.items.map(
        (entry) =>
          entry.kind === 'track' ? entry.track.title : entry.album.title,
      )
    expect(await titles()).toEqual([
      'Opening',
      'Night Drive - Other Remix',
      'Closing',
      'Opening',
      'New One',
      'New Two',
    ])
    const admission = await databaseClient
      .select({
        title: schema.mediaItem.title,
        admitted: schema.playlistItem.admitsToLibrary,
      })
      .from(schema.playlistItem)
      .innerJoin(
        schema.mediaItem,
        eq(schema.mediaItem.id, schema.playlistItem.mediaItemId),
      )
      .where(eq(schema.playlistItem.playlistId, morning))
    expect(admission).toEqual(
      expect.arrayContaining([
        { title: 'Opening', admitted: true },
        { title: 'New One', admitted: false },
        { title: 'New Two', admitted: false },
      ]),
    )
    logQuery.mockClear()
    expect(await listSpotifyPlaylistAdditions('added-album')).toEqual({
      additions: [
        {
          playlistId: morning,
          albumId: 'added-album',
          job: expect.objectContaining({
            jobId: queued.job.jobId,
            status: 'succeeded',
          }),
        },
      ],
    })
    expect(logQuery.mock.calls).toEqual([
      [
        expect.stringMatching(
          /select distinct on .* where .*->>'albumId' = \$\d+.* order by /,
        ),
        expect.arrayContaining(['added-album']),
      ],
    ])
    expect(await listSpotifyPlaylistAdditions('other-album')).toEqual({
      additions: [],
    })

    // The stored copy now holds every track, so skipping sends nothing.
    expect(
      await checkSpotifyPlaylistAlbum(morning, { albumId: 'added-album' }),
    ).toMatchObject({ total: 3, present: 3 })
    request.mockClear()
    await queueSpotifyPlaylistAddition(
      morning,
      { albumId: 'added-album' },
      USER_ID,
    )
    await processQueuedJobs()
    expect(addedUris()).toEqual([])
    expect(requestedPaths()).toEqual([])

    // Add again appends the whole album once more.
    request.mockClear()
    await queueSpotifyPlaylistAddition(
      morning,
      { albumId: 'added-album', duplicates: 'again' },
      USER_ID,
    )
    await processQueuedJobs()
    expect(addedUris()).toEqual([
      [
        `spotify:track:${spotifyId('opening')}`,
        `spotify:track:${NEW_ONE}`,
        `spotify:track:${NEW_TWO}`,
      ],
    ])
    expect(requestedPaths()).toEqual([`/v1/playlists/${OWNED}/items`])
    expect(await titles()).toEqual([
      'Opening',
      'Night Drive - Other Remix',
      'Closing',
      'Opening',
      'New One',
      'New Two',
      'Opening',
      'New One',
      'New Two',
    ])
  })

  it('skips held tracks whose Spotify IDs come from the album read', async () => {
    await importAll({
      playlists: [chosen(OWNED, 'Morning')],
      likedSongs: false,
    })
    const morning = await playlistId('Morning')
    const NEW_ONE = spotifyId('newone')
    albumTracks[ADDED_ALBUM] = [
      albumTrack(spotifyId('opening'), 'Opening', 1),
      albumTrack(NEW_ONE, 'New One', 2),
    ]
    // The stored track list has no Spotify IDs, so the job reads them.
    await addAlbum('partial-album', 'Partial Album', {
      spotifyAlbumId: ADDED_ALBUM,
      tracks: ['Opening', 'New One'],
    })
    request.mockClear()
    await queueSpotifyPlaylistAddition(
      morning,
      { albumId: 'partial-album', duplicates: 'skip' },
      USER_ID,
    )
    await processQueuedJobs()
    expect(requestedPaths()).toContain(`/v1/albums/${ADDED_ALBUM}/tracks`)
    expect(addedUris()).toEqual([[`spotify:track:${NEW_ONE}`]])
  })

  it('matches a held recording without a Spotify ID to the album read by title', async () => {
    await importAll({
      playlists: [chosen(OWNED, 'Morning')],
      likedSongs: false,
    })
    const morning = await playlistId('Morning')
    const HELD = spotifyId('heldsong')
    const NEW_ONE = spotifyId('newone')
    albumTracks[ADDED_ALBUM] = [
      albumTrack(HELD, 'Held Song', 1),
      albumTrack(NEW_ONE, 'New One', 2),
    ]
    // Neither the stored track list nor its recordings have Spotify IDs.
    await addAlbum('partial-album', 'Partial Album', {
      spotifyAlbumId: ADDED_ALBUM,
      tracks: ['Held Song', 'New One'],
    })
    const recordings = await databaseClient
      .select({ spotifyTrackId: schema.libraryTrack.spotifyTrackId })
      .from(schema.track)
      .innerJoin(
        schema.libraryTrack,
        eq(schema.libraryTrack.mediaItemId, schema.track.trackMediaItemId),
      )
      .where(eq(schema.track.albumMediaItemId, 'partial-album'))
    expect(recordings).toEqual([
      { spotifyTrackId: null },
      { spotifyTrackId: null },
    ])
    const first = await queueSpotifyPlaylistAddition(
      morning,
      { albumId: 'partial-album', duplicates: 'skip' },
      USER_ID,
    )
    await processQueuedJobs()
    // The album's recordings stand for the tracks read from Spotify, so the
    // stored copy shows them.
    const job = await getJob(first.job.jobId)
    expect(job).toMatchObject({ status: 'succeeded', options: { added: 2 } })
    expect(job?.logs.map((log) => log.message).join(' ')).not.toContain(
      'not in the library',
    )
    expect(
      await checkSpotifyPlaylistAlbum(morning, { albumId: 'partial-album' }),
    ).toMatchObject({ total: 2, present: 2 })

    // Skip duplicates then sends nothing.
    request.mockClear()
    await queueSpotifyPlaylistAddition(
      morning,
      { albumId: 'partial-album', duplicates: 'skip' },
      USER_ID,
    )
    await processQueuedJobs()
    expect(requestedPaths()).toEqual([`/v1/albums/${ADDED_ALBUM}/tracks`])
    expect(addedUris()).toEqual([])
  })

  it('checks the recordings linked to an album without a stored track list', async () => {
    await importAll({
      playlists: [chosen(OWNED, 'Morning')],
      likedSongs: false,
    })
    const morning = await playlistId('Morning')
    const SINGLE = spotifyId('album')
    const NEW_ONE = spotifyId('newone')
    albumTracks[SINGLE] = [
      albumTrack(spotifyId('opening'), 'Opening', 1),
      albumTrack(NEW_ONE, 'New One', 2),
    ]
    // The imported Opening recording names this Spotify album.
    await addAlbum('opening-single', 'Opening single', {
      spotifyAlbumId: SINGLE,
    })
    request.mockClear()
    expect(
      await checkSpotifyPlaylistAlbum(morning, { albumId: 'opening-single' }),
    ).toEqual({
      total: null,
      present: 1,
      sample: [expect.objectContaining({ title: 'Opening' })],
    })
    expect(request).not.toHaveBeenCalled()
    await queueSpotifyPlaylistAddition(
      morning,
      { albumId: 'opening-single', duplicates: 'skip' },
      USER_ID,
    )
    await processQueuedJobs()
    expect(addedUris()).toEqual([[`spotify:track:${NEW_ONE}`]])
  })

  it('stops a retry whose earlier request got no answer, without reading the playlist', async () => {
    await importAll({
      playlists: [chosen(OWNED, 'Morning')],
      likedSongs: false,
    })
    const morning = await playlistId('Morning')
    const OPENING = spotifyId('opening')
    const copies = () =>
      entryIds(entries[OWNED] ?? []).filter((id) => id === OPENING).length
    albumTrack(OPENING, 'Opening', 1)
    await addAlbum('held-album', 'Held Album', {
      spotifyAlbumId: ADDED_ALBUM,
      tracks: ['Opening'],
      trackIds: [OPENING],
    })
    const before = copies()
    // Spotify applies the request but answers with a 5xx.
    additionFailure = () => ({ status: 500, applied: true })
    const queued = await queueSpotifyPlaylistAddition(
      morning,
      { albumId: 'held-album', duplicates: 'again' },
      USER_ID,
    )
    await processQueuedJobs()
    expect(await getJob(queued.job.jobId)).toMatchObject({ status: 'failed' })
    additionFailure = () => ({ status: 201, applied: true })
    request.mockClear()
    const retry = await retryJob(queued.job.jobId, USER_ID, false)
    await processQueuedJobs()
    expect(request).not.toHaveBeenCalled()
    expect(await getJob(retry.id)).toMatchObject({
      status: 'failed',
      errorMessage: expect.stringContaining('before adding the album again'),
    })
    expect(copies()).toBe(before + 1)
  })

  it('stores a retry’s confirmed tracks once when an import took them in between', async () => {
    await importAll({
      playlists: [chosen(OWNED, 'Morning')],
      likedSongs: false,
    })
    const morning = await playlistId('Morning')
    const OPENING = spotifyId('opening')
    const rest = Array.from({ length: 100 }, (_, index) =>
      spotifyId(`r${String(index).padStart(3, '0')}x`),
    )
    const stored = async () =>
      (await getPlaylistDetail(morning, detailQuery())).items.items.filter(
        (entry) => entry.kind === 'track' && entry.track.title === 'Opening',
      ).length
    albumTracks[ADDED_ALBUM] = [
      albumTrack(OPENING, 'Opening', 1),
      ...rest.map((id, index) =>
        albumTrack(id, `Rest ${index + 1}`, index + 2),
      ),
    ]
    await addAlbum('long-held', 'Long Held', {
      spotifyAlbumId: ADDED_ALBUM,
      tracks: ['Opening'],
    })
    const before = await stored()
    // The first request, with Opening, is confirmed; Spotify refuses the
    // second with a 4xx answer.
    additionFailure = (call) =>
      call === 2
        ? { status: 400, applied: false }
        : { status: 201, applied: true }
    const queued = await queueSpotifyPlaylistAddition(
      morning,
      { albumId: 'long-held', duplicates: 'again' },
      USER_ID,
    )
    await processQueuedJobs()
    expect(await getJob(queued.job.jobId)).toMatchObject({ status: 'failed' })
    // An import before the retry stores the copy the first request added.
    await importAll({
      playlists: [chosen(OWNED, 'Morning')],
      likedSongs: false,
    })
    expect(await stored()).toBe(before + 1)
    await databaseClient.delete(schema.providerRequestState)
    request.mockClear()
    const retry = await retryJob(queued.job.jobId, USER_ID, false)
    await processQueuedJobs()
    // Only the refused request is sent again; the playlist is not read.
    expect(
      requestedPaths().filter((path) => path.startsWith('/v1/playlists')),
    ).toEqual([`/v1/playlists/${OWNED}/items`])
    expect(addedUris()).toEqual([[`spotify:track:${rest[99]}`]])
    expect(await getJob(retry.id)).toMatchObject({
      status: 'succeeded',
      options: { added: 101, alreadyPresent: 0 },
    })
    expect(await stored()).toBe(before + 1)
  })

  it('skips a linked recording whose own Spotify ID is not on the album', async () => {
    await importAll({
      playlists: [chosen(OWNED, 'Morning')],
      likedSongs: false,
    })
    const morning = await playlistId('Morning')
    const SINGLE = spotifyId('album')
    const ALBUM_OPENING = spotifyId('albumopening')
    const NEW_ONE = spotifyId('newone')
    // Spotify's album lists Opening under another ID than the imported
    // recording, which names this album.
    albumTracks[SINGLE] = [
      albumTrack(ALBUM_OPENING, 'Opening', 1),
      albumTrack(NEW_ONE, 'New One', 2),
    ]
    await addAlbum('opening-single', 'Opening single', {
      spotifyAlbumId: SINGLE,
    })
    expect(
      await checkSpotifyPlaylistAlbum(morning, { albumId: 'opening-single' }),
    ).toMatchObject({ total: null, present: 1 })
    request.mockClear()
    await queueSpotifyPlaylistAddition(
      morning,
      { albumId: 'opening-single', duplicates: 'skip' },
      USER_ID,
    )
    await processQueuedJobs()
    expect(addedUris()).toEqual([[`spotify:track:${NEW_ONE}`]])
  })

  it('retries Add again after Spotify refused the request', async () => {
    await importAll({
      playlists: [chosen(OWNED, 'Morning')],
      likedSongs: false,
    })
    const morning = await playlistId('Morning')
    const NEW_ONE = spotifyId('newone')
    albumTrack(spotifyId('opening'), 'Opening', 1)
    albumTrack(NEW_ONE, 'New One', 2)
    await addAlbum('added-album', 'Added Album', {
      spotifyAlbumId: ADDED_ALBUM,
      tracks: ['Opening', 'New One'],
      trackIds: [spotifyId('opening'), NEW_ONE],
    })
    // Spotify refuses the request with a 4xx answer, without applying it.
    additionFailure = () => ({ status: 400, applied: false })
    const queued = await queueSpotifyPlaylistAddition(
      morning,
      { albumId: 'added-album', duplicates: 'again' },
      USER_ID,
    )
    await processQueuedJobs()
    expect(await getJob(queued.job.jobId)).toMatchObject({ status: 'failed' })
    additionFailure = () => ({ status: 201, applied: true })
    await databaseClient.delete(schema.providerRequestState)
    request.mockClear()
    const retry = await retryJob(queued.job.jobId, USER_ID, false)
    await processQueuedJobs()
    expect(requestedPaths()).toEqual([`/v1/playlists/${OWNED}/items`])
    expect(addedUris()).toEqual([
      [`spotify:track:${spotifyId('opening')}`, `spotify:track:${NEW_ONE}`],
    ])
    expect(await getJob(retry.id)).toMatchObject({ status: 'succeeded' })
  })

  it('stops a Skip duplicates retry whose earlier request got no answer', async () => {
    await importAll({
      playlists: [chosen(OWNED, 'Morning')],
      likedSongs: false,
    })
    const morning = await playlistId('Morning')
    const NEW_ONE = spotifyId('newone')
    albumTrack(NEW_ONE, 'New One', 1)
    await addAlbum('added-album', 'Added Album', {
      spotifyAlbumId: ADDED_ALBUM,
      tracks: ['New One'],
      trackIds: [NEW_ONE],
    })
    // Spotify applies the request but answers with a 5xx.
    additionFailure = () => ({ status: 500, applied: true })
    const queued = await queueSpotifyPlaylistAddition(
      morning,
      { albumId: 'added-album', duplicates: 'skip' },
      USER_ID,
    )
    await processQueuedJobs()
    expect(await getJob(queued.job.jobId)).toMatchObject({ status: 'failed' })
    additionFailure = () => ({ status: 201, applied: true })
    request.mockClear()
    const retry = await retryJob(queued.job.jobId, USER_ID, false)
    await processQueuedJobs()
    expect(request).not.toHaveBeenCalled()
    expect(await getJob(retry.id)).toMatchObject({
      status: 'failed',
      errorMessage: expect.stringContaining('before adding the album again'),
    })
    expect(
      entryIds(entries[OWNED] ?? []).filter((id) => id === NEW_ONE),
    ).toHaveLength(1)
  })

  it('adds a long album in batches and never adds a track twice when retried after a failure', async () => {
    await importAll({
      playlists: [chosen(OWNED, 'Morning')],
      likedSongs: false,
    })
    const morning = await playlistId('Morning')
    const ids = Array.from({ length: 205 }, (_, index) =>
      spotifyId(`t${String(index).padStart(3, '0')}x`),
    )
    albumTracks[ADDED_ALBUM] = ids.map((id, index) =>
      albumTrack(id, `Track ${index + 1}`, index + 1),
    )
    // Without Spotify IDs in the stored track list, the album is read from Spotify.
    await addAlbum('long-album', 'Long Album', {
      spotifyAlbumId: ADDED_ALBUM,
      tracks: ['Track 1'],
    })
    // Spotify refuses the second request with a 4xx answer.
    additionFailure = (call) =>
      call === 2
        ? { status: 400, applied: false }
        : { status: 201, applied: true }
    const queued = await queueSpotifyPlaylistAddition(
      morning,
      { albumId: 'long-album' },
      USER_ID,
    )
    request.mockClear()
    await processQueuedJobs()
    expect(requestedPaths()).toContain(`/v1/albums/${ADDED_ALBUM}/tracks`)
    expect(addedUris().map((batch) => batch.length)).toEqual([100, 100])
    expect(await getJob(queued.job.jobId)).toMatchObject({ status: 'failed' })
    expect(await tasks(SPOTIFY_PLAYLIST_IMPORT_TASK)).toHaveLength(1)

    await databaseClient.delete(schema.providerRequestState)
    request.mockClear()
    const retry = await retryJob(queued.job.jobId, USER_ID, false)
    await processQueuedJobs()
    // The retry reads nothing from the playlist: its first attempt recorded
    // the first 100 as added, so it sends only the rest.
    expect(
      requestedPaths().filter((path) => path.startsWith('/v1/playlists')),
    ).toEqual([`/v1/playlists/${OWNED}/items`, `/v1/playlists/${OWNED}/items`])
    expect(addedUris()).toEqual([
      ids.slice(100, 200).map((id) => `spotify:track:${id}`),
      ids.slice(200).map((id) => `spotify:track:${id}`),
    ])
    const done = await getJob(retry.id)
    expect(done).toMatchObject({
      status: 'succeeded',
      options: { added: 205, alreadyPresent: 0 },
    })
    expect(
      entryIds(entries[OWNED] ?? []).filter((id) => ids.includes(id)),
    ).toEqual(ids)
    // Only Track 1 is in the library; the stored copy shows the rest after
    // its next import, which the cleared snapshot makes due.
    expect(done?.logs.map((log) => log.message).join(' ')).toContain(
      '204 are not in the library',
    )
    // The four imported entries, then Track 1, which the first attempt added.
    expect(
      (await getPlaylistDetail(morning, detailQuery({ size: 1 }))).items
        .totalCount,
    ).toBe(5)
    const [stored] = await databaseClient
      .select({ snapshotId: schema.playlist.snapshotId })
      .from(schema.playlist)
      .where(eq(schema.playlist.id, morning))
    expect(stored?.snapshotId).toBeNull()
  })

  it('refuses additions the account cannot make before queueing anything', async () => {
    await databaseClient
      .insert(schema.playlist)
      .values({ id: 'legacy-only', name: 'Legacy', kind: 'playlist' })
    await addAlbum('unreferenced', 'Unreferenced')
    await addAlbum('referenced', 'Referenced', { spotifyAlbumId: ADDED_ALBUM })
    await importAll({
      playlists: [chosen(OWNED, 'Morning'), chosen(SHARED, 'Shared')],
      likedSongs: true,
    })
    const morning = await playlistId('Morning')
    const shared = await playlistId('Shared')
    const liked = await playlistId('Liked Songs')
    const add = (playlist: string, albumId: string) =>
      queueSpotifyPlaylistAddition(playlist, { albumId }, USER_ID)
    const refusal = (statusCode: number, message?: string) => ({
      response: {
        statusCode,
        ...(message ? { message: expect.stringContaining(message) } : {}),
      },
    })

    await expect(add(liked, 'referenced')).rejects.toMatchObject(
      refusal(422, 'Liked Songs'),
    )
    await expect(add('legacy-only', 'referenced')).rejects.toMatchObject(
      refusal(422, 'Only imported Spotify playlists'),
    )
    await expect(add(morning, 'unreferenced')).rejects.toMatchObject(
      refusal(422, 'no Spotify album reference'),
    )
    await expect(add(morning, 'missing')).rejects.toMatchObject(refusal(404))
    await expect(add('missing', 'referenced')).rejects.toMatchObject(
      refusal(404),
    )
    account.playlistChanges = false
    await expect(add(morning, 'referenced')).rejects.toMatchObject(
      refusal(422, 'Reconnect the Spotify account'),
    )
    account.playlistChanges = true

    // A playlist the account no longer collaborates on stops accepting albums.
    playlists[1] = { ...playlists[1], collaborative: false }
    await listAll()
    expect(
      (await listPlaylists()).map((item) => [item.name, item.acceptsAdditions]),
    ).toEqual([
      ['Liked Songs', false],
      ['Morning', true],
      ['Shared', false],
    ])
    await expect(add(shared, 'referenced')).rejects.toMatchObject(
      refusal(422, 'owns or collaborates'),
    )
    expect(await tasks(SPOTIFY_PLAYLIST_ADD_ALBUM_TASK)).toEqual([])
    expect(addedUris()).toEqual([])
  })
})
