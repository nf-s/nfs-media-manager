import { randomUUID } from 'node:crypto'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import pg from 'pg'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { AlbumQuerySchema } from '@repo/schemas/media'
import { coreSeriesCreditsMetadataKey } from '@repo/schemas/album-artist-credits'
import { env } from '@/env'
import * as schema from '@/schemas/db'
import { ExplainSchema } from './fixtures/track-performance'

const name = 'album_first_page_' + randomUUID().replaceAll('-', '')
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
  max: 2,
  options: '-c jit=off -c timezone=UTC',
})
const logQuery = vi.fn<(query: string, values: unknown[]) => void>()
const database = drizzle(pool, { schema, logger: { logQuery } })
vi.mock('@/lib/db', () => ({
  get db() {
    return database
  },
}))
let created = false

beforeAll(async () => {
  await admin.connect()
  await admin.query('create database ' + name)
  created = true
  const migration = await pool.connect()
  try {
    await migrate(drizzle(migration), { migrationsFolder: './drizzle' })
  } finally {
    migration.release(true)
  }
  const session = await pool.connect()
  try {
    await session.query(`
      insert into artist (id, name)
      select 'artist-' || n, 'Fixture artist ' || lpad(n::text, 5, '0')
        from generate_series(1, 12000) n;
      insert into media_item (id, slug, media_type, title, metadata, in_library, release_date)
      select 'album-' || n, 'album-' || n, 'album',
        'Fixture album ' || lpad((n % 20000)::text, 5, '0'),
        jsonb_build_object('legacyHidden', n % 83 = 0, 'browse',
          jsonb_build_object('scrobbles', n % 150)) ||
          case when n % 4 <> 0 then jsonb_build_object('${coreSeriesCreditsMetadataKey}', jsonb_build_object('credits', jsonb_build_array(
            jsonb_build_object('name', 'Catalogue artist ' || n, 'billingOrder', 0, 'musicbrainzId', '00000000-0000-4000-8000-000000000001'),
            jsonb_build_object('name', 'Guest artist ' || n, 'billingOrder', 1, 'musicbrainzId', '00000000-0000-4000-8000-000000000002')
          ))) else '{}'::jsonb end, n % 40 = 0,
        case when n % 13 <> 0 then make_date(1995 + n % 27, 1, 1) end
      from generate_series(1, 160000) n;
      insert into album (media_item_id, date_added, edition_of_id)
      select 'album-' || n,
        case when n % 7 <> 0 then timestamp '2025-01-01 00:00:00' - (n % 1000) * interval '1 day' end,
        case when n % 17 = 0 then 'album-' || (n-1) end
      from generate_series(1, 160000) n;
      insert into media_credit (media_item_id, artist_id, role, billing_order)
      select 'album-' || n, 'artist-' || (n % 12000 + 1), 'artist', slot
      from generate_series(1, 160000) n cross join generate_series(0, 1) slot
      where slot = 0 or n % 19 = 0
      on conflict do nothing;
      insert into lastfm_scrobble (id, username, listened_at, artist_name, track_name, artist_key, track_key, album_media_item_id)
      select 'listen-' || n, 'fixture', timestamp '2025-01-01 00:00:00' - n * interval '1 hour',
        'Fixture artist', 'Fixture track', 'fixture artist', 'fixture track',
        'album-' || ((n % 4000 + 1) * 40)
      from generate_series(1, 320000) n;
    `)
    await session.query('vacuum analyze')
  } finally {
    session.release()
  }
}, 120_000)

afterAll(async () => {
  await pool.end()
  if (created) await admin.query('drop database ' + name)
  await admin.end()
})

it('bounds page ID reads for broad Album Added and Artist orders', async () => {
  const { queryBrowsePageIds } = await import('@/services/browse')
  for (const scope of ['outside', 'all']) {
    for (const sortBy of ['dateAdded', 'artist']) {
      const query = AlbumQuerySchema.parse({
        sortBy,
        libraryScope: scope,
        size: 100,
      })
      logQuery.mockClear()
      const page = await queryBrowsePageIds('album', query)
      expect(page.ids).toHaveLength(100)
      expect(page.hasMore).toBe(true)
      expect(logQuery).toHaveBeenCalledTimes(1)
      const [statement, values] = logQuery.mock.calls[0] ?? []
      if (!statement) throw new Error('Expected an Album page statement')
      const explain = await pool.query(
        'explain (analyze, buffers, timing off, format json) ' + statement,
        values,
      )
      const [
        {
          'QUERY PLAN': [{ Plan: plan }],
        },
      ] = ExplainSchema.parse(explain.rows)
      expect(
        plan['Shared Hit Blocks'] + plan['Shared Read Blocks'],
      ).toBeLessThan(110_000)
    }
  }
})

