'use client'

import Link from 'next/link'
import type { ReactNode } from 'react'
import type { LibraryPlaylistLibrary } from '@repo/schemas/library-playlists'
import type { PlaylistBrowseSort, PlaylistSummary } from '@repo/schemas/tracks'
import { EmptyValue } from '@repo/ui/components/ds/pill'
import {
  EMPTY_VALUE,
  formatCount,
  formatDate,
  formatDateTime,
  formatRuntime,
} from '@repo/ui/lib/format'
import {
  listsImportedPlaylists,
  playableLibrary,
  smartPlaylistHref,
} from '@/utils/library-playlists'
import {
  collectionItemsHref,
  playlistAlbumsHref,
  playlistTracksHref,
} from '@/utils/playlist-links'
import { playlistSourceLabel } from '@/utils/playlist-sync'
import { youtubeScheduleLabels } from '@/utils/youtube'
import { DetailLink } from './detail-link'
import { LibraryPlaylistPlayButton } from './library-playlist-detail'
import { MediaThumb } from './media-artwork'
import {
  PlaylistCountCell,
  SavedViewCell,
  SmartPlaylistPlayButton,
  playlistCountHeading,
  playlistRowKind,
  playlistTypeLabel,
} from './playlist-directory-cells'
import { PlaylistPlayButton } from './playlist-detail'
import { SecondaryCell, type TableColumn } from './secondary-table'
import ServiceIconLinks, { ServiceAnchor } from './service-icon-links'

/** A calendar date, or date and time, with the machine value kept for sorting tools. */
function DateValue({
  value,
  time = false,
}: {
  value: string | null | undefined
  time?: boolean
}) {
  if (!value) return <EmptyValue />
  return (
    <time dateTime={value} title={formatDateTime(value)}>
      {time ? formatDateTime(value) : formatDate(value)}
    </time>
  )
}

export type PlaylistColumn = TableColumn &
  (
    | { key: PlaylistBrowseSort; sortable: true }
    | { key: 'savedView' | 'actions' | 'seriesType'; sortable: false }
  )

/** The Playlists table's columns that hold a number, aligned to the end. */
export const playlistNumericColumns = new Set<string>([
  'count',
  'tracks',
  'linkedTracks',
  'albums',
  'duration',
])

/**
 * PL-50: Playlist, Type, Source, the count in the library's noun, Saved
 * view, Updated and the row's menu by default. Every other column stays
 * available under Columns.
 */
export function playlistColumnsFor(
  library: LibraryPlaylistLibrary,
  directory = false,
): readonly PlaylistColumn[] {
  const columns: readonly PlaylistColumn[] = [
    {
      key: 'name',
      sortable: true,
      label: 'Playlist',
      width: 250,
      fill: true,
      required: true,
    },
    { key: 'type', sortable: true, label: 'Type', width: 120 },
    ...(directory && library === 'albums'
      ? [
          {
            key: 'seriesType',
            sortable: false,
            label: 'Series type',
            width: 160,
            defaultVisible: false,
          } satisfies PlaylistColumn,
        ]
      : []),
    { key: 'source', sortable: true, label: 'Source', width: 120 },
    {
      key: 'count',
      sortable: true,
      label: playlistCountHeading(library),
      width: 80,
    },
    { key: 'savedView', sortable: false, label: 'Saved view', width: 240 },
    { key: 'updated', sortable: true, label: 'Updated', width: 110 },
    {
      key: 'owner',
      sortable: true,
      label: 'Owner',
      width: 140,
      defaultVisible: false,
    },
    {
      key: 'tracks',
      sortable: true,
      label: library === 'tracks' ? 'Imported tracks' : 'Tracks',
      width: 80,
      defaultVisible: false,
    },
    {
      key: 'linkedTracks',
      sortable: true,
      label: 'In album library',
      width: 120,
      defaultVisible: false,
    },
    {
      key: 'albums',
      sortable: true,
      label: library === 'albums' ? 'Imported albums' : 'Albums',
      width: 80,
      defaultVisible: false,
    },
    {
      key: 'duration',
      sortable: true,
      label: 'Duration',
      width: 90,
      defaultVisible: false,
    },
    {
      key: 'imported',
      sortable: true,
      label: 'Imported',
      width: 110,
      defaultVisible: false,
    },
    {
      key: 'schedule',
      sortable: true,
      label: 'Schedule',
      width: 100,
      defaultVisible: false,
    },
    {
      key: 'checked',
      sortable: true,
      label: 'Last checked',
      width: 140,
      defaultVisible: false,
    },
    {
      key: 'added',
      sortable: true,
      label: 'Added to library',
      width: 140,
      defaultVisible: false,
    },
    {
      key: 'description',
      sortable: true,
      label: 'Description',
      width: 240,
      defaultVisible: false,
    },
    {
      key: 'nextSync',
      sortable: true,
      label: 'Next import',
      width: 150,
      defaultVisible: false,
    },
    { key: 'actions', sortable: false, label: 'Actions' },
  ]
  // The columns hidden by default are imported playlists'; a library without
  // imported playlists has none of them.
  return listsImportedPlaylists(library)
    ? columns
    : columns.filter(
        (column) =>
          column.defaultVisible !== false ||
          (directory && column.key === 'added'),
      )
}

