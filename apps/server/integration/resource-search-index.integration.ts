import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { env } from '@/env'
import * as schema from '@/schemas/db'
import {
  drainResourceSearchMarks,
  rebuildResourceSearchIndex,
  refreshResourceSearchForMaintenance,
  renderResourceSearchRows,
} from '@/services/resource-search-index'
import { wipePreviewTables } from '../scripts/preview/wipe'

/**
 * The resource search index on an invented library: what a rebuild stores
 * for every kind, that it is idempotent, and that rendering source rows and
 * draining marks change exactly the affected rows.
 */

const database = `resource_search_index_${randomUUID().replaceAll('-', '')}`
const connection = {
  host: env.DATABASE_HOST,
  port: env.DATABASE_PORT,
  user: env.DATABASE_USER,
  password: env.DATABASE_PASSWORD,
}
const admin = new pg.Client({ ...connection, database: env.DATABASE_NAME })
const pool = new pg.Pool({ ...connection, database, max: 4 })
const databaseClient = drizzle(pool, { schema })
vi.mock('@/lib/db', () => ({
  get db() {
    return databaseClient
  },
}))
vi.mock('@/plugins/registry', () => ({
  listLoadedScrapePlugins: async () => [],
}))

const librarySql = `
  insert into artist (id, name, sort_name, scrobble_count, merged_into_id) values
    ('artist-aster', 'Aster Vale', 'Vale, Aster', 7, null),
    ('artist-alias', 'Astre Vale', null, 0, 'artist-aster'),
    ('artist-birch', 'Birch Unit', 'Birch Unit', 0, null),
    ('artist-acdc', 'AC/DC', null, 2, null),
    ('artist-dana', 'Dana Reel', null, 0, null),
    ('artist-eli', 'Eli Cast', null, 0, null),
    ('artist-ghost', 'Ghost Name', null, 0, null);

  insert into media_item (id, slug, media_type, title, original_title, in_library, metadata) values
    ('album-north', 'album-north', 'album', 'Northern Lights', 'Nordlicht', true, '{"browse": {"scrobbles": 12}}'),
    ('album-deluxe', 'album-deluxe', 'album', 'Northern Lights (Deluxe)', null, true, '{}'),
    ('album-archive', 'album-archive', 'album', 'Archive Set', null, true, '{"legacyHidden": "true"}'),
    ('album-outside', 'album-outside', 'album', 'Outside Songs', null, false, '{}'),
    ('track-aurora', 'track-aurora', 'track', 'Aurora', null, true, '{}'),
    ('track-archived', 'track-archived', 'track', 'Delta', null, true, '{"legacyHidden": true}'),
    ('film-harbor', 'film-harbor', 'film', 'Harbor', 'Le Port', true, '{}'),
    ('film-shore', 'film-shore', 'film', 'Far Shore', null, false, '{}');
  insert into album (media_item_id, edition_of_id) values
    ('album-north', null), ('album-deluxe', 'album-north'),
    ('album-archive', null), ('album-outside', null);
  insert into film (media_item_id) values ('film-harbor'), ('film-shore');
  insert into library_track (media_item_id, album_media_item_id, scrobble_count) values
    ('track-aurora', 'album-north', 3), ('track-archived', 'album-north', 0);
  insert into media_credit (media_item_id, artist_id, role, billing_order) values
    ('album-north', 'artist-birch', 'artist', 1),
    ('album-north', 'artist-aster', 'artist', 0),
    ('album-deluxe', 'artist-aster', 'artist', 0),
    ('album-archive', 'artist-aster', 'artist', 0),
    ('album-outside', 'artist-acdc', 'artist', 0),
    ('track-aurora', 'artist-aster', 'artist', 0),
    ('film-harbor', 'artist-dana', 'director', 0),
    ('film-shore', 'artist-eli', 'actor', 0);

  insert into playlist (id, name, kind, added_to_library, source, owner_name, catalog_provider) values
    ('playlist-morning', 'Morning Mix', 'playlist', true, null, 'Fixture Owner', null),
    ('playlist-shadow', 'Shadow List', 'playlist', false, null, null, 'spotify'),
    ('playlist-hidden', 'Hidden List', 'playlist', false, null, null, null),
    ('collection-films', 'Film Picks', 'collection', true, null, null, null),
    ('collection-albums', 'Album Shelf', 'collection', false, null, null, null);
  insert into playlist_item (playlist_id, media_item_id, position) values
    ('playlist-morning', 'track-aurora', 0),
    ('collection-films', 'film-harbor', 0),
    ('collection-albums', 'album-north', 0);

  insert into library_playlist (id, library, type, name, view, deleted_at) values
    ('library-road', 'tracks', 'playlist', 'Road Trip', null, null),
    ('library-recent', 'albums', 'smart', 'Recent Adds', '{"sortBy": "added"}', null),
    ('library-gone', 'films', 'playlist', 'Gone Films', null, now());

  insert into subscription_source (id, type, title, handle, subscribed, added_to_library) values
    ('source-channel', 'youtube', 'Channel One', '@channelone', true, false),
    ('source-show', 'nts', 'Night Show', 'night-show', false, false);
  insert into subscription_item (id, source_id, type, title, artists, published_at, search, added_to_library) values
    ('item-video', 'source-channel', 'youtube', 'First Video', '[]', '2024-01-01', to_tsvector('simple', 'First Video'), false),
    ('item-mix', 'source-show', 'nts', 'Late Mix', '["DJ Example", "Jay-Z"]', '2024-02-01', to_tsvector('simple', 'Late Mix'), false);
`

