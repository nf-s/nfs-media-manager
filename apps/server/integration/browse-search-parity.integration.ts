import { memberScope } from '@repo/schemas/catalog'
import { AlbumQuerySchema } from '@repo/schemas/media'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import {
  browseSearchCases,
  browseSearchWrites,
  createBrowseSearchCatalogue,
  type BrowseSearchCase,
} from './fixtures/browse-search-catalogue'
import {
  expectedSearchShape,
  markProbeMarker,
  searchSources as sources,
  sourceCap,
  statementSearchShape,
  type SearchShape,
  type SearchSource,
} from './fixtures/browse-search-sources'

const catalogue = createBrowseSearchCatalogue({ size: 'integration' })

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

/** The search source (`SearchSource`), set by mocking `storedBrowseSearch`. */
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

/** What the Albums `browse-page` and `browse-count` routes return for a case. */
type SearchCaseResult = {
  ids: string[]
  hasMore: boolean
  totalCount: number
  unfilteredCount: number
}
type SearchResults = Map<string, SearchCaseResult>

/**
 * Reads every case through the service entry points of the Albums
 * `browse-page` and `browse-count` routes. It knows nothing of how search is
 * implemented, so the results of two search sources compare case by case.
 */
async function runSearchCases(
  cases: readonly BrowseSearchCase[],
): Promise<SearchResults> {
  const { listAlbumBrowsePage } = await import('@/services/media')
  const { queryBrowseCounts } = await import('@/services/browse')
  const results: SearchResults = new Map()
  for (const searchCase of cases) {
    const query = AlbumQuerySchema.parse(searchCase.query)
    const page = await listAlbumBrowsePage(query)
    const counts = await queryBrowseCounts('album', query)
    results.set(searchCase.label, {
      ids: page.items.map((item) => item.id),
      hasMore: page.hasMore,
      totalCount: counts.totalCount,
      unfilteredCount: counts.unfilteredCount,
    })
  }
  return results
}

async function withSource<T>(source: SearchSource, read: () => Promise<T>) {
  searchSource.current = source
  try {
    return await read()
  } finally {
    searchSource.current = 'stored'
  }
}

/**
 * Every case read from every source, in the database's current state, with
 * the shape each source's library searches read.
 */
async function readBothSources() {
  const read = (source: SearchSource) =>
    withSource(source, () => runSearchCases(browseSearchCases))
  const shapes: Record<SearchSource, SearchShape> = {
    stored: await expectedSearchShape(catalogue.pool, 'album', 'stored'),
    uncapped: await expectedSearchShape(catalogue.pool, 'album', 'uncapped'),
    old: 'old',
  }
  process.stdout.write(
    `Album parity: ${browseSearchCases.length} cases, stored ${shapes.stored}, uncapped ${shapes.uncapped}\n`,
  )
  return {
    stored: await read('stored'),
    uncapped: await read('uncapped'),
    old: await read('old'),
    shapes,
  }
}
type BothResults = Awaited<ReturnType<typeof readBothSources>>

function resultOf(results: SearchResults, label: string) {
  const result = results.get(label)
  if (!result) throw new Error(`No result for ${label}`)
  return result
}

/** Cases whose results differ from the old search's: none may. */
function differences(results: BothResults) {
  return (['stored', 'uncapped'] as const).flatMap((source) =>
    browseSearchCases.flatMap(({ label }) => {
      const read = resultOf(results[source], label)
      const old = resultOf(results.old, label)
      return JSON.stringify(read) === JSON.stringify(old)
        ? []
        : [{ source, label, read, old }]
    }),
  )
}

const CountRowSchema = z.object({ count: z.coerce.number().int() })
const countOf = async (query: string) =>
  CountRowSchema.parse((await catalogue.pool.query(query)).rows[0]).count

const markedItems = () =>
  countOf('select count(distinct media_item_id) from browse_search_dirty')
const unmarkedLibraryAlbums = () =>
  countOf(`select count(*) from media_item m
    where m.media_type = 'album' and m.in_library
      and not exists (select 1 from browse_search_dirty d where d.media_item_id = m.id)`)

