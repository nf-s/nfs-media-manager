import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { ResourceSearchQuerySchema } from '@repo/schemas/resource-search'
import { env } from '@/env'
import * as schema from '@/schemas/db'
import { mergeArtists } from '@/services/artist-merges'
import {
  promoteCatalogMediaInTransaction,
  promoteNativeResource,
} from '@/services/catalog-discoveries'
import { undoLibraryChange } from '@/services/library-changes'
import {
  createLibraryPlaylist,
  deleteLibraryPlaylist,
  restoreLibraryPlaylist,
  updateLibraryPlaylist,
} from '@/services/library-playlists'
import { patchAlbum } from '@/services/media'
import { searchResources } from '@/services/resource-search'
import {
  drainResourceSearchMarks,
  rebuildResourceSearchIndex,
  refreshResourceSearchForMaintenance,
} from '@/services/resource-search-index'
import { mergeTracks } from '@/services/track-merges'
import { backfillResourceSearch } from '../scripts/backfill-resource-search'

/**
 * The search index against real writes: each change goes through the
 * application's service where one exists (SQL where none sets the value),
 * then the test checks the marks the triggers wrote, the rows a drain
 * renders, and for some that the next search finds the new state without a
 * drain of its own.
 */

const database = `resource_search_writes_${randomUUID().replaceAll('-', '')}`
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
  insert into artist (id, name, sort_name) values
    ('artist-kept', 'Fixture Kept', 'Fixture Kept'),
    ('artist-spelling', 'Fixture Kep', 'Fixture Kep'),
    ('artist-other', 'Outer Band', null),
    ('artist-director', 'Dana Reel', null);
  insert into media_item (id, slug, media_type, title, in_library, source_label, metadata) values
    ('album-first', 'album-first', 'album', 'First Album', true, null, '{"browse": {"scrobbles": 4}}'),
    ('album-second', 'album-second', 'album', 'Second Album', true, null, '{}'),
    ('album-outside', 'album-outside', 'album', 'Outside Album', false, null, '{}'),
    ('track-night', 'track-night', 'track', 'Night Drive', true, 'spotify', '{}'),
    ('track-nite', 'track-nite', 'track', 'Nite Drive', true, 'lastfm', '{}'),
    ('film-first', 'film-first', 'film', 'First Film', true, null, '{}');
  insert into album (media_item_id) values ('album-first'), ('album-second'), ('album-outside');
  insert into film (media_item_id) values ('film-first');
  insert into library_track (media_item_id, album_media_item_id, spotify_track_id, scrobble_count) values
    ('track-night', 'album-first', '4uLU6hMCjMI75M1A2tKUQC', 2),
    ('track-nite', null, null, 1);
  -- A scrobbled name of its own makes the Last.fm track merge rather than
  -- stay a version.
  insert into lastfm_track_source (username, artist_key, track_key, track_media_item_id) values
    ('listener', 'fixture kept', 'nite drive', 'track-nite');
  insert into media_credit (media_item_id, artist_id, role, billing_order) values
    ('album-first', 'artist-kept', 'artist', 0),
    ('album-second', 'artist-spelling', 'artist', 0),
    ('album-outside', 'artist-other', 'artist', 0),
    ('track-night', 'artist-kept', 'artist', 0),
    ('track-nite', 'artist-kept', 'artist', 0),
    ('film-first', 'artist-director', 'director', 0);
  insert into playlist (id, name, kind, added_to_library, catalog_provider, owner_name) values
    ('playlist-shadow', 'Shadow Picks', 'playlist', false, 'spotify', 'Fixture Owner');
  insert into subscription_source (id, type, title, handle, subscribed) values
    ('source-channel', 'youtube', 'Channel One', '@channelone', true);
  insert into subscription_item (id, source_id, type, title, published_at, search) values
    ('item-video', 'source-channel', 'youtube', 'First Video', '2024-01-01', to_tsvector('simple', 'First Video'));
