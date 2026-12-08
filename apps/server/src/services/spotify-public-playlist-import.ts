import { and, asc, desc, eq, gte, lt, sql } from 'drizzle-orm'
import { z } from 'zod'
import {
  SpotifyListingProviderSchema,
  SoundchartsIdSchema,
} from '@repo/schemas/soundcharts'
import { SPOTIFY_PLAYLIST_PAGE_SIZE } from '@repo/schemas/tracks'
import { db } from '@/lib/db'
import { SpotifyIdSchema } from '@/lib/spotify-api'
import { catalogObservation } from '@/schemas/db'
import { refused } from './spotify-playlist-state'
import type { NormalizedSpotifyPlaylistPage } from './spotify-playlist-pages'

export const PublicSpotifyImportSnapshotSchema = z.object({
  provider: SpotifyListingProviderSchema,
  playlistId: SoundchartsIdSchema,
  version: SoundchartsIdSchema,
  jobId: SoundchartsIdSchema.optional(),
})
export type PublicSpotifyImportSnapshot = z.infer<
  typeof PublicSpotifyImportSnapshotSchema
>

const SnapshotDetails = z.object({
  complete: z.literal(true),
  total: z.number().int().nonnegative(),
  version: SoundchartsIdSchema,
  revision: z.string().nullish(),
  linkedPlaylistTitle: z.string().trim().min(1).max(500).optional(),
})
const SnapshotEntry = z.object({
  title: z.string().trim().min(1).nullish().catch(null),
  spotifyId: SpotifyIdSchema.nullish().catch(null),
  spotifyAlbumId: SpotifyIdSchema.nullish().catch(null),
  artist: z.string().nullish(),
  artists: z.array(z.string()).optional(),
  album: z.string().nullish(),
  artworkUrl: z.string().url().nullish().catch(null),
  durationSec: z.number().int().nonnegative().nullish(),
  isrc: z.string().nullish(),
  addedAt: z.string().datetime({ offset: true }).nullish().catch(null),
  unavailableReason: z.string().nullish(),
})

function snapshotScope(
  playlistId: string,
  provider: PublicSpotifyImportSnapshot['provider'],
) {
  return and(
    eq(catalogObservation.provider, provider),
    eq(catalogObservation.operation, 'playlist-contents'),
    eq(catalogObservation.subjectKind, 'playlist'),
    eq(catalogObservation.subjectId, playlistId),
  )
}

export function publicSpotifyImportIncomplete() {
  return refused(
    'The selected source did not return a complete playlist. Nothing was imported.',
  )
}

/** Inspect only a complete generation from the selected provider. */
export async function readPublicSpotifyImportMarker(
  playlistId: string,
  provider: PublicSpotifyImportSnapshot['provider'],
  version?: string,
) {
  const [row] = await db
    .select({
      details: catalogObservation.details,
      observedAt: catalogObservation.observedAt,
    })
    .from(catalogObservation)
    .where(
      and(
        snapshotScope(playlistId, provider),
        eq(catalogObservation.targetKind, 'playlist'),
        eq(catalogObservation.targetId, playlistId),
        eq(catalogObservation.relationshipRole, 'playlist_snapshot'),
        version
          ? sql`${catalogObservation.details}->>'version' = ${version}`
          : undefined,
      ),
    )
    .orderBy(desc(catalogObservation.observedAt), desc(catalogObservation.id))
    .limit(1)
  return row
    ? { ...SnapshotDetails.parse(row.details), observedAt: row.observedAt }
    : null
}

/** Convert a bounded occurrence slice into the standard import capture. */
export async function readPublicSpotifyImportPage(
  snapshot: PublicSpotifyImportSnapshot,
  total: number,
  page: number,
) {
  const offset = (page - 1) * SPOTIFY_PLAYLIST_PAGE_SIZE
  const end = Math.min(total, offset + SPOTIFY_PLAYLIST_PAGE_SIZE)
  const rows = total
    ? await db
        .select({
          position: catalogObservation.position,
          details: catalogObservation.details,
          responseId: catalogObservation.responseId,
        })
        .from(catalogObservation)
        .where(
          and(
            snapshotScope(snapshot.playlistId, snapshot.provider),
            eq(catalogObservation.targetKind, 'playlist-entry'),
            eq(catalogObservation.relationshipRole, 'playlist_entry'),
            sql`${catalogObservation.details}->>'version' = ${snapshot.version}`,
            gte(catalogObservation.position, offset + 1),
            lt(catalogObservation.position, end + 1),
          ),
        )
        .orderBy(asc(catalogObservation.position))
        .limit(SPOTIFY_PLAYLIST_PAGE_SIZE)
    : []
  if (rows.length !== end - offset) throw publicSpotifyImportIncomplete()
  const entries: NormalizedSpotifyPlaylistPage['entries'] = []
  for (const [index, row] of rows.entries()) {
    const position = offset + index + 1
    if (row.position !== position) throw publicSpotifyImportIncomplete()
    const item = SnapshotEntry.parse(row.details)
    // Names and inferred library matches cannot establish a Spotify ID.
    const spotifyId = item.spotifyId
    if (!spotifyId || !item.title || item.unavailableReason) continue
    entries.push({
      position,
      ...(row.responseId && { responseId: row.responseId }),
      track: {
        spotifyTrackId: spotifyId,
        title: item.title,
        artists: item.artists ?? (item.artist ? [item.artist] : []),
        artistCredits: [],
        durationSec: item.durationSec ?? null,
        albumName: item.album ?? null,
        spotifyAlbumId: item.spotifyAlbumId ?? null,
        artworkUrl: item.artworkUrl ?? null,
        releaseDate: null,
        isrc: item.isrc ?? null,
        addedAt:
          item.addedAt && Date.parse(item.addedAt) > 0 ? item.addedAt : null,
      },
    })
  }
  return {
    page,
    total,
    entries,
    invalid: 0,
    skipped: rows.length - entries.length,
  }
}
