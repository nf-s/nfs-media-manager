import { z } from 'zod'
import { and, eq } from 'drizzle-orm'
import {
  isProviderItemNotFoundError,
  ProviderRequestError,
} from '@repo/media-plugin-sdk'
import {
  PlaybackCatalogItemSchema,
  PlaybackSnapshotSchema,
  type PlayableItem,
} from '@repo/schemas/playback'
import { db } from '@/lib/db'
import { ServerError } from '@/lib/error'
import {
  SpotifyIdSchema,
  SpotifyTrackSchema,
  SpotifyTracksPageSchema,
  spotifyAlbumId,
  spotifyAlbumTrackPageFits,
  spotifyAlbumTrackPositionsUnique,
  type SpotifyRequest,
} from '@/lib/spotify-api'
import { spotifyPlugin } from '@/plugins/builtin/spotify'
import { album, providerReference } from '@/schemas/db'
import { readMediaProviderWithEvidence } from './interactive-media-provider-response'
import { observePlaybackCatalog } from './playback-catalog'
import {
  createProviderRequest,
  getProviderSafety,
  recordProviderSuccess,
} from './provider-requests'
import { spotifyPlaybackToken } from './spotify-oauth'

export const ConnectTrackUriSchema = z
  .string()
  .regex(/^spotify:track:[A-Za-z0-9]{22}$/)
const EntitySchema = z.object({
  id: SpotifyIdSchema.nullish().catch(null),
  uri: z.string().max(200).nullish().catch(null),
})
const entityUri = (
  kind: 'album' | 'artist' | 'track',
  row: z.infer<typeof EntitySchema> | null | undefined,
) => row?.uri ?? (row?.id ? `spotify:${kind}:${row.id}` : null)

const QueueTrackSchema = z.object({
  uri: z.string().min(1).max(200),
  linked_from: EntitySchema.nullish(),
  name: z.string().max(2000).optional().catch(undefined),
  duration_ms: z.number().nonnegative().optional().catch(undefined),
  external_ids: z
    .object({ isrc: PlaybackSnapshotSchema.shape.isrc })
    .nullish()
    .catch(null),
  artists: z
    .array(EntitySchema.extend({ name: z.string().max(2000) }))
    .max(200)
    .optional()
    .catch(undefined),
})
const QueueSchema = z.object({
  currently_playing: QueueTrackSchema.nullable(),
  queue: z.array(QueueTrackSchema).max(500),
})

const PlayingTrackSchema = QueueTrackSchema.extend({
  uri: ConnectTrackUriSchema,
  name: z.string().max(2000),
  duration_ms: z.number().nonnegative(),
  track_number: z.number().int().nullish(),
  disc_number: z.number().int().nullish(),
  album: EntitySchema.extend({
    name: z.string().max(2000),
    images: z.array(z.object({ url: z.string().max(8000) })).optional(),
  }).nullish(),
})

const MarketTrackSchema = PlayingTrackSchema.extend({
  is_playable: z.boolean().optional(),
})

const StateSchema = z.object({
  device: z.object({
    id: z.string().max(200).nullable(),
    name: z.string().max(2000).optional(),
    type: z.string().max(100).optional(),
    volume_percent: z.number().min(0).max(100).nullish(),
    is_active: z.boolean(),
    is_restricted: z.boolean().default(false),
  }),
  is_playing: z.boolean(),
  shuffle_state: z.boolean().optional(),
  repeat_state: z.string().optional(),
  context: z.object({ uri: z.string().max(200) }).nullish(),
  progress_ms: z.number().nonnegative().nullable(),
  item: z.unknown(),
})

const AlbumTrackSchema = SpotifyTrackSchema.extend({
  uri: ConnectTrackUriSchema.nullish().catch(null),
  is_playable: z.boolean().optional(),
  restrictions: z.object({ reason: z.string().optional() }).optional(),
  linked_from: EntitySchema.nullish(),
})
const AlbumTrackPageSchema = SpotifyTracksPageSchema.extend({
  items: z.array(AlbumTrackSchema).max(50),
})

export const ConnectAlbumTrackSchema = z.object({
  uri: ConnectTrackUriSchema,
  linkedFromUri: ConnectTrackUriSchema.nullable(),
  title: z.string().max(2000),
  disc: z.number().int().positive(),
  number: z.number().int().positive(),
})
export type ConnectAlbumTrack = z.infer<typeof ConnectAlbumTrackSchema>

export function connectAlbumItemTrack(
  album: PlayableItem,
  track: ConnectAlbumTrack,
): PlayableItem {
  return {
    kind: 'track',
    uri: track.uri,
    title: track.title,
    artist: album.artist,
    albumId: album.albumId,
    albumUri: album.uri,
    albumTitle: album.albumTitle || album.title,
    artworkUrl: album.artworkUrl,
    credits: album.credits,
    trackCount: 1,
    discNumber: track.disc,
    trackNumber: track.number,
  }
}

