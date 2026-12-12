'use client'

import { useLocalTrackSelection } from '@/hooks/useTrackSelection'
import {
  TrackSelectionBar,
  trackListSelection,
  type LocalTracks,
} from './track-merge-bar'

import type { ReactNode } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useRouter } from 'next/navigation'
import type { BrowseFilter } from '@repo/schemas/browse'
import {
  RefreshMixMetadataResultSchema,
  SubscriptionItemPatchSchema,
  SubscriptionItemSchema,
  subscriptionLibraryLabels,
  subscriptionLibraryOf,
  subscriptionTypeLabels,
  type SubscriptionItem,
  type SubscriptionLibrary,
} from '@repo/schemas/subscriptions'
import type { TrackListItem } from '@repo/schemas/tracks'
import { Radio, Tv } from 'lucide-react'
import {
  DetailActionsSpacer,
  DetailHeader,
} from '@repo/ui/components/ds/detail-header'
import { Facts, Section, Stats } from '@repo/ui/components/ds/facts'
import { Notice } from '@repo/ui/components/ds/feedback'
import { List, ListRow, RowTitle } from '@repo/ui/components/ds/list-row'
import { PlayHeaderButtons } from '@repo/ui/components/ds/play'
import { mutationFeedback } from '@repo/ui/components/ui/button'
import { TabsContent } from '@repo/ui/components/ui/tabs'
import { EMPTY_VALUE, formatCount, formatDate } from '@repo/ui/lib/format'
import { DetailLink } from './detail-link'
import { MixArtistPills } from './mix-artist-pills'
import { CreatorDetailState } from './creator-detail-state'
import { DetailMore } from './detail-more'
import { useMixPlayControls } from './mix-play-controls'
import { WatchedToggle } from './watched-button'
import {
  DetailArt,
  DetailTabs,
  FilterPill,
  OpenAtProvider,
  useDetailTab,
} from './detail-frame'
import { ProviderSources } from './provider-sources'
import { CatalogDiscoveries, useCatalogLibraryAddition } from './catalog-detail'
import { formatCount as formatYoutubeCount } from '@/utils/youtube'
import {
  formatSubscriptionDuration,
  formatSubscriptionPublished,
  subscriptionArtworkUrl,
  subscriptionLibraryPages,
  subscriptionsHref,
  subscriptionTypeFilter,
} from '@/utils/subscriptions'
import type { BrowseFilterHref } from '@/utils/browse-items'
import { maximumTrackScrobbles } from '@/utils/track-browse'
import { fetchApiData } from '@/utils/api'
import { detailQuery, detailRequestSignal } from '@/utils/detail-request'
import type { MixItem } from '@/utils/mix-queue'
import {
  mixPlaceholder,
  subscriptionItemPlaceholder,
  type SubscriptionItemPlaceholder,
} from '@/utils/detail-placeholders/subscription-item'
import { useBrowseViewport } from '@/hooks/useBrowseViewport'
import { useDetailPlaceholder } from '@/hooks/useDetailPlaceholder'
import { usePhoneWidth } from '@/hooks/useGridDensity'
import { compactListWidth } from '@/hooks/useVirtualTable'
import { usePlaceholderCrumb } from '@/hooks/usePlaceholderCrumb'
import { useConfig } from './providers'
import ServiceIconLinks from './service-icon-links'
import { MediaThumb } from './media-artwork'
import { ItemPlaylistsSection, useItemAddToPlaylist } from './item-playlists'
import { errorMessage } from './lastfm-sync'
import { libraryItemMore } from './item-more'
import { LibraryTrackPlayButton } from './play-controls'
import { TrackBrowseRow, useDetailListFiltering } from './track-browse-items'
import { TrackListHead } from './track-browse-views'
import { trackTitleActions } from './track-entries-table'

type AddToPlaylist = ReturnType<typeof useItemAddToPlaylist>
type LibraryAdditionState = ReturnType<typeof useCatalogLibraryAddition>

type ItemTab = 'overview' | 'sources'
const itemTabs: readonly [ItemTab, ...ItemTab[]] = ['overview', 'sources']

