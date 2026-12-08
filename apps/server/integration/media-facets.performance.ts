import '@hono/zod-openapi'
import { randomUUID } from 'node:crypto'
import { coreSeriesCreditsMetadataKey } from '@repo/schemas/album-artist-credits'
import {
  albumBrowseFields,
  BrowseCountSchema,
  BrowseFieldSchema,
  BrowsePageSliceSchema,
  compareBrowseFacets,
  filmBrowseFields,
} from '@repo/schemas/browse'
import {
  AlbumListItemSchema,
  AlbumQuerySchema,
  FilmListItemSchema,
} from '@repo/schemas/media'
import { AlbumTagCountsQuerySchema } from '@repo/schemas/tag-counts'
import { TrackQuerySchema } from '@repo/schemas/tracks'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import pg from 'pg'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { env } from '@/env'
import * as schema from '@/schemas/db'

const name = 'media_facets_' + randomUUID().replaceAll('-', '')
const connection = {
  host: env.DATABASE_HOST,
  port: env.DATABASE_PORT,
  user: env.DATABASE_USER,
  password: env.DATABASE_PASSWORD,
}
const admin = new pg.Client({ ...connection, database: env.DATABASE_NAME })
const pool = new pg.Pool({
  ...connection,
  database: name,
  statement_timeout: 90000,
})
const logQuery = vi.fn<(statement: string, params: unknown[]) => void>()
const database = drizzle(pool, { schema, logger: { logQuery } })

vi.mock('@/lib/db', () => ({
  get db() {
    return database
  },
}))
vi.mock('@/plugins/registry', async (original) => ({
  ...(await original<typeof import('@/plugins/registry')>()),
  listLoadedScrapePlugins: async () => [],
  listProviderCatalog: async () => [],
}))
vi.mock('@/lib/auth', () => ({
  auth: {
    api: {
      async getSession({ headers }: { headers: Headers }) {
        if (!headers.has('cookie')) return null
        return {
          user: { id: 'fixture-owner', email: 'owner@example.test' },
          session: { userId: 'fixture-owner' },
        }
      },
    },
  },
}))

const noFetch = vi.fn(() => {
  throw new Error('Network forbidden in media facet tests')
})
let created = false
beforeAll(async () => {
  vi.stubGlobal('fetch', noFetch)
  await admin.connect()
  await admin.query('create database ' + name)
  created = true
  await migrate(database, { migrationsFolder: './drizzle' })
  await pool.query(`
    insert into artist (id, name)
    select 'person-' || n, case when n = 1 then 'Orchard Needle' else 'Fixture Person ' || n end
    from generate_series(1, 26000) n;
    insert into media_item (id, slug, media_type, title, in_library, metadata, release_date)
    select 'film-' || n, 'film-' || n, 'film', case when n=1 then 'Orchard Needle' else 'Fixture Film ' || n end,
      n <= 12000, jsonb_build_object('browse', jsonb_build_object('country', jsonb_build_array('Fixture Country ' || n % 6, 'Common Country', 'Common Country'),
        'language', 'Fixture Language ' || n % 9, 'productionCompany', 'Fixture Company ' || n % 140,
        'ratingImdbPersonal', 10 - n::numeric / 1800))
        || case when n % 19 = 0 then '{"legacyHidden":true}'::jsonb else '{}'::jsonb end,
      date '1950-01-01' + n
    from generate_series(1, 18000) n;
    insert into film (media_item_id, watched, source_kind)
    select 'film-' || n, n % 2 = 0, case when n % 2 = 0 then 'disc' else 'digital' end
    from generate_series(1, 18000) n;
    insert into media_item (id, slug, media_type, title, in_library)
    select 'album-' || n, 'album-' || n, 'album', case when n=1 then 'Orchard Needle' else 'Fixture Album ' || n end, n <= 16000
    from generate_series(1, 36000) n;
    insert into album (media_item_id) select id from media_item where media_type = 'album';
    insert into media_item (id, slug, media_type, title, in_library)
    select 'track-' || n, 'track-' || n, 'track', 'Fixture Track ' || n, n <= 60000
    from generate_series(1, 90000) n;
    insert into library_track (media_item_id, album_media_item_id)
    select 'track-' || n, 'album-' || (1 + (n-1) % 36000) from generate_series(1, 90000) n;
    insert into media_credit (media_item_id, role, artist_id, billing_order)
    select 'film-' || n, case when billing=0 then 'director' when billing=1 then 'writer' else 'actor' end,
      'person-' || (1 + (n-1 + 907 * billing) % 26000), billing
    from generate_series(1, 18000) n cross join generate_series(0, 12) billing
    union all select 'album-' || n, 'artist', 'person-' || (1 + (n-1 + 701 * billing) % 26000), billing
    from generate_series(1, 36000) n cross join generate_series(0, 2) billing
    union all select 'track-' || n, 'artist', 'person-' || (1 + (n-1 + 101 * billing) % 26000), billing
    from generate_series(1, 90000) n cross join generate_series(0, 2) billing;
    insert into provider_reference (id, media_item_id, provider, reference_type, external_id)
    select 'imdb-' || n, 'film-' || n, 'imdb', 'imdb', 'tt' || n from generate_series(1, 18000, 2) n;
    insert into tag (id, media_type, name, kind)
    select media_type || '-facet-tag-' || n, media_type, 'Fixture Tag ' || n, 'genre'
    from unnest(array['album','film']::media_type[]) media_type cross join generate_series(1, 130) n;
    insert into media_item_tag (media_item_id, tag_id)
    select 'film-' || n, 'film-facet-tag-' || (1 + (n+label) % 130)
    from generate_series(1, 18000) n cross join generate_series(1, 5) label
    union all select 'album-' || n, 'album-facet-tag-' || (1 + (n+label) % 130)
    from generate_series(1, 36000, 2) n cross join generate_series(1, 4) label;
    insert into artist_provider_snapshot (id, artist_id, provider, payload, normalized_data)
    select 'profile-' || n || '-' || provider, 'person-' || n, provider, '{}',
      jsonb_build_object('tags', (
        select jsonb_agg('Fixture Tag ' || (1 + (n + label) % 130))
        from generate_series(1, 18) label
      ))
    from generate_series(1, 26000) n cross join unnest(array['spotify','lastfm']) provider;
    insert into artist_provider_current_state (artist_id, provider, latest_snapshot_id)
    select artist_id, provider, id from artist_provider_snapshot;
    insert into playlist (id, name, kind, source)
    select 'list-' || n, 'Fixture Playlist ' || n, 'playlist', 'fixture' from generate_series(1, 40) n;
    insert into playlist_item (playlist_id, media_item_id, position)
    select 'list-' || (1 + (n + shift) % 40), 'track-' || n, n
    from generate_series(1, 90000) n cross join generate_series(1, 3) shift;
    insert into tag_occurrence (id, media_item_id, tag_id, raw_name, kind)
    select 'fixture-genre-' || media_item_id || '-' || tag_id, media_item_id, tag_id, 'Fixture Genre', 'genre'
    from media_item_tag where media_item_id like 'film-%' and tag_id like '%0';
    insert into album_facet_state (singleton, builder, maintenance_only)
    values (true, current_user, true);
  `)
  await pool.query('vacuum analyze')
}, 120000)