const IndexRowsSchema = z.array(
  z.object({
    kind: z.string(),
    id: z.string(),
    grp: z.string(),
    source: z.string(),
    title: z.string(),
    title_key: z.string(),
    creator_key: z.string(),
    alt_names: z.array(z.string()),
    alt_keys: z.array(z.string()),
    search_text: z.string(),
    in_library: z.boolean(),
    plays: z.number(),
    updated_at: z.string(),
  }),
)
type IndexRow = z.infer<typeof IndexRowsSchema>[number]

async function indexRows() {
  const result =
    await pool.query(`select kind, id, grp, source, title, title_key,
      creator_key, alt_names, alt_keys, search_text, in_library, plays,
      updated_at::text as updated_at
    from resource_search order by kind, id`)
  return new Map(
    IndexRowsSchema.parse(result.rows).map((row) => [
      `${row.kind}:${row.id}`,
      row,
    ]),
  )
}

/** The keys of rows added, removed or changed between two reads. */
function changedKeys(
  before: Map<string, IndexRow>,
  after: Map<string, IndexRow>,
) {
  const keys = new Set([...before.keys(), ...after.keys()])
  return [...keys]
    .filter(
      (key) =>
        JSON.stringify(before.get(key)) !== JSON.stringify(after.get(key)),
    )
    .sort()
}

const expectedRows: Record<
  string,
  Omit<IndexRow, 'kind' | 'id' | 'title' | 'updated_at'>
