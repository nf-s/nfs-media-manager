'use client'

import {
  formatBrowseFilterValue,
  type BrowseField,
  type BrowseFilter,
} from '@repo/schemas/browse'
import { getTrackBrowseValues, type TrackListItem } from '@repo/schemas/tracks'
import { EmptyValue, Pill, PillLabel, Pills } from '@repo/ui/components/ds/pill'
import { formatPartialDate } from '@repo/ui/lib/format'
import {
  browseFilterTitle,
  formatFieldValue,
  textValues,
  type BrowseFilterHref,
} from '@/utils/browse-items'
import { workspaceTabLinkProps } from '@/utils/workspace-tab-destination'
import { trackAlbumReference } from '@/utils/track-album-notices'
import { useProviderDisplayName } from '@/hooks/useProviderDisplayName'
import { SpotifyAlbumReferenceLink } from './spotify-album-reference-link'
import { BrowseTagBadges } from './browse-controls'
import { TrackArtistLinks } from './creator-links'
import { DetailLink } from './detail-link'
import {
  playlistFolderPath,
  playlistParent,
  usePlaylistFolders,
} from './playlist-folders'

export function TrackBrowseAlbum({
  track,
  filterHref,
}: {
  track: TrackListItem | Pick<TrackListItem, 'album' | 'albumName'>
  filterHref?: BrowseFilterHref
}) {
  let album = track.album
  if ('albumLinkStrategy' in track) {
    const reference = trackAlbumReference(track)
    if (reference.openBySpotify)
      return (
        <SpotifyAlbumReferenceLink
          trackId={track.id}
          spotifyAlbumId={reference.exactId}
        >
          {track.albumName ?? track.album?.title ?? 'Spotify release'}
        </SpotifyAlbumReferenceLink>
      )
    album = reference.album
  }
  if (album)
    return (
      <DetailLink kind="album" id={album.id} title={`Open ${album.title}`}>
        {track.albumName ?? album.title}
      </DetailLink>
    )
  return track.albumName ? (
    <span
      {...(filterHref
        ? {
            ...workspaceTabLinkProps(
              filterHref({ field: 'album', value: track.albumName }),
              track.albumName,
            ),
            tabIndex: 0,
          }
        : undefined)}
      className="ds-muted truncate"
      title={track.albumName}
    >
      {track.albumName}
    </span>
  ) : null
}

export function TrackAlbumTableValue({
  track,
  filterHref,
}: {
  track: TrackListItem
  filterHref?: BrowseFilterHref
}) {
  if (
    !track.album &&
    !track.albumName &&
    !track.spotifyAlbumId &&
    !track.spotifyTrackId
  )
    return <EmptyValue />
  return <TrackBrowseAlbum track={track} filterHref={filterHref} />
}

export function TrackBrowseTags({
  track,
  field = 'genre',
  onFilter,
  filterHref,
}: {
  track: TrackListItem
  field?: string
  onFilter: (filter: BrowseFilter, keepOpen?: boolean) => void
  filterHref?: BrowseFilterHref
}) {
  return (
    <BrowseTagBadges
      field={field}
      tags={
        field === 'artistTag'
          ? track.artistTags
          : field === 'trackTag'
            ? track.trackTags
            : track.albumTags
      }
      artistTags={field === 'genre' ? track.artistTags : undefined}
      trackTags={field === 'genre' ? track.trackTags : undefined}
      onFilter={onFilter}
      filterHref={filterHref}
      max={2}
    />
  )
}

export function TrackBrowsePlaylists({
  playlists,
}: {
  playlists: TrackListItem['playlists'] | undefined
}) {
  const tree = usePlaylistFolders('tracks', Boolean(playlists?.length)).data
  return playlists?.length ? (
    <Pills max={2} label="Playlists">
      {playlists.map((playlist) => {
        const parent = playlistParent(tree, 'imported', playlist.id)
        const name = parent
          ? playlistFolderPath(tree, parent) + ' / ' + playlist.name
          : playlist.name
        return (
          <Pill asChild key={playlist.id}>
            <DetailLink kind="playlist" id={playlist.id} title={`Open ${name}`}>
              <PillLabel>{name}</PillLabel>
            </DetailLink>
          </Pill>
        )
      })}
    </Pills>
  ) : (
    <EmptyValue />
  )
}

export function TrackBrowseValue({
  track,
  field,
  onFilter,
  filterHref,
}: {
  track: TrackListItem
  field: BrowseField
  onFilter: (filter: BrowseFilter, keepOpen?: boolean) => void
  filterHref?: BrowseFilterHref
}) {
  // A Provider value is an ID; the cell names it as the filter chip does.
  const providerName = useProviderDisplayName(field.key === 'provider')
  if (field.key === 'artist')
    return (
      <TrackArtistLinks
        track={track}
        fallbackHref={
          filterHref
            ? (value) => filterHref({ field: 'artist', value })
            : undefined
        }
      />
    )
  if (field.key === 'album')
    return <TrackAlbumTableValue track={track} filterHref={filterHref} />
  if (field.key === 'playlist')
    return <TrackBrowsePlaylists playlists={track.playlists} />
  if (field.key === 'releaseDate' && track.releaseDate)
    return formatPartialDate(track.releaseDate)
  const value = getTrackBrowseValues(track)[field.key]
  if (['genre', 'trackTag', 'albumTag', 'artistTag'].includes(field.key))
    return textValues(value).length ? (
      <TrackBrowseTags
        track={track}
        field={field.key}
        onFilter={onFilter}
        filterHref={filterHref}
      />
    ) : (
      <EmptyValue />
    )
  if (field.type === 'text' && field.filterable) {
    const values = textValues(value)
    if (!values.length) return <EmptyValue />
    const shown = (value: string) =>
      field.key === 'provider'
        ? providerName(value)
        : formatBrowseFilterValue(field.key, value)
    return (
      <Pills max={2} label={field.label}>
        {values.map((value) => (
          <Pill asChild key={value}>
            <button
              {...(filterHref
                ? workspaceTabLinkProps(
                    filterHref({ field: field.key, value }),
                    shown(value),
                  )
                : undefined)}
              type="button"
              title={browseFilterTitle(field, shown(value))}
              onClick={() => onFilter({ field: field.key, value })}
            >
              <PillLabel>{shown(value)}</PillLabel>
            </button>
          </Pill>
        ))}
      </Pills>
    )
  }
  return formatFieldValue(field, value)
}