async function expectReadBudget(label: string, maxBlocks: number) {
  const reads = logQuery.mock.calls.filter(
    ([sql]) => !sql.includes('pg_current_snapshot'),
  )
  expect(reads, label).toHaveLength(1)
  const [statement, values] = reads[0] ?? []
  if (!statement) throw new Error('Expected one Album read')
  const { rows } = await pool.query(
    'explain (analyze, buffers, timing off, format json) ' + statement,
    values,
  )
  const [
    {
      'QUERY PLAN': [result],
    },
  ] = ExplainSchema.parse(rows)
  const { Plan: plan } = result
  const blocks = plan['Shared Hit Blocks'] + plan['Shared Read Blocks']
  const tempBlocks = plan['Temp Read Blocks'] + plan['Temp Written Blocks']
  process.stdout.write(
    `${label}: ${blocks}/${maxBlocks} blocks, ${tempBlocks} temp, ${result['Execution Time'].toFixed(1)} ms\n`,
  )
  expect(blocks, label).toBeLessThan(maxBlocks)
  expect(tempBlocks, label).toBe(0)
  return statement
}

it('bounds independent Album totals and page selection for release dates and tags', async () => {
  await pool.query(`
    insert into tag (id, media_type, name) values
      ('period-root', 'album', 'Fixture period'),
      ('period-child', 'album', 'Fixture period child'),
      ('period-alias', 'album', 'Fixture period old'),
      ('period-other', 'album', 'Fixture other'),
      ('period-third', 'album', 'Fixture third');
    insert into tag_identity (media_type, normalized_name, kind, tag_id)
      select media_type, lower(name), 'general', id from tag;
    insert into tag_alias (source_tag_id, target_tag_id) values ('period-alias','period-root');
    insert into tag_ancestor (media_type, descendant_key, ancestor_key)
      values ('album', 'fixture period child', 'fixture period');
    insert into media_item_tag (media_item_id, tag_id)
      select 'album-' || n, 'period-child' from generate_series(1,160000) n where n % 3 = 0
      union all
      select 'album-' || n, 'period-other' from generate_series(1,160000) n where n % 7 = 0
      union all
      select 'album-' || n, 'period-third' from generate_series(1,160000) n where n % 11 = 0;
    insert into artist_provider_snapshot (id, artist_id, provider, payload, normalized_data)
      select 'period-profile-' || n, 'artist-' || n, 'lastfm', '{}', '{"tags":["Fixture period old"]}'::jsonb
      from generate_series(1,12000) n where n % 5 < 2;
    insert into artist_provider_current_state (artist_id, provider, latest_snapshot_id)
      select artist_id, provider, id from artist_provider_snapshot where id like 'period-profile-%';
  `)
  await pool.query('vacuum analyze')
  const { queryBrowsePageIds, queryBrowseCount, queryBrowseCounts } =
    await import('@/services/browse')
  const { listAlbumBrowsePage, listAlbums } = await import('@/services/media')
  const releaseRange = {
    field: 'releaseDate',
    min: Date.UTC(2009, 0, 1),
    max: Date.UTC(2019, 11, 31),
    includeMissing: false,
  }
  const ranges = JSON.stringify([releaseRange])
  const matchesTag = (n: number) => n % 3 === 0
  const matchesGenre = (n: number) =>
    matchesTag(n) ||
    (((n % 12000) + 1) % 5 < 2 && (n % 7 !== 0 || n % 11 !== 0))
  const cases = [
    {
      field: undefined,
      mode: undefined,
      match: () => true,
      sortBy: 'releaseDate',
      max: 13_000,
    },
    {
      field: 'genre',
      mode: 'required',
      match: matchesGenre,
      sortBy: 'scrobbles',
      max: 65_000,
    },
    {
      field: 'genre',
      mode: 'exclude',
      match: (n: number) => !matchesGenre(n),
      sortBy: 'scrobbles',
      max: 65_000,
    },
    {
      field: 'albumTag',
      mode: 'any',
      match: matchesTag,
      sortBy: 'scrobbles',
      max: 16_000,
    },
  ] as const
  const visible = Array.from({ length: 160000 }, (_, n) => n + 1).filter(
    (n) => n % 83 !== 0 && n % 17 !== 0,
  )
  for (const libraryScope of ['library', 'all', 'outside'] as const) {
    const scoped = visible.filter(
      (n) =>
        libraryScope === 'all' ||
        (n % 40 === 0) === (libraryScope === 'library'),
    )
    for (const { field, mode, match, sortBy, max } of cases) {
      const query = AlbumQuerySchema.parse({
        libraryScope,
        size: 100,
        ranges,
        sortBy,
        filters: field
          ? JSON.stringify([{ field, mode, value: 'Fixture period old' }])
          : undefined,
      })
      const orderValue =
        sortBy === 'releaseDate'
          ? (n: number) => n % 27
          : (n: number) => n % 150
      const matches = scoped
        .filter((n) => n % 13 !== 0 && n % 27 >= 14 && n % 27 <= 24 && match(n))
        .map((n) => ({ id: 'album-' + n, value: orderValue(n) }))
        .sort((a, b) => b.value - a.value || (a.id < b.id ? -1 : 1))
      const label =
        `${libraryScope} ${field ?? 'release date'} ${mode ?? ''}`.trimEnd()
      logQuery.mockClear()
      expect(
        await queryBrowseCounts('album', { ...query, sortBy: 'dateAdded' }),
        label,
      ).toEqual({ totalCount: matches.length, unfilteredCount: scoped.length })
      expect(logQuery, label).toHaveBeenCalledTimes(3)
      const countSql = await expectReadBudget(`${label} count`, max)
      expect(countSql).toContain('count(*) filter')

      logQuery.mockClear()
      expect(await queryBrowseCounts('album', { ...query, page: 2 })).toEqual({
        totalCount: matches.length,
        unfilteredCount: scoped.length,
      })
      expect(logQuery, label).toHaveBeenCalledTimes(1)
      expect(logQuery.mock.calls[0]?.[0]).toContain('pg_current_snapshot')

      logQuery.mockClear()
      expect(await queryBrowsePageIds('album', query), label).toMatchObject({
        ids: matches.slice(0, query.size).map(({ id }) => id),
        hasMore: matches.length > query.size,
      })
      const pageSql = await expectReadBudget(`${label} page`, max)
      expect(logQuery, label).toHaveBeenCalledTimes(1)
      expect(pageSql).not.toContain('count(*) filter')
      if (field === 'albumTag')
        expect(pageSql).toContain(
          'tag_id = any(array(select id from location_tags))',
        )
      if (field) continue

      const page = await listAlbumBrowsePage(query)
      logQuery.mockClear()
      const combined = await listAlbums(query)
      expect(combined).toEqual({
        items: page.items,
        totalCount: matches.length,
        pageCount: Math.ceil(matches.length / query.size),
      })
      expect(
        logQuery.mock.calls.filter(([sql]) =>
          sql.startsWith('select count(*)::int'),
        ),
      ).toHaveLength(1)
      expect(
        logQuery.mock.calls.filter(([sql]) =>
          sql.includes('pg_current_snapshot'),
        ),
      ).toHaveLength(2)
      logQuery.mockClear()
      expect(
        await queryBrowseCount('album', { ...query, sortBy: 'scrobbles' }),
      ).toEqual({
        totalCount: matches.length,
      })
      expect(logQuery).toHaveBeenCalledTimes(1)
      expect(logQuery.mock.calls[0]?.[0]).toContain('pg_current_snapshot')
    }
  }

  const library = AlbumQuerySchema.parse({ ranges })
  const before = await queryBrowseCounts('album', library)
  // This Album enters the date range after an edit and becomes an edition
  // after its merge. The default scope hides it, and explicit editions show it.
  await pool.query(
    "update media_item set release_date = '2011-01-01' where id = 'album-40'",
  )
  expect((await queryBrowseCounts('album', library)).totalCount).toBe(
    before.totalCount + 1,
  )
  const includesEditions = {
    ...library,
    editions: 'true',
  } satisfies typeof library
  await pool.query(
    "update album set edition_of_id = 'album-80' where media_item_id = 'album-40'",
  )
  expect(await queryBrowseCounts('album', library)).toEqual({
    totalCount: before.totalCount,
    unfilteredCount: before.unfilteredCount - 1,
  })
  const libraryMembers = Array.from({ length: 4000 }, (_, n) => (n + 1) * 40)
  const dated = (n: number) =>
    n === 40 || (n % 13 !== 0 && n % 27 >= 14 && n % 27 <= 24)
  const unarchived = libraryMembers.filter((n) => n % 83 !== 0)
  expect(await queryBrowseCounts('album', includesEditions)).toEqual({
    totalCount: unarchived.filter(dated).length,
    unfilteredCount: unarchived.length,
  })
  expect(
    await queryBrowseCounts('album', {
      ...includesEditions,
      includeArchived: 'true',
    }),
  ).toEqual({
    totalCount: libraryMembers.filter(dated).length,
    unfilteredCount: libraryMembers.length,
  })
  const tagNavigation = AlbumQuerySchema.parse({
    ranges,
    tag: 'Fixture period old',
  })
  const tagScope = visible.filter(
    (n) => n % 40 === 0 && n !== 40 && matchesGenre(n),
  )
  expect(await queryBrowseCounts('album', tagNavigation)).toEqual({
    totalCount: tagScope.filter(dated).length,
    unfilteredCount: tagScope.length,
  })
  const withMissing = AlbumQuerySchema.parse({
    ranges: JSON.stringify([{ ...releaseRange, includeMissing: true }]),
  })
  const missing = visible.filter((n) => n % 40 === 0 && n % 13 === 0).length
  expect((await queryBrowseCounts('album', withMissing)).totalCount).toBe(
    before.totalCount + missing,
  )
  expect(
    await queryBrowseCounts('album', { ...withMissing, limitResults: 25 }),
  ).toEqual({
    totalCount: 25,
    unfilteredCount: before.unfilteredCount - 1,
  })
}, 360_000)