async function expectNoUnmarkedDrift() {
  const { checkBrowseSearchDrift } =
    await import('@/services/browse-search-index')
  expect(await checkBrowseSearchDrift(catalogue.database)).toMatchObject({
    unmarkedDrift: 0,
  })
}

const libraryScoped = (searchCase: BrowseSearchCase) =>
  (AlbumQuerySchema.parse(searchCase.query).libraryScope ?? 'library') ===
  'library'

/**
 * The statements one read logs through Drizzle, without the snapshot reads
 * of the database-versioned count cache.
 */
async function loggedStatements(read: () => Promise<unknown>) {
  // A committed transaction ends every cached count, so the count is read.
  await catalogue.pool.query('select txid_current()')
  catalogue.logQuery.mockClear()
  await read()
  return catalogue.logQuery.mock.calls
    .map(([query]) => query)
    .filter((query) => !query.includes('pg_current_snapshot'))
}

/** Positions a shuffled playback reads, beyond the first page of most cases. */
const positions = [0, 2, 7, 30]

/**
 * A library search counts the marks once, then reads a page, a count or
 * positions in one statement of the shape the marks choose (the per-field
 * search for the old source and above the cap); any other search reads one
 * per-field statement and no marks. Every source finds the same positions.
 */
async function expectOneStatementPerRead() {
  const { queryBrowsePageIds, queryBrowseCount, queryBrowsePositions } =
    await import('@/services/browse')
  const found = new Map<string, unknown>()
  for (const source of sources) {
    const shape = await expectedSearchShape(catalogue.pool, 'album', source)
    for (const searchCase of browseSearchCases) {
      const query = AlbumQuerySchema.parse(searchCase.query)
      const scoped = libraryScoped(searchCase)
      const reads = await withSource(source, async () => [
        await loggedStatements(() => queryBrowsePageIds('album', query)),
        await loggedStatements(() =>
          queryBrowseCount('album', { ...query, limitResults: undefined }),
        ),
        await loggedStatements(async () => {
          const read = await queryBrowsePositions('album', query, positions)
          if (source === 'stored') found.set(searchCase.label, read)
          else
            expect(read, searchCase.label).toEqual(found.get(searchCase.label))
        }),
      ])
      for (const statements of reads) {
        const label = `${source}: ${searchCase.label}`
        const probes = statements.filter((statement) =>
          statement.includes(markProbeMarker),
        )
        const searches = statements.filter(
          (statement) => !statement.includes(markProbeMarker),
        )
        expect(probes, label).toHaveLength(scoped && source !== 'old' ? 1 : 0)
        expect(searches, label).toHaveLength(1)
        const [statement = ''] = searches
        expect(statementSearchShape(statement), label).toBe(
          scoped ? shape : 'old',
        )
      }
    }
  }
}

it('labels every case once', () => {
  const labels = browseSearchCases.map(({ label }) => label)
  expect(new Set(labels).size).toBe(labels.length)
  const writtenCases = browseSearchWrites.flatMap(({ cases }) => cases)
  expect(labels).toEqual(expect.arrayContaining(writtenCases))
})

describe('straight after seeding, every library album marked', () => {
  let results: BothResults
  beforeAll(async () => {
    results = await readBothSources()
  }, 600_000)

  it('derives every library album live', async () => {
    expect(await unmarkedLibraryAlbums()).toBe(0)
    expect(await markedItems()).toBeGreaterThan(0)
    expect(results.shapes.uncapped).toBe('marked')
  })

  it('reads a page, a count and positions in one statement each', async () => {
    await expectOneStatementPerRead()
  }, 600_000)

  it('reads the same albums from every source', () => {
    expect(results.stored.size).toBe(browseSearchCases.length)
    expect(differences(results)).toEqual([])
  })
})