/** A video or episode in Subscriptions, or a mix in Mixes. */
export function SubscriptionItemDetails({
  id,
  library = 'subscriptions',
  initialItem,
  onFilter,
  filterHref = (filter) => subscriptionsHref([filter], library),
}: {
  id: string
  library?: SubscriptionLibrary
  initialItem?: SubscriptionItem
  onFilter?: (filter: BrowseFilter) => void
  filterHref?: BrowseFilterHref
}) {
  const { apiBaseUrl } = useConfig()
  const router = useRouter()
  const mixes = library === 'mixes'
  const query = useQuery({
    queryKey: [subscriptionLibraryPages[library].collection, 'item', id],
    // A mix's tracklist is read with the detail, so its browse row stays provisional.
    initialData: mixes ? undefined : initialItem,
    placeholderData: mixes ? initialItem : undefined,
    queryFn: ({ signal }) =>
      fetchApiData(
        apiBaseUrl,
        `/api/v1/subscriptions/${encodeURIComponent(id)}`,
        SubscriptionItemSchema,
        { signal: detailRequestSignal(signal) },
      ),
    ...detailQuery,
  })
  // Only where no list row was handed in: then the query has no data yet.
  const placeholder = useDetailPlaceholder(
    mixes ? mixPlaceholder : subscriptionItemPlaceholder,
    id,
    query.data === undefined,
  )
  const filter =
    onFilter ?? ((filter) => router.push(subscriptionsHref([filter], library)))
  const subject = mixes ? 'mix' : 'item'
  if (query.data)
    return (
      <ItemDetails
        item={query.data}
        filterHref={filterHref}
        onFilter={filter}
      />
    )
  if (placeholder)
    return (
      <ItemPlaceholderView
        item={placeholder}
        subject={subject}
        failed={query.isError}
        retry={() => query.refetch()}
        onFilter={filter}
        filterHref={filterHref}
      />
    )
  return (
    <CreatorDetailState
      pending={!query.isError}
      retry={() => query.refetch()}
      subject={subject}
    />
  )
}

/**
 * The detail before the API's record arrives: the header and Overview
 * fields of the item's list row, in the Overview's order, with the rest
 * loading or failed. The mix's Artists, About and Tracklist sections come
 * with the record, along with Watched, the library action, Add to playlist,
 * More and the tabs.
 */
function ItemPlaceholderView({
  item,
  subject,
  failed,
  retry,
  onFilter,
  filterHref,
}: {
  item: SubscriptionItemPlaceholder
  subject: string
  failed: boolean
  retry: () => Promise<unknown>
  onFilter: (filter: BrowseFilter) => void
  filterHref: BrowseFilterHref
}) {
  usePlaceholderCrumb({ title: item.title })
  return (
    <article className="dtl-detail">
      {failed && <CreatorDetailState partial retry={retry} subject={subject} />}
      {item.type === 'youtube' || item.type === 'spotify' ? (
        <>
          <ItemHeader item={item} />
          <ItemOverviewFields
            item={item}
            onFilter={onFilter}
            filterHref={filterHref}
          />
        </>
      ) : (
        <>
          <MixHeader item={item} />
          <MixTagsAndDetails
            item={item}
            first
            onFilter={onFilter}
            filterHref={filterHref}
          />
        </>
      )}
      {!failed && (
        <CreatorDetailState partial pending retry={retry} subject={subject} />
      )}
    </article>
  )
}

/** Marks a video, episode or mix watched (listened) now, or not, from its header. */
function WatchedButton({ item }: { item: SubscriptionItem }) {
  const library = subscriptionLibraryOf(item.type)
  const collection = subscriptionLibraryPages[library].collection
  const { apiBaseUrl } = useConfig()
  const client = useQueryClient()
  const watched = item.watchedAt !== null
  const mutation = useMutation({
    mutationFn: (watchedAt: string | null) =>
      fetchApiData(
        apiBaseUrl,
        `/api/v1/subscriptions/${encodeURIComponent(item.id)}`,
        SubscriptionItemSchema,
        {
          method: 'PATCH',
          body: JSON.stringify(
            SubscriptionItemPatchSchema.parse({ watchedAt }),
          ),
        },
      ),
    onSuccess: (updated) => {
      client.setQueryData([collection, 'item', item.id], updated)
      void client.invalidateQueries({ queryKey: [collection] })
    },
  })
  return (
    <WatchedToggle
      label={subscriptionLibraryLabels[library].watched}
      watched={watched}
      pending={mutation.isPending}
      error={mutation.isError}
      failure={mutation.error}
      saved={mutation.isSuccess}
      nextWatched={
        mutation.variables === undefined
          ? !watched
          : mutation.variables !== null
      }
      onToggle={() =>
        mutation.mutate(watched ? null : new Date().toISOString())
      }
    />
  )
}

