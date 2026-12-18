import { and, desc, eq, inArray, or } from 'drizzle-orm'
import { z } from 'zod'
import {
  SoundchartsPlatformSchema,
  SoundchartsPlaylistMetadataSchema,
  type SoundchartsPlaylistMetadata,
} from '@repo/schemas/soundcharts'
import { db } from '@/lib/db'
import { createStableId } from '@/lib/media-utils'
import { SpotifyIdSchema } from '@/lib/spotify-api'
import { parseSoundchartsPlaylistEvidence } from '@/plugins/builtin/soundcharts'
import { catalogObservation, playlist, providerResponse } from '@/schemas/db'
import {
  observeCatalogOccurrence,
  observeCatalogOccurrences,
  type CatalogOccurrence,
  type CatalogOrigin,
} from './catalog-discoveries'
import { playlistGroupKey, playlistUrl } from './spotify-playlist-state'

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0]
type Reader = Pick<typeof db, 'select'>
type PlaylistRow = typeof playlist.$inferSelect

export const soundchartsProvider = 'soundcharts'
export const soundchartsProviderId = z
  .guid()
  .transform((id) => id.toLowerCase())
const sourceOperation = 'soundcharts-playlist-source'
const sourceSubject = 'soundcharts-playlist'

export const soundchartsSourceSchema = SoundchartsPlaylistMetadataSchema.extend(
  {
    providerPlaylistId: soundchartsProviderId,
    platform: SoundchartsPlatformSchema,
    platformPlaylistId: z.string().nullable(),
    storefront: z.string().nullable(),
    name: z.string().min(1),
    curator: z.string().nullable(),
    artworkUrl: z.string().url().nullable(),
    sourceUrl: z.string().url().nullable(),
  },
)
export type SoundchartsSource = z.infer<typeof soundchartsSourceSchema>

export function soundchartsMetadata(
  preferred: SoundchartsPlaylistMetadata,
  other?: SoundchartsPlaylistMetadata,
) {
  return {
    curator: preferred.curator ?? other?.curator ?? null,
    description: preferred.description ?? other?.description ?? null,
    genres: preferred.genres ?? other?.genres ?? null,
    subscriberCount:
      preferred.subscriberCount ?? other?.subscriberCount ?? null,
    trackCount: preferred.trackCount ?? other?.trackCount ?? null,
    playlistType: preferred.playlistType ?? other?.playlistType ?? null,
    countryCode: preferred.countryCode ?? other?.countryCode ?? null,
    lastCrawledAt: preferred.lastCrawledAt ?? other?.lastCrawledAt ?? null,
  }
}

export async function readSoundchartsPlaylistEvidence(
  reader: Reader,
  responseId: string,
) {
  const [row] = await reader
    .select({ body: providerResponse.body })
    .from(providerResponse)
    .where(
      and(
        eq(providerResponse.id, responseId),
        eq(providerResponse.provider, soundchartsProvider),
        eq(providerResponse.bodyState, 'captured'),
      ),
    )
  if (row?.body.state !== 'captured') return []
  let body: unknown
  try {
    body = JSON.parse(row.body.text)
  } catch {
    return []
  }
  return parseSoundchartsPlaylistEvidence(body)
}

function identityKey(source: SoundchartsSource) {
  return JSON.stringify([
    source.platform,
    source.storefront,
    source.providerPlaylistId,
  ])
}

function nativePlaylist(source: SoundchartsSource) {
  if (source.platform === 'spotify')
    return SpotifyIdSchema.safeParse(source.platformPlaylistId).data ?? null
  return source.storefront &&
    source.platformPlaylistId &&
    /^pl\.[A-Za-z0-9.-]+$/.test(source.platformPlaylistId)
    ? `${source.storefront}:${source.platformPlaylistId}`
    : null
}

