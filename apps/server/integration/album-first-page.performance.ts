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
      insert into media_item (id, slug, media_type, title, metadata, in_library)
      select 'album-' || n, 'album-' || n, 'album',
        'Fixture album ' || lpad((n % 20000)::text, 5, '0'),
        jsonb_build_object('legacyHidden', n % 83 = 0, 'browse',
          jsonb_build_object('scrobbles', n % 150)) ||
          case when n % 4 <> 0 then jsonb_build_object('${coreSeriesCreditsMetadataKey}', jsonb_build_object('credits', jsonb_build_array(
            jsonb_build_object('name', 'Catalogue artist ' || n, 'billingOrder', 0, 'musicbrainzId', '00000000-0000-4000-8000-000000000001'),
            jsonb_build_object('name', 'Guest artist ' || n, 'billingOrder', 1, 'musicbrainzId', '00000000-0000-4000-8000-000000000002')
          ))) else '{}'::jsonb end, n % 40 = 0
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
