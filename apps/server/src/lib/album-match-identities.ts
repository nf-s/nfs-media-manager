import type { PluginReference } from '@repo/media-plugin-sdk'
import { MusicBrainzIdSchema } from '@repo/schemas/musicbrainz-core'
import {
  albumMatchIdentifierMaxLength,
  AlbumHttpUrlSchema,
  isAcceptedAlbumReference,
  LegacyRymAlbumUrlSchema,
  spotifyAlbumReferenceTypes,
} from '@repo/schemas/provider-identification'
import { spotifyAlbumId } from '@/lib/spotify-api'

type AlbumMatchIdentity = Pick<PluginReference, 'referenceType' | 'externalId'>

export const discogsAlbumReferenceTypes = ['master', 'release']
export {
  spotifyAlbumReferenceTypes,
  isAcceptedAlbumReference,
} from '@repo/schemas/provider-identification'

type OwnedReference = { provider: string; referenceType: string }

export function isDiscogsAlbumReference(reference: OwnedReference) {
  return (
    reference.provider === 'discogs' &&
    discogsAlbumReferenceTypes.includes(reference.referenceType)
  )
}

function sameReference(left: AlbumMatchIdentity, right: AlbumMatchIdentity) {
  return (
    left.referenceType === right.referenceType &&
    left.externalId === right.externalId
  )
}

/** Resolve overrides in chronological order before applying rejections. */
export function effectiveReferenceOverrides<
  Reference extends AlbumMatchIdentity & OwnedReference,
>(
  overrides: readonly Reference[],
  isRejected: (reference: Reference) => boolean = () => false,
) {
  const discogsHistory = overrides.filter(isDiscogsAlbumReference)
  const newestDiscogs = discogsHistory.at(-1)
  const isMusicBrainzSelection = (reference: Reference) =>
    reference.provider === 'musicbrainz' &&
    ['release', 'release-group'].includes(reference.referenceType)
  const newestMusicBrainz = overrides.filter(isMusicBrainzSelection).at(-1)
  const latest = new Map(
    overrides
      .filter(
        (reference) =>
          (!isDiscogsAlbumReference(reference) ||
            reference === newestDiscogs) &&
          (!isMusicBrainzSelection(reference) ||
            reference === newestMusicBrainz),
      )
      .map((reference) => [reference.referenceType, reference]),
  )
  const active = [...latest.values()].filter(
    (reference) => !isRejected(reference),
  )
  const discogs =
    newestDiscogs && active.includes(newestDiscogs) ? newestDiscogs : undefined

  function keepStoredReference(
    reference: AlbumMatchIdentity &
      OwnedReference & { metadata?: PluginReference['metadata'] | null },
  ) {
    if (!newestDiscogs || !isDiscogsAlbumReference(reference)) return true
    if (discogs) return false
    // A fresh search can independently find an earlier choice.
    return (
      reference.metadata?.['discogsSearchMatch'] === true ||
      !discogsHistory.some((previous) => sameReference(previous, reference))
    )
  }

  return { active, latestCount: latest.size, discogs, keepStoredReference }
}

export type RejectedAlbumIdentity = {
  provider: string
  sourceProvider: string
  referenceType: string
  identifier: string
  aliases: readonly AlbumMatchIdentity[]
}

export function isMusicBrainzAlbumReference({
  provider,
  referenceType,
}: OwnedReference) {
  return (
    provider === 'musicbrainz' &&
    (referenceType === 'release' || referenceType === 'release-group')
  )
}

/** Only the MusicBrainz album namespaces treat case/space differences as aliases. */
export function albumReferenceAddress(reference: AlbumReference) {
  return isMusicBrainzAlbumReference(reference)
    ? (MusicBrainzIdSchema.safeParse(reference.externalId.trim()).data ?? null)
    : reference.externalId
}

function trackingParameter(name: string) {
  return /^(?:utm_.+|fbclid|gclid|mc_cid|mc_eid)$/i.test(name)
}

export function albumMatchUrlHasIdentityQuery(url: URL) {
  return [...url.searchParams.keys()].some((name) => !trackingParameter(name))
}

