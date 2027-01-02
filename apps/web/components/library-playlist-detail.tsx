'use client'

import { usePlaylistTrackSelection } from '@/hooks/useTrackSelection'

import Link from 'next/link'
import { lazy, Suspense, useRef, useState, type ReactNode } from 'react'
import { useMutation, useQuery } from '@tanstack/react-query'
import { ListMusic, Pencil, Trash2 } from 'lucide-react'
import type {
  LibraryPlaylistDetail as Playlist,
  LibraryPlaylistEntriesPage,
} from '@repo/schemas/library-playlists'
import { parseLibraryBrowseView } from '@repo/schemas/library-playlists'
import {
  albumBrowseFields,
  filmBrowseFields,
  filmIdentificationStatus,
  type BrowseField,
  type BrowseFilter,
} from '@repo/schemas/browse'
import type { LibraryPlaylistLibrary } from '@repo/schemas/library-playlists'
import type { AlbumListItem, FilmListItem } from '@repo/schemas/media'
import {
  subscriptionBrowseFieldsFor,
  subscriptionLibraryLabels,
  type SubscriptionItem,
  type SubscriptionLibrary,
} from '@repo/schemas/subscriptions'
import type { TrackListItem } from '@repo/schemas/tracks'
import {
  DetailActionsSpacer,
  DetailHeader,
} from '@repo/ui/components/ds/detail-header'
import { Section, KeyValues } from '@repo/ui/components/ds/facts'
import { TabsContent } from '@repo/ui/components/ui/tabs'
import { Notice, Skeleton, State } from '@repo/ui/components/ds/feedback'
import { ListHead, RowValue } from '@repo/ui/components/ds/list-row'
import { EmptyValue, Pill } from '@repo/ui/components/ds/pill'
import { Button, mutationFeedback } from '@repo/ui/components/ui/button'
import {
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  TableState,
} from '@repo/ui/components/ui/table'
import {
  EMPTY_VALUE,
  formatCount,
  formatDate,
  formatDateTime,
  formatItemCount,
} from '@repo/ui/lib/format'
import { useNestedGridDensity } from '@/hooks/useGridDensity'
import { useDetailPlaceholder } from '@/hooks/useDetailPlaceholder'
import { usePlaceholderCrumb } from '@/hooks/usePlaceholderCrumb'
import { useVirtualTable } from '@/hooks/useVirtualTable'
import { defaultBrowseView, type BrowseView } from '@/utils/media-grid'
import { detailPageHref, type DetailTarget } from '@/utils/detail-inspector'
import {
  libraryPlaylistPlaceholder,
  type LibraryPlaylistPlaceholder,
} from '@/utils/detail-placeholders/library-playlist'
import {
  fetchLibraryPlaylistEntries,
  filterItemsLabel,
  libraryBrowsePaths,
  libraryDetailKinds,
  libraryItemCount,
  libraryItemsTitle,
  libraryPlaylistEntriesKey,
  libraryPlaylistFacts,
  libraryPlaylistFilter,
  libraryPlaylistFilterHref,
  libraryPlaylistNouns,
  libraryPlaylistOptions,
  playableLibrary,
  smartPlaylistHref,
  repeatsNoticeText,
  type PlayableLibrary,
} from '@/utils/library-playlists'
import { createLibraryPlaylistPlaybackSource } from '@/utils/playback-source'
import { browseColumnAlign } from '@/utils/similar-track-browse'
import {
  defaultSubscriptionColumnsFor,
  formatSubscriptionDuration,
  formatSubscriptionPublished,
  subscriptionArtworkUrl,
  subscriptionLibraryPages,
} from '@/utils/subscriptions'
import { BrowseTagBadges } from './browse-controls'
import { BrowseFilterMenu } from './browse-filter-menu'
import BrowseToolbar, { BrowseColumnsSection } from './browse-toolbar'
import { CreatorDetailState } from './creator-detail-state'
import { DetailArt, useDetailTab } from './detail-frame'
import { PlaylistDetailTabs, PlaylistExploreTab } from './playlist-detail-tabs'
import { playlistTabReset } from '@/utils/playlist-links'
import { ListeningTrend } from './listening-trend'
import { useDetailInspector } from './detail-inspector-context'
import { DetailMore } from './detail-more'
import { ItemMore } from './item-more'
import { useLibraryPlaylistActions } from './library-playlist-actions'
import { MediaCard, MediaListRow, MediaTableTitle } from './media-browse-views'
import {
  SmartPlaylistPlayButton,
  useSavedViewDescription,
  useSmartPlaylistCount,
} from './playlist-directory-cells'
import { albumListMaximum, albumPlays, scrobbleMeter } from './listening-meters'
import {
  MediaBrowseValue,
  MediaCreatorLinks,
  MediaHeadlineRating,
  defaultAlbumColumns,
  defaultFilmColumns,
  mediaColumnLabel,
  mediaColumnWidth,
  mediaCreatorCredits,
  mediaHeadlineRatingKey,
} from './media-browse-cells'
import { AlbumInlinePlayButton, TilePlayControls } from './play-controls'
import { usePlayback } from './playback-provider'
import { PlaylistNamePopover } from './playlist-name-popover'
import { PlaylistLocation } from './playlist-folder-actions'
import { useConfig } from './providers'
import { ReadButton } from './read-button'
import {
  SecondaryTableScroll,
  SecondaryVirtualRows,
  useTableColumns,
  type TableColumn,
} from './secondary-table'
import { SourcePlayButton } from './source-play-button'
import { NestedMediaCards, useNestedMediaView } from './nested-media-view'
import {
  SubscriptionBrowseTags,
  SubscriptionBrowseValue,
  SubscriptionCard,
  SubscriptionCardMeta,
  SubscriptionListRow,
  SubscriptionSourceLink,
  SubscriptionTableTitle,
  subscriptionCellText,
  subscriptionColumnWidth,
} from './subscription-browse-views'
import { useDetailListFiltering } from './track-browse-items'
import {
  TrackEntriesTable,
  entryTitle,
  type IndexedTrackEntry,
} from './track-entries-table'

