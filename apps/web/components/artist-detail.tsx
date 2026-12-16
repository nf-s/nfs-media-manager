'use client'

import { BrowseSelectVisible } from './browse-selection'
import { rowSelectionWidth } from './merge-bar'
import { TrackSelectionBar, SelectableTrackRow } from './track-merge-bar'
import { useLocalTrackSelection } from '@/hooks/useTrackSelection'

import { ReadButton } from '@/components/read-button'
import Link from 'next/link'
import { useContext, useEffect, useState, type ReactNode } from 'react'
import { useDetailPerformance } from '@/hooks/useDetailPerformance'
import { useDetailPlaceholder } from '@/hooks/useDetailPlaceholder'
import { usePlaceholderCrumb } from '@/hooks/usePlaceholderCrumb'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import type { z } from 'zod'
import { UserRound } from 'lucide-react'
import type { BrowseField } from '@repo/schemas/browse'
import {
  ArtistAlbumPageSchema,
  ArtistDetailSchema,
  ArtistTrackPageSchema,
  type ArtistDetail as Artist,
} from '@repo/schemas/creators'
import type { AlbumListItem } from '@repo/schemas/media'
import {
  MixSortSchema,
  SubscriptionItemPageSchema,
  getSubscriptionBrowseValues,
  mixBrowseFields,
  subscriptionLibraryLabels,
  type SubscriptionItem,
} from '@repo/schemas/subscriptions'
import { formatTagName } from '@repo/schemas/tags'
import type { TrackListItem } from '@repo/schemas/tracks'
import {
  DetailActionsSpacer,
  DetailHeader,
} from '@repo/ui/components/ds/detail-header'
import { Section, type StatItem } from '@repo/ui/components/ds/facts'
import { Notice, Skeleton } from '@repo/ui/components/ds/feedback'
import { ListHead, RowValue } from '@repo/ui/components/ds/list-row'
import { EmptyValue } from '@repo/ui/components/ds/pill'
import { BrowseActions } from '@repo/ui/components/ds/play'
import { Button } from '@repo/ui/components/ui/button'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@repo/ui/components/ui/table'
import { TabsContent } from '@repo/ui/components/ui/tabs'
import { formatCount, formatDate } from '@repo/ui/lib/format'
import { useNestedGridDensity } from '@/hooks/useGridDensity'
import { fetchApiData } from '@/utils/api'
import { sortedValueLabel } from '@/utils/browse-items'
import { detailQuery, detailRequestSignal } from '@/utils/detail-request'
import {
  artistPlaceholder,
  type ArtistPlaceholder,
} from '@/utils/detail-placeholders/artist'
import { artistBrowseHref, artistTagBrowseHref } from '@/utils/creator-browse'
import { detailPageHref } from '@/utils/detail-inspector'
import { browseStateKeys, detailBrowseHref } from '@/utils/embedded-browse'
import { mediaGridGeometry } from '@/utils/media-grid'
import { useBrowseViewport } from '@/hooks/useBrowseViewport'
import { safeRatingHref } from '@/utils/provider-ratings'
import { browseColumnAlign } from '@/utils/similar-track-browse'
import {
  defaultSubscriptionColumnsFor,
  formatSubscriptionDuration,
  formatSubscriptionPublished,
  subscriptionArtworkUrl,
  subscriptionLibraryPages,
} from '@/utils/subscriptions'
import {
  orderedTrackBrowseFields,
  trackColumnWidth,
} from '@/utils/track-browse'
import { workspaceTabLinkProps } from '@/utils/workspace-tab-destination'
import {
  ArtistProfileLinks,
  ArtistProfileSources,
} from './artist-profile-sources'
import { ArtistAlbums } from './artist-albums'
import { ArtistMergePicker } from './artist-merge-picker'
import { BrowseCardGrid } from './browse-items'
import { artistMergeAdapter } from './artist-merge-review'
import { CatalogDiscoveries, useCatalogLibraryAddition } from './catalog-detail'
import { CreatorDetailState } from './creator-detail-state'
import {
  InspectorEntryContext,
  useDetailInspector,
} from './detail-inspector-context'
import { DetailMore } from './detail-more'
import {
  CreatorLibraryTable,
  type CreatorLibraryColumn,
  type CreatorLibraryItemLayout,
} from './creator-library-table'
import {
  DetailArt,
  DetailTabs,
  FilterPill,
  useDetailTab,
  type DetailTabItem,
} from './detail-frame'
import { ItemAppearances } from './item-appearances'
import { libraryAddMenuItem, libraryItemMore } from './item-more'
import { type ListeningTabLink, useScrobbleFigures } from './listening-stats'
import { EmbeddedTrackBrowser } from './track-browser'
import { ListeningTrend } from './listening-trend'
import {
  albumListMaximum,
  albumPlays,
  ScrobbleShare,
  scrobbleMeter,
  shareColumn,
  TracksHeard,
} from './listening-meters'
import { LibraryRecordChanges } from './library-changes'
import { MetadataCoverage } from './metadata-coverage'
import MetadataSourceControl from './metadata-source-control'
import { useMerge } from './merge-bar'
import { useConfig } from './providers'
import { useTableWidths, type TableColumn } from './secondary-table'
import { BrowseTagBadges } from './browse-controls'
import { MediaCard } from './media-browse-views'
import {
  MediaCreatorLinks,
  MediaHeadlineRating,
  mediaCreatorCredits,
} from './media-browse-cells'
import { MixBrowseActions } from './mix-play-controls'
import { useMixPlayback } from './mix-playback-provider'
import { LibraryTrackPlayButton, TilePlayControls } from './play-controls'
import { usePlayback } from './playback-provider'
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
import {
  TrackBrowseCell,
  useDetailListFiltering,
  type TrackBrowseFiltering,
} from './track-browse-items'

