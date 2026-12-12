import { z } from 'zod'
import {
  ResourceSearchGroupKindSchema,
  ResourceSearchResponseSchema,
  ResourceSearchResultSchema,
  ResourceSearchScopeSchema,
  type ResourceSearchGroupKind,
  type ResourceSearchResponse,
  type ResourceSearchResult,
  type ResourceSearchScope,
} from '@repo/schemas/resource-search'
import {
  PlayableSearchProviderSchema,
  PROVIDER_SEARCH_MIN_LENGTH,
  ProviderSearchRequestSchema,
  ProviderSearchResponseSchema,
  type PlayableSearchProvider,
  type ProviderSearchRequest,
  type ProviderSearchResponse,
  type ProviderSearchResult,
} from '@repo/schemas/provider-search'
import { libraryPlaylistNouns } from '@repo/schemas/library-playlists'
import { subscriptionTypeLabels } from '@repo/schemas/subscriptions'
import { formatCount, formatItemCount } from '@repo/ui/lib/format'
import { formatSubscriptionPublished } from '@/utils/subscriptions'
import { fetchApiData } from './api'
import { personRoleLabels } from './creator-browse'
import type { DetailTarget } from './detail-inspector'
import { smartPlaylistHref } from './library-playlists'
import { playlistSourceLabel } from './playlist-sync'
import { clientCacheStaleTime } from './query-cache'
import { browseRequestSignal } from './virtual-browse'

/** The Search page, where the app root and every new workspace tab open. */
export const searchPagePath = '/search'

/** The longest text the search accepts, as the endpoint validates it. */
export const searchTextLimit = 200

/** Results of a group shown with Show all, a page at a time. */
export const searchPageSize = 50

/** A provider the app plays music from, with its own toggle and section. */
export type PlayableSearchProviderEntry = {
  id: PlayableSearchProvider
  name: string
}

export const playableSearchProviders: readonly PlayableSearchProviderEntry[] = [
  { id: 'spotify', name: 'Spotify' },
]

/**
 * The page's URL state: `q` the text as typed, `libraryScope` `all` with
 * Include outside library, `providers` the providers searched as well, and
 * `kind` the group opened with Show all.
 */
export type SearchPageState = {
  q: string
  libraryScope: ResourceSearchScope
  providers: PlayableSearchProvider[]
  kind: ResourceSearchGroupKind | null
}

const SearchTextSchema = z.string().max(searchTextLimit)

/** Known provider IDs of a comma-separated list, once each. */
function readProviders(value: string | null): PlayableSearchProvider[] {
  const ids = (value ?? '').split(',').flatMap((id) => {
    const provider = PlayableSearchProviderSchema.safeParse(id).data
    return provider ? [provider] : []
  })
  return [...new Set(ids)]
}

export function readSearchPageState(
  params: Pick<URLSearchParams, 'get'>,
): SearchPageState {
  return {
    q: SearchTextSchema.safeParse(params.get('q')).data ?? '',
    libraryScope:
      ResourceSearchScopeSchema.safeParse(params.get('libraryScope')).data ??
      'library',
    providers: readProviders(params.get('providers')),
    kind:
      ResourceSearchGroupKindSchema.safeParse(params.get('kind')).data ?? null,
  }
}

/**
 * The page's address after `updates`, keeping every other parameter (an
 * open inspector's) of `current`. Defaults are left out.
 */
export function searchPageHref(
  current: URLSearchParams,
  updates: Partial<SearchPageState>,
) {
  const params = new URLSearchParams(current)
  const set = (key: string, value: string | null) => {
    if (value) params.set(key, value)
    else params.delete(key)
  }
  if (updates.q !== undefined) set('q', updates.q)
  if (updates.libraryScope !== undefined)
    set(
      'libraryScope',
      updates.libraryScope === 'library' ? null : updates.libraryScope,
    )
  if (updates.providers !== undefined)
    set('providers', [...new Set(updates.providers)].join(','))
  if (updates.kind !== undefined) set('kind', updates.kind)
  return `${searchPagePath}${params.size ? `?${params}` : ''}`
}

/** The query's group headings and the kind named on a recently opened row. */
const kindLabels: Record<
  ResourceSearchGroupKind,
  { one: string; other: string }
