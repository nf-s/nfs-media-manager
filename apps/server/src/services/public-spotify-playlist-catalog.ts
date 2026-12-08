import { and, desc, eq, or } from 'drizzle-orm'
import { z } from 'zod'
import type { PlaylistProvider } from '@repo/schemas/soundcharts'
import { db } from '@/lib/db'
import { ServerError } from '@/lib/error'
import { createStableId } from '@/lib/media-utils'
import { SpotifyIdSchema } from '@/lib/spotify-api'
import { catalogObservation, playlist } from '@/schemas/db'
import { lockLibraryTrackWrites } from './album-library-tracks'
import { playlistGroupKey, playlistUrl } from './spotify-playlist-state'
import {
  readSoundchartsSource,
  type SoundchartsSource,
} from './soundcharts-playlists'

export type PublicPlaylistOrigin = Omit<
  SoundchartsSource,
  'providerPlaylistId'
> & {
  providerPlaylistId: string | null
  observedAt: Date
  discoveryProvider?: PlaylistProvider | 'spotify'
  metadataReceipt?: { observedAt: string; jobId: string; responseId: string }
}

const operation = 'public-spotify-playlist-source'
const PublicSpotifyPlaylist = z.object({
  spotifyPlaylistId: SpotifyIdSchema,
  name: z.string().trim().min(1).max(500),
  artworkUrl: z
    .url({
      protocol: /^https$/,
      hostname: /(^|\.)(scdn\.co|spotifycdn\.com)$/i,
    })
    .nullish()
    .catch(null),
  description: z.string().max(4096).nullish(),
  ownerName: z.string().max(500).nullish(),
})
const observationId = (playlistId: string) =>
  createStableId(operation, playlistId)

/** Called only for an entry returned by public search or explicitly listed as public by Spotify. */
export async function ensurePublicSpotifyPlaylist(
  input: z.input<typeof PublicSpotifyPlaylist>,
  evidence?: {
    provider: Exclude<PlaylistProvider, 'soundcharts'>
    jobId: string
    responseId: string
  },
) {
  const { spotifyPlaylistId, name, artworkUrl, description, ownerName } =
    PublicSpotifyPlaylist.parse(input)
  return db.transaction(async (tx) => {
    await lockLibraryTrackWrites(tx)
    const [existing] = await tx
      .select({ id: playlist.id })
      .from(playlist)
      .where(
        and(
          eq(playlist.kind, 'playlist'),
          or(
            eq(playlist.spotifyId, spotifyPlaylistId),
            and(
              eq(playlist.catalogProvider, 'spotify'),
              eq(playlist.catalogExternalId, spotifyPlaylistId),
            ),
          ),
        ),
      )
      .limit(1)
    const id =
      existing?.id ??
      createStableId('playlist', playlistGroupKey(spotifyPlaylistId))
    if (!existing) {
      const names = new Set(
        (
          await tx
            .select({ name: playlist.name })
            .from(playlist)
            .where(eq(playlist.kind, 'playlist'))
        ).map((row) => row.name),
      )
      let available = name
      for (let suffix = 2; names.has(available); suffix++)
        available = `${name} (${suffix})`
      await tx.insert(playlist).values({
        id,
        kind: 'playlist',
        name: available,
        artworkUrl: artworkUrl ?? null,
        spotifyId: spotifyPlaylistId,
        catalogProvider: 'spotify',
        catalogExternalId: spotifyPlaylistId,
        spotifyUrl: playlistUrl(spotifyPlaylistId),
        spotifyEditable: false,
      })
    }
    const details = {
      spotifyPlaylistId,
      name,
      artworkUrl: artworkUrl ?? null,
      description: description ?? null,
      ownerName: ownerName ?? null,
    }
    const observedAt = new Date()
    await tx
      .insert(catalogObservation)
      .values({
        id: observationId(id),
        targetKind: 'playlist',
        targetId: id,
        provider: evidence?.provider ?? 'spotify',
        operation,
        details,
        observedAt,
        jobId: evidence?.jobId,
        responseId: evidence?.responseId,
      })
      .onConflictDoUpdate({
        target: catalogObservation.id,
        set: {
          details,
          observedAt,
          provider: evidence?.provider ?? 'spotify',
          jobId: evidence?.jobId ?? null,
          responseId: evidence?.responseId ?? null,
        },
      })
    return id
  })
}

async function readSpotifyListingObservation(
  reader: Pick<typeof db, 'select'>,
  playlistId: string,
) {
  const [listing] = await reader
    .select({
      details: catalogObservation.details,
      observedAt: catalogObservation.observedAt,
      spotifyPlaylistId: playlist.spotifyId,
      jobId: catalogObservation.jobId,
      responseId: catalogObservation.responseId,
    })
    .from(catalogObservation)
    .innerJoin(playlist, eq(playlist.id, catalogObservation.targetId))
    .where(
      and(
        eq(catalogObservation.targetKind, 'playlist'),
        eq(catalogObservation.targetId, playlistId),
        eq(catalogObservation.provider, 'spotify'),
        eq(catalogObservation.operation, 'playlist-listing'),
      ),
    )
    .orderBy(desc(catalogObservation.observedAt), desc(catalogObservation.id))
    .limit(1)
  return listing
}

/** A cached observation can outlive a public playlist's visibility. */
export async function assertPublicSpotifyReadAllowed(playlistId: string) {
  if (
    (await readSpotifyListingObservation(db, playlistId))?.details?.public ===
    false
  )
    throw new ServerError({
      statusCode: 422,
      message: 'Spotify lists this playlist as private.',
    })
}

/** Keep chart discovery metadata when the playlist already has it. */
export async function readPublicPlaylistOrigin(
  reader: Pick<typeof db, 'select'>,
  playlistId: string,
): Promise<PublicPlaylistOrigin | null> {
  const discovery = await readSoundchartsSource(reader, playlistId)
  if (discovery) return discovery
  const [observation] = await reader
    .select({
      details: catalogObservation.details,
      observedAt: catalogObservation.observedAt,
      provider: catalogObservation.provider,
      jobId: catalogObservation.jobId,
      responseId: catalogObservation.responseId,
    })
    .from(catalogObservation)
    .where(eq(catalogObservation.id, observationId(playlistId)))
  const listing = observation
    ? undefined
    : await readSpotifyListingObservation(reader, playlistId)
  const source = observation
    ? PublicSpotifyPlaylist.parse(observation.details)
    : listing?.details?.public === true
      ? PublicSpotifyPlaylist.safeParse({
          ...listing.details,
          spotifyPlaylistId: listing.spotifyPlaylistId,
        }).data
      : null
  const observedAt = observation?.observedAt ?? listing?.observedAt
  if (!source || !observedAt) return null
  const evidence = observation ?? listing
  const provider = observation?.provider
  return {
    platform: 'spotify',
    platformPlaylistId: source.spotifyPlaylistId,
    providerPlaylistId: null,
    storefront: null,
    name: source.name,
    curator: source.ownerName ?? null,
    description: source.description ?? null,
    artworkUrl: source.artworkUrl ?? null,
    sourceUrl: playlistUrl(source.spotifyPlaylistId),
    observedAt,
    discoveryProvider:
      provider === 'social-fetch' || provider === 'groundsocial'
        ? provider
        : 'spotify',
    ...(evidence?.jobId &&
      evidence.responseId && {
        metadataReceipt: {
          observedAt: observedAt.toISOString(),
          jobId: evidence.jobId,
          responseId: evidence.responseId,
        },
      }),
  }
}
