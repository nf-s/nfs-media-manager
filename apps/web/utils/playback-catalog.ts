import { CatalogWriteBusySchema } from '@repo/schemas/catalog'
import {
  PlaybackCatalogArtworkSchema,
  PlaybackCatalogInputSchema,
  PlaybackCatalogItemSchema,
  PlaybackCatalogResultSchema,
  spotifyIdPattern,
  type PlaybackCatalogInput,
  type PlaybackCatalogItem,
} from '@repo/schemas/playback'
import {
  libraryTrackPlayable,
  type LibraryTrackSource,
} from '@repo/schemas/playback-items'
import { toast } from '@repo/ui/components/ui/sonner'
import { fetchApiData } from './api'
import {
  playbackReportsTrack,
  type PlayableItem,
  type PlaybackSnapshot,
} from './playback'

export function playbackSpotifyId(
  kind: 'track' | 'album' | 'artist',
  uri: string | null | undefined,
) {
  const prefix = `spotify:${kind}:`
  if (!uri?.startsWith(prefix)) return undefined
  const id = uri.slice(prefix.length)
  return spotifyIdPattern.test(id) ? id : undefined
}

/**
 * The Spotify recording a track's Play uses: its own, or the stored recording
 * a track without one plays through.
 */
export function playedSpotifyTrackId(track: LibraryTrackSource) {
  return playbackSpotifyId('track', libraryTrackPlayable(track)?.uri)
}

export function playbackCatalogArtwork(url: string | null | undefined) {
  return PlaybackCatalogArtworkSchema.safeParse(url).data
}

export function playbackAlbumUri(
  snapshot: PlaybackSnapshot,
  current: PlayableItem | null,
) {
  if (snapshot.albumUri) return snapshot.albumUri
  if (!current || current.albumTitle !== snapshot.albumName) return null
  if (current.kind === 'album' && current.uri === snapshot.contextUri)
    return current.uri
  if (
    current.kind === 'track' &&
    current.uri === (snapshot.relinkedTrackUri ?? snapshot.trackUri)
  )
    return current.albumUri ?? null
  return null
}

/** Only send catalog metadata for the current device item. */
export function currentPlaybackCatalog(
  snapshot: PlaybackSnapshot | null,
  current: PlayableItem | null,
) {
  if (!snapshot) {
    const observation = current && queuedPlaybackCatalog(current)
    return observation && current?.kind === 'track' && current.trackId
      ? {
          ...observation,
          album: current.albumTitle ? { title: current.albumTitle } : undefined,
          originatingTrackId: current.trackId,
        }
      : observation
  }
  if (snapshot.isLocal || snapshot.trackUri?.startsWith('spotify:local:'))
    return null
  const originatingTrackId =
    current?.kind === 'track' && playbackReportsTrack(snapshot, current.uri)
      ? current.trackId
      : undefined
  // An album guessed by the queued library track must not become device evidence.
  const albumUri = originatingTrackId
    ? snapshot.albumUri
    : playbackAlbumUri(snapshot, current)
  const trackUri = snapshot.relinkedTrackUri ?? snapshot.trackUri
  const sameItem =
    current?.uri === (current?.kind === 'album' ? albumUri : trackUri)
  const parsed = PlaybackCatalogItemSchema.safeParse({
    kind: 'track',
    spotifyId: playbackSpotifyId('track', trackUri),
    originatingTrackId,
    title: snapshot.trackName,
    ...(snapshot.isrc ? { isrc: snapshot.isrc } : {}),
    artworkUrl: playbackCatalogArtwork(
      snapshot.artworkUrl ?? (sameItem ? current?.artworkUrl : undefined),
    ),
    durationSec: Math.round(snapshot.durationMs / 1000) || undefined,
    album: snapshot.albumName
      ? {
          title: snapshot.albumName,
          spotifyId: playbackSpotifyId('album', albumUri),
        }
      : undefined,
    artists: snapshot.artistLinks.map(({ name, uri }) => ({
      name,
      spotifyId: playbackSpotifyId('artist', uri),
    })),
  })
  return parsed.success ? parsed.data : null
}