> = {
  'album:album-north': {
    grp: 'album',
    source: 'media',
    title_key: 'northern lights',
    creator_key: 'aster vale birch unit',
    alt_names: ['Nordlicht', 'Northern Lights (Deluxe)'],
    alt_keys: ['nordlicht', 'northern lights deluxe'],
    search_text:
      ' northern lights aster vale birch unit nordlicht northern lights deluxe',
    in_library: true,
    plays: 12,
  },
  'album:album-outside': {
    grp: 'album',
    source: 'media',
    title_key: 'outside songs',
    creator_key: 'ac dc',
    alt_names: [],
    alt_keys: [],
    search_text: ' outside songs ac dc acdc',
    in_library: false,
    plays: 0,
  },
  'track:track-aurora': {
    grp: 'track',
    source: 'media',
    title_key: 'aurora',
    creator_key: 'aster vale',
    alt_names: [],
    alt_keys: [],
    search_text: ' aurora aster vale',
    in_library: true,
    plays: 3,
  },
  'film:film-harbor': {
    grp: 'film',
    source: 'media',
    title_key: 'harbor',
    creator_key: 'dana reel',
    alt_names: ['Le Port'],
    alt_keys: ['le port'],
    search_text: ' harbor dana reel le port',
    in_library: true,
    plays: 0,
  },
  'film:film-shore': {
    grp: 'film',
    source: 'media',
    title_key: 'far shore',
    creator_key: '',
    alt_names: [],
    alt_keys: [],
    search_text: ' far shore',
    in_library: false,
    plays: 0,
  },
  'artist:artist-aster': {
    grp: 'artist',
    source: 'artist',
    title_key: 'aster vale',
    creator_key: '',
    alt_names: ['Vale, Aster', 'Astre Vale'],
    alt_keys: ['vale aster', 'astre vale'],
    search_text: ' aster vale vale aster astre vale',
    in_library: true,
    plays: 7,
  },
  'artist:artist-birch': {
    grp: 'artist',
    source: 'artist',
    title_key: 'birch unit',
    creator_key: '',
    alt_names: [],
    alt_keys: [],
    search_text: ' birch unit',
    in_library: true,
    plays: 0,
  },
  'artist:artist-acdc': {
    grp: 'artist',
    source: 'artist',
    title_key: 'ac dc',
    creator_key: '',
    alt_names: [],
    alt_keys: [],
    search_text: ' ac dc acdc',
    in_library: false,
    plays: 2,
  },
  'person:artist-dana': {
    grp: 'person',
    source: 'artist',
    title_key: 'dana reel',
    creator_key: '',
    alt_names: [],
    alt_keys: [],
    search_text: ' dana reel',
    in_library: true,
    plays: 0,
  },
  'person:artist-eli': {
    grp: 'person',
    source: 'artist',
    title_key: 'eli cast',
    creator_key: '',
    alt_names: [],
    alt_keys: [],
    search_text: ' eli cast',
    in_library: false,
    plays: 0,
  },
  'playlist:playlist-morning': {
    grp: 'playlist',
    source: 'playlist',
    title_key: 'morning mix',
    creator_key: 'fixture owner',
    alt_names: [],
    alt_keys: [],
    search_text: ' morning mix fixture owner',
    in_library: true,
    plays: 0,
  },
  'playlist:playlist-shadow': {
    grp: 'playlist',
    source: 'playlist',
    title_key: 'shadow list',
    creator_key: '',
    alt_names: [],
    alt_keys: [],
    search_text: ' shadow list',
    in_library: false,
    plays: 0,
  },
  'film-collection:collection-films': {
    grp: 'collection',
    source: 'playlist',
    title_key: 'film picks',
    creator_key: '',
    alt_names: [],
    alt_keys: [],
    search_text: ' film picks',
    in_library: true,
    plays: 0,
  },
  'album-collection:collection-albums': {
    grp: 'collection',
    source: 'playlist',
    title_key: 'album shelf',
    creator_key: '',
    alt_names: [],
    alt_keys: [],
    search_text: ' album shelf',
    in_library: true,
    plays: 0,
  },
  'library-playlist:library-road': {
    grp: 'playlist',
    source: 'library_playlist',
    title_key: 'road trip',
    creator_key: '',
    alt_names: [],
    alt_keys: [],
    search_text: ' road trip',
    in_library: true,
    plays: 0,
  },
  'smart-playlist:library-recent': {
    grp: 'playlist',
    source: 'library_playlist',
    title_key: 'recent adds',
    creator_key: '',
    alt_names: [],
    alt_keys: [],
    search_text: ' recent adds',
    in_library: true,
    plays: 0,
  },
  'subscription:item-video': {
    grp: 'subscription',
    source: 'subscription_item',
    title_key: 'first video',
    creator_key: 'channel one',
    alt_names: [],
    alt_keys: [],
    search_text: ' first video channel one',
    in_library: true,
    plays: 0,
  },
  'mix:item-mix': {
    grp: 'mix',
    source: 'subscription_item',
    title_key: 'late mix',
    creator_key: 'night show dj example jay z',
    alt_names: [],
    alt_keys: [],
    search_text: ' late mix night show dj example jay z jayz',
    in_library: false,
    plays: 0,
  },
  'channel:source-channel': {
    grp: 'channel',
    source: 'subscription_source',
    title_key: 'channel one',
    creator_key: '',
    alt_names: ['@channelone'],
    alt_keys: ['channelone'],
    search_text: ' channel one channelone',
    in_library: true,
    plays: 0,
  },
  'show:source-show': {
    grp: 'show',
    source: 'subscription_source',
    title_key: 'night show',
    creator_key: '',
    alt_names: [],
    alt_keys: [],
    search_text: ' night show',
    in_library: false,
    plays: 0,
  },
}

const withoutVolatile = (rows: Map<string, IndexRow>) =>
  Object.fromEntries(
    [...rows].map(([key, row]) => [
      key,
      {
        grp: row.grp,
        source: row.source,
        title_key: row.title_key,
        creator_key: row.creator_key,
        alt_names: row.alt_names,
        alt_keys: row.alt_keys,
        search_text: row.search_text,
        in_library: row.in_library,
        plays: row.plays,
      },
    ]),
  )