type ArtistTab =
  | 'overview'
  | 'albums'
  | 'tracks'
  | 'mixes'
  | 'appearances'
  | 'listening'
  | 'coverage'
  | 'sources'
const artistTabs: readonly [ArtistTab, ...ArtistTab[]] = [
  'overview',
  'albums',
  'tracks',
  'mixes',
  'appearances',
  'listening',
  'coverage',
  'sources',
]
/** Playlists were a tab, then joined the Overview; they are now in Appears in. */
const artistTabAliases = {
  playlists: 'appearances',
  history: 'sources',
} satisfies Record<string, ArtistTab>

/** The Mixes library's Browse page, where a mix's values filter. */
const mixesPath = subscriptionLibraryPages.mixes.path

/** The sorts an artist's mixes take, as the server reads them. */
const artistMixSort = MixSortSchema.exclude(['relevance'])

/** Mixes Browse shows the sorted value on a card for these sorts. */
const mixCardSorts = new Set(['watchedAt', 'durationSec'])

function mixIdentity(mix: SubscriptionItem): {
  kind: 'mix'
  id: string
  title: string
  artworkUrl: string | null
  contain: boolean
} {
  return {
    kind: 'mix',
    id: mix.id,
    title: mix.title,
    artworkUrl: subscriptionArtworkUrl(mix),
    contain: mix.type === 'spotify',
  }
}

/**
 * The Mixes Browse play group: Play, Add to queue and More for a supported
 * recording, More alone otherwise.
 */
function MixPlayGroup({
  mix,
  place,
}: {
  mix: SubscriptionItem
  place: 'tile' | 'row'
}) {
  const more = libraryItemMore('mixes', mix)
  if (mix.type !== 'youtube' && mix.type !== 'spotify')
    return <MixBrowseActions item={mix} place={place} more={more} />
  return more ? <BrowseActions place={place}>{more}</BrowseActions> : null
}

/** One Mixes Browse field's column, with its label and width (BROWSE-03d). */
function mixField(key: string): BrowseField[] {
  const field = mixBrowseFields.find((item) => item.key === key)
  return field ? [field] : []
}

/**
 * Mixes Browse's default columns and its hidden Tags, drawn with its cells.
 * The sorts the server takes stay sortable; the others are plain headings.
 */
function mixColumns(
  filtering: TrackBrowseFiltering,
): CreatorLibraryColumn<SubscriptionItem>[] {
  const shown = defaultSubscriptionColumnsFor.mixes
  return [...shown, 'genre'].flatMap(mixField).map(
    (field): CreatorLibraryColumn<SubscriptionItem> => ({
      key: field.key,
      label: field.label,
      width: subscriptionColumnWidth(field),
      required: field.key === 'title',
      defaultVisible: shown.includes(field.key),
      fill: field.key === 'genre',
      align: browseColumnAlign(field),
      sortable: artistMixSort.safeParse(field.key).success ? undefined : false,
      title: (mix) => subscriptionCellText(mix, field),
      render: (mix) =>
        field.key === 'title' ? (
          <SubscriptionTableTitle
            item={mixIdentity(mix)}
            play={<MixPlayGroup mix={mix} place="row" />}
          />
        ) : (
          <SubscriptionBrowseValue item={mix} field={field} {...filtering} />
        ),
    }),
  )
}

