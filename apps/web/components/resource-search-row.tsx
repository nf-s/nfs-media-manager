'use client'

import { shouldAutoFocusText } from '@repo/ui/lib/focus'
import Link from 'next/link'
import { Fragment, useRef, useState, type ReactNode } from 'react'
import { trackListSelection, type LocalTracks } from './track-merge-bar'
import type { ResourceSearchResult } from '@repo/schemas/resource-search'
import type {
  AlbumSource,
  LibraryTrackSource,
} from '@repo/schemas/playback-items'
import { ListRow, RowTitle } from '@repo/ui/components/ds/list-row'
import { EMPTY_VALUE, formatAge } from '@repo/ui/lib/format'
import { LayoutGrid, Pencil, Search, Trash2, X } from 'lucide-react'
import { AlbumDetailSchema } from '@repo/schemas/media'
import { tracksInAlbum } from '@repo/schemas/playback-items'
import { Thumb } from '@repo/ui/components/ds/artwork'
import { BrowseActions, PlayPair } from '@repo/ui/components/ds/play'
import { fetchApiData } from '@/utils/api'
import {
  createAlbumPlaybackSource,
  restorePlaybackSource,
} from '@/utils/playback-source'
import {
  removeRecentSource,
  renameRecentPlaylist,
  type RecentSource,
} from '@/utils/recently-played'
import { useLibraryPlaylistActions } from './library-playlist-actions'
import {
  playlistFolderPath,
  playlistParent,
  usePlaylistFolders,
} from './playlist-folders'
import { PlaylistNamePopover } from './playlist-name-popover'
import type { MixItem } from '@/utils/mix-queue'
import { useMixPlayback } from './mix-playback-provider'
import { useMixPlayControls } from './mix-play-controls'
import { usePlayback, usePlaybackControls } from './playback-provider'
import { useConfig } from './providers'
import { SourcePlayButton } from './source-play-button'
import type { LibraryAddition } from '@/hooks/use-library-addition'
import { usePhoneWidth } from '@/hooks/useGridDensity'
import { playableLibrary } from '@/utils/library-playlists'
import {
  searchResultArtwork,
  searchResultCatalogKind,
  searchResultDestination,
  searchResultKey,
  searchResultKindLabel,
  searchResultLine,
  searchResultPublished,
} from '@/utils/resource-search'
import { ArtistListRow } from './artist-browse-views'
import { ItemThumb } from './browse-items'
import { RowMoreMenu, type DetailMenuItem } from './action-menu'
import { CatalogItemMore, useCatalogLibraryAddition } from './catalog-detail'
import { CreatorLinks, TrackArtistLinks } from './creator-links'
import { DetailLink } from './detail-link'
import { ItemMore, libraryAddMenuItem } from './item-more'
import { LibraryPlaylistPlayButton } from './library-playlist-detail'
import { MediaThumb } from './media-artwork'
import { AlbumInlinePlayButton, LibraryTrackPlayButton } from './play-controls'
import { SmartPlaylistPlayButton } from './playlist-directory-cells'
import { PlaylistPlayButton } from './playlist-detail'
import { MediaListRow } from './media-browse-views'
import { SubscriptionListRow } from './subscription-browse-views'
import { TrackBrowseAlbum } from './track-browse-cells'
import { TrackListRow } from './track-browse-views'

const sourceLabels: Record<RecentSource['kind'], string> = {
  album: 'Album',
  playlist: 'Playlist',
  'library-playlist': 'Playlist',
  artist: 'Artist',
  mix: 'Mix',
  browse: 'Browse',
  search: 'Search',
  similar: 'Similar',
  explore: 'Similar · Explore',
}

function sourceArtwork({ kind, artworkUrl }: RecentSource) {
  if (kind === 'browse' || kind === 'search') {
    const Icon = kind === 'browse' ? LayoutGrid : Search
    return (
      <Thumb>
        <Icon className="ds-i" aria-hidden />
      </Thumb>
    )
  }
  return (
    <MediaThumb
      kind={
        kind === 'mix'
          ? 'album'
          : kind === 'explore' || kind === 'similar'
            ? 'track'
            : kind === 'library-playlist'
              ? 'playlist'
              : kind
      }
      src={artworkUrl}
    />
  )
}