afterAll(async () => {
  await pool.end()
  if (created) await admin.query('drop database ' + name)
  await admin.end()
  vi.unstubAllGlobals()
  expect(noFetch).not.toHaveBeenCalled()
})

const FacetsSchema = z.object({
  data: z.array(
    z.object({
      field: z.string(),
      value: z.string(),
      count: z.number(),
      label: z.string(),
      subtags: z.number().optional(),
    }),
  ),
})
const PlanSchema = z.array(
  z.object({
    'Execution Time': z.number(),
    Plan: z.object({
      'Shared Hit Blocks': z.number().default(0),
      'Shared Read Blocks': z.number().default(0),
      'Temp Written Blocks': z.number().default(0),
    }),
  }),
)
const PageSchema = z.object({ data: BrowsePageSliceSchema(FilmListItemSchema) })
const CountSchema = z.object({ data: BrowseCountSchema })
const FieldsSchema = z.object({ data: z.array(BrowseFieldSchema) })
const headers = { cookie: 'fixture-session' }

async function expectBudget(
  workload: string,
  [statement, params]: [string, unknown[]],
  budget: { shared: number; temp: number },
) {
  const client = await pool.connect()
  try {
    await client.query('begin')
    await client.query('set local jit = off')
    const { rows } = await client.query<{ 'QUERY PLAN': unknown }>(
      'explain (analyze, buffers, timing off, format json) ' + statement,
      params,
    )
    const plan = PlanSchema.parse(rows[0]?.['QUERY PLAN'])[0]
    if (!plan) throw new Error('Missing query plan')
    const shared =
      plan.Plan['Shared Hit Blocks'] + plan.Plan['Shared Read Blocks']
    const temp = plan.Plan['Temp Written Blocks']
    process.stdout.write(
      `${workload}: ${shared} shared blocks, ${temp} temp writes, ${plan['Execution Time']} ms\n`,
    )
    expect(shared, workload).toBeLessThan(budget.shared)
    expect(temp, workload).toBeLessThan(budget.temp)
  } finally {
    await client.query('rollback')
    client.release()
  }
}

