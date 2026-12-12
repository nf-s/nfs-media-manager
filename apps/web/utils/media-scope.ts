import { MixStationSchema } from '@repo/schemas/subscriptions'
import { mixStationImportHref } from './import-navigation'
import { startPageHref } from './workspace-tab-destination'

export type MediaScope = 'album' | 'film'
/**
 * The library that Jobs and Providers are scoped to. Subscriptions
 * (YouTube channels and Spotify podcasts) and Mixes (radio station archives)
 * have no media items or tags.
 */
export type WorkspaceScope = MediaScope | 'artist' | 'subscription' | 'mix'
/**
 * What the library selector shows. Tracks has its own browse, playlists and
 * imports navigation; it has no tag management or per-track metadata jobs.
 */
export type Library = WorkspaceScope | 'track'
/** A library with a Matches page: every library except Mixes. */
export type LibraryView = Exclude<Library, 'mix'>

const trackViewPaths = ['/tracks', '/playlists']
const trackImportPaths = [
  '/imports',
  '/imports/spotify-playlists',
  '/imports/lastfm',
]
const trackUnsupportedPaths = ['/tags', '/providers']
/** The System section's tabs, in order. Jobs opens first. */
export const systemTabs = [
  'jobs',
  'providers',
  'metadata',
  'matches',
  'history',
  'tags',
] as const
export type SystemTab = (typeof systemTabs)[number]
const metadataPaths = ['/jobs/metadata', '/jobs/new', '/jobs/refresh']
/** Libraries with a Matches page: every library except Mixes. */
export const matchesLibraries: readonly LibraryView[] = [
  'album',
  'track',
  'artist',
  'film',
  'subscription',
]
/** Libraries with a History page. */
export const historyLibraries: readonly Library[] = ['album', 'track', 'artist']
/** Libraries with tags. */
export const tagLibraries: readonly MediaScope[] = ['album', 'film']
const subscriptionPaths = [
  '/subscriptions',
  '/channels',
  '/imports/youtube',
  '/imports/spotify-podcasts',
]
const mixStationImports = MixStationSchema.options.map(mixStationImportHref)
const mixPaths = ['/mixes', ...mixStationImports]

function isUnder(path: string, root: string) {
  return path === root || path.startsWith(`${root}/`)
}

/** The System tab a path opens, if it is a System page. */
export function systemTabForPath(path: string): SystemTab | null {
  if (metadataPaths.some((root) => isUnder(path, root))) return 'metadata'
  if (isUnder(path, '/jobs')) return 'jobs'
  if (isUnder(path, '/providers')) return 'providers'
  if (isUnder(path, '/tags')) return 'tags'
  if (matchesLibraries.some((view) => path === libraryMatchesHref(view)))
    return 'matches'
  if (historyLibraries.some((view) => path === libraryHistoryHref(view)))
    return 'history'
  return null
}

/**
 * Pages outside any library: Search covers every library, and the System
 * pages sit once under System and choose their library inside the page.
 */
export function isSystemPath(path: string) {
  return systemTabForPath(path) !== null || isUnder(path, '/search')
}

/**
 * The library a System page shows: its own for Matches and History, Tags'
 * library, else its `mediaType` filter; null means every library.
 */
export function systemPageLibrary(
  path: string,
  value: string | null,
): Library | null {
  const tab = systemTabForPath(path)
  if (tab === 'matches')
    return (
      matchesLibraries.find((view) => path === libraryMatchesHref(view)) ?? null
    )
  if (tab === 'history')
    return (
      historyLibraries.find((view) => path === libraryHistoryHref(view)) ?? null
    )
  if (tab === 'tags') return mediaScope(value)
  return parseLibraryView(value)
}

/** The start page covers every library, so the rail names none of them there. */
export function isStartPath(path: string) {
  return isUnder(path, startPageHref)
}

/** The library filter of a System page; null means every library. */
export function systemLibraryFilter(
  value: string | null,
): WorkspaceScope | null {
  return value === 'album' ||
    value === 'film' ||
    value === 'artist' ||
    value === 'subscription' ||
    value === 'mix'
    ? value
    : null
}

