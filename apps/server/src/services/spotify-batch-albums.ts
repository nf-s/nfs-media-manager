import {
  albumLookupAddress,
  isAcceptedAlbumReference,
  isSpotifyAlbumIdentification,
  spotifyAlbumId,
  spotifyAlbumReferenceTypes,
} from '@repo/schemas/provider-identification'
import {
  confirmedSpotifyAlbumId,
  createAlbumMatchRejectionPredicate,
  effectiveReferenceOverrides,
} from '@/lib/album-match-identities'
import { db } from '@/lib/db'
import { readAlbumMatchRejectionsForItems } from './album-match-rejections'

function batchAlbumId(input: Parameters<typeof confirmedSpotifyAlbumId>[0]) {
  // Leave overlapping manual choices from other sources to the worker.
  if (input.overrides.some((ref) => ref.provider !== 'spotify')) return
  const id = confirmedSpotifyAlbumId(input)
  if (!id) return

  const rejects = createAlbumMatchRejectionPredicate('spotify', input.rejected)
  const { active } = effectiveReferenceOverrides(input.overrides, rejects)
  // The plugin prefers a manual choice. Otherwise a pinned Core address can
  // displace a display URL or supplement an ID supplied by another provider.
  const direct = active.length
    ? active
    : input.references.filter(
        (ref) => isAcceptedAlbumReference(ref) && !rejects(ref),
      )
  const addresses = direct.filter(isSpotifyAlbumIdentification)
  if (
    !addresses.some((ref) => ref.provider === 'spotify') ||
    addresses.some((ref) => spotifyAlbumId(ref.externalId) !== id)
  )
    return

  // Stored Core edition links can add another address even with a native ID.
  if (
    !active.length &&
    input.references.some((ref) => {
      const hint = albumLookupAddress('spotify', ref)
      return hint && hint.externalId !== id
    })
  )
    return
  return id
}

/** Only prefetch editions the queued album scrape can read directly. */
export async function spotifyBatchAlbumTargets(
  jobs: readonly { id: string; mediaItemId: string }[],
): Promise<Map<string, string>> {
  const targets = new Map<string, string>()
  if (!jobs.length) return targets
  const ids = [...new Set(jobs.map((job) => job.mediaItemId))]
  const albums = await db.query.mediaItem.findMany({
    columns: { id: true },
    where: (table, { and, eq, inArray }) =>
      and(eq(table.mediaType, 'album'), inArray(table.id, ids)),
    with: {
      album: { columns: { spotifyUrl: true } },
      providerReferences: {
        columns: {
          provider: true,
          referenceType: true,
          externalId: true,
          metadata: true,
        },
        where: (table, { inArray }) =>
          inArray(table.referenceType, [
            ...spotifyAlbumReferenceTypes,
            'spotify-album',
          ]),
      },
      referenceOverrides: {
        columns: { provider: true, referenceType: true, externalId: true },
        where: (table, { and, eq, inArray, or }) =>
          or(
            eq(table.referenceType, 'spotify'),
            and(
              inArray(table.provider, ['spotify', 'imdb', 'tmdb']),
              inArray(table.referenceType, spotifyAlbumReferenceTypes),
            ),
          ),
        orderBy: (table, { asc }) => [asc(table.createdAt), asc(table.id)],
      },
    },
  })
  const rejections = await readAlbumMatchRejectionsForItems(db, ids)
  const byItem = new Map(
    albums.map((item) => [
      item.id,
      batchAlbumId({
        spotifyUrl: item.album?.spotifyUrl ?? null,
        references: item.providerReferences,
        overrides: item.referenceOverrides,
        rejected: rejections.get(item.id) ?? [],
      }),
    ]),
  )
  for (const job of jobs) {
    const id = byItem.get(job.mediaItemId)
    if (id) targets.set(job.id, id)
  }
  return targets
}
