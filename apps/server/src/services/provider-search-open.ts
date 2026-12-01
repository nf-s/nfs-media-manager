import { eq, sql } from 'drizzle-orm'
import { z } from 'zod'
import type {
  ProviderSearchOpenInput,
  ProviderSearchOpenResult,
} from '@repo/schemas/provider-search'
import { db } from '@/lib/db'
import { ServerError } from '@/lib/error'
import { parseOptionalDate } from '@/lib/media-utils'
import { ProviderResponseStorageError } from '@/lib/provider-response-history'
import { SPOTIFY_CATALOG_SEARCH } from '@/lib/spotify-interactive-search'
import { mediaItem } from '@/schemas/db'
import {
  lockLibraryTrackWrites,
  spotifyAlbumReleaseIds,
} from './album-library-tracks'
import {
  exactCatalogArtistOwners,
  observeNamedArtistIdentities,
} from './catalog-artist-identities'
import {
  newCatalogMediaId,
  observeCatalogMedia,
  observeCatalogOccurrence,
  resolveCatalogMediaId,
  resolveCatalogReferences,
  type CatalogMedia,
  type CatalogOrigin,
} from './catalog-discoveries'
import {
  normalizeSpotifySearch,
  readOwnedSpotifySearch,
} from './provider-search'
import { loadSpotifyAlbumDetails } from './spotify-album-reference'

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0]

type SearchEvidence = {
  title: string
  artworkUrl?: string | null
  releaseDate?: string | null
  trackCount?: number | null
  sourceKind: 'album' | 'artist' | 'track'
  sourceId: string
  position: number
}

function searchEvidence(
  value: unknown,
  { kind, spotifyId }: ProviderSearchOpenInput,
): SearchEvidence | undefined {
  const candidates = normalizeSpotifySearch(value)
  const exact = candidates.find(
    ({ result }) => result.kind === kind && result.id === spotifyId,
  )
  if (exact)
    return {
      ...exact.result,
      sourceKind: kind,
      sourceId: spotifyId,
      position: exact.position + 1,
    }

  for (const { result, parentAlbum, position } of candidates) {
    if (result.kind !== 'album' && result.kind !== 'track') continue
    const source = {
      sourceKind: result.kind,
      sourceId: result.id,
      position: position + 1,
    }
    if (kind === 'album') {
      if (parentAlbum?.id === spotifyId) return { ...parentAlbum, ...source }
      continue
    }
    const credit = [
      ...(result.artistCredits ?? []),
      ...(parentAlbum?.artistCredits ?? []),
    ].find(({ id }) => id === spotifyId)
    if (credit) return { title: credit.name, ...source }
  }
}

const unavailable = () =>
  new ServerError({
    statusCode: 404,
    message:
      'This Spotify result is no longer available. Search again to open it.',
  })

const conflictingIdentity = () =>
  new ServerError({
    statusCode: 409,
    message:
      'This Spotify result does not identify one available catalog item.',
  })

async function openSearchArtist(
  tx: Transaction,
  spotifyId: string,
  name: string,
  origin: CatalogOrigin,
) {
  const [existing, conflict] = await exactCatalogArtistOwners(
    tx,
    'spotify',
    spotifyId,
  )
  if (conflict) throw conflictingIdentity()
  let id = existing
  if (!id) {
    const observed = await observeNamedArtistIdentities(
      tx,
      'spotify',
      new Map([[spotifyId, name]]),
      undefined,
      false,
    )
    id = observed.get(spotifyId)
    const [confirmed, alternate] = await exactCatalogArtistOwners(
      tx,
      'spotify',
      spotifyId,
    )
    if (!id || confirmed !== id || alternate) throw conflictingIdentity()
  }
  await observeCatalogOccurrence(tx, { kind: 'artist', id }, origin)
  return id
}

const AlbumOwnerSchema = z.object({
  id: z.string(),
  visible: z.boolean(),
  confirmed: z.boolean(),
})

