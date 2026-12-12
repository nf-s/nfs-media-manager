'use client'

import Link from 'next/link'
import { Fragment, type ReactNode } from 'react'
import { trackListSelection, type LocalTracks } from './track-merge-bar'
import type { ResourceSearchResult } from '@repo/schemas/resource-search'
import type {
  AlbumSource,
  LibraryTrackSource,
} from '@repo/schemas/playback-items'
import { ListRow, RowTitle } from '@repo/ui/components/ds/list-row'
import { EMPTY_VALUE } from '@repo/ui/lib/format'
import { formatSubscriptionPublished } from '@/utils/subscriptions'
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
} from '@/utils/resource-search'
import { ArtistListRow } from './artist-browse-views'
import { ItemThumb } from './browse-items'
import { RowMoreMenu } from './action-menu'
import { useCatalogLibraryAddition } from './catalog-detail'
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
          published={formatSubscriptionPublished(
            result.publishedAt,
            result.publishedPrecision ?? 'time',
          )}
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