const ENTRY_PAGE_SIZE = 100

/** One entry with its library's Browse row. */
export type LibraryPlaylistEntryRow = {
  id: string
  position: number
  addedAt: string
} & (
  | { library: 'albums'; item: AlbumListItem }
  | { library: 'tracks'; item: TrackListItem }
  | { library: 'films'; item: FilmListItem }
  | { library: 'subscriptions' | 'mixes'; item: SubscriptionItem }
)

/** The rows of an entries page, each carrying its library. */
export function libraryPlaylistEntryRows(
  page: LibraryPlaylistEntriesPage,
): LibraryPlaylistEntryRow[] {
  switch (page.library) {
    case 'albums':
      return page.items.map((entry) => ({ ...entry, library: page.library }))
    case 'tracks':
      return page.items.map((entry) => ({ ...entry, library: page.library }))
    case 'films':
      return page.items.map((entry) => ({ ...entry, library: page.library }))
    case 'subscriptions':
    case 'mixes': {
      const { library } = page
      return page.items.map((entry) => ({ ...entry, library }))
    }
  }
}

/** A Browse page behind the inspector, which can take a playlist's filter. */
export type BrowsePageFilter = {
  library: LibraryPlaylistLibrary
  addFilter: (filter: BrowseFilter) => void
}

/** Where the player links back to: the playlist's detail. */
function usePlaylistHref(id: string) {
  const inspector = useDetailInspector()
  const target: DetailTarget = { kind: 'library-playlist', id }
  return inspector?.href(target) ?? detailPageHref(target)
}

/**
 * Play and Add to queue for a library playlist in Albums or Tracks: its
 * entries in position order. `compact` is the row pair; otherwise the
 * header's labelled buttons.
 */
export function LibraryPlaylistPlayButton({
  playlist,
  library,
  compact = true,
  more,
}: {
  playlist: Pick<Playlist, 'id' | 'name' | 'entryCount'>
  library: PlayableLibrary
  compact?: boolean
  more?: ReactNode
}) {
  const { apiBaseUrl } = useConfig()
  const href = usePlaylistHref(playlist.id)
  const count = playlist.entryCount ?? 0
  return (
    <SourcePlayButton
      title={playlist.name}
      feedbackKey={`library-playlist:${playlist.id}`}
      count={count}
      emptyReason={`No ${libraryPlaylistNouns[library].other}.`}
      compact={compact}
      more={more}
      loadSource={async () =>
        createLibraryPlaylistPlaybackSource({
          apiBaseUrl,
          id: playlist.id,
          library,
          href,
          label: playlist.name,
          metadata: { detail: libraryItemCount(library, count) },
          total: count,
          startIndex: 0,
        })
      }
    />
  )
}

/**
 * PL-52: a library playlist in the inspector or on its page. `onDeleted`
 * follows Delete playlist, as when its page goes back to Playlists.
 */
export function LibraryPlaylistDetail({
  id,
  onDeleted,
  browse,
}: {
  id: string
  onDeleted?: () => void
  /**
   * The Browse page behind the inspector: its library and how it adds a
   * filter. Add as filter is offered when it is the playlist's library.
   */
  browse?: BrowsePageFilter
}) {
  const { apiBaseUrl } = useConfig()
  const query = useQuery(libraryPlaylistOptions(apiBaseUrl, id))
  const placeholder = useDetailPlaceholder(
    libraryPlaylistPlaceholder,
    id,
    query.data === undefined,
  )
  if (!query.data)
    return placeholder ? (
      <LibraryPlaylistPlaceholderView
        playlist={placeholder}
        failed={query.isError}
        retry={() => query.refetch()}
      />
    ) : (
      <CreatorDetailState
        pending={query.isPending}
        retry={() => query.refetch()}
        subject="playlist"
      />
    )
  return (
    <LibraryPlaylistView
      playlist={query.data}
      stale={query.isRefetchError}
      retry={() => query.refetch()}
      onDeleted={onDeleted}
      addFilter={
        browse?.library === query.data.library ? browse.addFilter : undefined
      }
    />
  )
}

/**
 * The detail before the API's record arrives: the header of the playlist's
 * list row, with the rest loading or failed. Nothing here writes or plays:
 * the play pair, Filter, More, the repeats notice and the entries come with
 * the record.
 */
function LibraryPlaylistPlaceholderView({
  playlist,
  failed,
  retry,
}: {
  playlist: LibraryPlaylistPlaceholder
  failed: boolean
  retry: () => Promise<unknown>
}) {
  usePlaceholderCrumb({ title: playlist.name })
  return (
    <article className="dtl-detail">
      {failed && (
        <CreatorDetailState partial retry={retry} subject="playlist" />
      )}
      <LibraryPlaylistDetailHeader playlist={playlist} />
      {!failed && (
        <CreatorDetailState partial pending retry={retry} subject="playlist" />
      )}
    </article>
  )
}

const SmartPlaylistResults = lazy(() => import('./smart-playlist-results'))