it('bounds broad and typed live Album and Film suggestions while preserving option counts and order', async () => {
  const { default: albums } = await import('@/routes/albums')
  const { default: films } = await import('@/routes/films')
  const libraries = [
    {
      library: 'album',
      routes: albums,
      definitions: albumBrowseFields,
      fields: [
        'edition',
        'artistTag',
        'genre',
        'playlist',
        'albumTag',
        'artist',
        'title',
      ],
      typedFields: ['artist', 'title'],
      tagFields: ['artistTag', 'genre', 'albumTag'],
      broad: { shared: 80000, temp: 16000 },
      typed: { shared: 22000, temp: 2500 },
      typedTag: { shared: 60000, temp: 16000 },
      skipTypedJit: true,
    },
    {
      library: 'film',
      routes: films,
      definitions: filmBrowseFields,
      fields: [
        'country',
        'identification',
        'source',
        'watched',
        'provider',
        'language',
        'genre',
        'productionCompany',
        'actor',
        'director',
        'title',
        'writer',
      ],
      typedFields: ['director', 'title'],
      tagFields: ['genre'],
      broad: { shared: 130000, temp: 2000 },
      typed: { shared: 14000, temp: 100 },
      typedTag: { shared: 14000, temp: 100 },
      skipTypedJit: false,
    },
  ]
  for (const {
    library,
    routes,
    definitions,
    fields,
    typedFields,
    tagFields,
    broad,
    typed,
    typedTag,
    skipTypedJit,
  } of libraries) {
    const response = await routes.request('/fields', { headers })
    expect(response.status).toBe(200)
    expect(FieldsSchema.parse(await response.json()).data).toEqual(definitions)
    for (const [search, expectedFields, budget] of [
      ['', fields, broad],
      ['Orchard Needle', typedFields, typed],
      ['tag', tagFields, typedTag],
      ['not a fixture match', [], typed],
    ] as const) {
      const query = new URLSearchParams({ q: search, limitPerField: '25' })
      logQuery.mockClear()
      const response = await routes.request('/facets?' + query, { headers })
      expect(response.status).toBe(200)
      const rows = FacetsSchema.parse(await response.json()).data
      expect([...new Set(rows.map(({ field }) => field))]).toEqual(
        expectedFields,
      )
      expect(rows).toEqual([...rows].sort(compareBrowseFacets))
      if (search === 'Orchard Needle')
        expect(rows).toMatchObject(
          typedFields.map((field) => ({
            field,
            value: search,
            count: 1,
          })),
        )
      if (search === '' && library === 'album')
        expect(rows.find(({ field }) => field === 'edition')?.count).toBe(16000)
      if (search === '' && library === 'film')
        expect(
          rows.filter(({ field }) => field === 'identification'),
        ).toMatchObject([
          { value: 'Needs ID', count: 5685 },
          { value: 'Identified', count: 5684 },
        ])
      const live = logQuery.mock.calls.find(([sql]) =>
        sql.includes('values_for_field'),
      )
      if (!live) throw new Error('Expected live media facets')
      expect(
        logQuery.mock.calls.some(([sql]) =>
          sql.includes('set local jit = off'),
        ),
      ).toBe(search === '' || skipTypedJit)
      await expectBudget(
        `${library} facets (${search || 'broad'})`,
        live,
        budget,
      )
    }
  }
  const counts = new Map<string, number>()
  for (const libraryScope of ['library', 'outside', 'all']) {
    const query = new URLSearchParams({ q: 'Fixture Tag 20', libraryScope })
    const response = await albums.request('/facets?' + query, { headers })
    expect(response.status).toBe(200)
    const tag = FacetsSchema.parse(await response.json()).data.find(
      ({ field, value }) => field === 'artistTag' && value === 'fixture tag 20',
    )
    if (!tag) throw new Error('Expected an Album artist tag in ' + libraryScope)
    counts.set(libraryScope, tag.count)
  }
  expect(counts.get('all')).toBe(
    (counts.get('library') ?? 0) + (counts.get('outside') ?? 0),
  )
  await pool.query(`
    insert into media_item (id, slug, media_type, title, in_library, metadata)
    values ('album-archived', 'album-archived', 'album', 'Archived Fixture', true, '{"legacyHidden":true}');
    insert into album (media_item_id) values ('album-archived');
    insert into artist (id, name) values ('artist-archived', 'Archived Fixture Artist');
    insert into media_credit (media_item_id, artist_id, role) values ('album-archived', 'artist-archived', 'artist');
    insert into artist_provider_snapshot (id, artist_id, provider, payload, normalized_data)
    values ('profile-archived', 'artist-archived', 'lastfm', '{}', '{"tags":["Archived unique style"]}');
    insert into artist_provider_current_state (artist_id, provider, latest_snapshot_id)
    values ('artist-archived', 'lastfm', 'profile-archived');
  `)
  for (const includeArchived of ['false', 'true']) {
    const query = new URLSearchParams({
      q: 'Archived unique style',
      includeArchived,
    })
    const response = await albums.request('/facets?' + query, { headers })
    expect(response.status).toBe(200)
    const rows = FacetsSchema.parse(await response.json()).data
    expect(rows).toMatchObject(
      includeArchived === 'true'
        ? [
            { field: 'artistTag', value: 'archived unique style', count: 1 },
            { field: 'genre', value: 'archived unique style', count: 1 },
          ]
        : [],
    )
    const selected = new URLSearchParams({
      includeArchived,
      filters: JSON.stringify([
        {
          field: 'artistTag',
          value: 'archived unique style',
        },
      ]),
    })
    const page = await albums.request('/browse-page?' + selected, { headers })
    expect(page.status).toBe(200)
    const pageSchema = z.object({
      data: BrowsePageSliceSchema(AlbumListItemSchema),
    })
    expect(
      pageSchema.parse(await page.json()).data.items.map(({ id }) => id),
    ).toEqual(includeArchived === 'true' ? ['album-archived'] : [])
  }
}, 240000)

