import {
  ProviderItemNotFoundError,
  type PluginReference,
  type PluginResult,
} from '@repo/media-plugin-sdk'
import {
  isAcceptedAlbumReference,
  spotifyAlbumBarcode,
} from '@repo/schemas/provider-identification'
import { TidalIdSchema } from '@repo/schemas/tidal'
import { z } from 'zod'
import {
  DiscogsRecordSchema,
  MusicBrainzGroupIdentitySchema,
} from '@/lib/album-provider-details'
import {
  createAlbumMatchRejectionPredicate,
  type RejectedAlbumIdentity,
} from '@/lib/album-match-identities'
import { typedMusicBrainzReference } from '@/lib/musicbrainz-reference-identities'
import { SpotifyAlbumSchema } from '@/lib/spotify-api'
import { TidalAlbumsDocumentSchema } from '@/lib/tidal-api'
import {
  albumNameMatches,
  DiscogsReferenceIdSchema,
} from '@/plugins/builtin/album-provider-helpers'
import {
  matchesMusicBrainzAlbumCredit,
  musicBrainzAlbumServiceReference,
  musicBrainzBarcode,
} from '@/plugins/builtin/musicbrainz-catalogue'
import { musicBrainzCatalogueLookup } from './album-catalogue'
import { matchCoreIdentity, type CoreMatch } from './musicbrainz-core-match'

const supportedProvider = z.enum(['musicbrainz', 'spotify', 'tidal', 'discogs'])
type Provider = z.infer<typeof supportedProvider>
type Lookup = NonNullable<ReturnType<typeof musicBrainzCatalogueLookup>>
const evidenceSchema = z.object({
  purpose: z.literal('forced-album-address'),
  provider: supportedProvider,
  referenceType: z.enum(['album', 'release-group', 'master']),
  externalId: z.string().min(1),
  revision: z.string(),
  snapshotDate: z.string(),
  matchedBy: z.string(),
})
type Evidence = z.infer<typeof evidenceSchema>
const recordSchema = z.object({
  group: MusicBrainzGroupIdentitySchema,
  edition: MusicBrainzGroupIdentitySchema.extend({
    barcode: z.string().nullish(),
    'track-count': z.number().int().nonnegative().nullish(),
  }).optional(),
})
type Address = {
  evidence: Evidence
  reference: PluginReference
  record: z.infer<typeof recordSchema>
}

export function isDirectForcedAlbumAddress(
  provider: string,
  ref: PluginReference,
) {
  if (!isAcceptedAlbumReference(ref)) return false
  if (musicBrainzAlbumServiceReference(ref)?.service === provider) return true
  if (ref.metadata?.sourceProvider !== provider) return false
  if (provider === 'musicbrainz')
    return (
      !!typedMusicBrainzReference('album', ref) ||
      (ref.referenceType === 'mbid' &&
        z.uuid().safeParse(ref.externalId).success)
    )
  return (
    provider === 'discogs' &&
    ['master', 'release'].includes(ref.referenceType) &&
    DiscogsReferenceIdSchema.safeParse(ref.externalId).success
  )
}

function isBlockedAddress(
  provider: Provider,
  address: { referenceType: string; externalId: string },
  ref: PluginReference,
) {
  if (isAcceptedAlbumReference(ref)) return false
  const streaming = musicBrainzAlbumServiceReference(ref)
  if (streaming?.service === provider)
    return (
      address.referenceType === 'album' && streaming.id === address.externalId
    )
  return (
    ref.metadata?.sourceProvider === provider &&
    ref.referenceType === address.referenceType &&
    ref.externalId.toLowerCase() === address.externalId.toLowerCase()
  )
}

function requestHint({
  provider,
  referenceType,
  externalId,
}: Evidence): PluginReference {
  return {
    referenceType,
    externalId,
    isPrimary: false,
    metadata: { sourceProvider: provider, identifiedBy: 'musicbrainz-core' },
  }
}

/** A forced request can use the exact address from its saved attempt during offline replay. */
export function savedForcedAlbumAddress(payload: unknown, provider: string) {
  const record = z
    .object({
      catalogueAttempts: z.array(z.unknown()).optional(),
      catalogueEvidence: z.array(z.unknown()).optional(),
    })
    .safeParse(payload).data
  for (const candidate of record?.catalogueAttempts ??
    record?.catalogueEvidence ??
    []) {
    const evidence = evidenceSchema.safeParse(candidate).data
    if (!evidence || evidence.provider !== provider) continue
    const hint = requestHint(evidence)
    if (isDirectForcedAlbumAddress(provider, hint)) return hint
  }
}

export async function forcedAlbumAddress(input: {
  provider: string
  title: string
  artists: string[]
  releaseDate?: string
  references: PluginReference[]
  rejected: readonly RejectedAlbumIdentity[]
  coreDismissed(): Promise<boolean>
  openLookup?: () => Lookup | undefined
}): Promise<{ lookup: Lookup; address?: Address } | undefined> {
  const provider = supportedProvider.safeParse(input.provider).data
  if (
    !provider ||
    input.references.some((ref) => isDirectForcedAlbumAddress(provider, ref))
  )
    return
  if (!input.title.trim() || !input.artists.some((artist) => artist.trim()))
    return

  const references = input.references.filter((ref) => {
    if (!isAcceptedAlbumReference(ref)) return false
    const source = ref.metadata?.sourceProvider
    if (typeof source !== 'string') return false
    if (createAlbumMatchRejectionPredicate(source, input.rejected)(ref))
      return false
    const typed = typedMusicBrainzReference('album', ref)
    return (
      !typed ||
      !createAlbumMatchRejectionPredicate('musicbrainz', input.rejected)(typed)
    )
  })
  if (
    !references.some((ref) => {
      const typed = typedMusicBrainzReference('album', ref)
      // A release group alone cannot identify one Spotify or TIDAL edition.
      return (
        !!musicBrainzAlbumServiceReference(ref) ||
        typed?.referenceType === 'release' ||
        (provider === 'discogs' && typed?.referenceType === 'release-group')
      )
    })
  )
    return
  const lookup = (input.openLookup ?? musicBrainzCatalogueLookup)()
  if (!lookup || (await input.coreDismissed())) return
  const match = await matchCoreIdentity(
    {
      kind: 'album',
      title: input.title,
      artists: input.artists,
      releaseDate: input.releaseDate,
      references,
    },
    lookup,
  )
  return {
    lookup,
    address: match
      ? resolvedAddress(provider, match, input.rejected, input.references)
      : undefined,
  }
}

