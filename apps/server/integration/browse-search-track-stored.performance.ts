import '@hono/zod-openapi'
import { AlbumQuerySchema } from '@repo/schemas/media'
import { PaginatedDataSchema } from '@repo/schemas/common'
import {
  TrackListItemSchema,
  TrackQuerySchema,
  trackSourceLabels,
  trackSpotifyMatchLabels,
} from '@repo/schemas/tracks'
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
 * of marks each search makes first, what marks of the other media type cost,
 * and Tracks search against the per-field search it replaces
 * (`browseTextSearchIds`): the same results, bounded work and no per-field
 * sub-query.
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
vi.mock('@/lib/auth', () => ({
  auth: {
    api: {
      async getSession({ headers }: { headers: Headers }) {
        if (!headers.has('cookie')) return null
        return {
          user: { id: 'fixture-owner', email: 'owner@example.test' },
          session: { userId: 'fixture-owner' },
        }
      },
    },
  },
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
const executed = (node: PlanNode) => node['Actual Loops'] > 0
const scans = (nodes: readonly PlanNode[], relation: string) =>
  nodes.filter((node) => node['Relation Name'] === relation && executed(node))
const sequentialScans = (nodes: readonly PlanNode[]) =>
  nodes.flatMap((node) =>
    node['Node Type'] === 'Seq Scan' && executed(node) && node['Relation Name']
      ? [node['Relation Name']]
      : [],
  )
const indexScans = (nodes: readonly PlanNode[], index: string) =>
  nodes.filter((node) => node['Index Name'] === index && executed(node))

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
      ([query]) =>
        !query.includes('pg_current_snapshot') &&
        !query.includes('with current_order as'),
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
const trackQuery = TrackQuerySchema.parse({ q: 'cobalt omnivox' })
const searches: Record<
  'album' | 'track',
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
  track: {
    page: () =>
      import('@/services/browse').then((browse) =>
        browse.queryBrowsePageIds('track', trackQuery),
      ),
    count: () =>
      import('@/services/browse').then((browse) =>
        browse.queryBrowseCount('track', trackQuery),
      ),
  },
}

/**
 * Shared blocks of the count of marks. With no mark it reads the empty marks
 * table; marks of the other type are read and skipped through a hash join.
 * Measured: none with no marks; an Albums search 111 with 5,000 track marks
 * and 366 with all 40,000; a Tracks search 856 with all 4,000 album marks.
 */
const maxProbeBlocks = { none: 10, perThousandForeignMarks: 300 }

it.each([
  { searched: 'album', marked: 'track', marks: [0, 5_000, owned] },
  { searched: 'track', marked: 'album', marks: [0, owned / 10] },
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
 * an Albums search added 111 with 5,000 track marks and 366 with all 40,000;
 * a Tracks search added 856 with all 4,000 album marks.
 */
const maxBlocksPerThousandForeignMarks = 300

// While one type's marks are pending, as when the migration marks every
// library track, a search of the other type reads stored rows alone.
it.each([
  { searched: 'album', marked: 'track', marks: [5_000, owned] },
  { searched: 'track', marked: 'album', marks: [owned / 10] },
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

type Read = 'page' | 'count'
type Budget = Record<Read, number>
/**
 * Words matching different fields, and a grouped search. Shared-block
 * ceilings are about 30% above the measurement, the same on PostgreSQL 17
 * and 18, for no marks (stored rows alone) and for 200 marked library tracks
 * (stored and live rows). The per-field search measured, page and count:
 * selective 242,265 and 21,503; broad 17,519 and 162,770; two words 89,662
 * and 90,324; three words 91,033 and 91,905; grouped 61,603 and 57,962. A
 * marked broad page reads more than the per-field search, between 52,244
 * and 73,446 blocks from run to run: the stored and live matches are tested
 * for each track in Added order.
 */
const cases: ReadonlyArray<{
  label: string
  q: string
  grouped?: boolean
  budgets: Record<0 | 200, Budget>
}> = [
  {
    // A title.
    label: 'selective word',
    q: 'quartzline',
    budgets: {
      0: { page: 60, count: 11_100 },
      200: { page: 18_300, count: 6_400 },
    },
  },
  {
    // The title of every generic track.
    label: 'broad word',
    q: 'tune',
    budgets: {
      0: { page: 2_100, count: 16_500 },
      200: { page: 95_000, count: 19_900 },
    },
  },
  {
    // A title word of every eighth track and an artist of every third.
    label: 'two words',
    q: 'cobalt omnivox',
    budgets: {
      0: { page: 24_000, count: 48_000 },
      200: { page: 37_100, count: 33_900 },
    },
  },
  {
    // A title word, an artist and a stored album name.
    label: 'three words',
    q: 'ember omnivox pressing',
    budgets: {
      0: { page: 28_000, count: 72_400 },
      200: { page: 41_100, count: 38_200 },
    },
  },
  {
    label: 'grouped word',
    q: 'cobalt',
    grouped: true,
    budgets: {
      0: { page: 61_300, count: 56_600 },
      200: { page: 48_800, count: 44_100 },
    },
  },
]

/**
 * The outer query's own reads of `media_item` (the track, its album and the
 * redundant Last.fm test), however many words.
 */
const maxMediaItemScans = { ungrouped: 4, grouped: 9 }

const runs = ([0, 200] as const).flatMap((marks) =>
  cases.flatMap((searchCase) =>
    (['page', 'count'] as const).map((read) => ({
      marks,
      read,
      marked: marks ? `${marks} marked tracks` : 'no marks',
      ...searchCase,
    })),
  ),
)

it.each(runs)(
  '$label $read, $marked: the same tracks in one bounded statement',
  async ({ label, q, grouped, marks, read, budgets }) => {
    const { queryBrowsePageIds, queryBrowseCount } =
      await import('@/services/browse')
    await mark('track', marks)
    const query = TrackQuerySchema.parse({
      q,
      ...(grouped ? { groupRecordings: 'true' } : {}),
    })
    const words = q.split(' ')
    const run: () => Promise<unknown> =
      read === 'page'
        ? () => queryBrowsePageIds('track', query)
        : () => queryBrowseCount('track', query)
    const old = await measure('old', run)
    const stored = await measure('stored', run)
    const name = `${label}, ${marks} marked, ${read}`
    process.stdout.write(
      `${name}: per-field ${old.sharedBlocks} blocks ${old.ms.toFixed(1)} ms, ` +
        `${scans(old.nodes, 'media_item').length} media_item scans; ` +
        `stored ${stored.sharedBlocks}/${budgets[marks][read]} blocks ${stored.ms.toFixed(1)} ms, ` +
        `${scans(stored.nodes, 'media_item').length} media_item scans; ` +
        `sequential scans: ${sequentialScans(stored.nodes).join(', ')}\n`,
    )
    expect(stored.result, name).toEqual(old.result)
    expect(stored.tempBlocks, name).toBe(0)
    expect(stored.sharedBlocks, name).toBeLessThanOrEqual(budgets[marks][read])
    // At most one trigram lookup per word, no per-field sub-query and, with no marks,
    // no read of the marks or the live rows.
    expect(statementSearchShape(stored.query), name).toBe(
      marks ? 'marked' : 'unmarked',
    )
    expect(sequentialScans(stored.nodes), name).not.toContain(
      'browse_search_value',
    )
    expect(
      indexScans(stored.nodes, 'browse_search_value_track_value_idx').length,
      name,
    ).toBeLessThanOrEqual(words.length)
    if (marks === 0) {
      // Stored rows alone read less than the per-field search in every case.
      expect(stored.sharedBlocks, name).toBeLessThan(old.sharedBlocks)
      expect(
        scans(stored.nodes, 'media_item').length,
        name,
      ).toBeLessThanOrEqual(
        maxMediaItemScans[grouped ? 'grouped' : 'ungrouped'],
      )
    }
  },
  120_000,
)

// Above the cap a search reads the per-field search, so a bulk write never
// makes it slower than before stored rows.
it('reads the per-field search with more marks than the cap', async () => {
  const { browseSearchMarkCap } =
    await import('@/services/browse-search-values')
  await mark('track', browseSearchMarkCap + 1)
  const stored = await measure('stored', searches.track.page)
  const old = await measure('old', searches.track.page)
  expect(statementSearchShape(stored.query)).toBe('old')
  expect(stored.query).toBe(old.query)
  expect(stored.result).toEqual(old.result)
}, 120_000)

const ExactTrackPageSchema = z.object({
  data: PaginatedDataSchema(TrackListItemSchema),
})

async function requestTrackList(params: Record<string, string>) {
  const { default: app } = await import('@/app')
  return app.request(`/api/v1/tracks?${new URLSearchParams(params)}`, {
    headers: { cookie: 'session=fixture' },
  })
}

it('keeps the merge picker count bounded and breaks title ties across pages', async () => {
  await mark('track', 0)
  await library.pool.query(`update media_item set title = 'Spindrift Pair'
    where id in ('case-match-import', 'case-match-search')`)
  const { drainBrowseSearchMarks } =
    await import('@/services/browse-search-index')
  await drainBrowseSearchMarks(library.database, { limit: 2, budgetMs: 5_000 })
  const input = {
    q: 'spindrift',
    sortBy: 'title',
    direction: 'asc',
    size: '1',
    filters: JSON.stringify(
      [
        trackSpotifyMatchLabels['spotify-import'],
        trackSpotifyMatchLabels['spotify-search'],
      ].map((value) => ({
        field: 'spotifyMatch',
        value,
        mode: 'any',
      })),
    ),
  }
  const { queryBrowseCounts } = await import('@/services/browse')
  await requestTrackList({ ...input, q: 'warmfixture' })
  library.logQuery.mockClear()
  for (const [index, ids] of [
    ['case-match-import'],
    ['case-match-search'],
    [],
  ].entries()) {
    const page = index + 1
    const response = await requestTrackList({ ...input, page: String(page) })
    expect(response.status).toBe(200)
    const { data } = ExactTrackPageSchema.parse(await response.json())
    expect(data.items.map(({ id }) => id)).toEqual(ids)
    expect(data).toMatchObject({ page, size: 1, totalCount: 2, pageCount: 2 })
  }
  const count = library.logQuery.mock.calls.find(([query]) =>
    query.includes('select count(*)::int from "media_item"'),
  )
  expect(count).toBeDefined()
  if (!count) throw new Error('Missing merge picker count statement')
  const budget = await explain(...count)
  expect(budget.sharedBlocks).toBeLessThan(2_000)
  expect(budget.tempBlocks).toBe(0)
  expect(
    (await queryBrowseCounts('track', TrackQuerySchema.parse(input)))
      .totalCount,
  ).toBe(2)
  const capped = await requestTrackList({
    ...input,
    limitResults: '1',
    page: '2',
  })
  expect(ExactTrackPageSchema.parse(await capped.json()).data).toMatchObject({
    items: [],
    totalCount: 1,
    pageCount: 1,
  })

  const correction = {
    q: 'echoplace',
    filters: JSON.stringify(
      Object.values(trackSourceLabels).map((value) => ({
        field: 'source',
        value,
        mode: 'any',
      })),
    ),
  }
  const correctionCases: { params: Record<string, string>; ids: string[] }[] = [
    { params: { q: correction.q }, ids: [] },
    { params: correction, ids: ['case-redundant'] },
  ]
  for (const { params, ids } of correctionCases) {
    const response = await requestTrackList(params)
    const { data } = ExactTrackPageSchema.parse(await response.json())
    expect(data.items.map(({ id }) => id)).toEqual(ids)
    expect(data.totalCount).toBe(ids.length)
  }

  library.logQuery.mockClear()
  library.logQuery.mockImplementation((statement) => {
    if (statement.includes('select count(*)::int from "media_item"'))
      throw new Error('Fixture count failure')
  })
  try {
    const failed = await requestTrackList({ ...input, q: 'halcyon' })
    expect(failed.status).toBe(500)
    expect(
      library.logQuery.mock.calls.some(([statement]) =>
        statement.includes('as artist_credits'),
      ),
    ).toBe(false)
  } finally {
    library.logQuery.mockImplementation(() => {})
  }
})

it('uses a current published recording membership for grouped exact totals', async () => {
  const { queryBrowseCounts, refreshRecordingBrowseOrderForMaintenance } =
    await import('@/services/browse')
  const { listTracks } = await import('@/services/tracks')
  const query = TrackQuerySchema.parse({ q: 'tune', groupRecordings: 'true' })
  const live = await listTracks(query)
  await library.pool
    .query(`insert into recording_browse_order_state (singleton, builder, retry_after)
    values (true, 'fixture', statement_timestamp() - interval '1 second')
    on conflict (singleton) do update set retry_after = excluded.retry_after`)
  expect(await refreshRecordingBrowseOrderForMaintenance()).toBe(true)
  await library.pool.query(
    'vacuum analyze recording_browse_order, recording_browse_order_member',
  )
  library.logQuery.mockClear()
  expect(await listTracks(query)).toEqual(live)
  await library.pool.query('select txid_current()')
  expect((await queryBrowseCounts('track', query)).totalCount).toBe(
    live.totalCount,
  )
  const published = library.logQuery.mock.calls.filter(([statement]) =>
    statement.includes('count(distinct coalesce(recording_id, id))'),
  )
  expect(published).toHaveLength(2)
  for (const statement of published) {
    const work = await explain(...statement)
    expect(work.sharedBlocks).toBeLessThan(65_000)
    expect(work.tempBlocks).toBe(0)
  }
  expect(
    library.logQuery.mock.calls.some(([statement]) =>
      statement.includes('select count(*) from recording_matches'),
    ),
  ).toBe(false)
  await library.pool.query(
    'insert into recording_browse_order_dirty values (txid_current()) on conflict do nothing',
  )
  expect(await listTracks(query)).toEqual(live)
})