// TAGP-16 and TAGP-20 on 52,000 artist profiles: shared blocks of every
// statement a read makes, replayed with EXPLAIN, first measured on PostgreSQL
// 17 in 2026-12, plus half. Before the artist sets read profile keys instead
// of projecting every label, Albums pages and counts with Has tags or Has
// artist tags took 2.1 to 2.8 seconds through the service, Tracks counts 2.6
// to 3.0 seconds, the Albums tag counts 11 to 16 seconds and Albums
// suggestions for "has" 14 seconds.
const presenceBudgets: Record<string, number> = {
  'Albums hasTags Yes, page': 22_712,
  'Albums hasTags Yes, count': 22_262,
  'Albums hasTags No, page': 22_259,
  'Albums hasTags No, count': 22_259,
  'Tracks hasTags Yes, Title page': 25_970,
  'Tracks hasTags Yes, count': 25_860,
  'Tracks hasTags No, Title page': 41_174,
  'Tracks hasTags No, count': 23_951,
  'Albums hasArtistTags Yes, page': 15_528,
  'Albums hasArtistTags Yes, count': 15_078,
  'Albums hasArtistTags No, page': 15_075,
  'Albums hasArtistTags No, count': 15_075,
  'Tracks hasArtistTags Yes, Title page': 17_781,
  'Tracks hasArtistTags Yes, count': 17_672,
  'Tracks hasArtistTags No, Title page': 32_985,
  'Tracks hasArtistTags No, count': 15_762,
  'Albums tag counts, no filters': 25_389,
  'Albums tag counts, Tags filter': 45_852,
  'Albums live suggestions for "has"': 167_717,
}

it('bounds the Has tags fields and the tags of the results shown across many artist profiles', async () => {
  const { listBrowseFacets, queryBrowseCount, queryBrowsePageIds } =
    await import('@/services/browse')
  const { queryAlbumTagCounts } = await import('@/services/browse-tag-counts')
  const filter = (field: string, value: string) =>
    JSON.stringify([{ field, value, mode: 'required' }])
  // Every credited person has a profile with tags, so every library album
  // and track has artist tags and a tag at Auto.
  const counted = (total: number) => async (read: Promise<unknown>) =>
    expect(BrowseCountSchema.parse(await read).totalCount).toBe(total)
  const workloads: {
    label: string
    read: () => Promise<unknown>
    check?: (read: Promise<unknown>) => Promise<void>
  }[] = []
  for (const field of ['hasTags', 'hasArtistTags'])
    for (const value of ['Yes', 'No']) {
      const filters = filter(field, value)
      const yes = value === 'Yes'
      workloads.push(
        {
          label: `Albums ${field} ${value}, page`,
          read: () =>
            queryBrowsePageIds(
              'album',
              AlbumQuerySchema.parse({ size: 100, filters }),
            ),
        },
        {
          label: `Albums ${field} ${value}, count`,
          read: () =>
            queryBrowseCount('album', AlbumQuerySchema.parse({ filters })),
          check: counted(yes ? 16_000 : 0),
        },
        {
          label: `Tracks ${field} ${value}, Title page`,
          read: () =>
            queryBrowsePageIds(
              'track',
              TrackQuerySchema.parse({
                size: 100,
                sortBy: 'title',
                direction: 'asc',
                filters,
              }),
            ),
        },
        {
          label: `Tracks ${field} ${value}, count`,
          read: () =>
            queryBrowseCount('track', TrackQuerySchema.parse({ filters })),
          check: counted(yes ? 60_000 : 0),
        },
      )
    }
  const broad = JSON.stringify([{ field: 'genre', value: 'Fixture Tag 20' }])
  workloads.push(
    {
      label: 'Albums tag counts, no filters',
      read: () => queryAlbumTagCounts(AlbumTagCountsQuerySchema.parse({})),
      check: async (read) =>
        expect(await read).toMatchObject({
          total: 16_000,
          withTags: { count: 16_000, album: 8_000, artist: 16_000 },
        }),
    },
    {
      label: 'Albums tag counts, Tags filter',
      read: () =>
        queryAlbumTagCounts(
          AlbumTagCountsQuerySchema.parse({ filters: broad }),
        ),
    },
    {
      label: 'Albums live suggestions for "has"',
      read: () => listBrowseFacets('album', { q: 'has' }),
    },
  )
  for (const { label, read, check } of workloads) {
    logQuery.mockClear()
    const started = performance.now()
    const result = read()
    await result
    const elapsed = performance.now() - started
    await check?.(result)
    const statements = logQuery.mock.calls.filter(([statement]) =>
      /^\s*(select|with)\b/i.test(statement),
    )
    let shared = 0
    let temp = 0
    let execution = 0
    const client = await pool.connect()
    try {
      for (const [statement, params] of statements) {
        await client.query('begin')
        await client.query('set local jit = off')
        const { rows } = await client.query<{ 'QUERY PLAN': unknown }>(
          'explain (analyze, buffers, timing off, format json) ' + statement,
          params,
        )
        await client.query('rollback')
        const plan = PlanSchema.parse(rows[0]?.['QUERY PLAN'])[0]
        if (!plan) throw new Error('Missing query plan')
        shared +=
          plan.Plan['Shared Hit Blocks'] + plan.Plan['Shared Read Blocks']
        temp += plan.Plan['Temp Written Blocks']
        execution += plan['Execution Time']
      }
    } finally {
      client.release()
    }
    process.stdout.write(
      `${label}: ${elapsed.toFixed(0)} ms through the service, ${statements.length} statements, ${shared} shared blocks, ${temp} temp writes, ${execution.toFixed(0)} ms\n`,
    )
    expect(shared, label).toBeLessThan(presenceBudgets[label] ?? 0)
  }
}, 600000)