/** A smart playlist reads Browse matches. Only ordinary playlists have stored entries. */
export function LibraryPlaylistView({
  playlist,
  stale = false,
  retry = async () => undefined,
  onDeleted,
  addFilter,
}: {
  playlist: Playlist
  stale?: boolean
  retry?: () => Promise<unknown>
  onDeleted?: () => void
  /** Adds the playlist's filter to the Browse page behind the inspector. */
  addFilter?: (filter: BrowseFilter) => void
}) {
  const music = Boolean(playableLibrary(playlist.library))
  const { tab, setTab } = useDetailTab(
    music
      ? ['overview', 'explore', 'listening', 'coverage', 'sources']
      : ['overview', 'explore', 'coverage', 'sources'],
    { reset: playlistTabReset },
  )
  const { library, id } = playlist
  const view = playlist.type === 'smart' ? playlist.view : null
  if (
    playlist.type === 'smart' &&
    (!view || !parseLibraryBrowseView(library, view).success)
  )
    return (
      <LibraryPlaylistPlaceholderView
        playlist={playlist}
        failed
        retry={retry}
      />
    )
  const href = view
    ? smartPlaylistHref(library, id, view)
    : libraryPlaylistFilterHref(library, id)
  const overview = view ? (
    <Suspense fallback={<Skeleton />}>
      <SmartPlaylistResults key={id} library={library} view={view} />
    </Suspense>
  ) : (
    <>
      {playlist.repeatCount > 0 && (
        // A new count, as after Undo, starts the button afresh.
        <RepeatsNotice key={playlist.updatedAt} playlist={playlist} />
      )}
      <LibraryPlaylistEntries playlist={playlist} addFilter={addFilter} />
    </>
  )
  return (
    <article className="dtl-detail">
      {stale && <CreatorDetailState stale retry={retry} subject="playlist" />}
      <LibraryPlaylistHeader playlist={playlist} onDeleted={onDeleted} />
      {view && !music ? (
        <div className="dtl-main">{overview}</div>
      ) : (
        <PlaylistDetailTabs
          explore
          label="Playlist details"
          value={tab}
          onChange={setTab}
          music={music}
        >
          <TabsContent value="overview">{overview}</TabsContent>
          <PlaylistExploreTab
            target={{ kind: 'library-playlist', id: playlist.id }}
            albums={library === 'albums'}
            tracksOnly={!music}
            name={playlist.name}
            firstPlaylist={
              playlist.type === 'playlist' && music
                ? { source: 'library', playlist }
                : undefined
            }
          />
          {music && (
            <TabsContent value="listening">
              <ListeningTrend kind="library-playlist" id={playlist.id} />
            </TabsContent>
          )}
          <TabsContent value="coverage">
            <Section title="Coverage">
              {view ? (
                <SmartCoverage library={library} view={view} href={href} />
              ) : (
                <PlaylistCounts
                  library={library}
                  count={playlist.entryCount ?? 0}
                  repeats={playlist.repeatCount}
                  href={href}
                />
              )}
            </Section>
          </TabsContent>
          <TabsContent value="sources">
            <Section title="Library">
              <KeyValues
                items={[
                  {
                    label: 'Source',
                    value: (
                      <Link href={href}>
                        {view ? 'Open in Browse' : filterItemsLabel(library)}
                      </Link>
                    ),
                  },
                  {
                    label: 'Updated',
                    value: formatDateTime(playlist.updatedAt),
                  },
                ]}
              />
            </Section>
          </TabsContent>
        </PlaylistDetailTabs>
      )}
    </article>
  )
}

function SmartCoverage({
  library,
  view,
  href,
}: {
  library: LibraryPlaylistLibrary
  view: NonNullable<Playlist['view']>
  href: string
}) {
  const count = useSmartPlaylistCount(library, view)
  if (!count.data)
    return count.isPending ? (
      <Skeleton />
    ) : (
      <State
        size="sm"
        error
        title="Could not count saved matches"
        action={
          <ReadButton size="xs" read={() => count.refetch()}>
            Retry
          </ReadButton>
        }
      />
    )
  return (
    <PlaylistCounts
      library={library}
      count={count.data.totalCount}
      repeats={0}
      href={href}
    />
  )
}

function PlaylistCounts({
  library,
  count,
  repeats,
  href,
}: {
  library: LibraryPlaylistLibrary
  count: number
  repeats: number
  href: string
}) {
  return (
    <KeyValues
      items={[
        { label: libraryItemsTitle(library), value: formatCount(count) },
        { label: 'Repeats', value: formatCount(repeats) },
        {
          label: 'Distinct items',
          value: <Link href={href}>{formatCount(count - repeats)}</Link>,
        },
      ]}
    />
  )
}

/** PL-53: how many entries repeat an item, with Remove repeats. */
function RepeatsNotice({ playlist }: { playlist: Playlist }) {
  const actions = useLibraryPlaylistActions()
  const repeats = useMutation({
    mutationFn: () => actions.removeRepeats(playlist),
  })
  return (
    <Notice
      action={
        <span className="ds-actions">
          <Button
            size="xs"
            disabled={repeats.isPending}
            feedback={mutationFeedback(repeats, {
              pending: 'Removing…',
              success: 'Removed',
              error: 'Could not remove · retry',
            })}
            onClick={() => repeats.mutate()}
          >
            Remove repeats
          </Button>
        </span>
      }
    >
      {repeatsNoticeText(playlist.library, playlist.repeatCount)}
    </Notice>
  )
}

const icon = {
  rename: <Pencil className="ds-i" data-size="sm" aria-hidden />,
  delete: <Trash2 className="ds-i" data-size="sm" aria-hidden />,
}

