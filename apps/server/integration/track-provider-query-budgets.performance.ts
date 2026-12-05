import { expect, it, vi } from 'vitest'
import { TrackQuerySchema } from '@repo/schemas/tracks'
import { createTrackPerformanceFixture } from './fixtures/track-performance'

// The provider budgets start with the base library and add their own reference
// distribution. The Last.fm visibility workload adds 12,000 newer tracks and
// changes the plan for the first Added page, so these cases have their own DB.
const { pool, database, checkBudget, sharedBlocksOf } =
  createTrackPerformanceFixture({ browseSearchRows: true })

vi.mock('@/lib/db', () => ({
  get db() {
    return database
  },
}))
vi.mock('@/plugins/registry', () => ({
  listLoadedScrapePlugins: async () => [],
}))

it('bounds Track pages filtered and sorted by provider', async () => {
  const { queryBrowsePageIds } = await import('@/services/browse')
  const { listTrackBrowsePage } = await import('@/services/tracks')
  // An ISRC on every track, a TIDAL track ID on two in three, a Sonovault
  // match on every tenth and TIDAL and Sonovault IDs on every album: the
  // ISRC and album rows are read past, never matched.
  await pool.query(`
    insert into provider_reference (id, media_item_id, provider, reference_type, external_id)
    select 'pref-isrc-' || n, 'track-' || n, 'spotify', 'isrc', 'ZZFIX' || n
    from generate_series(1, 20000) n
    union all
    select 'pref-tidal-' || n, 'track-' || n, 'tidal', 'track', n::text
    from generate_series(1, 20000) n where n % 3 <> 0
    union all
    select 'pref-sonovault-' || n, 'track-' || n, 'sonovault', 'sonovault-track', 'sv-' || n
    from generate_series(10, 20000, 10) n
    union all
    select 'pref-album-' || provider || '-' || n, 'album-' || n, provider, 'album', provider || n
    from generate_series(1, 1000) n cross join (values ('tidal'), ('sonovault')) p(provider);
  `)
  await pool.query('vacuum analyze provider_reference')
  const page = (input: Record<string, unknown>) =>
    queryBrowsePageIds('track', TrackQuerySchema.parse({ size: 100, ...input }))
  const providerFilter = (value: string, mode?: string) =>
    JSON.stringify([{ field: 'provider', value, ...(mode ? { mode } : {}) }])
  try {
    // 1.5 times the shared blocks measured when these workloads were added.
    const budgets: Record<string, number> = {
      'tidal title': 79_600,
      'tidal exclude title': 39_700,
      'sonovault title': 18_400,
      'sonovault exclude title': 100_900,
      'tidal added': 20_800,
      'tidal exclude added': 5_000,
      'sonovault added': 20_800,
      'sonovault exclude added': 5_000,
    }
    for (const provider of ['tidal', 'sonovault'])
      for (const mode of ['required', 'exclude'])
        for (const [sort, sortBy, direction] of [
          ['title', 'title', 'asc'],
          ['added', 'dateAdded', 'desc'],
        ] as const) {
          const workload = `${provider}${mode === 'exclude' ? ' exclude' : ''} ${sort}`
          await checkBudget(
            `Provider ${workload} page`,
            budgets[workload] ?? 0,
            1,
            async () => {
              const result = await page({
                sortBy,
                direction,
                filters: providerFilter(provider, mode),
              })
              expect(result.ids).toHaveLength(100)
            },
            10_000,
          )
        }
    await checkBudget('Provider TIDAL page with links', 12_000, 2, async () => {
      const result = await listTrackBrowsePage(
        TrackQuerySchema.parse({ size: 100, filters: providerFilter('tidal') }),
      )
      expect(result.items).toHaveLength(100)
      for (const { id, links } of result.items)
        expect(links).toEqual([
          {
            provider: 'tidal',
            label: 'TIDAL',
            url: `https://tidal.com/browse/track/${id.slice('track-'.length)}`,
          },
        ])
    })
    // A first page sorted by provider resolves every track's providers, as
    // the Duration sort resolves every track's release order.
    const durationBlocks = await sharedBlocksOf(() =>
      page({ sortBy: 'durationSec', direction: 'asc' }),
    )
    process.stdout.write(
      `Provider sort page: a Duration sort reads ${durationBlocks} shared blocks\n`,
    )
    for (const direction of ['asc', 'desc'])
      await checkBudget(
        `Provider sort ${direction} page`,
        Math.ceil(durationBlocks * 1.05),
        1,
        async () => {
          const result = await page({ sortBy: 'provider', direction })
          expect(result.ids).toHaveLength(100)
        },
      )
    await pool.query(`
      insert into provider_reference (id, media_item_id, provider, reference_type, external_id, metadata)
      select 'pref-musicbrainz-' || n, 'track-' || n, 'fixture-catalog',
        'musicbrainz-recording', '10000000-0000-0000-0000-' || lpad(n::text, 12, '0'),
        '{"verified": true}'
      from generate_series(1, 2000) n
      union all
      select 'pref-conflicting-' || n, 'track-' || n, 'musicbrainz',
        'recording', '20000000-0000-0000-0000-' || lpad(n::text, 12, '0'),
        '{}'::jsonb
      from generate_series(10, 2000, 10) n;
    `)
    await pool.query('vacuum analyze provider_reference')
    await checkBudget(
      'Provider MusicBrainz page with cross-provider IDs and links',
      40_000,
      2,
      async () => {
        const result = await listTrackBrowsePage(
          TrackQuerySchema.parse({
            size: 100,
            filters: providerFilter('musicbrainz', 'required'),
          }),
        )
        expect(result.items).toHaveLength(100)
        for (const { id, links } of result.items) {
          const number = Number(id.slice('track-'.length))
          expect(number % 10).not.toBe(0)
          expect(links).toEqual([
            {
              provider: 'musicbrainz',
              label: 'MusicBrainz',
              url: `https://musicbrainz.org/recording/10000000-0000-0000-0000-${String(number).padStart(12, '0')}`,
            },
          ])
        }
      },
    )
  } finally {
    await pool.query("delete from provider_reference where id like 'pref-%'")
    await pool.query('vacuum analyze provider_reference')
  }
})
