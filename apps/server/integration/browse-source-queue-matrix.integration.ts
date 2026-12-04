import '@hono/zod-openapi'
import { randomUUID } from 'node:crypto'
import { inArray, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { Hono } from 'hono'
import pg from 'pg'
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { ALBUM_COLLECTION_SCAN_TASK } from '@repo/schemas/album-collections'
import { ARTIST_ENRICHMENT_TASK } from '@repo/schemas/artist-profiles'
import {
  BrowseSourcePreviewSchema,
  BrowseSourceQueueSchema,
  type BrowseSourcePreviewInput,
} from '@repo/schemas/browse-sources'
import { SONOVAULT_ALBUM_LOOKUP_TASK } from '@repo/schemas/sonovault-album'
import { SONOVAULT_TRACK_LOOKUP_TASK } from '@repo/schemas/sonovault'
import { SPOTIFY_TRACK_SEARCH_TASK } from '@repo/schemas/spotify-track-search'
import { MIX_METADATA_REFRESH_TASK } from '@repo/schemas/subscriptions'
import { SPOTIFY_PLAYLIST_IMPORT_TASK } from '@repo/schemas/tracks'
import { env } from '@/env'
import { discogsPlugin } from '@/plugins/builtin/discogs'
import { lastfmPlugin } from '@/plugins/builtin/lastfm'
import { mdblistPlugin } from '@/plugins/builtin/mdblist'
import { mixStationPlugins } from '@/plugins/builtin/mix-stations'
import { musicbrainzPlugin } from '@/plugins/builtin/musicbrainz'
import { omdbPlugin } from '@/plugins/builtin/omdb'
import { serplyPlugin } from '@/plugins/builtin/serply'
import { sonovaultPlugin } from '@/plugins/builtin/sonovault'
import { spotifyPlugin } from '@/plugins/builtin/spotify'
import { tidalPlugin } from '@/plugins/builtin/tidal'
import * as schema from '@/schemas/db'

const database = `browse_queue_matrix_${randomUUID().replaceAll('-', '')}`
const connection = {
  host: env.DATABASE_HOST,
  port: env.DATABASE_PORT,
  user: env.DATABASE_USER,
  password: env.DATABASE_PASSWORD,
}
const admin = new pg.Client({ ...connection, database: env.DATABASE_NAME })
const pool = new pg.Pool({ ...connection, database })
const fixture = drizzle(pool, { schema })
const outbound = vi.fn<typeof fetch>(async () => {
  throw new Error('Browse queue tests do not allow outbound requests.')
})
const providers = [
  spotifyPlugin,
  discogsPlugin,
  lastfmPlugin,
  mdblistPlugin,
  mixStationPlugins.lotradio,
  musicbrainzPlugin,
  omdbPlugin,
  serplyPlugin,
  sonovaultPlugin,
  tidalPlugin,
]
const owner = {
  id: 'browse-queue-owner',
  name: 'Synthetic Owner',
  email: 'browse-queue-owner@example.test',
  emailVerified: true,
  image: null,
  createdAt: new Date(0),
  updatedAt: new Date(0),
}
const spotifyId = (name: string) => name.padEnd(22, '0')
const spotifyTrackId = spotifyId('trackfixture')
const tracksPlaylistId = spotifyId('tracksfixture')
const albumsPlaylistId = spotifyId('albumsfixture')
const blockedPlaylistId = spotifyId('blockedfixture')
const seriesId = '308aaf45-8eb9-4128-bae1-3149fd3f844a'
const prefix = '/api/v1/browse-sources'
const [{ dispatchMcpRequest }, { default: browseSources }] = await Promise.all([
  import('@/middlewares/auth'),
  import('@/routes/browse-sources'),
])
const api = new Hono().route(prefix, browseSources)
let created = false

vi.mock('@/lib/db', () => ({
  get db() {
    return fixture
  },
}))
vi.mock('@/plugins/registry', () => ({
  getScrapePlugin: async (id: string) =>
    providers.find((plugin) => plugin.manifest.id === id) ?? null,
  listLoadedScrapePlugins: async () => providers,
}))
vi.mock('@/lib/provider-secrets', async (original) => ({
  ...(await original<typeof import('@/lib/provider-secrets')>()),
  resolveProviderSecrets: (
    _provider: string,
    _stored: unknown,
    fields: { key: string }[],
  ) =>
    Object.fromEntries(
      fields.map(({ key }) => [
        key,
        key === 'market' ? 'AU' : 'synthetic-provider-setting',
      ]),
    ),
}))
vi.mock('@/services/spotify-oauth', async (original) => ({
  ...(await original<typeof import('@/services/spotify-oauth')>()),
  getSpotifyAccountStatus: async () => ({
    configured: true,
    connected: true,
    playlists: true,
  }),
}))

beforeAll(async () => {
  vi.stubGlobal('fetch', outbound)
  await admin.connect()
  await admin.query(`create database ${database}`)
  created = true
  await migrate(fixture, { migrationsFolder: './drizzle' })
  await fixture.insert(schema.user).values(owner)
  await pool.query(`
    insert into artist (id, name) values ('matrix-artist-one', 'Synthetic Performer One'), ('matrix-artist-two', 'Synthetic Performer Two');
    insert into media_item (id, slug, title, media_type, in_library) values
      ('matrix-track-search', 'matrix-track-search', 'Synthetic Search Recording', 'track', true),
      ('matrix-track-isrc', 'matrix-track-isrc', 'Synthetic ISRC Recording', 'track', true),
      ('matrix-track-known', 'matrix-track-known', 'Synthetic Spotify Recording', 'track', true),
      ('matrix-album-one', 'matrix-album-one', 'Synthetic Album One', 'album', true),
      ('matrix-album-two', 'matrix-album-two', 'Synthetic Album Two', 'album', true),
      ('matrix-album-empty', 'matrix-album-empty', 'Synthetic Album Without Evidence', 'album', true),
      ('matrix-film-imdb', 'matrix-film-imdb', 'Synthetic IMDb Film', 'film', true),
      ('matrix-film-tmdb', 'matrix-film-tmdb', 'Synthetic TMDb Film', 'film', true),
      ('matrix-film-empty', 'matrix-film-empty', 'Synthetic Film Without ID', 'film', true);
    insert into library_track (media_item_id) select id from media_item where media_type = 'track';
    update library_track set isrc = 'GBABC2400101' where media_item_id = 'matrix-track-isrc';
  `)
  await pool.query(
    `update library_track set spotify_track_id = $1 where media_item_id = 'matrix-track-known'`,
    [spotifyTrackId],
  )
  await pool.query(`
    insert into media_credit (media_item_id, artist_id, role) values
      ('matrix-track-search', 'matrix-artist-one', 'artist'), ('matrix-track-isrc', 'matrix-artist-two', 'artist'),
      ('matrix-album-one', 'matrix-artist-one', 'artist'), ('matrix-album-two', 'matrix-artist-two', 'artist');
    insert into album (media_item_id) select id from media_item where media_type = 'album';
    insert into track (id, album_media_item_id, track_media_item_id, position, title) values
      ('matrix-placement-one', 'matrix-album-one', 'matrix-track-known', 1, 'Synthetic Spotify Recording'),
      ('matrix-placement-two', 'matrix-album-two', 'matrix-track-isrc', 1, 'Synthetic ISRC Recording');
    insert into film (media_item_id) select id from media_item where media_type = 'film';
    insert into provider_reference (id, media_item_id, provider, reference_type, external_id) values
      ('matrix-upc-one', 'matrix-album-one', 'spotify', 'upc', '012345678905'),
      ('matrix-upc-two', 'matrix-album-two', 'spotify', 'upc', '036000291452'),
      ('matrix-imdb', 'matrix-film-imdb', 'imdb', 'imdb', 'tt31415926'),
      ('matrix-tmdb', 'matrix-film-tmdb', 'tmdb', 'tmdb', '31415926');
    insert into playlist (id, name, kind, added_to_library, catalog_provider, catalog_external_id) values
      ('matrix-mb-list', 'Synthetic MusicBrainz Collection', 'collection', true, 'musicbrainz', '${seriesId}'),
      ('matrix-discogs-list', 'Synthetic Discogs Collection', 'collection', true, 'discogs', '12345'),
      ('matrix-local-list', 'Synthetic Local Collection', 'collection', true, null, null);
    insert into subscription_source (id, type, title, subscribed) values ('lotradio.matrix-show', 'lotradio', 'Synthetic Lot Radio Show', true);
    insert into subscription_item (id, source_id, type, title, url, description, published_at, search) values
      ('lotradio.matrix-ready', 'lotradio.matrix-show', 'lotradio', 'Synthetic Lot Radio Episode',
        'https://www.thelotradio.com/shows/synthetic-show/synthetic-episode', '', '2026-02-01', to_tsvector('simple', 'fixture')),
      ('lotradio.matrix-ineligible', 'lotradio.matrix-show', 'lotradio', 'Synthetic Lot Radio Episode Missing Page',
        'https://www.thelotradio.com/shows/synthetic-show', '', '2026-02-01', to_tsvector('simple', 'fixture'));
  `)
  await fixture.insert(schema.playlist).values([
    {
      id: 'matrix-tracks-playlist',
      name: 'Synthetic Tracks Playlist',
      kind: 'playlist',
      source: 'spotify',
      spotifyId: tracksPlaylistId,
      presentationOverride: 'tracks',
    },
    {
      id: 'matrix-albums-playlist',
      name: 'Synthetic Albums Playlist',
      kind: 'playlist',
      source: 'spotify',
      spotifyId: albumsPlaylistId,
      presentationOverride: 'albums',
    },
    {
      id: 'matrix-blocked-playlist',
      name: 'Synthetic Unavailable Playlist',
      kind: 'playlist',
      source: 'spotify',
      spotifyId: blockedPlaylistId,
    },
    {
      id: 'matrix-liked',
      name: 'Liked Songs Fixture',
      kind: 'playlist',
      source: 'spotify-liked',
    },
  ])
  await fixture.insert(schema.spotifyPlaylistListing).values({
    userId: owner.id,
    listedAt: new Date(0),
    playlists: [tracksPlaylistId, albumsPlaylistId, blockedPlaylistId].map(
      (spotifyId) => ({
        spotifyId,
        name: 'Synthetic Listed Playlist',
        ownerName: null,
        description: null,
        artworkUrl: null,
        snapshotId: null,
        importable: spotifyId !== blockedPlaylistId,
        trackTotal: 0,
      }),
    ),
  })
}, 45_000)

afterEach(() => {
  expect(outbound).not.toHaveBeenCalled()
})

afterAll(async () => {
  vi.unstubAllGlobals()
  await pool.end()
  if (created) await admin.query(`drop database ${database}`)
  await admin.end()
})

async function post<T extends z.ZodType>(
  operation: 'preview' | 'queue',
  body: unknown,
  result: T,
): Promise<z.infer<T>> {
  const request = new Request(new URL(`${prefix}/${operation}`, env.APP_URL), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  const response = await dispatchMcpRequest(
    request,
    { user: owner, grantId: 'synthetic-fixture' },
    (req) => api.fetch(req),
  )
  const data: unknown = await response.json()
  expect(response.status, JSON.stringify(data)).toBe(200)
  return z.object({ data: result }).parse(data).data
}

async function checkQueue(
  input: BrowseSourcePreviewInput,
  expected: Record<string, string[]>,
  sources: { id: string; ids: string[] }[],
) {
  const preview = await post('preview', input, BrowseSourcePreviewSchema)
  expect(
    Object.fromEntries(
      preview.sources
        .filter(({ id }) => Object.hasOwn(expected, id))
        .map(({ id, ids }) => [id, ids]),
    ),
  ).toEqual(expected)
  const receipt = await post(
    'queue',
    { ...input, sources },
    BrowseSourceQueueSchema,
  )
  expect(receipt.warnings).toEqual([])
  expect(receipt.sources).toHaveLength(sources.length)
  const jobs = new Map<string, typeof schema.scrapeJob.$inferSelect>()
  for (const source of sources) {
    const result = receipt.sources.find(({ id }) => id === source.id)
    expect(result?.ids).toEqual(source.ids)
    if (!result?.jobIds.length)
      throw new Error(`No queued jobs for ${source.id}`)
    const rows = await fixture
      .select()
      .from(schema.scrapeJob)
      .where(inArray(schema.scrapeJob.id, result.jobIds))
    expect(rows).toHaveLength(result.jobIds.length)
    for (const row of rows) {
      expect(row).toMatchObject({
        status: 'queued',
        provider: source.id,
        requestedByUserId: owner.id,
        options: { batchId: receipt.batchId, browseSourceBatch: true },
      })
      jobs.set(row.id, row)
    }
  }
  const batch = await fixture
    .select({ id: schema.scrapeJob.id })
    .from(schema.scrapeJob)
    .where(sql`${schema.scrapeJob.options}->>'batchId' = ${receipt.batchId}`)
  expect(new Set(batch.map(({ id }) => id))).toEqual(new Set(jobs.keys()))
  return [...jobs.values()]
}

function providerTargets<T>(
  jobs: readonly (typeof schema.scrapeJob.$inferSelect)[],
  select: (job: typeof schema.scrapeJob.$inferSelect) => T,
) {
  return Object.fromEntries(jobs.map((job) => [job.provider, select(job)]))
}

it('queues Spotify search and both Sonovault track ID inputs from the reviewed tracks', async () => {
  const search = 'matrix-track-search'
  const isrc = 'matrix-track-isrc'
  const known = 'matrix-track-known'
  const jobs = await checkQueue(
    { target: 'tracks', ids: [known, search, isrc] },
    {
      spotify: [search, isrc],
      sonovault: [known, isrc],
    },
    [
      { id: 'spotify', ids: [search] },
      { id: 'sonovault', ids: [known, isrc] },
    ],
  )
  expect(jobs).toHaveLength(3)
  expect(
    jobs
      .filter(({ provider }) => provider === 'spotify')
      .map(({ options }) => options),
  ).toEqual([
    expect.objectContaining({
      task: SPOTIFY_TRACK_SEARCH_TASK,
      trackId: search,
      trackTitle: 'Synthetic Search Recording',
    }),
  ])
  expect(
    jobs
      .filter(({ provider }) => provider === 'sonovault')
      .map(({ options }) => options),
  ).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        task: SONOVAULT_TRACK_LOOKUP_TASK,
        inputType: 'spotify_id',
        trackIds: [known],
        refresh: true,
      }),
      expect.objectContaining({
        task: SONOVAULT_TRACK_LOOKUP_TASK,
        inputType: 'isrc',
        trackIds: [isrc],
        refresh: true,
      }),
    ]),
  )
})

