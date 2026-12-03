import { trackBrowseFields } from '@repo/schemas/browse'
import { memberScope } from '@repo/schemas/catalog'
import { ArtistTrackQuerySchema } from '@repo/schemas/creators'
import {
  TrackPositionsQuerySchema,
  TrackQuerySchema,
} from '@repo/schemas/tracks'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import {
  browseSearchTrackCases,
  browseSearchTrackWrites,
  createBrowseSearchTracks,
  type BrowseSearchTrackCase,
} from './fixtures/browse-search-tracks'
import {
  expectedSearchShape,
  markProbeMarker,
  searchSources as sources,
  sourceCap,
  type SearchShape,
  type SearchSource,
} from './fixtures/browse-search-sources'

const library = createBrowseSearchTracks({ size: 'integration' })

vi.mock('@/lib/db', () => ({
  get db() {
    return library.database
  },
}))
vi.mock('@/plugins/registry', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/plugins/registry')>()),
  listLoadedScrapePlugins: async () => [],
}))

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

/** Positions a shuffled playback reads, beyond the first page of most cases. */
const positions = [0, 2, 7, 30]

/** What the Tracks routes return for a case. */
type SearchCaseResult = {
  ids: string[]
  /** The matching versions of each grouped row, null for a single track. */
  versions: Array<number | null>
  hasMore: boolean
  totalCount: number
  /** The count without the search and filters; null for an artist's Tracks. */
  unfilteredCount: number | null
  /** The tracks at `positions`; null unless the case reads them. */
  positions: Array<{ position: number; id: string }> | null
}
type SearchResults = Map<string, SearchCaseResult>

/**
 * Reads a case through the service entry points of its routes. It knows
 * nothing of how search is implemented, so the results of two search sources
 * compare case by case.
 */
async function readCase(
  searchCase: BrowseSearchTrackCase,
): Promise<SearchCaseResult> {
  const { listTrackBrowsePage, listTracksAtPositions } =
    await import('@/services/tracks')
  const { queryBrowseCounts } = await import('@/services/browse')
  if (searchCase.read === 'artist') {
    const { listArtistTracks } = await import('@/services/creators')
    const { creatorId, ...query } = searchCase.query
    if (!creatorId) throw new Error(`${searchCase.label} names no artist`)
    const page = await listArtistTracks(
      creatorId,
      ArtistTrackQuerySchema.parse(query),
    )
    return {
      ids: page.items.map((item) => item.id),
      versions: page.items.map(() => null),
      hasMore: page.page < page.pageCount,
      totalCount: page.totalCount,
      unfilteredCount: null,
      positions: null,
    }
  }
  const query = TrackQuerySchema.parse(searchCase.query)
  const page = await listTrackBrowsePage(query)
  const counts = await queryBrowseCounts('track', query)
  const read =
    searchCase.read === 'positions'
      ? await listTracksAtPositions(
          TrackPositionsQuerySchema.parse({
            ...searchCase.query,
            positions: positions.join(','),
          }),
        )
      : undefined
  return {
    ids: page.items.map((item) => item.id),
    versions: page.items.map(
      (item) => item.recordingGroup?.versionCount ?? null,
    ),
    hasMore: page.hasMore,
    totalCount: counts.totalCount,
    unfilteredCount: counts.unfilteredCount,
    positions:
      read?.items.map(({ position, item }) => ({ position, id: item.id })) ??
      null,
  }
}

