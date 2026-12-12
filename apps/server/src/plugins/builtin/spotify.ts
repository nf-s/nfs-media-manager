import { z } from 'zod'
import {
  ProviderItemAmbiguousError,
  ProviderItemNeedsReviewError,
  ProviderItemNoIdentifierError,
  ProviderItemNotFoundError,
  isProviderItemNotFoundError,
  recordMatchCandidates,
  type MatchCandidateInput,
  type MediaPluginScrapeContext,
  type MediaProviderPlugin,
} from '@repo/media-plugin-sdk'
import {
  isSpotifyAlbumIdentification,
  spotifyAlbumBarcode,
} from '@repo/schemas/provider-identification'
import {
  SpotifyAlbumSchema,
  SpotifyIdSchema,
  completeSpotifyAlbumTracks,
  normalizeSpotifyAlbum,
  spotifyAlbumId,
  spotifyJson,
  spotifyClientGrant,
  type SpotifyRequest,
} from '@/lib/spotify-api'
import { isAcceptedAlbumReference } from '@/lib/album-match-identities'
import { isJsonRecord } from '@/lib/provider-normalizers'
import { albumBarcode } from './album-provider-helpers'
import {
  musicBrainzBarcode,
  musicBrainzStreamingHint,
} from './musicbrainz-catalogue'

const nameKey = (value: string) =>
  value.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase()
const artistKey = (names: string[]) =>
  JSON.stringify([...new Set(names.map(nameKey))].sort())
const quoteSearchValue = (value: string) => `"${value.replace(/["\\]/g, ' ')}"`

type SpotifyAlbum = z.infer<typeof SpotifyAlbumSchema>

/**
 * A Spotify album as a `match.candidates` record, with the identifier pair
 * Find match stores for it.
 */
function spotifyCandidate(
  album: SpotifyAlbum,
  reason: string,
  plausible: boolean,
): MatchCandidateInput {
  return {
    referenceType: 'album',
    externalId: album.id,
    title: album.name,
    credits: album.artists.map((artist) => artist.name),
    year: album.release_date ?? null,
    type: album.album_type ?? null,
    url: `https://open.spotify.com/album/${album.id}`,
    reason,
    plausible,
  }
}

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

function clientCredentials(secrets: Record<string, string>) {
  const clientId = secrets['clientId']
  const clientSecret = secrets['clientSecret']
  if (!clientId?.trim() || !clientSecret?.trim())
    throw new Error('Spotify client credentials are missing')
  return { clientId, clientSecret }
}

