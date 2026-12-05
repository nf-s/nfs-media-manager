import '@hono/zod-openapi'
import { randomUUID } from 'node:crypto'
import {
  albumBrowseFields,
  BrowseCountSchema,
  BrowseFieldSchema,
  BrowsePageSliceSchema,
  compareBrowseFacets,
  filmBrowseFields,
} from '@repo/schemas/browse'
import { AlbumListItemSchema, FilmListItemSchema } from '@repo/schemas/media'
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
      broad: { shared: 80000, temp: 30000 },
      typed: { shared: 22000, temp: 2500 },
      typedTag: { shared: 60000, temp: 30000 },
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
