import { and, asc, eq, sql } from 'drizzle-orm'
import {
  legacySpotifyAlbumReference,
  legacySpotifyAlbumUrlId,
} from '@/lib/album-match-identities'
import { db } from '@/lib/db'
import { providerReferenceOverride } from '@/schemas/db'
import { readAlbumMatchRejectionsForItems } from './album-match-rejections'

type LegacyInput = Parameters<typeof legacySpotifyAlbumReference>[0]
type AlbumHintInput = Pick<LegacyInput, 'spotifyUrl' | 'references'> & {
  id: string
}

/** Batch legacy hints for readiness checks without writing new reference rows. */
export async function readAlbumSpotifyUrlHints(
  albums: AlbumHintInput[],
  storedRejections?: ReadonlyMap<string, LegacyInput['rejected']>,
  database: Parameters<typeof readAlbumMatchRejectionsForItems>[0] = db,
) {
  const candidates = albums.filter(({ spotifyUrl, references }) =>
    legacySpotifyAlbumUrlId(spotifyUrl, references),
  )
  const result = new Map<
    string,
    NonNullable<ReturnType<typeof legacySpotifyAlbumReference>>
  >()
  if (!candidates.length) return result
  const ids = candidates.map(({ id }) => id)
  const [overrides, rejections] = await Promise.all([
    database
      .select({
        mediaItemId: providerReferenceOverride.mediaItemId,
        provider: providerReferenceOverride.provider,
        externalId: providerReferenceOverride.externalId,
        referenceType: providerReferenceOverride.referenceType,
      })
      .from(providerReferenceOverride)
      .where(
        and(
          eq(providerReferenceOverride.provider, 'spotify'),
          sql`${providerReferenceOverride.mediaItemId} = any(${sql.param(ids)}::text[])`,
        ),
      )
      .orderBy(
        asc(providerReferenceOverride.createdAt),
        asc(providerReferenceOverride.id),
      ),
    storedRejections ?? readAlbumMatchRejectionsForItems(database, ids),
  ])
  const byAlbum = new Map<string, typeof overrides>()
  for (const row of overrides) {
    const existing = byAlbum.get(row.mediaItemId)
    if (existing) existing.push(row)
    else byAlbum.set(row.mediaItemId, [row])
  }
  for (const input of candidates) {
    const reference = legacySpotifyAlbumReference({
      ...input,
      overrides: byAlbum.get(input.id) ?? [],
      rejected: rejections.get(input.id) ?? [],
    })
    if (reference) result.set(input.id, reference)
  }
  return result
}
