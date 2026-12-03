import { AlbumQuerySchema } from '@repo/schemas/media'
import { beforeAll, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { createBrowseSearchCatalogue } from './fixtures/browse-search-catalogue'
import {
  markProbeMarker,
  sourceCap,
  statementSearchShape,
  type SearchSource,
} from './fixtures/browse-search-sources'
import { ExplainSchema } from './fixtures/track-performance'

/**
 * Album Browse search on stored rows (`browse_search_value`) against the
 * per-field search it replaces (`browseTextSearchIds`), on 1,000 owned and
 * 50,000 unowned synthetic albums: the same results, one statement per read,
 * bounded work, and a plan that reads `media_item` only for the outer query
 * and derives nothing live while no item is marked.
 */

const catalogue = createBrowseSearchCatalogue({ size: 'performance' })

vi.mock('@/lib/db', () => ({
  get db() {
    return catalogue.database
  },
}))
vi.mock('@/plugins/registry', async (importOriginal) => {
  const { browseSearchPluginFields } =
    await import('./fixtures/browse-search-catalogue')
  return {
    ...(await importOriginal<typeof import('@/plugins/registry')>()),
    listLoadedScrapePlugins: async () => [
      {
        manifest: {
          id: 'fixture-fields',
          displayName: 'Fixture fields',
          mediaTypes: ['album'],
          browseFields: browseSearchPluginFields,
        },
      },
    ],
  }
})

const searchSource = vi.hoisted((): { current: SearchSource } => ({
  current: 'stored',
}))
vi.mock('@/services/browse-search-values', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@/services/browse-search-values')>()
  return {
    ...actual,
    storedBrowseSearch: async (
      ...[database, mediaType, query, searched, cap]: Parameters<
        typeof actual.storedBrowseSearch
      >
    ) =>
      searchSource.current === 'old'
        ? undefined
        : actual.storedBrowseSearch(
            database,
            mediaType,
            query,
            searched,
            sourceCap(searchSource.current, cap),
          ),
  }
})

const PlanNodeSchema = z.object({
  'Node Type': z.string(),
  'Relation Name': z.string().optional(),
  'Index Name': z.string().optional(),
  'CTE Name': z.string().optional(),
  'Subplan Name': z.string().optional(),
  'Actual Loops': z.number(),
  Plans: z.array(z.unknown()).default([]),
})
type PlanNode = z.infer<typeof PlanNodeSchema>

function planNodes(plan: unknown): PlanNode[] {
  const node = PlanNodeSchema.parse(plan)
  return [node, ...node.Plans.flatMap(planNodes)]
}

/**
 * The live side of a marked search: the CTE of derived rows, and the
 * derivation's own CTE of marked items (`browse_search_items`).
 */
const liveSide = (nodes: readonly PlanNode[]) =>
  nodes.filter((node) =>
    ['CTE browse_search_live', 'CTE browse_search_items'].includes(
      node['Subplan Name'] ?? '',
    ),
  )

const executed = (node: PlanNode) => node['Actual Loops'] > 0
const scans = (nodes: readonly PlanNode[], relation: string) =>
  nodes.filter((node) => node['Relation Name'] === relation && executed(node))

async function withSource<T>(source: SearchSource, read: () => Promise<T>) {
  searchSource.current = source
  try {
    return await read()
  } finally {
    searchSource.current = 'stored'
  }
}

const ExplainedSchema = ExplainSchema.transform(([row]) => row['QUERY PLAN'][0])

async function explain(query: string, params: unknown[]) {
  const plan = ExplainedSchema.parse(
    (
      await catalogue.pool.query(
        `explain (analyze, buffers, timing off, format json) ${query}`,
        params,
      )
    ).rows,
  )
  return {
    query,
    nodes: planNodes(plan.Plan),
    sharedBlocks:
      plan.Plan['Shared Hit Blocks'] + plan.Plan['Shared Read Blocks'],
    tempBlocks:
      plan.Plan['Temp Read Blocks'] + plan.Plan['Temp Written Blocks'],
    ms: plan['Execution Time'],
  }
}

/**
 * Runs one read with a search source and replays its statements with
 * EXPLAIN ANALYZE: the count of marks a stored search makes first, and the
 * one search statement. The snapshot reads of the database-versioned count
 * cache are left out; a committed transaction before the read keeps the
 * count from coming from that cache.
 */