/** A Tracks Browse column of the Overview's top tracks. */
type TopTrackColumn = TableColumn & { field: BrowseField }

/**
 * The Tracks Browse Title, Album and Scrobbles columns, with Browse labels
 * and widths. Another column joins this list.
 */
const topTrackColumns: TopTrackColumn[] = ['title', 'album', 'scrobbles']
  .flatMap((key) =>
    orderedTrackBrowseFields.filter((field) => field.key === key),
  )
  .map((field) => ({
    key: field.key,
    label: field.label,
    width: trackColumnWidth(field),
    field,
    fill: field.key === 'title',
  }))

/** The Overview's latest mixes: Mixes Browse's Title, Show and Broadcast. */
const latestMixFields = ['title', 'source', 'publishedAt'].flatMap(mixField)
const latestMixColumns: TableColumn[] = latestMixFields.map((field) => ({
  key: field.key,
  label: field.label,
  width: subscriptionColumnWidth(field),
  fill: field.key === 'title',
}))

function useOverviewList<Schema extends z.ZodTypeAny>(
  path: string,
  key: string,
  params: Record<string, string>,
  schema: Schema,
  enabled: boolean,
) {
  const { apiBaseUrl } = useConfig()
  const search = new URLSearchParams({ page: '1', ...params })
  return useQuery({
    queryKey: ['artist-overview', path, key, search.toString()],
    enabled,
    queryFn: ({ signal }) =>
      fetchApiData(apiBaseUrl, `${path}/${key}?${search}`, schema, { signal }),
  })
}

function ListState({
  pending,
  label,
  retry,
}: {
  pending: boolean
  label: string
  retry: () => Promise<unknown>
}) {
  if (pending) return <Skeleton height={64} />
  return (
    <Notice
      tone="danger"
      action={
        <ReadButton size="xs" read={retry}>
          Retry
        </ReadButton>
      }
    >
      Could not load {label}.
    </Notice>
  )
}

/**
 * The artist's mixes in the Mixes Browse card, list row and table cells,
 * newest first, with the play group for supported recordings (BROWSE-03d).
 */
function ArtistMixes({ id, path }: { id: string; path: string }) {
  const filtering = useDetailListFiltering(mixesPath)
  const mixPlayback = useMixPlayback()
  const playingId = mixPlayback.playing ? mixPlayback.currentId : null

  function renderMix(
    mix: SubscriptionItem,
    { view, index, compact, sortBy }: CreatorLibraryItemLayout,
  ) {
    const tags = <SubscriptionBrowseTags item={mix} {...filtering} />
    if (view === 'grid') {
      const sortField = mixCardSorts.has(sortBy)
        ? mixBrowseFields.find((field) => field.key === sortBy)
        : undefined
      return (
        <SubscriptionCard
          item={mixIdentity(mix)}
          index={index}
          playing={mix.id === playingId}
          play={<MixPlayGroup mix={mix} place="tile" />}
          by={<SubscriptionSourceLink item={mix} />}
          meta={
            <SubscriptionCardMeta
              item={mix}
              sorted={
                sortField &&
                sortedValueLabel(
                  sortField,
                  getSubscriptionBrowseValues(mix)[sortField.key],
                )
              }
              compact={compact}
            />
          }
          tags={compact ? undefined : tags}
        />
      )
    }
    return (
      <SubscriptionListRow
        item={mixIdentity(mix)}
        index={index}
        playing={mix.id === playingId}
        by={<SubscriptionSourceLink item={mix} />}
        play={<MixPlayGroup mix={mix} place="row" />}
        tags={tags}
        published={formatSubscriptionPublished(
          mix.publishedAt,
          mix.publishedPrecision,
        )}
        duration={formatSubscriptionDuration(mix)}
      />
    )
  }

  return (
    <CreatorLibraryTable
      kind="mix"
      queryKey={['artist', id, 'mixes']}
      path={`${path}/mixes`}
      schema={SubscriptionItemPageSchema}
      columns={mixColumns(filtering)}
      items={{
        render: renderMix,
        tagsLine: 'above-compact',
        listHead: (
          <ListHead
            title="Title"
            tags="Tags"
            playWidth={mixPlayback.available ? 76 : 24}
            meta={
              <>
                <RowValue kind="date">
                  {subscriptionLibraryLabels.mixes.published}
                </RowValue>
                <RowValue kind="num">Duration</RowValue>
              </>
            }
          />
        ),
      }}
      label="mixes"
      defaultSort={{ key: 'publishedAt', direction: 'desc' }}
    />
  )
}