function sourceTooltip({ kind, title }: RecentSource) {
  switch (kind) {
    case 'search':
      return 'Open Tracks with this search'
    case 'browse':
      return 'Open ' + title + ' with these filters'
    case 'explore':
      return 'Open ' + title + ' · Similar, Explore'
    case 'artist':
      return 'Open ' + title + ' · Tracks'
    default:
      return 'Open ' + title
  }
}

function recentPlaylistLibrary(entry: RecentSource) {
  const descriptor = entry.replay?.descriptor
  if (descriptor?.type === 'browse') return descriptor.collection
  if (descriptor?.type === 'library-playlist') return descriptor.library
  const url = new URL(entry.href, 'https://workspace.invalid')
  return url.searchParams.get('mediaType') === 'album' ? 'albums' : 'tracks'
}

function RecentPlaylistMenu({
  entry,
  id,
  remove,
}: {
  entry: RecentSource
  id: string
  remove: DetailMenuItem
}) {
  const actions = useLibraryPlaylistActions()
  const anchor = useRef<HTMLElement | null>(null)
  const [renaming, setRenaming] = useState(false)
  const descriptor = entry.replay?.descriptor
  const smart = descriptor?.type === 'browse'
  const playlist = {
    id,
    name: entry.title,
    library: recentPlaylistLibrary(entry),
  } satisfies Parameters<typeof actions.rename>[0]
  const items: DetailMenuItem[] = []
  if (smart)
    items.push({
      label: 'Open in Browse',
      icon: <LayoutGrid className="ds-i" data-size="sm" aria-hidden />,
      href: entry.href,
    })
  items.push(
    {
      label: 'Rename',
      icon: <Pencil className="ds-i" data-size="sm" aria-hidden />,
      onSelect: (button) => {
        anchor.current = button
        setRenaming(true)
      },
    },
    {
      label: smart ? 'Delete smart playlist' : 'Delete playlist',
      icon: <Trash2 className="ds-i" data-size="sm" aria-hidden />,
      onSelect: () =>
        void actions.remove({
          ...playlist,
          type: smart ? 'smart' : 'playlist',
        }),
    },
    remove,
  )
  return (
    <>
      <RowMoreMenu title={entry.title} items={items} expanded={renaming} />
      {renaming && (
        <PlaylistNamePopover
          mode="rename"
          anchor={anchor}
          initialName={entry.title}
          showOnMount
          sheet
          onSubmit={async (name) => {
            await actions.rename(playlist, name)
            renameRecentPlaylist(entry.key, name)
          }}
          onOpenChange={(open) => {
            if (!open) setRenaming(false)
          }}
        />
      )}
    </>
  )
}

function RecentAdditionMenu({
  id,
  title,
  kind,
  remove,
}: {
  id: string
  title: string
  kind: 'playlist' | 'artist'
  remove: DetailMenuItem
}) {
  const { addition } = useCatalogLibraryAddition({
    id,
    title,
    kind,
    inLibrary: false,
  })
  return (
    <RowMoreMenu
      title={title}
      items={addition ? [libraryAddMenuItem(addition), remove] : [remove]}
      feedback={addition?.feedback}
    />
  )
}

