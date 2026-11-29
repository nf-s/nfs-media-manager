import {
  AlbumImportCandidateSchema,
  albumCandidateKeys,
  albumCandidateNameKey,
} from '@/lib/album-import-candidates'
import type { db } from '@/lib/db'
import type { SpotifySavedPageSchema } from '@/lib/spotify-api'
import { parseOptionalDate } from '@/lib/media-utils'
import { spotifyReleaseObservation } from '@/lib/music-provider-discoveries'
import { observeMusicDiscovery } from './music-provider-observations'
import type { CatalogOrigin } from './catalog-discoveries'
import type { z } from 'zod'
import { observeSpotifyArtistAlbumPage } from './spotify-artist-album-discoveries'
import { lockLibraryTrackWrites } from './album-library-tracks'
import {
  observeSpotifyCatalogEntries,
  type SpotifyCatalogEntry,
} from './spotify-catalog-observation-batch'

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0]

/** Retain permitted media facts from a preview, independent of saved dates and file names. */
export async function observeAlbumImportCandidate(
  tx: Transaction,
  candidate: z.infer<typeof AlbumImportCandidateSchema>,
  origin: CatalogOrigin,
  ordinal: number,
  previewScope: string,
) {
  const { provider, result } = candidate
  const { normalized } = result
  const keys = albumCandidateKeys(candidate)
  const spotifyId = keys
    .find((key) => key.startsWith('spotify:'))
    ?.slice('spotify:'.length)
  const upc = normalized.references.find(
    ({ referenceType }) => referenceType === 'upc',
  )?.externalId
  return observeMusicDiscovery(
    tx,
    {
      kind: 'album',
      provider: spotifyId ? 'spotify' : provider,
      referenceType: spotifyId ? 'spotify' : 'file-album',
      externalId: spotifyId,
      provisionalKey: JSON.stringify([
        previewScope,
        albumCandidateNameKey(candidate),
        upc,
      ]),
      title: normalized.mediaPatch?.title ?? 'Untitled album',
      ordinal,
      relationship: 'preview_album',
      url: spotifyId
        ? `https://open.spotify.com/album/${spotifyId}`
        : undefined,
      credits: normalized.credits
        .filter(({ role }) => role === 'artist')
        .map(({ name }) => ({ name })),
      details: upc ? { upc } : undefined,
    },
    origin,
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
