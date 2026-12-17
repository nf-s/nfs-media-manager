'use client'

import { useRouter, useSearchParams } from 'next/navigation'
import {
  useDeferredValue,
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
} from 'react'
import { Folder, Library, Search } from 'lucide-react'
import {
  keepPreviousData,
  skipToken,
  useInfiniteQuery,
  useQuery,
} from '@tanstack/react-query'
import type { PlayableSearchProvider } from '@repo/schemas/provider-search'
import type { LibraryPlaylistLibrary } from '@repo/schemas/browse'
import Link from 'next/link'
import { PlaylistFolderCount, PlaylistHierarchy } from './playlist-folders'
import { useLibraryView } from './media-scope'
import { scopedHref } from '@/utils/media-scope'
import {
  libraryItemsTitle,
  libraryPlaylistsKey,
  playlistLibraryViews,
} from '@/utils/library-playlists'
import type {
  ResourceSearchGroup,
  ResourceSearchGroupKind,
  ResourceSearchResponse,
  ResourceSearchResult,
  ResourceSearchScope,
} from '@repo/schemas/resource-search'
import { Section } from '@repo/ui/components/ds/facts'
import { Notice, State } from '@repo/ui/components/ds/feedback'
import { List } from '@repo/ui/components/ds/list-row'
import { Toolbar, ToolbarCount } from '@repo/ui/components/ds/toolbar'
import { Button } from '@repo/ui/components/ui/button'
import { formatCount } from '@repo/ui/lib/format'
import { usePhoneWidth } from '@/hooks/useGridDensity'
import {
  fetchResourceSearch,
  moveSearchHighlight,
  noRecentlyOpened,
  playableSearchProviders,
  providerSearchCounts,
  providerSearchOptions,
  providerSearchView,
  readRecentlyOpened,
  readSearchPageState,
  rememberOpened,
  resourceSearchGroupKey,
  resourceSearchOptions,
  searchEnterAction,
  searchGroupLabel,
  searchOutsideTotal,
  searchPageHref,
  searchPageSize,
  searchResponseTotal,
  searchResultKey,
  searchStatusText,
  searchTextLimit,
  settleProviderText,
  subscribeRecentlyOpened,
  type PlayableSearchProviderEntry,
  type ProviderSearchView,
  type SearchPageState,
} from '@/utils/resource-search'
import { isWorkspaceTabGesture } from '@/utils/workspace-tab-destination'
import { maximumTrackScrobbles } from '@/utils/track-browse'
import { RetryButton, RowSkeleton } from './browse-items'
import { replaceWorkspaceUrl } from './detail-inspector-context'
import { LibraryScopeToggle } from './library-scope-controls'
import { useConfig } from './providers'
import { useLocalTrackSelection } from '@/hooks/useTrackSelection'
import { TrackSelectionBar } from './track-merge-bar'
import { RecentSourceRow, SearchResultRow } from './resource-search-row'
import { fetchApiData } from '@/utils/api'
import {
  ExistingSourcesSchema,
  noRecentSources,
  readRecentSources,
  subscribeRecentSources,
} from '@/utils/recently-played'
import {
  ProviderSearchSection,
  ProviderSearchToggle,
} from './resource-search-provider'

function PlaylistResults({
  results,
  start = 0,
  highlighted,
  rowId,
}: Partial<Pick<LibraryResultsProps, 'highlighted' | 'rowId'>> & {
  results: ResourceSearchResult[]
  start?: number
}) {
  const view = useLibraryView()
  type Entry = {
    playlistId: string
    origin: 'library' | 'imported'
    position: number
    result: ResourceSearchResult
  }
  const groups = new Map<LibraryPlaylistLibrary, Entry[]>()
  results.forEach((result, offset) => {
    if (result.kind !== 'playlist') return
    const library = result.library ?? (view === 'album' ? 'albums' : 'tracks')
    const rows = groups.get(library) ?? []
    rows.push({
      playlistId: result.id,
      origin: result.playlistType === 'imported' ? 'imported' : 'library',
      position: start + offset,
      result,
    })
    groups.set(library, rows)
  })
  return [...groups].map(([library, entries]) => (
    <PlaylistHierarchy
      key={library}
      library={library}
      entries={entries}
      renderFolder={(folder) => (
        <>
          <Link
            className="ds-menu-item"
            prefetch={false}
            href={scopedHref(
              '/playlists?folder=' + encodeURIComponent(folder.id),
              playlistLibraryViews[library],
            )}
          >
            <Folder className="ds-i" aria-hidden />
            {folder.name}
            <span className="ds-muted">{libraryItemsTitle(library)}</span>
          </Link>
          <PlaylistFolderCount library={library} folderId={folder.id} />
        </>
      )}
      renderItem={({ result, position }) => (
        <SearchResultRow
          result={result}
          id={rowId?.(position)}
          kind={!rowId}
          selected={position === highlighted}
        />
      )}
    />
  ))
}