function sourceMenu(entry: RecentSource, removed: boolean) {
  const { kind, itemId, title } = entry
  const remove = {
    label: 'Remove from this list',
    icon: <X className="ds-i" data-size="sm" aria-hidden />,
    onSelect: (button: HTMLElement) => {
      const row = button.closest('.ds-row')
      const neighbour = row?.nextElementSibling ?? row?.previousElementSibling
      const next =
        neighbour?.querySelector<HTMLElement>(
          '.ds-row-title[href],button:enabled',
        ) ??
        button
          .closest('.search-page')
          ?.querySelector<HTMLInputElement>('input[type="search"]')
      removeRecentSource(entry.key)
      if (!(next instanceof HTMLInputElement) || shouldAutoFocusText())
        next?.focus()
    },
  }
  if (
    !removed &&
    itemId &&
    (kind === 'album' ||
      kind === 'mix' ||
      kind === 'explore' ||
      kind === 'similar')
  ) {
    return (
      <CatalogItemMore
        kind={
          kind === 'album'
            ? 'album'
            : kind === 'mix'
              ? 'subscription-item'
              : 'track'
        }
        library={
          kind === 'album' ? 'albums' : kind === 'mix' ? 'mixes' : 'tracks'
        }
        item={{ id: itemId, title, inLibrary: entry.inLibrary }}
        extraItems={[remove]}
      />
    )
  }
  if (!removed && kind === 'library-playlist' && itemId)
    return <RecentPlaylistMenu entry={entry} id={itemId} remove={remove} />
  if (
    !removed &&
    itemId &&
    entry.inLibrary === false &&
    (kind === 'playlist' || kind === 'artist')
  )
    return (
      <RecentAdditionMenu
        id={itemId}
        title={title}
        kind={kind}
        remove={remove}
      />
    )
  return <RowMoreMenu title={title} items={[remove]} />
}

export function RecentSourceRow({
  entry,
  removed,
}: {
  entry: RecentSource
  removed: boolean
}) {
  const { apiBaseUrl } = useConfig()
  const view = usePlayback()
  const controls = usePlaybackControls()
  const mix = useMixPlayback()
  const { kind, title, href, itemId, replay } = entry
  const smartId =
    kind === 'library-playlist' && replay?.descriptor.type === 'browse'
      ? itemId
      : null
  const library =
    !removed && (kind === 'playlist' || kind === 'library-playlist')
      ? recentPlaylistLibrary(entry)
      : null
  const folders = usePlaylistFolders(library).data
  const parent =
    library && itemId
      ? playlistParent(
          folders,
          kind === 'playlist' ? 'imported' : 'library',
          itemId,
        )
      : null
  const playing =
    !removed &&
    (entry.mix
      ? mix.currentId === itemId && mix.playing
      : view.source?.href === href && view.snapshot?.paused === false)
  const thumb = sourceArtwork(entry)
  const more = sourceMenu(entry, removed)
  const play = removed ? (
    <BrowseActions place="row">{more}</BrowseActions>
  ) : entry.mix ? (
    <RecentMix item={entry.mix} more={more} />
  ) : replay || kind === 'album' ? (
    <SourcePlayButton
      title={title}
      feedbackKey={'recent:' + entry.key}
      emptyReason="No tracks."
      playing={playing}
      loadSource={async (action) => {
        if (replay) {
          // Queue counts tracks, even when Play would keep an album together.
          const { descriptor } = replay
          const source = restorePlaybackSource(apiBaseUrl, {
            ...replay,
            descriptor:
              action === 'queue' && 'groupAlbums' in descriptor
                ? { ...descriptor, groupAlbums: false }
                : descriptor,
            href,
            startIndex: 0,
          })
          return {
            ...source,
            startInOrder: descriptor.type === 'similar-tracks',
            title,
            detail: entry.detail,
            artworkUrl: entry.artworkUrl,
            itemId: itemId ?? undefined,
            inLibrary: entry.inLibrary,
          }
        }
        const album = await fetchApiData(
          apiBaseUrl,
          '/api/v1/albums/' + encodeURIComponent(itemId ?? ''),
          AlbumDetailSchema,
        )
        const source = createAlbumPlaybackSource(album, href)
        return action === 'queue'
          ? { ...source, load: async () => tracksInAlbum(album) }
          : source
      }}
      more={more}
    />
  ) : playing ? (
    <PlayPair
      place="row"
      title={title}
      playing
      queueInMore
      onPlay={controls.toggle}
      onQueue={() => undefined}
      more={more}
    />
  ) : (
    <BrowseActions place="row">{more}</BrowseActions>
  )
  return (
    <ListRow
      data-touch={removed ? '' : undefined}
      playing={playing}
      thumb={
        removed ? (
          thumb
        ) : smartId ? (
          <DetailLink
            kind="library-playlist"
            id={smartId}
            className="bi-thumb-link"
            aria-label={'Open ' + title}
            tabIndex={-1}
          >
            {thumb}
          </DetailLink>
        ) : (
          <Link
            href={href}
            prefetch={false}
            className="bi-thumb-link"
            aria-label={'Open ' + title}
            tabIndex={-1}
          >
            {thumb}
          </Link>
        )
      }
      title={
        <RowTitle>
          {removed ? (
            <span>{title}</span>
          ) : smartId ? (
            <DetailLink
              kind="library-playlist"
              id={smartId}
              title={sourceTooltip(entry)}
            >
              {title}
            </DetailLink>
          ) : (
            <Link href={href} prefetch={false} title={sourceTooltip(entry)}>
              {title}
            </Link>
          )}
        </RowTitle>
      }
      by={[
        sourceLabels[kind],
        parent && playlistFolderPath(folders, parent),
        removed ? 'Removed from the library' : entry.detail,
        playing ? 'Playing now' : formatAge(entry.playedAt),
      ]
        .filter(Boolean)
        .join(' · ')}
      play={play}
    />
  )
}
function RecentMix({ item, more }: { item: MixItem; more: ReactNode }) {
  const controls = useMixPlayControls(item)
  return controls ? (
    <PlayPair place="row" {...controls} more={more} />
  ) : (
    <BrowseActions place="row">{more}</BrowseActions>
  )
}

