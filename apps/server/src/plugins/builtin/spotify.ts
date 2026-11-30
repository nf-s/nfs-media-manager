import { z } from 'zod'
import {
  ProviderItemNotFoundError,
  isProviderItemNotFoundError,
  type MediaPluginScrapeContext,
  type MediaProviderPlugin,
} from '@repo/media-plugin-sdk'
import {
  SpotifyAlbumSchema,
  SpotifyIdSchema,
  UpcSchema,
  completeSpotifyAlbumTracks,
  normalizeSpotifyAlbum,
  spotifyAlbumId,
  spotifyJson,
  spotifyToken,
  type SpotifyRequest,
} from '@/lib/spotify-api'
import { isAcceptedAlbumReference } from '@/lib/album-match-identities'
import { isJsonRecord } from '@/lib/provider-normalizers'
import {
  musicBrainzBarcode,
  musicBrainzStreamingHint,
} from './musicbrainz-catalogue'

const nameKey = (value: string) =>
  value.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase()
const artistKey = (names: string[]) =>
  JSON.stringify([...new Set(names.map(nameKey))].sort())
const quoteSearchValue = (value: string) => `"${value.replace(/["\\]/g, ' ')}"`

export function spotifyMarket(
  secrets: Record<string, string>,
): Record<string, string> {
  const market = secrets['market']
  if (market && !/^[A-Z]{2}$/.test(market))
    throw new Error(
      'Spotify market must be a two-letter uppercase country code',
    )
  return market ? { market } : {}
}

/** One page of Spotify's album search: the request the scrape uses by name. */
async function searchSpotifyAlbums(
  request: SpotifyRequest,
  token: string,
  params: Record<string, string>,
  q: string,
) {
  return z
    .object({
      albums: z.object({
        items: z.array(SpotifyAlbumSchema),
        total: z.number().int().nonnegative(),
      }),
    })
    .parse(
      await spotifyJson(request, token, 'search', {
        ...params,
        q,
        type: 'album',
        limit: '10',
      }),
    ).albums
}

export async function spotifyClientToken(
  secrets: Record<string, string>,
  request: SpotifyRequest,
) {
  const clientId = secrets['clientId']
  const clientSecret = secrets['clientSecret']
  if (!clientId || !clientSecret)
    throw new Error('Spotify client credentials are missing')
  return (
    await spotifyToken(
      request,
      new URLSearchParams({
        grant_type: 'client_credentials',
      }),
      { clientId, clientSecret },
    )
  ).access_token
}

async function hintedSpotifyAlbum(
  context: MediaPluginScrapeContext,
  token: string,
  params: Record<string, string>,
  hint: NonNullable<Awaited<ReturnType<typeof musicBrainzStreamingHint>>>,
  upc: string | undefined,
) {
  try {
    const data = SpotifyAlbumSchema.parse(
      await spotifyJson(context.request, token, `albums/${hint.id}`, params, {
        notFoundOn404: true,
      }),
    )
    const expectedBarcode = musicBrainzBarcode(upc) ?? hint.barcode
    const artists = context.media?.artists ?? []
    if (
      data.id === hint.id &&
      nameKey(data.name) === nameKey(hint.title) &&
      (!artists.length ||
        artistKey(data.artists.map((artist) => artist.name)) ===
          artistKey(artists)) &&
      (!expectedBarcode ||
        musicBrainzBarcode(data.external_ids?.upc) === expectedBarcode) &&
      (!hint.trackCount ||
        !data.total_tracks ||
        hint.trackCount === data.total_tracks)
    )
      return data
  } catch (error) {
    if (!isProviderItemNotFoundError(error)) throw error
  }
  return null
}

