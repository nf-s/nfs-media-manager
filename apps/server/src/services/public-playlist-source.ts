import { and, eq, inArray, or, sql } from 'drizzle-orm'
import {
  DEFAULT_PUBLIC_SPOTIFY_PLAYLIST_PROVIDER,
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
  DEFAULT_PUBLIC_SPOTIFY_PLAYLIST_PROVIDER,
  'social-fetch',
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
      details: catalogObservation.details,
    })
    .from(catalogObservation)
    .where(eq(catalogObservation.id, choiceId))
  const selectedProvider =
    storedSource.platform === 'spotify'
      ? PlaylistProviderSchema.parse(
          saved?.details?.explicit === false
            ? DEFAULT_PUBLIC_SPOTIFY_PLAYLIST_PROVIDER
            : (saved?.provider ?? DEFAULT_PUBLIC_SPOTIFY_PLAYLIST_PROVIDER),
        )
      : 'soundcharts'
  return {
    playlistId,
    choiceId,
    choiceAt:
      saved?.provider === selectedProvider ? saved.observedAt : undefined,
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

type PlaylistSource = Awaited<ReturnType<typeof publicPlaylistSource>>

export function choosePlaylistProvider(
  source: PlaylistSource,
  provider: PlaylistProvider,
  explicit: boolean,
) {
  return storePlaylistProvider(
    source,
    provider,
    explicit ? 'selection' : 'read',
  )
}

/** An alternative discovery provider can initialize an unchosen reader. */
export async function initializePlaylistProvider(
  source: PlaylistSource,
  provider: PlaylistProvider,
) {
  if (provider !== DEFAULT_PUBLIC_SPOTIFY_PLAYLIST_PROVIDER)
    await storePlaylistProvider(source, provider, 'initial-selection')
}

// The reader observation also authorizes queued work. Only selections set a preference.
async function storePlaylistProvider(
  source: PlaylistSource,
  provider: PlaylistProvider,
  action: 'selection' | 'initial-selection' | 'read',
) {
  const read = action === 'read'
  const values = {
    id: source.choiceId,
    targetKind: 'playlist-reader',
    targetId: source.playlistId,
    provider,
    operation,
    observedAt: new Date(),
    details: { explicit: !read },
  }
  // Older saved observations carry no marker. Keep them, since they can also be explicit choices.
  const implicit = sql`${catalogObservation.details}->'explicit' = 'false'::jsonb`
  const insert = db.insert(catalogObservation).values(values)
  await insert.onConflictDoUpdate({
    target: catalogObservation.id,
    set: {
      provider,
      observedAt: values.observedAt,
      ...(read ? {} : { details: values.details }),
    },
    setWhere:
      action === 'selection'
        ? undefined
        : or(
            implicit,
            read ? eq(catalogObservation.provider, provider) : undefined,
          ),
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