export type ConnectQueueTrack = {
  uri: string
  linkedFromUri: string | null
  title?: string
  artists?: string
  durationMs?: number
  isrc?: string
}

function queueTrack(row: z.infer<typeof QueueTrackSchema>): ConnectQueueTrack {
  return {
    uri: row.uri,
    linkedFromUri: entityUri('track', row.linked_from),
    title: row.name,
    artists: row.artists?.map(({ name }) => name).join(', '),
    durationMs: row.duration_ms,
    isrc: row.external_ids?.isrc,
  }
}

const SLOT_WAIT_MS = 2500
const ALBUM_PAGE_SIZE = 50
export const CONNECT_ALBUM_LIMIT = 2000
const ALBUM_READ_MS = 90_000

async function albumMediaItem(item: PlayableItem, spotifyId: string) {
  if (item.albumId) {
    const rows = await db
      .select({
        url: album.spotifyUrl,
        reference: providerReference.externalId,
      })
      .from(album)
      .leftJoin(
        providerReference,
        and(
          eq(providerReference.mediaItemId, album.mediaItemId),
          eq(providerReference.referenceType, 'spotify'),
        ),
      )
      .where(eq(album.mediaItemId, item.albumId))
    if (
      rows.some(
        ({ url, reference }) =>
          (url && spotifyAlbumId(url) === spotifyId) ||
          (reference && spotifyAlbumId(reference) === spotifyId),
      )
    )
      return item.albumId
  }
  const catalog = PlaybackCatalogItemSchema.parse({
    kind: 'album',
    spotifyId,
    title: item.title.slice(0, 500),
    artists: [],
  })
  const observed = await observePlaybackCatalog(
    { operation: 'playback-queue', items: [catalog] },
    'server',
  )
  const id = observed.items[0]?.item.id
  if (!id) throw new Error('Spotify album evidence has no catalog item')
  return id
}

export function rejectedConnectAppend(error: unknown) {
  if (isProviderItemNotFoundError(error)) return true
  if (!(error instanceof ProviderRequestError)) return false
  const status = error.diagnostics?.httpStatus
  return (
    error.code === 'cooldown' ||
    error.code === 'access-denied' ||
    (status !== undefined && status >= 400 && status < 500)
  )
}