/**
 * The Playlist cell has artwork, the name link and the play group.
 * Other rows, such as collections, pass the detail their name opens
 * and have no play group.
 */
export function PlaylistNameCell({
  playlist,
  library,
  more,
  opens,
  notes,
}: {
  playlist:
    | PlaylistSummary
    | Pick<PlaylistSummary, 'id' | 'name' | 'artworkUrl'>
  library: LibraryPlaylistLibrary
  more?: ReactNode
  opens?: { kind: 'collection'; id: string; mediaType?: 'album' | 'film' }
  /** After the name: such as the evidence of a collection membership. */
  notes?: ReactNode
}) {
  // Placement results have a public playlist identity only. Playing one
  // would require its contents, which discovery does not request.
  const summary = 'trackCount' in playlist ? playlist : undefined
  const kind = summary && playlistRowKind(summary)
  const collection = summary?.collection
  const target: typeof opens =
    opens ??
    (collection
      ? {
          kind: 'collection',
          id: playlist.id,
          mediaType: library === 'albums' ? 'album' : 'film',
        }
      : undefined)
  return (
    <span className="ds-cell-id">
      <MediaThumb kind="playlist" src={playlist.artworkUrl} />
      <SecondaryCell text={playlist.name}>
        {target ? (
          <DetailLink {...target} className="ds-cell-title">
            {playlist.name}
          </DetailLink>
        ) : kind === 'smart' && summary ? (
          <Link
            href={smartPlaylistHref(library, playlist.id, summary.view ?? {})}
            prefetch={false}
            className="ds-cell-title"
          >
            {playlist.name}
          </Link>
        ) : (
          <DetailLink
            kind={kind === 'playlist' ? 'library-playlist' : 'playlist'}
            id={playlist.id}
            className="ds-cell-title"
          >
            {playlist.name}
          </DetailLink>
        )}
      </SecondaryCell>
      {notes}
      {collection?.seriesImportState && (
        <span className="ds-row-by">
          {collection.seriesImportState === 'imported' ? 'Imported' : 'Saved'}
        </span>
      )}
      {!target && summary && (
        <PlaylistRowPlayback playlist={summary} library={library} more={more} />
      )}
    </span>
  )
}

export function PlaylistRowPlayback({
  playlist,
  library,
  more,
}: {
  playlist: PlaylistSummary
  library: LibraryPlaylistLibrary
  more?: ReactNode
}) {
  const kind = playlistRowKind(playlist)
  const playable = playableLibrary(library)
  return kind === 'imported' ? (
    <PlaylistPlayButton playlist={playlist} more={more} />
  ) : playable && kind === 'playlist' ? (
    <LibraryPlaylistPlayButton
      more={more}
      playlist={{
        id: playlist.id,
        name: playlist.name,
        entryCount: playlist.itemCount ?? 0,
      }}
      library={playable}
    />
  ) : playable && kind === 'smart' ? (
    <SmartPlaylistPlayButton
      more={more}
      playlist={playlist}
      library={playable}
      view={playlist.view ?? {}}
    />
  ) : null
}

