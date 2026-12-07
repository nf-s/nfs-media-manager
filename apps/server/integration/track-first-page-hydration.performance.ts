import '@hono/zod-openapi'
import { BrowsePageSliceSchema } from '@repo/schemas/browse'
import { TrackListItemSchema } from '@repo/schemas/tracks'
import { sql } from 'drizzle-orm'
import { beforeAll, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { createResponseSchema } from '@/lib/openapi'
import {
  createTrackPerformanceFixture,
  ExplainSchema,
} from './fixtures/track-performance'

const { pool, database, logQuery } = createTrackPerformanceFixture()
const headers = { cookie: 'session=fixture' }

const planNode = z.object({
  'Relation Name': z.string().optional(),
  Alias: z.string().optional(),
  'Actual Rows': z.number(),
  'Actual Loops': z.number(),
  'Rows Removed by Filter': z.number().default(0),
  Plans: z.array(z.unknown()).default([]),
})

function albumSourceRows(plan: unknown): number {
  const node = planNode.parse(plan)
  const visited =
    node['Relation Name'] === 'media_item' && node.Alias === 'release'
      ? (node['Actual Rows'] + node['Rows Removed by Filter']) *
        node['Actual Loops']
      : 0
  return node.Plans.reduce<number>(
    (sum, child) => sum + albumSourceRows(child),
    visited,
  )
}

vi.mock('@/lib/db', () => ({
  get db() {
    return database
  },
}))

vi.mock('@/plugins/registry', async (original) => ({
  ...(await original<typeof import('@/plugins/registry')>()),
  listLoadedScrapePlugins: async () => [],
}))

vi.mock('@/lib/auth', () => ({
  auth: {
    api: {
      getSession: async ({ headers }: { headers: Headers }) =>
        headers.get('cookie') === 'session=fixture'
          ? {
              user: {
                id: 'fixture-owner',
                email: 'owner@example.test',
                role: 'admin',
              },
              session: { userId: 'fixture-owner' },
            }
          : null,
    },
  },
}))

beforeAll(async () => {
  // The credit index also holds the catalogue outside the 100 library rows.
  await pool.query(`
    insert into media_item (id, slug, media_type, title, in_library)
    select 'shadow-' || n, 'shadow-' || n, 'track', 'Fixture shadow ' || n, false
    from generate_series(1, 100000) n;
    insert into library_track (media_item_id, date_added)
    select 'shadow-' || n, timestamp '2024-01-01' + n * interval '1 hour'
    from generate_series(1, 100000) n;
    insert into media_credit (media_item_id, artist_id, role)
    select 'shadow-' || n, 'artist-' || ((n - 1) % 1000 + 1), 'artist'
    from generate_series(1, 100000) n;
    insert into track (id, album_media_item_id, track_media_item_id, title, position, duration_sec)
    select 'release-entry-' || n, 'album-' || ((n - 1) % 1000 + 1),
      case when n <= 20000 then 'track-' || n else 'shadow-' || (n - 20000) end,
      'Fixture release entry ' || n, 1 + (n - 1) / 1000, 180
    from generate_series(1, 120000) n;
    update media_item set in_library = false where id = 'album-1000';
    insert into track (id, album_media_item_id, track_media_item_id, title, position)
    values ('release-entry-alternate', 'album-999', 'track-20000', 'Fixture alternate release entry', 121);
    update track set album_media_item_id = 'album-1000', position = 122 where id = 'release-entry-19997';
    insert into provider_reference (id, media_item_id, provider, reference_type, external_id)
    select 'ref-' || n || '-' || provider, case when n <= 20000 then 'track-' || n
      else 'shadow-' || (n - 20000) end, provider, 'track', n::text
    from generate_series(1, 120000) n
    cross join (values ('tidal'), ('sonovault')) p(provider);
    insert into tag (id, media_type, name, kind)
    select 'fixture-label-' || n, 'album', 'Fixture genre ' || n, 'genre'
    from generate_series(1, 10000) n;
    insert into tag_identity (media_type, normalized_name, kind, tag_id)
    select 'album', 'fixture genre ' || n, 'genre', 'fixture-label-' || n
    from generate_series(1, 10000) n;
    insert into media_item_tag (media_item_id, tag_id)
    select 'album-' || n, 'fixture-label-' || label
    from generate_series(1, 1000) n cross join generate_series(1, 5) label;
    insert into artist_provider_snapshot (id, artist_id, provider, payload, normalized_data)
    select 'fixture-profile-' || n, 'artist-' || n, 'lastfm', '{}',
      jsonb_build_object('tags', (
        select jsonb_agg('Fixture genre ' || (1 + ((n * 19 + k) % 10000)))
        from generate_series(0, 29) k
      ) || jsonb_build_array('Fixture genre 1'))
    from generate_series(1, 1000) n;
    insert into artist_provider_current_state (artist_id, provider, latest_snapshot_id)
    select 'artist-' || n, 'lastfm', 'fixture-profile-' || n
    from generate_series(1, 1000) n;

    insert into artist (id, name, catalog_provider, catalog_external_id)
    values ('credit-a', 'Fixture artist 1000', 'fixture', 'a'),
      ('credit-b', 'Fixture guest', 'fixture', 'b');
    insert into media_credit (media_item_id, artist_id, role, billing_order, credited_as)
    values ('track-20000', 'credit-a', 'artist', 0, 'Retained name'),
      ('track-20000', 'credit-b', 'artist', -1, null),
      ('track-20000', 'artist-1', 'director', 0, null);
    delete from media_credit where media_item_id = 'track-19998';
    insert into lastfm_track_link (username, artist_key, track_key, track_media_item_id, strategy)
    values ('fixture', 'fixture artist', 'fixture group', 'track-19999', 'name');
    update library_track set version_group_id = 'fixture-recording',
      version_shown = media_item_id = 'track-20000',
      scrobble_count = case when media_item_id = 'track-20000' then 1000 else 321 end
    where media_item_id in ('track-20000', 'track-19999');
    insert into recording_browse_order_state (singleton, builder, maintenance_only, retry_after)
    values (true, current_user, true, statement_timestamp() - interval '1 second')
    on conflict (singleton) do update set maintenance_only = true, retry_after = excluded.retry_after;
  `)
  await pool.query('vacuum analyze')
  const { refreshRecordingBrowseOrderForMaintenance } =
    await import('@/services/browse')
  expect(await refreshRecordingBrowseOrderForMaintenance()).toBe(true)
  await pool.query(
    'vacuum analyze recording_browse_order, recording_browse_order_member',
  )
})

const responseSchema = createResponseSchema(
  BrowsePageSliceSchema(TrackListItemSchema),
)

it.each([
  { sortBy: 'dateAdded', grouped: false },
  { sortBy: 'scrobbles', grouped: true },
])(
  'bounds hydration on the authenticated $sortBy first page',
  async ({ sortBy, grouped }) => {
    const { default: app } = await import('@/app')
    const params = new URLSearchParams({
      page: '1',
      size: '100',
      sortBy,
      direction: 'desc',
      groupRecordings: String(grouped),
    })
    const path = `/api/v1/tracks/browse-page?${params}`
    expect((await app.request(path)).status).toBe(401)

    logQuery.mockClear()
    const response = await app.request(path, { headers })
    expect(response.status).toBe(200)
    const { data: page } = responseSchema.parse(await response.json())
    expect(page).toMatchObject({ page: 1, size: 100, hasMore: true })
    expect(page.items).toHaveLength(100)
    const statements = logQuery.mock.calls
    expect(statements).toHaveLength(2)
    const [selection, hydration] = statements
    expect(selection?.[0].includes('from recording_browse_order')).toBe(grouped)
    if (!hydration) throw new Error('Expected the Tracks hydration statement')
    const [statement, values] = hydration
    expect(statement).toContain('as artist_credits')
    const { rows } = await pool.query(
      `explain (analyze, buffers, timing off, format json) ${statement}`,
      values,
    )
    const { Plan: plan, 'Execution Time': elapsed } =
      ExplainSchema.parse(rows)[0]['QUERY PLAN'][0]
    const blocks = plan['Shared Hit Blocks'] + plan['Shared Read Blocks']
    const temp = plan['Temp Read Blocks'] + plan['Temp Written Blocks']
    const releaseRows = albumSourceRows(plan)
    const budget = 75_000
    process.stdout.write(
      `${sortBy} hydration: ${blocks}/${budget} shared blocks, ${temp} temp blocks, ${releaseRows} album source rows, ${elapsed.toFixed(1)} ms\n`,
    )
    expect(blocks).toBeLessThanOrEqual(budget)
    expect(temp).toBe(0)
    expect(releaseRows).toBeGreaterThan(0)
    expect(releaseRows).toBeLessThanOrEqual(125)

    const { creditedArtists } = await import('@/services/tracks')
    const [baseline] = (
      await database.execute(sql`select ${creditedArtists(sql`mi.id`, 'artist')} as credits
        from media_item mi where mi.id = 'track-20000'`)
    ).rows
    const credits = TrackListItemSchema.shape.artistCredits.parse(
      baseline?.credits,
    )
    expect(credits[0]).toEqual({ id: 'credit-b', name: 'Fixture guest' })
    expect(credits.slice(1)).toEqual(
      expect.arrayContaining([
        { id: 'artist-1000', name: 'Fixture artist 1000' },
        { id: 'credit-a', name: 'Fixture artist 1000' },
      ]),
    )
    expect(credits).toHaveLength(3)
    expect(page.items[0]).toMatchObject({
      id: 'track-20000',
      artistCredits: credits,
      artists: credits.map(({ name }) => name),
      scrobbles: grouped ? 321 : 1000,
      artistTags: expect.arrayContaining(['Fixture genre 1']),
      sources: expect.arrayContaining(['album']),
    })
    if (grouped) {
      expect(page.items[0]?.recordingGroup).toEqual({ versionCount: 2 })
      expect(page.items.some(({ id }) => id === 'track-19999')).toBe(false)
      const versions = await app.request(
        `/api/v1/tracks/track-20000/recordings?${params}`,
        { headers },
      )
      expect(versions.status).toBe(200)
      const { data } = responseSchema.parse(await versions.json())
      expect(data.items.map(({ id }) => id).sort()).toEqual([
        'track-19999',
        'track-20000',
      ])
      expect(
        data.items.find(({ id }) => id === 'track-20000')?.artistCredits,
      ).toEqual(credits)
    } else {
      expect(page.items.map(({ id }) => id)).toEqual(
        Array.from({ length: 100 }, (_, index) => `track-${20_000 - index}`),
      )
      expect(page.items[2]).toMatchObject({ artistCredits: [], artists: [] })
      expect(page.items[3]?.sources).not.toContain('album')
      expect(page.items[0]?.recordingGroup).toBeUndefined()
    }
  },
)