async function measure<T>(source: SearchSource, read: () => Promise<T>) {
  return withSource(source, async () => {
    await catalogue.pool.query('select txid_current()')
    catalogue.logQuery.mockClear()
    const result = await read()
    const logged = catalogue.logQuery.mock.calls.filter(
      ([query]) => !query.includes('pg_current_snapshot'),
    )
    const probes = logged.filter(([query]) => query.includes(markProbeMarker))
    const statements = logged.filter(
      ([query]) => !query.includes(markProbeMarker),
    )
    expect(probes).toHaveLength(source === 'old' ? 0 : 1)
    expect(statements).toHaveLength(1)
    const [[query, params] = ['', []]] = statements
    const [probe] = probes
    return {
      result,
      probe: probe && (await explain(...probe)),
      ...(await explain(query, params)),
    }
  })
}

async function markOwned(count: number) {
  await catalogue.pool.query('delete from browse_search_dirty')
  await catalogue.pool.query(
    `insert into browse_search_dirty (media_item_id)
    select 'owned-' || n from generate_series(1, $1::int) n`,
    [count],
  )
  await catalogue.pool.query('vacuum analyze browse_search_dirty')
}

beforeAll(async () => {
  const { rebuildBrowseSearchRows } =
    await import('@/services/browse-search-index')
  await rebuildBrowseSearchRows(catalogue.database)
  await catalogue.pool.query(
    'vacuum analyze browse_search_value, browse_search_dirty',
  )
}, 600_000)

type Budget = { page: number; count: number }
/**
 * Words matching different fields. Shared-block ceilings are about 30% above
 * the measurement, the same on PostgreSQL 17 and 18, for no marks (stored
 * rows alone) and for 200 marked owned albums (stored and live rows), page
 * then count. The per-field search measured, page and count, on 17:
 * selective 16,119 and 15,637; broad 220,356 and 219,874; two words 73,866
 * and 73,786; three words 45,881 and 45,877; on 18: 15,196 and 15,192;
 * 25,197 and 21,357; 53,921 and 53,439; 45,436 and 45,918.
 */
const cases: ReadonlyArray<{
  label: string
  q: string
  budgets: Record<0 | 200, Budget>
}> = [
  {
    // A title.
    label: 'selective word',
    q: 'quartzline',
    budgets: { 0: { page: 65, count: 55 }, 200: { page: 7_400, count: 6_800 } },
  },
  {
    // The title of every generic album.
    label: 'broad word',
    q: 'lantern',
    budgets: {
      0: { page: 10_400, count: 5_400 },
      200: { page: 7_600, count: 6_900 },
    },
  },
  {
    // An artist on every tenth album and a word of every eighth title.
    label: 'two words',
    q: 'marrow cobalt',
    budgets: {
      0: { page: 2_500, count: 2_400 },
      200: { page: 11_200, count: 10_500 },
    },
  },
  {
    // An artist, an album tag and a title.
    label: 'three words',
    q: 'sorrelwick lumenfall meridian',
    budgets: {
      0: { page: 70, count: 60 },
      200: { page: 11_000, count: 10_400 },
    },
  },
]

const runs = ([0, 200] as const).flatMap((marks) =>
  cases.map((searchCase) => ({
    marks,
    marked: marks ? `${marks} marked albums` : 'no marks',
    ...searchCase,
  })),
)