type Result<Kind extends ResourceSearchResult['kind']> = Extract<
  ResourceSearchResult,
  { kind: Kind }
>

/** An album result as the album play controls read it. */
export function searchAlbumSource(album: Result<'album'>): AlbumSource {
  return {
    id: album.id,
    title: album.title,
    artworkUrl: album.artworkUrl,
    trackCount: album.trackCount,
    spotifyUrl: album.spotifyUrl,
    links: album.links,
    providerReferences: album.providerReferences,
    credits: album.creators.map((creator, billingOrder) => ({
      id: creator.id,
      name: creator.name,
      role: 'artist',
      billingOrder,
    })),
  }
}

/** A track result as the track play controls read it. */
export function searchTrackSource(track: Result<'track'>): LibraryTrackSource {
  return {
    id: track.id,
    title: track.title,
    artworkUrl: track.artworkUrl,
    artists: track.artists,
    artistCredits: track.artistCredits,
    album: track.album,
    albumName: track.albumName,
    spotifyTrackId: track.spotifyTrackId,
    spotifyAlbumId: track.spotifyAlbumId,
  }
}

/**
 * The controls a kind has in its own list: Play, Add to queue and More for
 * albums and tracks; the play pair for playlists; More alone for films,
 * subscription items and mixes. More is for library items only.
 */
function ResultControls({
  result,
  addition,
  savedId,
  playlistMore,
}: {
  result: ResourceSearchResult
  playlistMore?: ReactNode
  /** Add to Library while the result is outside the library. */
  addition?: LibraryAddition
  /** The library ID, once saved. */
  savedId: string
}) {
  const item = { id: savedId, title: result.title }
  switch (result.kind) {
    case 'album':
      return (
        <AlbumInlinePlayButton
          album={searchAlbumSource(result)}
          more={<ItemMore library="albums" item={item} addition={addition} />}
        />
      )
    case 'track':
      return (
        <LibraryTrackPlayButton
          track={searchTrackSource(result)}
          more={<ItemMore library="tracks" item={item} addition={addition} />}
        />
      )
    case 'playlist': {
      const playable = result.library ? playableLibrary(result.library) : null
      if (result.playlistType === 'imported')
        return (
          <PlaylistPlayButton
            more={playlistMore}
            playlist={{
              id: result.id,
              name: result.title,
              artworkUrl: result.artworkUrl,
              inLibrary: result.inLibrary,
              ...(result.itemCount === null
                ? {}
                : { trackCount: result.itemCount }),
            }}
          />
        )
      if (!playable) return null
      if (result.playlistType === 'smart')
        return result.view ? (
          <SmartPlaylistPlayButton
            more={playlistMore}
            playlist={{ id: result.id, name: result.title }}
            library={playable}
            view={result.view}
          />
        ) : null
      return (
        <LibraryPlaylistPlayButton
          more={playlistMore}
          playlist={{
            id: result.id,
            name: result.title,
            entryCount: result.itemCount ?? 0,
          }}
          library={playable}
        />
      )
    }
    case 'film':
    case 'subscription':
    case 'mix':
      return (
        <ItemMore
          library={
            result.kind === 'film'
              ? 'films'
              : result.kind === 'mix'
                ? 'mixes'
                : 'subscriptions'
          }
          item={item}
          addition={addition}
          place="row"
        />
      )
    default:
      return null
  }
}