> = {
  album: { one: 'Album', other: 'Albums' },
  track: { one: 'Track', other: 'Tracks' },
  artist: { one: 'Artist', other: 'Artists' },
  playlist: { one: 'Playlist', other: 'Playlists' },
  collection: { one: 'Collection', other: 'Collections' },
  film: { one: 'Film', other: 'Films' },
  person: { one: 'Person', other: 'People' },
  subscription: { one: 'Video', other: 'Subscriptions' },
  channel: { one: 'Channel', other: 'Channels' },
  mix: { one: 'Mix', other: 'Mixes' },
  show: { one: 'Show', other: 'Shows' },
}

export function searchGroupLabel(kind: ResourceSearchGroupKind) {
  return kindLabels[kind].other
}

/** The kind of one result: a podcast's episode and a podcast are named so. */
export function searchResultKindLabel(result: ResourceSearchResult) {
  if (result.kind === 'subscription' && result.type === 'spotify')
    return 'Episode'
  if (result.kind === 'channel' && result.type === 'spotify') return 'Podcast'
  return kindLabels[result.kind].one
}

const nouns = {
  album: { one: 'album', other: 'albums' },
  track: { one: 'track', other: 'tracks' },
  film: { one: 'film', other: 'films' },
}

const names = (result: ResourceSearchResult) =>
  result.creators.map((creator) => creator.name).join(', ')
const year = (date: string | null) => date?.slice(0, 4) ?? ''

export function searchResultPublished(
  result: Extract<ResourceSearchResult, { kind: 'subscription' | 'mix' }>,
) {
  return formatSubscriptionPublished(
    result.publishedAt,
    result.publishedPrecision ?? 'time',
  )
}

/** What the second line of a result says after its name. */
function resultFacts(result: ResourceSearchResult): string[] {
  switch (result.kind) {
    case 'album':
      return [names(result), year(result.releaseDate)]
    case 'track':
      return [names(result), result.album?.title ?? result.albumName ?? '']
    case 'artist':
      return [
        formatItemCount(result.albumCount, nouns.album),
        formatItemCount(result.trackCount, nouns.track),
      ]
    case 'playlist':
      if (result.playlistType === 'smart') return ['Smart playlist']
      if (result.playlistType === 'library')
        return [
          result.library && result.itemCount !== null
            ? formatItemCount(
                result.itemCount,
                libraryPlaylistNouns[result.library],
              )
            : '',
        ]
      return [
        result.ownerName ?? playlistSourceLabel(result.source),
        result.itemCount === null
          ? ''
          : formatItemCount(result.itemCount, nouns.track),
      ]
    case 'collection':
      return [
        formatItemCount(
          result.itemCount,
          result.mediaType === 'album' ? nouns.album : nouns.film,
        ),
      ]
    case 'film':
      return [names(result), year(result.releaseDate)]
    case 'person':
      return [
        result.roles.map((role) => personRoleLabels[role]).join(', '),
        formatItemCount(result.filmCount, nouns.film),
      ]
    case 'subscription':
    case 'mix':
      return [names(result), searchResultPublished(result)]
    case 'channel':
    case 'show':
      return [subscriptionTypeLabels[result.type], result.handle ?? '']
  }
}

/**
 * A result's second line: its kind on a recently opened row, Outside
 * library, the other name that matched, then the kind's facts.
 */
export function searchResultLine(
  result: ResourceSearchResult,
  { kind = false, inLibrary = result.inLibrary } = {},
) {
  return [
    kind ? searchResultKindLabel(result) : '',
    inLibrary ? '' : 'Outside library',
    result.matchedName ? `Matched “${result.matchedName}”` : '',
    ...resultFacts(result),
  ]
    .filter(Boolean)
    .join(' · ')
}

/**
 * Where a result opens: its detail in the inspector, or for a smart
 * playlist its saved Browse view, as the Playlists page opens them.
 */
export type SearchResultDestination =
  | { target: DetailTarget }
  | { href: string }

