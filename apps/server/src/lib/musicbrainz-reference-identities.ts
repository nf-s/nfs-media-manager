import type { PluginReference } from '@repo/media-plugin-sdk'
import {
  MusicBrainzIdSchema,
  type MusicBrainzCoreSelection,
} from '@repo/schemas/musicbrainz-core'
import { SonovaultAlbumReferenceMetadataSchema } from '@repo/schemas/sonovault-album'
import { isAcceptedAlbumReference } from './album-match-identities'

export const coreProvider = 'musicbrainz-core'
export const spotifyTrackReferenceTypes = [
  'track',
  'spotify',
  'spotify-track',
  'spotify_track',
]

type CoreKind = 'album' | 'track' | 'artist'

export function trustedCoreReference(reference: PluginReference) {
  return (
    isAcceptedAlbumReference(reference) &&
    String(reference.metadata?.inferredByCore) !== 'true'
  )
}

export function verifiedSonovaultTrackLink(reference: PluginReference) {
  if (
    reference.metadata?.sourceProvider !== 'sonovault' ||
    reference.metadata.verified !== true ||
    !trustedCoreReference(reference)
  )
    return
  if (reference.referenceType === 'spotify-track') return 'spotify'
  if (reference.referenceType === 'tidal-track') return 'tidal'
}

/** The release and its digital UPC use the same response and job in the confirmed album writer. */
export function confirmedSonovaultBarcodes(
  references: readonly PluginReference[],
) {
  const receipts = new Set<string>()
  for (const reference of references) {
    if (
      reference.metadata?.sourceProvider !== 'sonovault' ||
      !reference.isPrimary ||
      reference.referenceType !== 'sonovault-release' ||
      !/^[1-9]\d{0,19}$/.test(reference.externalId) ||
      !trustedCoreReference(reference)
    )
      continue
    const metadata = SonovaultAlbumReferenceMetadataSchema.safeParse(
      reference.metadata,
    ).data
    if (metadata?.confirmedBy?.length)
      receipts.add(JSON.stringify([metadata.jobId, metadata.responseId]))
  }
  return references.flatMap((reference) => {
    if (
      reference.metadata?.sourceProvider !== 'sonovault' ||
      reference.referenceType !== 'digital-upc' ||
      !trustedCoreReference(reference)
    )
      return []
    const metadata = SonovaultAlbumReferenceMetadataSchema.safeParse(
      reference.metadata,
    ).data
    return metadata?.editionId === null &&
      !metadata.matchedEdition &&
      receipts.has(JSON.stringify([metadata.jobId, metadata.responseId]))
      ? [{ ...reference, referenceType: 'upc' }]
      : []
  })
}

export function typedMusicBrainzReference(
  kind: CoreKind,
  reference: PluginReference,
): MusicBrainzCoreSelection | undefined {
  if (!trustedCoreReference(reference)) return
  const provider = reference.metadata?.sourceProvider
  const { referenceType } = reference
  const canonical = provider === 'musicbrainz' || provider === coreProvider
  const sonovault = provider === 'sonovault'
  const id = MusicBrainzIdSchema.safeParse(reference.externalId.trim()).data
  if (!id) return
  if (kind === 'track') {
    if (
      (canonical && referenceType === 'recording') ||
      (provider === 'lastfm' && referenceType === 'recording-mbid') ||
      (typeof provider === 'string' &&
        provider !== coreProvider &&
        referenceType === 'musicbrainz-recording' &&
        (!sonovault || reference.metadata?.verified === true))
    )
      return { referenceType: 'recording', externalId: id }
  }
  if (kind === 'artist') {
    if (
      (canonical && referenceType === 'artist') ||
      (provider === 'lastfm' && referenceType === 'artist')
    )
      return { referenceType: 'artist', externalId: id }
  }
  if (kind === 'album') {
    if (
      (canonical && referenceType === 'release-group') ||
      (sonovault &&
        referenceType === 'musicbrainz-release-group' &&
        reference.metadata?.matchedEdition === true)
    )
      return { referenceType: 'release-group', externalId: id }
    if (
      (canonical && referenceType === 'release') ||
      (sonovault &&
        referenceType === 'musicbrainz-release' &&
        reference.metadata?.matchedEdition === true)
    )
      return { referenceType: 'release', externalId: id }
  }
}
