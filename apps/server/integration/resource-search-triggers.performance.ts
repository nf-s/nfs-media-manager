import pg from 'pg'
import { beforeAll, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { createTrackPerformanceFixture } from './fixtures/track-performance'

const { name, connection, pool, database } = createTrackPerformanceFixture()

vi.mock('@/lib/db', () => ({
  get db() {
    return database
  },
}))
vi.mock('@/plugins/registry', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/plugins/registry')>()),
  listLoadedScrapePlugins: async () => [],
}))

const TriggerExplainSchema = z.tuple([
  z.object({
    'QUERY PLAN': z.tuple([
      z.object({
        Triggers: z
          .array(z.object({ 'Trigger Name': z.string(), Time: z.number() }))
          .default([]),
      }),
    ]),
  }),
])

// Rows the fixture's twenty thousand tracks reach through every table a
// search row reads, so each trigger's reach query joins tables of realistic
// size.
beforeAll(async () => {
  await pool.query(`
    insert into media_credit (media_item_id, artist_id, role)
    select 'album-' || n, 'artist-' || n, 'artist' from generate_series(1, 1000) n;
    update album set edition_of_id = 'album-' || (substring(media_item_id from 7)::int - 1)
    where substring(media_item_id from 7)::int % 10 = 0;
    insert into media_item (id, slug, media_type, title)
    select 'film-' || n, 'film-' || n, 'film', 'Fixture film ' || n from generate_series(1, 2000) n;
    insert into film (media_item_id) select 'film-' || n from generate_series(1, 2000) n;
    insert into media_credit (media_item_id, artist_id, role)
    select 'film-' || n, 'artist-' || (1 + n % 1000), 'director' from generate_series(1, 2000) n;
    insert into track (id, album_media_item_id, track_media_item_id, title, position)
    select 'entry-' || n, 'album-' || (1 + (n + n / 1000) % 1000), 'track-' || n, 'Fixture entry', n
    from generate_series(1, 20000) n;
    insert into playlist (id, name, kind, owner_name)
    select 'list-' || n, 'Fixture playlist ' || n, 'playlist', 'Fixture owner' from generate_series(1, 100) n;
    insert into playlist_item (playlist_id, media_item_id, position)
    select 'list-' || (1 + n % 100), 'track-' || n, n from generate_series(1, 20000) n;
    insert into playlist (id, name, kind) values ('collection-1', 'Fixture collection', 'collection');
    insert into playlist_item (playlist_id, media_item_id, position)
    select 'collection-1', 'film-' || n, n from generate_series(1, 2000) n;
    insert into catalog_observation (id, target_kind, target_id, provider, operation, subject_kind, subject_id)
    select 'observation-' || n, case when n % 2 = 0 then 'artist' else 'person' end,
      'artist-' || (1 + n % 1000), 'fixture', 'fixture',
      case when n % 2 = 0 then null else 'film' end, case when n % 2 = 0 then null else 'film-' || (1 + n % 2000) end
    from generate_series(1, 4000) n;
    insert into catalog_native_addition (target_kind, target_id)
    select 'person', 'artist-' || n from generate_series(1, 1000, 10) n;
    insert into lastfm_track_link (username, artist_key, track_key, track_media_item_id, strategy)
    select 'listener', 'artist ' || n, 'track ' || n, 'track-' || n, 'exact' from generate_series(1, 20000) n;
    insert into lastfm_track_source (username, artist_key, track_key, track_media_item_id)
    select 'listener', 'artist ' || n, 'track ' || n, 'track-' || (1 + n % 20000) from generate_series(1, 20000) n;
    insert into library_playlist (id, library, type, name)
    select 'library-list-' || n, 'tracks', 'playlist', 'Fixture library playlist ' || n
    from generate_series(1, 1000) n;
    insert into subscription_source (id, type, title, handle, subscribed)
    select 'source-' || n, case when n % 2 = 0 then 'nts' else 'youtube' end, 'Fixture source ' || n,
      '@source' || n, true
    from generate_series(1, 20) n;
    insert into subscription_item (id, source_id, type, title, artists, published_at, search)
    select 'item-' || n, 'source-' || (1 + n % 20), case when (1 + n % 20) % 2 = 0 then 'nts' else 'youtube' end,
      'Fixture item ' || n, '["Fixture DJ"]', timestamp '2024-01-01' + n * interval '1 hour',
      to_tsvector('simple', 'Fixture item')
    from generate_series(1, 20000) n;
    truncate resource_search_dirty;
  `)
  for (const table of [
    'resource_search_dirty',
    'media_item',
    'album',
    'film',
    'media_credit',
    'track',
    'playlist',
    'playlist_item',
    'catalog_observation',
    'catalog_native_addition',
    'lastfm_track_link',
    'lastfm_track_source',
    'library_playlist',
    'subscription_source',
    'subscription_item',
  ])
    await pool.query(`vacuum analyze ${table}`)
})

