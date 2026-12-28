import { isDeepStrictEqual } from 'node:util'
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm'
import type {
  PlaybackCatalogInput,
  PlaybackCatalogItem,
  PlaybackCatalogResult,
} from '@repo/schemas/playback'
import { db } from '@/lib/db'
import { artist, libraryTrack, mediaCredit, mediaItem } from '@/schemas/db'
import { observeNamedArtistIdentities } from './catalog-artist-identities'
import {
  observeCatalogMedia,
  observeResolvedCatalogBatch,
  resolveCatalogObservation,
  resolveCatalogReferences,
} from './catalog-discoveries'
import { lockInteractiveCatalogWrites } from './catalog-write-lock'
import type { CatalogLockWriter } from './catalog-write-diagnostics'
import {
  observeSpotifyTrackAndAlbum,
  spotifyTrackAndAlbumObservations,
} from './music-catalog-observations'
import { playbackRecordingMembers } from './playback-recording-membership'
import { readPlaybackAlbumParent } from './spotify-album-reference'
import { tryObserveQueueRecordings } from './spotify-catalog-observation-batch'

const playbackWriters = {
  playback: 'playback-current',
  'playback-queue': 'playback-queue',
  'playback-recovery': 'playback-recovery',
} satisfies Record<PlaybackCatalogInput['operation'], CatalogLockWriter>

type Transaction = Parameters<typeof observeCatalogMedia>[0]
type Track = ReturnType<typeof spotifyTrackAndAlbumObservations>
type SavedTrack = Awaited<ReturnType<typeof observeSpotifyTrackAndAlbum>>
type QueueAlbums = NonNullable<Awaited<ReturnType<typeof observeQueueAlbums>>>

// A different set of artist names can hide the unique library owner of an
// earlier Spotify ID. Keep the old batch boundaries when that could happen.
function sameBilling(tracks: Track[]) {
  const [first] = tracks
  return tracks.every(({ recording }) =>
    isDeepStrictEqual(recording.media.credits, first?.recording.media.credits),
  )
}

async function observeQueueAlbums(tx: Transaction, tracks: Track[]) {
  if (
    tracks.some(({ album }) => album && !album.media.externalId) &&
    !sameBilling(tracks)
  )
    return
  const parents = tracks.flatMap(({ album }) => (album ? [album] : []))
  // Playback resolves native identities only. A new reference can change
  // an ambiguous or URL-based match for a later row, so keep those ordered.
  const matches = await resolveCatalogReferences(
    tx,
    parents.map(({ media }) => media),
  )
  if (
    [...matches.values()].some(
      (m) => m.usedAlbumUrl || m.references.size > 1 || m.blocked.size,
    )
  )
    return
  const batch = parents.map(({ media, origin }) =>
    resolveCatalogObservation(media, origin, matches),
  )
  // A first reference at an occupied address can reveal an earlier rejection.
  // Resolve the next occurrence after that write, just as playlist imports do.
  const unclaimed = batch.flatMap(({ existingId, id, media }) =>
    media.externalId && !existingId ? [id] : [],
  )
  if (
    unclaimed.length &&
    (await tx.$count(mediaItem, inArray(mediaItem.id, unclaimed)))
  )
    return
  await observeResolvedCatalogBatch(tx, batch)
  // A title-only album has a provisional key scoped to its recording.
  // Keep each occurrence separate even when several lack a native ID.
  return new Map(batch.map(({ media, id }) => [media, id]))
}

async function observeTrack(
  tx: Transaction,
  track: Track,
  savedAlbum?: string,
) {
  const result = await observeSpotifyTrackAndAlbum(tx, track, savedAlbum)
  const { externalId, spotifyAlbumId } = track.recording.media
  // An exact device track can supply a missing native parent reference.
  if (spotifyAlbumId)
    await tx
      .update(libraryTrack)
      .set({ spotifyAlbumId })
      .where(
        and(
          eq(libraryTrack.mediaItemId, result.trackId),
          eq(libraryTrack.spotifyTrackId, externalId),
          isNull(libraryTrack.spotifyAlbumId),
        ),
      )
  return result
}

