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
import { libraryPlaylistNouns } from '@repo/schemas/library-playlists'
import { subscriptionTypeLabels } from '@repo/schemas/subscriptions'
import { formatCount, formatDate, formatItemCount } from '@repo/ui/lib/format'
import { fetchApiData } from './api'
import { personRoleLabels } from './creator-browse'
import type { DetailTarget } from './detail-inspector'
import { smartPlaylistHref } from './library-playlists'
import { playlistSourceLabel } from './playlist-sync'
import { browseRequestSignal } from './virtual-browse'

/** The Search page, where the app root and every new workspace tab open. */
export const searchPagePath = '/search'

/** The longest text the search accepts, as the endpoint validates it. */
export const searchTextLimit = 200

/** Results of a group shown with Show all, a page at a time. */
export const searchPageSize = 50

/**
 * The page's URL state: `q` the text as typed, `libraryScope` `all` with
 * Include outside library, and `kind` the group opened with Show all.
 */
export type SearchPageState = {
  q: string
  libraryScope: ResourceSearchScope
  kind: ResourceSearchGroupKind | null
}

const SearchTextSchema = z.string().max(searchTextLimit)

export function readSearchPageState(
  params: Pick<URLSearchParams, 'get'>,
): SearchPageState {
  return {
    q: SearchTextSchema.safeParse(params.get('q')).data ?? '',
    libraryScope:
      ResourceSearchScopeSchema.safeParse(params.get('libraryScope')).data ??
      'library',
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
      return [names(result), formatDate(result.publishedAt)]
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

/** `12 results · 3 outside library`; empty until a search has answered. */
export function searchStatusText(total: number | null, outside: number) {
  if (total === null) return ''
  const count = formatItemCount(total, { one: 'result', other: 'results' })
  return outside ? `${count} · ${formatCount(outside)} outside library` : count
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