/** The result's artwork, opening it as its title does. */
function ResultThumb({ result }: { result: ResourceSearchResult }) {
  const destination = searchResultDestination(result)
  const kind = searchResultArtwork(result)
  return (
    <ItemThumb
      kind={kind}
      src={result.artworkUrl}
      title={result.title}
      target={destination.target}
      contain={result.kind === 'subscription' && result.type === 'spotify'}
    />
  )
}

function ResultTitle({ result }: { result: ResourceSearchResult }) {
  const destination = searchResultDestination(result)
  return (
    <RowTitle>
      <DetailLink
        {...destination.target}
        title={result.title}
        workspaceLabel={result.title}
      >
        {result.title}
      </DetailLink>
    </RowTitle>
  )
}

/**
 * What a result's second line says before its Browse line: its kind on a
 * recently opened row, Outside library, and the other name that matched.
 */
function resultNotes(
  result: ResourceSearchResult,
  { kind, inLibrary }: { kind: boolean; inLibrary: boolean },
) {
  return [
    kind ? searchResultKindLabel(result) : '',
    inLibrary ? '' : 'Outside library',
    result.matchedName ? `Matched “${result.matchedName}”` : '',
  ].filter(Boolean)
}

/** The notes, then the line the kind's Browse row shows. */
function withNotes(notes: string[], line: ReactNode) {
  if (!notes.length) return line
  return (
    <>
      {notes.join(' · ')}
      {line ? ' · ' : null}
      {line}
    </>
  )
}

/** Albums and Films Browse: the creators, then the year. */
function mediaLine(result: Result<'album'> | Result<'film'>) {
  const year = result.releaseDate?.slice(0, 4)
  if (!result.creators.length) return year ?? null
  return (
    <>
      <CreatorLinks
        creators={result.creators}
        kind={result.kind === 'album' ? 'artist' : 'person'}
      />
      {year ? ` · ${year}` : null}
    </>
  )
}

/** Tracks Browse: the artists, then the album. */
function trackLine(result: Result<'track'>) {
  const album = result.album || result.albumName
  if (!result.artists.length && !album) return null
  return (
    <>
      <TrackArtistLinks track={result} />
      {album && (
        <>
          {' '}
          · <TrackBrowseAlbum track={result} />
        </>
      )}
    </>
  )
}

/** Subscriptions and Mixes Browse: the channel or show. */
function sourceLine(result: Result<'subscription'> | Result<'mix'>) {
  if (!result.creators.length) return null
  return result.creators.map((creator, index) => (
    <Fragment key={creator.id ?? creator.name}>
      {index > 0 && ', '}
      {creator.id ? (
        <DetailLink
          kind={result.kind === 'mix' ? 'show' : 'channel'}
          id={creator.id}
        >
          {creator.name}
        </DetailLink>
      ) : (
        creator.name
      )}
    </Fragment>
  ))
}

/**
 * One result, drawn with the list row of its kind's Browse page: Tracks,
 * Albums, Films, Artists, Subscriptions and Mixes. Kinds whose directories
 * are tables (playlists, collections, people, channels, shows) keep a plain
 * row. Artwork and title open it, the second line says what it is, then its
 * controls. Outside the library its More menu offers Add to Library (and Add
 * to playlist… for kinds with library playlists). Once added, the row is a
 * library row.
 */