async function observeQueue(
  tx: Transaction,
  tracks: Track[],
  saved: Map<string, SavedTrack>,
  savedAlbums?: QueueAlbums,
): Promise<void> {
  const [first] = tracks
  if (!first) return
  if (tracks.length === 1) {
    saved.set(
      first.recording.media.externalId,
      await observeTrack(
        tx,
        first,
        first.album && savedAlbums?.get(first.album.media),
      ),
    )
    return
  }
  const albums = savedAlbums ?? (await observeQueueAlbums(tx, tracks))
  if (albums && (await observeQueueRecordings(tx, tracks, albums, saved)))
    return

  // The batch writer declines the whole range on a rejected or ambiguous
  // reference. Locate those rows once, then resolve each run after earlier
  // writes. Never reuse the lookup itself to decide a recording's identity.
  if (albums && !savedAlbums && tracks.length > 2 && sameBilling(tracks)) {
    const matches = await resolveCatalogReferences(
      tx,
      tracks.map(({ recording }) => recording.media),
    )
    let start = 0
    for (const [index, track] of tracks.entries()) {
      const match = matches.get(track.recording.media.externalId)
      if (!match || (!match.blocked.size && match.references.size <= 1))
        continue
      await observeQueue(tx, tracks.slice(start, index), saved, albums)
      await observeQueue(tx, [track], saved, albums)
      start = index + 1
    }
    if (start) return observeQueue(tx, tracks.slice(start), saved, albums)
  }

  // Like playlist imports, resolve the second half after the first writes.
  // A recording fallback must reuse the parents already written for this range.
  const middle = Math.floor(tracks.length / 2)
  await observeQueue(tx, tracks.slice(0, middle), saved, albums)
  await observeQueue(tx, tracks.slice(middle), saved, albums)
}

async function observeQueueRecordings(
  tx: Transaction,
  tracks: Track[],
  albums: QueueAlbums,
  saved: Map<string, SavedTrack>,
) {
  const recordings = tracks.map(({ recording, album }) => ({
    origin: recording.origin,
    media: { ...recording.media, albumId: album && albums.get(album.media) },
  }))
  const ids = await tryObserveQueueRecordings(tx, recordings)
  if (!ids) return false
  const links = []
  for (const { media } of recordings) {
    const trackId = ids.get(media.externalId)
    if (!trackId) throw new Error('Missing saved queue recording.')
    saved.set(media.externalId, { trackId, albumId: media.albumId })
    if (media.spotifyAlbumId)
      links.push({
        id: trackId,
        track: media.externalId,
        album: media.spotifyAlbumId,
      })
  }
  if (links.length)
    await tx.execute(sql`
        update library_track t set spotify_album_id = p.album
        from jsonb_to_recordset(${JSON.stringify(links)}::jsonb) p(id text, track text, album text)
        where t.media_item_id = p.id and t.spotify_track_id = p.track and t.spotify_album_id is null
      `)
  return true
}

