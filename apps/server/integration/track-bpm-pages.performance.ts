import { sql } from 'drizzle-orm'
import { TrackQuerySchema } from '@repo/schemas/tracks'
import { beforeAll, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { createTrackPerformanceFixture } from './fixtures/track-performance'

const { pool, database, logQuery, checkBudget } =
  createTrackPerformanceFixture()

vi.mock('@/lib/db', () => ({
  get db() {
    return database
  },
}))

vi.mock('@/plugins/registry', () => ({
  listLoadedScrapePlugins: async () => [],
}))

beforeAll(async () => {
  await pool.query(`
    insert into playlist (id, name, kind) values
      ('bpm-fixture', 'Fixture tempo playlist', 'playlist');
    insert into playlist_item (playlist_id, media_item_id, position)
    select 'bpm-fixture', 'track-' || n, n
    from generate_series(1, 20000) n where n % 4 <> 0;
    insert into track_fact (media_item_id, provider, bpm, verified, fetched_at)
    select 'track-' || n, 'sonovault', 72 + n % 137,
      n % 10 <> 0, timestamp '2026-11-01'
    from generate_series(1, 18000) n;
    insert into track_fact (media_item_id, provider, bpm, verified, fetched_at)
    values ('track-19999', 'fixture', 100, true, timestamp '2026-11-01')
  `)
  await pool.query('vacuum analyze playlist, playlist_item, track_fact')
})

const query = TrackQuerySchema.parse({
  filters: JSON.stringify([
    { field: 'playlist', value: 'Fixture tempo playlist' },
  ]),
  sortBy: 'bpm',
  direction: 'asc',
  page: 181,
  size: 50,
})

it('keeps a deep playlist tempo page and shuffle positions in release order', async () => {
  const { queryBrowseCounts, trackBrowseOrder } =
    await import('@/services/browse')
  const { listTrackBrowsePage, listTracksAtPositions } =
    await import('@/services/tracks')
  const rowSchema = z.object({ id: z.string(), bpm: z.number().nullable() })
  const offset = (query.page - 1) * query.size
  for (const direction of ['asc', 'desc'] satisfies Array<
    typeof query.direction
  >) {
    const order = trackBrowseOrder('bpm', direction)
    if (!order) throw new Error('The fixture needs the track tempo order')
    const rows = rowSchema.array().parse(
      (
        await database.execute(sql`
      select media_item.id, f.bpm::float8 as bpm
      from playlist_item p join media_item on media_item.id = p.media_item_id
      join library_track on library_track.media_item_id = media_item.id
      left join media_item track_sort_album on track_sort_album.id = library_track.album_media_item_id
      left join track_fact f on f.media_item_id = media_item.id and f.provider = 'sonovault' and f.verified
      where p.playlist_id = 'bpm-fixture' order by ${sql.join(order, sql`, `)}
    `)
      ).rows,
    )
    expect(rows).toHaveLength(15_000)
    expect(rows[offset - 1]?.bpm).toBe(rows[offset]?.bpm)
    expect(rows[offset + query.size - 1]?.bpm).toBe(
      rows[offset + query.size]?.bpm,
    )
    const checked = { ...query, direction }
    const page = await checkBudget(
      `deep playlist tempo ${direction}`,
      12_000,
      2,
      () => listTrackBrowsePage(checked),
    )
    expect(page.items.map(({ id, bpm }) => ({ id, bpm }))).toEqual(
      rows.slice(offset, offset + query.size),
    )
    expect(page.hasMore).toBe(true)
    expect(
      logQuery.mock.calls.some(([statement]) =>
        statement.includes('count(*)::int'),
      ),
    ).toBe(false)

    const requested = [0, offset, offset + query.size - 1, rows.length - 1]
    const positions = await checkBudget(
      `playlist tempo positions ${direction}`,
      26_000,
      2,
      () => listTracksAtPositions({ ...checked, positions: requested }),
    )
    expect(
      positions.items.map(({ position, item }) => ({
        position,
        id: item.id,
        bpm: item.bpm,
      })),
    ).toEqual(requested.map((position) => ({ position, ...rows[position] })))
    const missing = await checkBudget(
      `deep missing tempo page ${direction}`,
      45_000,
      2,
      () => listTrackBrowsePage({ ...checked, page: 300 }),
    )
    expect(missing.items.map(({ id, bpm }) => ({ id, bpm }))).toEqual(
      rows.slice(-query.size),
    )
    expect(missing.items.every(({ bpm }) => bpm === null)).toBe(true)
    expect(missing.hasMore).toBe(false)

    const capped = await listTrackBrowsePage({
      ...checked,
      limitResults: offset + 3,
    })
    expect(capped.items.map(({ id }) => id)).toEqual(
      rows.slice(offset, offset + 3).map(({ id }) => id),
    )
    expect(capped.hasMore).toBe(false)
    expect(await listTrackBrowsePage({ ...checked, page: 301 })).toMatchObject({
      items: [],
      hasMore: false,
    })
  }
  expect(await queryBrowseCounts('track', query)).toEqual({
    totalCount: 15_000,
    unfilteredCount: 20_000,
  })
})
