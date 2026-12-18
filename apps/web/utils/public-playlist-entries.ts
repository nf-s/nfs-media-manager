import {
  SoundchartsSnapshotEntriesSchema,
  type PlaylistProvider,
  type SoundchartsPlaylist,
  type SoundchartsPlaylistEntry,
} from '@repo/schemas/soundcharts'
import { fetchApiData } from './api'
import {
  similarBrowseRow,
  type PublicPlaylistBrowseItem,
} from './similar-track-browse'
import { browsePageSize } from './virtual-browse'

export type PublicSnapshot = NonNullable<SoundchartsPlaylist['snapshot']>

export function publicPlaylistItem(
  entry: SoundchartsPlaylistEntry,
  provider: PlaylistProvider,
): PublicPlaylistBrowseItem {
  const { track } = entry
  const native = provider !== 'soundcharts'
  return {
    playlistEntryKey: entry.key,
    playlistDateAdded: entry.dateAdded ?? null,
    title: track?.title ?? entry.title ?? 'Track unavailable',
    artists:
      native && entry.artists?.length
        ? entry.artists
        : native && entry.artist
          ? [entry.artist]
          : track?.artists.length
            ? track.artists
            : entry.artist
              ? [entry.artist]
              : [],
    artworkUrl: track?.artworkUrl ?? entry.artworkUrl,
    durationSec: track?.durationSec ?? entry.durationSec,
    ...(native ? { occurrence: entry, occurrenceProvider: provider } : {}),
    sourceResponseId: entry.responseId,
    sourceJobId: entry.responseJobId,
    releaseDate: track?.releaseDate ?? null,
    version: null,
    code: track?.isrc ?? null,
    matchReview: entry.matchReview,
    track: track ?? undefined,
    playbackSpotifyTrackId: track?.playbackSpotifyTrackId,
    state: track?.inLibrary
      ? 'library'
      : track?.spotifyTrackId
        ? 'spotify'
        : 'unsearched',
    library: null,
    libraryMatch: entry.libraryMatch ?? null,
    spotify: null,
    genres: [],
    genreArtist: null,
    genreSource: null,
    genreEvidence: null,
  }
}

export function publicPlaylistRows(
  entries: SoundchartsPlaylistEntry[],
  provider: PlaylistProvider,
) {
  return entries.map((entry) => {
    const item = publicPlaylistItem(entry, provider)
    return similarBrowseRow({
      ...item,
      occurrence: entry,
      artists: entry.artists?.length
        ? entry.artists
        : entry.artist
          ? [entry.artist]
          : item.artists,
    })
  })
}

/** The table and player must read the same saved version and sort order. */
export async function publicPlaylistPage(
  apiBaseUrl: string,
  id: string,
  params: URLSearchParams,
  page: number,
  signal?: AbortSignal,
) {
  const query = new URLSearchParams(params)
  query.set('offset', String((page - 1) * browsePageSize))
  const result = await fetchApiData(
    apiBaseUrl,
    `/api/v1/soundcharts/playlists/${encodeURIComponent(id)}/snapshot/entries?${query}`,
    SoundchartsSnapshotEntriesSchema,
    { signal },
  )
  if (result.jobId !== query.get('version'))
    throw new Error('Playlist version changed')
  return result
}
