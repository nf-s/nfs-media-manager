import '@hono/zod-openapi'
import { BrowsePageSliceSchema } from '@repo/schemas/browse'
import { TrackListItemSchema } from '@repo/schemas/tracks'
import { beforeAll, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { createResponseSchema } from '@/lib/openapi'
import {
  createTrackPerformanceFixture,
  ExplainSchema,
} from './fixtures/track-performance'

const { pool, database, logQuery } = createTrackPerformanceFixture()
const headers = { cookie: 'session=fixture' }
const spotifyId = (n: number) => `fixturespotify${String(n).padStart(8, '0')}`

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

const PlanNodeSchema: z.ZodType<{
  'Node Type': string
  'Relation Name'?: string
  Plans: unknown[]
}> = z.object({
  'Node Type': z.string(),
  'Relation Name': z.string().optional(),
  Plans: z.array(z.unknown()).default([]),
})

/** The relations a plan reads by a sequential scan. */
function scannedRelations(plan: unknown): string[] {
  const node = PlanNodeSchema.parse(plan)
  return [
    ...(node['Node Type'] === 'Seq Scan' && node['Relation Name']
      ? [node['Relation Name']]
      : []),
    ...node.Plans.flatMap(scannedRelations),
  ]
}

const details = (path: string, title: string, artist: string) =>
  `jsonb_build_object('lastfmPath', ${path}, 'title', ${title},
    'artists', jsonb_build_array(${artist}), 'artistKey', lower(${artist}),
    'trackKey', lower(${title}))`
const records = `insert into catalog_observation (id, target_kind, target_id, provider,
  operation, subject_kind, subject_id, relationship_role, details, page, position, observed_at)`

// The ten newest library tracks are opened by a Last.fm Similar row of six
// stored lists of 250 rows each (SIMILAR-27). Each of those rows was recorded
// 19 times, opening and releasing its track in turn, and opens it now. The
// lists' other rows and 400 more lists of 250 rows open other tracks, each
// recorded three times; 20,000 more TIDAL and Last.fm lists open none. Only the ten names have a stored Spotify match.
beforeAll(async () => {
  await pool.query(`
    insert into tidal_similar (media_item_id, provider, kind, items, read_at)
    select 'track-' || s, 'lastfm', 'track', '[]'::jsonb, timestamp '2026-01-01' + s * interval '1 minute'
    from generate_series(1, 400) s
    union all
    select 'track-' || s, provider, 'track', '[]'::jsonb, timestamp '2026-01-01'
    from generate_series(4001, 14000) s cross join unnest(array['lastfm', 'tidal']) provider;
    ${records}
    select 'noise-' || s || '-' || k || '-' || r, 'lastfm-similar-track', 'track-' || (2000 + (s * 250 + k) % 17000),
      'lastfm', 'similar', 'track', 'track-' || s, case when r = 2 then null else 'library-match' end,
      ${details("'fixture artist ' || k || '/fixture song ' || s || '-' || k", "'Fixture song ' || s || '-' || k", "'Fixture artist ' || k")}
        || case when r = 2 then '{"released": true}'::jsonb else '{}'::jsonb end,
      1, k, timestamp '2026-01-02' + r * interval '1 minute'
    from generate_series(1, 400) s cross join generate_series(1, 250) k cross join generate_series(1, 3) r;

    insert into tidal_similar (media_item_id, provider, kind, items, read_at)
    select 'track-' || (3000 + s), 'lastfm', 'track', '[]'::jsonb, timestamp '2026-02-01' + s * interval '1 minute'
    from generate_series(1, 6) s;
    ${records}
    select 'opens-' || s || '-' || t || '-' || r, 'lastfm-similar-track', 'track-' || (19990 + t),
      'lastfm', 'similar', 'track', 'track-' || (3000 + s), case when r % 2 = 0 then null else 'library-match' end,
      ${details("'fixture artist ' || t || '/fixture track ' || (19990 + t)", "'Fixture track ' || (19990 + t)", "'Fixture artist ' || t")}
        || case when r % 2 = 0 then '{"released": true}'::jsonb else '{}'::jsonb end,
      1, t, timestamp '2026-02-02' + r * interval '1 minute'
    from generate_series(1, 6) s cross join generate_series(1, 10) t cross join generate_series(1, 19) r;
    ${records}
    select 'others-' || s || '-' || k || '-' || r, 'lastfm-similar-track', 'track-' || (2000 + (s * 250 + k) % 17000),
      'lastfm', 'similar', 'track', 'track-' || (3000 + s), 'library-match',
      ${details("'fixture artist ' || k || '/fixture song ' || s || '-' || k", "'Fixture song ' || s || '-' || k", "'Fixture artist ' || k")},
      1, k, timestamp '2026-02-02' + r * interval '1 minute'
    from generate_series(1, 6) s cross join generate_series(11, 250) k cross join generate_series(1, 3) r;
    insert into spotify_code_lookup (code_type, code, spotify_id, result, source, searched_at)
    select 'lastfm', 'fixture artist ' || t || '/fixture track ' || (19990 + t),
      'fixturespotify' || lpad(t::text, 8, '0'),
      jsonb_build_object('spotifyId', 'fixturespotify' || lpad(t::text, 8, '0'),
        'url', 'https://open.spotify.com/track/fixturespotify' || lpad(t::text, 8, '0'),
        'title', 'Fixture track ' || (19990 + t), 'artists', jsonb_build_array('Fixture artist ' || t),
        'albumName', null, 'spotifyAlbumId', null, 'artworkUrl', null,
        'durationSec', null, 'trackCount', null),
      'spotify', timestamp '2026-02-01'
    from generate_series(1, 10) t;
  `)
  await pool.query(
    'vacuum analyze tidal_similar, catalog_observation, spotify_code_lookup',
  )
}, 300_000)

const responseSchema = createResponseSchema(
  BrowsePageSliceSchema(TrackListItemSchema),
)

/** The Last.fm lookup statement's plan: no list or observation scan. */
async function checkLookupPlan(label: string, maxBlocks: number) {
  const lookup = logQuery.mock.calls.find(([statement]) =>
    statement.includes('with observed as materialized'),
  )
  if (!lookup) throw new Error(`${label}: expected the Last.fm lookup`)
  const [statement, values] = lookup
  const { rows } = await pool.query(
    `explain (analyze, buffers, timing off, format json) ${statement}`,
    values,
  )
  const { Plan: plan, 'Execution Time': elapsed } =
    ExplainSchema.parse(rows)[0]['QUERY PLAN'][0]
  const blocks = plan['Shared Hit Blocks'] + plan['Shared Read Blocks']
  process.stdout.write(
    `${label} Last.fm lookup: ${blocks}/${maxBlocks} shared blocks, ${elapsed.toFixed(1)} ms\n`,
  )
  expect(scannedRelations(plan)).not.toContain('tidal_similar')
  expect(scannedRelations(plan)).not.toContain('catalog_observation')
  expect(blocks).toBeLessThanOrEqual(maxBlocks)
}

it('plays Last.fm Similar recordings on the Browse first page in one more statement', async () => {
  const { default: app } = await import('@/app')
  const params = new URLSearchParams({
    page: '1',
    size: '100',
    sortBy: 'dateAdded',
    direction: 'desc',
  })
  logQuery.mockClear()
  const response = await app.request(`/api/v1/tracks/browse-page?${params}`, {
    headers,
  })
  expect(response.status).toBe(200)
  const { data: page } = responseSchema.parse(await response.json())
  // Selection, hydration and the one Last.fm lookup for the ten tracks.
  expect(logQuery.mock.calls).toHaveLength(3)
  expect(
    page.items.flatMap((item) =>
      item.playbackSpotifyTrackId
        ? [[item.id, item.playbackSpotifyTrackId]]
        : [],
    ),
  ).toEqual(
    Array.from({ length: 10 }, (_, index) => [
      `track-${20_000 - index}`,
      spotifyId(10 - index),
    ]),
  )
  await checkLookupPlan('Browse', 3_000)
})

it('plays a Last.fm Similar recording on a track detail in one more statement', async () => {
  const { getTrackDetail } = await import('@/services/tracks')
  logQuery.mockClear()
  await getTrackDetail('track-19000')
  const baseline = logQuery.mock.calls.length
  logQuery.mockClear()
  const detail = await getTrackDetail('track-19995')
  expect(detail?.playbackSpotifyTrackId).toBe(spotifyId(5))
  expect(logQuery.mock.calls).toHaveLength(baseline + 1)
  process.stdout.write(
    `Detail: ${baseline} statements without a Last.fm recording, ${baseline + 1} with one\n`,
  )
  await checkLookupPlan('Detail', 400)
})