/**
 * The newest albums as Albums Browse cards, at Browse's card size for the
 * nested grid's density (BROWSE-10). The meta line adds the album's
 * scrobbles to Browse's year.
 */
function OverviewAlbums({
  albums,
  most,
}: {
  albums: AlbumListItem[]
  most: number | undefined
}) {
  const playback = usePlayback()
  const filtering = useDetailListFiltering('/albums')
  const [density] = useNestedGridDensity('album')
  const compact = density === 'compact'
  // Columns as Browse grids count them: compact keeps three on a phone.
  const { scroller, viewport } = useBrowseViewport()
  const grid = mediaGridGeometry({
    width: viewport.width,
    mediaType: 'album',
    density,
  })
  return (
    <div ref={scroller}>
      <BrowseCardGrid
        density={density}
        style={{
          gridTemplateColumns: `repeat(${grid.columns}, minmax(0, 1fr))`,
        }}
      >
        {albums.map((album, index) => {
          const year = album.releaseDate?.slice(0, 4)
          const count = albumPlays(album)
          const scrobbles =
            count === undefined ? undefined : `${formatCount(count)} scrobbles`
          return (
            <MediaCard
              key={album.id}
              meter={scrobbleMeter(count, most, 'album')}
              index={index}
              item={{
                kind: 'album',
                id: album.id,
                title: album.title,
                artworkUrl: album.artworkUrl,
              }}
              playing={
                playback.current?.albumId === album.id &&
                playback.snapshot !== null &&
                !playback.snapshot.paused
              }
              play={
                <TilePlayControls
                  album={album}
                  more={libraryItemMore('albums', album)}
                />
              }
              by={
                mediaCreatorCredits(album).length ? (
                  <MediaCreatorLinks
                    item={album}
                    filterHref={filtering.filterHref}
                  />
                ) : (
                  <EmptyValue />
                )
              }
              meta={
                <>
                  <span>
                    {year ?? <EmptyValue />}
                    {scrobbles && ` · ${scrobbles}`}
                  </span>
                  {!compact && <MediaHeadlineRating item={album} />}
                </>
              }
              tags={
                compact ? undefined : (
                  <BrowseTagBadges
                    tags={album.tags.map((tag) => tag.name)}
                    artistTags={album.artistTags}
                    onFilter={filtering.onFilter}
                    filterHref={filtering.filterHref}
                    max={2}
                  />
                )
              }
            />
          )
        })}
      </BrowseCardGrid>
    </div>
  )
}

/**
 * The most played tracks in the Tracks Browse table cells, with its
 * selection and selection bar, in scrobbles order.
 */
function TopTracks({
  artistId,
  tracks,
}: {
  artistId: string
  tracks: TrackListItem[]
}) {
  const filtering = useDetailListFiltering('/tracks')
  const widths = useTableWidths('artist-top-tracks', [
    ...topTrackColumns,
    shareColumn,
  ])
  const most = tracks[0]?.scrobbles
  const selected = useLocalTrackSelection(
    artistId,
    tracks.map((track) => track.id),
  )
  const layout = widths.layout([
    rowSelectionWidth,
    ...topTrackColumns.map((column) => column.key),
    shareColumn.key,
  ])
  return (
    <>
      <Table aria-label="Top tracks" {...layout.table}>
        {layout.colgroup}
        <TableHeader>
          <TableRow>
            <TableHead sticky={0}>
              <BrowseSelectVisible selection={selected.selection} />
            </TableHead>
            {topTrackColumns.map((column) => (
              <TableHead
                key={column.key}
                align={browseColumnAlign(column.field)}
                sticky={column.key === 'title' ? rowSelectionWidth : undefined}
                stickyEdge={column.key === 'title'}
                resizer={widths.resizer(column.key)}
              >
                {column.label}
              </TableHead>
            ))}
            <TableHead resizer={widths.resizer(shareColumn.key)}>
              {shareColumn.label}
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {tracks.map((track) => (
            <SelectableTrackRow
              key={track.id}
              tracks={selected}
              id={track.id}
              title={track.title}
            >
              {topTrackColumns.map((column) => (
                <TableCell
                  key={column.key}
                  align={browseColumnAlign(column.field)}
                  sticky={
                    column.key === 'title' ? rowSelectionWidth : undefined
                  }
                  stickyEdge={column.key === 'title'}
                >
                  <TrackBrowseCell
                    track={track}
                    field={column.field}
                    play={
                      <LibraryTrackPlayButton
                        track={track}
                        more={libraryItemMore('tracks', track)}
                      />
                    }
                    {...filtering}
                  />
                </TableCell>
              ))}
              <TableCell>
                <ScrobbleShare count={track.scrobbles} most={most} />
              </TableCell>
            </SelectableTrackRow>
          ))}
        </TableBody>
      </Table>
      <TrackSelectionBar selection={selected.selection} />
    </>
  )
}