/** The rows a group shows: its first results, or every page with Show all. */
export type ShownGroup = {
  group: ResourceSearchGroup
  results: ResourceSearchResult[]
  expanded: boolean
}

/** Loads the next page of an open group when its placeholder rows scroll into view. */
function MoreRows({
  count,
  loading,
  onVisible,
}: {
  count: number
  loading: boolean
  onVisible: () => void
}) {
  const first = useRef<HTMLDivElement>(null)
  const latest = useRef(onVisible)
  latest.current = onVisible
  useEffect(() => {
    const element = first.current
    if (!element || loading || typeof IntersectionObserver !== 'function')
      return
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) latest.current()
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [loading])
  return (
    <>
      <div ref={first} aria-hidden="true">
        <RowSkeleton />
      </div>
      {Array.from({ length: Math.min(count, 4) - 1 }, (_, index) => (
        <RowSkeleton key={index} />
      ))}
    </>
  )
}

type LibraryResultsProps = {
  text: string
  response: ResourceSearchResponse | undefined
  failed: boolean
  groups: readonly ShownGroup[]
  recent: readonly ResourceSearchResult[]
  highlighted: number
  rowId: (index: number) => string
  /** The next page of the group opened with Show all. */
  more: { hasNextPage: boolean; loading: boolean; load: () => void }
  onRetry: () => Promise<unknown>
  onToggleGroup: (kind: ResourceSearchGroupKind, open: boolean) => void
  onIncludeOutside: () => void
}

function RecentSources({ phone }: { phone: boolean }) {
  const sources = useSyncExternalStore(
    subscribeRecentSources,
    readRecentSources,
    noRecentSources,
  )
  const { apiBaseUrl } = useConfig()
  const ids = sources.flatMap(({ kind, itemId }) =>
    itemId ? [{ kind, itemId }] : [],
  )
  const existing = useQuery({
    queryKey: [...libraryPlaylistsKey, 'recent-sources', ids],
    enabled: ids.length > 0,
    staleTime: 0,
    retry: false,
    queryFn: ({ signal }) =>
      fetchApiData(
        apiBaseUrl,
        '/api/v1/recent-sources/resolve?' +
          new URLSearchParams({ sources: JSON.stringify(ids) }),
        ExistingSourcesSchema,
        { signal },
      ),
  })
  if (!sources.length) return null
  return (
    <Section title="Recently played from" flush>
      {existing.isError && (
        <Notice action={<RetryButton onClick={() => existing.refetch()} />}>
          Could not check which sources are still in the library.
        </Notice>
      )}
      <List compact={phone}>
        {sources.map((entry) => (
          <RecentSourceRow
            key={entry.key}
            entry={entry}
            removed={Boolean(
              entry.itemId &&
              existing.data &&
              !existing.data.sources.some(
                (source) =>
                  source.kind === entry.kind && source.itemId === entry.itemId,
              ),
            )}
          />
        ))}
      </List>
    </Section>
  )
}

/**
 * The library's part: Recent sources and Recently opened for an empty field, then
 * placeholders, an error, No results, or the groups in the order the search
 * ranked them, each with Show all or Show fewer. With no results it offers
 * the providers that are off, or, while one is on, says only that the
 * library has none.
 */
