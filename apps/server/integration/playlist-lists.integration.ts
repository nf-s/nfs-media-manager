import '@hono/zod-openapi'
import { beforeAll, expect, it, vi } from 'vitest'
import {
  PlaylistListsQuerySchema,
  type PlaylistListsQuery,
} from '@repo/schemas/playlist-lists'
import { createTrackPerformanceFixture } from './fixtures/track-performance'

const { pool, database, checkBudget } = createTrackPerformanceFixture()
vi.mock('@/lib/db', () => ({
  get db() {
    return database
  },
}))

beforeAll(async () => {
  await pool.query(`
    insert into library_playlist(id,library,type,name,view) values
      ('source','albums','playlist','Source',null),
      ('smart','albums','smart','Smart','{}'),
      ('all-tracks','tracks','smart','All tracks','{"limitResults":"2001"}'),
      ('empty','albums','playlist','Empty',null),
      ('tracks','tracks','playlist','Tracks',null);
    insert into library_playlist_entry(id,playlist_id,position,media_item_id,batch_id)
    select 'entry-'||n,'source',n,'album-'||n,'fixture' from generate_series(1,300) n;
    insert into library_playlist_entry(id,playlist_id,position,media_item_id,batch_id,removed_at,removed_batch_id)
    values ('repeat','source',301,'album-1','fixture',null,null),
      ('removed','source',302,'album-301','fixture',now(),'removed');
    insert into playlist(id,name,kind) values
      ('imported','Imported','playlist'),
      ('all','All','collection'),
      ('outside','Outside','collection');
    insert into playlist(id,name,kind)
    select 'list-'||n,'List '||lpad(n::text,3,'0'),'collection'
    from generate_series(1,300) n;
    insert into playlist_item(playlist_id,media_item_id,position)
    select 'all','album-'||n,n from generate_series(1,300) n;
    insert into playlist_item(playlist_id,media_item_id,position)
    select 'list-'||n,'album-'||n,1 from generate_series(1,300) n;
    insert into playlist_item(playlist_id,media_item_id,position)
    values ('outside','album-301',1), ('imported','album-1',1),
      ('imported','track-1',2), ('imported','track-1000',3);
    insert into media_credit(media_item_id,artist_id,role)
    values ('album-1','artist-1','artist');`)
  for (const table of ['playlist', 'playlist_item', 'library_playlist_entry'])
    await pool.query(`vacuum analyze ${table}`)
})

async function read(query: Partial<PlaylistListsQuery> = {}, id = 'source') {
  const { getPlaylistLists } = await import('@/services/playlist-lists')
  return getPlaylistLists(
    { kind: id === 'imported' ? 'playlist' : 'library-playlist', id },
    PlaylistListsQuerySchema.parse(query),
    'fixture-owner',
  )
}

it('counts distinct active albums, ranks every matching collection and pages before hydration', async () => {
  const check = (page: number, q = '') =>
    checkBudget('Playlist lists ' + page + ' ' + q, 10000, 2, () =>
      read({ page, size: 50, q }),
    )
  const first = await check(1)
  expect(first).toMatchObject({ kind: 'lists', totalCount: 301, pageCount: 7 })
  expect(first.items[0]).toMatchObject({ id: 'all', shared: 300 })
  expect(first.items[1]).toMatchObject({ id: 'list-1', shared: 1 })
  expect((await check(7)).items.map((item) => item.id)).toEqual(['list-300'])
  expect(await check(8)).toMatchObject({ totalCount: 301, items: [] })
  expect((await check(1, 'list 078')).items.map((item) => item.id)).toEqual([
    'list-78',
  ])
  expect((await check(1, 'outside')).totalCount).toBe(0)
  expect((await read({ sortBy: 'name', direction: 'desc' })).items[0]?.id).toBe(
    'list-300',
  )
  expect((await read({ direction: 'asc' })).items[0]?.id).toBe('list-1')
})

it('pages album evidence, including credits, and restricts it to the selected collection', async () => {
  const evidence = (page: number) =>
    checkBudget('Playlist list evidence ' + page, 10000, 2, () =>
      read({ listId: 'all', size: 20, page }),
    )
  const first = await evidence(1)
  expect(first).toMatchObject({
    kind: 'albums',
    totalCount: 300,
    pageCount: 15,
  })
  expect(first.items).toHaveLength(20)
  expect(first.items[0]).toEqual({
    id: 'album-1',
    title: 'Fixture album 1',
    artists: ['Fixture artist 1'],
  })
  expect((await evidence(15)).items).toHaveLength(20)
  expect(await evidence(16)).toMatchObject({ totalCount: 300, items: [] })
  expect(
    (await read({ listId: 'list-4' })).items.map((item) => item.id),
  ).toEqual(['album-4'])
  expect((await read({ listId: 'imported' })).items).toEqual([])
})

it('uses live smart membership, imported album and track links, and empty playlists', async () => {
  expect((await read({}, 'empty')).items).toEqual([])
  expect((await read({}, 'smart')).totalCount).toBe(302)
  expect((await read({}, 'imported')).items[0]).toMatchObject({
    id: 'all',
    shared: 2,
  })
  await expect(read({}, 'tracks')).rejects.toMatchObject({ statusCode: 422 })
  await expect(read({}, 'missing')).rejects.toMatchObject({ statusCode: 404 })
})

it('checks the Tracks limit after resolving smart results and expanding albums', async () => {
  const { getPlaylistExplore } = await import('@/services/playlist-explore')
  for (const id of ['source', 'smart', 'all-tracks']) {
    await expect(
      getPlaylistExplore({ kind: 'library-playlist', id }),
    ).rejects.toMatchObject({
      statusCode: 422,
      message: expect.stringContaining('2000 tracks'),
    })
  }
})

it('reads collection changes immediately for both the ranking and evidence', async () => {
  await pool.query(`
    insert into playlist_item(playlist_id,media_item_id,position)
    values ('list-2','album-1',2)`)
  expect((await read({ q: 'List 002' })).items[0]).toMatchObject({ shared: 2 })
  expect(
    (await read({ listId: 'list-2' })).items.map((item) => item.id),
  ).toEqual(['album-1', 'album-2'])
})