it('loads the first Film page from live Genre and Source options without reading the exact count', async () => {
  const { default: films } = await import('@/routes/films')
  const { mergeTags } = await import('@/services/tags')
  await pool.query(`
    insert into tag (id, media_type, name, kind, hidden) values
      ('film-genre-old', 'film', 'Original genre name', 'genre', false),
      ('film-genre-target', 'film', 'Zebra merged label', 'keyword', false),
      ('film-keyword-other', 'film', 'Alfa keyword', 'keyword', false),
      ('film-genre-hidden', 'film', 'Hidden fixture genre', 'genre', true);
    insert into media_item_tag (media_item_id, tag_id) values
      ('film-11999', 'film-genre-old'), ('film-11999', 'film-genre-hidden'),
      ('film-11999', 'film-keyword-other');
    insert into tag_occurrence (id, media_item_id, tag_id, raw_name, kind) values
      ('film-genre-legacy-occurrence', 'film-11999', 'film-genre-old', 'Original genre name', 'genre');
  `)
  const optionsFor = async (search: string, scope = new URLSearchParams()) => {
    scope.set('q', search)
    const response = await films.request('/facets?' + scope, { headers })
    expect(response.status).toBe(200)
    return FacetsSchema.parse(await response.json()).data
  }
  expect(await optionsFor('Original genre')).toMatchObject([
    { field: 'genre', value: 'original genre name', count: 1 },
  ])
  await mergeTags(
    {
      mediaType: 'film',
      sourceIds: ['film-genre-old'],
      targetId: 'film-genre-target',
    },
    null,
  )
  expect(await optionsFor('Original genre')).toEqual([])
  expect(await optionsFor('Hidden fixture genre')).toEqual([])
  expect(
    await optionsFor(
      'Zebra merged label',
      new URLSearchParams({ libraryScope: 'outside' }),
    ),
  ).toEqual([])
  const merged = (await optionsFor('Zebra merged label')).find(
    ({ field }) => field === 'genre',
  )
  const commonGenre = (await optionsFor('Fixture Tag 2')).find(
    ({ field, value }) => field === 'genre' && value === 'fixture tag 2',
  )
  const digital = (await optionsFor('digital')).find(
    ({ field }) => field === 'source',
  )
  if (!merged || !commonGenre || !digital)
    throw new Error('Expected selectable Film options')
  expect(merged.count).toBe(1)
  const allDigital = (
    await optionsFor(
      'digital',
      new URLSearchParams({ includeArchived: 'true' }),
    )
  ).find(({ field }) => field === 'source')
  expect(allDigital?.count).toBe(6000)
  for (const [option, sort] of [
    [commonGenre, 'releaseDate'],
    [merged, 'releaseDate'],
    [digital, 'releaseDate'],
    [digital, 'ratingImdbPersonal'],
  ]) {
    const query = new URLSearchParams({
      page: '1',
      size: '100',
      sortBy: sort,
      direction: 'desc',
      filters: JSON.stringify([{ field: option.field, value: option.value }]),
    })
    logQuery.mockClear()
    const response = await films.request('/browse-page?' + query, { headers })
    expect(response.status).toBe(200)
    const page = PageSchema.parse(await response.json()).data
    expect(page.items).toHaveLength(Math.min(100, option.count))
    expect(page.hasMore).toBe(option.count > 100)
    const hydration = logQuery.mock.calls.filter(([sql]) =>
      sql.includes('"mediaItem_film"'),
    )
    expect(hydration).toHaveLength(1)
    const [read] = hydration
    if (!read) throw new Error('Expected Film hydration')
    expect(read[0]).toContain('genre_occurrence_ids')
    expect(
      logQuery.mock.calls.some(([sql]) => /select\s+count\(\*\)/i.test(sql)),
    ).toBe(false)
    await expectBudget(`film hydration (${option.field}, ${sort})`, read, {
      shared: 16500,
      temp: 1,
    })
    const ids = page.items.map(({ id }) => Number(id.slice('film-'.length)))
    const order = sort === 'ratingImdbPersonal' ? 1 : -1
    expect(ids).toEqual([...ids].sort((left, right) => order * (left - right)))
    expect(ids.every((id) => id <= 12000 && id % 19 !== 0)).toBe(true)
    if (option === merged) {
      expect(page.items.map(({ id }) => id)).toEqual(['film-11999'])
      expect(page.items[0]?.tags.map(({ id }) => id)).toEqual([
        ...[41, 42, 43, 44, 45].map((id) => `film-facet-tag-${id}`),
        'film-genre-target',
        'film-keyword-other',
      ])
    }
    if (option === digital)
      expect(
        page.items.every(({ sourceKind }) => sourceKind === 'digital'),
      ).toBe(true)
    expect(
      page.items
        .flatMap(({ tags }) => tags)
        .some(({ id }) => id === 'film-genre-hidden'),
    ).toBe(false)
    const count = await films.request('/browse-count?' + query, { headers })
    expect(count.status).toBe(200)
    expect(CountSchema.parse(await count.json()).data.totalCount).toBe(
      option.count,
    )
  }
}, 120000)