export function searchResultDestination(
  result: ResourceSearchResult,
): SearchResultDestination {
  const { id } = result
  switch (result.kind) {
    case 'playlist':
      if (result.playlistType === 'smart' && result.library && result.view)
        return { href: smartPlaylistHref(result.library, id, result.view) }
      return {
        target: {
          kind:
            result.playlistType === 'imported'
              ? 'playlist'
              : 'library-playlist',
          id,
        },
      }
    case 'collection':
      return {
        target: {
          kind: 'collection',
          id,
          ...(result.mediaType === 'album' ? { mediaType: 'album' } : {}),
        },
      }
    default:
      return { target: { kind: result.kind, id } }
  }
}

/** The thumbnail shape of a result, as its own list draws it. */
export function searchResultArtwork(result: ResourceSearchResult) {
  switch (result.kind) {
    case 'collection':
      return result.mediaType === 'album' ? 'album' : 'film'
    case 'subscription':
      return 'video'
    case 'channel':
      return 'person'
    case 'mix':
    case 'show':
      return 'album'
    default:
      return result.kind
  }
}

/** The kind Add to Library sends for a result outside the library. */
export function searchResultCatalogKind(result: ResourceSearchResult) {
  switch (result.kind) {
    case 'subscription':
    case 'mix':
      return 'subscription-item'
    case 'channel':
    case 'show':
      return 'subscription-source'
    default:
      return result.kind
  }
}

export function searchResultKey(result: ResourceSearchResult) {
  return `${result.kind}:${result.id}`
}

/**
 * `12 results · 3 outside library · 5 on Spotify`; empty until the library
 * search has answered. `providers` are the providers whose answer for the
 * current text has results.
 */
export function searchStatusText(
  total: number | null,
  outside: number,
  providers: readonly { name: string; count: number }[] = [],
) {
  if (total === null) return ''
  return [
    formatItemCount(total, { one: 'result', other: 'results' }),
    outside ? `${formatCount(outside)} outside library` : '',
    ...providers.map(({ name, count }) =>
      count ? `${formatCount(count)} on ${name}` : '',
    ),
  ]
    .filter(Boolean)
    .join(' · ')
}

export type SpotifySearchReference = {
  kind: 'artist' | 'album'
  name: string
  spotifyId: string | null
}

/** Keep the visible credit order, with each link tied to its own native ID. */
export function providerResultParts(result: ProviderSearchResult) {
  const parts: (string | SpotifySearchReference)[] = [
    kindLabels[result.kind].one,
  ]
  if (result.kind === 'playlist' && result.trackCount !== null)
    parts.push(' · ', formatItemCount(result.trackCount, nouns.track))
  if (result.kind !== 'album' && result.kind !== 'track') return parts

  const credits = result.artistCredits?.length
    ? result.artistCredits
    : result.artists.map((name) => ({ name, id: null }))
  credits.forEach(({ name, id }, index) => {
    parts.push(index ? ', ' : ' · ', {
      kind: 'artist',
      name,
      spotifyId: id,
    })
  })
  if (result.kind === 'track' && result.albumName)
    parts.push(' · ', {
      kind: 'album',
      name: result.albumName,
      spotifyId: result.albumId,
    })
  if (result.kind === 'album' && result.releaseDate)
    parts.push(' · ', year(result.releaseDate))
  return parts
}

/** Every match of a response, over all of its groups. */
export function searchResponseTotal(response: ResourceSearchResponse) {
  return response.groups.reduce((sum, group) => sum + group.total, 0)
}

/** The matches of a response outside the library; 0 in the library scope. */
export function searchOutsideTotal(response: ResourceSearchResponse) {
  return response.groups.reduce((sum, group) => sum + group.outsideTotal, 0)
}

/** The highlighted result after an arrow key, wrapping at either end. */
export function moveSearchHighlight(
  index: number,
  count: number,
  key: 'ArrowDown' | 'ArrowUp',
) {
  if (count === 0) return 0
  return (index + (key === 'ArrowDown' ? 1 : -1) + count) % count
}

type SearchRequest = {
  q: string
  libraryScope: ResourceSearchScope
  kind?: ResourceSearchGroupKind
  offset?: number
}

/** The grouped results of a text in one scope. */
export const resourceSearchKey = ({
  q,
  libraryScope,
}: Pick<SearchRequest, 'q' | 'libraryScope'>) => [
  'resource-search',
  q,
  libraryScope,
]