export function parseLibraryView(value: string | null): Library | null {
  return value === 'track' ? value : systemLibraryFilter(value)
}

export function mediaScope(value: string | null): MediaScope {
  return value === 'album' ? 'album' : 'film'
}

/** The library a path belongs to whatever `mediaType` says, if any. */
function pathMediaScope(path: string): MediaScope | null {
  if (isUnder(path, '/playlists/collections')) return null
  if (
    isUnder(path, '/albums') ||
    isUnder(path, '/artists') ||
    isUnder(path, '/collections/musicbrainz-series') ||
    trackViewPaths.some((root) => isUnder(path, root)) ||
    path === '/imports/albums' ||
    path === '/imports/spotify' ||
    path === '/imports/spotify-playlists' ||
    path === '/imports/lastfm'
  )
    return 'album'
  if (isUnder(path, '/films') || isUnder(path, '/people')) return 'film'
  return null
}

export function mediaScopeForPath(
  path: string,
  value: string | null,
): MediaScope {
  return pathMediaScope(path) ?? mediaScope(value)
}

export function workspaceScopeForPath(
  path: string,
  value: string | null,
): WorkspaceScope {
  if (isUnder(path, '/collections')) return mediaScopeForPath(path, value)
  if (isUnder(path, '/artists')) return 'artist'
  if (subscriptionPaths.some((root) => isUnder(path, root)))
    return 'subscription'
  if (mixPaths.some((root) => isUnder(path, root))) return 'mix'
  return (
    pathMediaScope(path) ??
    (value === 'subscription' || value === 'artist' || value === 'mix'
      ? value
      : mediaScope(value))
  )
}

export function libraryViewForPath(
  path: string,
  value: string | null,
): Library {
  // Playlists belong to the library that opened them, Tracks by default.
  if (isUnder(path, '/playlists/musicbrainz-series')) return 'album'
  if (isUnder(path, '/playlists/collections')) return mediaScope(value)
  if (isUnder(path, '/playlists')) {
    const view = parseLibraryView(value)
    return view && view !== 'artist' ? view : 'track'
  }
  if (isUnder(path, '/artists')) return 'artist'
  return trackViewPaths.some((root) => isUnder(path, root)) ||
    (value === 'track' &&
      (isUnder(path, '/imports') ||
        isUnder(path, '/user') ||
        isUnder(path, '/jobs') ||
        trackUnsupportedPaths.some((root) => isUnder(path, root))))
    ? 'track'
    : workspaceScopeForPath(path, value)
}

/** Invalid track-scoped links must not render another library's workspace. */
export function trackScopeRedirect(path: string, value: string | null) {
  if (value !== 'track') return null
  if (trackUnsupportedPaths.some((root) => isUnder(path, root)))
    return '/tracks'
  if (isUnder(path, '/imports') && !trackImportPaths.includes(path))
    return scopedHref('/imports/spotify-playlists', 'track')
  return null
}

export function scopedHref(href: string, mediaType: Library) {
  const hashIndex = href.indexOf('#')
  const hash = hashIndex < 0 ? '' : href.slice(hashIndex)
  const destination = hashIndex < 0 ? href : href.slice(0, hashIndex)
  const [path, query] = destination.split('?')
  const params = new URLSearchParams(query)
  params.set('mediaType', mediaType)
  return `${path}?${params}${hash}`
}

function libraryHome(scope: Library) {
  return scope === 'track'
    ? '/tracks'
    : scope === 'artist'
      ? '/artists'
      : scope === 'album'
        ? '/albums'
        : scope === 'film'
          ? '/films'
          : scope === 'mix'
            ? '/mixes'
            : '/subscriptions'
}

/** Where Imports opens for a library: the first sync page where it has no import history. */
export function libraryImportsHome(scope: Library) {
  return scope === 'subscription'
    ? '/imports/youtube'
    : scope === 'mix'
      ? (mixStationImports[0] ?? '/imports')
      : '/imports'
}

export function libraryMatchesHref(view: LibraryView) {
  return `${libraryHome(view)}/matches`
}

export function libraryHistoryHref(view: Library) {
  return `${libraryHome(view)}/changes`
}