export async function resolvePlaylistIdentity(reader: Reader, address: string) {
  const identity = {
    id: playlist.id,
    source: playlist.source,
    syncSchedule: playlist.syncSchedule,
    syncUserId: playlist.syncUserId,
    spotifyId: playlist.spotifyId,
    externalId: playlist.catalogExternalId,
    provider: playlist.catalogProvider,
  }
  const [existing] = await reader
    .select(identity)
    .from(playlist)
    .where(and(eq(playlist.kind, 'playlist'), eq(playlist.id, address)))
  if (existing) return existing
  const [redirect] = await reader
    .select(identity)
    .from(catalogObservation)
    .innerJoin(playlist, eq(playlist.id, catalogObservation.targetId))
    .where(
      and(
        eq(catalogObservation.targetKind, 'playlist'),
        eq(catalogObservation.subjectKind, 'playlist'),
        eq(catalogObservation.subjectId, address),
        eq(catalogObservation.operation, 'playlist-identity'),
      ),
    )
    .orderBy(desc(catalogObservation.observedAt), desc(catalogObservation.id))
    .limit(1)
  return redirect ?? null
}

export async function resolvePlaylistAddress(reader: Reader, address: string) {
  return (await resolvePlaylistIdentity(reader, address))?.id ?? null
}

export async function readSoundchartsSource(
  reader: Reader,
  playlistId: string,
) {
  const [row] = await reader
    .select({
      details: catalogObservation.details,
      jobId: catalogObservation.jobId,
      responseId: catalogObservation.responseId,
      observedAt: catalogObservation.observedAt,
    })
    .from(catalogObservation)
    .where(
      and(
        eq(catalogObservation.targetKind, 'playlist'),
        eq(catalogObservation.targetId, playlistId),
        eq(catalogObservation.provider, soundchartsProvider),
        eq(catalogObservation.operation, sourceOperation),
      ),
    )
    .orderBy(desc(catalogObservation.observedAt), desc(catalogObservation.id))
    .limit(1)
  if (!row) return null
  const source = soundchartsSourceSchema.parse(row.details)
  const evidence =
    source.subscriberCount === undefined && row.responseId
      ? await readSoundchartsPlaylistEvidence(reader, row.responseId)
      : []
  const saved = evidence.find(
    (item) =>
      item.providerPlaylistId === source.providerPlaylistId &&
      item.platform === source.platform,
  )
  return {
    ...source,
    ...soundchartsMetadata(source, saved?.metadata),
    observedAt: row.observedAt,
    ...(row.jobId &&
      row.responseId && {
        metadataReceipt: {
          observedAt: row.observedAt.toISOString(),
          jobId: row.jobId,
          responseId: row.responseId,
        },
      }),
  }
}

async function redirectSoundchartsPlaylist(
  tx: Transaction,
  from: PlaylistRow,
  to: PlaylistRow,
  origin: CatalogOrigin,
) {
  // A provisional address has no import. Keep source evidence and existing links at the verified address.
  await tx
    .update(catalogObservation)
    .set({ targetId: to.id })
    .where(
      and(
        eq(catalogObservation.targetKind, 'playlist'),
        eq(catalogObservation.targetId, from.id),
      ),
    )
  await tx
    .update(catalogObservation)
    .set({ subjectId: to.id })
    .where(
      and(
        eq(catalogObservation.subjectKind, 'playlist'),
        eq(catalogObservation.subjectId, from.id),
      ),
    )
  await observeCatalogOccurrence(
    tx,
    { kind: 'playlist', id: to.id },
    {
      ...origin,
      operation: 'playlist-identity',
      subjectKind: 'playlist',
      subjectId: from.id,
      occurrenceKey: from.id,
    },
  )
  await tx.delete(playlist).where(eq(playlist.id, from.id))
}

