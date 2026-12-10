import { metadataLibrary } from './job-media-scope'
import {
  historyLibraries,
  libraryHistoryHref,
  libraryMatchesHref,
  matchesLibraries,
  scopedHref,
  systemPageLibrary,
  systemTabForPath,
  systemTabs,
  tagLibraries,
  type Library,
  type SystemTab,
  type WorkspaceScope,
} from './media-scope'
import { parseProviderLibrary } from './provider-overview'

export type SystemSectionItem = { id: SystemTab; label: string; href: string }

const labels: Record<SystemTab, string> = {
  jobs: 'Jobs',
  providers: 'Providers',
  metadata: 'Metadata',
  matches: 'Matches',
  history: 'History',
  tags: 'Tags',
}

/** The first candidate the page has, else its first library. */
function pick<View extends Library>(
  libraries: readonly View[],
  fallback: View,
  candidates: readonly (Library | null)[],
): View {
  for (const candidate of candidates) {
    const found = libraries.find((view) => view === candidate)
    if (found) return found
  }
  return fallback
}

/**
 * The System tabs. Each keeps the library the open page shows where it has
 * that library, then the rail's library, then its first.
 */
export function systemSectionItems(
  path: string,
  mediaType: string | null,
  rail: Library,
): SystemSectionItem[] {
  const page = systemPageLibrary(path, mediaType)
  const provider = parseProviderLibrary(page)
  const hrefs: Record<SystemTab, string> = {
    jobs: page ? scopedHref('/jobs', page) : '/jobs',
    providers: provider ? scopedHref('/providers', provider) : '/providers',
    metadata: scopedHref('/jobs/metadata', metadataLibrary(page, rail)),
    matches: libraryMatchesHref(pick(matchesLibraries, 'album', [page, rail])),
    history: libraryHistoryHref(pick(historyLibraries, 'album', [page, rail])),
    tags: scopedHref('/tags', pick(tagLibraries, 'album', [page, rail])),
  }
  return systemTabs.map((id) => ({ id, label: labels[id], href: hrefs[id] }))
}

/**
 * The providers the Providers tab counts: on Jobs, those the Jobs page's
 * Providers button lists (Tracks has Spotify only); elsewhere, those the
 * Providers tab opens on. `mediaType` is the overview query's library.
 */
export function providerCountScope(
  path: string,
  mediaType: string | null,
): { mediaType: WorkspaceScope | null; spotifyOnly: boolean } {
  const page = systemPageLibrary(path, mediaType)
  if (systemTabForPath(path) !== 'jobs')
    return { mediaType: parseProviderLibrary(page), spotifyOnly: false }
  return page === 'track'
    ? { mediaType: null, spotifyOnly: true }
    : { mediaType: page, spotifyOnly: false }
}

/** Where System opens: Jobs, for Tracks with its own jobs. */
export function systemHref(rail: Library) {
  return rail === 'track' ? scopedHref('/jobs', 'track') : '/jobs'
}

const libraryLabels: Record<Library, string> = {
  album: 'Albums',
  track: 'Tracks',
  artist: 'Artists',
  film: 'Films',
  subscription: 'Subscriptions',
  mix: 'Mixes',
}

/** The libraries a Matches, History or Tags page can show, and where each opens. */
export function systemLibraryOptions(
  tab: Extract<SystemTab, 'matches' | 'history' | 'tags'>,
  path: string,
): { value: Library; label: string; href: string }[] {
  const option = (value: Library, href: string) => ({
    value,
    label: libraryLabels[value],
    href,
  })
  if (tab === 'matches')
    return matchesLibraries.map((value) =>
      option(value, libraryMatchesHref(value)),
    )
  if (tab === 'history')
    return historyLibraries.map((value) =>
      option(value, libraryHistoryHref(value)),
    )
  return tagLibraries.map((value) => option(value, scopedHref(path, value)))
}