/** The playlist's art, kind, name and facts; a list row holds them all. */
function LibraryPlaylistDetailHeader({
  playlist,
  play,
  actions,
}: {
  playlist: Pick<
    LibraryPlaylistPlaceholder,
    'type' | 'name' | 'library' | 'entryCount' | 'updatedAt' | 'view'
  >
  play?: ReactNode
  actions?: ReactNode
}) {
  const smart = playlist.type === 'smart'
  const description = useSavedViewDescription(
    playlist.library,
    smart ? playlist.view : null,
  )
  return (
    <DetailHeader
      art={
        <DetailArt
          src={null}
          fallback={<ListMusic className="ds-i" aria-hidden="true" />}
        />
      }
      kind={smart ? 'Smart playlist' : 'Playlist'}
      title={playlist.name}
      by={description}
      facts={libraryPlaylistFacts(playlist)}
      play={play}
      actions={actions}
    />
  )
}

function LibraryPlaylistHeader({
  playlist,
  onDeleted,
}: {
  playlist: Playlist
  onDeleted?: () => void
}) {
  const actions = useLibraryPlaylistActions()
  const anchor = useRef<HTMLElement | null>(null)
  const [renaming, setRenaming] = useState(false)
  const library = playableLibrary(playlist.library)
  const view = playlist.type === 'smart' ? playlist.view : null
  return (
    <>
      <LibraryPlaylistDetailHeader
        playlist={playlist}
        play={
          library &&
          (view ? (
            <SmartPlaylistPlayButton
              playlist={playlist}
              library={library}
              view={view}
              compact={false}
            />
          ) : (
            <LibraryPlaylistPlayButton
              playlist={playlist}
              library={library}
              compact={false}
            />
          ))
        }
        actions={
          <>
            <Button asChild size="md">
              <Link
                href={
                  view
                    ? smartPlaylistHref(playlist.library, playlist.id, view)
                    : libraryPlaylistFilterHref(playlist.library, playlist.id)
                }
                prefetch={false}
              >
                {view ? 'Open in Browse' : filterItemsLabel(playlist.library)}
              </Link>
            </Button>
            <PlaylistLocation
              library={playlist.library}
              playlist={playlist}
              origin="library"
            />
            <DetailActionsSpacer />
            <DetailMore
              crumb={{ title: playlist.name }}
              items={[
                {
                  label: 'Rename',
                  icon: icon.rename,
                  onSelect: (button) => {
                    anchor.current = button
                    setRenaming(true)
                  },
                },
                {
                  label: view ? 'Delete smart playlist' : 'Delete playlist',
                  icon: icon.delete,
                  onSelect: () => void actions.remove(playlist, onDeleted),
                },
              ]}
            />
          </>
        }
      />
      {renaming && (
        <PlaylistNamePopover
          mode="rename"
          anchor={anchor}
          initialName={playlist.name}
          showOnMount
          sheet
          onSubmit={(name) => actions.rename(playlist, name)}
          onOpenChange={(open) => {
            if (!open) setRenaming(false)
          }}
        />
      )}
    </>
  )
}

/** A library playlist's track as the entry views take it; null for others. */
function libraryTrackEntry(
  row: LibraryPlaylistEntryRow,
  index: number,
): IndexedTrackEntry | null {
  return row.library === 'tracks'
    ? {
        key: row.id,
        index,
        entry: {
          kind: 'track',
          position: row.position,
          addedAt: row.addedAt,
          track: row.item,
        },
      }
    : null
}

/**
 * A library playlist of tracks: the imported playlists' entry views, which
 * draw each track with the Tracks Browse card, row and table cells, in
 * playlist order with Position and Added to playlist (BROWSE-03d).
 */
function LibraryPlaylistTrackEntries({
  playlist,
  view,
  onViewChange,
  addFilter,
}: {
  playlist: Playlist
  view: BrowseView
  onViewChange: (view: BrowseView) => void
  addFilter?: (filter: BrowseFilter) => void
}) {
  const { apiBaseUrl } = useConfig()
  const actions = useLibraryPlaylistActions()
  const href = usePlaylistHref(playlist.id)
  const total = playlist.entryCount ?? 0
  const entries = useVirtualTable({
    queryKey: [
      ...libraryPlaylistEntriesKey(playlist.id),
      total,
      playlist.updatedAt,
    ],
    pageSize: ENTRY_PAGE_SIZE,
    enabled: total > 0,
    presentation: {
      view,
      mediaType: 'album',
      tagsLine: 'above-compact',
      listHead: true,
    },
    fitDetail: view !== 'table',
    loadPage: async (page, size, signal) => {
      const result = await fetchLibraryPlaylistEntries(
        apiBaseUrl,
        playlist.id,
        page,
        size,
        signal,
      )
      return {
        items: libraryPlaylistEntryRows(result),
        maxScrobbles:
          result.library === 'tracks' ? result.maxScrobbles : undefined,
        hasMore: result.hasMore,
        totalCount: total,
      }
    },
  })
  const selection = usePlaylistTrackSelection(
    entries,
    (entry) => (entry.library === 'tracks' ? entry.item.id : null),
    playlist.id,
  )
  const slots = entries.slots.map(({ index, item }) => ({
    index,
    item: item && libraryTrackEntry(item, index),
  }))
  return (
    <TrackEntriesTable
      playlistId={playlist.id}
      maxScrobbles={entries.firstPage?.maxScrobbles}
      entryPlaylist={(row) => ({
        kind: 'library',
        id: playlist.id,
        onRemove: () =>
          void actions.removeEntry(playlist, {
            id: row.key,
            title: entryTitle(row.entry),
          }),
      })}
      scope="library-playlist"
      addFilter={addFilter}
      selection={view === 'table' ? selection : undefined}
      window={{
        slots,
        total: entries.total,
        hasTotal: entries.hasTotal,
        rowHeight: entries.rowHeight,
        height: entries.height,
        columns: entries.columns,
        density: entries.density,
        gap: entries.gap,
        padTop: entries.padTop,
        padBottom: entries.padBottom,
        compactList: entries.compactList,
        scroller: entries.scroller,
        onScroll: entries.onScroll,
      }}
      view={view}
      onViewChange={onViewChange}
      sortBy="position"
      direction="asc"
      count={
        entries.hasTotal
          ? formatItemCount(entries.total, libraryPlaylistNouns.tracks)
          : undefined
      }
      pending={!entries.hasTotal}
      empty={`No ${libraryPlaylistNouns.tracks.other}.`}
      error={
        entries.isError ? (
          <>
            {`Could not load ${libraryPlaylistNouns.tracks.other}.`}{' '}
            <ReadButton size="xs" read={entries.retry}>
              Retry
            </ReadButton>
          </>
        ) : undefined
      }
      source={({ entry, index }) =>
        createLibraryPlaylistPlaybackSource({
          apiBaseUrl,
          id: playlist.id,
          library: 'tracks',
          href,
          label: playlist.name,
          metadata: { detail: libraryItemCount('tracks', total) },
          total,
          startIndex: index,
          initialItem: entry.kind === 'track' ? entry.track : undefined,
        })
      }
    />
  )
}