export async function spotifyClientToken(
  secrets: Record<string, string>,
  request: SpotifyRequest,
) {
  const credentials = clientCredentials(secrets)
  if (request.reuseSpotifyClientToken)
    return request.reuseSpotifyClientToken(credentials, request)
  return (await spotifyClientGrant(credentials, request)).access_token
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
        musicBrainzBarcode(spotifyAlbumBarcode(data.external_ids)) ===
          expectedBarcode) &&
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
    rateLimit: { maxConcurrent: 1, minTimeMs: 1000 },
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
    await spotifyClientGrant(clientCredentials(secrets), request)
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
      ean: item.external_ids?.ean,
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
    const accepted = context.existingReferences.filter((ref) => {
      const provider = ref.metadata?.['sourceProvider']
      return (
        (!lookup || ref.metadata?.identifiedBy === 'musicbrainz-core') &&
        isSpotifyAlbumIdentification({
          ...ref,
          provider: typeof provider === 'string' ? provider : '',
        }) &&
        isAcceptedAlbumReference(ref) &&
        !context.isRejectedMatch?.(ref) &&
        (!exact || spotifyAlbumId(ref.externalId) === exact)
      )
    })
    const manual = accepted.filter(
      ({ metadata }) => metadata?.['manualOverride'] === true,
    )
    const ids = new Set(
      (manual.length ? manual : accepted).map(({ externalId }) =>
        spotifyAlbumId(externalId),
      ),
    )
    if (ids.size > 1)
      throw new ProviderItemAmbiguousError(
        'Several Spotify album IDs are saved. Choose the album edition.',
      )
    const [storedId] = ids
    if (exact && !storedId)
      throw new ProviderItemNotFoundError(
        'The Spotify album reference is no longer available.',
      )
    let id = storedId ?? null
    const upc = id ? undefined : albumBarcode(context, 'spotify')
    const media = context.media
    const hint = id ? null : await musicBrainzStreamingHint(context, 'spotify')
    if (!id && !hint && !upc && (!media?.title || !media.artists.length))
      throw new ProviderItemNoIdentifierError(
        'Spotify requires an album ID, UPC, or title and artist',
      )
    const params: Record<string, string> = spotifyMarket(context.secrets)
    if (hint) context.recordCatalogueEvidence?.(hint.evidence)
    let token: Promise<string> | undefined
    const getToken = () =>
      (token ??= spotifyClientToken(context.secrets, context.request))
    const hinted = hint
      ? await hintedSpotifyAlbum(context, await getToken(), params, hint, upc)
      : null
    if (hinted) id = hinted.id
    if (hint && !hinted && !upc)
      throw new ProviderItemNotFoundError(
        'Spotify could not confirm the linked album edition.',
      )
    if (!id) {
      const q = upc
        ? `upc:${upc}`
        : `album:${quoteSearchValue(media?.title ?? '')} artist:${quoteSearchValue(media?.artists[0] ?? '')}`
      const found = await searchSpotifyAlbums(
        context.request,
        await getToken(),
        params,
        q,
      )
      const truncated = found.total > found.items.length
      const identityMismatch = (item: SpotifyAlbum) =>
        upc
          ? null
          : nameKey(item.name) !== nameKey(media?.title ?? '')
            ? 'title-mismatch'
            : artistKey(item.artists.map((artist) => artist.name)) !==
                artistKey(media?.artists ?? [])
              ? 'artist-mismatch'
              : null
      const isRejected = (item: SpotifyAlbum) =>
        context.isRejectedMatch?.({
          referenceType: 'album',
          externalId: item.id,
        }) === true
      const identityMatches = found.items.filter(
        (item) => identityMismatch(item) === null,
      )
      const matches = identityMatches.filter((item) => !isRejected(item))
      if (!truncated && matches.length === 1 && matches[0]) id = matches[0].id
      else {
        const eligibleReason = truncated ? 'window-exceeded' : 'several-matches'
        const ambiguous = truncated || matches.length > 1
        recordMatchCandidates(context, {
          reason: ambiguous
            ? eligibleReason
            : !found.items.length
              ? 'no-results'
              : identityMatches.length
                ? 'rejected-identity'
                : 'not-exact',
          total: found.total,
          candidates: found.items.map((item) => {
            const reason = isRejected(item)
              ? 'rejected-identity'
              : (identityMismatch(item) ?? eligibleReason)
            return spotifyCandidate(item, reason, reason === eligibleReason)
          }),
        })
        if (ambiguous)
          throw new ProviderItemAmbiguousError(
            'Spotify lookup is ambiguous; set an album ID explicitly',
          )
        throw new ProviderItemNotFoundError('No exact Spotify album match')
      }
    }
    if (!id) throw new ProviderItemNotFoundError('No exact Spotify album match')
    const data =
      hinted ??
      SpotifyAlbumSchema.parse(
        await spotifyJson(
          context.request,
          storedId ? getToken : await getToken(),
          `albums/${id}`,
          params,
          {
            notFoundOn404: true,
          },
        ),
      )
    if (data.id !== id)
      throw new Error(
        'Spotify album identity does not match the requested identifier',
      )
    if (
      !storedId &&
      upc &&
      spotifyAlbumBarcode(data.external_ids)?.padStart(14, '0') !==
        upc.padStart(14, '0')
    ) {
      recordMatchCandidates(context, {
        reason: 'barcode-mismatch',
        candidates: [spotifyCandidate(data, 'barcode-mismatch', false)],
      })
      throw new ProviderItemNeedsReviewError(
        'Spotify album identity does not match the requested identifier',
      )
    }
    if (
      !storedId &&
      !hinted &&
      !upc &&
      (nameKey(data.name) !== nameKey(media?.title ?? '') ||
        artistKey(data.artists.map((artist) => artist.name)) !==
          artistKey(media?.artists ?? []))
    ) {
      recordMatchCandidates(context, {
        reason: 'detail-mismatch',
        candidates: [spotifyCandidate(data, 'detail-mismatch', false)],
      })
      throw new ProviderItemNeedsReviewError(
        'Spotify album identity changed after search; set its ID explicitly',
      )
    }
    const complete = await completeSpotifyAlbumTracks(data, async (offset) =>
      spotifyJson(context.request, await getToken(), `albums/${id}/tracks`, {
        ...params,
        limit: '50',
        offset: String(offset),
      }),
    )
    const result = normalizeSpotifyAlbum(complete)
    if (hint && hinted && isJsonRecord(result.payload))
      result.payload = { ...result.payload, catalogue: hint.evidence }
    if (!data.external_ids?.upc && !data.external_ids?.ean && storedId) {
      const storedBarcode = musicBrainzBarcode(
        albumBarcode(context, 'spotify', true),
      )
      if (storedBarcode)
        for (const referenceType of ['upc', 'ean']) {
          const savedCode = context.existingReferences.find(
            (ref) =>
              ref.referenceType === referenceType &&
              ref.metadata?.['sourceProvider'] === 'spotify' &&
              isAcceptedAlbumReference(ref) &&
              !context.isRejectedMatch?.(ref) &&
              musicBrainzBarcode(ref.externalId) === storedBarcode,
          )
          if (savedCode)
            result.normalized.references.push({
              referenceType,
              externalId: savedCode.externalId,
              isPrimary: false,
            })
        }
    }
    return result
  },
}