/** The pages of one group opened with Show all; never the grouped key. */
export const resourceSearchGroupKey = (
  request: Pick<SearchRequest, 'q' | 'libraryScope'>,
  kind: ResourceSearchGroupKind | null,
) => [...resourceSearchKey(request), 'group', kind]

/** One request to the resource search, ended by the query or the time limit. */
export function fetchResourceSearch(
  apiBaseUrl: string,
  { q, libraryScope, kind, offset = 0 }: SearchRequest,
  signal?: AbortSignal,
) {
  const params = new URLSearchParams({ q, libraryScope })
  if (kind) {
    params.set('kind', kind)
    params.set('limit', String(searchPageSize))
    params.set('offset', String(offset))
  }
  return fetchApiData(
    apiBaseUrl,
    `/api/v1/search?${params}`,
    ResourceSearchResponseSchema,
    { signal: browseRequestSignal(signal) },
  )
}

export function resourceSearchOptions(
  apiBaseUrl: string,
  request: Omit<SearchRequest, 'kind' | 'offset'>,
) {
  return {
    queryKey: resourceSearchKey(request),
    queryFn: ({ signal }: { signal: AbortSignal }) =>
      fetchResourceSearch(apiBaseUrl, request, signal),
  }
}

/* A provider's own matches, searched as well while its toggle is on. */

/** How long typing pauses before a provider is asked for the text. */
export const providerSearchDelayMs = 350

/** The provider rows shown before Show all. */
export const providerSearchPreview = 6

/**
 * Hands `text` to `settle` once it has stayed for `providerSearchDelayMs`.
 * Returns the cancel for a newer text, as an effect's cleanup; nothing when
 * the text has settled already.
 */
export function settleProviderText(
  text: string,
  settled: string,
  settle: (text: string) => void,
) {
  if (text === settled) return undefined
  const timer = setTimeout(() => settle(text), providerSearchDelayMs)
  return () => clearTimeout(timer)
}

export const providerSearchKey = ({
  provider,
  q,
  libraryScope,
}: ProviderSearchRequest) => ['provider-search', provider, q, libraryScope]

/** One search of a provider's catalogue, ended by the query or the time limit. */
export function fetchProviderSearch(
  apiBaseUrl: string,
  request: ProviderSearchRequest,
  signal?: AbortSignal,
) {
  return fetchApiData(
    apiBaseUrl,
    '/api/v1/search/provider',
    ProviderSearchResponseSchema,
    {
      method: 'POST',
      body: JSON.stringify(ProviderSearchRequestSchema.parse(request)),
      signal: browseRequestSignal(signal),
    },
  )
}

/**
 * Asked only while the provider's toggle is on and the text is long enough.
 * An answer without results (paused, not connected, market needed) is stale
 * at once, so switching the toggle on, reopening the page or retyping the
 * text asks again.
 */
export function providerSearchOptions(
  apiBaseUrl: string,
  request: ProviderSearchRequest,
  on: boolean,
) {
  return {
    queryKey: providerSearchKey(request),
    queryFn: ({ signal }: { signal: AbortSignal }) =>
      fetchProviderSearch(apiBaseUrl, request, signal),
    enabled: on && request.q.length >= PROVIDER_SEARCH_MIN_LENGTH,
    retry: false,
    staleTime: ({
      state,
    }: {
      state: { data: ProviderSearchResponse | undefined }
    }) => (state.data?.status === 'ok' ? clientCacheStaleTime : 0),
  }
}

/** What Enter does on the highlighted row. */
export type SearchEnterAction = 'ignore' | 'background-tab' | 'click'

/**
 * Enter opens the highlighted row with its own link; Alt+Enter opens a
 * library row in a background tab. A provider's row opens the provider in a
 * new browser tab either way. Enter with any other modifier is left alone.
 */
export function searchEnterAction({
  workspaceTabGesture,
  otherModifier,
  opensNewBrowserTab,
}: {
  /** The key event is the workspace-tab gesture (Alt+Enter). */
  workspaceTabGesture: boolean
  /** Alt, Ctrl, Meta or Shift is held. */
  otherModifier: boolean
  /** The row's link opens in a new browser tab. */
  opensNewBrowserTab: boolean
}): SearchEnterAction {
  if (!workspaceTabGesture && otherModifier) return 'ignore'
  return workspaceTabGesture && !opensNewBrowserTab ? 'background-tab' : 'click'
}