type VideoItem = Extract<SubscriptionItem, { type: 'youtube' | 'spotify' }>

function publishedTime(item: SubscriptionItem) {
  return (
    <time dateTime={item.publishedAt}>
      {formatSubscriptionPublished(item.publishedAt, item.publishedPrecision, {
        detail: true,
      })}
    </time>
  )
}

/** A video's or episode's header; a list row holds every field it shows. */
function ItemHeader({
  item,
  actions,
}: {
  item: VideoItem
  actions?: ReactNode
}) {
  const provider = item.type === 'youtube' ? 'YouTube' : 'Spotify'
  const duration = formatSubscriptionDuration(item)
  return (
    <DetailHeader
      art={
        <DetailArt
          src={subscriptionArtworkUrl(item)}
          ratio="video"
          badge={duration !== '-' ? duration : undefined}
          fallback={<Tv className="ds-i" aria-hidden="true" />}
        />
      }
      kind={item.type === 'youtube' ? 'Video' : 'Episode'}
      title={item.title}
      by={
        <>
          from{' '}
          <DetailLink kind="channel" id={item.sourceId}>
            {item.sourceTitle}
          </DetailLink>
        </>
      }
      facts={[
        subscriptionTypeLabels[item.type],
        publishedTime(item),
        duration !== '-' ? duration : null,
        item.type === 'youtube' && item.viewCount !== null
          ? `${formatCount(item.viewCount)} views`
          : null,
        item.watchedAt ? `Watched ${formatDate(item.watchedAt)}` : null,
        item.inLibrary === false ? 'Outside library' : null,
      ]}
      links={
        <ServiceIconLinks
          links={[
            {
              provider: item.type === 'youtube' ? 'youtube' : 'spotify',
              label: provider,
              url: item.url,
            },
          ]}
          itemTitle={item.title}
        />
      }
      actions={actions}
    />
  )
}

/** A video's or episode's Overview fields before its playlists; a list row holds them all. */
function ItemOverviewFields({
  item,
  onFilter,
  filterHref,
}: {
  item: VideoItem
  onFilter: (filter: BrowseFilter) => void
  filterHref: BrowseFilterHref
}) {
  const typeLabel = subscriptionTypeLabels[item.type]
  const duration = formatSubscriptionDuration(item)
  return (
    <>
      {item.type === 'youtube' && (
        <Section flush>
          <Stats
            items={[
              { label: 'views', value: formatYoutubeCount(item.viewCount) },
              { label: 'likes', value: formatYoutubeCount(item.likeCount) },
              {
                label: 'comments',
                value: formatYoutubeCount(item.commentCount),
              },
            ]}
          />
        </Section>
      )}
      {item.description && (
        <Section title="About">
          <p className="dtl-text">{item.description}</p>
        </Section>
      )}
      {item.tags.length > 0 && (
        <Section title="Tags">
          <span
            className="ds-pills"
            data-wrap=""
            role="group"
            aria-label="Tags"
          >
            {item.tags.map((tag) => (
              <FilterPill
                key={tag}
                label={tag}
                workspaceHref={filterHref({ field: 'genre', value: tag })}
                title={`Filter Tags: ${tag}`}
                onClick={() => onFilter({ field: 'genre', value: tag })}
              />
            ))}
          </span>
        </Section>
      )}
      <Section title="Details">
        <Facts
          items={[
            {
              label: 'Type',
              value: (
                <FilterPill
                  label={typeLabel}
                  title={`Filter Type: ${typeLabel}`}
                  onClick={() => onFilter(subscriptionTypeFilter(item.type))}
                />
              ),
            },
            { label: 'Published', value: publishedTime(item) },
            {
              label: 'Duration',
              value: duration !== '-' ? duration : EMPTY_VALUE,
            },
          ]}
        />
      </Section>
    </>
  )
}

