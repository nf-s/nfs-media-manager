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

/**
 * The search source. `stored` reads as the application does; `old` makes
 * `storedBrowseSearch` decline every search, so Browse reads one sub-query
 * per field (`browseTextSearchIds`), as it did before stored rows.
 */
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

const sources: readonly SearchSource[] = ['stored', 'old']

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

/** Every case read from both sources, in the database's current state. */
async function readBothSources() {
  return {
    stored: await withSource('stored', () => runSearchCases(browseSearchCases)),
    old: await withSource('old', () => runSearchCases(browseSearchCases)),
  }
}
type BothResults = Awaited<ReturnType<typeof readBothSources>>

function resultOf(results: SearchResults, label: string) {
  const result = results.get(label)
  if (!result) throw new Error(`No result for ${label}`)
  return result
}

/** Cases whose results differ between the sources: none may. */
function differences(results: BothResults) {
  return browseSearchCases.flatMap(({ label }) => {
    const stored = resultOf(results.stored, label)
    const old = resultOf(results.old, label)
    return JSON.stringify(stored) === JSON.stringify(old)
      ? []
      : [{ label, stored, old }]
  })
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

/**
 * Markers of each search in the statement text: the stored rows, and the
 * per-field sub-queries of `browseTextSearchIds` with the artist tag labels
 * a multiword search computes once.
 */
const storedMarker = 'browse_search_value'
const oldMarkers = ['searchable_values', 'browse_artist_tag_labels']

/** Positions a shuffled playback reads, beyond the first page of most cases. */
const positions = [0, 2, 7, 30]

/**
 * A library search reads stored rows in one page statement, one count
 * statement and one position statement, with none of the per-field
 * sub-queries; any other search, and every search with the stored source
 * declined, reads only those. Both sources find the same positions.
 */
async function expectOneStatementPerRead() {
  const { queryBrowsePageIds, queryBrowseCount, queryBrowsePositions } =
    await import('@/services/browse')
  const found = new Map<string, unknown>()
  for (const source of sources)
    for (const searchCase of browseSearchCases) {
      const query = AlbumQuerySchema.parse(searchCase.query)
      const stored = source === 'stored' && libraryScoped(searchCase)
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
        expect(statements, label).toHaveLength(1)
        const [statement = ''] = statements
        expect(statement.includes(storedMarker), label).toBe(stored)
        for (const marker of oldMarkers)
          if (stored) expect(statement, label).not.toContain(marker)
        if (!stored) expect(statement, label).toContain(oldMarkers[0])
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
  })

  it('reads the same albums from both sources', () => {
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
    await expectNoUnmarkedDrift()
  })

  it('reads the same albums from both sources', () => {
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
      expect(await unmarkedLibraryAlbums()).toBeGreaterThan(0)
      await expectNoUnmarkedDrift()
    })

    it('reads the same albums from both sources', () => {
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

      it('reads the same albums from both sources, as before draining', () => {
        expect(differences(drained)).toEqual([])
        expect(drained.stored).toEqual(written.stored)
      })
    })
  })
})
