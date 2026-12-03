import { AlbumQuerySchema } from '@repo/schemas/media'
import { beforeAll, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { createBrowseSearchCatalogue } from './fixtures/browse-search-catalogue'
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

/** `old` makes `storedBrowseSearch` decline, so Browse reads `browseTextSearchIds`. */
type SearchSource = 'stored' | 'old'
const searchSource = vi.hoisted((): { current: SearchSource } => ({
  current: 'stored',
}))
vi.mock('@/services/browse-search-values', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@/services/browse-search-values')>()
  return {
    ...actual,
    storedBrowseSearch: (
      ...args: Parameters<typeof actual.storedBrowseSearch>
    ) =>
      searchSource.current === 'stored'
        ? actual.storedBrowseSearch(...args)
        : undefined,
  }
})

const PlanNodeSchema = z.object({
  'Node Type': z.string(),
  'Relation Name': z.string().optional(),
  'Index Name': z.string().optional(),
  'Subplan Name': z.string().optional(),
  'CTE Name': z.string().optional(),
  'One-Time Filter': z.string().optional(),
  'Parent Relationship': z.string().optional(),
  'Actual Loops': z.number(),
  Plans: z.array(z.unknown()).default([]),
})
type PlanNode = z.infer<typeof PlanNodeSchema>

function planNodes(plan: unknown): PlanNode[] {
  const node = PlanNodeSchema.parse(plan)
  return [node, ...node.Plans.flatMap(planNodes)]
}

/**
 * The live side of a stored-row search: the CTE of derived rows when the
 * statement shares it between words, and the derivation's own CTE of marked
 * items (`browse_search_items`), which a single word reads directly.
 */
const liveSide = (nodes: readonly PlanNode[]) =>
  nodes.filter((node) =>
    ['CTE browse_search_live', 'CTE browse_search_items'].includes(
      node['Subplan Name'] ?? '',
    ),
  )
/** The nodes below `node`. */
const descendants = (node: PlanNode) => node.Plans.flatMap(planNodes)

/**
 * The reader's tests of whether any mark exists, one per word: a one-time
 * filter on exactly one InitPlan, and that InitPlan a scan of
 * `browse_search_dirty`. One-time filters of the derivation test other
 * InitPlans and are left out, however many it has.
 */
function markGates(nodes: readonly PlanNode[]) {
  const markScans = new Set(
    nodes.flatMap((node) =>
      node['Parent Relationship'] === 'InitPlan' &&
      node['Relation Name'] === 'browse_search_dirty' &&
      node['Subplan Name']
        ? [node['Subplan Name']]
        : [],
    ),
  )
  return nodes.flatMap((node) => {
    const initPlan = /^\((InitPlan \d+)\)\.col1$/.exec(
      node['One-Time Filter'] ?? '',
    )?.[1]
    return initPlan && markScans.has(initPlan) ? [{ node, initPlan }] : []
  })
}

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

/**
 * Runs one read with a search source and replays its statement with
 * EXPLAIN ANALYZE. The snapshot reads of the database-versioned count cache
 * are left out; a committed transaction before the read keeps the count
 * from coming from that cache.
 */