export function libraryRatingsHref(view: MediaScope) {
  return `${libraryHome(view)}/ratings`
}

export function switchMediaScopeHref(
  path: string,
  search: string,
  mediaType: WorkspaceScope,
) {
  const current = new URLSearchParams(search)
  if (workspaceScopeForPath(path, current.get('mediaType')) === mediaType)
    return `${path}${current.size ? `?${current}` : ''}`

  if (
    isUnder(path, '/collections') &&
    (mediaType === 'album' || mediaType === 'film')
  )
    return scopedHref('/collections', mediaType)

  if (
    [
      '/albums',
      '/films',
      '/collections',
      '/subscriptions',
      '/mixes',
      '/artists',
      '/people',
      '/channels',
    ].some((root) => isUnder(path, root))
  )
    return libraryHome(mediaType)

  const imports = isUnder(path, '/imports')
  let destination = imports ? '/imports' : path
  // Artist enrichment shares Jobs, while artists have no imports or tags.
  if (mediaType === 'artist') {
    if (!isUnder(path, '/jobs')) return libraryHome(mediaType)
    destination =
      path === '/jobs/metadata' ||
      path === '/jobs/new' ||
      path === '/jobs/refresh'
        ? '/jobs/metadata'
        : '/jobs'
  } else if (
    isUnder(path, '/jobs') &&
    !['/jobs', '/jobs/metadata', '/jobs/new', '/jobs/refresh'].includes(path)
  ) {
    destination = '/jobs'
  }
  // Subscriptions and Mixes have Imports, Jobs and Providers, but no Tags or metadata jobs.
  if (mediaType === 'subscription' || mediaType === 'mix') {
    if (imports) destination = libraryImportsHome(mediaType)
    else if (isUnder(path, '/jobs')) destination = '/jobs'
    else if (!isUnder(path, '/providers')) return libraryHome(mediaType)
  }
  const params = new URLSearchParams()
  // Status applies to every library; IDs, providers and filters do not.
  if (destination === '/jobs' && current.has('status'))
    params.set('status', current.get('status') ?? '')
  return scopedHref(
    `${destination}${params.size ? `?${params}` : ''}`,
    mediaType,
  )
}

export function switchLibraryHref(path: string, search: string, view: Library) {
  // System pages are not part of a library: choosing one opens its home.
  if (isSystemPath(path)) return libraryHome(view)
  const current = new URLSearchParams(search)
  const shown = libraryViewForPath(path, current.get('mediaType'))
  if (shown === view) return `${path}${current.size ? `?${current}` : ''}`
  if (
    (shown === 'film' || shown === 'album') &&
    (view === 'film' || view === 'album') &&
    path === libraryRatingsHref(shown)
  )
    return libraryRatingsHref(view)
  if (view === 'artist') return switchMediaScopeHref(path, search, view)
  // Albums and Tracks keep the page; another library opens its Playlists.
  if (
    isUnder(path, '/playlists/collections') ||
    isUnder(path, '/playlists/musicbrainz-series')
  )
    return scopedHref('/playlists', view)
  if (path === '/playlists' && view === 'track' && shown !== 'track') {
    current.delete('seriesType')
    current.delete('collectionSources')
    current.delete('includeCollections')
    if (current.get('types')?.match(/collection|series/))
      current.delete('types')
  }
  if (isUnder(path, '/playlists'))
    return view === 'album' || view === 'track'
      ? scopedHref(`${path}${current.size ? `?${current}` : ''}`, view)
      : scopedHref('/playlists', view)
  if (
    path !== '/imports' &&
    trackImportPaths.includes(path) &&
    ((shown === 'album' && view === 'track') ||
      (shown === 'track' && view === 'album'))
  )
    return scopedHref(path, view)
  if (view === 'track')
    return isUnder(path, '/imports')
      ? scopedHref('/imports/spotify-playlists', 'track')
      : '/tracks'
  if (shown === 'track')
    return isUnder(path, '/imports')
      ? scopedHref(libraryImportsHome(view), view)
      : libraryHome(view)
  return switchMediaScopeHref(path, search, view)
}