function LibraryResults({
  text,
  response,
  failed,
  groups,
  recent,
  highlighted,
  rowId,
  more,
  onRetry,
  onToggleGroup,
  onIncludeOutside,
  searching,
  onSearchProvider,
}: LibraryResultsProps & {
  /** A provider is searched as well. */
  searching: boolean
  onSearchProvider: (provider: PlayableSearchProviderEntry) => void
}) {
  const tracks = useLocalTrackSelection(
    JSON.stringify([text, response?.libraryScope]),
    (text ? groups.flatMap(({ results }) => results) : recent).flatMap(
      (result) => (result.kind === 'track' ? [result.id] : []),
    ),
  )
  // List rows as Browse draws them: compact on phones.
  const phone = usePhoneWidth()
  if (!text) {
    const played = <RecentSources phone={phone} />
    if (!recent.length) return played
    const recentPlaylists = recent.filter(
      (result) => result.kind === 'playlist',
    )
    const maxScrobbles = phone
      ? undefined
      : maximumTrackScrobbles(recent, (item) =>
          item.kind === 'track' ? item.scrobbles : undefined,
        )
    return (
      <>
        {played}
        <Section title="Recently opened" flush>
          <List compact={phone}>
            {recent.map((result) =>
              result.kind === 'playlist' ? (
                result === recentPlaylists[0] ? (
                  <PlaylistResults
                    key="recent-playlists"
                    results={recentPlaylists}
                  />
                ) : null
              ) : (
                <SearchResultRow
                  key={searchResultKey(result)}
                  result={result}
                  maxScrobbles={maxScrobbles}
                  tracks={result.kind === 'track' ? tracks : undefined}
                  kind
                />
              ),
            )}
          </List>
          {tracks.indices.size > 0 && (
            <TrackSelectionBar selection={tracks.selection} />
          )}
        </Section>
      </>
    )
  }
  if (!response) {
    if (failed)
      return (
        <State
          title="Could not search"
          error
          action={<RetryButton onClick={onRetry} />}
        />
      )
    return (
      <List compact={phone} aria-hidden="true">
        {Array.from({ length: 4 }, (_, index) => (
          <RowSkeleton key={index} />
        ))}
      </List>
    )
  }
  if (!groups.length) {
    if (searching) return <State title="No results in the library" size="sm" />
    const inLibrary = response.libraryScope === 'library'
    return (
      <State
        title={`No results for “${response.query}”`}
        size="sm"
        action={
          <span className="ds-actions">
            {inLibrary && (
              <Button type="button" onClick={onIncludeOutside}>
                <Library className="ds-i" data-size="sm" aria-hidden />
                Include outside library
              </Button>
            )}
            {playableSearchProviders.map((provider) => (
              <ProviderSearchToggle
                key={provider.id}
                provider={provider}
                pressed={false}
                onPressedChange={() => onSearchProvider(provider)}
              />
            ))}
          </span>
        }
      >
        {inLibrary ? 'Searched the library only.' : undefined}
      </State>
    )
  }
  let index = 0
  return groups.map(({ group, results, expanded }) => {
    const start = index
    index += results.length
    const remaining = group.total - results.length
    const maxScrobbles =
      !phone && group.kind === 'track' && remaining === 0
        ? maximumTrackScrobbles(results, (item) =>
            item.kind === 'track' ? item.scrobbles : undefined,
          )
        : undefined
    return (
      <Section
        key={group.kind}
        flush
        title={searchGroupLabel(group.kind)}
        note={formatCount(group.total)}
        aside={
          expanded || remaining > 0 ? (
            <Button
              type="button"
              variant="link"
              size="xs"
              aria-expanded={expanded}
              onClick={() => onToggleGroup(group.kind, !expanded)}
            >
              {expanded ? 'Show fewer' : `Show all ${formatCount(group.total)}`}
            </Button>
          ) : undefined
        }
      >
        <List compact={phone}>
          {group.kind === 'playlist' ? (
            <PlaylistResults
              results={results}
              start={start}
              highlighted={highlighted}
              rowId={rowId}
            />
          ) : (
            results.map((result, offset) => {
              const position = start + offset
              return (
                <SearchResultRow
                  key={searchResultKey(result)}
                  id={rowId(position)}
                  result={result}
                  maxScrobbles={maxScrobbles}
                  selected={position === highlighted}
                  tracks={result.kind === 'track' ? tracks : undefined}
                />
              )
            })
          )}
          {expanded && remaining > 0 && more.hasNextPage && (
            <MoreRows
              count={Math.min(remaining, searchPageSize)}
              loading={more.loading}
              onVisible={more.load}
            />
          )}
        </List>
        {group.kind === 'track' && (
          <TrackSelectionBar selection={tracks.selection} />
        )}
      </Section>
    )
  })
}