/** A Playlists table cell's value for every column but Playlist and Actions. */
export function PlaylistColumnValue({
  column,
  playlist,
  library,
}: {
  column: Exclude<PlaylistColumn['key'], 'name' | 'actions'>
  playlist: PlaylistSummary
  library: LibraryPlaylistLibrary
}) {
  const collection = playlist.collection
  if (collection) {
    switch (column) {
      case 'type':
        return playlistTypeLabel(playlist)
      case 'seriesType':
        return collection.series?.type ?? <EmptyValue />
      case 'added':
        return <DateValue value={collection.createdAt} />
      case 'count': {
        const count = <PlaylistCountCell row={playlist} library={library} />
        const mediaType = library === 'albums' ? 'album' : 'film'
        return collection.sourceMemberCount !== undefined ? (
          count
        ) : (
          <Link
            href={collectionItemsHref(mediaType, collection.name)}
            title={`Filter ${mediaType}s by ${collection.name}`}
          >
            {count}
          </Link>
        )
      }
      case 'source':
        return collection.sources?.length || collection.sourceLinks.length ? (
          <SecondaryCell
            text={collection.sources?.map((source) => source.label).join(', ')}
          >
            <span className="service-links">
              {collection.sourceLinks.map(
                ({ provider, providerLabel, url }) => (
                  <ServiceAnchor
                    key={`${provider}:${url}`}
                    link={{ provider, label: providerLabel, url }}
                  />
                ),
              )}
              <span>
                {collection.sources?.map((source) => source.label).join(', ')}
              </span>
            </span>
          </SecondaryCell>
        ) : (
          <EmptyValue />
        )
      default:
        return <EmptyValue />
    }
  }
  switch (column) {
    case 'seriesType':
      return <EmptyValue />
    case 'type':
      return playlistTypeLabel(playlist)
    case 'source':
      return (
        <span className="ds-cell-id">
          {playlist.source === null && playlist.spotifyUrl
            ? 'Spotify'
            : playlistSourceLabel(playlist.source)}
          {playlist.spotifyUrl && (
            <ServiceIconLinks
              links={[
                {
                  provider: 'spotify',
                  label: 'Spotify',
                  url: playlist.spotifyUrl,
                },
              ]}
              itemTitle={playlist.name}
            />
          )}
        </span>
      )
    case 'count':
      return <PlaylistCountCell row={playlist} library={library} />
    case 'savedView':
      return <SavedViewCell row={playlist} library={library} />
    case 'updated':
      return <DateValue value={playlist.updatedAt} />
    case 'owner':
      return (
        <SecondaryCell text={playlist.ownerName ?? undefined}>
          {playlist.ownerName ?? EMPTY_VALUE}
        </SecondaryCell>
      )
    case 'tracks':
      return (
        <Link href={playlistTracksHref(playlist.name)}>
          {formatCount(playlist.trackCount)}
        </Link>
      )
    case 'linkedTracks':
      return playlist.trackCount > 0
        ? `${formatCount(playlist.linkedTrackCount)} of ${formatCount(playlist.trackCount)}`
        : EMPTY_VALUE
    case 'albums':
      return (
        <Link href={playlistAlbumsHref(playlist.name)}>
          {formatCount(playlist.albumCount)}
        </Link>
      )
    case 'duration':
      return formatRuntime(playlist.durationSec / 60)
    case 'imported':
      return <DateValue value={playlist.importedAt} />
    case 'schedule':
      return playlist.sync.syncable
        ? youtubeScheduleLabels[playlist.sync.schedule]
        : EMPTY_VALUE
    case 'checked':
      return <DateValue value={playlist.sync.lastCheckedAt} time />
    case 'added':
      return <DateValue value={playlist.createdAt} time />
    case 'description':
      return (
        <SecondaryCell
          text={playlist.description ?? undefined}
          details={playlist.description || undefined}
          label={`Description of ${playlist.name}`}
        >
          {playlist.description ?? EMPTY_VALUE}
        </SecondaryCell>
      )
    case 'nextSync':
      return <DateValue value={playlist.sync.nextScheduledAt} time />
  }
}
