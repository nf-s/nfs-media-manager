import {
  BROWSE_SELECTION_MAX,
  type BrowseSelectionMatchRequest,
  type BrowseSelectionRequest,
} from '@repo/schemas/browse-selection'
import { countBrowsePositions, type BrowseInterval } from './browse-selection'
import { withoutDetailEntries } from './detail-inspector'
import { browsePreferenceKeys } from './media-grid'

/** A library whose Browse and Ratings pages are one screen with one query. */
export type SharedBrowseLibrary = 'albums' | 'films'

/**
 * Settings that belong to each page of a shared library: layout, columns,
 * sort and the Ratings view. Every other Browse setting is the shared query.
 */
const pageBrowseKeys = [
  'sortBy',
  'direction',
  ...browsePreferenceKeys,
  'report',
  'ratingX',
  'ratingY',
  'page',
  'size',
]

/** A page path or collection name without its leading slash. */
function collectionOf(path: string) {
  return path.replace(/^\//, '')
}

/**
 * The library whose Browse and Ratings pages share a query, for a page path
 * or collection name such as `/albums`, `albums/ratings` or `/films/ratings`.
 */
export function sharedBrowseLibrary(path: string): SharedBrowseLibrary | null {
  const collection = collectionOf(path)
  if (collection === 'albums' || collection === 'albums/ratings')
    return 'albums'
  if (collection === 'films' || collection === 'films/ratings') return 'films'
  return null
}

/** Where a library's shared query is remembered. */
export function sharedBrowseKey(library: SharedBrowseLibrary) {
  return `browse-query:${library}`
}

/** The shared query of a page's search: everything but the page's own keys. */
export function sharedBrowseQuery(search: URLSearchParams) {
  const next = new URLSearchParams()
  for (const [key, value] of search)
    if (!pageBrowseKeys.includes(key)) next.append(key, value)
  return next
}

/**
 * A page's remembered search with the library's shared query in place of its
 * own. With no shared query remembered yet, the page's search is unchanged;
 * an empty shared query means no query.
 */
export function composeSharedBrowse(
  page: string | null,
  shared: string | null,
): string | null {
  if (shared === null) return page
  const next = new URLSearchParams()
  for (const [key, value] of new URLSearchParams(page ?? ''))
    if (pageBrowseKeys.includes(key)) next.append(key, value)
  for (const [key, value] of new URLSearchParams(shared))
    next.append(key, value)
  return next.toString()
}

/**
 * Remembers the page and, for Browse and Ratings, the latest shared query
 * together in this workspace tab.
 */
export function rememberBrowseQuery(
  remembered: Record<string, string>,
  collection: string,
  query: string,
): Record<string, string> {
  const library = sharedBrowseLibrary(collection)
  if (!library)
    return remembered[collection] === query
      ? remembered
      : { ...remembered, [collection]: query }
  const shared = sharedBrowseKey(library)
  const identity = sharedBrowseIdentity(collection, new URLSearchParams(query))
  return remembered[collection] === query && remembered[shared] === identity
    ? remembered
    : { ...remembered, [collection]: query, [shared]: identity }
}

/** The shared query shown at `path`, in an order that compares equal. */
export function sharedBrowseIdentity(path: string, search: URLSearchParams) {
  const query = sharedBrowseQuery(
    withoutDetailEntries(`/${collectionOf(path)}`, search),
  )
  query.sort()
  return query.toString()
}

type Row = { index: number; id: string }

/** A selection made on one page of a shared library, for its other page. */
export type CarriedSelection = {
  /** The page it was made on. */
  page: string
  /** That page's result order and presentation. */
  identity: string
  /** The shared query it was made under (`sharedBrowseIdentity`). */
  shared: string
  /** The request whose positions `ranges` refer to. */
  request: Pick<BrowseSelectionRequest, 'table' | 'query'>
  ranges: readonly BrowseInterval[]
  /** IDs chosen without a position. */
  children: readonly string[]
  witnesses: ReadonlyMap<number, Row>
  /** IDs already read for positions. */
  knownIds: ReadonlyMap<number, string>
  /** Select all matching, with every match still selected. */
  matching: boolean
}

/** The last selection in each tab's shared library, for this page load. */
const carriedSelections = new Map<string, CarriedSelection>()

export function forgetCarriedSelections(tabId: string) {
  carriedSelections.delete(tabId + ':albums')
  carriedSelections.delete(tabId + ':films')
}

/** Remembers the selection of a shared page; an empty one is forgotten. */
export function carrySelection(
  tabId: string,
  page: string,
  selection: Omit<CarriedSelection, 'page'>,
) {
  const library = sharedBrowseLibrary(page)
  if (!library) return
  const key = tabId + ':' + library
  if (!selection.ranges.length && !selection.children.length)
    carriedSelections.delete(key)
  else
    carriedSelections.set(key, {
      ...selection,
      page: collectionOf(page),
    })
}

/** The other page's selection, or this page's selection on a tab restore. */
export function carriedSelection(
  tabId: string,
  page: string,
  restoringTab = false,
): CarriedSelection | null {
  const library = sharedBrowseLibrary(page)
  const carried = library
    ? carriedSelections.get(tabId + ':' + library)
    : undefined
  return carried && (restoringTab || carried.page !== collectionOf(page))
    ? carried
    : null
}

/** The items of a carried selection, read under the request it was made with. */
async function readCarriedIds(
  selection: CarriedSelection,
  readIds: (request: BrowseSelectionRequest) => Promise<readonly string[]>,
): Promise<string[] | null> {
  const positions = countBrowsePositions(selection.ranges)
  if (
    positions + selection.children.length > BROWSE_SELECTION_MAX ||
    selection.witnesses.size > BROWSE_SELECTION_MAX
  )
    return null
  if (!positions) return [...selection.children]
  const ids = await readIds({
    ...selection.request,
    ranges: [...selection.ranges],
    witnesses: [...selection.witnesses.values()].map(({ index, id }) => ({
      position: index,
      id,
    })),
  })
  if (ids.length !== positions) return null
  let offset = 0
  for (const [start, end] of selection.ranges)
    for (let index = start; index <= end; index++) {
      const knownId = selection.knownIds.get(index)
      if (knownId !== undefined && knownId !== ids[offset]) return null
      offset++
    }
  return [...new Set([...ids, ...selection.children])]
}

/**
 * The items of a carried selection that are among the results of the page it
 * arrives on. Resolve positions under the request they came from, then test
 * those candidate IDs against the arriving request.
 */
export async function resolveCarriedSelection(
  selection: CarriedSelection,
  shown: {
    request: Pick<BrowseSelectionRequest, 'table' | 'query'>
    total: number
  },
  readIds: (request: BrowseSelectionRequest) => Promise<readonly string[]>,
  readMatches: (
    request: BrowseSelectionMatchRequest,
  ) => Promise<readonly string[]>,
): Promise<string[] | null> {
  const { table, query } = shown.request
  if (shown.total < 1 || (table !== 'albums' && table !== 'films')) return null
  const carried = await readCarriedIds(selection, readIds)
  if (!carried?.length) return carried
  const listed = new Set(await readMatches({ table, query, ids: carried }))
  return carried.filter((id) => listed.has(id))
}
