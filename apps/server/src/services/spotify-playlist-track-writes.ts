import { and, eq, inArray, or, sql } from 'drizzle-orm'
import { z } from 'zod'
import type { db } from '@/lib/db'
import { slugifyParts, parseOptionalDate } from '@/lib/media-utils'
import { SpotifyIdSchema, type SpotifyLibraryTrack } from '@/lib/spotify-api'
import { libraryTrack, mediaItem } from '@/schemas/db'
import { recordTrackIsrcs } from './track-isrcs'
import type { PlaylistTarget } from './spotify-playlists'
import {
  replaceSpotifyTrackCredits,
  spotifyTrackItemId,
} from './spotify-playlists'

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0]

const StoredSpotifyArtistCreditsSchema = z.array(
  z.object({ id: SpotifyIdSchema, name: z.string() }),
)
const StoredSpotifyArtistBillingSchema = z.array(
  z.object({ id: SpotifyIdSchema.optional(), name: z.string() }),
)

/** Save a bounded batch of track facts. Playlists admit tracks when they publish. */
export async function writeSpotifyPlaylistTrackDetails(
  tx: Transaction,
  batch: SpotifyLibraryTrack[],
  knownIds: ReadonlyMap<string, string>,
  preserved: ReadonlySet<string>,
  source: {
    source: PlaylistTarget['source']
    playlistId: string
    jobId: string
    recordedAt: string
    publicImport?: boolean
  },
) {
  if (!batch.length) return
  const { jobId } = source
  const idForTrack = (id: string) => knownIds.get(id) ?? spotifyTrackItemId(id)
  const isConfirmed = sql<boolean>`
    ${mediaItem.metadata} #>> '{spotifyTrackSearch,spotifyTrackId}' = ${libraryTrack.spotifyTrackId}
  `
  const hasCoreEvidence = sql<boolean>`(${mediaItem.sourceLabel} is distinct from 'spotify' and exists (
    select 1 from musicbrainz_core_match core where core.media_item_id = ${mediaItem.id}
  ))`
  const known = await tx
    .select({
      id: mediaItem.id,
      spotifyTrackId: libraryTrack.spotifyTrackId,
      confirmed: sql<boolean>`coalesce(${isConfirmed}, false)`,
      hasCoreEvidence,
      hasArtists: sql<boolean>`exists (select from media_credit c where c.media_item_id = ${mediaItem.id} and c.role = 'artist')`,
      artistCredits: sql<unknown>`${mediaItem.metadata}->'spotifyArtistCredits'`,
      artistBilling: sql<unknown>`${mediaItem.metadata}->'spotifyArtistBilling'`,
    })
    .from(libraryTrack)
    .innerJoin(mediaItem, eq(mediaItem.id, libraryTrack.mediaItemId))
    .where(
      and(
        inArray(
          mediaItem.id,
          batch.map(({ spotifyTrackId }) => idForTrack(spotifyTrackId)),
        ),
        or(
          isConfirmed,
          hasCoreEvidence,
          inArray(
            mediaItem.id,
            batch
              .map((track) => idForTrack(track.spotifyTrackId))
              .filter((id) => preserved.has(id)),
          ),
          inArray(
            libraryTrack.spotifyTrackId,
            batch
              .filter(({ artistCredits }) => !artistCredits.length)
              .map(({ spotifyTrackId }) => spotifyTrackId),
          ),
        ),
      ),
    )
  const confirmedIds = new Set(
    known.filter(({ confirmed }) => confirmed).map(({ id }) => id),
  )
  const priorBilling = new Map(known.map((track) => [track.id, track]))
  const bridged = new Set(
    batch.flatMap(({ spotifyTrackId }) => {
      const id = idForTrack(spotifyTrackId)
      return preserved.has(id) ||
        priorBilling.get(id)?.hasCoreEvidence ||
        (source.publicImport &&
          priorBilling.get(id)?.spotifyTrackId === spotifyTrackId)
        ? [id]
        : []
    }),
  )
  const preserveReviewed = inArray(mediaItem.id, [...bridged, ...confirmedIds])
  const preserveRecording = inArray(libraryTrack.mediaItemId, [...bridged])
  const items = batch.map((track): typeof mediaItem.$inferInsert => {
    const id = idForTrack(track.spotifyTrackId)
    return {
      id,
      mediaType: 'track',
      inLibrary: false,
      slug: slugifyParts(track.title, id),
      title: track.title,
      artworkUrl: track.artworkUrl,
      releaseDate: parseOptionalDate(track.releaseDate),
      sourceLabel: 'spotify',
      metadata: track.artistCredits.length
        ? {
            spotifyArtistCredits: track.artistCredits,
            spotifyArtistBilling: track.artistBilling ?? null,
            spotifyArtistCreditsSource: source,
          }
        : {},
    }
  })
  await tx
    .insert(mediaItem)
    .values(items)
    .onConflictDoUpdate({
      target: mediaItem.id,
      set: {
        title: sql`case when ${preserveReviewed} then ${mediaItem.title} else excluded.title end`,
        artworkUrl: sql`case when ${preserveReviewed} then ${mediaItem.artworkUrl} else excluded.artwork_url end`,
        sourceLabel: sql`case when ${preserveReviewed} then ${mediaItem.sourceLabel} else excluded.source_label end`,
        metadata: sql`case when ${inArray(mediaItem.id, [...bridged])} then ${mediaItem.metadata}
          else coalesce(${mediaItem.metadata}, '{}'::jsonb) || excluded.metadata end`,
        releaseDate: sql`case when ${preserveReviewed} then ${mediaItem.releaseDate} else excluded.release_date end`,
        updatedAt: new Date(),
      },
    })
  await recordTrackIsrcs(
    tx,
    batch.map((track) => ({
      mediaItemId: idForTrack(track.spotifyTrackId),
      isrc: track.isrc,
      provider: 'spotify',
      source: { kind: 'spotify-playlist-import', jobId },
    })),
  )
  // The playlist records provider evidence and membership for all tracks.
  // A confirmed ID already has its own library metadata and display credits.
  const imports = batch.filter(
    (track) => !confirmedIds.has(idForTrack(track.spotifyTrackId)),
  )
  if (imports.length) {
    await tx
      .insert(libraryTrack)
      .values(
        imports.map((track) => ({
          mediaItemId: idForTrack(track.spotifyTrackId),
          spotifyTrackId: track.spotifyTrackId,
          isrc: track.isrc,
          durationSec: track.durationSec,
          spotifyUrl: `https://open.spotify.com/track/${track.spotifyTrackId}`,
          albumName: track.albumName,
          spotifyAlbumId: track.spotifyAlbumId,
        })),
      )
      .onConflictDoUpdate({
        target: libraryTrack.mediaItemId,
        set: {
          spotifyTrackId: sql`excluded.spotify_track_id`,
          spotifyUrl: sql`excluded.spotify_url`,
          isrc: sql`case when ${preserveRecording} then coalesce(${libraryTrack.isrc}, excluded.isrc) else coalesce(excluded.isrc, ${libraryTrack.isrc}) end`,
          durationSec: sql`case when ${preserveRecording} then coalesce(${libraryTrack.durationSec}, excluded.duration_sec) else excluded.duration_sec end`,
          albumName: sql`case when ${preserveRecording} then coalesce(${libraryTrack.albumName}, excluded.album_name) else excluded.album_name end`,
          spotifyAlbumId: sql`case when ${preserveRecording} then coalesce(${libraryTrack.spotifyAlbumId}, excluded.spotify_album_id) else excluded.spotify_album_id end`,
          updatedAt: new Date(),
        },
      })
    await replaceSpotifyTrackCredits(
      tx,
      imports
        .filter((track) => {
          const id = idForTrack(track.spotifyTrackId)
          return !bridged.has(id) || !priorBilling.get(id)?.hasArtists
        })
        .map((track) => {
          const id = idForTrack(track.spotifyTrackId)
          const prior = priorBilling.get(id)
          const stored = StoredSpotifyArtistCreditsSchema.safeParse(
            prior?.artistCredits,
          ).data
          const billing = StoredSpotifyArtistBillingSchema.safeParse(
            prior?.artistBilling,
          ).data
          const storedNames = [
            ...new Set((billing ?? stored)?.map(({ name }) => name)),
          ]
          const useStored =
            !track.artistCredits.length &&
            prior?.spotifyTrackId === track.spotifyTrackId &&
            storedNames.length === track.artists.length &&
            storedNames.every((name, index) => name === track.artists[index])
          return {
            id,
            artists: track.artists,
            artistCredits: useStored ? stored : track.artistCredits,
            artistBilling: useStored ? billing : track.artistBilling,
          }
        }),
    )
  }
}