it.each(runs)(
  '$label, $marked: the same albums in one bounded statement per read',
  async ({ label, q, marks, budgets }) => {
    const { queryBrowsePageIds, queryBrowseCount } =
      await import('@/services/browse')
    await markOwned(marks)
    const query = AlbumQuerySchema.parse({ q })
    const words = q.split(' ')
    const reads: Record<'page' | 'count', () => Promise<unknown>> = {
      page: () => queryBrowsePageIds('album', query),
      count: () => queryBrowseCount('album', query),
    }
    for (const read of ['page', 'count'] as const) {
      const old = await measure('old', reads[read])
      const stored = await measure('stored', reads[read])
      const name = `${label}, ${marks} marked, ${read}`
      process.stdout.write(
        `${name}: per-field ${old.sharedBlocks} blocks ${old.ms.toFixed(1)} ms, ` +
          `${scans(old.nodes, 'media_item').length} media_item scans; ` +
          `stored ${stored.sharedBlocks}/${budgets[marks][read]} blocks ${stored.ms.toFixed(1)} ms, ` +
          `${scans(stored.nodes, 'media_item').length} media_item scans; ` +
          `count of marks ${stored.probe?.sharedBlocks} blocks\n`,
      )
      expect(stored.result, name).toEqual(old.result)
      expect(stored.tempBlocks, name).toBe(0)
      expect(stored.sharedBlocks, name).toBeLessThanOrEqual(
        budgets[marks][read],
      )
      expect(stored.probe?.sharedBlocks ?? Infinity, name).toBeLessThanOrEqual(
        maxProbeBlocks,
      )
      const sequential = stored.nodes
        .filter((node) => node['Node Type'] === 'Seq Scan' && executed(node))
        .map((node) => node['Relation Name'])
      expect(sequential, name).not.toContain('media_item')
      expect(sequential, name).not.toContain('browse_search_value')
      expect(
        stored.nodes.filter(
          (node) =>
            node['Index Name'] === 'browse_search_value_album_value_idx' &&
            executed(node),
        ).length,
        name,
      ).toBeLessThanOrEqual(words.filter((word) => word.length >= 3).length)
      const live = liveSide(stored.nodes)
      if (marks === 0) {
        // Stored rows alone: only the outer query reads media_item, and
        // nothing reads the marks or derives rows.
        expect(statementSearchShape(stored.query), name).toBe('unmarked')
        expect(scans(stored.nodes, 'media_item'), name).toHaveLength(1)
        expect(live, name).toEqual([])
      } else {
        expect(statementSearchShape(stored.query), name).toBe('marked')
        expect(live.some(executed), name).toBe(true)
        expect(sequential, name).not.toContain('media_credit')
      }
    }
  },
  120_000,
)

/** Shared blocks of the count of marks: measured 0 with no marks, 15 with 200. */
const maxProbeBlocks = 50

/**
 * Measured 21,226 shared blocks for the page and 20,744 for the count
 * without the cap (the per-field search: 235,791 on PostgreSQL 17, 34,266
 * on 18). Reading the CTE once per outer row instead read 81,748 blocks in
 * 4.3 seconds.
 */
const maxAllMarkedBlocks = 27_600

// Every library album marked, as straight after the migration: above the cap
// a search reads the per-field search. Without the cap, the derived rows of
// all of them are read once per statement, however many outer rows a broad
// first word leaves the second word to test.
it('reads the per-field search above the cap, and the derived rows once without it', async () => {
  const { queryBrowsePageIds, queryBrowseCount } =
    await import('@/services/browse')
  await catalogue.pool.query(`delete from browse_search_dirty;
    insert into browse_search_dirty (media_item_id)
    select id from media_item where media_type = 'album' and in_library`)
  await catalogue.pool.query('vacuum analyze browse_search_dirty')
  const query = AlbumQuerySchema.parse({ q: 'lantern 0042' })
  const reads: Record<'page' | 'count', () => Promise<unknown>> = {
    page: () => queryBrowsePageIds('album', query),
    count: () => queryBrowseCount('album', query),
  }
  for (const read of ['page', 'count'] as const) {
    const old = await measure('old', reads[read])
    const capped = await measure('stored', reads[read])
    const stored = await measure('uncapped', reads[read])
    const name = `every album marked, two words, ${read}`
    process.stdout.write(
      `${name}: per-field ${old.sharedBlocks} blocks ${old.ms.toFixed(1)} ms; ` +
        `count of marks ${capped.probe?.sharedBlocks} blocks; ` +
        `uncapped ${stored.sharedBlocks}/${maxAllMarkedBlocks} blocks ${stored.ms.toFixed(1)} ms\n`,
    )
    expect(capped.query, name).toBe(old.query)
    expect(capped.result, name).toEqual(old.result)
    expect(stored.result, name).toEqual(old.result)
    expect(stored.tempBlocks, name).toBe(0)
    expect(stored.sharedBlocks, name).toBeLessThanOrEqual(maxAllMarkedBlocks)
    const liveScans = stored.nodes.filter(
      (node) => node['CTE Name'] === 'browse_search_live',
    )
    expect(liveScans.length, name).toBeGreaterThan(0)
    for (const node of [...liveSide(stored.nodes), ...liveScans])
      expect(node['Actual Loops'], name).toBeLessThanOrEqual(1)
  }
}, 120_000)