/** The newest mixes in the Mixes Browse table cells, with its play group. */
function LatestMixes({ mixes }: { mixes: SubscriptionItem[] }) {
  const filtering = useDetailListFiltering(mixesPath)
  const widths = useTableWidths('artist-latest-mixes', latestMixColumns)
  const layout = widths.layout(latestMixColumns.map((column) => column.key))
  return (
    <Table aria-label="Latest mixes" {...layout.table}>
      {layout.colgroup}
      <TableHeader>
        <TableRow>
          {latestMixFields.map((field) => (
            <TableHead
              key={field.key}
              align={browseColumnAlign(field)}
              sticky={field.key === 'title' ? 0 : undefined}
              stickyEdge={field.key === 'title'}
              resizer={widths.resizer(field.key)}
            >
              {field.label}
            </TableHead>
          ))}
        </TableRow>
      </TableHeader>
      <TableBody>
        {mixes.map((mix) => (
          <TableRow key={mix.id}>
            {latestMixFields.map((field) => (
              <TableCell
                key={field.key}
                align={browseColumnAlign(field)}
                sticky={field.key === 'title' ? 0 : undefined}
                stickyEdge={field.key === 'title'}
                title={subscriptionCellText(mix, field)}
              >
                {field.key === 'title' ? (
                  <SubscriptionTableTitle
                    item={mixIdentity(mix)}
                    play={<MixPlayGroup mix={mix} place="row" />}
                  />
                ) : (
                  <SubscriptionBrowseValue
                    item={mix}
                    field={field}
                    {...filtering}
                  />
                )}
              </TableCell>
            ))}
          </TableRow>
        ))}
      </TableBody>
    </Table>
  )
}