const bulk = (count: number) => `select n from generate_series(1, ${count}) n`

// Each write is one statement on a table with search triggers: a one-row
// write, and a bulk write of up to two thousand rows (all rows of a smaller
// table). The time is that of the search triggers alone.
const writes: { table: string; one: string; many: string }[] = [
  {
    table: 'media_item',
    one: "update media_item set title = title || ' (edit)' where id = 'album-1'",
    many: `update media_item set title = title || ' (edit)' where id in (select 'track-' || n from (${bulk(2000)}) s)`,
  },
  {
    table: 'media_item',
    one: "update media_item set in_library = false where id = 'album-1'",
    many: `update media_item set in_library = false where id in (select 'track-' || n from (${bulk(2000)}) s)`,
  },
  {
    table: 'media_item',
    one: `update media_item set metadata = '{"legacyHidden": "true"}' where id = 'film-1'`,
    many: `update media_item set metadata = '{"legacyHidden": "true"}' where id in (select 'album-' || n from (${bulk(1000)}) s)`,
  },
  {
    table: 'media_item',
    one: "insert into media_item (id, slug, media_type, title) values ('album-new', 'album-new', 'album', 'New')",
    many: `delete from media_item where id in (select 'film-' || n from (${bulk(2000)}) s)`,
  },
  {
    table: 'album',
    one: "update album set edition_of_id = 'album-2' where media_item_id = 'album-1'",
    many: 'update album set edition_of_id = null',
  },
  {
    table: 'film',
    one: "delete from film where media_item_id = 'film-1'",
    many: 'delete from film',
  },
  {
    table: 'library_track',
    one: "update library_track set album_media_item_id = 'album-3' where media_item_id = 'track-1'",
    many: `update library_track set album_media_item_id = 'album-3' where media_item_id in (select 'track-' || n from (${bulk(2000)}) s)`,
  },
  {
    table: 'library_track',
    one: "update library_track set scrobble_count = scrobble_count + 1 where media_item_id = 'track-1'",
    many: `update library_track set spotify_track_id = 'fixture-' || media_item_id where media_item_id in (select 'track-' || n from (${bulk(2000)}) s)`,
  },
  {
    table: 'track',
    one: "delete from track where id = 'entry-1'",
    many: `delete from track where id in (select 'entry-' || n from (${bulk(2000)}) s)`,
  },
  {
    table: 'media_credit',
    one: "insert into media_credit (media_item_id, artist_id, role) values ('track-1', 'artist-2', 'artist')",
    many: `update media_credit set billing_order = 1 where media_item_id in (select 'track-' || n from (${bulk(2000)}) s)`,
  },
  {
    table: 'artist',
    one: "update artist set name = 'Fixture renamed artist' where id = 'artist-1'",
    many: 'update artist set scrobble_count = scrobble_count + 1',
  },
  {
    table: 'artist',
    one: "update artist set merged_into_id = 'artist-2' where id = 'artist-1'",
    many: `update artist set name = name || ' (edit)' where id in (select 'artist-' || n from (${bulk(100)}) s)`,
  },
  {
    table: 'catalog_observation',
    one: "insert into catalog_observation (id, target_kind, target_id, provider, operation) values ('observation-new', 'artist', 'artist-1', 'fixture', 'fixture')",
    many: 'delete from catalog_observation',
  },
  {
    table: 'catalog_native_addition',
    one: "delete from catalog_native_addition where target_id = 'artist-1'",
    many: `insert into catalog_native_addition (target_kind, target_id)
      select 'person', 'artist-' || n from (${bulk(1000)}) s on conflict do nothing`,
  },
  {
    table: 'playlist',
    one: "update playlist set name = 'Fixture renamed playlist' where id = 'list-1'",
    many: 'update playlist set added_to_library = true',
  },
  {
    table: 'playlist_item',
    one: "insert into playlist_item (playlist_id, media_item_id) values ('list-1', 'album-1')",
    many: `delete from playlist_item where playlist_id in (select 'list-' || n from (${bulk(10)}) s)`,
  },
  {
    table: 'library_playlist',
    one: "update library_playlist set deleted_at = now() where id = 'library-list-1'",
    many: "update library_playlist set name = name || ' (edit)'",
  },
  {
    table: 'subscription_source',
    one: "update subscription_source set subscribed = false where id = 'source-1'",
    many: "update subscription_source set title = title || ' (edit)'",
  },
  {
    table: 'subscription_item',
    one: "update subscription_item set title = 'Fixture renamed item' where id = 'item-1'",
    many: `update subscription_item set added_to_library = true where id in (select 'item-' || n from (${bulk(2000)}) s)`,
  },
  {
    table: 'lastfm_track_source',
    one: "update lastfm_track_source set manually_matched = true where track_key = 'track 1'",
    many: `delete from lastfm_track_source where track_key in (select 'track ' || n from (${bulk(2000)}) s)`,
  },
  {
    table: 'lastfm_track_link',
    one: "update lastfm_track_link set strategy = 'normalized' where track_key = 'track 1'",
    many: `delete from lastfm_track_link where track_key in (select 'track ' || n from (${bulk(2000)}) s)`,
  },
]