/**
 * What the page shows under its field: the library's results, then a
 * section for each provider searched as well, always after every library
 * group. Row numbers run on from the library rows into the providers' rows.
 */
export function SearchResults({
  providers,
  onSearchProvider,
  onToggleProvider,
  onRetryProvider,
  ...library
}: LibraryResultsProps & {
  /** The providers whose toggle is on. */
  providers: readonly ProviderSearchView[]
  onSearchProvider: (provider: PlayableSearchProviderEntry) => void
  onToggleProvider: (provider: PlayableSearchProvider, open: boolean) => void
  onRetryProvider: (provider: PlayableSearchProvider) => Promise<unknown>
}) {
  let index =
    library.text && library.response
      ? library.groups.reduce((sum, { results }) => sum + results.length, 0)
      : 0
  return (
    <>
      <LibraryResults
        {...library}
        searching={providers.length > 0}
        onSearchProvider={onSearchProvider}
      />
      {providers.map((view) => {
        const firstIndex = index
        index += view.rows.length
        return (
          <ProviderSearchSection
            key={view.provider.id}
            view={view}
            firstIndex={firstIndex}
            highlighted={library.highlighted}
            rowId={library.rowId}
            onToggle={(open) => onToggleProvider(view.provider.id, open)}
            onRetry={() => onRetryProvider(view.provider.id)}
          />
        )
      })}
    </>
  )
}

/** The page's text once typing has paused, as the providers are asked for it. */
function useSettledText(text: string) {
  const [settled, setSettled] = useState(text)
  useEffect(
    () => settleProviderText(text, settled, setSettled),
    [text, settled],
  )
  return settled
}

/**
 * One provider's search of the settled text while its toggle is on. An
 * earlier answer stays on screen while the next loads.
 */
function useProviderSearch(
  provider: PlayableSearchProvider,
  on: boolean,
  q: string,
  libraryScope: ResourceSearchScope,
) {
  const { apiBaseUrl } = useConfig()
  return useQuery({
    ...providerSearchOptions(apiBaseUrl, { provider, q, libraryScope }, on),
    placeholderData: on ? keepPreviousData : undefined,
  })
}

/**
 * SEARCH-18 to 31: one field over every kind. Results appear as the text is
 * typed, grouped by kind with the best group first, then the matches of
 * each provider searched as well; the empty field lists what was last
 * opened from here.
 */