/** Connect account reads are private. Album catalog pages retain item evidence. */
export async function openSpotifyConnect(userId: string, signal?: AbortSignal) {
  const { accessToken } = await spotifyPlaybackToken(userId).catch(
    async (error: unknown) => {
      if (error instanceof ServerError && error.response.statusCode === 422) {
        if (
          error.cause instanceof ProviderRequestError &&
          error.cause.diagnostics?.spotifyLimit === 'quota'
        )
          throw error.cause
        // OAuth reports both missing grants and provider cooldowns as 422.
        const status = await getProviderSafety('spotify')
        if (status.cooldownUntil && !status.halted)
          throw new ProviderRequestError(
            'Spotify is cooling down',
            'cooldown',
            Date.parse(status.cooldownUntil),
            true,
          )
      }
      throw error
    },
  )
  const request = createProviderRequest(spotifyPlugin, undefined, {
    maxSlotWaitMs: SLOT_WAIT_MS,
  })

  async function send(
    transport: SpotifyRequest,
    path: string,
    params: Record<string, string> = {},
    method = 'GET',
    requestSignal = signal,
  ) {
    const url = new URL(`https://api.spotify.com/v1/${path}`)
    url.search = new URLSearchParams(params).toString()
    return transport(
      url,
      {
        method,
        headers: { Authorization: `Bearer ${accessToken}` },
        signal: requestSignal,
      },
      { notFoundOn404: true },
    )
  }

  return {
    async state() {
      const response = await send(request, 'me/player')
      const at = Date.now()
      await recordProviderSuccess('spotify')
      if (response.status === 204) return null
      const state = StateSchema.parse(await response.json())
      const track = PlayingTrackSchema.safeParse(state.item).data
      const snapshot = track
        ? PlaybackSnapshotSchema.parse({
            trackUri: track.uri,
            linkedFromUri: entityUri('track', track.linked_from),
            isrc: track.external_ids?.isrc,
            trackName: track.name,
            artists:
              track.artists
                ?.map(({ name }) => name)
                .join(', ')
                .slice(0, 2000) ?? '',
            artistLinks:
              track.artists?.map((artist) => ({
                name: artist.name,
                uri: entityUri('artist', artist),
              })) ?? [],
            albumName: track.album?.name ?? '',
            albumUri: entityUri('album', track.album),
            artworkUrl: track.album?.images?.[0]?.url ?? null,
            durationMs: track.duration_ms,
            positionMs: state.progress_ms ?? 0,
            paused: !state.is_playing,
            contextUri: state.context?.uri ?? null,
            hasNext: null,
            trackNumber: track.track_number ?? null,
            discNumber: track.disc_number ?? null,
            at,
          })
        : null
      return {
        deviceId: state.device.id,
        device: {
          name: state.device.name ?? 'Spotify',
          type: state.device.type ?? 'unknown',
          volume:
            state.device.volume_percent == null
              ? null
              : state.device.volume_percent / 100,
        },
        active: state.device.is_active,
        restricted: state.device.is_restricted,
        ordered: state.shuffle_state === false && state.repeat_state === 'off',
        snapshot,
      }
    },
    async recording(uri: string) {
      const id = ConnectTrackUriSchema.parse(uri).slice('spotify:track:'.length)
      const response = await send(request, `tracks/${id}`, {
        market: 'from_token',
      })
      const track = MarketTrackSchema.parse(await response.json())
      if (track.is_playable === false) return null
      return {
        uri: track.uri,
        isrc: track.external_ids?.isrc,
        title: track.name,
        artists: track.artists?.map(({ name }) => name).join(', '),
        durationMs: track.duration_ms,
      }
    },
    async queue() {
      const response = await send(request, 'me/player/queue')
      const result = QueueSchema.parse(await response.json())
      return {
        current: result.currently_playing
          ? queueTrack(result.currently_playing)
          : null,
        upcoming: result.queue.map(queueTrack),
      }
    },
    async append(deviceId: string, uri: string) {
      await send(
        request,
        'me/player/queue',
        { device_id: deviceId, uri: ConnectTrackUriSchema.parse(uri) },
        'POST',
      )
    },
    async albumTracks(item: PlayableItem) {
      signal?.throwIfAborted()
      const id = /^spotify:album:([A-Za-z0-9]{22})$/.exec(item.uri)?.[1]
      if (!id) return []
      const mediaItemId = await albumMediaItem(item, id)
      const limit = AbortSignal.timeout(ALBUM_READ_MS)
      const albumSignal = signal ? AbortSignal.any([signal, limit]) : limit
      const { result } = await readMediaProviderWithEvidence(
        {
          mediaItemId,
          plugin: spotifyPlugin,
          secrets: { accessToken },
          maxSlotWaitMs: SLOT_WAIT_MS,
        },
        async (transport) => {
          const tracks: z.infer<typeof AlbumTrackSchema>[] = []
          let total: number | undefined
          do {
            const response = await send(
              transport,
              `albums/${id}/tracks`,
              {
                limit: String(ALBUM_PAGE_SIZE),
                offset: String(tracks.length),
              },
              'GET',
              albumSignal,
            )
            const page = AlbumTrackPageSchema.parse(await response.json())
            total ??= page.total
            if (
              total === 0 &&
              page.offset === 0 &&
              page.items.length === 0 &&
              page.next === null
            )
              return []
            if (total > CONNECT_ALBUM_LIMIT)
              throw new ServerError({
                statusCode: 422,
                message: `Spotify album exceeds ${CONNECT_ALBUM_LIMIT} tracks.`,
              })
            if (!spotifyAlbumTrackPageFits(page, tracks.length, total))
              throw new Error('Incomplete Spotify album track listing')
            tracks.push(...page.items)
          } while (tracks.length < total)
          if (!spotifyAlbumTrackPositionsUnique(tracks))
            throw new Error('Duplicate Spotify album track positions')
          return tracks
            .sort(
              (a, b) =>
                a.disc_number - b.disc_number ||
                a.track_number - b.track_number,
            )
            .flatMap((track) => {
              if (track.is_playable === false || track.restrictions?.reason)
                return []
              const uri = track.uri ?? entityUri('track', track)
              if (!uri) return []
              return [
                ConnectAlbumTrackSchema.parse({
                  uri,
                  linkedFromUri:
                    ConnectTrackUriSchema.safeParse(
                      entityUri('track', track.linked_from),
                    ).data ?? null,
                  title: track.name.slice(0, 2000),
                  disc: track.disc_number,
                  number: track.track_number,
                }),
              ]
            })
        },
      )
      await recordProviderSuccess('spotify')
      return result
    },
  }
}

export type SpotifyConnectTransport = Awaited<
  ReturnType<typeof openSpotifyConnect>
>

export async function resolveConnectAlbumTracks(
  userId: string,
  album: PlayableItem,
) {
  try {
    const api = await openSpotifyConnect(userId)
    return (await api.albumTracks(album)).map((track) =>
      connectAlbumItemTrack(album, track),
    )
  } catch (error) {
    if (error instanceof ServerError) throw error
    if (isProviderItemNotFoundError(error))
      throw new ServerError({
        statusCode: 404,
        message: 'Spotify album was unavailable.',
      })
    const limited =
      error instanceof ProviderRequestError &&
      ['cooldown', 'rate-limit'].includes(error.code)
    throw new ServerError({
      statusCode: limited ? 429 : 502,
      message: limited
        ? 'Spotify is limiting requests. Try again later.'
        : 'Spotify did not return the complete album. Try again.',
    })
  }
}