let created = false
beforeAll(async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(() => {
      throw new Error('No network in resource search index tests')
    }),
  )
  await admin.connect()
  await admin.query(`create database ${database}`)
  created = true
  await migrate(databaseClient, { migrationsFolder: './drizzle' })
  await pool.query(librarySql)
  // The seed's own marks: these tests render directly or insert marks by hand.
  await pool.query('truncate resource_search_dirty')
})
afterAll(async () => {
  expect(fetch).not.toHaveBeenCalled()
  await pool.end()
  if (created) await admin.query(`drop database ${database}`)
  await admin.end()
  vi.unstubAllGlobals()
})

describe('resource search index', () => {
  it('starts empty and unbuilt after the migration', async () => {
    expect((await indexRows()).size).toBe(0)
    const state = await pool.query(
      'select built_at, sweep_source from resource_search_state',
    )
    expect(state.rows).toEqual([{ built_at: null, sweep_source: null }])
  })

  it('builds one row per resource the All known lists show', async () => {
    const result = await rebuildResourceSearchIndex(databaseClient)
    expect(result.written).toBe(Object.keys(expectedRows).length)
    const rows = await indexRows()
    expect(withoutVolatile(rows)).toEqual(expectedRows)
    // Archived media, editions, merged and uncredited artists, unlisted
    // playlists and deleted library playlists have no row.
    for (const id of [
      'album-archive',
      'album-deluxe',
      'track-archived',
      'artist-alias',
      'artist-ghost',
      'playlist-hidden',
      'library-gone',
    ])
      expect([...rows.values()].filter((row) => row.id === id)).toEqual([])
    expect(rows.get('track:track-aurora')?.search_text).not.toContain(
      'northern',
    )
    const state = await pool.query(
      `select built_at is not null as built, swept_at is not null as swept,
        sweep_source from resource_search_state`,
    )
    expect(state.rows).toEqual([
      { built: true, swept: true, sweep_source: null },
    ])
  })

  it('writes nothing when rebuilt again', async () => {
    const before = await indexRows()
    const result = await rebuildResourceSearchIndex(databaseClient)
    expect(result.written).toBe(0)
    expect(changedKeys(before, await indexRows())).toEqual([])
  })

  it('renders exactly the rows a direct source change affects', async () => {
    const steps: {
      change: string
      refs: Parameters<typeof renderResourceSearchRows>[1]
      changed: string[]
    }[] = [
      {
        change: `update media_item set title = 'Polar Lights' where id = 'album-north'`,
        refs: [
          { source: 'media', id: 'album-north' },
          { source: 'media', id: 'track-aurora' },
        ],
        changed: ['album:album-north'],
      },
      {
        change: `update media_item set metadata = '{"legacyHidden": "true"}' where id = 'track-aurora'`,
        refs: [{ source: 'media', id: 'track-aurora' }],
        changed: ['track:track-aurora'],
      },
      {
        change: `update media_item set in_library = true where id = 'album-outside'`,
        refs: [{ source: 'media', id: 'album-outside' }],
        changed: ['album:album-outside'],
      },
      {
        change: `update artist set merged_into_id = 'artist-aster' where id = 'artist-birch'`,
        refs: [
          { source: 'artist', id: 'artist-birch' },
          { source: 'artist', id: 'artist-aster' },
        ],
        changed: ['artist:artist-aster', 'artist:artist-birch'],
      },
      {
        change: `update library_playlist set deleted_at = now() where id = 'library-road'`,
        refs: [{ source: 'library_playlist', id: 'library-road' }],
        changed: ['library-playlist:library-road'],
      },
    ]
    for (const step of steps) {
      const before = await indexRows()
      await pool.query(step.change)
      await renderResourceSearchRows(databaseClient, step.refs)
      expect(changedKeys(before, await indexRows()), step.change).toEqual(
        step.changed,
      )
    }
    const rows = await indexRows()
    expect(rows.get('album:album-north')).toMatchObject({
      title: 'Polar Lights',
      title_key: 'polar lights',
      search_text:
        ' polar lights aster vale birch unit nordlicht northern lights deluxe',
    })
    expect(rows.has('track:track-aurora')).toBe(false)
    expect(rows.get('album:album-outside')?.in_library).toBe(true)
    expect(rows.has('artist:artist-birch')).toBe(false)
    expect(rows.get('artist:artist-aster')).toMatchObject({
      alt_names: ['Vale, Aster', 'Astre Vale', 'Birch Unit'],
      alt_keys: ['vale aster', 'astre vale', 'birch unit'],
    })
    expect(rows.has('library-playlist:library-road')).toBe(false)
  })

  it('drains marks inserted by hand and deletes only the marks it read', async () => {
    await pool.query(
      `update media_item set title = 'Harbour' where id = 'film-harbor'`,
    )
    await pool.query(
      `update subscription_source set title = 'Channel Two' where id = 'source-channel'`,
    )
    await pool.query('truncate resource_search_dirty')
    await pool.query(`insert into resource_search_dirty (source, id) values
      ('media', 'film-harbor'), ('subscription_source', 'source-channel'),
      ('media', 'film-harbor')`)
    // A mark its transaction has not committed is not read, so it stays.
    const writer = await pool.connect()
    try {
      await writer.query('begin')
      await writer.query(
        `insert into resource_search_dirty (source, id) values ('artist', 'artist-acdc')`,
      )
      const before = await indexRows()
      const drained = await drainResourceSearchMarks(databaseClient, {
        limit: 2,
        budgetMs: 10_000,
      })
      // Batches of two: the repeated mark is read, and rendered, again.
      expect(drained).toEqual({ rendered: 3, pending: false })
      expect(changedKeys(before, await indexRows())).toEqual([
        'channel:source-channel',
        'film:film-harbor',
      ])
      await writer.query('commit')
    } finally {
      await writer.query('rollback')
      writer.release()
    }
    const marks = await pool.query(
      'select source, id from resource_search_dirty order by key',
    )
    expect(marks.rows).toEqual([{ source: 'artist', id: 'artist-acdc' }])
    const rows = await indexRows()
    expect(rows.get('film:film-harbor')?.title_key).toBe('harbour')
    expect(rows.get('channel:source-channel')?.search_text).toBe(
      ' channel two channelone',
    )
  })

  it('returns at once when another connection holds the lock', async () => {
    const holder = await pool.connect()
    try {
      await holder.query('begin')
      await holder.query(
        `select pg_advisory_xact_lock(hashtextextended(current_schema() || ':resource_search', 0))`,
      )
      const started = Date.now()
      const drained = await drainResourceSearchMarks(databaseClient, {
        limit: 100,
        budgetMs: 10_000,
      })
      expect(Date.now() - started).toBeLessThan(2_000)
      expect(drained).toEqual({ rendered: 0, pending: true })
    } finally {
      await holder.query('rollback')
      holder.release()
    }
    const marks = await databaseClient.execute(
      sql`select count(*)::int as marks from resource_search_dirty`,
    )
    expect(marks.rows).toEqual([{ marks: 1 }])
    expect(
      await drainResourceSearchMarks(databaseClient, {
        limit: 100,
        budgetMs: 10_000,
      }),
    ).toEqual({ rendered: 1, pending: false })
  })
})