function ItemDetails({
  item,
  onFilter,
  filterHref,
}: {
  item: SubscriptionItem
  onFilter: (filter: BrowseFilter) => void
  filterHref: BrowseFilterHref
}) {
  const { tab, setTab } = useDetailTab(itemTabs)
  const library = subscriptionLibraryOf(item.type)
  const libraryAddition = useCatalogLibraryAddition({
    id: item.id,
    kind: 'subscription-item',
    title: item.title,
    inLibrary: item.inLibrary !== false,
  })
  const addToPlaylist = useItemAddToPlaylist(
    library,
    item,
    libraryAddition.addition,
  )
  // PL-02: only an item in the library can be in a playlist.
  const playlists = item.inLibrary !== false
  if (item.type !== 'youtube' && item.type !== 'spotify')
    return (
      <MixDetails
        key={item.id}
        item={item}
        onFilter={onFilter}
        filterHref={filterHref}
        tab={tab}
        setTab={setTab}
        playlists={playlists}
        addToPlaylist={addToPlaylist}
        libraryAddition={libraryAddition}
      />
    )
  const provider = item.type === 'youtube' ? 'YouTube' : 'Spotify'
  const itemLink = { provider: item.type, label: provider, url: item.url }
  return (
    <article className="dtl-detail">
      <ItemHeader
        item={item}
        actions={
          <>
            {item.inLibrary !== false && <WatchedButton item={item} />}
            {libraryAddition.error}
            {playlists && addToPlaylist.action}
            {addToPlaylist.menuPicker}
            <DetailActionsSpacer />
            <DetailMore
              crumb={{ title: item.title }}
              feedback={libraryAddition.addition?.feedback}
              items={
                playlists || libraryAddition.addition
                  ? addToPlaylist.menuItems
                  : []
              }
            />
          </>
        }
      />
      <DetailTabs
        label="Subscription details"
        value={tab}
        onChange={setTab}
        tabs={[
          { value: 'overview', label: 'Overview' },
          { value: 'sources', label: 'Sources' },
        ]}
      >
        <TabsContent value="overview">
          <ItemOverviewFields
            item={item}
            onFilter={onFilter}
            filterHref={filterHref}
          />
          {playlists && (
            <ItemPlaylistsSection
              key={item.id}
              library={library}
              itemId={item.id}
            />
          )}
        </TabsContent>
        <TabsContent value="sources">
          <CatalogDiscoveries kind="subscription-item" id={item.id} />
          <ProviderSources
            rows={[
              {
                id: item.type,
                label: provider,
                identifier: item.id,
                links: [itemLink],
              },
            ]}
          />
        </TabsContent>
      </DetailTabs>
    </article>
  )
}

function showLink(item: MixItem) {
  return (
    <DetailLink kind="show" id={item.sourceId}>
      {item.sourceTitle}
    </DetailLink>
  )
}

/** A mix's header; a list row holds every field it shows. */
function MixHeader({
  item,
  actions,
  play,
}: {
  item: MixItem
  actions?: ReactNode
  play?: ReactNode
}) {
  const station = subscriptionTypeLabels[item.type]
  const duration = formatSubscriptionDuration(item)
  return (
    <DetailHeader
      art={
        <DetailArt
          src={subscriptionArtworkUrl(item)}
          fallback={<Radio className="ds-i" aria-hidden="true" />}
        />
      }
      kind="Mix"
      title={item.title}
      by={<>from {showLink(item)}</>}
      facts={[
        station,
        publishedTime(item),
        duration !== EMPTY_VALUE ? duration : null,
        item.watchedAt ? `Listened ${formatDate(item.watchedAt)}` : null,
        item.inLibrary === false ? 'Outside library' : null,
      ]}
      links={
        <ServiceIconLinks
          links={[{ provider: station, label: station, url: item.url }]}
          itemTitle={item.title}
        />
      }
      play={play}
      actions={actions}
    />
  )
}

