import { and, asc, eq, inArray, isNull } from 'drizzle-orm'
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

const playbackWriters = {
  playback: 'playback-current',
  'playback-queue': 'playback-queue',
  'playback-recovery': 'playback-recovery',
} satisfies Record<PlaybackCatalogInput['operation'], CatalogLockWriter>

async function observeQueueAlbums(
  tx: Parameters<typeof observeCatalogMedia>[0],
  entries: { track?: ReturnType<typeof spotifyTrackAndAlbumObservations> }[],
) {
  const parents = entries.flatMap(({ track }) =>
    track?.album?.media.externalId ? [track.album] : [],
  )
  if (parents.length !== entries.length) return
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
  const unclaimed = batch.flatMap(({ existingId, id }) =>
    existingId ? [] : [id],
  )
  if (
    unclaimed.length &&
    (await tx.$count(mediaItem, inArray(mediaItem.id, unclaimed)))
  )
    return
  await observeResolvedCatalogBatch(tx, batch)
  return new Map(batch.map(({ media, id }) => [media.externalId, id]))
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
    const savedAlbums =
      operation === 'playback-queue' && entries.length > 1
        ? await observeQueueAlbums(tx, entries)
        : undefined
    const identities = []
    for (const { item, credits, key, spotifyUrl, track } of entries) {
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

      const { trackId, albumId } = await observeSpotifyTrackAndAlbum(
        tx,
        track,
        savedAlbums?.get(item.album?.spotifyId),
      )
      // An exact device track can supply a missing native parent reference.
      if (item.album?.spotifyId)
        await tx
          .update(libraryTrack)
          .set({ spotifyAlbumId: item.album.spotifyId })
          .where(
            and(
              eq(libraryTrack.mediaItemId, trackId),
              eq(libraryTrack.spotifyTrackId, spotifyId),
              isNull(libraryTrack.spotifyAlbumId),
            ),
          )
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