async function measure<T>(source: SearchSource, read: () => Promise<T>) {
  return withSource(source, async () => {
    await catalogue.pool.query('select txid_current()')
    catalogue.logQuery.mockClear()
    const result = await read()
    const statements = catalogue.logQuery.mock.calls.filter(
      ([query]) => !query.includes('pg_current_snapshot'),
    )
    expect(statements).toHaveLength(1)
    const [[query, params] = ['', []]] = statements
    const explain = ExplainSchema.parse(
      (
        await catalogue.pool.query(
          `explain (analyze, buffers, timing off, format json) ${query}`,
          params,
        )
      ).rows,
    )[0]['QUERY PLAN'][0]
    return {
      result,
      nodes: planNodes(explain.Plan),
      sharedBlocks:
        explain.Plan['Shared Hit Blocks'] + explain.Plan['Shared Read Blocks'],
      tempBlocks:
        explain.Plan['Temp Read Blocks'] + explain.Plan['Temp Written Blocks'],
      ms: explain['Execution Time'],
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
  await catalogue.pool.query('analyze browse_search_dirty')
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
 * this machine's measurement, for 0 marks and for 200 marked owned albums,
 * page then count. The per-field search measured, page and count:
 * selective 16,119 and 15,637; broad 220,356 and 219,874; two words 73,866
 * and 73,786; three words 45,881 and 45,877.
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
    budgets: { 0: { page: 65, count: 55 }, 200: { page: 6_000, count: 6_000 } },
  },
  {
    // The title of every generic album.
    label: 'broad word',
    q: 'lantern',
    budgets: {
      0: { page: 15_500, count: 10_500 },
      200: { page: 21_500, count: 16_500 },
    },
  },
  {
    // An artist on every tenth album and a word of every eighth title.
    label: 'two words',
    q: 'marrow cobalt',
    budgets: {
      0: { page: 950, count: 850 },
      200: { page: 11_300, count: 11_200 },
    },
  },
  {
    // An artist, an album tag and a title.
    label: 'three words',
    q: 'sorrelwick lumenfall meridian',
    budgets: {
      0: { page: 120, count: 110 },
      200: { page: 10_500, count: 10_500 },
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
          `${scans(stored.nodes, 'media_item').length} media_item scans\n`,
      )
      expect(stored.result, name).toEqual(old.result)
      expect(stored.tempBlocks, name).toBe(0)
      expect(stored.sharedBlocks, name).toBeLessThanOrEqual(
        budgets[marks][read],
      )

      const sequential = stored.nodes
        .filter((node) => node['Node Type'] === 'Seq Scan' && executed(node))
        .map((node) => node['Relation Name'])
      expect(sequential, name).not.toContain('media_item')
      expect(
        stored.nodes.filter(
          (node) =>
            node['Index Name'] === 'browse_search_value_album_value_idx' &&
            executed(node),
        ),
        name,
      ).toHaveLength(words.filter((word) => word.length >= 3).length)
      const live = liveSide(stored.nodes)
      expect(live.length, name).toBeGreaterThan(0)
      // A word whose set an earlier word's empty match leaves unread is
      // never tested.
      const gates = markGates(stored.nodes)
      expect(gates.length, name).toBe(words.length)
      expect(
        gates.some(({ node }) => executed(node)),
        name,
      ).toBe(true)
      if (marks === 0) {
        // Only the outer query reads media_item, and nothing is derived:
        // nothing below a gate but its own test, and nothing of the CTEs.
        expect(scans(stored.nodes, 'media_item'), name).toHaveLength(1)
        const guarded = [
          ...gates.flatMap(({ node, initPlan }) =>
            descendants(node).filter(
              (child) => child['Subplan Name'] !== initPlan,
            ),
          ),
          ...live.flatMap((node) => [node, ...descendants(node)]),
        ]
        expect(guarded.filter(executed), name).toEqual([])
      } else {
        expect(live.some(executed), name).toBe(true)
        expect(sequential, name).not.toContain('media_credit')
      }
    }
  },
  120_000,
)

/**
 * Measured 25,199 shared blocks for the page and 25,139 for the count (the
 * per-field search: 235,787). Reading the CTE once per outer row instead
 * read 81,748 blocks in 4.3 seconds.
 */
const maxAllMarkedBlocks = 33_000

// Every library album marked, as straight after the migration: the derived
// rows of all of them are read once per statement, however many outer rows
// a broad first word leaves the second word to test.
it('reads the derived rows once with every library album marked', async () => {
  const { queryBrowsePageIds, queryBrowseCount } =
    await import('@/services/browse')
  await catalogue.pool.query(`delete from browse_search_dirty;
    insert into browse_search_dirty (media_item_id)
    select id from media_item where media_type = 'album' and in_library;
    analyze browse_search_dirty`)
  const query = AlbumQuerySchema.parse({ q: 'lantern 0042' })
  const reads: Record<'page' | 'count', () => Promise<unknown>> = {
    page: () => queryBrowsePageIds('album', query),
    count: () => queryBrowseCount('album', query),
  }
  for (const read of ['page', 'count'] as const) {
    const old = await measure('old', reads[read])
    const stored = await measure('stored', reads[read])
    const name = `every album marked, two words, ${read}`
    process.stdout.write(
      `${name}: per-field ${old.sharedBlocks} blocks ${old.ms.toFixed(1)} ms; ` +
        `stored ${stored.sharedBlocks}/${maxAllMarkedBlocks} blocks ${stored.ms.toFixed(1)} ms\n`,
    )
    expect(stored.result, name).toEqual(old.result)
    expect(stored.tempBlocks, name).toBe(0)
    expect(stored.sharedBlocks, name).toBeLessThanOrEqual(maxAllMarkedBlocks)
    const liveScans = stored.nodes.filter(
      (node) => node['CTE Name'] === 'browse_search_live',
    )
    expect(liveScans, name).toHaveLength(2)
    for (const node of [...liveSide(stored.nodes), ...liveScans])
      expect(node['Actual Loops'], name).toBeLessThanOrEqual(1)
  }
}, 120_000)