async function runSearchCases(): Promise<SearchResults> {
  const results: SearchResults = new Map()
  for (const searchCase of browseSearchTrackCases)
    results.set(searchCase.label, await readCase(searchCase))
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
  const shapes: Record<SearchSource, SearchShape> = {
    stored: await searchShape('stored'),
    uncapped: await searchShape('uncapped'),
    old: 'old',
  }
  process.stdout.write(
    `Track parity: ${browseSearchTrackCases.length} cases, stored ${shapes.stored}, uncapped ${shapes.uncapped}\n`,
  )
  return {
    stored: await withSource('stored', runSearchCases),
    uncapped: await withSource('uncapped', runSearchCases),
    old: await withSource('old', runSearchCases),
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
    browseSearchTrackCases.flatMap(({ label }) => {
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
  CountRowSchema.parse((await library.pool.query(query)).rows[0]).count

const markedItems = () =>
  countOf('select count(distinct media_item_id) from browse_search_dirty')
const unmarkedLibraryItems = (mediaType: 'album' | 'track') =>
  countOf(`select count(*) from media_item m
    where m.media_type = '${mediaType}' and m.in_library
      and not exists (select 1 from browse_search_dirty d where d.media_item_id = m.id)`)
const libraryTracks = () =>
  countOf(
    `select count(*) from media_item where media_type = 'track' and in_library`,
  )
const storedTrackRows = () =>
  countOf(`select count(*) from browse_search_value where media_type = 'track'`)

/** Whether library tracks have stored rows and marks (a covered media type). */
async function tracksRendered() {
  const { BrowseSearchMediaTypeSchema } =
    await import('@/services/browse-search-values')
  return BrowseSearchMediaTypeSchema.safeParse('track').success
}

/** Whether a library Tracks search reads the stored rows, however marked. */
async function tracksReadStoredRows() {
  const { storedBrowseSearch } = await import('@/services/browse-search-values')
  const { browseTextSearchFields } = await import('@/services/browse')
  return (
    (await storedBrowseSearch(
      library.database,
      'track',
      {},
      browseTextSearchFields('track', trackBrowseFields),
      Number.MAX_SAFE_INTEGER,
    )) !== undefined
  )
}

/** The shape a source's library Tracks searches read now. */
async function searchShape(source: SearchSource): Promise<SearchShape> {
  return (await tracksReadStoredRows())
    ? expectedSearchShape(library.pool, 'track', source)
    : 'old'
}

async function expectNoUnmarkedDrift() {
  const { checkBrowseSearchDrift } =
    await import('@/services/browse-search-index')
  expect(await checkBrowseSearchDrift(library.database)).toMatchObject({
    unmarkedDrift: 0,
  })
}

const libraryScoped = (searchCase: BrowseSearchTrackCase) =>
  (searchCase.query.libraryScope ?? 'library') === 'library'

/** The statements one read logs through Drizzle, with cached counts ended. */
async function loggedStatements(read: () => Promise<unknown>) {
  // A committed transaction ends every cached read, so each is read again.
  await library.pool.query('select txid_current()')
  library.logQuery.mockClear()
  await read()
  return library.logQuery.mock.calls.map(([query]) => query)
}

/**
 * Markers of each search in the statement text: the stored rows, the live
 * rows of marked items, the marks, and the per-field sub-queries of
 * `browseTextSearchIds` with the artist tag labels a multiword search
 * computes once.
 */
const storedMarker = 'browse_search_value'
const liveMarker = 'browse_search_live'
const marksMarker = 'browse_search_dirty'
const fieldQueryMarker = 'searchable_values'
const sharedLabelsMarker = 'browse_artist_tag_labels'

/**
 * Once library Tracks searches read stored rows, every read of a library
 * case counts the marks and reads the shape they choose: stored rows alone
 * with no marks, stored and live rows up to the cap, the per-field search
 * above it. Until then, and for the old source and other scopes, the reads
 * count no marks and use only the per-field sub-queries.
 */
async function expectSearchStatements() {
  const readsStored = await tracksReadStoredRows()
  for (const source of sources) {
    const shape = await searchShape(source)
    for (const searchCase of browseSearchTrackCases) {
      const logged = await withSource(source, () =>
        loggedStatements(() => readCase(searchCase)),
      )
      const statements = logged.filter(
        (statement) => !statement.includes(markProbeMarker),
      )
      const label = `${source}: ${searchCase.label}`
      const scoped = libraryScoped(searchCase)
      const expected = scoped ? shape : 'old'
      const marked = (marker: string) =>
        statements.some((statement) => statement.includes(marker))
      expect(logged.length > statements.length, label).toBe(
        readsStored && scoped && source !== 'old',
      )
      expect(marked(fieldQueryMarker), label).toBe(expected === 'old')
      expect(marked(storedMarker), label).toBe(expected !== 'old')
      expect(marked(liveMarker), label).toBe(expected === 'marked')
      if (expected === 'unmarked')
        expect(marked(marksMarker), label).toBe(false)
      if (expected !== 'old')
        expect(marked(sharedLabelsMarker), label).toBe(false)
    }
  }
}

it('labels every case once', () => {
  const labels = browseSearchTrackCases.map(({ label }) => label)
  expect(new Set(labels).size).toBe(labels.length)
  const writtenCases = browseSearchTrackWrites.flatMap(({ cases }) => cases)
  expect(labels).toEqual(expect.arrayContaining(writtenCases))
})

describe('straight after seeding, every library item marked', () => {
  let results: BothResults
  beforeAll(async () => {
    results = await readBothSources()
  }, 600_000)

  it('reads a shape of every source', async () => {
    await expectSearchStatements()
  }, 600_000)

  it('derives every library album and covered track live', async () => {
    expect(await unmarkedLibraryItems('album')).toBe(0)
    expect(await unmarkedLibraryItems('track')).toBe(
      (await tracksRendered()) ? 0 : await libraryTracks(),
    )
    expect(results.shapes.uncapped).toBe(
      (await tracksReadStoredRows()) ? 'marked' : 'old',
    )
  })

  it('reads the same tracks from every source', () => {
    expect(results.stored.size).toBe(browseSearchTrackCases.length)
    expect(differences(results)).toEqual([])
  })
})

describe('after a rebuild, no item marked', () => {
  let results: BothResults
  beforeAll(async () => {
    const { rebuildBrowseSearchRows } =
      await import('@/services/browse-search-index')
    await rebuildBrowseSearchRows(library.database)
    results = await readBothSources()
  }, 600_000)

  it('stores every covered library item and marks none', async () => {
    expect(await markedItems()).toBe(0)
    expect((await storedTrackRows()) > 0).toBe(await tracksRendered())
    const shape = (await tracksReadStoredRows()) ? 'unmarked' : 'old'
    expect(results.shapes).toMatchObject({ stored: shape, uncapped: shape })
    await expectNoUnmarkedDrift()
  })

  it('reads the same tracks from every source', () => {
    expect(differences(results)).toEqual([])
  })

  it('reads stored rows only where the stored source applies', async () => {
    await expectSearchStatements()
  }, 600_000)

  describe.each(sources)('%s source', (source) => {
    describe.each(browseSearchTrackCases)('$label', (searchCase) => {
      const { page, size } = TrackQuerySchema.parse(searchCase.query)
      const offset = (page - 1) * size
      const result = () => resultOf(results[source], searchCase.label)

      it('agrees between the page and the count', () => {
        const { ids, hasMore, totalCount } = result()
        expect(new Set(ids).size).toBe(ids.length)
        expect(ids).toHaveLength(
          Math.max(0, Math.min(size, totalCount - offset)),
        )
        expect(hasMore).toBe(totalCount > offset + size)
      })

      it('lists only tracks in the scope', async () => {
        const { ids } = result()
        const query = TrackQuerySchema.parse(searchCase.query)
        const { rows } = await library.pool.query<{ id: string }>(
          `select m.id from media_item m
          join library_track lt on lt.media_item_id = m.id
          where m.id = any($1::text[]) and m.media_type = 'track'
            and ($2::boolean is null or m.in_library = $2)
            and m.metadata->>'legacyHidden' is distinct from 'true'
            and ($3::text is null or exists (select 1 from media_credit c
              where c.media_item_id = m.id and c.artist_id = $3 and c.role = 'artist'))`,
          [
            ids,
            query.libraryScope === 'all' ? null : memberScope(query, 'track'),
            query.creatorId ?? null,
          ],
        )
        expect(rows.map(({ id }) => id).sort()).toEqual([...ids].sort())
      })

      if (searchCase.read === 'positions' && page === 1)
        it('finds the page tracks at their positions', () => {
          const { ids, positions: found } = result()
          const onPage = (found ?? []).filter(
            ({ position }) => position < ids.length,
          )
          expect(onPage.length).toBeGreaterThan(0)
          for (const { position, id } of onPage)
            expect(id, `position ${position}`).toBe(ids[position])
        })

      const { expected } = searchCase
      if (expected)
        it('matches the hand-checked tracks', () => {
          const { ids, hasMore, totalCount } = result()
          expect({ ids, totalCount, hasMore }).toEqual({
            ...expected,
            hasMore: expected.totalCount > offset + size,
          })
        })
    })
  })

  describe('after source writes, their items marked', () => {
    let written: BothResults
    beforeAll(async () => {
      for (const write of browseSearchTrackWrites)
        await library.pool.query(write.sql)
      written = await readBothSources()
    }, 600_000)

    it('leaves the written items marked and nothing else changed', async () => {
      expect(await markedItems()).toBeGreaterThan(0)
      expect(await unmarkedLibraryItems('track')).toBeGreaterThan(0)
      expect(written.shapes.uncapped).toBe(
        (await tracksReadStoredRows()) ? 'marked' : 'old',
      )
      await expectNoUnmarkedDrift()
    })

    it('reads the same tracks from every source', () => {
      expect(differences(written)).toEqual([])
    })

    it.each(browseSearchTrackWrites)(
      'shows $label in the cases it changes',
      ({ cases }) => {
        for (const label of cases)
          expect(resultOf(written.stored, label), label).not.toEqual(
            resultOf(results.stored, label),
          )
      },
    )

    it('reads stored rows only where the stored source applies', async () => {
      await expectSearchStatements()
    }, 600_000)

    describe('after draining the marks', () => {
      let drained: BothResults
      beforeAll(async () => {
        const { drainBrowseSearchMarks } =
          await import('@/services/browse-search-index')
        await drainBrowseSearchMarks(library.database, {
          limit: 1000,
          budgetMs: 60_000,
        })
        drained = await readBothSources()
      }, 600_000)

      it('marks nothing', async () => {
        expect(await markedItems()).toBe(0)
        await expectNoUnmarkedDrift()
      })

      it('reads the same tracks from every source, as before draining', () => {
        expect(differences(drained)).toEqual([])
        expect(drained.stored).toEqual(written.stored)
      })
    })
  })
})
