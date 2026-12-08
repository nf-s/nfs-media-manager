import { and, eq, inArray, sql } from 'drizzle-orm'
import {
  PlaylistProviderSchema,
  type PlaylistProvider,
} from '@repo/schemas/soundcharts'
import { env } from '@/env'
import { db } from '@/lib/db'
import { ServerError } from '@/lib/error'
import { createStableId } from '@/lib/media-utils'
import { SpotifyIdSchema } from '@/lib/spotify-api'
import { catalogObservation, providerSecret, scrapeJob } from '@/schemas/db'
import { resolvePlaylistIdentity } from './soundcharts-playlists'
import { readPublicPlaylistOrigin } from './public-spotify-playlist-catalog'

type Reader = Pick<typeof db, 'select'>
const operation = 'playlist-listing-choice'
export function playlistChoiceId(userId: string, playlistId: string) {
  return createStableId(operation, JSON.stringify([userId, playlistId]))
}
const providers: PlaylistProvider[] = [
  'social-fetch',
  'groundsocial',
  'soundcharts',
]

export async function publicPlaylistSource(
  reader: Reader,
  address: string,
  userId: string,
) {
  const identity = await resolvePlaylistIdentity(reader, address)
  const storedSource = identity
    ? await readPublicPlaylistOrigin(reader, identity.id)
    : null
  if (!storedSource || !identity)
    throw new ServerError({
      statusCode: 404,
      message: 'Public playlist not found',
    })
  const playlistId = identity.id
  const choiceId = playlistChoiceId(userId, playlistId)
  const nativeId =
    identity?.spotifyId ??
    (identity?.provider === 'spotify' ? identity.externalId : null)
  const spotifyId =
    storedSource.platform === 'spotify' &&
    (!storedSource.platformPlaylistId ||
      storedSource.platformPlaylistId === nativeId)
      ? SpotifyIdSchema.safeParse(nativeId).data
      : undefined
  const [saved] = await reader
    .select({
      provider: catalogObservation.provider,
      observedAt: catalogObservation.observedAt,
    })
    .from(catalogObservation)
    .where(eq(catalogObservation.id, choiceId))
  const selectedProvider =
    storedSource.platform === 'spotify'
      ? PlaylistProviderSchema.parse(saved?.provider ?? 'social-fetch')
      : 'soundcharts'
  return {
    playlistId,
    choiceId,
    choiceAt: saved?.observedAt,
    selectedProvider,
    spotifyId,
    platform: storedSource.platform,
    storedSource,
  }
}

export async function playlistSources(
  source: Awaited<ReturnType<typeof publicPlaylistSource>>,
  reader: Reader = db,
) {
  const keys = await reader
    .select({ provider: providerSecret.provider, key: providerSecret.key })
    .from(providerSecret)
    .where(inArray(providerSecret.provider, providers))
  return providers.map((provider) => {
    const required =
      provider === 'soundcharts' ? ['clientId', 'clientSecret'] : ['apiKey']
    const configured = required.every((key) =>
      keys.some((row) => row.provider === provider && row.key === key),
    )
    const unavailableReason =
      provider === 'soundcharts' && !source.storedSource.providerPlaylistId
        ? 'No Soundcharts listing for this playlist.'
        : provider !== 'soundcharts' && !source.spotifyId
          ? 'No verified Spotify playlist ID.'
          : !env.SCRAPING_ENABLED
            ? 'Scraping is disabled.'
            : !configured
              ? 'Configure credentials in Providers.'
              : null
    return { provider, unavailableReason }
  })
}

// A private reader address keeps this preference out of playlist discovery evidence.
export async function choosePlaylistProvider(
  source: Awaited<ReturnType<typeof publicPlaylistSource>>,
  provider: PlaylistProvider,
  explicit: boolean,
) {
  const values = {
    id: source.choiceId,
    targetKind: 'playlist-reader',
    targetId: source.playlistId,
    provider,
    operation,
    observedAt: new Date(),
  }
  const insert = db.insert(catalogObservation).values(values)
  await insert.onConflictDoUpdate({
    target: catalogObservation.id,
    set: { provider, observedAt: values.observedAt },
    setWhere: explicit ? undefined : eq(catalogObservation.provider, provider),
  })
}

export async function listingRequested(
  reader: Reader,
  playlistId: string,
  provider: string,
  jobId: string,
) {
  const [job] = await reader
    .select({
      userId: scrapeJob.requestedByUserId,
      createdAt: scrapeJob.createdAt,
    })
    .from(scrapeJob)
    .where(eq(scrapeJob.id, jobId))
  if (!job) return false
  const ownerChoice = job.userId
    ? playlistChoiceId(job.userId, playlistId)
    : null
  const [choice] = await reader
    .select({ id: catalogObservation.id })
    .from(catalogObservation)
    .where(
      and(
        eq(catalogObservation.targetKind, 'playlist-reader'),
        eq(catalogObservation.targetId, playlistId),
        eq(catalogObservation.operation, operation),
        eq(catalogObservation.provider, provider),
        sql`(${catalogObservation.id} = ${ownerChoice} or ${catalogObservation.observedAt} >= ${job.createdAt.toISOString()}::timestamptz)`,
      ),
    )
    .limit(1)
  return !!choice
}