it('queues the exact reviewed album through all seven source options', async () => {
  const first = 'matrix-album-one'
  const second = 'matrix-album-two'
  const providers = [
    'spotify',
    'musicbrainz',
    'discogs',
    'lastfm',
    'tidal',
    'serply',
    'sonovault',
  ]
  const jobs = await checkQueue(
    { target: 'albums', ids: [second, 'matrix-album-empty', first] },
    Object.fromEntries(providers.map((id) => [id, [second, first]])),
    providers.map((id) => ({ id, ids: [first] })),
  )
  expect(jobs).toHaveLength(providers.length)
  expect(
    providerTargets(jobs, ({ scope, options, provider }) =>
      provider === 'sonovault'
        ? { task: options.task, albumId: options.albumId }
        : scope,
    ),
  ).toEqual(
    Object.fromEntries(
      providers.map((id) => [
        id,
        id === 'sonovault'
          ? { task: SONOVAULT_ALBUM_LOOKUP_TASK, albumId: first }
          : { mediaType: 'album', mediaItemIds: [first], limit: 1 },
      ]),
    ),
  )
  const items = await fixture
    .select()
    .from(schema.scrapeJobItem)
    .where(
      inArray(
        schema.scrapeJobItem.jobId,
        jobs.map(({ id }) => id),
      ),
    )
  expect(
    items
      .map(({ provider, mediaItemId, status }) => [
        provider,
        mediaItemId,
        status,
      ])
      .sort(),
  ).toEqual(
    providers
      .filter((id) => id !== 'sonovault')
      .map((id) => [id, first, 'queued'])
      .sort(),
  )
})