export const spotifyPlugin: MediaProviderPlugin = {
  manifest: {
    id: 'spotify',
    displayName: 'Spotify',
    description:
      'Album metadata and read-only saved album discovery; outbound links only',
    siteUrl: 'https://open.spotify.com',
    mediaTypes: ['album'],
    identifierTypes: ['album', 'spotify', 'upc'],
    supportsNameLookup: true,
    requireExplicitSelection: true,
    maxItemsPerJob: 1,
    rateLimit: { maxConcurrent: 1, minTimeMs: 1500 },
    secrets: [
      {
        key: 'clientId',
        label: 'Client ID',
        required: true,
        envVars: ['SPOTIFY_CLIENT_ID'],
      },
      {
        key: 'clientSecret',
        label: 'Client secret',
        required: true,
        envVars: ['SPOTIFY_CLIENT_SECRET'],
      },
      {
        key: 'redirectUri',
        label: 'OAuth redirect URI',
        required: false,
        helpText:
          'Exact HTTPS /api/v1/spotify/callback URI; HTTP only on 127.0.0.1 or [::1]. Required for saved albums.',
        envVars: ['SPOTIFY_CLIENT_REDIRECT_URI'],
      },
      {
        key: 'market',
        label: 'Market',
        required: false,
        helpText: 'Optional two-letter country code, for example AU.',
      },
    ],
  },
  async testConnection({ secrets, request }) {
    await spotifyClientToken(secrets, request)
  },
  async searchMatchCandidates(context) {
    if (context.mediaType !== 'album')
      throw new Error('Spotify supports albums only')
    const params = spotifyMarket(context.secrets)
    const artist = context.media.artists.find((name) => name.trim())
    const q =
      context.query ??
      (artist
        ? `album:${quoteSearchValue(context.media.title)} artist:${quoteSearchValue(artist)}`
        : context.media.title)
    const token = await spotifyClientToken(context.secrets, context.request)
    const found = await searchSpotifyAlbums(context.request, token, params, q)
    return found.items.map((item) => ({
      referenceType: 'album',
      externalId: item.id,
      title: item.name,
      subtitle: item.artists.map((entry) => entry.name).join(', '),
      releaseDate: item.release_date,
      artworkUrl: item.images[0]?.url,
      upc: item.external_ids?.upc,
      url: `https://open.spotify.com/album/${item.id}`,
    }))
  },
  async scrapeMediaItem(context) {
    if (context.mediaType !== 'album')
      throw new Error('Spotify supports albums only')
    const exact = SpotifyIdSchema.optional().parse(
      context.options?.spotifyAlbumReference,
    )
    // This action searches for a missing link. Ambiguous or unverified stored
    // release IDs must never turn it into an exact read of an arbitrary release.
    const lookup = context.options?.collectionSpotifyLookup === true
    const spotifyRef = lookup
      ? undefined
      : context.existingReferences.find(
          (ref) =>
            (ref.referenceType === 'spotify' ||
              (ref.referenceType === 'album' &&
                ref.metadata?.['sourceProvider'] === 'spotify')) &&
            isAcceptedAlbumReference(ref) &&
            !context.isRejectedMatch?.(ref) &&
            (!exact || spotifyAlbumId(ref.externalId) === exact),
        )
    if (exact && !spotifyRef)
      throw new ProviderItemNotFoundError(
        'The Spotify album reference is no longer available.',
      )
    let id = spotifyRef ? spotifyAlbumId(spotifyRef.externalId) : null
    if (spotifyRef && !id) throw new Error('Invalid Spotify album identifier')
    const upcReferences = lookup
      ? context.existingReferences.filter(
          (ref) =>
            ref.referenceType === 'upc' &&
            isAcceptedAlbumReference(ref) &&
            UpcSchema.safeParse(ref.externalId).success,
        )
      : context.existingReferences
    const upc = (
      upcReferences.find(
        (ref) =>
          ref.referenceType === 'upc' &&
          ref.metadata?.['sourceProvider'] === 'spotify',
      ) ?? upcReferences.find((ref) => ref.referenceType === 'upc')
    )?.externalId
    if (upc) UpcSchema.parse(upc)
    const media = context.media
    const hint = id ? null : await musicBrainzStreamingHint(context, 'spotify')
    if (!id && !hint && !upc && (!media?.title || !media.artists.length))
      throw new Error('Spotify requires an album ID, UPC, or title and artist')
    const params: Record<string, string> = spotifyMarket(context.secrets)
    if (hint) context.recordCatalogueEvidence?.(hint.evidence)
    const token = await spotifyClientToken(context.secrets, context.request)
    const hinted = hint
      ? await hintedSpotifyAlbum(context, token, params, hint, upc)
      : null
    if (hinted) id = hinted.id
    if (!id) {
      const q = upc
        ? `upc:${upc}`
        : `album:${quoteSearchValue(media?.title ?? '')} artist:${quoteSearchValue(media?.artists[0] ?? '')}`
      const found = await searchSpotifyAlbums(context.request, token, params, q)
      if (found.total > found.items.length)
        throw new Error(
          'Spotify lookup is ambiguous; set an album ID explicitly',
        )
      const identityMatches = upc
        ? found.items
        : found.items.filter(
            (item) =>
              nameKey(item.name) === nameKey(media?.title ?? '') &&
              artistKey(item.artists.map((artist) => artist.name)) ===
                artistKey(media?.artists ?? []),
          )
      const matches = identityMatches.filter(
        (item) =>
          !context.isRejectedMatch?.({
            referenceType: 'album',
            externalId: item.id,
          }),
      )
      if (!matches.length)
        throw new ProviderItemNotFoundError('No exact Spotify album match')
      if (matches.length !== 1)
        throw new Error(
          'Spotify lookup is ambiguous; set an album ID explicitly',
        )
      id = matches[0]?.id ?? null
    }
    if (!id) throw new ProviderItemNotFoundError('No exact Spotify album match')
    const data =
      hinted ??
      SpotifyAlbumSchema.parse(
        await spotifyJson(context.request, token, `albums/${id}`, params, {
          notFoundOn404: true,
        }),
      )
    if (
      data.id !== id ||
      (!spotifyRef &&
        upc &&
        data.external_ids?.upc?.padStart(14, '0') !== upc.padStart(14, '0'))
    )
      throw new Error(
        'Spotify album identity does not match the requested identifier',
      )
    if (
      !spotifyRef &&
      !hinted &&
      !upc &&
      (nameKey(data.name) !== nameKey(media?.title ?? '') ||
        artistKey(data.artists.map((artist) => artist.name)) !==
          artistKey(media?.artists ?? []))
    )
      throw new Error(
        'Spotify album identity changed after search; set its ID explicitly',
      )
    const complete = await completeSpotifyAlbumTracks(data, (offset) =>
      spotifyJson(context.request, token, `albums/${id}/tracks`, {
        ...params,
        limit: '50',
        offset: String(offset),
      }),
    )
    const result = normalizeSpotifyAlbum(complete)
    if (hint && hinted && isJsonRecord(result.payload))
      result.payload = { ...result.payload, catalogue: hint.evidence }
    if (!data.external_ids?.upc && upc) {
      result.normalized.references.push({
        referenceType: 'upc',
        externalId: upc,
        isPrimary: false,
      })
    }
    return result
  },
}