/** What a provider's section shows. */
export type ProviderSearchView = {
  provider: PlayableSearchProviderEntry
  /** Too little text to ask the provider. */
  short: boolean
  /** The answer on screen, which can be one for earlier text. */
  response: ProviderSearchResponse | undefined
  /** The answer on screen is for the page's current text. */
  current: boolean
  busy: boolean
  failed: boolean
  /** Show all is open. */
  expanded: boolean
  /** The rows on screen: the first six, or every one with Show all. */
  rows: ProviderSearchResult[]
}

export function providerSearchView({
  provider,
  text,
  settled,
  query,
  expanded,
}: {
  provider: PlayableSearchProviderEntry
  /** The page's text, trimmed. */
  text: string
  /** The text the provider was last asked for. */
  settled: string
  query: {
    data: ProviderSearchResponse | undefined
    isPlaceholderData: boolean
    isError: boolean
  }
  expanded: boolean
}): ProviderSearchView {
  const short = text.length < PROVIDER_SEARCH_MIN_LENGTH
  const response = short ? undefined : query.data
  const failed = !short && query.isError
  const current =
    response !== undefined && !query.isPlaceholderData && settled === text
  const results = response?.status === 'ok' && !failed ? response.results : []
  return {
    provider,
    short,
    response,
    current,
    busy: !short && !failed && !current,
    failed,
    expanded,
    rows: expanded ? results : results.slice(0, providerSearchPreview),
  }
}

/** The providers whose answer for the current text has results, for the status line. */
export function providerSearchCounts(views: readonly ProviderSearchView[]) {
  return views.flatMap(({ provider, current, response }) =>
    current && response?.status === 'ok' && response.results.length
      ? [{ name: provider.name, count: response.results.length }]
      : [],
  )
}

/* Recently opened: the results last opened from this page, on this device. */

const recentKey = 'media-manager:recently-opened'
export const recentLimit = 6
const RecentSchema = z.array(ResourceSearchResultSchema).max(recentLimit)
const listeners = new Set<() => void>()
const emptyRecent: ResourceSearchResult[] = []
let cached: { raw: string | null; items: ResourceSearchResult[] } = {
  raw: null,
  items: emptyRecent,
}

function storage() {
  try {
    return typeof window === 'undefined' ? null : window.localStorage
  } catch {
    return null
  }
}

/** The stored list, newest first; empty when missing or not valid. */
export function readRecentlyOpened(): ResourceSearchResult[] {
  let raw: string | null = null
  try {
    raw = storage()?.getItem(recentKey) ?? null
  } catch {
    return emptyRecent
  }
  if (raw === cached.raw) return cached.items
  let items = emptyRecent
  try {
    items = raw ? (RecentSchema.safeParse(JSON.parse(raw)).data ?? []) : []
  } catch {
    items = emptyRecent
  }
  cached = { raw, items }
  return items
}

function writeRecentlyOpened(items: ResourceSearchResult[] | null) {
  try {
    const store = storage()
    if (items) store?.setItem(recentKey, JSON.stringify(items))
    else store?.removeItem(recentKey)
  } catch {
    // The list is a convenience; the page works without it.
  }
  for (const listener of listeners) listener()
}

/** Puts a result first, once, keeping the newest `recentLimit`. */
export function rememberOpened(result: ResourceSearchResult) {
  const key = searchResultKey(result)
  writeRecentlyOpened(
    [
      result,
      ...readRecentlyOpened().filter((item) => searchResultKey(item) !== key),
    ].slice(0, recentLimit),
  )
}

/** Signing out removes the list from the device. */
export function forgetRecentlyOpened() {
  writeRecentlyOpened(null)
}

export function subscribeRecentlyOpened(listener: () => void) {
  listeners.add(listener)
  const onStorage = (event: StorageEvent) => {
    if (event.key === recentKey || event.key === null) listener()
  }
  window.addEventListener('storage', onStorage)
  return () => {
    listeners.delete(listener)
    window.removeEventListener('storage', onStorage)
  }
}

export const noRecentlyOpened = () => emptyRecent
