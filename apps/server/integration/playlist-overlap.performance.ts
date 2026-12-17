import '@hono/zod-openapi'
import { beforeAll, expect, it, vi } from 'vitest'
import { PlaylistOverlapQuerySchema } from '@repo/schemas/playlist-overlap'
import { createTrackPerformanceFixture } from './fixtures/track-performance'

const { pool, database, checkBudget } = createTrackPerformanceFixture()
vi.mock('@/lib/db', () => ({
  get db() {
    return database
  },
}))

beforeAll(async () => {
  await pool.query(`
    insert into library_playlist(id,library,type,name) values ('source','tracks','playlist','Source');
    insert into library_playlist_entry(id,playlist_id,position,media_item_id,batch_id)
    select 'entry-'||n,'source',n,'track-'||n,'fixture' from generate_series(1,300) n;
    insert into playlist(id,name,kind,catalog_provider,catalog_external_id)
    select 'list-'||n, 'Mix '||lpad(n::text,3,'0'),'playlist','spotify','public-'||n from generate_series(1,301) n;
    insert into catalog_observation(id,media_item_id,target_kind,target_id,provider,operation,subject_kind,subject_id,page,details)
    select 'page-'||n,'track-'||n,'track','track-'||n,'soundcharts','soundcharts-placement-page','track','track-'||n,0,
      jsonb_build_object('version','page-'||n,'platform','spotify','placementSort','subscriberCount:desc','nextOffset',null)
    from generate_series(1,300) n;
    insert into catalog_observation(id,target_kind,target_id,provider,operation,subject_kind,subject_id,relationship_role,position,details)
    select 'link-'||n||'-'||i,'playlist','list-'||(case when i=0 then 301 else 1+(n+i)%300 end),
      'soundcharts','soundcharts-placement','track','track-'||n,'playlist_placement',n,
      jsonb_build_object('version','page-'||n,'platform','spotify')
    from generate_series(1,300) n cross join generate_series(0,19) i;`)
  for (const table of [
    'playlist',
    'library_playlist_entry',
    'catalog_observation',
  ])
    await pool.query(`vacuum analyze ${table}`)
})

it('bounds playlist overlap ranking and evidence for 300 tracks, 6000 placements and 301 playlists', async () => {
  const { getPlaylistOverlap } = await import('@/services/playlist-overlap')
  const check = (page: number, q = '') =>
    checkBudget('Playlist overlap ' + page + ' ' + q, 30000, 12, () =>
      getPlaylistOverlap(
        { kind: 'library-playlist', id: 'source' },
        PlaylistOverlapQuerySchema.parse({ page, size: 50, q }),
        'fixture-owner',
      ),
    )
  const first = await check(1)
  expect(first.totalCount).toBe(301)
  expect(first.items[0]).toMatchObject({ id: 'list-301', links: 300 })
  expect(first.items[0]?.evidence).toHaveLength(300)
  expect(first.items[1]).toMatchObject({ id: 'list-1', links: 19 })
  expect((await check(7)).items.map((item) => item.id)).toEqual(['list-300'])
  expect(await check(8)).toMatchObject({ totalCount: 301, items: [] })
  expect((await check(1, 'mix 078')).items.map((item) => item.id)).toEqual([
    'list-78',
  ])
  expect((await check(1, 'absent')).totalCount).toBe(0)
})