/** A library whose entries are albums, films, subscription items or mixes. */
type ItemLibrary = Exclude<LibraryPlaylistLibrary, 'tracks'>
type ItemEntryRow = Exclude<LibraryPlaylistEntryRow, { library: 'tracks' }>
type MediaEntryRow = Extract<ItemEntryRow, { library: 'albums' | 'films' }>
type SubscriptionEntryRow = Extract<
  ItemEntryRow,
  { library: 'subscriptions' | 'mixes' }
>

/** Each library's artwork shape, which sets its grid and card size. */
const itemArtwork: Record<ItemLibrary, 'album' | 'film' | 'subscription'> = {
  albums: 'album',
  films: 'film',
  subscriptions: 'subscription',
  mixes: 'album',
}

/** A column of the entries table: an entry value, or the Browse field it shows. */
type ItemEntryColumn = TableColumn & { field?: BrowseField }

/** Position keeps its width so that the title can pin beside it. */
const positionWidth = 72
const positionColumn: ItemEntryColumn = {
  key: 'position',
  label: 'Position',
  width: positionWidth,
  required: true,
  resizable: false,
}
const addedColumn: ItemEntryColumn = {
  key: 'added',
  label: 'Added to playlist',
  width: 150,
}

/** Albums and Films Browse's default columns, with its labels and widths. */
function mediaEntryColumns(library: MediaEntryRow['library']) {
  const album = library === 'albums'
  const fields = album ? albumBrowseFields : filmBrowseFields
  return (album ? defaultAlbumColumns : defaultFilmColumns).flatMap(
    (key): ItemEntryColumn[] => {
      const field = fields.find((item) => item.key === key)
      return field
        ? [
            {
              key,
              field,
              label: mediaColumnLabel(field),
              width: mediaColumnWidth(field),
              required: key === 'title',
              fill: key === 'genre',
            },
          ]
        : []
    },
  )
}

/** Subscriptions and Mixes Browse's default columns, then its tags hidden. */
function subscriptionEntryColumns(library: SubscriptionLibrary) {
  const fields = subscriptionBrowseFieldsFor(library)
  const shown = defaultSubscriptionColumnsFor[library]
  return [...shown, 'genre'].flatMap((key): ItemEntryColumn[] => {
    const field = fields.find((item) => item.key === key)
    return field
      ? [
          {
            key,
            field,
            label: field.label,
            width: subscriptionColumnWidth(field),
            required: key === 'title',
            defaultVisible: shown.includes(key),
            fill: key === 'genre',
          },
        ]
      : []
  })
}

/**
 * The library's Browse columns (BROWSE-03d) with Position first and Added to
 * playlist before the trailing tags, which take the spare width.
 */
function itemEntryColumns(library: ItemLibrary): ItemEntryColumn[] {
  const browse =
    library === 'albums' || library === 'films'
      ? mediaEntryColumns(library)
      : subscriptionEntryColumns(library)
  return [
    positionColumn,
    ...browse.filter(({ key }) => key !== 'genre'),
    addedColumn,
    ...browse.filter(({ key }) => key === 'genre'),
  ]
}

/** Numbers align as in the library's Browse table; dates too in Albums and Films. */
function itemColumnAlign(library: ItemLibrary, column: ItemEntryColumn) {
  const { field } = column
  if (!field) return column.key === 'position' ? 'end' : undefined
  if (library === 'subscriptions' || library === 'mixes')
    return browseColumnAlign(field)
  return field.type === 'text' ? undefined : 'end'
}

/** A field of Albums or Films Browse, for the list row's values. */
function mediaField(item: MediaEntryRow['item'], key: string) {
  return (
    item.mediaType === 'album' ? albumBrowseFields : filmBrowseFields
  ).find((field) => field.key === key)
}

function needsId(item: MediaEntryRow['item']) {
  return (
    item.mediaType === 'film' &&
    filmIdentificationStatus(item.providerReferences) === 'Needs ID'
  )
}

function AddedCell({ value }: { value: string }) {
  return (
    <time dateTime={value} title={formatDateTime(value)}>
      {formatDate(value)}
    </time>
  )
}

/** The entries under their library's title, with the filter button. */
function LibraryPlaylistEntries({
  playlist,
  addFilter,
}: {
  playlist: Playlist
  addFilter?: (filter: BrowseFilter) => void
}) {
  const itemsTitle = libraryItemsTitle(playlist.library)
  const browseTitle =
    playlist.library === 'subscriptions'
      ? subscriptionLibraryPages.subscriptions.name
      : itemsTitle
  return (
    <Section
      title={itemsTitle}
      aside={
        playlist.entryCount ? (
          <BrowseFilterMenu
            show={{
              label: `Show in ${browseTitle}`,
              href: libraryPlaylistFilterHref(playlist.library, playlist.id),
            }}
            filter={libraryPlaylistFilter(playlist.id)}
            addFilter={addFilter}
          />
        ) : undefined
      }
      flush
    >
      {!playlist.entryCount ? (
        <State size="sm" title="Empty playlist">
          {`Add ${libraryPlaylistNouns[playlist.library].other} from Browse.`}
        </State>
      ) : (
        <LibraryPlaylistEntryViews playlist={playlist} addFilter={addFilter} />
      )}
    </Section>
  )
}