async function exactSearchAlbumOwner(
  tx: Transaction,
  media: CatalogMedia,
  spotifyId: string,
) {
  const matches = (
    await resolveCatalogReferences(tx, [media], {
      includeLegacySpotifyAlbumReferences: true,
    })
  ).get(spotifyId)
  if (matches?.blocked.size) throw conflictingIdentity()
  const confirmed = [...(matches?.references ?? [])]
  // Consider every claimed owner before choosing a visible canonical record,
  // including a URL on a separate row that the normal resolver did not use.
  const { rows } = await tx.execute(sql`
    select canonical.id,
      canonical.metadata->>'legacyHidden' is distinct from 'true' as visible,
      bool_or(candidate.id = any(${sql.param(confirmed)}::text[])) as confirmed
    from (
      select album_id as id from (${spotifyAlbumReleaseIds()}) release
      where spotify_id = ${spotifyId}
      union
      select unnest(${sql.param(confirmed)}::text[])
    ) candidate
    left join catalog_media_alias alias on alias.alias_id = candidate.id
    join media_item canonical on canonical.id = coalesce(alias.media_item_id, candidate.id)
    join album on album.media_item_id = canonical.id
    group by canonical.id
    limit 2`)
  const [owner, alternate] = AlbumOwnerSchema.array().parse(rows)
  if (alternate || (owner && (!owner.visible || !owner.confirmed)))
    throw conflictingIdentity()
  return owner?.id
}

async function openSearchAlbum(
  spotifyId: string,
  evidence: SearchEvidence,
  origin: CatalogOrigin,
) {
  const media: CatalogMedia = {
    kind: 'album',
    title: evidence.title,
    provider: 'spotify',
    referenceType: 'spotify',
    externalId: spotifyId,
    spotifyUrl: `https://open.spotify.com/album/${spotifyId}`,
    artworkUrl: evidence.artworkUrl,
    releaseDate: parseOptionalDate(evidence.releaseDate),
    trackCount: evidence.trackCount ?? undefined,
  }
  const id = await db.transaction(async (tx) => {
    await lockLibraryTrackWrites(tx)
    const existing = await exactSearchAlbumOwner(tx, media, spotifyId)
    if (existing) {
      await observeCatalogOccurrence(
        tx,
        { kind: 'album', id: existing },
        origin,
      )
      return existing
    }
    const provisional = newCatalogMediaId(media, origin)
    if (
      (await resolveCatalogMediaId(tx, provisional)) !== provisional ||
      (await tx.$count(mediaItem, eq(mediaItem.id, provisional)))
    )
      throw conflictingIdentity()
    // Native identity has already been checked under the same catalog lock.
    return observeCatalogMedia(tx, media, origin, undefined, new Map())
  })
  try {
    await loadSpotifyAlbumDetails(id, spotifyId)
    return id
  } catch (error) {
    if (
      !(error instanceof ProviderResponseStorageError) &&
      (!(error instanceof ServerError) ||
        ![404, 422, 429, 502].includes(error.response.statusCode))
    )
      throw error
    // A provider refusal can still leave a usable summary. Check the local
    // identity again in case another write changed it during the lookup.
    return db.transaction(async (tx) => {
      await lockLibraryTrackWrites(tx)
      const available = await exactSearchAlbumOwner(tx, media, spotifyId)
      if (!available) throw unavailable()
      return available
    })
  }
}

/** Open one exact result using only the owner's retained search evidence. */
export async function openProviderSearchResult(
  input: ProviderSearchOpenInput,
  userId: string,
): Promise<ProviderSearchOpenResult> {
  const saved = await readOwnedSpotifySearch(userId, input.snapshotId)
  if (!saved) throw unavailable()
  const evidence = searchEvidence(saved.value, input)
  const title = evidence?.title.replaceAll('\u0000', '').trim()
  if (!evidence || !title) throw unavailable()
  const { kind, spotifyId } = input
  const origin: CatalogOrigin = {
    provider: 'spotify',
    operation: SPOTIFY_CATALOG_SEARCH,
    occurrenceKey: JSON.stringify([saved.snapshotId, kind, spotifyId]),
    position: evidence.position,
    snapshotId: saved.snapshotId,
    observedAt: saved.observedAt,
    details: {
      spotifyId,
      title,
      sourceKind: evidence.sourceKind,
      sourceId: evidence.sourceId,
      artworkUrl: evidence.artworkUrl ?? null,
    },
  }
  const id =
    kind === 'album'
      ? await openSearchAlbum(spotifyId, { ...evidence, title }, origin)
      : await db.transaction(async (tx) => {
          await lockLibraryTrackWrites(tx)
          return openSearchArtist(tx, spotifyId, title, origin)
        })
  return { kind, id }
}