`

const MarkRowsSchema = z.array(z.object({ mark: z.string() }))
const RowSchema = z.object({
  title_key: z.string(),
  creator_key: z.string(),
  alt_names: z.array(z.string()),
  in_library: z.boolean(),
  plays: z.number(),
})

async function marks() {
  const result = await pool.query(
    `select distinct source || ':' || id as mark from resource_search_dirty order by 1`,
  )
  return MarkRowsSchema.parse(result.rows).map(({ mark }) => mark)
}

async function row(kind: string, id: string) {
  const result = await pool.query(
    `select title_key, creator_key, alt_names, in_library, plays
    from resource_search where kind = $1 and id = $2`,
    [kind, id],
  )
  const [found] = z.array(RowSchema).parse(result.rows)
  return found
}

const drain = () =>
  drainResourceSearchMarks(databaseClient, { limit: 1000, budgetMs: 10_000 })

async function found(q: string, libraryScope: 'library' | 'all' = 'all') {
  const answer = await searchResources(
    databaseClient,
    ResourceSearchQuerySchema.parse({ q, libraryScope }),
  )
  return answer.groups.flatMap((group) =>
    group.results.map((result) => `${group.kind}:${result.id}`),
  )
}

let created = false
beforeAll(async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(() => {
      throw new Error('No network in resource search write tests')
    }),
  )
  await admin.connect()
  await admin.query(`create database ${database}`)
  created = true
  await migrate(databaseClient, { migrationsFolder: './drizzle' })
  await pool.query(librarySql)
  await rebuildResourceSearchIndex(databaseClient)
})
beforeEach(async () => {
  // Each test sees only the marks of its own writes.
  await pool.query('truncate resource_search_dirty')
})
afterAll(async () => {
  expect(fetch).not.toHaveBeenCalled()
  await pool.end()
  if (created) await admin.query(`drop database ${database}`)
  await admin.end()
  vi.unstubAllGlobals()
})

it('marks a created album and its artist', async () => {
  await pool.query(`insert into media_item (id, slug, media_type, title)
      values ('album-new', 'album-new', 'album', 'Brand New Album');
    insert into album (media_item_id) values ('album-new');
    insert into media_credit (media_item_id, artist_id, role) values ('album-new', 'artist-other', 'artist')`)
  expect(await marks()).toEqual(['artist:artist-other', 'media:album-new'])
  await drain()
  expect(await row('album', 'album-new')).toMatchObject({
    title_key: 'brand new album',
    creator_key: 'outer band',
    in_library: true,
  })
  expect(await row('artist', 'artist-other')).toMatchObject({
    in_library: true,
  })
  expect(await marks()).toEqual([])
})

it('follows an album rename, and the next search finds it without a drain', async () => {
  await patchAlbum('album-second', { title: 'Second Light' }, null)
  expect(await marks()).toEqual(['media:album-second'])
  await drain()
  expect((await row('album', 'album-second'))?.title_key).toBe('second light')
  await patchAlbum('album-second', { title: 'Second Dawn' }, null)
  expect(await marks()).toEqual(['media:album-second'])
  expect(await found('second dawn')).toContain('album:album-second')
  expect(await marks()).toEqual([])
})

it('follows an artist rename into the creator text of its items', async () => {
  // No service renames an artist; provider writes set the name.
  await pool.query(
    `update artist set name = 'Outer Ring' where id = 'artist-other'`,
  )
  expect(await marks()).toEqual([
    'artist:artist-other',
    'media:album-new',
    'media:album-outside',
  ])
  expect(await found('outer ring')).toEqual(
    expect.arrayContaining([
      'artist:artist-other',
      'album:album-new',
      'album:album-outside',
    ]),
  )
  expect((await row('album', 'album-outside'))?.creator_key).toBe('outer ring')
})

it('makes a merged artist an alternate name of its survivor, and undoes it', async () => {
  const merged = await mergeArtists({
    artistIds: ['artist-spelling', 'artist-kept'],
    reviewed: true,
  })
  const kept = merged.target.id
  const gone = kept === 'artist-kept' ? 'artist-spelling' : 'artist-kept'
  expect(await marks()).toEqual(
    expect.arrayContaining([`artist:${gone}`, `artist:${kept}`]),
  )
  await drain()
  expect(await row('artist', gone)).toBeUndefined()
  expect((await row('artist', kept))?.alt_names).toContain(
    gone === 'artist-spelling' ? 'Fixture Kep' : 'Fixture Kept',
  )
  expect((await row('album', 'album-second'))?.creator_key).toBe(
    gone === 'artist-spelling' ? 'fixture kept' : 'fixture kep',
  )
  await pool.query('truncate resource_search_dirty')
  await undoLibraryChange(merged.id)
  expect(await marks()).toEqual(
    expect.arrayContaining([`artist:${gone}`, `artist:${kept}`]),
  )
  await drain()
  expect(await row('artist', gone)).toBeDefined()
  expect((await row('artist', kept))?.alt_names).toEqual([])
  expect((await row('album', 'album-second'))?.creator_key).toBe('fixture kep')
})

it('removes the row of a track merged into another', async () => {
  const merged = await mergeTracks({
    trackIds: ['track-nite', 'track-night'],
    reviewed: true,
  })
  const target = merged.target.id
  const source = target === 'track-night' ? 'track-nite' : 'track-night'
  expect(await marks()).toEqual(expect.arrayContaining([`media:${source}`]))
  await drain()
  expect(await row('track', source)).toBeUndefined()
  expect(await row('track', target)).toBeDefined()
})

it('removes an archived item and brings it back when restored', async () => {
  // Only file imports and legacy records set the archive flag.
  await pool.query(
    `update media_item set metadata = metadata || '{"legacyHidden": "true"}' where id = 'film-first'`,
  )
  expect(await marks()).toEqual(['artist:artist-director', 'media:film-first'])
  await drain()
  expect(await row('film', 'film-first')).toBeUndefined()
  expect(await row('person', 'artist-director')).toBeUndefined()
  await pool.query(
    `update media_item set metadata = metadata - 'legacyHidden' where id = 'film-first'`,
  )
  await drain()
  expect(await row('film', 'film-first')).toMatchObject({ in_library: true })
  expect(await row('person', 'artist-director')).toMatchObject({
    in_library: true,
  })
})

it('follows media and native resources into and out of the library', async () => {
  expect(await found('outside album', 'library')).toEqual([])
  await databaseClient.transaction((tx) =>
    promoteCatalogMediaInTransaction(tx, 'album-outside'),
  )
  expect(await marks()).toEqual(
    expect.arrayContaining(['media:album-outside', 'artist:artist-other']),
  )
  expect(await found('outside album', 'library')).toEqual([
    'album:album-outside',
  ])
  // No service removes media from the library; withdrawal writes the flag.
  await pool.query(
    `update media_item set in_library = false where id = 'album-outside'`,
  )
  await drain()
  expect((await row('album', 'album-outside'))?.in_library).toBe(false)

  await promoteNativeResource('playlist', 'playlist-shadow')
  expect(await marks()).toEqual(['playlist:playlist-shadow'])
  await drain()
  expect((await row('playlist', 'playlist-shadow'))?.in_library).toBe(true)
  await pool.query(
    `update playlist set added_to_library = false where id = 'playlist-shadow'`,
  )
  await drain()
  expect((await row('playlist', 'playlist-shadow'))?.in_library).toBe(false)

  await pool.query(
    `update media_item set in_library = false where id = 'film-first'`,
  )
  await drain()
  expect((await row('person', 'artist-director'))?.in_library).toBe(false)
  await promoteNativeResource('person', 'artist-director')
  expect(await marks()).toEqual(['artist:artist-director'])
  await drain()
  expect((await row('person', 'artist-director'))?.in_library).toBe(true)
  await pool.query(
    `delete from catalog_native_addition where target_id = 'artist-director'`,
  )
  await drain()
  expect((await row('person', 'artist-director'))?.in_library).toBe(false)
})

it('follows a library playlist through create, rename, delete and restore', async () => {
  const { playlist } = await createLibraryPlaylist(
    { type: 'playlist', library: 'tracks', name: 'Road Trip' },
    null,
  )
  expect(await marks()).toEqual([`library_playlist:${playlist.id}`])
  expect(await found('road trip')).toEqual([`playlist:${playlist.id}`])
  await updateLibraryPlaylist(playlist.id, { name: 'Night Trip' })
  await drain()
  expect((await row('library-playlist', playlist.id))?.title_key).toBe(
    'night trip',
  )
  await deleteLibraryPlaylist(playlist.id)
  await drain()
  expect(await row('library-playlist', playlist.id)).toBeUndefined()
  await restoreLibraryPlaylist(playlist.id)
  await drain()
  expect(await row('library-playlist', playlist.id)).toBeDefined()
})

it('takes a source’s items out of the library when it is unsubscribed, and removes a deleted source', async () => {
  // A sync that no longer lists the subscription clears the flag.
  await pool.query(
    `update subscription_source set subscribed = false where id = 'source-channel'`,
  )
  expect(await marks()).toEqual([
    'subscription_item:item-video',
    'subscription_source:source-channel',
  ])
  await drain()
  expect((await row('channel', 'source-channel'))?.in_library).toBe(false)
  expect((await row('subscription', 'item-video'))?.in_library).toBe(false)
  await pool.query(
    `delete from subscription_source where id = 'source-channel'`,
  )
  expect(await marks()).toEqual([
    'subscription_item:item-video',
    'subscription_source:source-channel',
  ])
  await drain()
  expect(await row('channel', 'source-channel')).toBeUndefined()
  expect(await row('subscription', 'item-video')).toBeUndefined()
})

it('marks only the item when its plays change', async () => {
  const target = (await row('track', 'track-night'))
    ? 'track-night'
    : 'track-nite'
  await pool.query(
    `update library_track set scrobble_count = 40 where media_item_id = $1`,
    [target],
  )
  await pool.query(`update media_item
    set metadata = jsonb_set(metadata, '{browse,scrobbles}', '9') where id = 'album-first'`)
  expect(await marks()).toEqual(['media:album-first', `media:${target}`])
  await drain()
  expect((await row('track', target))?.plays).toBe(40)
  expect((await row('album', 'album-first'))?.plays).toBe(9)
})

it('writes no mark for an update that changes nothing it reads', async () => {
  await pool.query(`update media_item set title = title, summary = 'Changed'`)
  await pool.query(`update artist set name = name`)
  await pool.query(
    `update subscription_item set view_count = 5 where id = 'item-video'`,
  )
  await pool.query(`update playlist set checked_at = now()`)
  expect(await marks()).toEqual([])
  // An upsert that inserts nothing.
  await pool.query(`insert into catalog_native_addition (target_kind, target_id)
    values ('person', 'artist-director')`)
  await pool.query('truncate resource_search_dirty')
  await pool.query(`insert into catalog_native_addition (target_kind, target_id)
    values ('person', 'artist-director') on conflict do nothing`)
  expect(await marks()).toEqual([])
})

it('builds the index in maintenance, and a run with nothing to do writes nothing', async () => {
  await pool.query(`truncate resource_search;
    update resource_search_state set built_at = null, swept_at = null,
      sweep_source = null, sweep_after = null;
    insert into resource_search_dirty (source, id) values ('media', 'album-first')`)
  expect(await refreshResourceSearchForMaintenance(databaseClient)).toBe(true)
  const state = await pool.query(
    'select built_at is not null as built, sweep_source from resource_search_state',
  )
  expect(state.rows).toEqual([{ built: true, sweep_source: null }])
  expect(await marks()).toEqual([])
  expect(await row('album', 'album-first')).toBeDefined()
  expect(await refreshResourceSearchForMaintenance(databaseClient)).toBe(false)
})

it('runs the backfill to completion against the given database and refuses another', async () => {
  const result = await backfillResourceSearch(databaseClient, database)
  expect(result).toMatchObject({ indexRowsWritten: 0 })
  expect(result.sourceRowsSwept).toBeGreaterThan(0)
  await expect(
    backfillResourceSearch(databaseClient, 'another_database'),
  ).rejects.toThrow('Connected to a different database than expected.')
})