/** Store the public catalog item only. No player commands or listening events. */
export async function observePlaybackCatalog(
  { operation, items }: PlaybackCatalogInput,
  source: 'browser' | 'server' = 'browser',
): Promise<PlaybackCatalogResult> {
  const unique = new Map<string, PlaybackCatalogItem>()
  for (const item of items) {
    const key = `${item.kind}:${item.spotifyId}`
    const earlier = unique.get(key)
    unique.set(
      key,
      earlier
        ? {
            ...item,
            album: item.album?.spotifyId
              ? item.album
              : (earlier.album ?? item.album),
            artworkUrl: item.artworkUrl ?? earlier.artworkUrl,
            durationSec: item.durationSec ?? earlier.durationSec,
            isrc: item.isrc ?? earlier.isrc,
            originatingTrackId:
              item.originatingTrackId ?? earlier.originatingTrackId,
            artists: item.artists.some(({ spotifyId }) => spotifyId)
              ? item.artists
              : earlier.artists,
          }
        : item,
    )
  }
  const entries = Array.from(unique.values(), (item) => {
    const { spotifyId, kind, title, artworkUrl } = item
    // A name from the device can label playback. Only provider IDs identify artists.
    const credits = item.artists.flatMap(({ spotifyId: id, name }) =>
      id ? [{ id, name }] : [],
    )
    const key = `${kind}:${spotifyId}`
    const spotifyUrl = `https://open.spotify.com/${kind}/${spotifyId}`
    const track =
      kind === 'track'
        ? spotifyTrackAndAlbumObservations(
            {
              spotifyTrackId: spotifyId,
              title,
              durationSec: item.durationSec,
              spotifyAlbumId: item.album?.spotifyId ?? null,
              albumName: item.album?.title ?? null,
              artworkUrl: artworkUrl ?? null,
              artists: credits.map(({ name }) => name),
              artistCredits: credits,
              spotifyUrl,
            },
            { operation, key, position: 1 },
          )
        : undefined
    return { item, credits, key, spotifyUrl, track }
  })
  return db.transaction(async (tx) => {
    await lockInteractiveCatalogWrites(tx, {
      writer:
        source === 'server' ? 'server-playback' : playbackWriters[operation],
    })
    const queue = new Map<string, SavedTrack>()
    const identities = []
    for (const [
      index,
      { item, credits, key, spotifyUrl, track },
    ] of entries.entries()) {
      const { spotifyId, kind, title, artworkUrl } = item
      if (!track) {
        const id = await observeCatalogMedia(
          tx,
          {
            kind,
            title,
            provider: 'spotify',
            referenceType: 'spotify',
            externalId: spotifyId,
            spotifyUrl,
            artworkUrl,
            credits: credits.map(({ id: externalId, name }) => ({
              externalId,
              name,
            })),
          },
          { provider: 'spotify', operation, occurrenceKey: key },
        )
        identities.push({ kind, spotifyId, id, albumId: null, credits })
        continue
      }

      if (operation !== 'playback' && !queue.has(spotifyId)) {
        // Standalone albums must be saved in place before the next track run.
        const tracks = []
        for (const entry of entries.slice(index)) {
          if (!entry.track) break
          // Recovery used to resolve each artist set separately. Combining
          // different names can hide a unique library artist for an earlier ID.
          if (
            operation === 'playback-recovery' &&
            !isDeepStrictEqual(credits, entry.credits)
          )
            break
          tracks.push(entry.track)
        }
        await observeQueue(tx, tracks, queue)
      }
      const { trackId, albumId } =
        queue.get(spotifyId) ?? (await observeTrack(tx, track))
      identities.push({
        kind,
        spotifyId,
        id: trackId,
        isrc: item.isrc,
        playbackTrack: item,
        albumId: albumId ?? null,
        credits,
      })
    }

    const ids = identities.map(({ id }) => id)
    const artistIds = await observeNamedArtistIdentities(
      tx,
      'spotify',
      new Map(
        identities.flatMap(({ credits }) =>
          credits.map(({ id, name }) => [id, name]),
        ),
      ),
    )
    const [memberships, credits] = await Promise.all([
      tx
        .select({ id: mediaItem.id, inLibrary: mediaItem.inLibrary })
        .from(mediaItem)
        .where(
          inArray(mediaItem.id, [
            ...ids,
            ...identities.flatMap(({ albumId }) => (albumId ? [albumId] : [])),
          ]),
        ),
      tx
        .select({
          mediaId: mediaCredit.mediaItemId,
          name: artist.name,
          id: artist.id,
        })
        .from(mediaCredit)
        .innerJoin(artist, eq(artist.id, mediaCredit.artistId))
        .where(
          and(
            inArray(mediaCredit.mediaItemId, ids),
            eq(mediaCredit.role, 'artist'),
          ),
        )
        .orderBy(asc(mediaCredit.billingOrder)),
    ])
    const library = new Map(
      memberships.map(({ id, inLibrary }) => [id, inLibrary]),
    )
    const savedRecordings = await playbackRecordingMembers(
      tx,
      identities.filter(
        ({ kind, id }) => kind === 'track' && library.get(id) === false,
      ),
    )
    const byMedia = new Map<string, { name: string; id: string }[]>()
    for (const { mediaId, name, id } of credits) {
      const list = byMedia.get(mediaId) ?? []
      list.push({ name, id })
      byMedia.set(mediaId, list)
    }
    const reference = (id: string) => ({
      id,
      inLibrary: library.get(id) ?? false,
    })
    const result: PlaybackCatalogResult['items'] = []
    for (const {
      kind,
      spotifyId,
      id,
      albumId,
      credits,
      playbackTrack,
    } of identities) {
      const observedArtists = credits.flatMap(({ id: spotifyId, name }) => {
        const id = artistIds.get(spotifyId)
        return id ? [{ id, name, spotifyId }] : []
      })
      const parent =
        operation === 'playback' && playbackTrack
          ? await readPlaybackAlbumParent(tx, id, playbackTrack)
          : undefined
      result.push({
        kind,
        spotifyId,
        item: reference(id),
        libraryTrackId: savedRecordings.get(id),
        album: albumId ? reference(albumId) : null,
        ...parent,
        artists: observedArtists.length
          ? observedArtists
          : (byMedia.get(id) ?? []),
      })
    }
    return { items: result }
  })
}