/** The entries in the view stored for the playlist's library. */
function LibraryPlaylistEntryViews({
  playlist,
  addFilter,
}: {
  playlist: Playlist
  addFilter?: (filter: BrowseFilter) => void
}) {
  const [view, changeView] = useNestedMediaView(
    `library-playlist-${playlist.library}`,
    defaultBrowseView(libraryDetailKinds[playlist.library]),
  )
  return (
    <LibraryPlaylistEntryList
      playlist={playlist}
      view={view}
      onViewChange={changeView}
      addFilter={addFilter}
    />
  )
}

/** The entries in one view, through their library's Browse card, row and table. */
export function LibraryPlaylistEntryList({
  playlist,
  view,
  onViewChange,
  addFilter,
}: {
  playlist: Playlist
  view: BrowseView
  onViewChange: (view: BrowseView) => void
  /**
   * Adds an entry value's filter to the playlist's library's Browse page
   * behind the inspector; without it, the value opens that Browse page.
   */
  addFilter?: (filter: BrowseFilter) => void
}) {
  return playlist.library === 'tracks' ? (
    <LibraryPlaylistTrackEntries
      playlist={playlist}
      view={view}
      onViewChange={onViewChange}
      addFilter={addFilter}
    />
  ) : (
    <LibraryPlaylistItemList
      playlist={playlist}
      library={playlist.library}
      view={view}
      onViewChange={onViewChange}
      addFilter={addFilter}
    />
  )
}

/**
 * The entries of a library playlist of albums, films, subscription items or
 * mixes, each drawn with its library's Browse card, list row and table cells,
 * in playlist order with Position and Added to playlist (BROWSE-03d).
 */