export function SearchResultRow({
  result,
  maxScrobbles,
  id,
  kind = false,
  selected = false,
  tracks,
}: {
  result: ResourceSearchResult
  maxScrobbles?: number
  id?: string
  /** Name the kind on the second line, as Recently opened does. */
  kind?: boolean
  selected?: boolean
  tracks?: LocalTracks
}) {
  const { addition, savedId } = useCatalogLibraryAddition({
    id: result.id,
    kind: searchResultCatalogKind(result),
    title: result.title,
    inLibrary: result.inLibrary,
  })
  const inLibrary = !addition
  const notes = resultNotes(result, { kind, inLibrary })
  const rowProps = { id, 'data-search-result': searchResultKey(result) }
  const phone = usePhoneWidth()
  const playlistMore =
    phone &&
    result.kind === 'playlist' &&
    addition &&
    (result.playlistType === 'imported' ||
      (result.library &&
        playableLibrary(result.library) &&
        (result.playlistType !== 'smart' || result.view))) ? (
      <RowMoreMenu
        title={result.title}
        items={[libraryAddMenuItem(addition)]}
        feedback={addition.feedback}
      />
    ) : undefined
  const controls = (
    <ResultControls
      result={result}
      addition={addition}
      savedId={savedId}
      playlistMore={playlistMore}
    />
  )
  switch (result.kind) {
    case 'track': {
      const selection = tracks
        ? trackListSelection(tracks, result, selected)
        : { selected }
      return (
        <TrackListRow
          maxScrobbles={maxScrobbles}
          rowProps={rowProps}
          selected={selection.selected}
          action={'action' in selection ? selection.action : undefined}
          track={{
            id: result.id,
            title: result.title,
            artworkUrl: result.artworkUrl,
            durationSec: result.durationSec,
            scrobbles: result.scrobbles ?? undefined,
            dateAdded: result.dateAdded,
          }}
          titleActions={null}
          by={withNotes(notes, trackLine(result))}
          play={controls}
          tags={null}
        />
      )
    }
    case 'album':
    case 'film':
      return (
        <MediaListRow
          rowProps={rowProps}
          selected={selected}
          item={{
            kind: result.kind,
            id: result.id,
            title: result.title,
            artworkUrl: result.artworkUrl,
          }}
          by={withNotes(notes, mediaLine(result))}
          play={controls}
        />
      )
    case 'artist':
      return (
        <ArtistListRow
          rowProps={rowProps}
          selected={selected}
          artist={{
            id: result.id,
            name: result.title,
            artworkUrl: result.artworkUrl,
            albumCount: result.albumCount,
          }}
          // Search has no country: the line keeps the artist's counts.
          by={searchResultLine(result, { kind, inLibrary })}
          play={
            addition && (
              <span className="ds-actions">
                <RowMoreMenu
                  title={result.title}
                  items={[libraryAddMenuItem(addition)]}
                  place="row"
                  feedback={addition.feedback}
                />
              </span>
            )
          }
        />
      )
    case 'subscription':
    case 'mix':
      return (
        <SubscriptionListRow
          rowProps={rowProps}
          selected={selected}
          item={{
            kind: result.kind,
            id: result.id,
            title: result.title,
            artworkUrl: result.artworkUrl,
            contain:
              result.kind === 'subscription' && result.type === 'spotify',
          }}
          by={withNotes(notes, sourceLine(result))}
          play={controls}
          published={searchResultPublished(result)}
          duration={EMPTY_VALUE}
          views={result.kind === 'subscription' ? EMPTY_VALUE : undefined}
        />
      )
    default:
      return (
        <ListRow
          {...rowProps}
          selected={selected}
          thumb={<ResultThumb result={result} />}
          title={<ResultTitle result={result} />}
          by={searchResultLine(result, { kind, inLibrary })}
          play={
            <span className="ds-actions">
              {controls}
              {addition && !playlistMore && (
                <RowMoreMenu
                  title={result.title}
                  items={[libraryAddMenuItem(addition)]}
                  place="row"
                  feedback={addition.feedback}
                />
              )}
            </span>
          }
        />
      )
  }
}