export function ResourceSearch() {
  const { apiBaseUrl } = useConfig()
  const router = useRouter()
  const params = useSearchParams()
  const page = readSearchPageState(params)
  const [draft, setDraft] = useState(page.q)
  // The URL text this page last wrote; any other value came from Back or a link.
  const written = useRef(page.q)
  useEffect(() => {
    if (page.q === written.current) return
    written.current = page.q
    setDraft(page.q)
  }, [page.q])
  const input = draft.trim()
  const text = useDeferredValue(input)
  const scope = page.libraryScope
  const expandedKind = text === page.q.trim() ? page.kind : null
  const phone = usePhoneWidth()
  const rowPrefix = useId()
  const rowId = (index: number) => `${rowPrefix}-result-${index}`
  const shownResults = useRef(new Map<string, ResourceSearchResult>())

  const grouped = useQuery({
    ...resourceSearchOptions(apiBaseUrl, { q: text, libraryScope: scope }),
    enabled: text !== '',
    placeholderData: keepPreviousData,
  })
  const expanded = useInfiniteQuery({
    queryKey: resourceSearchGroupKey(
      { q: text, libraryScope: scope },
      expandedKind,
    ),
    queryFn: expandedKind
      ? ({ pageParam, signal }) =>
          fetchResourceSearch(
            apiBaseUrl,
            {
              q: text,
              libraryScope: scope,
              kind: expandedKind,
              offset: pageParam,
            },
            signal,
          )
      : skipToken,
    initialPageParam: 0,
    getNextPageParam: (last, pages) => {
      const loaded = pages.reduce(
        (sum, response) => sum + (response.groups[0]?.results.length ?? 0),
        0,
      )
      const total = last.groups[0]?.total ?? 0
      return loaded < total && last.groups[0]?.results.length
        ? loaded
        : undefined
    },
    enabled: text !== '',
  })

  const recent = useSyncExternalStore(
    subscribeRecentlyOpened,
    readRecentlyOpened,
    noRecentlyOpened,
  )

  const settled = useSettledText(text)
  const providerQueries: Record<
    PlayableSearchProvider,
    ReturnType<typeof useProviderSearch>
  > = {
    spotify: useProviderSearch(
      'spotify',
      page.providers.includes('spotify'),
      settled,
      scope,
    ),
  }

  const response = text ? grouped.data : undefined
  // The input can change before the deferred query key does. A new key
  // can then keep the previous text's or scope's rows on screen.
  const searching =
    text !== input ||
    grouped.isPlaceholderData ||
    (response
      ? response.query !== input || response.libraryScope !== scope
      : !grouped.isError)
  const groups: ShownGroup[] = (response?.groups ?? []).map((group) => {
    if (group.kind !== expandedKind)
      return { group, results: group.results, expanded: false }
    const pages = expanded.data?.pages ?? []
    const results = pages.flatMap((page) => page.groups[0]?.results ?? [])
    return {
      group,
      results: results.length ? results : group.results,
      expanded: true,
    }
  })
  const rows = text ? groups.flatMap((entry) => entry.results) : []
  // Show all of a provider's section closes when the text or the toggles change.
  const providerOpenKey = `${text}\n${page.providers.join(',')}`
  const [providerOpen, setProviderOpen] = useState<{
    key: string
    ids: PlayableSearchProvider[]
  }>({ key: providerOpenKey, ids: [] })
  const openProviders =
    providerOpen.key === providerOpenKey ? providerOpen.ids : []
  // An empty field shows this browser's recent activity.
  const providerViews = playableSearchProviders
    .filter(({ id }) => text !== '' && page.providers.includes(id))
    .map((provider) =>
      providerSearchView({
        provider,
        text,
        settled,
        query: providerQueries[provider.id],
        expanded: openProviders.includes(provider.id),
      }),
    )
  // The keyboard moves through the library rows, then the providers' rows.
  const rowCount = searching
    ? 0
    : rows.length +
      providerViews.reduce(
        (sum, view) => sum + (view.current ? view.rows.length : 0),
        0,
      )
  const highlightKey = `${text}\n${scope}\n${page.providers.join(',')}`
  const [highlight, setHighlight] = useState({ key: highlightKey, index: 0 })
  const highlighted = Math.min(
    highlight.key === highlightKey ? highlight.index : 0,
    rowCount - 1,
  )

  shownResults.current = new Map(
    [...rows, ...(text ? [] : recent)].map((result) => [
      searchResultKey(result),
      result,
    ]),
  )

  // A result opened from its title or artwork, in this tab or another, is recorded.
  useEffect(() => {
    function onClick(event: MouseEvent) {
      if (!(event.target instanceof Element)) return
      const link = event.target.closest('a')
      if (!link?.matches('.ds-row-title, .bi-thumb-link, .browse-thumb-link'))
        return
      const row = link.closest<HTMLElement>('[data-search-result]')
      const result = shownResults.current.get(row?.dataset.searchResult ?? '')
      if (result) rememberOpened(result)
    }
    window.addEventListener('click', onClick, true)
    return () => window.removeEventListener('click', onClick, true)
  }, [])

  function navigate(updates: Partial<SearchPageState>, push = false) {
    const href = searchPageHref(
      new URLSearchParams(window.location.search),
      updates,
    )
    if (push) router.push(href, { scroll: false })
    else replaceWorkspaceUrl(href, true)
  }

  function changeText(value: string) {
    setDraft(value)
    written.current = value
    navigate({ q: value, kind: null })
  }

  function changeScope(next: ResourceSearchScope) {
    navigate({ libraryScope: next, kind: null })
  }

  function toggleGroup(kind: ResourceSearchGroupKind, open: boolean) {
    navigate({ kind: open ? kind : null }, true)
  }

  function toggleProvider(id: PlayableSearchProvider, on: boolean) {
    navigate({
      providers: on
        ? [...page.providers, id]
        : page.providers.filter((provider) => provider !== id),
    })
  }

  function toggleProviderRows(id: PlayableSearchProvider, open: boolean) {
    setProviderOpen({
      key: providerOpenKey,
      ids: open
        ? [...openProviders, id]
        : openProviders.filter((provider) => provider !== id),
    })
  }

  function openHighlighted(event: KeyboardEvent<HTMLInputElement>) {
    const row = document.getElementById(rowId(highlighted))
    if (!row || row.closest('[hidden]')) return
    const link = row.querySelector<HTMLAnchorElement>('a.ds-row-title')
    if (!link) return
    const action = searchEnterAction({
      workspaceTabGesture: isWorkspaceTabGesture(event.nativeEvent),
      otherModifier:
        event.altKey || event.ctrlKey || event.metaKey || event.shiftKey,
      opensNewBrowserTab: link.target === '_blank',
    })
    if (action === 'ignore') return
    event.preventDefault()
    // The row's own link opens it, so a background tab takes the same
    // Alt gesture as a click on the title.
    if (action === 'background-tab')
      link.dispatchEvent(
        new MouseEvent('click', {
          bubbles: true,
          cancelable: true,
          altKey: true,
          button: 0,
          view: window,
        }),
      )
    else link.click()
  }

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing) return
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (!rowCount) return
      event.preventDefault()
      // A playlist branch may reorder or hide rows without changing their result IDs.
      const prefix = rowPrefix + '-result-'
      const shown = Array.from(document.querySelectorAll(`[id^="${prefix}"]`))
        .filter((row) => !row.closest('[hidden]'))
        .map((row) => Number(row.id.slice(prefix.length)))
      const at = shown.indexOf(highlighted)
      const index =
        shown[
          moveSearchHighlight(
            at === -1 && event.key === 'ArrowUp' ? 0 : at,
            shown.length,
            event.key,
          )
        ]
      if (index === undefined) return
      setHighlight({ key: highlightKey, index })
      document
        .getElementById(rowId(index))
        ?.scrollIntoView({ block: 'nearest' })
    } else if (event.key === 'Enter') {
      if (text && rowCount) openHighlighted(event)
    } else if (event.key === 'Escape' && draft) {
      event.preventDefault()
      changeText('')
    }
  }

  const status = searching
    ? 'Searching…'
    : response
      ? searchStatusText(
          searchResponseTotal(response),
          searchOutsideTotal(response),
          providerSearchCounts(providerViews),
        )
      : ''

  return (
    <div className="search-page">
      <div className="search-bar">
        <div className="search-column">
          <Toolbar>
            <label className="ds-search">
              <Search className="ds-i" data-size="sm" aria-hidden="true" />
              <input
                type="search"
                aria-label="Search everything"
                placeholder="Search albums, tracks, artists, playlists, collections, films"
                autoComplete="off"
                spellCheck={false}
                autoFocus
                maxLength={searchTextLimit}
                value={draft}
                onChange={(event) => changeText(event.target.value)}
                onKeyDown={onKeyDown}
              />
            </label>
            <LibraryScopeToggle
              value={{ scope, sources: [], mode: 'any' }}
              onChange={(value) =>
                changeScope(value.scope === 'all' ? 'all' : 'library')
              }
            />
            {playableSearchProviders.map((provider) => (
              <ProviderSearchToggle
                key={provider.id}
                provider={provider}
                pressed={page.providers.includes(provider.id)}
                onPressedChange={(on) => toggleProvider(provider.id, on)}
              />
            ))}
          </Toolbar>
          <div className="search-status">
            <ToolbarCount>{input ? status : ''}</ToolbarCount>
          </div>
        </div>
      </div>
      <div
        className="sec-scroll search-scroll"
        data-touch={phone ? '' : undefined}
      >
        <div className="search-column search-results">
          {text && response?.indexing && (
            <Notice>
              The search index is still being built, so some results can be
              missing.
            </Notice>
          )}
          <SearchResults
            text={text}
            response={response}
            failed={grouped.isError}
            groups={groups}
            recent={recent}
            highlighted={highlighted}
            rowId={rowId}
            more={{
              hasNextPage: expanded.hasNextPage,
              loading: expanded.isFetchingNextPage,
              load: () => void expanded.fetchNextPage(),
            }}
            onRetry={() => grouped.refetch()}
            onToggleGroup={toggleGroup}
            onIncludeOutside={() => changeScope('all')}
            providers={providerViews}
            onSearchProvider={(provider) => toggleProvider(provider.id, true)}
            onToggleProvider={toggleProviderRows}
            onRetryProvider={(provider) => providerQueries[provider].refetch()}
          />
        </div>
      </div>
    </div>
  )
}