function LibraryPlaylistItemList({
  playlist,
  library,
  view,
  onViewChange,
  addFilter,
}: {
  playlist: Playlist
  library: ItemLibrary
  view: BrowseView
  onViewChange: (view: BrowseView) => void
  addFilter?: (filter: BrowseFilter) => void
}) {
  const { apiBaseUrl } = useConfig()
  const actions = useLibraryPlaylistActions()
  const href = usePlaylistHref(playlist.id)
  const playback = usePlayback()
  const nouns = libraryPlaylistNouns[library]
  const artwork = itemArtwork[library]
  const total = playlist.entryCount ?? 0
  // The window's geometry reads the same stored density (`useVirtualTable`).
  const [density, setDensity] = useNestedGridDensity(artwork)
  const entries = useVirtualTable({
    queryKey: [
      ...libraryPlaylistEntriesKey(playlist.id),
      total,
      playlist.updatedAt,
    ],
    pageSize: ENTRY_PAGE_SIZE,
    enabled: total > 0,
    presentation: {
      view,
      mediaType: artwork,
      tagsLine: 'above-compact',
      listHead: true,
    },
    fitDetail: view !== 'table',
    loadPage: async (page, size, signal) => {
      const result = await fetchLibraryPlaylistEntries(
        apiBaseUrl,
        playlist.id,
        page,
        size,
        signal,
      )
      return {
        items: libraryPlaylistEntryRows(result).flatMap((row) =>
          row.library === 'tracks' ? [] : [row],
        ),
        hasMore: result.hasMore,
        totalCount: total,
      }
    },
  })
  const most =
    library === 'albums' && view === 'list'
      ? albumListMaximum(entries.firstPage, (entry) =>
          entry.library === 'albums' ? albumPlays(entry.item) : undefined,
        )
      : undefined
  const filtering = useDetailListFiltering(
    libraryBrowsePaths[library],
    addFilter,
  )
  const available = itemEntryColumns(library)
  const columns = useTableColumns(`library-playlist-${library}`, available)
  const visible = available.filter(({ key }) => columns.visible(key))
  const layout = columns.layout(visible.map(({ key }) => key))
  const columnOptions = view === 'table' ? columns.options : null
  const label = libraryItemsTitle(library)
  const empty = `No ${nouns.other}.`
  const pending = !entries.hasTotal
  const compact = density === 'compact'
  const mixes = library === 'mixes'

  function more(entry: ItemEntryRow, place?: 'tile' | 'row') {
    return (
      <ItemMore
        library={entry.library}
        item={{ id: entry.item.id, title: entry.item.title }}
        playlist={{
          kind: 'library',
          id: playlist.id,
          onRemove: () =>
            void actions.removeEntry(playlist, {
              id: entry.id,
              title: entry.item.title,
            }),
        }}
        place={place}
      />
    )
  }

  /** Play and Add to queue, then More, for an album; More alone otherwise. */
  function play(entry: ItemEntryRow, index: number, place: 'tile' | 'row') {
    if (entry.library !== 'albums') return more(entry, place)
    const album = entry.item
    const Controls = place === 'tile' ? TilePlayControls : AlbumInlinePlayButton
    return (
      <Controls
        album={album}
        source={() =>
          createLibraryPlaylistPlaybackSource({
            apiBaseUrl,
            id: playlist.id,
            library: 'albums',
            href,
            label: playlist.name,
            metadata: { detail: libraryItemCount('albums', total) },
            total,
            startIndex: index,
            initialItem: album,
          })
        }
        more={more(entry)}
      />
    )
  }

  function playing(entry: ItemEntryRow) {
    return (
      entry.library === 'albums' &&
      playback.current?.albumId === entry.item.id &&
      playback.snapshot !== null &&
      !playback.snapshot.paused
    )
  }

  function mediaIdentity({ item }: MediaEntryRow) {
    return {
      kind: item.mediaType,
      id: item.id,
      title: item.title,
      artworkUrl: item.artworkUrl,
    }
  }

  function subscriptionIdentity({ library, item }: SubscriptionEntryRow) {
    return {
      kind: libraryDetailKinds[library],
      id: item.id,
      title: item.title,
      artworkUrl: subscriptionArtworkUrl(item),
      contain: item.type === 'spotify',
    }
  }

  function mediaTags(item: MediaEntryRow['item'], max: number) {
    return (
      <BrowseTagBadges
        tags={item.tags.map((tag) => tag.name)}
        artistTags={item.mediaType === 'album' ? item.artistTags : undefined}
        onFilter={filtering.onFilter}
        filterHref={filtering.filterHref}
        max={max}
      />
    )
  }

  function subscriptionTags(item: SubscriptionEntryRow['item']) {
    return (
      <SubscriptionBrowseTags
        item={item}
        onFilter={filtering.onFilter}
        filterHref={filtering.filterHref}
      />
    )
  }

  /** The entry as its library's Browse card or list row. */
  function renderItem(entry: ItemEntryRow, index: number) {
    const grid = view === 'grid'
    const position = `#${formatCount(entry.position)} · `
    switch (entry.library) {
      case 'albums':
      case 'films': {
        const { item } = entry
        const year = item.releaseDate?.slice(0, 4)
        const creators = mediaCreatorCredits(item).length ? (
          <MediaCreatorLinks item={item} filterHref={filtering.filterHref} />
        ) : null
        if (grid)
          return (
            <MediaCard
              item={mediaIdentity(entry)}
              index={index}
              playing={playing(entry)}
              badge={needsId(item) ? 'Needs ID' : undefined}
              play={play(entry, index, 'tile')}
              by={
                <>
                  {position}
                  {creators ?? <EmptyValue />}
                </>
              }
              meta={<span>{year ?? <EmptyValue />}</span>}
              tags={
                compact
                  ? undefined
                  : mediaTags(item, item.mediaType === 'film' ? 1 : 2)
              }
            />
          )
        const number = mediaField(
          item,
          item.mediaType === 'album' ? 'scrobbles' : 'runtimeMinutes',
        )
        const added = mediaField(item, 'dateAdded')
        return (
          <MediaListRow
            item={mediaIdentity(entry)}
            index={index}
            playing={playing(entry)}
            by={
              <>
                {position}
                {creators}
                {creators && year ? ' · ' : null}
                {year}
                {needsId(item) && (
                  <>
                    {' '}
                    <Pill tone="attention">Needs ID</Pill>
                  </>
                )}
              </>
            }
            play={play(entry, index, 'row')}
            tags={mediaTags(item, 3)}
            meta={
              <>
                <RowValue kind="rating">
                  <MediaHeadlineRating item={item} />
                </RowValue>
                <RowValue
                  kind="num"
                  meter={scrobbleMeter(albumPlays(item), most, 'album')}
                >
                  {number && (
                    <MediaBrowseValue
                      item={item}
                      field={number}
                      onFilter={filtering.onFilter}
                      filterHref={filtering.filterHref}
                    />
                  )}
                </RowValue>
                <RowValue kind="date">
                  {added && (
                    <span title={item.dateAddedSource ?? undefined}>
                      <MediaBrowseValue
                        item={item}
                        field={added}
                        onFilter={filtering.onFilter}
                        filterHref={filtering.filterHref}
                      />
                    </span>
                  )}
                </RowValue>
              </>
            }
          />
        )
      }
      case 'subscriptions':
      case 'mixes': {
        const { item } = entry
        const duration = formatSubscriptionDuration(item)
        if (grid)
          return (
            <SubscriptionCard
              item={subscriptionIdentity(entry)}
              index={index}
              play={play(entry, index, 'tile')}
              badge={mixes || duration === EMPTY_VALUE ? undefined : duration}
              by={
                <>
                  {position}
                  <SubscriptionSourceLink item={item} />
                </>
              }
              meta={<SubscriptionCardMeta item={item} compact={compact} />}
              tags={compact ? undefined : subscriptionTags(item)}
            />
          )
        return (
          <SubscriptionListRow
            item={subscriptionIdentity(entry)}
            index={index}
            by={
              <>
                {position}
                <SubscriptionSourceLink item={item} />
              </>
            }
            play={play(entry, index, 'row')}
            tags={subscriptionTags(item)}
            published={formatSubscriptionPublished(
              item.publishedAt,
              item.publishedPrecision,
            )}
            duration={duration}
            views={
              mixes
                ? undefined
                : item.type === 'youtube' && item.viewCount !== null
                  ? formatCount(item.viewCount)
                  : EMPTY_VALUE
            }
          />
        )
      }
    }
  }

  /** One table cell: an entry value, or the library's Browse cell. */
  function renderCell(
    entry: ItemEntryRow,
    column: ItemEntryColumn,
    index: number,
  ) {
    if (column.key === 'position') return formatCount(entry.position)
    if (column.key === 'added') return <AddedCell value={entry.addedAt} />
    const { field } = column
    if (!field) return <EmptyValue />
    switch (entry.library) {
      case 'albums':
      case 'films': {
        const { item } = entry
        return field.key === 'title' ? (
          <MediaTableTitle
            item={mediaIdentity(entry)}
            notes={needsId(item) && <Pill tone="attention">Needs ID</Pill>}
            play={play(entry, index, 'row')}
          />
        ) : (
          <MediaBrowseValue
            item={item}
            field={field}
            onFilter={filtering.onFilter}
            filterHref={filtering.filterHref}
          />
        )
      }
      case 'subscriptions':
      case 'mixes':
        return field.key === 'title' ? (
          <SubscriptionTableTitle
            item={subscriptionIdentity(entry)}
            play={play(entry, index, 'row')}
          />
        ) : (
          <SubscriptionBrowseValue
            item={entry.item}
            field={field}
            onFilter={filtering.onFilter}
            filterHref={filtering.filterHref}
          />
        )
    }
  }

  /** A cell's tooltip, as the library's Browse table gives it. */
  function cellTitle(entry: ItemEntryRow, column: ItemEntryColumn) {
    const { field } = column
    if (!field) return undefined
    switch (entry.library) {
      case 'albums':
      case 'films':
        return field.key === 'dateAdded'
          ? (entry.item.dateAddedSource ?? undefined)
          : undefined
      case 'subscriptions':
      case 'mixes':
        return subscriptionCellText(entry.item, field)
    }
  }

  const listHead =
    library === 'albums' || library === 'films' ? (
      <MediaListHead library={library} />
    ) : (
      <ListHead
        title="Title"
        tags="Tags"
        playWidth={24}
        meta={
          <>
            <RowValue kind="date">
              {subscriptionLibraryLabels[library].published}
            </RowValue>
            <RowValue kind="num">Duration</RowValue>
            {!mixes && <RowValue kind="num">Views</RowValue>}
          </>
        }
      />
    )

  return (
    <>
      <BrowseToolbar
        view={view}
        onViewChange={onViewChange}
        density={{ value: density, onChange: setDensity }}
        filters={
          columnOptions && (
            <BrowseColumnsSection>{columnOptions}</BrowseColumnsSection>
          )
        }
        count={
          entries.hasTotal ? formatItemCount(entries.total, nouns) : undefined
        }
        compact
      />
      {entries.isError && (
        <Notice tone="danger">
          {`Could not load ${nouns.other}.`}{' '}
          <ReadButton size="xs" read={entries.retry}>
            Retry
          </ReadButton>
        </Notice>
      )}
      {view !== 'table' ? (
        <NestedMediaCards
          window={entries}
          view={view}
          mediaType={artwork}
          label={label}
          className="dtl-entries"
          busy={pending}
          empty={!entries.isError ? empty : undefined}
          browseList
          head={listHead}
          renderItem={renderItem}
        />
      ) : (
        <SecondaryTableScroll
          ref={entries.scroller}
          onScroll={entries.onScroll}
          className="dtl-entries"
          role="region"
          aria-label={label}
          aria-busy={pending}
          data-inspector-scroll=""
        >
          <table
            className="ds-table"
            aria-label={label}
            aria-rowcount={pending ? undefined : entries.total + 1}
            {...layout.table}
          >
            {layout.colgroup}
            <TableHeader>
              <TableRow>
                {visible.map((column) => (
                  <TableHead
                    key={column.key}
                    align={itemColumnAlign(library, column)}
                    sticky={columnSticky(column)}
                    stickyEdge={column.key === 'title'}
                    resizer={columns.resizer(column.key)}
                  >
                    {column.label}
                  </TableHead>
                ))}
              </TableRow>
            </TableHeader>
            <TableBody>
              {!entries.total && !pending && !entries.isError && (
                <TableState colSpan={columns.count}>{empty}</TableState>
              )}
              <SecondaryVirtualRows
                window={entries}
                colSpan={columns.count}
                renderRow={(entry, index) => (
                  <TableRow
                    key={entry.id}
                    aria-rowindex={index + 2}
                    data-state={playing(entry) ? 'playing' : undefined}
                  >
                    {visible.map((column) => (
                      <TableCell
                        key={column.key}
                        align={itemColumnAlign(library, column)}
                        sticky={columnSticky(column)}
                        stickyEdge={column.key === 'title'}
                        className={
                          column.key === 'position' ? 'ds-muted' : undefined
                        }
                        title={cellTitle(entry, column)}
                      >
                        {renderCell(entry, column, index)}
                      </TableCell>
                    ))}
                  </TableRow>
                )}
              />
            </TableBody>
          </table>
        </SecondaryTableScroll>
      )}
    </>
  )
}