it('bounds Album search reads while Track and Album source edits are pending', async () => {
  const { queryBrowsePageIds, queryBrowseCount, queryBrowseCounts } =
    await import('@/services/browse')
  await markOwned(0)
  await catalogue.pool.query(`
    insert into media_item (id, slug, media_type, title, in_library)
    select 'backlog-track-' || n, 'backlog-track-' || n, 'track',
      'Temporary fixture track', true
    from generate_series(1, 78000) n;
    delete from browse_search_dirty;
    update media_item set title = 'Backlogfresh Lantern track'
    where media_type = 'track' and id like 'backlog-track-%'
  `)
  await catalogue.pool.query('vacuum analyze media_item, browse_search_dirty')
  const query = AlbumQuerySchema.parse({
    q: 'marrow cobalt',
    sortBy: 'dateAdded',
  })
  for (const read of [
    () => queryBrowsePageIds('album', query),
    () => queryBrowseCount('album', query),
  ]) {
    const old = await measure('old', read)
    const stored = await measure('stored', read)
    expect(stored.result).toEqual(old.result)
    expect(statementSearchShape(stored.query)).toBe('unmarked')
    expect(stored.probe?.sharedBlocks ?? Infinity).toBeLessThan(8_000)
    process.stdout.write(
      `Track backlog: per-field ${old.ms.toFixed(1)} ms / ${old.sharedBlocks} blocks, ` +
        `stored ${stored.ms.toFixed(1)} ms / ${stored.sharedBlocks} blocks, ` +
        `probe ${stored.probe?.ms} ms / ${stored.probe?.sharedBlocks} blocks\n`,
    )
  }

  await catalogue.pool.query(`
    update media_item set title='Backlogfresh Lantern album'
    where id in ('owned-42','owned-43')
  `)
  const fresh = AlbumQuerySchema.parse({
    q: 'backlogfresh lantern',
    sortBy: 'dateAdded',
    size: 2,
  })
  const page = await measure('stored', () => queryBrowsePageIds('album', fresh))
  const reference = await measure('old', () =>
    queryBrowsePageIds('album', fresh),
  )
  expect(page.result).toEqual(reference.result)
  expect(new Set(page.result.ids)).toEqual(new Set(['owned-42', 'owned-43']))
  expect(page.result.hasMore).toBe(false)
  const exactCount = await queryBrowseCounts('album', fresh)
  expect(exactCount.totalCount).toBe(2)
  expect(exactCount).toEqual(
    await withSource('old', () => queryBrowseCounts('album', fresh)),
  )
  expect(statementSearchShape(page.query)).toBe('marked')
  expect(page.probe?.sharedBlocks ?? Infinity).toBeLessThan(8_000)
  expect(page.sharedBlocks).toBeLessThan(18_000)
  process.stdout.write(
    `Mixed backlog: stored ${page.ms.toFixed(1)} ms / ${page.sharedBlocks} blocks, ` +
      `probe ${page.probe?.ms} ms / ${page.probe?.sharedBlocks} blocks\n`,
  )

  await catalogue.pool.query(`
    update media_item set title = 'Backlogbulk Lantern album'
    where id in (select 'owned-' || n from generate_series(1, 800) n)
  `)
  const bulk = AlbumQuerySchema.parse({
    q: 'backlogbulk lantern',
    sortBy: 'dateAdded',
  })
  const bulkPage = await measure('stored', () =>
    queryBrowsePageIds('album', bulk),
  )
  const bulkReference = await measure('old', () =>
    queryBrowsePageIds('album', bulk),
  )
  expect(bulkPage.query).toBe(bulkReference.query)
  expect(bulkPage.result).toEqual(bulkReference.result)
  expect(bulkPage.result.hasMore).toBe(true)
  const bulkCount = await queryBrowseCounts('album', bulk)
  // Of the 800 edited Albums, 20 are editions, 16 archived, and four both.
  expect(bulkCount.totalCount).toBe(768)
  expect(bulkCount).toEqual(
    await withSource('old', () => queryBrowseCounts('album', bulk)),
  )
  expect((await queryBrowseCounts('album', fresh)).totalCount).toBe(0)
  expect(bulkPage.probe?.sharedBlocks ?? Infinity).toBeLessThan(8_000)
  process.stdout.write(
    `Bulk Album edit alongside Track backlog: per-field ${bulkPage.ms.toFixed(1)} ms / ${bulkPage.sharedBlocks} blocks, ` +
      `probe ${bulkPage.probe?.ms} ms / ${bulkPage.probe?.sharedBlocks} blocks\n`,
  )
}, 240_000)