// The same statement with unchanged values marks nothing.
const noOps = [
  "update media_item set title = title where id in (select 'track-' || n from generate_series(1, 2000) n)",
  'update artist set name = name',
  "update subscription_item set view_count = 10 where id in (select 'item-' || n from generate_series(1, 2000) n)",
  `insert into catalog_native_addition (target_kind, target_id)
    select 'person', 'artist-' || n from generate_series(1, 1000, 10) n on conflict do nothing`,
]

async function countMarks(session: pg.Client) {
  return z
    .object({ count: z.number() })
    .parse(
      (
        await session.query(
          'select count(*)::int as count from resource_search_dirty',
        )
      ).rows[0],
    ).count
}

it('bounds the search triggers of a one-row and a bulk write on each table', async () => {
  // One connection plans every statement, so a one-row write before a bulk
  // one would expose a reused plan.
  const session = new pg.Client({
    ...connection,
    database: name,
    options: '-c jit=off',
  })
  await session.connect()
  try {
    const tables = new Set<string>()
    for (const write of writes) {
      for (const [size, statement, budgetMs] of [
        ['one-row', write.one, 50],
        ['bulk', write.many, 750],
      ] as const) {
        await session.query('begin')
        try {
          const result = await session.query(
            `explain (analyze, format json) ${statement}`,
          )
          const all = TriggerExplainSchema.parse(result.rows)[0][
            'QUERY PLAN'
          ][0].Triggers
          const sum = (prefix: string) =>
            all
              .filter((trigger) => trigger['Trigger Name'].startsWith(prefix))
              .reduce((total, trigger) => total + trigger.Time, 0)
          const triggers = all.filter((trigger) =>
            trigger['Trigger Name'].startsWith('resource_search_mark_'),
          )
          const ms = sum('resource_search_mark_')
          const marks = await countMarks(session)
          process.stdout.write(
            `search triggers, ${size} ${write.table} write: ${ms.toFixed(1)}/${budgetMs} ms (device triggers ${sum('device_dirty_').toFixed(1)} ms), ${marks} marks\n`,
          )
          expect(triggers.length, `${size} ${write.table}`).toBeGreaterThan(0)
          expect(marks, `${size} ${write.table}`).toBeGreaterThan(0)
          expect(ms, `${size} ${write.table}`).toBeLessThanOrEqual(budgetMs)
        } finally {
          await session.query('rollback')
        }
      }
      tables.add(write.table)
    }
    const installed = z
      .array(z.object({ table: z.string() }))
      .parse(
        (
          await session.query(`select distinct event_object_table as table
            from information_schema.triggers where trigger_name like 'resource_search_mark_%'`)
        ).rows,
      )
      .map((row) => row.table)
    expect([...tables].sort()).toEqual(installed.sort())
    for (const statement of noOps) {
      await session.query('begin')
      try {
        await session.query(statement)
        expect(await countMarks(session), statement).toBe(0)
      } finally {
        await session.query('rollback')
      }
    }
  } finally {
    await session.end()
  }
})