/** Position pins at the start and the title beside it, as in Browse. */
function columnSticky(column: ItemEntryColumn) {
  if (column.key === 'position') return 0
  return column.key === 'title' ? positionWidth : undefined
}

/** Albums and Films Browse's list labels: rating, one number and the date added. */
export function MediaListHead({
  library,
  tags = 'Tags',
  action,
}: {
  library: MediaEntryRow['library']
  /** The label over the rows' tags column. */
  tags?: string
  /** Reserve the trailing slot when rows carry an action. */
  action?: boolean
}) {
  const album = library === 'albums'
  const fields = album ? albumBrowseFields : filmBrowseFields
  const label = (key: string) =>
    fields.find((field) => field.key === key)?.label
  const rating = fields.find(
    (field) => field.key === mediaHeadlineRatingKey[album ? 'album' : 'film'],
  )
  return (
    <ListHead
      title={album ? 'Album' : 'Film'}
      tags={tags}
      playWidth={album ? 50 : 24}
      action={action}
      meta={
        <>
          <RowValue kind="rating">
            {rating && mediaColumnLabel(rating)}
          </RowValue>
          <RowValue kind="num">
            {label(album ? 'scrobbles' : 'runtimeMinutes')}
          </RowValue>
          <RowValue kind="date">{label('dateAdded')}</RowValue>
        </>
      }
    />
  )
}