function ArtistOverview({
  artist,
  path,
  showTab,
  tabHref,
}: {
  artist: Artist
  path: string
  showTab: (tab: ArtistTab) => void
  tabHref: (tab: ArtistTab) => string
}) {
  const { profile } = artist
  const scope: Record<string, string> =
    artist.inLibrary === false ? { libraryScope: 'all' } : {}
  const hasAlbums = artist.albumCount > 0
  const hasTracks = artist.trackCount > 0
  const hasMixes = artist.mixCount > 0
  const albums = useOverviewList(
    path,
    'albums',
    { size: '6', sortBy: 'releaseDate', direction: 'desc', ...scope },
    ArtistAlbumPageSchema,
    hasAlbums,
  )
  const albumMaximum = albumListMaximum(albums.data, albumPlays)
  const topAlbum = useOverviewList(
    path,
    'albums',
    { size: '1', sortBy: 'scrobbles', direction: 'desc', ...scope },
    ArtistAlbumPageSchema,
    hasAlbums && !!albums.data && albumMaximum === undefined,
  )
  const tracks = useOverviewList(
    path,
    'tracks',
    { size: '5', sortBy: 'scrobbles', direction: 'desc', ...scope },
    ArtistTrackPageSchema,
    hasTracks,
  )
  const mixes = useOverviewList(
    path,
    'mixes',
    { size: '5', sortBy: 'publishedAt', direction: 'desc' },
    SubscriptionItemPageSchema,
    hasMixes,
  )
  const library = hasAlbums ? 'albums' : 'tracks'
  return (
    <>
      {profile.summary && (
        <Section title="About">
          <p className="dtl-text">{profile.summary}</p>
        </Section>
      )}
      {hasAlbums && (
        <Section
          title="Albums"
          note={formatCount(artist.albumCount)}
          aside={
            <>
              <Button
                {...workspaceTabLinkProps(tabHref('albums'), 'All albums')}
                variant="link"
                size="xs"
                onClick={() => showTab('albums')}
              >
                All albums
              </Button>
              <Link
                href={detailBrowseHref(
                  artistBrowseHref('albums', artist.id),
                  artist.inLibrary,
                )}
              >
                Show in Albums
              </Link>
            </>
          }
        >
          {albums.data ? (
            <OverviewAlbums
              albums={albums.data.items}
              most={albumMaximum ?? albumPlays(topAlbum.data?.items[0])}
            />
          ) : (
            <ListState
              pending={albums.isPending}
              label="albums"
              retry={() => albums.refetch()}
            />
          )}
        </Section>
      )}
      {hasTracks && (
        <Section
          title="Top tracks"
          note={formatCount(artist.trackCount)}
          aside={
            <>
              <Button
                {...workspaceTabLinkProps(tabHref('tracks'), 'All tracks')}
                variant="link"
                size="xs"
                onClick={() => showTab('tracks')}
              >
                All tracks
              </Button>
              <Link
                href={detailBrowseHref(
                  artistBrowseHref('tracks', artist.id),
                  artist.inLibrary,
                )}
              >
                Show in Tracks
              </Link>
            </>
          }
        >
          <TracksHeard
            heard={artist.heardTrackCount}
            total={artist.trackCount}
          />
          {tracks.data ? (
            <TopTracks artistId={artist.id} tracks={tracks.data.items} />
          ) : (
            <ListState
              pending={tracks.isPending}
              label="tracks"
              retry={() => tracks.refetch()}
            />
          )}
        </Section>
      )}
      {hasMixes && (
        <Section
          title="Latest mixes"
          note={formatCount(artist.mixCount)}
          aside={
            <Button
              {...workspaceTabLinkProps(tabHref('mixes'), 'All mixes')}
              variant="link"
              size="xs"
              onClick={() => showTab('mixes')}
            >
              All mixes
            </Button>
          }
        >
          {mixes.data ? (
            <LatestMixes mixes={mixes.data.items} />
          ) : (
            <ListState
              pending={mixes.isPending}
              label="mixes"
              retry={() => mixes.refetch()}
            />
          )}
        </Section>
      )}
      {profile.tags.length > 0 && (
        <Section title="Tags">
          <span className="ds-pills" data-wrap="">
            {profile.tags.map((tag) => (
              <FilterPill
                key={tag}
                label={formatTagName(tag)}
                href={detailBrowseHref(
                  artistTagBrowseHref(library, tag),
                  artist.inLibrary,
                )}
                title={`Filter ${library} by artist tag ${formatTagName(tag)}`}
                action={
                  <MetadataSourceControl
                    field="artistTag"
                    name={tag}
                    resource={{ kind: 'artist', id: artist.id }}
                  />
                }
              />
            ))}
          </span>
        </Section>
      )}
    </>
  )
}

function tracksFact(count: number) {
  return `${formatCount(count)} ${count === 1 ? 'track' : 'tracks'}`
}

/**
 * The artist's header. A list row has no profile, kept names, provider
 * links or actions; those come with the API's record, along with
 * the playlist total and the links to Listening and Appears in.
 */
function ArtistDetailHeader({
  artist,
  profile,
  keptNames = [],
  listening,
  playlists,
  links,
  actions,
}: {
  artist: Pick<
    ArtistPlaceholder,
    | 'id'
    | 'name'
    | 'artworkUrl'
    | 'inLibrary'
    | 'albumCount'
    | 'trackCount'
    | 'createdAt'
  >
  profile?: Pick<Artist['profile'], 'artworkUrl' | 'name' | 'country' | 'type'>
  keptNames?: Artist['keptNames']
  listening?: ListeningTabLink
  playlists?: StatItem
  links?: ReactNode
  actions?: ReactNode
}) {
  const figures = useScrobbleFigures(
    'artist',
    artist.id,
    [
      {
        label: 'added',
        value:
          artist.inLibrary === false ? (
            <EmptyValue />
          ) : (
            formatDate(artist.createdAt)
          ),
        labelFirst: true,
      },
      playlists ?? { label: 'playlists', value: <EmptyValue /> },
    ],
    listening,
  )
  const artwork = safeRatingHref(
    profile?.artworkUrl ?? artist.artworkUrl ?? undefined,
  )
  return (
    <DetailHeader
      art={
        <DetailArt
          src={artwork}
          ratio="round"
          fallback={<UserRound className="ds-i" aria-hidden="true" />}
        />
      }
      kind="Artist"
      scrollFactsLabel="Artist facts"
      title={artist.name}
      by={
        profile?.name && profile.name !== artist.name
          ? `Profile: ${profile.name}`
          : undefined
      }
      facts={[
        artist.inLibrary === false ? 'Outside library' : undefined,
        profile?.country,
        profile?.type,
        `${formatCount(artist.albumCount)} ${artist.albumCount === 1 ? 'album' : 'albums'}`,
        tracksFact(artist.trackCount),
        keptNames.length
          ? `Also known as ${keptNames.map(({ name }) => `“${name}”`).join(', ')}`
          : undefined,
      ]}
      figures={figures}
      links={links}
      actions={actions}
    />
  )
}

