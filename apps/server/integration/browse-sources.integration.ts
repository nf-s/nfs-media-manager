import { randomUUID } from 'node:crypto'
import { eq, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import pg from 'pg'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import {
  BrowseSourcePreviewInputSchema,
  BrowseSourceQueueInputSchema,
} from '@repo/schemas/browse-sources'
import { LASTFM_TRACK_STATS_TASK } from '@repo/schemas/lastfm'
import { AlbumCollectionBrowseQuerySchema } from '@repo/schemas/album-collections'
import { ArtistQuerySchema } from '@repo/schemas/creators'
import { AlbumQuerySchema, FilmQuerySchema } from '@repo/schemas/media'
import { CreateLibraryPlaylistSchema } from '@repo/schemas/library-playlists'
import {
  MIX_METADATA_REFRESH_TASK,
  SubscriptionItemQuerySchema,
} from '@repo/schemas/subscriptions'
import { TIDAL_TRACK_MATCH_TASK } from '@repo/schemas/tidal'
import { env } from '@/env'
import { lastfmPlugin } from '@/plugins/builtin/lastfm'
import { discogsPlugin } from '@/plugins/builtin/discogs'
import { mixStationPlugins } from '@/plugins/builtin/mix-stations'
import { spotifyPlugin } from '@/plugins/builtin/spotify'
import { tidalPlugin } from '@/plugins/builtin/tidal'
import { tmdbPlugin } from '@/plugins/builtin/tmdb'
import * as schema from '@/schemas/db'
import {
  previewBrowseSources,
  queueBrowseSources,
} from '@/services/browse-sources'
import { processQueuedJobById } from '@/services/jobs'
import { resolveBrowseSelection } from '@/services/browse-selection'
import { queryBrowseCount, queryBrowsePageIds } from '@/services/browse'
import {
  PlaylistBrowseQuerySchema,
  TrackQuerySchema,
} from '@repo/schemas/tracks'
import {
  countArtistBrowse,
  listArtistBrowsePage,
} from '@/services/artist-browse'
import {
  countAlbumCollections,
  listAlbumCollectionBrowsePage,
} from '@/services/collections'
import {
  countPlaylists,
  listPlaylistBrowsePage,
} from '@/services/playlist-directory'
import {
  countSubscriptionBrowseItems,
  listSubscriptionBrowsePage,
} from '@/services/subscription-library'
import {
  addLibraryPlaylistEntries,
  createLibraryPlaylist,
  getLibraryPlaylist,
  listLibraryPlaylistEntries,
} from '@/services/library-playlists'
import {
  getJobProviderResponse,
  listJobProviderResponses,
} from '@/services/provider-response-history'

const name = `browse_source_${randomUUID().replaceAll('-', '')}`
const connection = {
  host: env.DATABASE_HOST,
  port: env.DATABASE_PORT,
  user: env.DATABASE_USER,
  password: env.DATABASE_PASSWORD,
}
const admin = new pg.Client({ ...connection, database: env.DATABASE_NAME })
const pool = new pg.Pool({ ...connection, database: name })
let browseWork: { statements: number; windowSizes: number[] } | undefined
const fixture = drizzle(pool, {
  schema,
  logger: {
    logQuery(query, params) {
      if (!browseWork) return
      browseWork.statements += 1
      const canonical = query.replace(/\s+/g, ' ').trim()
      const window =
        /order by (?:m\.id|"playlist"\."id") (?:asc )?limit \$(\d+)$/i.exec(
          canonical,
        )
      if (!window?.[1]) return
      const size = params[Number(window[1]) - 1]
      if (typeof size === 'number') browseWork.windowSizes.push(size)
    },
  },
})
const request = vi.fn<typeof fetch>()
const owner = 'browse-source-fixture-owner'
const extraProviders = new Set<string>()
const trackIds = Array.from(
  { length: 1001 },
  (_, index) => `range-track-${index + 1}`,
)

async function measureBrowseExceptionWork<T>(
  label: string,
  run: () => Promise<T>,
  maxWindows?: number,
) {
  const work = { statements: 0, windowSizes: new Array<number>() }
  browseWork = work
  const started = performance.now()
  try {
    const result = await run()
    process.stdout.write(
      `${label}: ${(performance.now() - started).toFixed(1)} ms, ${work.statements} SQL statements, ${work.windowSizes.length} candidate windows\n`,
    )
    expect(work.windowSizes.length, label).toBeGreaterThanOrEqual(5)
    if (maxWindows !== undefined)
      expect(work.windowSizes.length, label).toBeLessThanOrEqual(maxWindows)
    expect(
      work.windowSizes.every((size) => size === 250),
      label,
    ).toBe(true)
    expect(work.statements, label).toBeLessThanOrEqual(80)
    return result
  } finally {
    browseWork = undefined
  }
}

vi.mock('@/lib/db', () => ({
  get db() {
    return fixture
  },
}))
vi.mock('@/plugins/registry', () => ({
  getScrapePlugin: async (provider: string) =>
    provider === 'lastfm'
      ? lastfmPlugin
      : provider === 'rinse'
        ? mixStationPlugins.rinse
        : provider === 'tidal' && extraProviders.has(provider)
          ? tidalPlugin
          : provider === 'tmdb' && extraProviders.has(provider)
            ? tmdbPlugin
            : provider === 'spotify' && extraProviders.has(provider)
              ? spotifyPlugin
              : provider === 'discogs' && extraProviders.has(provider)
                ? discogsPlugin
                : null,
  listLoadedScrapePlugins: async () => [
    lastfmPlugin,
    mixStationPlugins.rinse,
    ...(extraProviders.has('discogs') ? [discogsPlugin] : []),
  ],
}))

beforeAll(async () => {
  if (!['localhost', '127.0.0.1', '::1'].includes(connection.host))
    throw new Error('This suite requires disposable local PostgreSQL')
  request.mockImplementation(async () => {
    throw new Error('Unexpected provider request')
  })
  vi.stubGlobal('fetch', request)
  await admin.connect()
  await admin.query(`create database ${name}`)
  await migrate(fixture, { migrationsFolder: './drizzle' })
  await fixture.execute(sql`
    insert into "user" (id, name, email) values (${owner}, 'Fixture Owner', 'range-owner@example.test');
  `)
  await pool.query(`
    insert into artist (id, name) values ('range-artist', 'Synthetic Artist');
    insert into media_item (id, slug, title, media_type, in_library)
      select 'range-track-' || n, 'range-track-' || n, 'Range track ' || lpad(n::text, 4, '0'), 'track', true
      from generate_series(1, 1001) n;
    insert into library_track (media_item_id) select id from media_item where id like 'range-track-%';
    insert into media_credit (media_item_id, artist_id, role)
      select id, 'range-artist', 'artist' from media_item where id like 'range-track-%';
    insert into subscription_source (id, type, title, subscribed) values ('rinse.fixture-show', 'rinse', 'Fixture show', true), ('nts.fixture-show', 'nts', 'Synthetic show', true);
    insert into subscription_item (id, source_id, type, title, url, description, published_at, search)
      values ('rinse.fixture', 'rinse.fixture-show', 'rinse', 'Stored fixture episode',
        'https://www.rinse.fm/episodes/synthetic-episode', 'Old description', '2026-01-08', to_tsvector('simple', 'fixture')),
      ('nts.fixture', 'nts.fixture-show', 'nts', 'Stored NTS episode', 'https://www.nts.live/shows/fixture', '', '2026-01-08', to_tsvector('simple', 'fixture'));
  `)
})

afterAll(async () => {
  vi.unstubAllGlobals()
  await pool.end()
  await admin.query(`drop database if exists ${name}`)
  await admin.end()
})

it('reads newly added entries and deduplicates manual and smart playlist members before queueing', async () => {
  const manual = await createLibraryPlaylist(
    CreateLibraryPlaylistSchema.parse({
      type: 'playlist',
      library: 'tracks',
      name: 'Range destination',
    }),
    owner,
  )
  const smart = await createLibraryPlaylist(
    CreateLibraryPlaylistSchema.parse({
      type: 'smart',
      library: 'tracks',
      name: 'First matching track',
      view: { q: 'Range track 0001', limitResults: '1' },
    }),
    owner,
  )
  const added = await addLibraryPlaylistEntries(
    manual.playlist.id,
    { ids: trackIds },
    'skip',
  )
  expect(added.added).toBe(1001)
  expect((await getLibraryPlaylist(manual.playlist.id)).entryCount).toBe(1001)
  const readBack: string[] = []
  for (let page = 1; page <= 11; page++) {
    const result = await listLibraryPlaylistEntries(manual.playlist.id, {
      page,
      size: 100,
    })
    if (result.library !== 'tracks') throw new Error('Expected track entries')
    readBack.push(...result.items.map(({ item }) => item.id))
  }
  expect(readBack).toEqual(trackIds)
  const smartOnly = await previewBrowseSources(
    BrowseSourcePreviewInputSchema.parse({
      target: 'tracks/playlists',
      action: 'members',
      ids: [smart.playlist.id],
    }),
    owner,
  )
  expect(smartOnly.ids).toEqual([trackIds[0]])
  const input = BrowseSourcePreviewInputSchema.parse({
    target: 'tracks/playlists',
    action: 'members',
    ids: [manual.playlist.id, smart.playlist.id],
  })
  const preview = await previewBrowseSources(input, owner)
  expect(preview.ids).toEqual(trackIds)
  expect(preview.titles['range-track-1001']).toBe('Range track 1001')
  const lastfm = preview.sources.find(({ id }) => id === 'lastfm')
  expect(lastfm?.ids).toEqual(trackIds)
  expect(preview.sources.find(({ id }) => id === 'spotify')?.ids).toEqual([])

  await expect(
    queueBrowseSources(
      BrowseSourceQueueInputSchema.parse({
        ...input,
        sources: [{ id: 'lastfm', ids: ['outside-the-preview'] }],
      }),
      owner,
    ),
  ).rejects.toMatchObject({ response: { statusCode: 409 } })
  const receipt = await queueBrowseSources(
    BrowseSourceQueueInputSchema.parse({
      ...input,
      sources: [{ id: 'lastfm', ids: trackIds }],
    }),
    owner,
  )
  expect(receipt.sources).toEqual([
    {
      id: 'lastfm',
      ids: trackIds,
      jobIds: expect.arrayContaining([expect.any(String)]),
    },
  ])
  expect(receipt.warnings).toEqual([])
  const jobs = await fixture
    .select()
    .from(schema.scrapeJob)
    .where(eq(schema.scrapeJob.provider, 'lastfm'))
  expect(jobs).toHaveLength(11)
  expect(
    jobs.every(
      ({ status, options }) =>
        status === 'queued' &&
        options.task === LASTFM_TRACK_STATS_TASK &&
        options.batchId === receipt.batchId,
    ),
  ).toBe(true)
  const queued = jobs.flatMap(({ options }) =>
    Array.isArray(options.trackIds) ? options.trackIds : [],
  )
  expect(new Set(queued)).toEqual(new Set(trackIds))
  expect(queued).toHaveLength(1001)
  expect(request).not.toHaveBeenCalled()
  const after = await previewBrowseSources(input, owner)
  expect(after.sources.find(({ id }) => id === 'lastfm')?.ids).toEqual([])
})

it('queues the explicitly selected episode and links the mocked station response to that episode and job', async () => {
  const input = BrowseSourcePreviewInputSchema.parse({
    target: 'mixes',
    ids: ['rinse.fixture', 'nts.fixture'],
  })
  const preview = await previewBrowseSources(input, owner)
  expect(preview.ids).toEqual(['rinse.fixture', 'nts.fixture'])
  expect(preview.sources.map(({ id, ids }) => ({ id, ids }))).toEqual([
    { id: 'rinse', ids: ['rinse.fixture'] },
    { id: 'lotradio', ids: [] },
  ])
  const result = await queueBrowseSources(
    BrowseSourceQueueInputSchema.parse({
      ...input,
      sources: [{ id: 'rinse', ids: ['rinse.fixture'] }],
    }),
    owner,
  )
  const jobId = result.sources[0]?.jobIds[0]
  if (!jobId) throw new Error('Expected a queued episode job')
  expect(request).not.toHaveBeenCalled()
  request.mockImplementationOnce(async (url) => {
    expect(String(url)).toBe(
      'https://www.rinse.fm/api/query/v1/episodes/synthetic-episode',
    )
    return Response.json({
      entry: {
        id: 'fixture',
        slug: 'synthetic-episode',
        artistTitle: 'Fixture Lead',
        displayTitle: 'with Fixture Guest',
        extract: 'Synthetic station description',
        episodeDate: '2026-01-08',
        episodeTime: '12:00',
        fileUrl: 'https://recordings.example/fixture.mp3',
        parentShow: [
          { id: 'fixture-show', slug: 'fixture-show', title: 'Fixture Show' },
        ],
      },
    })
  })
  await processQueuedJobById(jobId, 'rinse', {
    canContinue: async () => true,
    recordOutcome: async () => {},
  })
  const [job] = await fixture
    .select()
    .from(schema.scrapeJob)
    .where(eq(schema.scrapeJob.id, jobId))
  expect(job, job?.errorMessage ?? undefined).toMatchObject({
    status: 'succeeded',
    options: { task: MIX_METADATA_REFRESH_TASK, mixId: 'rinse.fixture' },
  })
  const responses = await listJobProviderResponses(jobId, { page: 1, size: 10 })
  const response = responses.items[0]
  if (!response) throw new Error('Expected a captured response')
  const saved = await getJobProviderResponse(jobId, response.id)
  expect(saved.body).toMatchObject({
    state: 'captured',
    text: expect.stringContaining('Synthetic station description'),
  })
  const [link] = await fixture
    .select()
    .from(schema.catalogObservation)
    .where(eq(schema.catalogObservation.responseId, response.id))
  expect(link).toMatchObject({
    jobId,
    targetKind: 'subscription-item',
    targetId: 'rinse.fixture',
  })
})

it('reads an imported playlist’s observed membership and queues only verified TIDAL matches', async () => {
  extraProviders.add('tidal')
  await pool.query(`
    update library_track set isrc = 'GBABC2400001' where media_item_id = 'range-track-1';
    update library_track set isrc = 'GBABC2400002' where media_item_id = 'range-track-2';
    insert into playlist (id, name, kind, source) values ('range-import', 'Synthetic imported playlist', 'playlist', 'spotify');
    insert into playlist_item (playlist_id, media_item_id, position) values ('range-import', 'range-track-2', 1);
    insert into catalog_observation (id, target_kind, target_id, provider, operation, details)
      values ('range-playlist-version', 'playlist', 'range-import', 'spotify', 'playlist-contents', '{"version":"fixture 1","complete":true}');
    insert into catalog_observation (id, target_kind, target_id, media_item_id, provider, operation, subject_kind, subject_id, relationship_role, position, details)
      values ('range-playlist-entry', 'track', 'range-track-1', 'range-track-1', 'spotify', 'playlist-contents', 'playlist', 'range-import', 'playlist_entry', 1, '{"version":"fixture 1"}');
  `)
  const input = BrowseSourcePreviewInputSchema.parse({
    target: 'tracks/playlists',
    action: 'members',
    ids: ['range-import'],
  })
  const preview = await previewBrowseSources(input, owner)
  expect(preview.ids).toEqual(['range-track-1'])
  expect(preview.sources.find(({ id }) => id === 'tidal')?.ids).toEqual([
    'range-track-1',
  ])
  const before = request.mock.calls.length
  const receipt = await queueBrowseSources(
    BrowseSourceQueueInputSchema.parse({
      ...input,
      sources: [{ id: 'tidal', ids: ['range-track-1'] }],
    }),
    owner,
  )
  expect(receipt.warnings).toEqual([])
  const [job] = await fixture
    .select()
    .from(schema.scrapeJob)
    .where(eq(schema.scrapeJob.provider, 'tidal'))
  expect(job).toMatchObject({
    status: 'queued',
    scope: { mediaType: 'track', mediaItemIds: ['range-track-1'] },
    options: { task: TIDAL_TRACK_MATCH_TASK, isrc: 'GBABC2400001' },
  })
  expect(request.mock.calls.length).toBe(before)
})

it('scopes the selected outside playlists independently of their mixed-scope members', async () => {
  await pool.query(`
    update media_item set in_library = false where id = 'range-track-10';
    insert into playlist (id, name, kind, catalog_provider, added_to_library)
      values ('range-outside-playlist', 'Outside playlist', 'playlist', 'spotify', false);
    insert into catalog_observation (id, target_kind, target_id, provider, operation, details)
      values ('range-outside-origin', 'playlist', 'range-outside-playlist', 'spotify', 'search', '{}'),
        ('range-outside-version', 'playlist', 'range-outside-playlist', 'spotify', 'playlist-contents', '{"version":"outside 1","complete":true}');
    insert into catalog_observation (id, target_kind, target_id, media_item_id, provider, operation, subject_kind, subject_id, relationship_role, position, details)
      select 'range-outside-entry-' || v.position, 'track', v.id, v.id, 'spotify', 'playlist-contents', 'playlist', 'range-outside-playlist', 'playlist_entry', v.position, '{"version":"outside 1"}'::jsonb
      from (values ('range-track-9', 1), ('range-track-10', 2), ('range-track-9', 3)) v(id, position);
  `)
  const input = {
    target: 'tracks/playlists',
    action: 'members',
    ids: ['range-outside-playlist'],
  }
  const onlyLibrary = await previewBrowseSources(
    BrowseSourcePreviewInputSchema.parse({ ...input, libraryScope: 'library' }),
    owner,
  )
  expect(onlyLibrary.ids).toEqual([])
  for (const libraryScope of ['outside', 'all']) {
    const selected = await previewBrowseSources(
      BrowseSourcePreviewInputSchema.parse({
        ...input,
        libraryScope,
        catalogScope: {
          discoverySourceScope: 'selection',
          discoverySources: 'search',
        },
      }),
      owner,
    )
    expect(selected.ids).toEqual(['range-track-9', 'range-track-10'])
  }
  const mixed = await previewBrowseSources(
    BrowseSourcePreviewInputSchema.parse({
      ...input,
      ids: ['range-outside-playlist', 'range-import'],
      libraryScope: 'all',
    }),
    owner,
  )
  expect(mixed.ids).toEqual([
    'range-track-9',
    'range-track-10',
    'range-track-1',
  ])
})

it('uses the picker’s eligibility for filtered track page, count and positions', async () => {
  await pool.query(
    `update library_track set isrc = 'GBABC2400142' where media_item_id = 'range-track-142'`,
  )
  const params = { eligibleOnly: 'true', sortBy: 'title', direction: 'asc' }
  const unfiltered = await queryBrowsePageIds(
    'track',
    TrackQuerySchema.parse({
      ...params,
      eligibleOnly: undefined,
      page: 1,
      size: 100,
    }),
  )
  expect(unfiltered.ids).toHaveLength(100)
  // Last.fm jobs from the 1,001-member journey are still active. Only the two
  // unqueued TIDAL tracks are currently eligible for any source.
  const expected = ['range-track-2', 'range-track-142']
  const preview = await previewBrowseSources(
    BrowseSourcePreviewInputSchema.parse({
      target: 'tracks',
      ids: [...expected, 'range-track-14'],
    }),
    owner,
  )
  expect([...new Set(preview.sources.flatMap(({ ids }) => ids))]).toEqual(
    expected,
  )

  // Collect statistics on the new 1,001-track fixture before timing the picker.
  await pool.query(
    'analyze media_item, library_track, media_credit, scrape_job',
  )
  const started = performance.now()
  const page = await queryBrowsePageIds(
    'track',
    TrackQuerySchema.parse({ ...params, page: 1, size: 1 }),
  )
  expect(performance.now() - started).toBeLessThan(2_000)
  expect(page.ids).toEqual(expected.slice(0, 1))
  expect(page.hasMore).toBe(true)
  expect(
    await queryBrowseCount('track', TrackQuerySchema.parse(params)),
  ).toEqual({ totalCount: expected.length })
  expect(
    await resolveBrowseSelection(
      { table: 'tracks', query: params, ranges: [[0, 1]], witnesses: [] },
      owner,
    ),
  ).toEqual({ ids: expected })
})

it('queues only reviewed film provider IDs in the selected catalog scope', async () => {
  extraProviders.add('tmdb')
  await pool.query(`
    insert into media_item (id, slug, title, media_type, in_library) values
      ('range-film-in', 'range-film-in', 'Film in the library', 'film', true),
      ('range-film-out', 'range-film-out', 'Film outside the library', 'film', false),
      ('range-film-empty', 'range-film-empty', 'Film with no ID', 'film', true);
    insert into film (media_item_id) select id from media_item where id like 'range-film-%';
    insert into provider_reference (id, media_item_id, provider, reference_type, external_id) values
      ('range-film-provider-in', 'range-film-in', 'imdb', 'imdb', 'tt31415926'),
      ('range-film-provider-out', 'range-film-out', 'imdb', 'imdb', 'tt31415927');
  `)
  const input = BrowseSourcePreviewInputSchema.parse({
    target: 'films',
    ids: ['range-film-in', 'range-film-empty', 'range-film-out'],
  })
  const preview = await previewBrowseSources(input, owner)
  expect(preview.ids).toEqual(['range-film-in', 'range-film-empty'])
  expect(preview.sources.find(({ id }) => id === 'tmdb')?.ids).toEqual([
    'range-film-in',
  ])
  const query = { eligibleOnly: 'true' }
  expect(
    (await queryBrowsePageIds('film', FilmQuerySchema.parse(query))).ids,
  ).toEqual(['range-film-in'])
  expect(
    (await queryBrowseCount('film', FilmQuerySchema.parse(query))).totalCount,
  ).toBe(1)
  expect(
    (
      await resolveBrowseSelection(
        { table: 'films', query, ranges: [[0, 0]], witnesses: [] },
        owner,
      )
    ).ids,
  ).toEqual(['range-film-in'])
  const receipt = await queueBrowseSources(
    BrowseSourceQueueInputSchema.parse({
      ...input,
      sources: [{ id: 'tmdb', ids: ['range-film-in'] }],
    }),
    owner,
  )
  expect(receipt.warnings).toEqual([])
  const [job] = await fixture
    .select()
    .from(schema.scrapeJob)
    .where(eq(schema.scrapeJob.provider, 'tmdb'))
  expect(job).toMatchObject({
    status: 'queued',
    scope: { mediaType: 'film', mediaItemIds: ['range-film-in'] },
  })
  const [item] = await fixture
    .select()
    .from(schema.scrapeJobItem)
    .where(eq(schema.scrapeJobItem.provider, 'tmdb'))
  expect(item).toMatchObject({ status: 'queued', mediaItemId: 'range-film-in' })
})

it('applies exact eligibility before sorting and counting the other source tables', async () => {
  extraProviders.add('discogs')
  extraProviders.add('spotify')
  await pool.query(`
    insert into media_item (id, slug, title, media_type, in_library) values
      ('range-album-with-artist', 'range-album-with-artist', 'Fixture album with artist', 'album', true),
      ('range-album-without-artist', 'range-album-without-artist', 'Fixture album without artist', 'album', true);
    insert into album (media_item_id) select id from media_item where id like 'range-album-%';
    insert into media_credit (media_item_id, artist_id, role) values ('range-album-with-artist', 'range-artist', 'artist');
    insert into playlist (id, name, kind, catalog_provider, catalog_external_id, source, added_to_library) values
      ('range-discogs-collection', 'Fixture Discogs List', 'collection', 'discogs', '12345', null, true),
      ('range-unverified-collection', 'Fixture Local Collection', 'collection', null, null, null, true),
      ('range-liked-songs', 'Fixture Liked', 'playlist', null, null, 'spotify-liked', true);
    insert into playlist_item (playlist_id, media_item_id, position) values
      ('range-discogs-collection', 'range-album-with-artist', 1),
      ('range-unverified-collection', 'range-album-without-artist', 1);
  `)
  const saved = await createLibraryPlaylist(
    CreateLibraryPlaylistSchema.parse({
      type: 'playlist',
      library: 'tracks',
      name: 'Local sync denominator',
    }),
    owner,
  )
  const seriesId = 'bd29b265-1618-4d38-b09e-b2935e0abcc1'
  await fixture.insert(schema.musicBrainzSeries).values({
    id: seriesId,
    name: 'Fixture Core series',
    type: 'Catalog list',
    typeId: 'list',
    entityType: 'release_group',
    ordering: 'automatic',
    disambiguation: '',
    aliases: [],
    revision: 'synthetic',
    snapshotDate: '2026-01-01',
  })
  const filter = { eligibleOnly: 'true' }
  const all = { ...filter, libraryScope: 'all' }

  const albumQuery = AlbumQuerySchema.parse(filter)
  const artistQuery = ArtistQuerySchema.parse(filter)
  const mixQuery = SubscriptionItemQuerySchema.parse({
    ...filter,
    library: 'mixes',
  })
  const collectionQuery = AlbumCollectionBrowseQuerySchema.parse(all)
  const trackPlaylistsQuery = PlaylistBrowseQuerySchema.parse({
    ...filter,
    library: 'tracks',
  })
  const albumPlaylistsQuery = PlaylistBrowseQuerySchema.parse({
    ...filter,
    library: 'albums',
  })
  const checks = [
    {
      table: 'albums',
      ids: ['range-album-with-artist'],
      query: filter,
      page: async () => (await queryBrowsePageIds('album', albumQuery)).ids,
      count: () => queryBrowseCount('album', albumQuery),
    },
    {
      table: 'artists',
      ids: ['range-artist'],
      query: filter,
      page: async () =>
        (await listArtistBrowsePage(artistQuery)).items.map(({ id }) => id),
      count: () => countArtistBrowse(artistQuery),
    },
    {
      table: 'mixes',
      ids: ['rinse.fixture'],
      query: filter,
      page: async () =>
        (await listSubscriptionBrowsePage(mixQuery)).items.map(({ id }) => id),
      count: () => countSubscriptionBrowseItems(mixQuery),
    },
    {
      table: 'albums/collections',
      ids: ['range-discogs-collection'],
      query: all,
      page: async () =>
        (await listAlbumCollectionBrowsePage(collectionQuery)).items.map(
          ({ id }) => id,
        ),
      count: () => countAlbumCollections(collectionQuery),
    },
    {
      table: 'tracks/playlists',
      ids: ['range-liked-songs'],
      query: filter,
      page: async () =>
        (await listPlaylistBrowsePage(trackPlaylistsQuery, owner)).items.map(
          ({ id }) => id,
        ),
      count: () => countPlaylists(trackPlaylistsQuery, owner),
    },
    {
      table: 'albums/playlists',
      ids: ['range-liked-songs'],
      query: filter,
      page: async () =>
        (await listPlaylistBrowsePage(albumPlaylistsQuery, owner)).items.map(
          ({ id }) => id,
        ),
      count: () => countPlaylists(albumPlaylistsQuery, owner),
    },
  ] satisfies Array<{
    table:
      | 'albums'
      | 'artists'
      | 'mixes'
      | 'albums/collections'
      | 'tracks/playlists'
      | 'albums/playlists'
    ids: string[]
    query: Record<string, string>
    page(): Promise<string[]>
    count(): Promise<{ totalCount: number }>
  }>
  for (const check of checks) {
    const start = performance.now()
    expect(await check.page(), check.table).toEqual(check.ids)
    expect(performance.now() - start, check.table).toBeLessThan(2_000)
    expect((await check.count()).totalCount, check.table).toBe(check.ids.length)
    expect(
      (
        await resolveBrowseSelection(
          {
            table: check.table,
            query: check.query,
            ranges: [[0, 0]],
            witnesses: [],
          },
          owner,
        )
      ).ids,
      check.table,
    ).toEqual(check.ids)
  }

  const mixedSync = await previewBrowseSources(
    BrowseSourcePreviewInputSchema.parse({
      target: 'tracks/playlists',
      action: 'sync',
      ids: [saved.playlist.id, 'range-liked-songs'],
    }),
    owner,
  )
  expect(mixedSync.ids).toEqual([saved.playlist.id, 'range-liked-songs'])
  expect(mixedSync.titles[saved.playlist.id]).toBe('Local sync denominator')
  expect(mixedSync.sources.find(({ id }) => id === 'spotify')?.ids).toEqual([
    'range-liked-songs',
  ])
  const seriesRow = `musicbrainz-series:${seriesId}`
  const mixedCollections = await previewBrowseSources(
    BrowseSourcePreviewInputSchema.parse({
      target: 'albums/collections',
      ids: [seriesRow, 'range-discogs-collection'],
      libraryScope: 'all',
    }),
    owner,
  )
  expect(mixedCollections.ids).toEqual([seriesRow, 'range-discogs-collection'])
  expect(mixedCollections.titles[seriesRow]).toBe('Fixture Core series')
  expect(
    mixedCollections.sources.find(({ id }) => id === 'discogs')?.ids,
  ).toEqual(['range-discogs-collection'])
  // Selections saved before the series pass name the series `core-series:<MBID>`.
  const olderRow = `core-series:${seriesId}`
  const olderCollections = await previewBrowseSources(
    BrowseSourcePreviewInputSchema.parse({
      target: 'albums/collections',
      ids: [olderRow],
      libraryScope: 'all',
    }),
    owner,
  )
  expect(olderCollections.ids).toEqual([olderRow])
  expect(olderCollections.titles[olderRow]).toBe('Fixture Core series')
})

it('reads identifier-only albums and legacy collection evidence in bounded batches', async () => {
  extraProviders.add('discogs')
  await pool.query(`
    insert into media_item (id, slug, title, media_type, in_library, metadata)
    select 'exception-album-' || lpad(n::text, 4, '0'), 'exception-album-' || n,
      'Synthetic exception album ' || lpad(n::text, 4, '0'), 'album', true,
      jsonb_build_object('plugin.discogs.details', jsonb_build_object('collections', jsonb_build_array(jsonb_build_object(
        'name', case when n % 2 = 0 then 'Wrong list' else 'Synthetic exception list ' || lpad(n::text, 4, '0') end,
        'id', (10000 + n)::text
      ))))
    from generate_series(1, 1001) n;
    insert into album (media_item_id) select id from media_item where id like 'exception-album-%';
    insert into provider_reference (id, media_item_id, provider, reference_type, external_id)
    select 'reference-' || id, id, 'lastfm', 'mbid', '00000000-0000-4000-8000-' || lpad(right(id, 4), 12, '0')
    from media_item where id like 'exception-album-%';
    insert into playlist (id, name, kind, added_to_library)
    select 'exception-list-' || lpad(n::text, 4, '0'), 'Synthetic exception list ' || lpad(n::text, 4, '0'), 'collection', true
    from generate_series(1, 1001) n;
    insert into playlist_item (playlist_id, media_item_id, position)
    select 'exception-list-' || right(id, 4), id, 1 from media_item where id like 'exception-album-%';
  `)

  const albumParams = {
    eligibleOnly: 'true',
    q: 'Synthetic exception album',
    sortBy: 'title',
    direction: 'asc',
    size: '50',
  }
  const listParams = {
    eligibleOnly: 'true',
    q: 'Synthetic exception list',
    sortBy: 'name',
    direction: 'asc',
    size: '50',
    libraryScope: 'all',
  }
  const albumQuery = AlbumQuerySchema.parse(albumParams)
  const directoryQuery = AlbumCollectionBrowseQuerySchema.parse(listParams)
  const albumStarted = performance.now()
  const albums = await measureBrowseExceptionWork(
    'Identifier-only Albums first page',
    () => queryBrowsePageIds('album', albumQuery),
  )
  const albumPageMs = performance.now() - albumStarted
  expect(albums.ids).toHaveLength(50)
  expect([albums.ids[0], albums.ids.at(-1)]).toEqual([
    'exception-album-0001',
    'exception-album-0050',
  ])
  expect(albumPageMs).toBeLessThan(3_000)
  expect(
    (
      await measureBrowseExceptionWork(
        'Identifier-only Albums exact count',
        () => queryBrowseCount('album', albumQuery),
      )
    ).totalCount,
  ).toBe(1001)
  expect(
    (
      await resolveBrowseSelection(
        {
          table: 'albums',
          query: albumParams,
          ranges: [
            [0, 0],
            [1000, 1000],
          ],
          witnesses: [],
        },
        owner,
      )
    ).ids,
  ).toEqual(['exception-album-0001', 'exception-album-1001'])

  // A missing item key falls back to the album. An explicit empty or malformed
  // collection list on the item must still shadow the album's matching list.
  await pool.query(
    `
    update album set metadata = jsonb_build_object($1::text, jsonb_build_object(
      'collections', jsonb_build_array(jsonb_build_object(
        'name', 'Synthetic exception list ' || right(media_item_id, 4), 'id', '12345'
      ))))
    where media_item_id in ('exception-album-0001', 'exception-album-0002', 'exception-album-0004')
  `,
    [`plugin.${discogsPlugin.manifest.id}.details`],
  )
  await pool.query(
    `
    update media_item set metadata = case when id = 'exception-album-0001' then '{}'::jsonb
      else jsonb_build_object($1::text, jsonb_build_object('collections',
        case when id = 'exception-album-0002' then '[]'::jsonb else '{}'::jsonb end)) end
    where id in ('exception-album-0001', 'exception-album-0002', 'exception-album-0004')
  `,
    [`plugin.${discogsPlugin.manifest.id}.details`],
  )
  await pool.query('analyze media_item, album, playlist, playlist_item')
  const mergedParams = {
    ...listParams,
    library: 'albums',
    includeCollections: 'true',
    types: JSON.stringify(['collection', 'series']),
    size: '1',
  }
  const merged = PlaylistBrowseQuerySchema.parse(mergedParams)
  const dense = await measureBrowseExceptionWork(
    'Dense merged one-row page',
    () => listPlaylistBrowsePage(merged, owner),
    5,
  )
  expect(dense.items.map(({ id }) => id)).toEqual(['exception-list-0001'])

  // Real members but no stored links. These collections belong in the directory,
  // not in a batch sent for legacy link verification.
  await pool.query(`
    insert into media_item (id, slug, title, media_type, in_library)
      values ('without-links', 'without-links', 'Synthetic unlinked album', 'album', true);
    insert into album (media_item_id) values ('without-links');
    insert into playlist (id, name, kind, added_to_library)
      select 'exception-list-' || n, 'Synthetic exception list ' || n, 'collection', true
      from generate_series(1002, 3001) n;
    insert into playlist_item (playlist_id, media_item_id, position)
      select 'exception-list-' || n, 'without-links', 1 from generate_series(1002, 3001) n;
    analyze media_item, album, playlist, playlist_item;
  `)

  const directoryStarted = performance.now()
  const directory = await measureBrowseExceptionWork(
    'Legacy Album Collections first page',
    () => listAlbumCollectionBrowsePage(directoryQuery),
    5,
  )
  const directoryPageMs = performance.now() - directoryStarted
  expect(directory.items).toHaveLength(50)
  expect([directory.items[0]?.id, directory.items.at(-1)?.id]).toEqual([
    'exception-list-0001',
    'exception-list-0099',
  ])
  expect(directoryPageMs).toBeLessThan(3_000)
  expect(
    (
      await measureBrowseExceptionWork(
        'Legacy Album Collections exact count',
        () => countAlbumCollections(directoryQuery),
        5,
      )
    ).totalCount,
  ).toBe(501)
  expect(
    (
      await resolveBrowseSelection(
        {
          table: 'albums/collections',
          query: listParams,
          ranges: [
            [0, 0],
            [500, 500],
          ],
          witnesses: [],
        },
        owner,
      )
    ).ids,
  ).toEqual(['exception-list-0001', 'exception-list-1001'])

  const all = PlaylistBrowseQuerySchema.parse({
    ...mergedParams,
    eligibleOnly: undefined,
  })
  const unfilteredStart = performance.now()
  const unfiltered = await listPlaylistBrowsePage(all, owner)
  process.stdout.write(
    `Unfiltered merged page: ${(performance.now() - unfilteredStart).toFixed(1)} ms\n`,
  )
  expect(unfiltered.items.map(({ id }) => id)).toEqual(['exception-list-0001'])
  expect((await countPlaylists(all, owner)).totalCount).toBe(3001)
  const first = await measureBrowseExceptionWork(
    'Merged one-row page',
    () => listPlaylistBrowsePage(merged, owner),
    5,
  )
  expect(first.items.map(({ id }) => id)).toEqual(['exception-list-0001'])
  expect(first.hasMore).toBe(true)
  expect(
    (
      await measureBrowseExceptionWork(
        'Merged exact count',
        () => countPlaylists(merged, owner),
        5,
      )
    ).totalCount,
  ).toBe(501)
  const selected = await resolveBrowseSelection(
    {
      table: 'albums/playlists',
      query: mergedParams,
      ranges: [
        [0, 0],
        [500, 500],
      ],
      witnesses: [],
    },
    owner,
  )
  expect(selected.ids).toEqual(['exception-list-0001', 'exception-list-1001'])
  const preview = await previewBrowseSources(
    BrowseSourcePreviewInputSchema.parse({
      target: 'albums/collections',
      ids: [
        ...selected.ids,
        'exception-list-0002',
        'exception-list-0004',
        'exception-list-3001',
      ],
      libraryScope: 'all',
    }),
    owner,
  )
  expect(preview.sources.flatMap(({ ids }) => ids)).toEqual(selected.ids)
})