function resolvedAddress(
  provider: Provider,
  match: CoreMatch,
  rejections: readonly RejectedAlbumIdentity[],
  references: PluginReference[],
): Address | undefined {
  const referenceType =
    provider === 'musicbrainz'
      ? 'release-group'
      : provider === 'discogs'
        ? 'master'
        : 'album'
  const ids = new Set(
    match.identities
      .filter(
        (ref) =>
          ref.provider === provider && ref.referenceType === referenceType,
      )
      .map(({ externalId }) => externalId),
  )
  const [externalId] = ids
  if (ids.size !== 1 || !externalId) return
  const record = recordSchema.safeParse(match.record).data
  if (
    !record ||
    ((provider === 'spotify' || provider === 'tidal') && !record.edition)
  )
    return
  const rejected = createAlbumMatchRejectionPredicate(provider, rejections)
  const url =
    provider === 'spotify'
      ? `https://open.spotify.com/album/${externalId}`
      : provider === 'tidal'
        ? `https://tidal.com/browse/album/${externalId}`
        : provider === 'discogs'
          ? `https://www.discogs.com/master/${externalId}`
          : `https://musicbrainz.org/release-group/${externalId}`
  if (
    rejected({ referenceType, externalId }) ||
    rejected({ referenceType: 'url', externalId: url }) ||
    references.some((ref) =>
      isBlockedAddress(provider, { referenceType, externalId }, ref),
    )
  )
    throw new ProviderItemNotFoundError(
      'The linked album was previously rejected.',
    )
  const evidence = evidenceSchema.parse({
    ...match,
    purpose: 'forced-album-address',
    provider,
    referenceType,
    externalId,
  })
  return { evidence, reference: requestHint(evidence), record }
}

/** A catalogue relation addresses the live request. The response still has to fit the linked album. */
export function verifyForcedAlbumAddress(
  address: Address,
  result: PluginResult,
) {
  const { provider, externalId, referenceType } = address.evidence
  const exact = result.normalized.references.some(
    (ref) =>
      ref.referenceType === referenceType && ref.externalId === externalId,
  )
  const expected = address.record.edition ?? address.record.group
  const artistNames = expected['artist-credit'].map(
    ({ name, artist }) => name ?? artist.name,
  )
  const names = { title: expected.title, artists: artistNames }
  const barcode = musicBrainzBarcode(address.record.edition?.barcode)
  const count = address.record.edition?.['track-count']
  let valid = false
  switch (provider) {
    case 'spotify': {
      const album = SpotifyAlbumSchema.safeParse(result.payload).data
      valid =
        !!album &&
        exact &&
        albumNameMatches(album.name, names.title) &&
        artistNames.length === album.artists.length &&
        artistNames.every((name, i) =>
          albumNameMatches(album.artists[i]?.name ?? '', name),
        ) &&
        (!barcode ||
          musicBrainzBarcode(spotifyAlbumBarcode(album.external_ids)) ===
            barcode) &&
        (!count || !album.total_tracks || count === album.total_tracks)
      break
    }
    case 'tidal': {
      const album = z
        .object({ album: TidalAlbumsDocumentSchema })
        .safeParse(result.payload)
        .data?.album.data.find(({ id }) => id === externalId)
      valid =
        !!album &&
        exact &&
        TidalIdSchema.safeParse(album.id).success &&
        albumNameMatches(album.attributes.title, names.title) &&
        (!barcode ||
          musicBrainzBarcode(album.attributes.barcodeId) === barcode) &&
        (!count ||
          !album.attributes.numberOfItems ||
          count === album.attributes.numberOfItems)
      break
    }
    case 'discogs': {
      const master = z
        .object({ master: DiscogsRecordSchema })
        .safeParse(result.payload).data?.master
      valid =
        !!master &&
        exact &&
        albumNameMatches(master.title, address.record.group.title) &&
        master.artists.some(({ name }) =>
          address.record.group['artist-credit'].some((credit) =>
            albumNameMatches(
              name.replace(/ \(\d+\)$/, ''),
              credit.name ?? credit.artist.name,
            ),
          ),
        )
      break
    }
    case 'musicbrainz': {
      const group = z
        .object({ releaseGroup: MusicBrainzGroupIdentitySchema })
        .safeParse(result.payload).data?.releaseGroup
      const source = address.record.group
      valid =
        !!group &&
        matchesMusicBrainzAlbumCredit(
          {
            title: source.title,
            artists: source['artist-credit'].map(
              ({ name, artist }) => name ?? artist.name,
            ),
          },
          group,
        )
      break
    }
  }
  if (!valid)
    throw new ProviderItemNotFoundError(
      'The live response could not confirm the linked album.',
    )
}
