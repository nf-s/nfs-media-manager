'use client'

import { ReadButton } from '@/components/read-button'
import {
  useEffect,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from 'react'
import {
  useMutation,
  useMutationState,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query'
import { RefreshCw } from 'lucide-react'
import {
  TidalSimilarAddResultSchema,
  TidalSimilarSchema,
  tidalSuggestionTitle,
  type TidalSimilar,
  type TidalSimilarItem,
  type TidalSimilarJob,
  type TidalSimilarKind,
  type TidalSimilarSource,
} from '@repo/schemas/tidal'
import type { TrackDetail } from '@repo/schemas/tracks'
import { Card, CardGrid, CardTitle } from '@repo/ui/components/ds/card'
import { DetailActionsSpacer } from '@repo/ui/components/ds/detail-header'
import { Section } from '@repo/ui/components/ds/facts'
import { Notice, State } from '@repo/ui/components/ds/feedback'
import { LibraryAction } from '@repo/ui/components/ds/library-action'
import {
  libraryAdditionUnavailable,
  saveLibraryAddition,
  useLibraryAddition,
} from '@/hooks/use-library-addition'
import { List, RowTitle } from '@repo/ui/components/ds/list-row'
import { EmptyValue, Pill, Pills } from '@repo/ui/components/ds/pill'
import { PlayPair } from '@repo/ui/components/ds/play'
import {
  playbackItemFeedbackKey,
  usePlaybackPair,
} from './playback-button-feedback'
import {
  SuggestionLink,
  SuggestionRow,
  SuggestionRowSkeleton,
  suggestionPlaceLabels,
} from '@repo/ui/components/ds/suggestion'
import { FilterLine, ToolbarCount } from '@repo/ui/components/ds/toolbar'
import { Button, type ButtonFeedback } from '@repo/ui/components/ui/button'
import {
  Table,
  TableBody,
  TableCell,
  TableColumns,
  columnsWidth,
  TableHead,
  TableHeader,
  TableRow,
} from '@repo/ui/components/ui/table'
import {
  formatCount,
  formatDate,
  formatItemCount,
  EMPTY_VALUE,
} from '@repo/ui/lib/format'
import {
  gridCardMin,
  fewestGridColumns,
  type GridDensity,
} from '@/utils/media-grid'
import { itemGridGeometry } from '@/utils/browse-items'
import {
  defaultTrackColumns,
  formatTrackDuration,
  orderedTrackBrowseFields,
  trackColumnWidth,
} from '@/utils/track-browse'
import { useBrowseViewport } from '@/hooks/useBrowseViewport'
import { useNestedGridDensity } from '@/hooks/useGridDensity'
import { fetchApiData } from '@/utils/api'
import { trackDetailOptions } from '@/utils/detail-queries'
import { LASTFM_SYNC_POLL_MS } from '@/utils/lastfm-sync'
import { invalidateManualMediaAddition } from '@/utils/manual-media-add'
import { clientCacheStaleTime } from '@/utils/query-cache'
import {
  libraryTrackPlayable,
  type PlayableItem,
  type PlaybackSource,
} from '@/utils/playback'
import { createSimilarTracksPlaybackSource } from '@/utils/playback-source'
import { trackAlbumReference } from '@/utils/track-album-notices'
import { trackServiceLinks } from '@/utils/track-links'
import {
  TrackCard,
  TrackListHead,
  TrackListRow,
  TrackTableTitle,
} from './track-browse-views'
import { SimilarViewSwitch, type SimilarView } from './browse-controls'
import { TrackDetailHeader } from './track-detail-header'
import { TrackSpotifyMatchAction } from './track-spotify-match-action'
import { useNestedMediaView } from './nested-media-view'
import { TrackArtistLinks } from './creator-links'
import { serviceLinks } from './service-icon-links'
import { RowMoreMenu, type DetailMenuItem } from './action-menu'
import { SpotifyAlbumReferenceLink } from './spotify-album-reference-link'
import { DetailLink } from './detail-link'
import { errorMessage } from './lastfm-sync'
import { MediaArt, MediaThumb } from './media-artwork'
import {
  AlbumReferencePlayButton,
  LibraryTrackPlayButton,
  playFromView,
  unavailableReason,
} from './play-controls'
import { ItemMore } from './item-more'
import {
  usePlaybackControls,
  usePlaybackForPlayButton,
} from './playback-provider'
import { useAnnounceLibraryAddition, useConfig } from './providers'
import {
  TidalTrackMatchReviewDialog,
  useTidalTrackMatch,
  type TidalReviewTrack,
} from './tidal-track-match'
import { TrackBrowseAlbum, TrackBrowsePlaylists } from './track-browse-cells'

const similarPath = (kind: TidalSimilarKind, id: string) =>
  `/api/v1/tidal/similar/${kind === 'album' ? 'albums' : 'tracks'}/${encodeURIComponent(id)}`
const similarKey = (kind: TidalSimilarKind, id: string) =>
  kind === 'track'
    ? ['tracks', 'tidal-similar', id]
    : ['tidal-similar', kind, id]
const plural = { album: 'albums', track: 'tracks' }
const libraryMatchLabels = {
  'tidal-id': 'TIDAL ID',
  isrc: 'ISRC',
  upc: 'UPC',
  'spotify-id': 'Spotify ID',
  'musicbrainz-core': 'MusicBrainz Core',
}
const TIDAL_TRACKS = { one: 'TIDAL track', other: 'TIDAL tracks' }

export function isActiveSimilarJob(job: TidalSimilarJob | null | undefined) {
  return job?.status === 'queued' || job?.status === 'running'
}

function anyActive(similar: TidalSimilar | undefined) {
  return Boolean(
    similar &&
    (isActiveSimilarJob(similar.matchJob) ||
      isActiveSimilarJob(similar.job) ||
      isActiveSimilarJob(similar.lookupJob)),
  )
}

/** The item's similar albums or tracks, polled while a job is at work. */
export function useTidalSimilar(
  kind: TidalSimilarKind,
  id: string,
  refreshing = false,
) {
  const { apiBaseUrl } = useConfig()
  return useQuery({
    queryKey: similarKey(kind, id),
    queryFn: ({ signal }) =>
      fetchApiData(apiBaseUrl, similarPath(kind, id), TidalSimilarSchema, {
        signal,
      }),
    // A lookup elsewhere may have supplied the ISRC or a TIDAL track ID.
    staleTime: (query) =>
      kind === 'track' && query.state.data?.matched === false
        ? 0
        : clientCacheStaleTime,
    refetchInterval: (query) =>
      refreshing || anyActive(query.state.data) ? LASTFM_SYNC_POLL_MS : false,
  })
}

/** Matches the item on TIDAL, or reads it once matched, in the request. */
export function useRefreshTidalSimilar(kind: TidalSimilarKind, id: string) {
  const { apiBaseUrl } = useConfig()
  const client = useQueryClient()
  return useMutation({
    retry: false,
    mutationFn: () =>
      fetchApiData(apiBaseUrl, similarPath(kind, id), TidalSimilarSchema, {
        method: 'POST',
      }),
    onSuccess: async (similar) => {
      const queryKey = similarKey(kind, id)
      await client.cancelQueries({ queryKey, exact: true })
      client.setQueryData(queryKey, similar)
    },
  })
}

/** An album suggestion with a Spotify match, including one already saved locally. */
export function spotifyAlbumPlayable(
  item: TidalSimilarItem,
): PlayableItem | null {
  const spotify = item.spotify
  if (!spotify) return null
  const library = item.library
  return {
    kind: 'album',
    uri: `spotify:album:${spotify.spotifyId}`,
    title: spotify.title,
    artist: spotify.artists.join(', '),
    albumId: library?.id ?? null,
    albumTitle: spotify.title,
    artworkUrl: spotify.artworkUrl,
    trackCount: spotify.trackCount,
    credits: spotify.artists.map((name) => ({ id: null, name })),
  }
}

/** Play and queue for a Spotify album the library may not hold. */
export function SpotifyPlayButton({
  item,
  place,
  more,
  afterQueue,
}: {
  item: PlayableItem
  place: 'row' | 'tile'
  more?: ReactNode
  /** Provider marks, after the group. */
  afterQueue?: ReactNode
}) {
  const view = usePlaybackForPlayButton()
  const controls = usePlaybackControls()
  const pair = usePlaybackPair(playbackItemFeedbackKey(item))
  if (!view.enabled)
    return (
      <PlayPair
        place={place}
        title={item.title}
        disabled
        disabledReason={unavailableReason(true, view)}
        onPlay={() => undefined}
        onQueue={() => undefined}
        more={more}
        afterQueue={afterQueue}
      />
    )
  const { snapshot } = view
  const current = view.current?.uri === item.uri
  const playing = current && snapshot !== null && !snapshot.paused
  return (
    <PlayPair
      place={place}
      title={item.title}
      playing={playing}
      {...pair.buttons}
      onPlay={() =>
        pair.start(item, playing, () =>
          playFromView(controls, view, item, current),
        )
      }
      onQueue={() => pair.enqueue(item, () => controls.enqueue(item))}
      more={more}
      afterQueue={afterQueue}
    />
  )
}

/** The album suggestion's play pair, including a cached Spotify lookup. */
function suggestedAlbumPlay(
  item: TidalSimilarItem,
  title: string,
  place: 'row' | 'tile',
  more?: ReactNode,
) {
  const library = item.library
  const playable = library?.spotifyId ? null : spotifyAlbumPlayable(item)
  if (playable)
    return <SpotifyPlayButton item={playable} place={place} more={more} />
  if (item.state === 'library' && library)
    return (
      <AlbumReferencePlayButton
        id={library.id}
        title={title}
        place={place}
        more={more}
      />
    )
  return undefined
}

function similarGenreLink(
  item: TidalSimilarItem,
):
  | Pick<ComponentProps<typeof DetailLink>, 'kind' | 'id' | 'tab' | 'view'>
  | undefined {
  if (item.genreEvidence)
    return {
      kind: 'job',
      id: item.genreEvidence.jobId,
      tab: 'data',
      view: { jobResponse: item.genreEvidence.responseId },
    }
  if (item.genreSource === 'artist' && item.genreArtist)
    return { kind: 'artist', id: item.genreArtist.id }
}

function SimilarGenres({
  item,
  title,
  limit,
}: {
  item: TidalSimilarItem
  title: string
  limit?: number
}) {
  if (item.genres.length === 0) return null
  const genres = (
    <Pills
      wrap={limit === undefined}
      max={limit}
      moreTitle={item.genres.slice(limit).join(', ')}
      label={`Genres for ${title}`}
    >
      {item.genres.map((genre) => (
        <Pill key={genre}>{genre}</Pill>
      ))}
    </Pills>
  )
  const source = similarGenreLink(item)
  return source ? <DetailLink {...source}>{genres}</DetailLink> : genres
}

function SimilarAlbumSummary({
  view,
  title,
  detailId,
  artworkUrl,
  artists,
  year,
  status,
  genres,
  play,
  actions,
}: {
  view: 'grid' | 'table'
  title: string
  detailId?: string
  artworkUrl?: string | null
  artists: ReactNode
  year?: string
  status: ReactNode
  genres: ReactNode
  play: ReactNode
  actions: ReactNode
}) {
  const kind = 'album'
  const name = detailId ? (
    <DetailLink
      kind={kind}
      id={detailId}
      title={title}
      className={view === 'table' ? 'ds-cell-title' : undefined}
    >
      {title}
    </DetailLink>
  ) : (
    <span className={view === 'table' ? 'ds-cell-title' : undefined}>
      {title}
    </span>
  )
  if (view === 'table')
    return (
      <TableRow>
        <TableCell>
          <span className="ds-cell-id">
            <MediaThumb kind={kind} src={artworkUrl} />
            {name}
            {play}
          </span>
        </TableCell>
        <TableCell>{artists}</TableCell>
        <TableCell align="end">{year}</TableCell>
        <TableCell>{status}</TableCell>
        <TableCell>{genres}</TableCell>
        <TableCell>{actions}</TableCell>
      </TableRow>
    )
  return (
    <Card
      art={
        <MediaArt kind={kind} src={artworkUrl} overlay={play}>
          {detailId
            ? (image) => (
                <DetailLink
                  kind={kind}
                  id={detailId}
                  className="browse-art-link"
                  tabIndex={-1}
                  aria-hidden="true"
                >
                  {image}
                </DetailLink>
              )
            : undefined}
        </MediaArt>
      }
      title={<CardTitle>{name}</CardTitle>}
      by={artists}
      meta={<span>{year}</span>}
      tags={
        <>
          {status}
          {genres}
          {actions}
        </>
      }
    />
  )
}

function similarItemTitle(item: TidalSimilarItem) {
  return item.track?.title ?? item.library?.title ?? tidalSuggestionTitle(item)
}

function similarItemId(item: TidalSimilarItem) {
  return item.track?.id ?? item.library?.id ?? item.catalogMediaItemId
}

function similarTrackEntry(
  item: TidalSimilarItem,
  detailId = similarItemId(item),
) {
  const { track: stored, library, spotify } = item
  const artistCredits = stored?.artistCredits ?? []
  const spotifyTrackId =
    stored?.spotifyTrackId ?? library?.spotifyId ?? spotify?.spotifyId ?? null
  return {
    ...(detailId ? { id: detailId } : {}),
    title: similarItemTitle(item),
    artists: artistCredits.length
      ? artistCredits.map(({ name }) => name)
      : item.artists,
    artistCredits,
    dateAdded: stored?.dateAdded,
    scrobbles: stored?.scrobbles,
    album: stored?.album ?? library?.album ?? null,
    albumName:
      stored?.albumName ??
      library?.albumName ??
      spotify?.albumName ??
      item.linkedAlbums?.[0]?.title ??
      null,
    artworkUrl:
      stored?.artworkUrl ?? library?.artworkUrl ?? spotify?.artworkUrl ?? null,
    spotifyTrackId,
    spotifyAlbumId: stored?.spotifyAlbumId ?? spotify?.spotifyAlbumId ?? null,
    spotifyUrl:
      stored?.spotifyUrl ??
      (spotifyTrackId === spotify?.spotifyId ? spotify.url : null) ??
      (spotifyTrackId
        ? `https://open.spotify.com/track/${spotifyTrackId}`
        : null),
    durationSec:
      stored?.durationSec ?? item.durationSec ?? spotify?.durationSec ?? null,
    releaseDate:
      stored?.releaseDate ??
      item.releaseDate ??
      item.linkedAlbums?.[0]?.releaseDate ??
      null,
  }
}

function SimilarTrack({
  view,
  item,
  detailId,
  libraryAction,
  inLibrary,
  compact,
  createPlaybackSource,
}: {
  view: SimilarView
  item: TidalSimilarItem
  detailId: string | undefined
  libraryAction: ReactNode
  inLibrary: boolean
  compact: boolean
  createPlaybackSource?: (selected: PlayableItem) => PlaybackSource
}) {
  const stored = item.track
  const track = similarTrackEntry(item, detailId)
  const { title } = track
  const reference =
    stored?.albumLinkStrategy !== undefined && stored.spotifyMatch !== undefined
      ? trackAlbumReference({
          ...stored,
          albumLinkStrategy: stored.albumLinkStrategy,
          spotifyMatch: stored.spotifyMatch,
        })
      : null
  const albumName =
    reference?.album?.title ??
    track.albumName ??
    track.album?.title ??
    (reference?.openBySpotify ? 'Album' : null)
  const playable = libraryTrackPlayable(track)
  const unavailable = !playable && (
    <span className="ds-cell-note">Unavailable</span>
  )
  const matchAction = inLibrary && detailId && (
    <TrackSpotifyMatchAction
      track={{
        ...track,
        id: detailId,
        inLibrary,
        spotifyMatch: stored?.spotifyMatch ?? 'unmatched',
      }}
    />
  )
  const playbackSource = playable ? createPlaybackSource?.(playable) : undefined
  const album =
    albumName &&
    (reference?.openBySpotify && detailId ? (
      <SpotifyAlbumReferenceLink
        trackId={detailId}
        spotifyAlbumId={reference.exactId}
      >
        {albumName}
      </SpotifyAlbumReferenceLink>
    ) : (
      <TrackBrowseAlbum
        track={{ album: reference ? reference.album : track.album, albumName }}
      />
    ))
  const menuItems: DetailMenuItem[] = []
  if (item.library && item.libraryMatch) {
    menuItems.push({
      label: 'Library match',
      detail: { kind: 'track', id: item.library.id, tab: 'sources' },
      title: `Matched by ${libraryMatchLabels[item.libraryMatch.basis]} ${item.libraryMatch.value}`,
    })
  }
  const genreSource = similarGenreLink(item)
  if (item.genres.length && genreSource)
    menuItems.push({ label: 'Genre source', detail: genreSource })
  const links = serviceLinks([
    ...trackServiceLinks(track, stored?.lastfmSource),
    { provider: 'tidal', label: 'TIDAL', url: item.url },
  ])
  for (const link of links) {
    menuItems.push({
      label: `Open on ${link.label}`,
      href: link.url,
      external: true,
    })
  }
  const more =
    inLibrary && detailId ? (
      <ItemMore
        library="tracks"
        item={{ id: detailId, title }}
        extraItems={menuItems}
        variant={view === 'detail' ? 'ghost' : undefined}
      />
    ) : (
      <RowMoreMenu
        title={title}
        items={menuItems}
        variant={view === 'detail' ? 'ghost' : undefined}
      />
    )
  if (view === 'detail')
    return (
      <Section>
        <div className="dtl-stack">
          <TrackDetailHeader
            track={track}
            detailId={detailId}
            titleAction={matchAction}
            album={album}
            links={links}
            actions={
              <>
                {libraryAction}
                <DetailActionsSpacer />
                {more}
              </>
            }
            playbackSource={playbackSource}
          />
          {(unavailable || item.genres.length > 0) && (
            <div className="dtl-filters">
              {unavailable}
              <SimilarGenres item={item} title={title} />
            </div>
          )}
        </div>
      </Section>
    )
  const titleActions = (
    <>
      {matchAction}
      {libraryAction}
      {view === 'list' && unavailable}
    </>
  )
  const play = (
    <LibraryTrackPlayButton
      track={track}
      place={view === 'grid' ? 'tile' : 'row'}
      source={playbackSource}
      more={more}
    />
  )
  const artists = <TrackArtistLinks track={track} />
  const tags = item.genres.length ? (
    <SimilarGenres item={item} title={title} limit={2} />
  ) : null
  if (view === 'grid')
    return (
      <TrackCard
        track={track}
        artists={artists}
        compact={compact}
        play={play}
        tags={tags}
        titleActions={titleActions}
        status={unavailable}
      />
    )
  if (view === 'list')
    return (
      <TrackListRow
        track={track}
        by={
          <>
            {artists}
            {album && <> · {album}</>}
          </>
        }
        play={play}
        tags={tags}
        titleActions={titleActions}
      />
    )
  const values: Record<string, ReactNode> = {
    title: (
      <TrackTableTitle track={track} titleActions={titleActions} play={play} />
    ),
    artist: unavailable ? (
      <span className="ds-cell-lines">
        <span className="ds-truncate">{artists}</span>
        {unavailable}
      </span>
    ) : (
      artists
    ),
    album: album ?? <EmptyValue />,
    durationSec: formatTrackDuration(track.durationSec),
    dateAdded: formatDate(track.dateAdded),
    scrobbles:
      track.scrobbles === undefined
        ? EMPTY_VALUE
        : formatCount(track.scrobbles),
    playlist: <TrackBrowsePlaylists playlists={stored?.playlists} />,
    genre: tags ?? <EmptyValue />,
  }
  return (
    <TableRow>
      {similarTrackColumns.map((field) => (
        <TableCell
          key={field.key}
          align={field.type === 'number' ? 'end' : undefined}
          sticky={field.key === 'title' ? 0 : undefined}
          stickyEdge={field.key === 'title'}
        >
          {values[field.key]}
        </TableCell>
      ))}
    </TableRow>
  )
}

const similarTrackColumns = orderedTrackBrowseFields.filter((field) =>
  defaultTrackColumns.includes(field.key),
)
const similarTrackWidths = similarTrackColumns.map(trackColumnWidth)

function SimilarTrackResults({
  view,
  density,
  label,
  children,
}: {
  view: SimilarView
  density: GridDensity
  label: string
  children: ReactNode
}) {
  const { scroller, viewport } = useBrowseViewport()
  const compactList = viewport.width <= 700
  const grid = itemGridGeometry({
    width: viewport.width,
    min: gridCardMin('track', density),
    minColumns: fewestGridColumns(density),
    tags: density !== 'compact',
  })
  return (
    <div ref={scroller}>
      {view === 'detail' ? (
        <div className="dtl-stack" role="region" aria-label={label}>
          {children}
        </div>
      ) : view === 'grid' ? (
        <CardGrid
          aria-label={label}
          style={{
            gridTemplateColumns: `repeat(${grid.columns}, minmax(0, 1fr))`,
            gridAutoRows: grid.cardHeight,
          }}
        >
          {children}
        </CardGrid>
      ) : view === 'list' ? (
        <List compact={compactList} aria-label={label}>
          {!compactList && (
            <div className="bi-listhead">
              <TrackListHead />
            </div>
          )}
          {children}
        </List>
      ) : (
        <Table
          layout="fixed"
          containerClassName="bi-scroll"
          aria-label={label}
          style={{ width: columnsWidth(similarTrackWidths) }}
        >
          <TableColumns widths={similarTrackWidths} />
          <TableHeader>
            <TableRow>
              {similarTrackColumns.map((field) => (
                <TableHead
                  key={field.key}
                  align={field.type === 'number' ? 'end' : undefined}
                  sticky={field.key === 'title' ? 0 : undefined}
                  stickyEdge={field.key === 'title'}
                >
                  {field.label}
                </TableHead>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody>{children}</TableBody>
        </Table>
      )}
    </div>
  )
}

export function SimilarRow({
  kind,
  itemId,
  item,
  awaitingSave = false,
  compact = false,
  view = 'list',
  createPlaybackSource,
}: {
  kind: TidalSimilarKind
  itemId: string
  item: TidalSimilarItem
  awaitingSave?: boolean
  compact?: boolean
  view?: SimilarView
  createPlaybackSource?: (selected: PlayableItem) => PlaybackSource
}) {
  const client = useQueryClient()
  const { apiBaseUrl } = useConfig()
  const announceAddition = useAnnounceLibraryAddition()
  const title = similarItemTitle(item)
  const target = {
    kind,
    catalogId: similarItemId(item),
    externalId: item.spotify?.spotifyId ?? `tidal:${item.tidalId}`,
  }
  const receipt = useLibraryAddition(
    target,
    awaitingSave ? undefined : Boolean(item.track?.inLibrary || item.library),
  )
  const mutationKey = ['add-similar', kind, itemId, item.tidalId]
  // Switching layouts remounts the row while an addition can still be running.
  const latestAdd = useMutationState({
    filters: { mutationKey, exact: true },
    select: ({ state }) => ({ status: state.status, error: state.error }),
  }).at(-1)
  const add = useMutation({
    mutationKey,
    retry: false,
    mutationFn: () =>
      saveLibraryAddition(
        client,
        target,
        async () =>
          (
            await fetchApiData(
              apiBaseUrl,
              `${similarPath(kind, itemId)}/${encodeURIComponent(item.tidalId)}/library`,
              TidalSimilarAddResultSchema,
              { method: 'POST' },
            )
          ).id,
      ),
    onSuccess: (id) => {
      announceAddition(kind, title, id)
      return invalidateManualMediaAddition(client, kind)
    },
  })
  const detailId = receipt?.committedId ?? similarItemId(item)
  const inLibrary = Boolean(
    receipt?.committedId || item.track?.inLibrary || item.library,
  )
  const libraryAction = (
    <>
      <LibraryAction
        kind={kind}
        name={title}
        short
        saved={inLibrary || item.hiddenLibraryMatch}
        feedback={receipt?.feedback}
        receiptId={receipt?.committedId}
        disabled={awaitingSave}
        onAdd={() => {
          if (!libraryAdditionUnavailable(client, target)) add.mutate()
        }}
      />
      {latestAdd?.status === 'error' && (
        <Notice tone="danger">
          {errorMessage(
            latestAdd.error,
            `Could not add ${title} to the library.`,
          )}
        </Notice>
      )}
    </>
  )
  if (kind === 'track')
    return (
      <SimilarTrack
        view={view}
        item={item}
        detailId={detailId}
        libraryAction={libraryAction}
        inLibrary={inLibrary}
        compact={compact}
        createPlaybackSource={createPlaybackSource}
      />
    )
  const place = inLibrary
    ? 'library'
    : item.state === 'library'
      ? item.spotify
        ? 'spotify'
        : 'unsearched'
      : item.state
  const match = item.libraryMatch
  const matchEvidence =
    item.library && match ? (
      <DetailLink
        kind="album"
        id={item.library.id}
        tab="sources"
        title={`Matched by ${libraryMatchLabels[match.basis]} ${match.value}`}
      >
        In library
      </DetailLink>
    ) : null
  const more =
    inLibrary && detailId ? (
      <ItemMore library="albums" item={{ id: detailId, title }} />
    ) : undefined
  const artworkUrl =
    item.library?.artworkUrl ?? item.spotify?.artworkUrl ?? null
  const genres = <SimilarGenres item={item} title={title} />
  const play = suggestedAlbumPlay(
    item,
    title,
    view === 'grid' ? 'tile' : 'row',
    more,
  )
  const actions = (
    <span className="ds-actions">
      {!inLibrary &&
        (place === 'spotify' && item.spotify ? (
          <SuggestionLink
            href={item.spotify.url}
            service="Spotify"
            itemTitle={title}
          />
        ) : (
          <SuggestionLink href={item.url} service="TIDAL" itemTitle={title} />
        ))}
      {libraryAction}
    </span>
  )
  if (view === 'table' || view === 'grid')
    return (
      <SimilarAlbumSummary
        view={view}
        title={title}
        detailId={detailId}
        artworkUrl={artworkUrl}
        artists={item.artists.join(', ')}
        year={item.releaseDate?.slice(0, 4)}
        status={matchEvidence ?? suggestionPlaceLabels[place]}
        genres={genres}
        play={play}
        actions={actions}
      />
    )
  return (
    <SuggestionRow
      place={place}
      thumb={<MediaThumb kind={kind} src={artworkUrl} size={40} />}
      title={
        detailId ? (
          <RowTitle>
            <DetailLink kind={kind} id={detailId} title={title}>
              {title}
            </DetailLink>
          </RowTitle>
        ) : (
          <span className="ds-row-title" title={title}>
            {title}
          </span>
        )
      }
      details={[
        detailId && !inLibrary ? 'Outside library' : null,
        item.artists.join(', '),
        item.releaseDate?.slice(0, 4),
      ]}
      placeEvidence={matchEvidence}
      badges={genres}
      play={play}
      actions={actions}
    />
  )
}

function SimilarLoading() {
  return (
    <List compact>
      <SuggestionRowSkeleton />
      <SuggestionRowSkeleton />
      <SuggestionRowSkeleton />
    </List>
  )
}

export function similarCounts(items: readonly TidalSimilarItem[]) {
  const count = (state: TidalSimilarItem['state']) =>
    items.filter((item) => item.state === state).length
  return `${formatCount(items.length)} from TIDAL · ${formatCount(count('library'))} in library · ${formatCount(count('spotify'))} on Spotify`
}

/**
 * Which TIDAL ID the list was read with (SONO-27), opening the job that
 * recorded it.
 */
function SimilarSource({ source }: { source: TidalSimilarSource }) {
  const label =
    source.kind === 'sonovault' ? 'TIDAL ID from Sonovault' : 'TIDAL match'
  return (
    <>
      {' · '}
      {source.jobId ? (
        <DetailLink kind="job" id={source.jobId} title="Open job">
          {label}
        </DetailLink>
      ) : (
        label
      )}
    </>
  )
}

/** Why the item is not matched on TIDAL, with what can be done about it. */
function UnmatchedState({
  similar,
  requesting,
  feedback,
  onRequest,
  onReview,
}: {
  similar: TidalSimilar
  requesting: boolean
  feedback?: ButtonFeedback
  onRequest: () => void
  onReview?: () => void
}) {
  const { kind, matchJob, unmatched } = similar
  const match = (
    <Button
      size="xs"
      disabled={requesting}
      feedback={feedback}
      onClick={onRequest}
    >
      Match on TIDAL
    </Button>
  )
  if (!requesting && unmatched?.reason === 'review')
    return (
      <State
        size="sm"
        title={`${formatItemCount(unmatched.candidateCount, TIDAL_TRACKS)} to review`}
        action={
          <Button
            size="xs"
            aria-haspopup="dialog"
            disabled={!onReview}
            onClick={onReview}
          >
            Review
          </Button>
        }
      >
        Choose one to read similar tracks.
      </State>
    )
  if (!requesting && unmatched?.reason === 'no-isrc')
    return (
      <State size="sm" title="No ISRC">
        TIDAL matches tracks by ISRC.
      </State>
    )
  if (unmatched?.reason === 'not-found')
    return (
      <State
        size="sm"
        title={feedback ? `Similar ${plural[kind]}` : 'Not on TIDAL'}
        action={match}
      >
        TIDAL has no track with ISRC {unmatched.isrc}
        {matchJob && (
          <>
            {' · '}
            <DetailLink kind="job" id={matchJob.jobId} title="Open job">
              Match job
            </DetailLink>
          </>
        )}
      </State>
    )
  return (
    <State
      size="sm"
      title={feedback ? `Similar ${plural[kind]}` : 'Not matched on TIDAL'}
      action={match}
    >
      {matchJob?.status === 'failed' && matchJob.errorMessage
        ? matchJob.errorMessage
        : `Similar ${plural[kind]} come from TIDAL.`}
    </State>
  )
}

/** The tab's content for one loaded `TidalSimilar`. */
export function SimilarBody({
  similar,
  requesting,
  requestFailed = false,
  requestCompleted = false,
  onRequest,
  onReview,
}: {
  similar: TidalSimilar
  /** The match or read is running in a request. */
  requesting: boolean
  /** The request failed: an unread item stops showing Loading. */
  requestFailed?: boolean
  requestCompleted?: boolean
  onRequest: () => void
  /** Opens the review of the TIDAL tracks a match left; none until it can. */
  onReview?: () => void
}) {
  const { kind, matched, matchJob, job, lookupJob, readAt, source, items } =
    similar
  const noun = plural[kind]
  const [density] = useNestedGridDensity('album')
  const [view, changeView] = useNestedMediaView(
    `similar-${kind}`,
    kind === 'album' ? 'list' : 'table',
    kind === 'track' ? 'detail' : undefined,
  )
  // A track's read also maps its similar tracks through Sonovault.
  const reading =
    kind === 'track' ? 'Reading from TIDAL and Sonovault' : 'Reading from TIDAL'
  const readingList = requesting || isActiveSimilarJob(job)
  const matching = isActiveSimilarJob(matchJob) || (requesting && !matched)
  function currentFeedback(): ButtonFeedback | undefined {
    if (matching)
      return matchJob?.status === 'queued'
        ? { phase: 'queued', label: 'TIDAL match queued' }
        : { phase: 'running', label: 'Matching on TIDAL…' }
    if (!matched) {
      if (
        requestFailed ||
        (matchJob?.status === 'failed' &&
          similar.unmatched?.reason !== 'not-found')
      )
        return { phase: 'failed', label: 'Match failed · retry' }
      if (matchJob?.status === 'cancelled')
        return { phase: 'cancelled', label: 'Match cancelled' }
      return requestCompleted ? { phase: 'done', label: 'No match' } : undefined
    }
    if (readingList) {
      if (job?.status === 'queued')
        return { phase: 'queued', label: 'TIDAL read queued' }
      return {
        phase: 'running',
        label:
          items.length && !readAt
            ? 'Received from TIDAL · updating library matches'
            : reading + '…',
      }
    }
    if (isActiveSimilarJob(lookupJob))
      return lookupJob?.status === 'queued'
        ? { phase: 'queued', label: 'Spotify lookup queued' }
        : { phase: 'running', label: 'Finding on Spotify…' }
    if (requestFailed || job?.status === 'failed')
      return { phase: 'failed', label: 'Read failed · retry' }
    if (job?.status === 'cancelled')
      return { phase: 'cancelled', label: 'Read cancelled' }
    if (lookupJob?.status === 'failed')
      return { phase: 'partial', label: 'Read · Spotify lookup failed' }
    if (lookupJob?.status === 'cancelled')
      return { phase: 'partial', label: 'Read · Spotify lookup cancelled' }
    if (requestCompleted && readAt)
      return {
        phase: 'done',
        label: items.length ? `${items.length} loaded` : 'None found',
      }
  }
  const feedback = currentFeedback()
  if (!matched || matching)
    return (
      <UnmatchedState
        similar={similar}
        requesting={requesting || matching}
        feedback={feedback}
        onRequest={onRequest}
        {...(onReview ? { onReview } : {})}
      />
    )
  if (!items.length && !readAt && (readingList || (!job && !requestFailed)))
    return (
      <>
        <Button
          size="xs"
          disabled
          feedback={feedback ?? { phase: 'pending', label: reading + '…' }}
        >
          Read again
        </Button>
        <SimilarLoading />
      </>
    )
  const readAgain = (
    <Button
      size="xs"
      disabled={requesting}
      feedback={feedback}
      onClick={onRequest}
    >
      <RefreshCw className="ds-i" data-size="sm" aria-hidden />
      Read again
    </Button>
  )
  if (!readAt && !items.length)
    return (
      <State
        size="sm"
        title={feedback ? `Similar ${noun}` : 'Could not read from TIDAL'}
        action={readAgain}
        error
      >
        {job?.errorMessage}
      </State>
    )
  if (!items.length)
    return (
      <State
        size="sm"
        title={feedback ? `Similar ${noun}` : `TIDAL has no similar ${noun}`}
        action={readAgain}
      >
        Read {formatDate(readAt)}
        {source && <SimilarSource source={source} />}
      </State>
    )
  const label = `Similar ${noun}`
  const sourceTracks =
    kind === 'track'
      ? items.map((item) => libraryTrackPlayable(similarTrackEntry(item)))
      : null
  const rows = items.map((item, index) => (
    <SimilarRow
      key={item.tidalId}
      kind={kind}
      itemId={similar.itemId}
      item={item}
      view={view}
      compact={density === 'compact'}
      awaitingSave={!readAt}
      createPlaybackSource={
        sourceTracks
          ? (selected) => {
              const tracks = [...sourceTracks]
              tracks[index] = selected
              return createSimilarTracksPlaybackSource(
                similar.itemId,
                tracks,
                index,
              )
            }
          : undefined
      }
    />
  ))
  return (
    <div>
      {job?.status === 'failed' && (!readAt || job.errorMessage) && (
        <Notice tone="danger">
          {readAt
            ? job.errorMessage
            : 'TIDAL returned these tracks, but the library update failed. Read again to retry.'}
        </Notice>
      )}
      <FilterLine>
        <SimilarViewSwitch view={view} onChange={changeView} kind={kind} />
        <ToolbarCount>
          {kind === 'track'
            ? `${formatCount(items.length)} from TIDAL`
            : similarCounts(items)}
          {source && <SimilarSource source={source} />}
        </ToolbarCount>
        <Button
          size="xs"
          variant="ghost"
          icon
          aria-label="Read again from TIDAL"
          title={
            readAt
              ? `Read again from TIDAL · updated ${formatDate(readAt)}`
              : 'Read again from TIDAL'
          }
          disabled={readingList}
          feedback={feedback}
          onClick={onRequest}
        >
          <RefreshCw className="ds-i" data-size="sm" aria-hidden />
        </Button>
      </FilterLine>
      {kind === 'track' ? (
        <SimilarTrackResults view={view} density={density} label={label}>
          {rows}
        </SimilarTrackResults>
      ) : view === 'grid' ? (
        <CardGrid aria-label={label} min={gridCardMin(kind, density)}>
          {rows}
        </CardGrid>
      ) : view === 'table' ? (
        <Table aria-label={label}>
          <TableHeader>
            <TableRow>
              <TableHead>Title</TableHead>
              <TableHead>Artists</TableHead>
              <TableHead align="end">Year</TableHead>
              <TableHead>Status</TableHead>
              <TableHead>Genres</TableHead>
              <TableHead>Actions</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>{rows}</TableBody>
        </Table>
      ) : (
        <List compact aria-label={label}>
          {rows}
        </List>
      )}
    </div>
  )
}

/** The track as the TIDAL review shows it, from its cached detail. */
function useReviewTrack(id: string, enabled: boolean) {
  const { apiBaseUrl } = useConfig()
  const detail = useQuery({ ...trackDetailOptions(apiBaseUrl, id), enabled })
  return detail.data ? reviewTrack(detail.data) : null
}

function reviewTrack(item: TrackDetail): TidalReviewTrack {
  return { ...item, isrc: item.isrc ?? item.isrcs[0]?.isrc ?? null }
}

/**
 * The Similar tab of an album or track: TIDAL's similar items, played
 * through Spotify. A matched item that was never read is read once when the
 * tab opens, in that request, which also maps a track's suggestions through
 * Sonovault; the Spotify search of the rest is a job. A track whose match
 * left TIDAL tracks for review opens that review here, and is read once the
 * owner has chosen one.
 */
export function SimilarItems({
  kind,
  id,
}: {
  kind: TidalSimilarKind
  id: string
}) {
  const client = useQueryClient()
  const refresh = useRefreshTidalSimilar(kind, id)
  const similar = useTidalSimilar(kind, id, refresh.isPending)
  const requested = useRef(false)
  const data = similar.data
  const unread = Boolean(data?.matched && !data.job && !data.readAt)
  const { mutate } = refresh
  useEffect(() => {
    if (!unread || requested.current) return
    requested.current = true
    mutate()
  }, [unread, mutate])
  const [reviewing, setReviewing] = useState(false)
  const track = useReviewTrack(
    id,
    kind === 'track' && data?.unmatched?.reason === 'review',
  )
  // The dialog's choice matches the track: load the tab again to read it.
  const chosen =
    useTidalTrackMatch(id, kind === 'track' && reviewing).data?.match
      ?.tidalTrackId ?? null
  useEffect(() => {
    if (chosen)
      void client.invalidateQueries({ queryKey: similarKey(kind, id) })
  }, [chosen, client, kind, id])
  if (!data) {
    if (similar.isError)
      return (
        <State
          size="sm"
          title={`Could not load similar ${plural[kind]}`}
          error
          action={
            <ReadButton size="xs" read={() => similar.refetch()}>
              <RefreshCw className="ds-i" data-size="sm" aria-hidden />
              Retry
            </ReadButton>
          }
        >
          The request failed.
        </State>
      )
    return <SimilarLoading />
  }
  return (
    <>
      <SimilarBody
        similar={data}
        requesting={refresh.isPending}
        requestFailed={refresh.isError}
        requestCompleted={refresh.isSuccess}
        onRequest={() => refresh.mutate()}
        {...(track ? { onReview: () => setReviewing(true) } : {})}
      />
      {refresh.isError && (
        <Notice tone="danger">
          {errorMessage(refresh.error, 'Could not reach TIDAL.')}
        </Notice>
      )}
      {reviewing && track && (
        <TidalTrackMatchReviewDialog
          track={track}
          onClose={() => setReviewing(false)}
        />
      )}
    </>
  )
}
