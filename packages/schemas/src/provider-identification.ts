import { z } from 'zod'
import { spotifyIdPattern } from './playback'
import { TidalIdSchema } from './tidal'
import { spotifyAlbumUrlPattern } from './spotify-album-address'

export function isBlockedFilmReference({
  metadata,
}: {
  metadata?: Record<string, unknown> | null
}) {
  return (
    metadata?.['rejected'] === true ||
    metadata?.['rejected'] === 'true' ||
    metadata?.['verified'] === false ||
    metadata?.['verified'] === 'false'
  )
}

export const AlbumHttpUrlSchema = z
  .string()
  .url()
  .refine((value) => {
    try {
      const url = new URL(value)
      return (
        ['http:', 'https:'].includes(url.protocol) &&
        !url.username &&
        !url.password
      )
    } catch {
      return false
    }
  }, 'Expected a public HTTP URL')

export const LastFmUrlSchema = AlbumHttpUrlSchema.refine((value) => {
  try {
    const url = new URL(value)
    const segments = url.pathname.replace(/\/$/, '').split('/')
    const names = segments.slice(segments[2] === '+noredirect' ? 3 : 2)
    return (
      ['www.last.fm', 'last.fm'].includes(url.hostname) &&
      segments[1] === 'music' &&
      names.length === 2 &&
      names.every((name) => name.length > 0)
    )
  } catch {
    return false
  }
}, 'Expected a Last.fm album URL')

export const AlbumRymUrlSchema = AlbumHttpUrlSchema.refine((value) => {
  try {
    const url = new URL(value)
    return (
      ['rateyourmusic.com', 'www.rateyourmusic.com'].includes(url.hostname) &&
      !url.port &&
      (/^\/release\/[^/]+\/[^/]+\/[^/]+\/?$/.test(url.pathname) ||
        /^\/music-review\/[^/]+\/[^/]+\/[^/]+\/\d+\/?$/.test(url.pathname))
    )
  } catch {
    return false
  }
}, 'Expected a RYM release or album review URL')

export const albumMatchIdentifierMaxLength = 500
export const legacyRymAlbumUrlMaxLength = 2_048

// Match path segments before URL parsing so escaped separators and dot segments
// cannot be mistaken for different release scopes.
const legacyRymSlug = String.raw`(?!(?:[.]|%2e){1,2}(?:/|$))(?:[^/%?#\\<>"{}\x01-\x20\x60\x7f]|%[0-9a-f]{2})+`
export const legacyRymAlbumUrlPattern = `^https?://(?:www[.])?rateyourmusic[.]com/release/[a-z-]+/${legacyRymSlug}/${legacyRymSlug}(?:/(?:reviews|lists)(?:/[0-9]+)?)?/?$`
export const albumTrackingQueryKeyPattern =
  'utm_[^=&?#]+|fbclid|gclid|mc_cid|mc_eid'

export const LegacyRymAlbumUrlSchema = AlbumHttpUrlSchema.pipe(
  z
    .string()
    .max(legacyRymAlbumUrlMaxLength)
    .regex(
      new RegExp(legacyRymAlbumUrlPattern, 'i'),
      'Expected a RYM release URL',
    ),
).refine(
  (value) => new URL(value).href.length <= legacyRymAlbumUrlMaxLength,
  'Expected a RYM release URL of at most 2,048 encoded characters',
)

const metacriticSlug = String.raw`(?!(?:\.|%2e){1,2}(?:/|$))[^/?#\s\\]+`
const metacriticReleaseUrl = new RegExp(
  `^https?://(?:www[.])?metacritic[.]com/music/${metacriticSlug}(?:/${metacriticSlug})?(?:/(?:critic-reviews|user-reviews))?/?$`,
  'i',
)
export const AlbumMetacriticUrlSchema = AlbumHttpUrlSchema.pipe(
  z
    .string()
    .max(500)
    .regex(metacriticReleaseUrl, 'Expected a Metacritic album URL'),
)

type LookupProvider = {
  id: string
  identifierTypes?: string[]
  supportsNameLookup?: boolean
}

type IdentificationReference = {
  provider: string
  referenceType: string
  externalId: string
  metadata?: Record<string, unknown> | null
}