/**
 * The detail before the API's record arrives: the header and figures of the
 * artist's list row, with the rest loading or failed. Nothing
 * here writes: the library action, More, the tabs and the Mixes count come
 * with the record.
 */
function ArtistPlaceholderView({
  artist,
  failed,
  retry,
}: {
  artist: ArtistPlaceholder
  failed: boolean
  retry: () => Promise<unknown>
}) {
  usePlaceholderCrumb({ title: artist.name })
  return (
    <article className="dtl-detail">
      {failed && <CreatorDetailState partial retry={retry} subject="artist" />}
      <ArtistDetailHeader artist={artist} />
      {!failed && (
        <CreatorDetailState partial pending retry={retry} subject="artist" />
      )}
    </article>
  )
}

/** The page of the artist a merged name was merged into, keeping the page's view. */
export function keptArtistHref(
  keptId: string,
  location: { search: string; hash: string },
) {
  return `${detailPageHref({ kind: 'artist', id: keptId }, new URLSearchParams(location.search))}${location.hash}`
}

export function ArtistDetail({ id: requestedId }: { id: string }) {
  const { apiBaseUrl } = useConfig()
  const client = useQueryClient()
  const drawer = useContext(InspectorEntryContext)
  const navigation = useDetailInspector()
  const { tab, setTab, tabHref } = useDetailTab(artistTabs, {
    aliases: artistTabAliases,
    // Each tab's list has its own search, filters, sort and view.
    reset: browseStateKeys,
  })
  // A merged name answers with the artist it was merged into, which the page then shows.
  const [shown, setShown] = useState({ requestedId, id: requestedId })
  if (shown.requestedId !== requestedId)
    setShown({ requestedId, id: requestedId })
  const id = shown.requestedId === requestedId ? shown.id : requestedId
  const path = `/api/v1/artists/${encodeURIComponent(id)}`
  const query = useQuery({
    queryKey: ['artist', id],
    queryFn: ({ signal }) =>
      fetchApiData(
        apiBaseUrl,
        `${path}?includeHistory=false`,
        ArtistDetailSchema,
        { signal: detailRequestSignal(signal) },
      ),
    ...detailQuery,
  })
  const placeholder = useDetailPlaceholder(
    artistPlaceholder,
    id,
    query.data === undefined,
  )
  useDetailPerformance('artists', id, query)
  /** Shows another artist in place of this one, replacing the URL. */
  function showArtist(nextId: string) {
    if (drawer && navigation) {
      navigation.replace({
        kind: 'artist',
        id: nextId,
        view: drawer.active?.view,
      })
      return
    }
    setShown({ requestedId, id: nextId })
    window.history.replaceState(
      null,
      '',
      keptArtistHref(nextId, window.location),
    )
  }
  const [mergeArtistId, setMergeArtistId] = useState<string | null>(null)
  const merge = useMerge(artistMergeAdapter, {
    requireReview: true,
    onMerge: (change) => {
      if (change.target && change.target.id !== id) showArtist(change.target.id)
    },
  })
  const loaded = query.data
  const library = useCatalogLibraryAddition({
    id: loaded?.id ?? id,
    kind: 'artist',
    title: loaded?.name ?? '',
    inLibrary: loaded?.inLibrary ?? true,
  })
  useEffect(() => {
    if (!loaded || loaded.id === id) return
    client.setQueryData(['artist', loaded.id], loaded)
    showArtist(loaded.id)
  })
  if (!query.data)
    return placeholder ? (
      <ArtistPlaceholderView
        artist={placeholder}
        failed={query.isError}
        retry={() => query.refetch()}
      />
    ) : (
      <CreatorDetailState
        pending={query.isPending}
        retry={query.refetch}
        subject="artist"
      />
    )
  const outside = query.data.inLibrary === false
  const artist = outside
    ? {
        ...query.data,
        albumCount: query.data.albumCount + query.data.outsideAlbumCount,
        trackCount: query.data.trackCount + query.data.outsideTrackCount,
        // The stored heard count measures library tracks only.
        heardTrackCount: undefined,
      }
    : query.data
  const allTabs: DetailTabItem<ArtistTab>[] = [
    { value: 'overview', label: 'Overview' },
    { value: 'albums', label: 'Albums', count: artist.albumCount },
    { value: 'tracks', label: 'Tracks', count: artist.trackCount },
    { value: 'mixes', label: 'Mixes', count: artist.mixCount },
    { value: 'appearances', label: 'Appears in' },
    { value: 'listening', label: 'Listening' },
    { value: 'coverage', label: 'Coverage' },
    { value: 'sources', label: 'Sources' },
  ]
  // Mixes is shown only for an artist with mixes.
  const tabs = allTabs.filter(
    (item) => item.value !== 'mixes' || artist.mixCount > 0,
  )
  const shownTab = tab === 'mixes' && artist.mixCount === 0 ? 'overview' : tab
  return (
    <article className="dtl-detail">
      {query.isRefetchError && (
        <CreatorDetailState stale retry={query.refetch} subject="artist" />
      )}
      <ArtistDetailHeader
        artist={artist}
        profile={artist.profile}
        keptNames={artist.keptNames}
        listening={{
          href: tabHref('listening'),
          onOpen: () => setTab('listening'),
        }}
        playlists={{
          label: artist.playlistCount === 1 ? 'playlist' : 'playlists',
          value: formatCount(artist.playlistCount),
          open: {
            href: tabHref('appearances'),
            label: 'Open Appears in',
            onOpen: () => setTab('appearances'),
          },
        }}
        links={
          <ArtistProfileLinks
            snapshots={artist.providers}
            identifiers={artist.identifiers}
          />
        }
        actions={
          <>
            {library.error}
            <DetailActionsSpacer />
            <DetailMore
              crumb={{ title: artist.name }}
              feedback={library.addition?.feedback ?? merge.feedback}
              items={[
                ...(library.addition
                  ? [libraryAddMenuItem(library.addition)]
                  : []),
                {
                  label: 'Merge with…',
                  disabled: merge.pending,
                  onSelect: () => {
                    merge.clearError()
                    setMergeArtistId(artist.id)
                  },
                },
              ]}
            />
          </>
        }
      />
      {mergeArtistId === artist.id && (
        <ArtistMergePicker
          artist={artist}
          onClose={() => setMergeArtistId(null)}
          onPick={(candidateId) => {
            setMergeArtistId(null)
            void merge.merge([artist.id, candidateId])
          }}
        />
      )}
      {merge.dialog}
      {merge.error && !merge.review && (
        <Notice tone="danger">{merge.error}</Notice>
      )}
      {merge.result}
      <DetailTabs
        label="Artist details"
        value={shownTab}
        onChange={setTab}
        tabs={tabs}
        reset={browseStateKeys}
      >
        <TabsContent value="overview">
          <ArtistOverview
            artist={artist}
            path={path}
            showTab={(next) => setTab(next)}
            tabHref={tabHref}
          />
        </TabsContent>
        <TabsContent value="albums">
          <ArtistAlbums
            key={artist.id}
            artistId={artist.id}
            outsideParent={outside}
            showSources={() => setTab('sources')}
          />
        </TabsContent>
        <TabsContent value="tracks">
          <EmbeddedTrackBrowser
            creator={{ creatorId: artist.id }}
            artist={{
              name: artist.name,
              artworkUrl:
                safeRatingHref(
                  artist.profile.artworkUrl ?? artist.artworkUrl ?? undefined,
                ) ?? null,
            }}
            outsideParent={outside}
            storage="artist-tracks"
          />
        </TabsContent>
        {artist.mixCount > 0 && (
          <TabsContent value="mixes">
            <ArtistMixes id={id} path={path} />
          </TabsContent>
        )}
        <TabsContent value="appearances">
          <ItemAppearances key={artist.id} subject="artist" id={artist.id} />
        </TabsContent>
        <TabsContent value="listening">
          <TracksHeard
            heard={artist.heardTrackCount}
            total={artist.trackCount}
          />
          <ListeningTrend kind="artist" id={artist.id} />
        </TabsContent>
        <TabsContent value="coverage">
          <MetadataCoverage kind="artist" id={artist.id} />
        </TabsContent>
        <TabsContent value="sources">
          <CatalogDiscoveries id={artist.id} kind="artist" />
          <ArtistProfileSources
            id={artist.id}
            snapshots={artist.providers}
            identifiers={artist.identifiers}
          />
          <LibraryRecordChanges
            key={`changes-${artist.id}`}
            kind="artist"
            recordId={artist.id}
            onResolved={showArtist}
          />
        </TabsContent>
      </DetailTabs>
    </article>
  )
}