describe('after a rebuild, no album marked', () => {
  let results: BothResults
  beforeAll(async () => {
    const { rebuildBrowseSearchRows } =
      await import('@/services/browse-search-index')
    await rebuildBrowseSearchRows(catalogue.database)
    results = await readBothSources()
  }, 600_000)

  it('stores every library album and marks none', async () => {
    expect(await markedItems()).toBe(0)
    expect(results.shapes).toMatchObject({
      stored: 'unmarked',
      uncapped: 'unmarked',
    })
    await expectNoUnmarkedDrift()
  })

  it('reads the same albums from every source', () => {
    expect(differences(results)).toEqual([])
  })

  it('reads a page, a count and positions in one statement each', async () => {
    await expectOneStatementPerRead()
  }, 600_000)

  describe.each(sources)('%s source', (source) => {
    describe.each(browseSearchCases)('$label', (searchCase) => {
      const query = AlbumQuerySchema.parse(searchCase.query)
      const offset = (query.page - 1) * query.size
      const result = () => resultOf(results[source], searchCase.label)

      it('agrees between the page and the count', () => {
        const { ids, hasMore, totalCount } = result()
        expect(new Set(ids).size).toBe(ids.length)
        expect(ids).toHaveLength(
          Math.max(0, Math.min(query.size, totalCount - offset)),
        )
        expect(hasMore).toBe(totalCount > offset + query.size)
      })

      it('lists only albums in the scope', async () => {
        const { ids } = result()
        const library = memberScope(query)
        const { rows } = await catalogue.pool.query<{ id: string }>(
          `select m.id from media_item m join album a on a.media_item_id = m.id
          where m.id = any($1::text[]) and m.media_type = 'album'
            and ($2::boolean is null or m.in_library = $2)
            and ($3 or m.metadata->>'legacyHidden' is distinct from 'true')
            and ($4 or a.edition_of_id is null)`,
          [
            ids,
            query.libraryScope === 'all' ? null : library,
            query.includeArchived === 'true',
            query.editions === 'true',
          ],
        )
        expect(rows.map(({ id }) => id).sort()).toEqual([...ids].sort())
      })

      const { expected } = searchCase
      if (expected)
        it('matches the hand-checked albums', () => {
          const { ids, hasMore, totalCount } = result()
          const albums = expected(catalogue.counts)
          expect({ ids, totalCount, hasMore }).toEqual({
            ...albums,
            hasMore: albums.totalCount > offset + query.size,
          })
        })
    })
  })

  describe('after source writes, their albums marked', () => {
    let written: BothResults
    beforeAll(async () => {
      for (const write of browseSearchWrites)
        await catalogue.pool.query(write.sql)
      written = await readBothSources()
    }, 600_000)

    it('leaves the written albums marked and nothing else changed', async () => {
      expect(await markedItems()).toBeGreaterThan(0)
      expect(written.shapes.uncapped).toBe('marked')
      expect(await unmarkedLibraryAlbums()).toBeGreaterThan(0)
      await expectNoUnmarkedDrift()
    })

    it('reads the same albums from every source', () => {
      expect(differences(written)).toEqual([])
    })

    it.each(browseSearchWrites)(
      'shows $label in the cases it changes',
      ({ cases }) => {
        for (const label of cases)
          expect(resultOf(written.stored, label), label).not.toEqual(
            resultOf(results.stored, label),
          )
      },
    )

    it('reads a page, a count and positions in one statement each', async () => {
      await expectOneStatementPerRead()
    }, 600_000)

    describe('after draining the marks', () => {
      let drained: BothResults
      beforeAll(async () => {
        const { drainBrowseSearchMarks } =
          await import('@/services/browse-search-index')
        await drainBrowseSearchMarks(catalogue.database, {
          limit: 1000,
          budgetMs: 60_000,
        })
        drained = await readBothSources()
      }, 600_000)

      it('marks nothing', async () => {
        expect(await markedItems()).toBe(0)
        await expectNoUnmarkedDrift()
      })

      it('reads the same albums from every source, as before draining', () => {
        expect(drained.shapes.stored).toBe('unmarked')
        expect(differences(drained)).toEqual([])
        expect(drained.stored).toEqual(written.stored)
      })
    })
  })
})