export function queuedPlaybackCatalog(item: PlayableItem) {
  const spotifyAlbumId = playbackSpotifyId('album', item.albumUri)
  const parsed = PlaybackCatalogItemSchema.safeParse({
    kind: item.kind,
    spotifyId: playbackSpotifyId(item.kind, item.uri),
    title: item.title,
    artworkUrl: playbackCatalogArtwork(item.artworkUrl),
    ...(item.kind === 'track' && item.albumTitle && spotifyAlbumId
      ? { album: { title: item.albumTitle, spotifyId: spotifyAlbumId } }
      : {}),
    artists:
      item.credits?.map(({ name }) => ({ name })) ??
      (item.artist ? [{ name: item.artist }] : []),
  })
  return parsed.success ? parsed.data : null
}

const CATALOG_RETRY_DELAY_MS = 1_000

export async function recordPlaybackCatalog(
  apiBaseUrl: string,
  operation: PlaybackCatalogInput['operation'],
  items: PlaybackCatalogItem[],
  signal?: AbortSignal,
) {
  const body = JSON.stringify(
    PlaybackCatalogInputSchema.parse({ operation, items }),
  )
  const save = () =>
    fetchApiData(
      apiBaseUrl,
      '/api/v1/playback/catalog',
      PlaybackCatalogResultSchema,
      {
        method: 'POST',
        signal,
        body,
        errorData: { status: 503, schema: CatalogWriteBusySchema },
      },
    )
  try {
    return await save()
  } catch (error) {
    if (!isPlaybackCatalogBusy(error)) throw error
    signal?.throwIfAborted()
    await new Promise<void>((resolve) =>
      setTimeout(resolve, CATALOG_RETRY_DELAY_MS),
    )
    signal?.throwIfAborted()
    return save()
  }
}

export function isPlaybackCatalogBusy(error: unknown) {
  return Boolean(
    error &&
    typeof error === 'object' &&
    'statusCode' in error &&
    error.statusCode === 503 &&
    (('data' in error &&
      CatalogWriteBusySchema.safeParse(error.data).success) ||
      // A browser can reach an earlier API while the two Workers roll out.
      ('message' in error &&
        error.message === 'The library is busy. Try again shortly.')),
  )
}

/** Keep the original batch available after the player or queue changes. */
export function offerPlaybackCatalogRetry(
  error: unknown,
  retry: () => void,
  id?: string | number,
) {
  return toast.error('Could not save playback details.', {
    id,
    description: isPlaybackCatalogBusy(error)
      ? 'Another library update is in progress. Playback can continue.'
      : undefined,
    duration: Infinity,
    action: { label: 'Retry', onClick: retry },
  })
}

/** Queue and recovery reads do not have a mounted query to hold failed writes. */
export function createPlaybackCatalogRecorder(apiBaseUrl: string) {
  type Operation = PlaybackCatalogInput['operation']
  const seen = new Set<string>()
  const failed = new Map<
    string,
    { operation: Operation; item: PlaybackCatalogItem }
  >()
  let notice: string | number | undefined
  let recording = Promise.resolve()

  function retry() {
    notice = undefined
    const groups = new Map<Operation, PlaybackCatalogItem[]>()
    for (const { operation, item } of failed.values()) {
      const items = groups.get(operation) ?? []
      items.push(item)
      groups.set(operation, items)
    }
    for (const [operation, items] of groups) observe(operation, items)
  }

  function observe(operation: Operation, items: PlaybackCatalogItem[]) {
    const unique = new Map(
      items.map((item) => [`${operation}:${JSON.stringify(item)}`, item]),
    )
    const pending = [...unique].filter(([key]) => !seen.has(key))
    for (const [key] of pending) seen.add(key)
    while (seen.size > 500) {
      const oldest = seen.values().next().value
      if (oldest === undefined) break
      seen.delete(oldest)
    }
    for (let offset = 0; offset < pending.length; offset += 50) {
      const batch = pending.slice(offset, offset + 50)
      const submitted = batch.map(([, item]) => item)
      // Queue and recovery batches share the same writer lock.
      recording = recording
        .then(() => recordPlaybackCatalog(apiBaseUrl, operation, submitted))
        .then(
          () => {
            for (const [key] of batch) failed.delete(key)
            if (notice !== undefined && !failed.size) {
              toast.dismiss(notice)
              notice = undefined
            }
          },
          (error: unknown) => {
            const busy = isPlaybackCatalogBusy(error)
            for (const [key, item] of batch) {
              seen.delete(key)
              if (!busy) failed.set(key, { operation, item })
            }
            if (!busy) notice = offerPlaybackCatalogRetry(error, retry, notice)
          },
        )
    }
  }
  return observe
}