it('queues the reviewed artist through Spotify, Last.fm, MusicBrainz and Discogs', async () => {
  const first = 'matrix-artist-one'
  const second = 'matrix-artist-two'
  const providers = ['spotify', 'lastfm', 'musicbrainz', 'discogs']
  const jobs = await checkQueue(
    { target: 'artists', ids: [second, 'matrix-missing-artist', first] },
    Object.fromEntries(providers.map((id) => [id, [second, first]])),
    providers.map((id) => ({ id, ids: [first] })),
  )
  expect(jobs).toHaveLength(providers.length)
  expect(
    providerTargets(jobs, ({ options }) => ({
      task: options.task,
      artistId: options.artistId,
      provider: options.provider,
    })),
  ).toEqual(
    Object.fromEntries(
      providers.map((provider) => [
        provider,
        { task: ARTIST_ENRICHMENT_TASK, provider, artistId: first },
      ]),
    ),
  )
})

it('uses the appropriate film IDs for OMDb and MDBList', async () => {
  const imdb = 'matrix-film-imdb'
  const tmdb = 'matrix-film-tmdb'
  const jobs = await checkQueue(
    { target: 'films', ids: [tmdb, 'matrix-film-empty', imdb] },
    { omdb: [imdb], mdblist: [tmdb, imdb] },
    [
      { id: 'omdb', ids: [imdb] },
      { id: 'mdblist', ids: [tmdb] },
    ],
  )
  expect(jobs).toHaveLength(2)
  expect(providerTargets(jobs, ({ scope }) => scope)).toEqual({
    omdb: { mediaType: 'film', mediaItemIds: [imdb], limit: 1 },
    mdblist: { mediaType: 'film', mediaItemIds: [tmdb], limit: 1 },
  })
  const items = await fixture
    .select()
    .from(schema.scrapeJobItem)
    .where(
      inArray(
        schema.scrapeJobItem.jobId,
        jobs.map(({ id }) => id),
      ),
    )
  expect(
    items.map(({ provider, mediaItemId }) => [provider, mediaItemId]).sort(),
  ).toEqual([
    ['mdblist', tmdb],
    ['omdb', imdb],
  ])
})

