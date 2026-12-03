import { AlbumQuerySchema } from '@repo/schemas/media'
import { beforeAll, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { createBrowseSearchTracks } from './fixtures/browse-search-tracks'
import {
  markProbeMarker,
  sourceCap,
  statementSearchShape,
  type SearchSource,
} from './fixtures/browse-search-sources'
import { ExplainSchema } from './fixtures/track-performance'

/**
 * Browse search on stored rows (`browse_search_value`) on 40,000 owned and
 * 6,000 unowned synthetic tracks and their 4,000 library albums: the count
 * of marks each search makes first, and what marks of the other media type
 * cost.
 */

const library = createBrowseSearchTracks({ size: 'performance' })

vi.mock('@/lib/db', () => ({
  get db() {
    return library.database
  },
}))
vi.mock('@/plugins/registry', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/plugins/registry')>()),
  listLoadedScrapePlugins: async () => [],
}))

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
  'Subplan Name': z.string().optional(),
  'Actual Loops': z.number(),
  Plans: z.array(z.unknown()).default([]),
})
type PlanNode = z.infer<typeof PlanNodeSchema>

function planNodes(plan: unknown): PlanNode[] {
  const node = PlanNodeSchema.parse(plan)
  return [node, ...node.Plans.flatMap(planNodes)]
}

async function withSource<T>(source: SearchSource, read: () => Promise<T>) {
  searchSource.current = source
  try {
    return await read()
  } finally {
    searchSource.current = 'stored'
  }
}

const ExplainedSchema = ExplainSchema.transform(([row]) => row['QUERY PLAN'][0])

/** One statement replayed with EXPLAIN ANALYZE. */
async function explain(query: string, params: unknown[]) {
  const plan = ExplainedSchema.parse(
    (
      await library.pool.query(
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
 * EXPLAIN ANALYZE: the count of marks, when the search makes one, and the
 * one search statement. A committed transaction first ends every cached read.
 */
async function measure<T>(source: SearchSource, read: () => Promise<T>) {
  return withSource(source, async () => {
    await library.pool.query('select txid_current()')
    library.logQuery.mockClear()
    const result = await read()
    const logged = library.logQuery.mock.calls.filter(
      ([query]) => !query.includes('pg_current_snapshot'),
    )
    const probes = logged.filter(([query]) => query.includes(markProbeMarker))
    const statements = logged.filter(
      ([query]) => !query.includes(markProbeMarker),
    )
    expect(probes.length).toBeLessThanOrEqual(1)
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

/**
 * Marks exactly the first `count` library items of a type, with no dead
 * marks left, as after autovacuum.
 */
async function mark(mediaType: 'album' | 'track', count: number) {
  await library.pool.query(
    `delete from browse_search_dirty;
    insert into browse_search_dirty (media_item_id)
    select id from media_item where media_type = '${mediaType}' and in_library
    order by id limit ${count}`,
  )
  await library.pool.query('vacuum analyze browse_search_dirty')
}

beforeAll(async () => {
  const { rebuildBrowseSearchRows } =
    await import('@/services/browse-search-index')
  await rebuildBrowseSearchRows(library.database)
  await library.pool.query(
    'vacuum analyze browse_search_value, browse_search_dirty',
  )
}, 600_000)

const { owned } = library.counts
const albumQuery = AlbumQuerySchema.parse({ q: 'shelf 0042' })
const searches: Record<
  'album',
  Record<'page' | 'count', () => Promise<unknown>>
> = {
  album: {
    page: () =>
      import('@/services/browse').then((browse) =>
        browse.queryBrowsePageIds('album', albumQuery),
      ),
    count: () =>
      import('@/services/browse').then((browse) =>
        browse.queryBrowseCount('album', albumQuery),
      ),
  },
}

/**
 * Shared blocks of the count of marks. With no mark it reads the empty marks
 * table; marks of the other type are read and skipped through a hash join.
 * Measured: none with no marks; an Albums search 111 with 5,000 track marks
 * and 366 with all 40,000.
 */
const maxProbeBlocks = { none: 10, perThousandForeignMarks: 300 }

it.each([
  { searched: 'album', marked: 'track', marks: [0, 5_000, owned] },
] as const)(
  'counts $searched marks once per search, skipping $marked marks',
  async ({ searched, marked, marks }) => {
    for (const count of marks) {
      await mark(marked, count)
      const { probe } = await measure('stored', searches[searched].page)
      const name = `${searched} search, ${count} ${marked} marks`
      process.stdout.write(
        `count of marks, ${name}: ${probe?.sharedBlocks} blocks ${probe?.ms.toFixed(1)} ms\n`,
      )
      expect(probe, name).toBeDefined()
      expect(probe?.sharedBlocks ?? Infinity, name).toBeLessThanOrEqual(
        maxProbeBlocks.none +
          (maxProbeBlocks.perThousandForeignMarks * count) / 1000,
      )
    }
  },
  120_000,
)

/**
 * Shared blocks a search may add per thousand marks of the other media type,
 * which its count of marks reads and skips. Measured, page and count alike:
 * an Albums search added 111 with 5,000 track marks and 366 with all 40,000.
 */
const maxBlocksPerThousandForeignMarks = 300

// While one type's marks are pending, as when the migration marks every
// library track, a search of the other type reads stored rows alone.
it.each([
  { searched: 'album', marked: 'track', marks: [5_000, owned] },
] as const)(
  'reads $searched stored rows alone while only $marked items are marked',
  async ({ searched, marked, marks }) => {
    for (const read of ['page', 'count'] as const) {
      await mark(marked, 0)
      const unmarked = await measure('stored', searches[searched][read])
      for (const count of marks) {
        await mark(marked, count)
        const stored = await measure('stored', searches[searched][read])
        const name = `${searched} ${read}, ${count} ${marked} marks`
        const total = (run: typeof stored) =>
          run.sharedBlocks + (run.probe?.sharedBlocks ?? 0)
        process.stdout.write(
          `${name}: ${total(stored)} blocks with the count of marks ${stored.ms.toFixed(1)} ms, ` +
            `${total(unmarked)} with no marks\n`,
        )
        expect(stored.result, name).toEqual(unmarked.result)
        expect(statementSearchShape(stored.query), name).toBe('unmarked')
        expect(total(stored) - total(unmarked), name).toBeLessThan(
          (maxBlocksPerThousandForeignMarks * count) / 1000,
        )
      }
    }
  },
  300_000,
)
