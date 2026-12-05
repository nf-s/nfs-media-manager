import { ExternalLinkSchema } from './common'
import type { AlbumDetail, AlbumListItem } from './media'
import { spotifyIdPattern, type PlayableItem } from './playback'
import type { TrackDetail, TrackListItem } from './tracks'

export type AlbumLinkSource = Pick<AlbumListItem, 'spotifyUrl'> & {
  links: ReadonlyArray<{ url: string }>
  providerReferences: ReadonlyArray<{
    referenceType: string
    externalId: string
  }>
}

export function spotifyAlbumUrl(
  value: string | null | undefined,
): string | undefined {
  const parsed = ExternalLinkSchema.shape.url.safeParse(value)
  if (!parsed.success) return undefined
  const url = new URL(parsed.data)
  const match = /^\/(?:intl-[a-z]{2}\/)?album\/([A-Za-z0-9]{22})\/?$/.exec(
    url.pathname,
  )
  return url.protocol === 'https:' &&
    url.hostname === 'open.spotify.com' &&
    !url.username &&
    !url.password &&
    !url.port &&
    match?.[1]
    ? `https://open.spotify.com/album/${match[1]}`
    : undefined
}

export function albumSpotifyDestination<T extends AlbumLinkSource>(
  item: T,
): string | undefined {
  for (const value of [
    item.spotifyUrl,
    ...item.links.map((link) => link.url),
  ]) {
    const url = spotifyAlbumUrl(value)
    if (url) return url
  }
  for (const ref of item.providerReferences) {
    if (ref.referenceType !== 'spotify') continue
    const id = ref.externalId.replace(/^spotify:album:/, '')
    if (/^[A-Za-z0-9]{22}$/.test(id))
      return `https://open.spotify.com/album/${id}`
    const url = spotifyAlbumUrl(ref.externalId)
    if (url) return url
  }
  return undefined
}

export function albumSpotifyUri(item: AlbumLinkSource): string | undefined {
  const id = /\/album\/([A-Za-z0-9]{22})$/.exec(
    albumSpotifyDestination(item) ?? '',
  )?.[1]
  return id ? `spotify:album:${id}` : undefined
}

export function spotifyTrackUri(
  externalId: string | null | undefined,
): string | undefined {
  return externalId && spotifyIdPattern.test(externalId)
    ? `spotify:track:${externalId}`
    : undefined
}

/** A track from the track library, with a Spotify ID only when matched. */
export type LibraryTrackSource = Pick<
  TrackListItem,
  'spotifyTrackId' | 'title' | 'artists' | 'album' | 'albumName' | 'artworkUrl'
> &
  Partial<
    Pick<TrackListItem, 'id' | 'artistCredits' | 'playbackSpotifyTrackId'> &
      Pick<TrackDetail, 'spotifyAlbumId'>
  >

export type AlbumSource = Pick<
  AlbumListItem,
  'id' | 'title' | 'artworkUrl' | 'credits' | 'trackCount'
> &
  AlbumLinkSource
type TrackSource = { externalId: string | null; title: string }

function albumCredits(album: AlbumSource) {
  return album.credits
    .filter((credit) => credit.role === 'artist')
    .map(({ id, name }) => ({ id, name }))
}

function albumArtist(album: AlbumSource): string {
  return albumCredits(album)
    .map((credit) => credit.name)
    .join(', ')
}

/** The album as a playable item, optionally starting at one of its tracks. */
export function albumPlayable(
  album: AlbumSource,
  startTrack?: TrackSource,
): PlayableItem | null {
  const uri = albumSpotifyUri(album)
  if (!uri) return null
  const startUri = spotifyTrackUri(startTrack?.externalId)
  if (startTrack && !startUri) return null
  return {
    kind: 'album',
    uri,
    ...(startUri ? { startUri } : {}),
    title: album.title,
    artist: albumArtist(album),
    albumId: album.id,
    albumTitle: album.title,
    artworkUrl: album.artworkUrl,
    trackCount: album.trackCount,
    credits: albumCredits(album),
  }
}

export function trackPlayable(
  album: AlbumSource,
  track: TrackSource,
): PlayableItem | null {
  const uri = spotifyTrackUri(track.externalId)
  if (!uri) return null
  const albumUri = albumSpotifyUri(album)
  return {
    kind: 'track',
    uri,
    title: track.title,
    artist: albumArtist(album),
    albumId: album.id,
    ...(albumUri ? { albumUri } : {}),
    albumTitle: album.title,
    artworkUrl: album.artworkUrl,
    trackCount: 1,
    credits: albumCredits(album),
  }
}

/** A library track as a single-track item; its album is the linked library album, if any. */
export function libraryTrackPlayable(
  track: LibraryTrackSource,
): PlayableItem | null {
  const nativeUri = spotifyTrackUri(track.spotifyTrackId)
  const uri = nativeUri ?? spotifyTrackUri(track.playbackSpotifyTrackId)
  if (!uri) return null
  const albumUri =
    nativeUri &&
    track.spotifyAlbumId &&
    spotifyIdPattern.test(track.spotifyAlbumId)
      ? `spotify:album:${track.spotifyAlbumId}`
      : undefined
  return {
    kind: 'track',
    uri,
    title: track.title,
    artist: track.artists.join(', '),
    albumId: track.album?.id ?? null,
    ...(albumUri ? { albumUri } : {}),
    albumTitle: track.album?.title ?? track.albumName ?? '',
    artworkUrl: track.artworkUrl,
    trackCount: 1,
    ...(track.id ? { trackId: track.id } : {}),
    credits: track.artists.map((name) => ({
      id:
        track.artistCredits?.find((credit) => credit.name === name)?.id ?? null,
      name,
    })),
  }
}

export function tracksInAlbum(
  album: AlbumDetail,
  selection?: readonly AlbumDetail['tracks'][number][],
): PlayableItem[] {
  const tracks = (
    selection ?? [...album.tracks].sort((a, b) => a.position - b.position)
  ).flatMap(({ track }) => {
    const playable = libraryTrackPlayable(track)
    return playable ? [playable] : []
  })
  if (tracks.length || selection) return tracks
  const playable = albumPlayable(album)
  return playable ? [playable] : []
}

/** A whole album is one item. A release without an album URI can still supply tracks. */
export function albumPlaybackItems(album: AlbumDetail): PlayableItem[] {
  const item = albumPlayable(album)
  return item ? [item] : tracksInAlbum(album)
}