/**
 * A mix's Tags and Details, which a list row holds; `first` when no Artists
 * section is above them.
 */
function MixTagsAndDetails({
  item,
  first,
  onFilter,
  filterHref,
}: {
  item: MixItem
  first: boolean
  onFilter: (filter: BrowseFilter) => void
  filterHref: BrowseFilterHref
}) {
  const station = subscriptionTypeLabels[item.type]
  const tagsTitle =
    item.tagSource === 'track'
      ? 'Track tags'
      : item.tagSource === 'artist'
        ? 'Artist tags'
        : 'Tags'
  return (
    <>
      {item.tags.length > 0 && (
        <Section title={tagsTitle} flush={first}>
          <span
            className="ds-pills"
            data-wrap=""
            role="group"
            aria-label={tagsTitle}
          >
            {item.tags.map((tag) => (
              <FilterPill
                key={tag}
                label={tag}
                workspaceHref={filterHref({ field: 'genre', value: tag })}
                title={`Filter Tags: ${tag}`}
                onClick={() => onFilter({ field: 'genre', value: tag })}
              />
            ))}
          </span>
        </Section>
      )}
      <Section title="Details" flush={first && item.tags.length === 0}>
        <Facts
          items={[
            {
              label: 'Station',
              value: (
                <FilterPill
                  label={station}
                  workspaceHref={filterHref(subscriptionTypeFilter(item.type))}
                  title={`Filter Station: ${station}`}
                  onClick={() => onFilter(subscriptionTypeFilter(item.type))}
                />
              ),
            },
            { label: 'Show', value: showLink(item) },
            { label: 'Broadcast', value: publishedTime(item) },
            { label: 'Duration', value: formatSubscriptionDuration(item) },
          ]}
        />
      </Section>
    </>
  )
}

type MixTrack = NonNullable<MixItem['tracklist']>[number]

/** The play group of a tracklist row, as Tracks Browse rows draw it. */
function mixTrackPlay(track: TrackListItem) {
  return (
    <LibraryTrackPlayButton
      track={track}
      place="row"
      more={libraryItemMore('tracks', track)}
    />
  )
}

/**
 * A mix's tracklist as the Tracks Browse List, in station order with each
 * track's position before its artists. Rows are compact on phones and at
 * 700px and below, as Browse lists are; then the duration follows in the
 * byline. A track without its Browse record keeps a plain row.
 */
function MixTracklist({
  tracklist,
  tracks,
}: {
  tracklist: readonly MixTrack[]
  tracks: LocalTracks
}) {
  const { scroller, viewport } = useBrowseViewport()
  const phone = usePhoneWidth()
  const compact = phone || viewport.width <= compactListWidth
  const filtering = useDetailListFiltering('/tracks')
  const maxScrobbles = compact
    ? undefined
    : maximumTrackScrobbles(tracklist, (entry) => entry.item?.scrobbles)
  return (
    <div ref={scroller}>
      <List compact={compact} aria-label="Tracklist">
        {!compact && <TrackListHead />}
        {tracklist.map((entry, index) =>
          entry.item ? (
            <TrackBrowseRow
              key={entry.position}
              {...trackListSelection(tracks, entry)}
              track={entry.item}
              maxScrobbles={maxScrobbles}
              index={index}
              titleActions={trackTitleActions(entry.item)}
              play={mixTrackPlay(entry.item)}
              position={entry.position}
              durationInByline={compact}
              {...filtering}
            />
          ) : (
            <ListRow
              key={entry.position}
              {...trackListSelection(tracks, entry)}
              thumb={<MediaThumb kind="track" src={null} />}
              title={
                <RowTitle>
                  <DetailLink kind="track" id={entry.id}>
                    {entry.title}
                  </DetailLink>
                </RowTitle>
              }
              by={entry.artist}
            />
          ),
        )}
      </List>
    </div>
  )
}