it('keeps a published Album vocabulary current after unrelated media writes', async () => {
  const { default: albums } = await import('@/routes/albums')
  const { refreshAlbumFacetVocabularyForMaintenance } =
    await import('@/services/browse')
  const publish = async () => {
    await pool.query("update album_facet_state set retry_after = '-infinity'")
    expect(await refreshAlbumFacetVocabularyForMaintenance()).toBe(true)
  }
  await pool.query(
    `update media_item set metadata = jsonb_build_object($1::text, $2::jsonb) where id = 'album-1'`,
    [
      coreSeriesCreditsMetadataKey,
      JSON.stringify({
        credits: [
          {
            billingOrder: 4,
            name: 'Vocabulary retained original',
            musicbrainzId: '10000000-0000-4000-8000-000000000001',
          },
        ],
      }),
    ],
  )
  await publish()

  const before = await albums.request('/facets', { headers })
  expect(before.status).toBe(200)
  const fromVocabulary = FacetsSchema.parse(await before.json())
  expect(fromVocabulary.data.length).toBeGreaterThan(1)
  const unrelatedWrites = [
    "update film set watched = not watched where media_item_id = 'film-1'",
    "update provider_reference set external_id = 'tt9320' where id = 'imdb-1'",
    "update media_credit set artist_id = 'person-26000' where media_item_id = 'film-1' and role = 'director'",
    "insert into provider_reference (id, media_item_id, provider, reference_type, external_id) values ('track-vocabulary-control', 'track-80001', 'fixture', 'fixture', 'fixture')",
  ]
  for (const write of unrelatedWrites) {
    await pool.query(write)
    logQuery.mockClear()
    const after = await albums.request('/facets', { headers })
    expect(after.status).toBe(200)
    expect(FacetsSchema.parse(await after.json())).toEqual(fromVocabulary)
    expect(
      logQuery.mock.calls.some(([statement]) =>
        statement.includes('ready_album_facet_vocabulary'),
      ),
    ).toBe(true)
    expect(
      logQuery.mock.calls.some(([sql]) => sql.includes('values_for_field')),
      write,
    ).toBe(false)
  }

  await pool.query(
    `update media_item
    set metadata = jsonb_set(metadata, array[$1, 'credits', '0', 'name'], to_jsonb('Vocabulary retained updated'::text))
    where id = 'album-1'`,
    [coreSeriesCreditsMetadataKey],
  )
  logQuery.mockClear()
  const afterAlbumEdit = await albums.request('/facets?q=Vocabulary+retained', {
    headers,
  })
  expect(afterAlbumEdit.status).toBe(200)
  expect(FacetsSchema.parse(await afterAlbumEdit.json()).data).toEqual([
    expect.objectContaining({
      field: 'artist',
      value: 'Vocabulary retained updated',
      count: 1,
    }),
  ])
  expect(
    logQuery.mock.calls.some(([sql]) => sql.includes('values_for_field')),
  ).toBe(true)
  await publish()
  await pool.query(
    "update media_credit set billing_order = 4 where media_item_id = 'album-1' and billing_order = 0",
  )
  const afterBillingEdit = await albums.request(
    '/facets?q=Vocabulary+retained',
    { headers },
  )
  expect(afterBillingEdit.status).toBe(200)
  expect(FacetsSchema.parse(await afterBillingEdit.json()).data).toEqual([])
}, 120000)

