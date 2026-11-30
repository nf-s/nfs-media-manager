import {
  AlbumImportCandidateSchema,
  albumCandidateKeys,
  albumCandidateNameKey,
} from '@/lib/album-import-candidates'
import type { db } from '@/lib/db'
import { preferredAlbumBarcode } from '@repo/schemas/provider-identification'
import type { SpotifySavedPageSchema } from '@/lib/spotify-api'
import { parseOptionalDate } from '@/lib/media-utils'
import { spotifyReleaseObservation } from '@/lib/music-provider-discoveries'
import {
  observeCatalogMedia,
  observeCatalogOccurrence,
  type CatalogMedia,
  type CatalogOrigin,
  type resolveDiscoveryReferences,
} from './catalog-discoveries'
import { discoveryCoreBasis } from './catalog-core-discoveries'
import type { z } from 'zod'
import { observeSpotifyArtistAlbumPage } from './spotify-artist-album-discoveries'
import { lockLibraryTrackWrites } from './album-library-tracks'
import {
  observeSpotifyCatalogEntries,
  type SpotifyCatalogEntry,
} from './spotify-catalog-observation-batch'

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0]

export function albumImportDiscovery(
  candidate: z.infer<typeof AlbumImportCandidateSchema>,
): CatalogMedia {
  const { provider, result } = candidate
  const { normalized } = result
  const keys = albumCandidateKeys(candidate)
  const spotifyId = keys
    .find((key) => key.startsWith('spotify:'))
    ?.slice('spotify:'.length)
  const code = preferredAlbumBarcode(
    normalized.references.map((ref) => ({ ...ref, provider })),
  )
  const spotifyUrl = spotifyId
    ? `https://open.spotify.com/album/${spotifyId}`
    : undefined
  return {
    kind: 'album',
    provider: spotifyId ? 'spotify' : provider,
    referenceType: spotifyId ? 'spotify' : 'file-album',
    externalId: spotifyId,
    title: normalized.mediaPatch?.title ?? 'Untitled album',
    releaseDate: parseOptionalDate(normalized.mediaPatch?.releaseDate),
    spotifyUrl,
    credits: normalized.credits
      .filter(({ role }) => role === 'artist')
      .map(({ name }) => ({ name })),
    referenceMetadata:
      code || spotifyUrl
        ? { ...(spotifyUrl && { url: spotifyUrl }), ...(code && { code }) }
        : undefined,
  }
}

/** Retain permitted media facts from a preview, independent of saved dates and file names. */
export async function observeAlbumImportCandidate(
  tx: Transaction,
  candidate: z.infer<typeof AlbumImportCandidateSchema>,
  origin: CatalogOrigin,
  ordinal: number,
  previewScope: string,
  media = albumImportDiscovery(candidate),
  preloaded?: Awaited<ReturnType<typeof resolveDiscoveryReferences>>,
  preloadedWithoutNative?: { id?: string },
) {
  const code = media.referenceMetadata?.code
  const barcodes = candidate.result.normalized.references.filter(
    ({ referenceType }) => referenceType === 'upc' || referenceType === 'ean',
  )
  const observation: CatalogOrigin = {
    ...origin,
    occurrenceKey: JSON.stringify([
      origin.occurrenceKey,
      origin.position,
      media.provider,
      media.referenceType,
      media.externalId,
      null,
    ]),
    relationshipRole: 'preview_album',
    position: ordinal,
    details: {
      ...origin.details,
      ...Object.fromEntries(
        barcodes.map(({ referenceType, externalId }) => [
          referenceType,
          externalId,
        ]),
      ),
      ...(media.spotifyUrl ? { url: media.spotifyUrl } : {}),
    },
  }
  media.provisionalKey = JSON.stringify([
    previewScope,
    albumCandidateNameKey(candidate),
    code,
  ])
  const refs = media.externalId
    ? preloaded?.get(media.externalId)?.references
    : undefined
  const reusedId =
    refs?.size === 1 ? refs.values().next().value : preloadedWithoutNative?.id
  const core = reusedId && discoveryCoreBasis(media, reusedId)
  if (reusedId && core) {
    // A preview can show an existing candidate without accepting its new identity.
    await observeCatalogOccurrence(
      tx,
      { kind: 'album', id: reusedId },
      {
        ...observation,
        details: { ...observation.details, musicbrainzCore: core },
      },
    )
    return reusedId
  }
  return observeCatalogMedia(
    tx,
    media,
    observation,
    undefined,
    preloaded,
    preloadedWithoutNative,
  )
}