export const AlbumBarcodeSchema = z.string().regex(/^\d{8,14}$/)
export const UsableAlbumBarcodeSchema = AlbumBarcodeSchema.refine((value) =>
  /[1-9]/.test(value),
)
const barcodeTypes: ['upc', 'ean'] = ['upc', 'ean']
const albumMbid = z.uuid()
const isBarcodeType = (type: string) => type === 'upc' || type === 'ean'
const sharedBarcodeProviders = ['spotify', 'tidal', 'discogs', 'musicbrainz']
export const spotifyAlbumReferenceTypes = ['spotify', 'album', 'spotify_album']
const spotifyAlbumAddress = new RegExp(spotifyAlbumUrlPattern)

export function spotifyAlbumId(value: string): string | null {
  if (spotifyIdPattern.test(value)) return value
  const uri = /^spotify:album:([A-Za-z0-9]{22})$/.exec(value)
  if (uri?.[1]) return uri[1]
  return spotifyAlbumAddress.exec(value)?.[1] ?? null
}

export function isAcceptedAlbumReference({
  metadata,
}: {
  metadata?: Record<string, unknown> | null
}) {
  return (
    String(metadata?.verified) !== 'false' &&
    String(metadata?.rejected) !== 'true' &&
    String(metadata?.superseded) !== 'true'
  )
}

export function isSpotifyAlbumIdentification(
  reference: IdentificationReference,
) {
  return (
    (reference.referenceType === 'spotify' ||
      (reference.provider === 'spotify' &&
        spotifyAlbumReferenceTypes.includes(reference.referenceType))) &&
    spotifyAlbumId(reference.externalId) !== null
  )
}

/** Prefer a vetted source's code and require one distinct barcode at that priority. */
export function preferredAlbumBarcode(
  references: readonly IdentificationReference[],
  preferredProvider?: string,
) {
  const barcodes = references.filter(
    (reference) =>
      isBarcodeType(reference.referenceType) &&
      isAcceptedAlbumReference(reference) &&
      UsableAlbumBarcodeSchema.safeParse(reference.externalId).success,
  )
  const preferred = barcodes.filter(
    ({ provider }) => provider === preferredProvider,
  )
  const candidates = preferred.length ? preferred : barcodes
  return new Set(
    candidates.map(({ externalId }) => externalId.padStart(14, '0')),
  ).size === 1
    ? candidates[0]?.externalId
    : undefined
}

export function spotifyAlbumBarcodeReferences(
  externalIds?: { upc?: string; ean?: string } | null,
) {
  return barcodeTypes.flatMap((referenceType) => {
    const barcode = UsableAlbumBarcodeSchema.safeParse(
      externalIds?.[referenceType],
    )
    return barcode.success ? [{ referenceType, externalId: barcode.data }] : []
  })
}

export function spotifyAlbumBarcode(
  externalIds?: { upc?: string; ean?: string } | null,
) {
  return preferredAlbumBarcode(
    spotifyAlbumBarcodeReferences(externalIds).map((reference) => ({
      ...reference,
      provider: 'spotify',
    })),
  )
}

/** A saved cross-provider address that the destination accepts for this album. */
export function albumLookupAddress(
  provider: string,
  ref: IdentificationReference,
) {
  if (!isAcceptedAlbumReference(ref) || ref.metadata?.inferredByCore === true)
    return
  const core =
    ref.provider === 'musicbrainz-core' &&
    typeof ref.metadata?.sourceSnapshotId === 'string' &&
    typeof ref.metadata?.revision === 'string'
  const edition =
    ref.provider === 'sonovault' && ref.metadata?.matchedEdition === true
  const type = ref.referenceType
  const mbType =
    (core && (type === 'release' || type === 'release-group')) ||
    (ref.provider === 'musicbrainz' && type === 'release')
      ? type
      : edition &&
          (type === 'musicbrainz-release' ||
            type === 'musicbrainz-release-group')
        ? type.slice('musicbrainz-'.length)
        : undefined
  if (mbType && albumMbid.safeParse(ref.externalId).success) {
    if (provider === 'musicbrainz' && ref.provider !== provider)
      return { referenceType: mbType, externalId: ref.externalId.toLowerCase() }
    if (provider === 'lastfm' && mbType === 'release')
      return { referenceType: 'mbid', externalId: ref.externalId.toLowerCase() }
  }
  if (!core) return
  if (provider === 'spotify' && type === 'spotify-album') {
    const id = spotifyAlbumId(ref.externalId)
    if (id) return { referenceType: 'album', externalId: id }
  }
  if (
    provider === 'tidal' &&
    type === 'tidal-album' &&
    TidalIdSchema.safeParse(ref.externalId).success
  )
    return { referenceType: 'album', externalId: ref.externalId }
  if (
    provider === 'discogs' &&
    type === 'discogs-master' &&
    /^[1-9]\d*$/.test(ref.externalId) &&
    Number.isSafeInteger(Number(ref.externalId))
  )
    return { referenceType: 'master', externalId: ref.externalId }
}