it('serves Film suggestions from a current vocabulary and uses live rows after edits or outside the library', async () => {
  const { default: films } = await import('@/routes/films')
  const { refreshFilmFacetVocabularyForMaintenance } =
    await import('@/services/browse')
  const { mergeTags } = await import('@/services/tags')

  const publish = async () => {
    await pool.query("update film_facet_state set retry_after = '-infinity'")
    expect(await refreshFilmFacetVocabularyForMaintenance()).toBe(true)
  }

  const read = async (query: string, saved: boolean) => {
    logQuery.mockClear()
    const started = performance.now()
    const response = await films.request('/facets?' + query, { headers })
    expect(response.status).toBe(200)
    const result = FacetsSchema.parse(await response.json())
    const calls = logQuery.mock.calls.slice()
    expect(
      calls.some(([statement]) => statement.includes('values_for_field')),
    ).toBe(!saved)
    expect(
      calls.some(([statement]) =>
        statement.includes('insert into film_facet_value'),
      ),
    ).toBe(false)
    return { result, calls, elapsed: performance.now() - started }
  }

  await pool.query(`
    insert into tag (id, media_type, name, kind) values
      ('vocabulary-genre-old', 'film', 'Vocabulary original genre', 'genre'),
      ('vocabulary-genre-new', 'film', 'Vocabulary replacement genre', 'genre');
    insert into media_item_tag (media_item_id, tag_id) values
      ('film-1', 'vocabulary-genre-old');
  `)

  const queries = ['', 'fi', 'Orchard Needle', 'Vocabulary original genre']
  const cold = new Map<string, Awaited<ReturnType<typeof read>>>()
  for (const q of queries) {
    cold.set(q, await read(new URLSearchParams({ q }).toString(), false))
  }
  await publish()
  for (const q of queries) {
    const saved = await read(new URLSearchParams({ q }).toString(), true)
    const baseline = cold.get(q)
    if (!baseline) throw new Error('Missing cold Film result')
    expect(saved.result).toEqual(baseline.result)
    const statement = saved.calls.find(([sql]) =>
      sql.includes('ready_film_facet_vocabulary'),
    )
    if (!statement) throw new Error('Missing Film vocabulary read')
    await expectBudget(`film vocabulary (${q || 'broad'})`, statement, {
      shared: 2600,
      temp: 1,
    })
    process.stdout.write(
      `film API (${q || 'broad'}): ${baseline.elapsed.toFixed(1)} ms cold, ${saved.elapsed.toFixed(1)} ms saved\n`,
    )
  }
  const archived = await read('includeArchived=true&q=Common+Country', false)
  expect(archived.result.data).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        field: 'country',
        value: 'Common Country',
        count: 12000,
      }),
    ]),
  )
  const outside = await read(
    'libraryScope=outside&q=Vocabulary+original+genre',
    false,
  )
  expect(outside.result.data).toEqual([])

  await pool.query(
    "update media_item set title = 'Vocabulary fresh film' where id = 'film-1'",
  )
  const renamed = await read('q=Vocabulary+fresh+film', false)
  expect(renamed.result.data).toEqual([
    expect.objectContaining({
      field: 'title',
      value: 'Vocabulary fresh film',
      count: 1,
    }),
  ])
  await publish()
  await mergeTags(
    {
      mediaType: 'film',
      sourceIds: ['vocabulary-genre-old'],
      targetId: 'vocabulary-genre-new',
    },
    null,
  )
  expect(
    (await read('q=Vocabulary+original+genre', false)).result.data,
  ).toEqual([])
  expect(
    (await read('q=Vocabulary+replacement+genre', false)).result.data,
  ).toEqual([
    expect.objectContaining({
      field: 'genre',
      value: 'vocabulary replacement genre',
      count: 1,
    }),
  ])
  await publish()
  expect((await read('q=Vocabulary+fresh+film', true)).result).toEqual(
    renamed.result,
  )
  await pool.query(
    'alter table film_facet_value rename to fixture_missing_film_facet_value',
  )
  try {
    expect((await read('q=Vocabulary+fresh+film', false)).result).toEqual(
      renamed.result,
    )
  } finally {
    await pool.query(
      'alter table fixture_missing_film_facet_value rename to film_facet_value',
    )
  }
  await pool.query(
    "update media_item set in_library = false where id = 'film-1'",
  )
  expect((await read('q=Vocabulary+fresh+film', false)).result.data).toEqual([])
  expect(
    (await read('libraryScope=outside&q=Vocabulary+fresh+film', false)).result,
  ).toEqual(renamed.result)
}, 120000)