/** Reuse a verified native playlist, independent of how many Soundcharts searches find it. */
export async function observeSoundchartsPlaylists(
  tx: Transaction,
  sources: SoundchartsSource[],
  origin: CatalogOrigin,
) {
  if (!sources.length) return []
  const sourceIds = [...new Set(sources.map(identityKey))]
  const nativeIds = [
    ...new Set(sources.flatMap((source) => nativePlaylist(source) ?? [])),
  ]
  const rows = nativeIds.length
    ? await tx
        .select()
        .from(playlist)
        .where(
          and(
            eq(playlist.kind, 'playlist'),
            or(
              inArray(playlist.spotifyId, nativeIds),
              and(
                inArray(playlist.catalogProvider, ['spotify', 'apple-music']),
                inArray(playlist.catalogExternalId, nativeIds),
              ),
            ),
          ),
        )
    : []
  const observed = await tx
    .select({ identity: catalogObservation.subjectId, playlist })
    .from(catalogObservation)
    .innerJoin(playlist, eq(playlist.id, catalogObservation.targetId))
    .where(
      and(
        eq(catalogObservation.targetKind, 'playlist'),
        eq(catalogObservation.subjectKind, sourceSubject),
        eq(catalogObservation.provider, soundchartsProvider),
        eq(catalogObservation.operation, sourceOperation),
        inArray(catalogObservation.subjectId, sourceIds),
      ),
    )
    .orderBy(catalogObservation.observedAt, catalogObservation.id)
  const byUuid = new Map(
    observed.map(({ identity, playlist: row }) => [identity, row]),
  )
  const byNative = new Map(
    rows.map((row) => [row.spotifyId ?? row.catalogExternalId, row]),
  )
  const results: { playlistId: string; source: SoundchartsSource }[] = []
  const observations: CatalogOccurrence[] = []
  const redirects = new Map<string, string>()

  for (const source of sources) {
    const identity = identityKey(source)
    const nativeId = nativePlaylist(source)
    const knownUuid = byUuid.get(identity)
    const knownNative = nativeId ? byNative.get(nativeId) : undefined
    const provisional =
      knownUuid?.catalogProvider === soundchartsProvider ? knownUuid : undefined
    // Once an upstream UUID is mapped, contradictory native IDs are kept in raw evidence only.
    const conflicting =
      knownUuid &&
      !provisional &&
      nativeId &&
      [knownUuid.spotifyId, knownUuid.catalogExternalId].every(
        (id) => id !== nativeId,
      )
    const mappedSource = conflicting
      ? { ...source, platformPlaylistId: null, sourceUrl: null }
      : source
    let row = conflicting ? knownUuid : (knownNative ?? knownUuid)
    if (provisional && knownNative && knownNative.id !== provisional.id) {
      if (!provisional.addedToLibrary && !provisional.source) {
        await redirectSoundchartsPlaylist(tx, provisional, knownNative, origin)
        redirects.set(provisional.id, knownNative.id)
        for (const [key, value] of byUuid) {
          if (value.id === provisional.id) byUuid.set(key, knownNative)
        }
      }
      row = knownNative
    }
    const nativeFields = {
      catalogProvider: nativeId ? source.platform : soundchartsProvider,
      catalogExternalId: nativeId ?? identity,
      spotifyId: nativeId && source.platform === 'spotify' ? nativeId : null,
      spotifyUrl:
        nativeId && source.platform === 'spotify'
          ? playlistUrl(nativeId)
          : null,
    }
    if (!row) {
      const id =
        nativeId && source.platform === 'spotify'
          ? createStableId('playlist', playlistGroupKey(nativeId))
          : createStableId(
              'playlist',
              JSON.stringify([source.platform, nativeId ?? identity]),
            )
      const [inserted] = await tx
        .insert(playlist)
        .values({
          id,
          kind: 'playlist',
          name: source.name,
          ownerName: source.curator,
          artworkUrl: source.artworkUrl,
          spotifyEditable: false,
          ...nativeFields,
        })
        .returning()
      row = inserted
    } else if (nativeId && row.catalogProvider === soundchartsProvider) {
      const [updated] = await tx
        .update(playlist)
        .set(nativeFields)
        .where(eq(playlist.id, row.id))
        .returning()
      row = updated
    }
    if (!row) throw new Error('Could not retain the playlist identity.')
    byUuid.set(identity, row)
    const verifiedNative =
      row.spotifyId ??
      (row.catalogProvider !== soundchartsProvider
        ? row.catalogExternalId
        : null)
    if (verifiedNative) byNative.set(verifiedNative, row)
    observations.push({
      target: { kind: 'playlist', id: row.id },
      origin: {
        ...origin,
        operation: sourceOperation,
        occurrenceKey: identity,
        subjectKind: sourceSubject,
        subjectId: identity,
        details: { ...mappedSource, ...soundchartsMetadata(mappedSource) },
      },
    })
    results.push({ playlistId: row.id, source: mappedSource })
  }
  await observeCatalogOccurrences(
    tx,
    observations.map(({ target, origin }) => ({
      target: { ...target, id: redirects.get(target.id) ?? target.id },
      origin,
    })),
  )
  return results.map(({ playlistId, source }) => ({
    playlistId: redirects.get(playlistId) ?? playlistId,
    source,
  }))
}