describe('resource search state', () => {
  const state = async () =>
    (
      await pool.query<{ built: boolean }>(
        'select built_at is not null as built from resource_search_state',
      )
    ).rows

  it('recreates a missing state row and builds the index', async () => {
    await pool.query(`truncate resource_search, resource_search_dirty, resource_search_state;
      insert into media_item (id, slug, media_type, title) values
        ('album-after-truncate', 'album-after-truncate', 'album', 'After Truncate');
      insert into album (media_item_id) values ('album-after-truncate')`)
    expect(await state()).toEqual([])
    expect(await refreshResourceSearchForMaintenance(databaseClient)).toBe(true)
    expect(await state()).toEqual([{ built: true }])
    expect(
      (
        await pool.query(
          `select title_key from resource_search where kind = 'album' and id = 'album-after-truncate'`,
        )
      ).rows,
    ).toEqual([{ title_key: 'after truncate' }])
  })

  it('keeps the state rows when the preview seed wipes the tables', async () => {
    await wipePreviewTables(databaseClient)
    expect(await state()).toEqual([{ built: false }])
    expect(
      (await pool.query('select count(*)::int as count from device_feed_state'))
        .rows,
    ).toEqual([{ count: 1 }])
    expect(await refreshResourceSearchForMaintenance(databaseClient)).toBe(
      false,
    )
    expect(await state()).toEqual([{ built: true }])
  })
})
