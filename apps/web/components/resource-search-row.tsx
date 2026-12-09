'use client'

import Link from 'next/link'
import { trackListSelection, type LocalTracks } from './track-merge-bar'
import type { ResourceSearchResult } from '@repo/schemas/resource-search'
import type {
  AlbumSource,
  LibraryTrackSource,
} from '@repo/schemas/playback-items'
import { ListRow, RowTitle } from '@repo/ui/components/ds/list-row'
import type { LibraryAddition } from '@/hooks/use-library-addition'
import { playableLibrary } from '@/utils/library-playlists'
import {
  searchResultArtwork,
  searchResultCatalogKind,
  searchResultDestination,
  searchResultKey,
  searchResultLine,
} from '@/utils/resource-search'
import { ItemThumb } from './browse-items'
import { RowMoreMenu } from './action-menu'
import { useCatalogLibraryAddition } from './catalog-detail'
import { DetailLink } from './detail-link'
import { ItemMore, libraryAddMenuItem } from './item-more'
import { LibraryPlaylistPlayButton } from './library-playlist-detail'
import { MediaThumb } from './media-artwork'
import { AlbumInlinePlayButton, LibraryTrackPlayButton } from './play-controls'
import { SmartPlaylistPlayButton } from './playlist-directory-cells'
import { PlaylistPlayButton } from './playlist-detail'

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
}: {
  result: ResourceSearchResult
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
            playlist={{
              id: result.id,
              name: result.title,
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
            playlist={{ id: result.id, name: result.title }}
            library={playable}
            view={result.view}
          />
        ) : null
      return (
        <LibraryPlaylistPlayButton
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

/** Kinds whose controls hold their own More menu. */
const ownMoreKinds = new Set<ResourceSearchResult['kind']>([
  'album',
  'track',
  'film',
  'subscription',
  'mix',
])

/** The result's artwork, opening it as its title does. */
function ResultThumb({ result }: { result: ResourceSearchResult }) {
  const destination = searchResultDestination(result)
  const kind = searchResultArtwork(result)
  if ('href' in destination)
    return (
      <Link
        href={destination.href}
        prefetch={false}
        className="bi-thumb-link"
        aria-label={`Open ${result.title}`}
        tabIndex={-1}
      >
        <MediaThumb kind={kind} src={result.artworkUrl} />
      </Link>
    )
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
      {'href' in destination ? (
        <Link href={destination.href} prefetch={false} title={result.title}>
          {result.title}
        </Link>
      ) : (
        <DetailLink
          {...destination.target}
          title={result.title}
          workspaceLabel={result.title}
        >
          {result.title}
        </DetailLink>
      )}
    </RowTitle>
  )
}

/**
 * One result: artwork and title open it, the second line says what it is,
 * then its controls. Outside the library its More menu offers Add to Library
 * (and Add to playlist… for kinds with library playlists). Once added, the
 * row is a library row.
 */
export function SearchResultRow({
  result,
  id,
  kind = false,
  selected = false,
  tracks,
}: {
  result: ResourceSearchResult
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
  return (
    <ListRow
      id={id}
      data-search-result={searchResultKey(result)}
      {...(tracks
        ? trackListSelection(tracks, result, selected)
        : { selected })}
      thumb={<ResultThumb result={result} />}
      title={<ResultTitle result={result} />}
      by={searchResultLine(result, { kind, inLibrary })}
      play={
        <span className="ds-actions">
          <ResultControls
            result={result}
            addition={addition}
            savedId={savedId}
          />
          {addition && !ownMoreKinds.has(result.kind) && (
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