/** The legacy API still produces an expiring preview. */
export function observeSpotifySavedAlbumPage(
  database: typeof db,
  page: z.infer<typeof SpotifySavedPageSchema>,
  previewId: string,
) {
  return database.transaction((tx) =>
    observeSavedAlbumReleases(tx, page, {
      operation: 'album-import-preview',
      importId: previewId,
      occurrencePrefix: previewId,
    }),
  )
}

/** Share the album, recording and credit evidence without exposing account-specific saved dates. */
export async function observeSavedAlbumReleases(
  tx: Transaction,
  page: z.infer<typeof SpotifySavedPageSchema>,
  source: {
    operation: string
    occurrencePrefix: string
    importId?: string
    jobId?: string
    responseId?: string
    page?: number
  },
) {
  await lockLibraryTrackWrites(tx)
  const releases = page.items.map(({ album }, index) => ({
    externalId: album.id,
    release: spotifyReleaseObservation(
      album,
      page.offset + index + 1,
      source.jobId ? 'saved_album' : 'preview_album',
    ),
  }))
  const pageNumber = source.page ?? Math.floor(page.offset / 50) + 1
  const ids = await observeSpotifyArtistAlbumPage(
    tx,
    releases.map(({ externalId, release }) => ({
      externalId,
      title: release.title,
      spotifyUrl: `https://open.spotify.com/album/${externalId}`,
      artworkUrl: release.artworkUrl,
      releaseDate: parseOptionalDate(release.date) ?? undefined,
      trackCount: release.trackCount,
      upc: release.upc,
      ean: release.ean,
      details: release.details,
      credits: (release.credits ?? []).flatMap(({ name, externalId }) =>
        externalId ? [{ name, externalId }] : [],
      ),
      primary: false,
      relationshipRole: release.relationship,
      position: release.ordinal,
    })),
    {
      ...source,
      page: pageNumber,
    },
  )
  const entries: SpotifyCatalogEntry[] = []
  for (const { externalId, release } of releases) {
    const id = ids.get(externalId)
    if (!id) continue
    for (const track of release.children ?? []) {
      entries.push({
        recording: {
          media: {
            kind: 'track',
            title: track.title,
            provider: 'spotify',
            referenceType: 'track',
            externalId: track.externalId,
            provisionalKey: JSON.stringify([
              id,
              track.details?.disc ?? null,
              track.ordinal,
              track.title,
            ]),
            durationSec: track.durationSec,
            credits: track.credits,
            albumId: id,
            albumName: release.title,
            playable: false,
          },
          origin: {
            provider: 'spotify',
            operation: source.operation,
            occurrenceKey: JSON.stringify([
              source.occurrencePrefix,
              release.ordinal,
              track.provider,
              track.referenceType,
              track.externalId,
              track.details?.disc,
            ]),
            subjectKind: 'album',
            subjectId: id,
            relationshipRole: track.relationship,
            jobId: source.jobId,
            responseId: source.responseId,
            importId: source.importId,
            page: pageNumber,
            position: track.ordinal,
            details: track.details,
          },
        },
      })
    }
  }
  // A saved-album page can contain thousands of embedded recordings.
  for (let start = 0; start < entries.length; start += 500)
    await observeSpotifyCatalogEntries(
      tx,
      entries.slice(start, start + 500),
      'saved-albums',
    )
  return ids
}
