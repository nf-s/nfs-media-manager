import {
  libraryBrowseParams,
  type LibraryPlaylistLibrary,
  type LibraryPlaylistView,
} from '@repo/schemas/library-playlists'
import { browseSearchHref } from './browse-items'

/** Open the same set of items from an outside parent's filter or Overview. */
export function detailBrowseHref(href: string, inLibrary: boolean | undefined) {
  return inLibrary === false
    ? browseSearchHref(href, { libraryScope: 'all' })
    : href
}

/**
 * A Browse list shown inside a detail, held to that detail's own items.
 */
export type EmbeddedBrowse = {
  /**
   * The request parameters that hold the list to its owner, such as an
   * artist's `creatorId`. They are not part of the list's settings, so
   * nothing in the list can remove them.
   */
  scope: Readonly<Record<string, string>>
  /** Outside parents show known items until a scope is chosen in this detail. */
  outsideParent?: boolean
  /** Names the list in browser storage, apart from its Browse page. */
  storage: string
  /** The artwork shape that the remembered grid size belongs to. */
  mediaType: 'album' | 'film' | 'subscription'
} & (
  | { sort: { key: string; direction: 'asc' | 'desc' }; playlist?: never }
  // A smart playlist supplies its own query and order, including library defaults.
  | {
      sort?: never
      playlist: { library: LibraryPlaylistLibrary; view: LibraryPlaylistView }
    }
)

/** Apply local edits over the saved query, ignoring another list's remembered order. */
export function embeddedPlaylistParams(
  playlist: NonNullable<EmbeddedBrowse['playlist']>,
  layout: URLSearchParams,
  edits: URLSearchParams,
) {
  const params = new URLSearchParams(layout)
  for (const key of libraryBrowseParams[playlist.library]) {
    const value = edits.get(key) ?? playlist.view[key]
    if (value) params.set(key, value)
    else params.delete(key)
  }
  return params
}

/** Keep only changes in the detail URL. An empty value clears a saved filter. */
export function embeddedPlaylistEdits(
  view: LibraryPlaylistView,
  params: URLSearchParams,
) {
  const edits = new URLSearchParams(params)
  for (const [key, value] of Object.entries(view)) {
    if (edits.get(key) === value) edits.delete(key)
    else if (!edits.has(key)) edits.set(key, '')
  }
  return edits
}

/** The scroll area for a Browse list inside a detail. */
export const embeddedScrollClass = 'dtl-browse-entries'

/**
 * Every setting a Browse list keeps in its URL. A detail removes them when
 * its tab changes, and they are what its Show in link carries across.
 */
export const browseStateKeys: readonly string[] = [
  'q',
  'fields',
  'filters',
  'ranges',
  'tagLevels',
  'listening',
  'listeningSort',
  'playlistIds',
  'includeArchived',
  'editions',
  'limitResults',
  'multipleMatches',
  // Explore's source filters (SIMILAR-21).
  'similarSources',
  'multipleSources',
  'similarDepth',
  'groupRecordings',
  'libraryScope',
  'discoverySources',
  'discoverySourceMode',
  'discoverySourceScope',
  'sortBy',
  'direction',
  // The smart playlist the view was opened from (PL-43).
  'smartPlaylist',
  'view',
  'density',
  'overlays',
  'columns',
  'columnOrder',
]

/** The Browse page with a list's scope and the settings it has now. */
export function embeddedBrowseHref(
  collection: string,
  scope: Readonly<Record<string, string>>,
  settings: URLSearchParams,
) {
  const params = new URLSearchParams(scope)
  for (const key of browseStateKeys) {
    const value = settings.get(key)
    if (value !== null && value !== '') params.set(key, value)
  }
  return `/${collection}?${params}`
}

/**
 * The settings a list inside a detail remembers for the next detail, beside
 * its view and grid size: how it is sorted and which columns it shows. Search
 * and filters belong to one visit.
 */
const embeddedLayoutKeys: readonly string[] = [
  'sortBy',
  'direction',
  'listeningSort',
  'overlays',
  'columns',
  'columnOrder',
]

export function embeddedLayoutKey(storage: string) {
  return `embedded-browse:${storage}`
}

/** The remembered part of a list's settings, as it is kept in storage. */
export function embeddedLayout(settings: URLSearchParams) {
  const layout = new URLSearchParams()
  for (const key of embeddedLayoutKeys) {
    const value = settings.get(key)
    if (value !== null && value !== '') layout.set(key, value)
  }
  return layout.toString()
}

/**
 * A list's settings with the remembered layout filled in where the URL names
 * none, then the list's starting order.
 */
export function withEmbeddedLayout(
  settings: URLSearchParams,
  saved: string,
  sort?: EmbeddedBrowse['sort'],
) {
  const params = new URLSearchParams(settings)
  const layout = new URLSearchParams(saved)
  // A sort and its direction are one choice: the URL's sort keeps its own.
  const sorted = params.has('sortBy')
  for (const key of embeddedLayoutKeys) {
    const value = layout.get(key)
    if (value === null || params.has(key)) continue
    if (sorted && (key === 'direction' || key === 'listeningSort')) continue
    params.set(key, value)
  }
  if (sort && !params.has('sortBy')) {
    params.set('sortBy', sort.key)
    if (!params.has('direction')) params.set('direction', sort.direction)
  }
  return params
}