export function albumMatchUrl(value: string): string | null {
  if (
    !/^https?:\/\//i.test(value) ||
    !AlbumHttpUrlSchema.safeParse(value).success
  )
    return null
  const url = new URL(value)
  const host = url.hostname.replace(/^www\./, '')
  let path = url.pathname.replace(/\/$/, '')
  if (url.port === '' && host === 'rateyourmusic.com') {
    path = path.replace(
      /^(\/release\/[^/]+\/[^/]+\/[^/]+)\/(?:reviews|lists)(?:\/\d+)?$/,
      '$1',
    )
    const long =
      (url.origin + url.pathname).length > albumMatchIdentifierMaxLength
    if (long) {
      const pathUrl = value.split(/[?#]/, 1)[0]
      if (
        !LegacyRymAlbumUrlSchema.safeParse(pathUrl).success ||
        albumMatchUrlHasIdentityQuery(url)
      )
        return null
    } else {
      path = path.replace(/^(\/release\/[^/]+\/[^/]+\/[^/]+)\.p$/, '$1')
    }
    return (
      host + path.replace(/%[0-9a-f]{2}/gi, (escape) => escape.toUpperCase())
    )
  }
  if (url.port === '' && host === 'last.fm') {
    path = path.replace(/^\/music\/\+noredirect\//, '/music/')
    return host + path.replaceAll('%20', '+')
  }
  if (url.port === '' && host === 'metacritic.com') {
    path = path.replace(
      /^(\/music\/[^/]+(?:\/[^/]+)?)\/(?:critic-reviews|user-reviews)$/,
      '$1',
    )
    return host + path
  }
  if (
    url.port === '' &&
    ['discogs.com', 'musicbrainz.org', 'open.spotify.com'].includes(host)
  )
    return host + path
  for (const name of [...url.searchParams.keys()])
    if (trackingParameter(name)) url.searchParams.delete(name)
  return url.origin + url.pathname + url.search + url.hash
}

function referenceKey(provider: string, identity: AlbumMatchIdentity) {
  const { referenceType, externalId } = identity
  if (
    provider === 'spotify' &&
    spotifyAlbumReferenceTypes.includes(referenceType)
  ) {
    const id = spotifyAlbumId(externalId)
    if (id) return `album:${id}`
  }
  if (isMusicBrainzAlbumReference({ provider, referenceType }))
    return `${referenceType}:${albumReferenceAddress({ provider, ...identity }) ?? externalId}`
  if (provider === 'lastfm' && referenceType === 'mbid')
    return `${referenceType}:${externalId.toLowerCase()}`
  return `${referenceType}:${externalId}`
}

/** Provider IDs use their own namespace. A source URL can match across providers. */
export function createAlbumMatchRejectionPredicate(
  provider: string,
  rejections: readonly RejectedAlbumIdentity[],
) {
  const references = new Set<string>()
  const urls = new Set<string>()
  for (const rejection of rejections) {
    const identities = [
      {
        referenceType: rejection.referenceType,
        externalId: rejection.identifier,
      },
      ...rejection.aliases,
    ]
    for (const identity of identities) {
      const url = albumMatchUrl(identity.externalId)
      if (url) urls.add(url)
      if (
        rejection.provider === provider ||
        rejection.sourceProvider === provider
      )
        references.add(referenceKey(provider, identity))
    }
  }
  return (identity: AlbumMatchIdentity) => {
    if (references.size && references.has(referenceKey(provider, identity)))
      return true
    const url = urls.size ? albumMatchUrl(identity.externalId) : null
    return url !== null && urls.has(url)
  }
}

export function isSpotifyAlbumReference(reference: OwnedReference) {
  return (
    reference.referenceType === 'spotify' ||
    (reference.provider === 'spotify' &&
      spotifyAlbumReferenceTypes.includes(reference.referenceType))
  )
}

type AlbumReference = AlbumMatchIdentity & OwnedReference
type StoredAlbumReference = AlbumReference & {
  metadata?: Record<string, unknown> | null
}

export function isRejectedSpotifyAlbumId(
  isRejected: (reference: AlbumMatchIdentity) => boolean,
  id: string,
) {
  return (
    isRejected({ referenceType: 'album', externalId: id }) ||
    isRejected({
      referenceType: 'url',
      externalId: `https://open.spotify.com/album/${id}`,
    })
  )
}

export function confirmedSpotifyAlbumId(input: {
  spotifyUrl: string | null
  references: readonly StoredAlbumReference[]
  overrides: readonly AlbumReference[]
  rejected: readonly RejectedAlbumIdentity[]
}) {
  const isRejected = createAlbumMatchRejectionPredicate(
    'spotify',
    input.rejected,
  )
  const { active } = effectiveReferenceOverrides(
    input.overrides.filter(
      (ref) =>
        ref.provider === 'spotify' &&
        spotifyAlbumReferenceTypes.includes(ref.referenceType),
    ),
  )
  const references = input.references.filter(isSpotifyAlbumReference)
  const blocked = new Set(
    references
      .filter((ref) => !isAcceptedAlbumReference(ref))
      .map((ref) => spotifyAlbumId(ref.externalId)),
  )
  const values = active.length
    ? active.map((ref) => ref.externalId)
    : [
        input.spotifyUrl ?? '',
        ...references
          .filter(isAcceptedAlbumReference)
          .map((ref) => ref.externalId),
      ]
  const ids = new Set(
    values.flatMap((value) => {
      const id = spotifyAlbumId(value)
      return id && !blocked.has(id) && !isRejectedSpotifyAlbumId(isRejected, id)
        ? [id]
        : []
    }),
  )
  return ids.size === 1 ? ([...ids][0] ?? null) : null
}

/** A display URL can supply a legacy identity when no accepted owned ID is stored. */
export function legacySpotifyAlbumUrlId(
  spotifyUrl: string | null,
  references: readonly StoredAlbumReference[],
) {
  if (
    references.some(
      (reference) =>
        isSpotifyAlbumReference(reference) &&
        isAcceptedAlbumReference(reference) &&
        spotifyAlbumId(reference.externalId) !== null,
    )
  )
    return null
  return spotifyUrl ? spotifyAlbumId(spotifyUrl) : null
}

export function legacySpotifyAlbumReference(
  input: Parameters<typeof confirmedSpotifyAlbumId>[0],
) {
  const id = legacySpotifyAlbumUrlId(input.spotifyUrl, input.references)
  if (id === null || confirmedSpotifyAlbumId(input) !== id) return null
  return {
    provider: 'spotify',
    referenceType: 'album',
    externalId: id,
    isPrimary: true,
    metadata: { url: input.spotifyUrl, legacySpotifyAlbumUrl: true },
  }
}