it('counts shared Album profiles once per edition and stays exact through a tag merge', async () => {
  const { default: albums } = await import('@/routes/albums')
  const { refreshAlbumFacetVocabularyForMaintenance } =
    await import('@/services/browse')
  const { mergeTags } = await import('@/services/tags')

  await pool.query(`
    insert into media_item (id, slug, media_type, title, in_library, metadata)
    select 'grouped-' || variant, 'grouped-' || variant, 'album', 'Grouped ' || variant,
      true, case when variant = 'hidden' then '{"legacyHidden":true}'::jsonb else '{}'::jsonb end
    from unnest(array['release', 'inherited', 'dense', 'hidden']) variant;
    insert into album (media_item_id) select id from media_item where id like 'grouped-%';
    insert into artist (id, name) values
      ('grouped-artist-a', 'Grouped Artist A'), ('grouped-artist-b', 'Grouped Artist B');
    insert into media_credit (media_item_id, artist_id, role)
    select m.id, a.id, 'artist' from media_item m cross join artist a
    where m.id like 'grouped-%' and a.id like 'grouped-artist-%';
    insert into artist_provider_snapshot (id, artist_id, provider, payload, normalized_data)
    select a.id || '-' || provider, a.id, provider, '{}',
      '{"tags":["Artist fallback marker","Artist fallback marker"]}'
    from artist a cross join unnest(array['spotify','lastfm']) provider
    where a.id like 'grouped-artist-%';
    insert into artist_provider_current_state (artist_id, provider, latest_snapshot_id)
    select artist_id, provider, id from artist_provider_snapshot where artist_id like 'grouped-artist-%';
    insert into tag (id, media_type, name, kind) values
      ('grouped-tag-source', 'album', 'Artist fallback marker', 'genre'),
      ('grouped-tag-target', 'album', 'Artist replacement marker', 'genre');
    insert into media_item_tag (media_item_id, tag_id) values
      ('grouped-release', 'grouped-tag-source'),
      ('grouped-dense', 'album-facet-tag-1'),
      ('grouped-dense', 'album-facet-tag-2');
  `)

  const read = async (includeArchived = false, tagLevels?: string) => {
    logQuery.mockClear()
    const params = new URLSearchParams({
      q: 'artist',
      includeArchived: String(includeArchived),
    })
    if (tagLevels) params.set('tagLevels', tagLevels)
    const response = await albums.request('/facets?' + params, { headers })
    expect(response.status).toBe(200)
    const { data } = FacetsSchema.parse(await response.json())
    expect(data).toEqual([...data].sort(compareBrowseFacets))
    return {
      data,
      live: logQuery.mock.calls.some(([statement]) =>
        statement.includes('browse_album_facet_set_labels'),
      ),
    }
  }
  const check = async (value: string, archived = false) => {
    const result = await read(archived)
    const total = archived ? 3 : 2
    expect(
      result.data.filter(
        (option) => option.field === 'genre' && option.value === value,
      ),
    ).toMatchObject([{ count: total }])
    const query = new URLSearchParams({
      sortBy: 'dateAdded',
      includeArchived: String(archived),
      filters: JSON.stringify([{ field: 'genre', value, mode: 'required' }]),
    })
    const count = await albums.request('/browse-count?' + query, { headers })
    expect(count.status).toBe(200)
    expect(CountSchema.parse(await count.json()).data.totalCount).toBe(total)
    return result
  }
  const publish = async () => {
    await pool.query("update album_facet_state set retry_after = '-infinity'")
    expect(await refreshAlbumFacetVocabularyForMaintenance()).toBe(true)
  }

  const before = await check('artist fallback marker')
  expect(before.live).toBe(true)
  expect((await check('artist fallback marker', true)).live).toBe(true)
  const artistLocation = await read(false, 'artist')
  expect(artistLocation.live).toBe(true)
  expect(
    artistLocation.data.filter(
      (option) =>
        option.field === 'genre' && option.value === 'artist fallback marker',
    ),
  ).toMatchObject([{ count: 3 }])
  await publish()
  expect(await read()).toEqual({ data: before.data, live: false })
  expect((await read(false, 'artist')).data).toEqual(artistLocation.data)

  await mergeTags(
    {
      mediaType: 'album',
      sourceIds: ['grouped-tag-source'],
      targetId: 'grouped-tag-target',
    },
    null,
  )
  const after = await check('artist replacement marker')
  expect(after.live).toBe(true)
  expect(
    after.data.some((option) => option.value === 'artist fallback marker'),
  ).toBe(false)
  await publish()
  expect(await read()).toEqual({ data: after.data, live: false })
}, 120000)
