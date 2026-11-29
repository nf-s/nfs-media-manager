import { beforeAll, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { ProviderSearchRequestSchema } from '@repo/schemas/provider-search'
import { spotifyCatalogSearchMetadata } from '@/lib/spotify-interactive-search'
import { spotifyPlugin } from '@/plugins/builtin/spotify'
import { searchProviderCatalog } from '@/services/provider-search'
import { createTrackPerformanceFixture } from './fixtures/track-performance'

// SEARCH-26: a repeated Spotify catalog search answered from its saved
// response on the shared synthetic library, among 20,000 other saved
// responses with no item. Every name and identifier is invented.
const { pool, database, checkBudget } = createTrackPerformanceFixture()

vi.mock('@/lib/db', () => ({
  get db() {
    return database
  },
}))
vi.mock('@/plugins/registry', () => ({
  getScrapePlugin: async (id: string) =>
    id === 'spotify' ? spotifyPlugin : null,
  listLoadedScrapePlugins: async () => [spotifyPlugin],
}))
vi.mock('@/lib/provider-secrets', () => ({
  resolveProviderSecrets: () => ({
    clientId: 'fixture-client',
    clientSecret: 'fixture-secret',
    market: 'AU',
  }),
}))

const userId = 'fixture-owner'
const nativeId = (prefix: string, index: number) =>
  `${prefix}${String(index).padStart(21, '0')}`
const performers = [{ id: nativeId('A', 0), name: 'Fixture performer' }]
const searchBody = {
  albums: {
    items: Array.from({ length: 10 }, (_, index) => ({
      id: nativeId('R', index),
      name: `Night release ${index}`,
      artists: performers,
      images: [],
    })),
  },
  tracks: {
    items: Array.from({ length: 10 }, (_, index) => ({
      type: 'track',
      id: nativeId('T', index),
      name: `Night recording ${index}`,
      duration_ms: 180_000,
      artists: performers,
    })),
  },
  artists: {
    items: Array.from({ length: 10 }, (_, index) => ({
      id: nativeId('P', index),
      name: `Night performer ${index}`,
      images: [],
    })),
  },
  playlists: {
    items: Array.from({ length: 10 }, (_, index) => ({
      id: nativeId('L', index),
      name: `Night playlist ${index}`,
      images: [],
    })),
  },
}

const PlanSchema = z.object({
  'Node Type': z.string(),
  'Relation Name': z.string().optional(),
  'Index Name': z.string().optional(),
  'Index Cond': z.string().optional(),
  Plans: z.array(z.unknown()).default([]),
})
type Plan = z.infer<typeof PlanSchema>
function planNodes(value: unknown): Plan[] {
  const plan = PlanSchema.parse(value)
  return [plan, ...plan.Plans.flatMap(planNodes)]
}

beforeAll(async () => {
  const metadata = spotifyCatalogSearchMetadata(userId, 'night', 'AU')
  const capture = (status: number, text: string) => ({
    ordinal: 1,
    phase: 'media',
    request: {
      method: 'GET',
      url: 'https://api.spotify.com/v1/search',
      key: null,
    },
    response: {
      status,
      receivedAt: new Date().toISOString(),
      contentType: 'application/json',
      body: { state: 'captured', text },
    },
    readId: 'fixture-read',
  })
  // Older saved searches with no item, newer ones of other kinds and owners,
  // a failed newer answer to the same search, and the answer to serve.
  await pool.query(
    `insert into provider_snapshot (id, provider, checksum, payload, normalized_data, source, created_at)
    select 'snapshot-' || n, 'spotify', 'fixture', $1::jsonb,
      jsonb_build_object('kind', 'spotify-catalog-search', 'ownerKey', 'fixture-other', 'searchKey', 'search-' || n),
      'direct-response', now() - (n || ' minutes')::interval
    from generate_series(1, 20000) n`,
    [JSON.stringify(capture(200, '{}'))],
  )
  await pool.query(
    `insert into provider_snapshot (id, provider, checksum, payload, normalized_data, source, created_at) values
      ('snapshot-served', 'spotify', 'fixture', $1::jsonb, $3::jsonb, 'direct-response', now() - interval '10 minutes'),
      ('snapshot-failed', 'spotify', 'fixture', $2::jsonb, $3::jsonb, 'direct-response', now() - interval '1 minute')`,
    [
      JSON.stringify(capture(200, JSON.stringify(searchBody))),
      JSON.stringify(capture(503, '{}')),
      JSON.stringify(metadata),
    ],
  )
  await pool.query('analyze provider_snapshot')
})

it('answers a repeated catalog search from its saved response within a fixed statement budget', async () => {
  const plans: Plan[][] = []
  const answer = await checkBudget(
    'Cached Spotify catalog search',
    200,
    6,
    () =>
      searchProviderCatalog(
        ProviderSearchRequestSchema.parse({ provider: 'spotify', q: 'Night' }),
        userId,
      ),
    undefined,
    (plan) => plans.push(planNodes(plan)),
  )
  expect(answer.cached).toBe(true)
  expect(answer.results).toHaveLength(40)
  const lookup = plans.find((nodes) =>
    nodes.some((node) => node['Relation Name'] === 'provider_snapshot'),
  )
  // An index range scan, in order or through a bitmap, on the saved
  // responses with no item made since the cutoff.
  const scan = lookup?.find(
    (node) => node['Index Name'] === 'provider_snapshot_media_time_idx',
  )
  process.stdout.write(
    `Cached Spotify catalog search lookup: ${lookup
      ?.map((node) =>
        [node['Node Type'], node['Index Name'], node['Index Cond']]
          .filter(Boolean)
          .join(' '),
      )
      .join(' -> ')}\n`,
  )
  expect(scan?.['Node Type']).toMatch(/^(?:Bitmap )?Index Scan$/)
  expect(scan?.['Index Cond']).toContain('media_item_id IS NULL')
  expect(scan?.['Index Cond']).toContain('created_at >')
})