it('queues only native Discogs collection IDs and no MusicBrainz series scan', async () => {
  const mb = 'matrix-mb-list'
  const discogs = 'matrix-discogs-list'
  const jobs = await checkQueue(
    { target: 'albums/collections', ids: [discogs, 'matrix-local-list', mb] },
    { discogs: [discogs] },
    [{ id: 'discogs', ids: [discogs] }],
  )
  const preview = await post(
    'preview',
    { target: 'albums/collections', ids: [mb] },
    BrowseSourcePreviewSchema,
  )
  expect(preview.sources.map(({ id }) => id)).not.toContain('musicbrainz')
  expect(jobs).toHaveLength(1)
  expect(
    providerTargets(jobs, ({ options }) => ({
      task: options.task,
      collectionId: options.collectionId,
      externalId: options.externalId,
    })),
  ).toEqual({
    discogs: {
      task: ALBUM_COLLECTION_SCAN_TASK,
      collectionId: discogs,
      externalId: '12345',
    },
  })
})

it('syncs the chosen imported playlists and the explicit Liked Songs record', async () => {
  const tracks = 'matrix-tracks-playlist'
  const albums = 'matrix-albums-playlist'
  const liked = 'matrix-liked'
  const tracksJobs = await checkQueue(
    {
      target: 'tracks/playlists',
      action: 'sync',
      ids: ['matrix-blocked-playlist', liked, tracks],
    },
    { spotify: [liked, tracks] },
    [{ id: 'spotify', ids: [liked, tracks] }],
  )
  const albumJobs = await checkQueue(
    {
      target: 'albums/playlists',
      action: 'sync',
      ids: [albums, 'matrix-blocked-playlist'],
    },
    { spotify: [albums] },
    [{ id: 'spotify', ids: [albums] }],
  )
  const options = [...tracksJobs, ...albumJobs].map(({ options }) => options)
  expect(options).toHaveLength(3)
  expect(options).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        task: SPOTIFY_PLAYLIST_IMPORT_TASK,
        source: 'spotify',
        spotifyId: tracksPlaylistId,
        userId: owner.id,
      }),
      expect.objectContaining({
        task: SPOTIFY_PLAYLIST_IMPORT_TASK,
        source: 'spotify',
        spotifyId: albumsPlaylistId,
        userId: owner.id,
      }),
      expect.objectContaining({
        task: SPOTIFY_PLAYLIST_IMPORT_TASK,
        source: 'spotify-liked',
        userId: owner.id,
      }),
    ]),
  )
})

it('queues the selected The Lot Radio episode with a verified station page', async () => {
  const mix = 'lotradio.matrix-ready'
  const jobs = await checkQueue(
    { target: 'mixes', ids: ['lotradio.matrix-ineligible', mix] },
    { lotradio: [mix] },
    [{ id: 'lotradio', ids: [mix] }],
  )
  expect(jobs.map(({ options }) => options)).toEqual([
    expect.objectContaining({
      task: MIX_METADATA_REFRESH_TASK,
      station: 'lotradio',
      mixId: mix,
    }),
  ])
})