/** A station mix with its recording controls and station links. */
function MixDetails({
  item,
  onFilter,
  filterHref,
  tab,
  setTab,
  playlists,
  addToPlaylist,
  libraryAddition,
}: {
  item: MixItem
  onFilter: (filter: BrowseFilter) => void
  filterHref: BrowseFilterHref
  tab: ItemTab
  setTab: (tab: string) => void
  /** Whether the mix is in the library, so it can be in a playlist. */
  playlists: boolean
  addToPlaylist: AddToPlaylist
  libraryAddition: LibraryAdditionState
}) {
  const station = subscriptionTypeLabels[item.type]
  const playback = useMixPlayControls(item)
  const tracks = useLocalTrackSelection(
    item.id,
    item.tracklist?.map((track) => track.id) ?? [],
  )
  const canRefresh = item.type === 'rinse' || item.type === 'lotradio'
  const client = useQueryClient()
  const refresh = useMutation({
    mutationFn: () =>
      fetchApiData(
        '',
        `/api/v1/subscriptions/${encodeURIComponent(item.id)}/refresh-metadata`,
        RefreshMixMetadataResultSchema,
        { method: 'POST' },
      ),
    onSuccess: () =>
      Promise.all([
        client.invalidateQueries({ queryKey: ['mixes'] }),
        client.invalidateQueries({ queryKey: ['artist'] }),
      ]),
    onSettled: () =>
      client.invalidateQueries({
        queryKey: ['catalog-discoveries', 'subscription-item', item.id],
      }),
  })
  return (
    <article className="dtl-detail">
      <MixHeader
        item={item}
        play={playback && <PlayHeaderButtons {...playback} />}
        actions={
          <>
            {item.inLibrary !== false && <WatchedButton item={item} />}
            {libraryAddition.error}
            {playlists && addToPlaylist.action}
            {addToPlaylist.menuPicker}
            <DetailActionsSpacer />
            {item.audioUrl && (
              <OpenAtProvider
                label={station}
                actionLabel="Open recording"
                url={item.audioUrl}
              />
            )}
            <DetailMore
              crumb={{ title: item.title }}
              items={[
                ...(playlists || libraryAddition.addition
                  ? addToPlaylist.menuItems
                  : []),
                ...(canRefresh
                  ? [
                      {
                        label: 'Refresh station metadata',
                        disabled: refresh.isPending,
                        onSelect: () => refresh.mutate(),
                      },
                    ]
                  : []),
              ]}
              feedback={
                libraryAddition.addition?.feedback ??
                mutationFeedback(refresh, {
                  pending: `Refreshing from ${station}…`,
                  success: refresh.data?.updated
                    ? 'Station metadata updated'
                    : 'Station metadata up to date',
                  error: 'Station metadata refresh failed',
                })
              }
            />
          </>
        }
      />
      {refresh.isError && (
        <Notice tone="danger">
          {errorMessage(
            refresh.error,
            `Could not refresh metadata from ${station}`,
          )}
        </Notice>
      )}
      <DetailTabs
        label="Mix details"
        value={tab}
        onChange={setTab}
        tabs={[
          { value: 'overview', label: 'Overview' },
          { value: 'sources', label: 'Sources' },
        ]}
      >
        <TabsContent value="overview">
          {item.artists.length > 0 && (
            <Section title="Artists" flush>
              <MixArtistPills item={item} />
            </Section>
          )}
          <MixTagsAndDetails
            item={item}
            first={item.artists.length === 0}
            onFilter={onFilter}
            filterHref={filterHref}
          />
          {item.description && (
            <Section title="About">
              {/* Line breaks are kept: a station may list the tracks here, one per line. */}
              <p className="dtl-text">{item.description}</p>
            </Section>
          )}
          {item.tracklist?.length ? (
            <Section title="Tracklist">
              <MixTracklist tracklist={item.tracklist} tracks={tracks} />
              <TrackSelectionBar selection={tracks.selection} />
            </Section>
          ) : null}
          {playlists && (
            <ItemPlaylistsSection
              key={item.id}
              library="mixes"
              itemId={item.id}
            />
          )}
        </TabsContent>
        <TabsContent value="sources">
          <CatalogDiscoveries kind="subscription-item" id={item.id} />
          <ProviderSources
            rows={[
              {
                id: item.type,
                label: station,
                identifier: item.id,
                links: [{ provider: item.type, label: station, url: item.url }],
              },
            ]}
          />
        </TabsContent>
      </DetailTabs>
    </article>
  )
}