export function hasProviderIdentifier(
  provider: LookupProvider,
  mediaType: 'album' | 'film',
  references: IdentificationReference[],
): boolean {
  const types = provider.identifierTypes ?? []
  if (!types.length) return true
  if (
    mediaType === 'album' &&
    sharedBarcodeProviders.includes(provider.id) &&
    types.some(isBarcodeType) &&
    preferredAlbumBarcode(
      provider.id === 'tidal'
        ? references.filter(({ provider }) => provider === 'spotify')
        : references,
      provider.id === 'spotify' ? 'spotify' : undefined,
    )
  )
    return true
  return references.some((reference) => {
    if (mediaType === 'album') {
      if (!isAcceptedAlbumReference(reference)) return false
      if (albumLookupAddress(provider.id, reference)) return true
      if (provider.id === 'spotify' && isSpotifyAlbumIdentification(reference))
        return true
      if (provider.id === 'tidal' || provider.id === 'spotify') {
        if (
          provider.id === 'tidal' &&
          reference.provider === 'tidal' &&
          reference.referenceType === 'album'
        )
          return TidalIdSchema.safeParse(reference.externalId.trim()).success
        if (
          reference.provider === 'musicbrainz' &&
          ['release', 'mbid'].includes(reference.referenceType)
        )
          return albumMbid.safeParse(reference.externalId).success
        if (
          provider.id === 'spotify' &&
          reference.provider === 'tidal' &&
          reference.referenceType === 'album'
        )
          return TidalIdSchema.safeParse(reference.externalId).success
        if (provider.id === 'tidal' && isSpotifyAlbumIdentification(reference))
          return true
      }
      if (
        sharedBarcodeProviders.includes(provider.id) &&
        isBarcodeType(reference.referenceType)
      )
        return false
      if (
        provider.id === 'spotify' &&
        spotifyAlbumReferenceTypes.includes(reference.referenceType)
      )
        return false
    }
    if (!types.includes(reference.referenceType)) return false
    if (
      mediaType === 'album' &&
      provider.id === 'serply' &&
      reference.referenceType === 'rym-url'
    )
      return AlbumRymUrlSchema.safeParse(reference.externalId).success
    if (mediaType === 'album' && isBarcodeType(reference.referenceType))
      return UsableAlbumBarcodeSchema.safeParse(reference.externalId).success
    if (mediaType === 'album' && reference.provider !== provider.id)
      return false
    if (mediaType === 'album') {
      if (
        provider.id === 'musicbrainz' &&
        ['release', 'release-group', 'mbid'].includes(reference.referenceType)
      )
        return albumMbid.safeParse(reference.externalId).success
      if (provider.id === 'lastfm' && reference.referenceType === 'mbid')
        return albumMbid.safeParse(reference.externalId).success
      if (provider.id === 'lastfm' && reference.referenceType === 'url')
        return LastFmUrlSchema.safeParse(reference.externalId).success
      if (
        provider.id === 'discogs' &&
        ['release', 'master'].includes(reference.referenceType)
      )
        return (
          /^[1-9]\d*$/.test(reference.externalId) &&
          Number.isSafeInteger(Number(reference.externalId))
        )
    }
    if (reference.referenceType === 'imdb')
      return /^tt\d+$/.test(reference.externalId)
    if (reference.referenceType === 'tmdb')
      return /^\d+$/.test(reference.externalId)
    return reference.externalId.trim().length > 0
  })
}

export function canIdentifyMedia(
  provider: LookupProvider,
  item: {
    mediaType: 'album' | 'film'
    title: string
    artists: string[]
    providerReferences: IdentificationReference[]
  },
): boolean {
  return (
    hasProviderIdentifier(provider, item.mediaType, item.providerReferences) ||
    (item.mediaType === 'album' &&
      provider.supportsNameLookup === true &&
      item.title.trim().length > 0 &&
      item.artists.some((artist) => artist.trim().length > 0))
  )
}
