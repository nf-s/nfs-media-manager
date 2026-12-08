import { and, desc, eq, or, sql } from 'drizzle-orm'
import { z } from 'zod'
import type { PlaylistProvider } from '@repo/schemas/soundcharts'
import { db } from '@/lib/db'
import { ServerError } from '@/lib/error'
import { createStableId } from '@/lib/media-utils'
import { SpotifyIdSchema } from '@/lib/spotify-api'
import {
  catalogObservation,
  playlist,
  spotifyPlaylistListing,
} from '@/schemas/db'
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
  linked?: true
}

const operation = 'public-spotify-playlist-source'
const linkOperation = 'public-spotify-playlist-link'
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
const linkObservationId = (playlistId: string) =>
  createStableId(linkOperation, playlistId)
type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0]

async function findSpotifyPlaylist(
  reader: Pick<typeof db, 'select'>,
  spotifyPlaylistId: string,
) {
  const [existing] = await reader
    .select({
      id: playlist.id,
      name: playlist.name,
      artworkUrl: playlist.artworkUrl,
    })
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
  return existing
}

export async function spotifyPlaylistAddress(
  spotifyPlaylistId: string,
  reader: Pick<typeof db, 'select'> = db,
) {
  return (await findSpotifyPlaylist(reader, spotifyPlaylistId))?.id
}

export function ensurePublicSpotifyPlaylistLink(spotifyPlaylistId: string) {
  return retainSpotifyPlaylist(
    { spotifyPlaylistId, name: 'Spotify playlist' },
    { kind: 'link' },
  )
}

export async function retainLinkedPlaylistTitle(
  tx: Transaction,
  playlistId: string,
  title: string,
  evidence: {
    provider: Exclude<PlaylistProvider, 'soundcharts'>
    jobId: string
    responseId: string
    observedAt: Date
  },
) {
  await tx
    .update(catalogObservation)
    .set({
      ...evidence,
      details: sql`${catalogObservation.details} || ${JSON.stringify({ name: title })}::jsonb`,
    })
    .where(eq(catalogObservation.id, linkObservationId(playlistId)))
}

/** Called only for an entry returned by public search or explicitly listed as public by Spotify. */
export function ensurePublicSpotifyPlaylist(
  input: z.input<typeof PublicSpotifyPlaylist>,
  evidence?: {
    provider: Exclude<PlaylistProvider, 'soundcharts'>
    jobId: string
    responseId: string
  },
) {
  return retainSpotifyPlaylist(input, { kind: 'observed', evidence })
}

async function retainSpotifyPlaylist(
  input: z.input<typeof PublicSpotifyPlaylist>,
  origin:
    | { kind: 'link' }
    | {
        kind: 'observed'
        evidence?: {
          provider: Exclude<PlaylistProvider, 'soundcharts'>
          jobId: string
          responseId: string
        }
      },
) {
  const { spotifyPlaylistId, name, artworkUrl, description, ownerName } =
    PublicSpotifyPlaylist.parse(input)
  return db.transaction(async (tx) => {
    await lockLibraryTrackWrites(tx)
    const existing = await findSpotifyPlaylist(tx, spotifyPlaylistId)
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
    if (origin.kind === 'link') {
      await tx
        .insert(catalogObservation)
        .values({
          id: linkObservationId(id),
          targetKind: 'playlist',
          targetId: id,
          provider: 'spotify',
          operation: linkOperation,
          details: {
            ...details,
            name: existing?.name ?? name,
            artworkUrl: existing?.artworkUrl ?? null,
          },
          observedAt: new Date(),
        })
        .onConflictDoNothing({ target: catalogObservation.id })
      return id
    }
    const { evidence } = origin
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
export async function assertPublicSpotifyReadAllowed(
  playlistId: string | undefined,
  linkedPlaylist?: { spotifyPlaylistId: string; userId: string },
) {
  const listing = playlistId
    ? await readSpotifyListingObservation(db, playlistId)
    : undefined
  const [cachedPrivate] =
    linkedPlaylist && listing?.details?.public !== false
      ? await db
          .select({ userId: spotifyPlaylistListing.userId })
          .from(spotifyPlaylistListing)
          .where(
            and(
              eq(spotifyPlaylistListing.userId, linkedPlaylist.userId),
              sql`${spotifyPlaylistListing.playlists} @> ${JSON.stringify([{ spotifyId: linkedPlaylist.spotifyPlaylistId, public: false }])}::jsonb`,
            ),
          )
          .limit(1)
      : []
  if (listing?.details?.public === false || cachedPrivate)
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
  const [link] =
    observation || listing?.details?.public === true
      ? []
      : await reader
          .select({
            details: catalogObservation.details,
            observedAt: catalogObservation.observedAt,
            provider: catalogObservation.provider,
            jobId: catalogObservation.jobId,
            responseId: catalogObservation.responseId,
          })
          .from(catalogObservation)
          .where(eq(catalogObservation.id, linkObservationId(playlistId)))
  const source = observation
    ? PublicSpotifyPlaylist.parse(observation.details)
    : listing?.details?.public === true
      ? PublicSpotifyPlaylist.safeParse({
          ...listing.details,
          spotifyPlaylistId: listing.spotifyPlaylistId,
        }).data
      : link && PublicSpotifyPlaylist.parse(link.details)
  const observedAt =
    observation?.observedAt ?? link?.observedAt ?? listing?.observedAt
  if (!source || !observedAt) return null
  const evidence = observation ?? link ?? listing
  const provider = observation?.provider ?? link?.provider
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
    ...(link && { linked: true }),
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