it('preserves Album first-page order, filters and exact count', async () => {
  await pool.query(`
    insert into artist (id, name) values ('boundary-artist-a', 'Alice'), ('boundary-artist-z', 'Zulu');
    insert into media_item (id, slug, media_type, title, source_label, metadata, in_library)
    select 'boundary-' || n, 'boundary-' || n, 'album', 'Fixture boundary', 'Fixture boundary',
      case n
        when 1 then '{"${coreSeriesCreditsMetadataKey}":{"credits":[{"name":"Aardvark","billingOrder":0,"musicbrainzId":"00000000-0000-4000-8000-000000000001"}]}}'
        when 2 then '{"${coreSeriesCreditsMetadataKey}":{"credits":[{"name":"Boris","billingOrder":0,"musicbrainzId":"00000000-0000-4000-8000-000000000001"}]}}'
        when 3 then '{"${coreSeriesCreditsMetadataKey}":{"credits":"Malformed"}}'
        when 5 then '{"${coreSeriesCreditsMetadataKey}":{"credits":[{"name":"Carmen","billingOrder":1,"musicbrainzId":"00000000-0000-4000-8000-000000000001"}]}}'
        when 6 then '{"legacyHidden":true}'
        else '{}' end::jsonb,
      n % 2 = 0
    from generate_series(1, 7) n;
    insert into album (media_item_id, date_added, edition_of_id) values
      ('boundary-1', '2024-01-04', null), ('boundary-2', null, null),
      ('boundary-3', '2024-01-03', null), ('boundary-4', '2024-01-03', null),
      ('boundary-5', null, null), ('boundary-6', '2024-01-06', null),
      ('boundary-7', '2024-01-07', 'boundary-1');
    insert into media_credit (media_item_id, artist_id, role, billing_order) values
      ('boundary-1', 'boundary-artist-z', 'artist', 0),
      ('boundary-2', 'boundary-artist-z', 'artist', 1),
      ('boundary-4', 'boundary-artist-z', 'artist', 0),
      ('boundary-4', 'boundary-artist-a', 'artist', 0);
    insert into lastfm_scrobble (id, username, listened_at, artist_name, track_name, artist_key, track_key, album_media_item_id) values
      ('boundary-listen-1', 'fixture', '2024-01-01', 'Artist', 'Track', 'artist', 'track', 'boundary-1'),
      ('boundary-listen-2', 'fixture', '2024-01-02', 'Artist', 'Track', 'artist', 'track', 'boundary-2'),
      ('boundary-listen-3', 'fixture', '2024-01-04', 'Artist', 'Track', 'artist', 'track', 'boundary-3');
  `)
  const { queryBrowsePageIds, queryBrowsePositions, queryBrowseCounts } =
    await import('@/services/browse')
  for (const { sortBy, direction, order } of [
    { sortBy: 'artist', direction: 'asc', order: [4, 2, 5, 1, 3] },
    { sortBy: 'artist', direction: 'desc', order: [1, 5, 2, 4, 3] },
    { sortBy: 'dateAdded', direction: 'asc', order: [1, 2, 3, 4, 5] },
    { sortBy: 'dateAdded', direction: 'desc', order: [3, 4, 2, 1, 5] },
  ]) {
    const query = AlbumQuerySchema.parse({
      sortBy,
      direction,
      size: 2,
      libraryScope: 'all',
      filters: JSON.stringify([
        { field: 'source', value: 'Fixture boundary', mode: 'required' },
      ]),
      q: 'Fixture boundary',
    })
    const ids = order.map((n) => 'boundary-' + n)
    const page = await queryBrowsePageIds('album', query)
    expect(page.ids).toEqual(ids.slice(0, 2))
    expect(page.hasMore).toBe(true)
    const second = await queryBrowsePageIds('album', { ...query, page: 2 })
    expect(second.ids).toEqual(ids.slice(2, 4))
    const positions = await queryBrowsePositions(
      'album',
      query,
      [0, 1, 2, 3, 4],
    )
    expect(positions.map(({ id }) => id)).toEqual(ids)
    expect((await queryBrowseCounts('album', query)).totalCount).toBe(
      ids.length,
    )
  }
})
