import { spotifyAlbumIdSql } from '@/lib/spotify-album-id-sql'
import { availableSpotifyClaim } from './spotify-release-claims'
import { nanoid } from 'nanoid'
import { and, eq, gt, inArray, or, sql } from 'drizzle-orm'
import { z } from 'zod'
import { FileImportFormatSchema } from '@repo/schemas/imports'
import { SpotifySavedAlbumSelectionSchema } from '@repo/schemas/spotify'
import { JsonValueSchema } from '@repo/media-plugin-sdk'
import {
  AlbumCsvPreviewInputSchema,
  AlbumImportPreviewSchema,
  ConfirmAlbumImportSchema,
  type AlbumImportPreview,
} from '@repo/schemas/album-imports'
import { db } from '@/lib/db'
import { env } from '@/env'
import { ServerError } from '@/lib/error'
import {
  createStableId,
  parseOptionalDate,
  slugifyParts,
} from '@/lib/media-utils'
import {
  AlbumImportCandidateSchema,
  albumCandidateArtists,
  albumCandidateKeys,
  albumCandidateNameKey,
  albumImportId,
  albumNameKey,
  albumReleaseImportId,
  albumReferenceKey,
  collectAlbumCsv,
  type AlbumImportCandidate,
} from '@/lib/album-import-candidates'
import {
  album,
  artist,
  filmImportPreview,
  mediaCredit,
  mediaItem,
  providerReference,
} from '@/schemas/db'
import { applyProviderResultInTransaction } from './provider-state'
import {
  albumImportDiscovery,
  observeAlbumImportCandidate,
} from './album-import-observations'
import {
  listStoredSpotifySavedAlbums,
  promoteStoredSpotifySavedAlbum,
} from './spotify-saved-album-store'
import { lockLibraryTrackWrites } from './album-library-tracks'
import {
  catalogReferenceValues,
  observeResolvedCatalogBatch,
  promoteCatalogMediaInTransaction,
  resolveDiscoveryReferences,
} from './catalog-discoveries'
import {
  discoveryCoreBlocked,
  discoveryCoreBasis,
  markCoreSpotifyProjections,
  recordDiscoveryCoreMatch,
  resolveCoreDiscoveries,
} from './catalog-core-discoveries'
import {
  countEnrichmentJobs,
  queueMediaEnrichment,
  requireEnrichmentConfirmation,
  validateMediaProviders,
} from './film-enrichment'
import {
  startManagedImport,
  startQueuedImport,
  type ImportTransaction,
} from './imports'

const StoredCandidateSchema = AlbumImportCandidateSchema.extend({
  action: z.enum(['new', 'unchanged']),
  catalogMediaItemId: z.string().optional(),
  catalogCoreInferred: z.boolean().optional(),
})
const SelectedSavedAlbumSchema = z.object({
  spotifyId: z.string().min(1),
  title: z.string(),
  action: z.enum(['new', 'unchanged']),
})
const ImportRecordSchema = z.union([
  SelectedSavedAlbumSchema,
  StoredCandidateSchema,
])
const StoredPreviewSchema = z
  .object({
    mediaType: z.literal('album'),
    records: z.array(ImportRecordSchema),
  })
  .strict()

export const albumImportFormats: z.infer<typeof FileImportFormatSchema>[] = [
  {
    id: 'album-csv',
    label: 'Albums (title, artist; optional spotify, upc, date)',
    kind: 'csv',
  },
  {
    id: 'upc-csv',
    label: 'UPC albums (title, artist, upc; optional date)',
    kind: 'csv',
  },
]

/**
 * The library albums each candidate could be: those holding one of its
 * references, and those with its title and artists.
 */
async function findAlbumCandidates(
  candidates: AlbumImportCandidate[],
  database: Pick<typeof db, 'select'>,
  includeOutside = false,
) {
  const byReference = new Map<string, Set<string>>()
  const byName = new Map<string, Set<string>>()
  const add = (map: Map<string, Set<string>>, key: string, id: string) => {
    const ids = map.get(key) ?? new Set<string>()
    ids.add(id)
    map.set(key, ids)
  }
  const referenceKeys = [...new Set(candidates.flatMap(albumCandidateKeys))]
  for (let offset = 0; offset < referenceKeys.length; offset += 500) {
    const keys = referenceKeys.slice(offset, offset + 500)
    const rows = await database
      .select({
        id: providerReference.mediaItemId,
        provider: providerReference.provider,
        type: providerReference.referenceType,
        externalId: providerReference.externalId,
      })
      .from(providerReference)
      .innerJoin(mediaItem, eq(mediaItem.id, providerReference.mediaItemId))
      .where(
        and(
          eq(mediaItem.mediaType, 'album'),
          sql`${mediaItem.metadata}->>'legacyHidden' is distinct from 'true'`,
          includeOutside
            ? or(
                eq(mediaItem.inLibrary, true),
                eq(providerReference.referenceType, 'spotify'),
                and(
                  eq(providerReference.provider, 'spotify'),
                  inArray(providerReference.referenceType, [
                    'album',
                    'spotify_album',
                  ]),
                ),
              )
            : eq(mediaItem.inLibrary, true),
          sql`${providerReference.metadata}->>'rejected' is distinct from 'true'`,
          sql`${providerReference.metadata}->>'verified' is distinct from 'false'`,
          sql`${providerReference.metadata}->>'superseded' is distinct from 'true'`,
          sql`(${providerReference.referenceType} in ('upc','ean') or ${availableSpotifyClaim(providerReference.mediaItemId, spotifyAlbumIdSql(providerReference.externalId))})`,
          sql`(
        case when ${providerReference.referenceType} = 'spotify' or (${providerReference.provider} = 'spotify' and ${providerReference.referenceType} in ('album','spotify_album')) then 'spotify:' ||
          ${spotifyAlbumIdSql(providerReference.externalId)}
        when ${providerReference.referenceType} in ('upc', 'ean') then 'barcode:' || lpad(${providerReference.externalId}, 14, '0') end
      ) in (${sql.join(
        keys.map((key) => sql`${key}`),
        sql`, `,
      )})`,
        ),
      )
    for (const row of rows) {
      const key = albumReferenceKey(row.provider, row.type, row.externalId)
      if (key) add(byReference, key, row.id)
    }
  }
  const titles = [
    ...new Set(
      candidates.map((record) =>
        albumNameKey(record.result.normalized.mediaPatch?.title ?? ''),
      ),
    ),
  ]
  for (let offset = 0; offset < titles.length; offset += 500) {
    const rows = await database
      .select({ id: mediaItem.id, title: mediaItem.title, artist: artist.name })
      .from(mediaItem)
      .innerJoin(mediaCredit, eq(mediaCredit.mediaItemId, mediaItem.id))
      .innerJoin(artist, eq(artist.id, mediaCredit.artistId))
      .where(
        and(
          eq(mediaItem.mediaType, 'album'),
          eq(mediaItem.inLibrary, true),
          eq(mediaCredit.role, 'artist'),
          inArray(
            sql`lower(regexp_replace(trim(${mediaItem.title}), '[[:space:]]+', ' ', 'g'))`,
            titles.slice(offset, offset + 500),
          ),
        ),
      )
    const grouped = new Map<string, { title: string; artists: string[] }>()
    for (const row of rows) {
      const group = grouped.get(row.id) ?? { title: row.title, artists: [] }
      group.artists.push(albumNameKey(row.artist))
      grouped.set(row.id, group)
    }
    for (const [id, group] of grouped)
      add(
        byName,
        JSON.stringify([
          albumNameKey(group.title),
          [...new Set(group.artists)].sort(),
        ]),
        id,
      )
  }
  return candidates.map((candidate) => ({
    identified: [
      ...new Set(
        albumCandidateKeys(candidate).flatMap((key) => [
          ...(byReference.get(key) ?? []),
        ]),
      ),
    ],
    named: [...(byName.get(albumCandidateNameKey(candidate)) ?? [])],
  }))
}

function albumMatch(ids: string[]) {
  return {
    id: ids[0] ?? null,
    error:
      ids.length > 1
        ? 'Ambiguous album identity; resolve duplicates before importing'
        : null,
  }
}

export async function matchAlbumCandidates(
  candidates: AlbumImportCandidate[],
  database: Pick<typeof db, 'select'> = db,
) {
  return (await findAlbumCandidates(candidates, database)).map((found) =>
    albumMatch(found.identified.length ? found.identified : found.named),
  )
}

/**
 * Matches a release chosen by its Spotify album. A reference decides. An
 * album with its title and artists is the same album only while it has no
 * Spotify album of its own: a single in the library does not stand in for the
 * EP of that name, which is added beside it.
 */
async function matchAlbumRelease(
  named: string[],
  database: Pick<typeof db, 'select'>,
) {
  if (!named.length) return { ...albumMatch([]), besideRelease: false }
  const releases = new Set(
    (
      await database
        .select({ id: mediaItem.id })
        .from(mediaItem)
        .where(
          and(
            inArray(mediaItem.id, named),
            sql`(exists (select 1 from provider_reference r where r.media_item_id = ${mediaItem.id}
              and (r.reference_type = 'spotify' or (r.provider = 'spotify' and r.reference_type = 'album')))
              or exists (select 1 from album a where a.media_item_id = ${mediaItem.id}
                and ${spotifyAlbumIdSql(sql`a.spotify_url`)} is not null)
              or exists (select 1 from musicbrainz_core_match core where core.media_item_id = ${mediaItem.id}
                and core.status = 'dismissed'))`,
          ),
        )
    ).map((row) => row.id),
  )
  return {
    ...albumMatch(named.filter((id) => !releases.has(id))),
    besideRelease: releases.size > 0,
  }
}

export async function prepareAlbumCandidates(
  collected: {
    records: AlbumImportCandidate[]
    skipped: number
    warnings: string[]
  },
  userId: string,
  options: {
    kind: 'csv' | 'spotify'
    source: string
    previewId?: string
    catalogIds?: ReadonlyMap<string, string>
    discovery?: AlbumImportPreview['discovery']
  },
) {
  if (collected.records.length >= 10000)
    throw new ServerError({
      statusCode: 422,
      message: 'Preview exceeds 9,999 albums',
    })
  const matches = await findAlbumCandidates(collected.records, db)
  const id = options.previewId ?? nanoid()
  const previewScope = createStableId(
    'album-preview',
    JSON.stringify([
      options.kind,
      collected.records.map((record) => [
        albumCandidateNameKey(record),
        albumCandidateKeys(record),
      ]),
    ]),
  )
  const records: z.infer<typeof StoredCandidateSchema>[] = []
  const catalogIds = new Map<number, string>()
  const corroboratedIds = new Map<number, string>()
  const corroboratedMembers = new Set<string>()
  if (options.kind === 'csv')
    for (let start = 0; start < collected.records.length; start += 100) {
      await db.transaction(async (tx) => {
        await lockLibraryTrackWrites(tx)
        const batch = collected.records
          .slice(start, start + 100)
          .map((record) => ({ record, media: albumImportDiscovery(record) }))
        const native = await resolveDiscoveryReferences(
          tx,
          batch.flatMap(({ media }) => (media.externalId ? [media] : [])),
        )
        const withoutNative = await resolveCoreDiscoveries(
          tx,
          batch.flatMap(({ media }) => (media.externalId ? [] : [media])),
        )
        const reused = new Set<string>()
        const observations: Parameters<typeof observeResolvedCatalogBatch>[1] =
          []
        for (const [index, { record, media }] of batch.entries()) {
          const catalogId = await observeAlbumImportCandidate(
            tx,
            record,
            {
              provider: record.provider,
              operation: 'album-import-preview',
              occurrenceKey: id,
              importId: id,
            },
            record.sourcePosition ?? start + index + 1,
            previewScope,
            observations,
            media,
            native,
            withoutNative.get(media)?.id,
          )
          catalogIds.set(start + index, catalogId)
          if (discoveryCoreBasis(media, catalogId)) {
            corroboratedIds.set(start + index, catalogId)
            reused.add(catalogId)
          }
        }
        await observeResolvedCatalogBatch(tx, observations)
        if (reused.size) {
          const members = await tx
            .select({ id: mediaItem.id })
            .from(mediaItem)
            .where(
              and(
                inArray(mediaItem.id, [...reused]),
                eq(mediaItem.inLibrary, true),
              ),
            )
          for (const { id } of members) corroboratedMembers.add(id)
        }
      })
    }
  const seen = new Set<string>()
  const warnings = [...collected.warnings]
  let skipped = collected.skipped
  let existing = 0
  for (const [index, record] of collected.records.entries()) {
    const found = matches[index]
    const corroboratedId = corroboratedIds.get(index)
    const match = albumMatch(
      found?.identified.length
        ? found.identified
        : corroboratedId
          ? [corroboratedId]
          : (found?.named ?? []),
    )
    const keys = [
      ...albumCandidateKeys(record),
      `name:${albumCandidateNameKey(record)}`,
    ]
    if (match?.id) keys.push(`id:${match.id}`)
    if (match?.error || keys.some((key) => seen.has(key))) {
      skipped++
      if (warnings.length < 20)
        warnings.push(
          `${record.result.normalized.mediaPatch?.title ?? 'Album'}: ${match?.error ?? 'duplicate row'}`,
        )
      continue
    }
    keys.forEach((key) => seen.add(key))
    const member = Boolean(
      match.id &&
      (match.id !== corroboratedId || corroboratedMembers.has(match.id)),
    )
    if (member) existing++
    const spotifyId = albumCandidateKeys(record)
      .find((key) => key.startsWith('spotify:'))
      ?.slice('spotify:'.length)
    records.push({
      ...record,
      action: member ? 'unchanged' : 'new',
      catalogMediaItemId:
        catalogIds.get(index) ??
        (spotifyId ? options.catalogIds?.get(spotifyId) : undefined),
      catalogCoreInferred: corroboratedIds.has(index) || undefined,
    })
  }
  const expiresAt = new Date(Date.now() + 3600000)
  await db.insert(filmImportPreview).values({
    id,
    requestedByUserId: userId,
    kind: options.kind === 'csv' ? 'album-csv' : 'spotify-saved',
    source: options.source,
    records: JsonValueSchema.parse(
      JSON.parse(JSON.stringify({ mediaType: 'album', records })),
    ),
    expiresAt,
  })
  return AlbumImportPreviewSchema.parse({
    id,
    kind: options.kind,
    source: options.source,
    expiresAt: expiresAt.toISOString(),
    existing,
    skipped,
    warnings,
    discovery: options.discovery,
    items: records.map((record, row) => ({
      row,
      title: record.result.normalized.mediaPatch?.title ?? 'Untitled',
      catalogMediaItemId: record.catalogMediaItemId,
      dateAdded: record.result.normalized.albumPatch?.dateAdded ?? null,
      artists: albumCandidateArtists(record),
      identifiers: record.result.normalized.references.map(
        (ref) => `${ref.referenceType}: ${ref.externalId}`,
      ),
      action: record.action,
      needsIdentification: albumCandidateKeys(record).length === 0,
    })),
  })
}

export async function prepareAlbumCsv(
  input: z.infer<typeof AlbumCsvPreviewInputSchema>,
  userId: string,
) {
  const options = AlbumCsvPreviewInputSchema.parse(input)
  return prepareAlbumCandidates(collectAlbumCsv(options), userId, {
    kind: 'csv',
    source: options.fileName,
  })
}

export async function lockAlbumImportWrites(tx: ImportTransaction) {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtext('album-file-import'))`,
  )
}

export async function commitAlbumImportRecord(
  candidate: z.infer<typeof StoredCandidateSchema>,
  transaction?: ImportTransaction,
  options: {
    snapshotSource?: 'manual-add'
    ownerId?: string
    /** The candidate is one Spotify release the owner chose. */
    exactRelease?: boolean
  } = {},
): Promise<{ id: string; created: boolean; metadataJobId?: string }> {
  const commit = async (
    tx: ImportTransaction,
  ): Promise<{ id: string; created: boolean; metadataJobId?: string }> => {
    await lockAlbumImportWrites(tx)
    await lockLibraryTrackWrites(tx)
    const [found] = await findAlbumCandidates([candidate], tx, true)
    const identified = found?.identified ?? []
    const named = found?.named ?? []
    const media = albumImportDiscovery(candidate)
    const corroborated = identified.length
      ? undefined
      : (await resolveCoreDiscoveries(tx, [media])).get(media)
    if (
      candidate.catalogCoreInferred &&
      !identified.length &&
      corroborated?.id !== candidate.catalogMediaItemId
    )
      throw new Error(
        'Album match changed since preview; preview again before importing',
      )
    const match =
      identified.length || corroborated
        ? {
            ...albumMatch(corroborated ? [corroborated.id] : identified),
            besideRelease: false,
          }
        : options.exactRelease
          ? discoveryCoreBlocked(media)
            ? { ...albumMatch([]), besideRelease: true }
            : await matchAlbumRelease(named, tx)
          : { ...albumMatch(named), besideRelease: false }
    if (match.error) throw new Error(match.error)
    const existingId = match.id ?? candidate.catalogMediaItemId
    if (existingId) {
      const previous = await tx.query.mediaItem.findFirst({
        where: and(
          eq(mediaItem.id, existingId),
          sql`${mediaItem.metadata}->>'legacyHidden' is distinct from 'true'`,
        ),
        columns: { inLibrary: true },
      })
      if (previous?.inLibrary) {
        if (corroborated) {
          await recordDiscoveryCoreMatch(tx, media, existingId)
          const reference = catalogReferenceValues(existingId, media)
          if (reference)
            await tx
              .insert(providerReference)
              .values(reference)
              .onConflictDoNothing()
        }
        return { id: existingId, created: false }
      }
      if (previous && candidate.action === 'new') {
        const inferredSpotify =
          corroborated && media.provider === 'spotify'
            ? media.externalId
            : undefined
        if (inferredSpotify)
          await markCoreSpotifyProjections(tx, [
            { kind: 'album', id: existingId, externalId: inferredSpotify },
          ])
        const added = await promoteCatalogMediaInTransaction(
          tx,
          existingId,
          options.ownerId,
          options.exactRelease,
        )
        await applyProviderResultInTransaction(
          {
            mediaItemId: existingId,
            mediaType: 'album',
            provider: candidate.provider,
            source: options.snapshotSource ?? 'file-import',
            payload: {
              source: candidate.source,
              data: candidate.result.payload,
            },
            normalized: inferredSpotify
              ? {
                  ...candidate.result.normalized,
                  references: candidate.result.normalized.references.map(
                    (reference) =>
                      reference.externalId === inferredSpotify &&
                      ['album', 'spotify', 'spotify_album'].includes(
                        reference.referenceType,
                      )
                        ? {
                            ...reference,
                            metadata: {
                              ...reference.metadata,
                              inferredByCore: true,
                            },
                          }
                        : reference,
                  ),
                }
              : candidate.result.normalized,
          },
          tx,
        )
        await recordDiscoveryCoreMatch(tx, media, existingId)
        return {
          id: existingId,
          created: added.created,
          ...(added.metadataJobId && { metadataJobId: added.metadataJobId }),
        }
      }
    }
    if (candidate.action !== 'new')
      throw new Error(
        'Album disappeared since preview; preview again before creating it',
      )
    const id = match.besideRelease
      ? albumReleaseImportId(candidate)
      : albumImportId(candidate)
    const patch = candidate.result.normalized.mediaPatch
    const title = patch?.title ?? 'Untitled'
    const [created] = await tx
      .insert(mediaItem)
      .values({
        id,
        mediaType: 'album',
        title,
        slug: slugifyParts(title, id),
        artworkUrl: patch?.artworkUrl,
        releaseDate: parseOptionalDate(patch?.releaseDate),
        sourceLabel: patch?.sourceLabel,
        inLibrary: !options.exactRelease,
      })
      .onConflictDoNothing()
      .returning({ id: mediaItem.id })
    if (!created) return { id, created: false }
    await tx.insert(album).values({
      mediaItemId: id,
      dateAdded:
        parseOptionalDate(candidate.result.normalized.albumPatch?.dateAdded) ??
        new Date(),
    })
    const admission = options.exactRelease
      ? await promoteCatalogMediaInTransaction(tx, id, options.ownerId, true)
      : undefined
    await applyProviderResultInTransaction(
      {
        mediaItemId: id,
        mediaType: 'album',
        provider: candidate.provider,
        source: options.snapshotSource ?? 'file-import',
        payload: { source: candidate.source, data: candidate.result.payload },
        normalized: candidate.result.normalized,
      },
      tx,
    )
    await recordDiscoveryCoreMatch(tx, media, id)
    return {
      id,
      created: true,
      ...(admission?.metadataJobId && {
        metadataJobId: admission.metadataJobId,
      }),
    }
  }
  return transaction ? commit(transaction) : db.transaction(commit)
}

/** Keep only stable edition IDs in the import queue. The discovery payload stays available for later selections. */
export async function importSpotifySavedAlbumSelection(
  input: z.infer<typeof SpotifySavedAlbumSelectionSchema>,
  userId: string,
) {
  const options = SpotifySavedAlbumSelectionSchema.parse(input)
  const ids = [...new Set(options.spotifyIds)]
  const items = await listStoredSpotifySavedAlbums(userId, ids)
  if (items.length !== ids.length)
    throw new ServerError({
      statusCode: 422,
      message:
        'One or more selected albums are unavailable. Reload the saved albums.',
    })
  const records = items.map(({ spotifyId, title, inLibrary }) =>
    SelectedSavedAlbumSchema.parse({
      spotifyId,
      title,
      action: inLibrary ? 'unchanged' : 'new',
    }),
  )
  const id = nanoid()
  await db.insert(filmImportPreview).values({
    id,
    kind: 'spotify-saved',
    requestedByUserId: userId,
    source: 'Spotify saved albums',
    records: { mediaType: 'album', records },
    expiresAt: new Date(Date.now() + 3600000),
  })
  return confirmAlbumImport(
    {
      previewId: id,
      rows: records.map((_, index) => index),
      providers: options.providers,
      confirmBroadRun: options.confirmBroadRun,
    },
    userId,
  )
}

function importStoredAlbumRecord(
  record: z.infer<typeof ImportRecordSchema>,
  tx: ImportTransaction | undefined,
  ownerId?: string,
) {
  if (!('spotifyId' in record))
    return commitAlbumImportRecord(record, tx, { ownerId })
  if (!ownerId)
    throw new ServerError({
      statusCode: 401,
      message: 'Sign in to import saved albums.',
    })
  const promote = (transaction: ImportTransaction) =>
    promoteStoredSpotifySavedAlbum(transaction, ownerId, record.spotifyId)
  return tx ? promote(tx) : db.transaction(promote)
}

export async function confirmAlbumImport(
  input: z.infer<typeof ConfirmAlbumImportSchema>,
  userId: string,
) {
  const options = ConfirmAlbumImportSchema.parse(input)
  const [preview] = await db
    .select()
    .from(filmImportPreview)
    .where(
      and(
        eq(filmImportPreview.id, options.previewId),
        eq(filmImportPreview.requestedByUserId, userId),
        inArray(filmImportPreview.kind, ['album-csv', 'spotify-saved']),
        gt(filmImportPreview.expiresAt, new Date()),
      ),
    )
  if (!preview)
    throw new ServerError({
      statusCode: 422,
      message: 'Preview expired or unavailable. Preview again.',
    })
  const all = StoredPreviewSchema.parse(preview.records).records
  const records = [...new Set(options.rows)].map((row) => all[row])
  if (records.some((record) => !record))
    throw new ServerError({
      statusCode: 422,
      message: 'Selection does not match this preview',
    })
  const providers = [...new Set(options.providers)]
  const spotifySavedAlbumImport =
    preview.kind === 'spotify-saved' && providers.includes('sonovault')
  if (spotifySavedAlbumImport) {
    const tidal = providers.indexOf('tidal')
    const sonovault = providers.indexOf('sonovault')
    if (tidal >= 0 && sonovault > tidal) {
      providers.splice(sonovault, 1)
      providers.splice(tidal, 0, 'sonovault')
    }
  }
  await validateMediaProviders(providers, 'album', spotifySavedAlbumImport)
  requireEnrichmentConfirmation(
    records.filter((record) => record?.action === 'new').length *
      providers.length,
    options.confirmBroadRun,
  )
  if (env.RUNTIME_KIND === 'cloudflare')
    return startQueuedImport(userId, {
      version: 1,
      mediaType: 'album',
      previewId: preview.id,
      rows: [...new Set(options.rows)],
      providers,
      ...(spotifySavedAlbumImport && { spotifySavedAlbumImport }),
      confirmBroadRun: options.confirmBroadRun,
    })
  const [claimed] = await db
    .update(filmImportPreview)
    .set({ claimed: true })
    .where(
      and(
        eq(filmImportPreview.id, preview.id),
        eq(filmImportPreview.claimed, false),
        eq(filmImportPreview.requestedByUserId, userId),
        gt(filmImportPreview.expiresAt, new Date()),
      ),
    )
    .returning({ id: filmImportPreview.id })
  if (!claimed)
    throw new ServerError({
      statusCode: 409,
      message: 'Preview already used or expired. Preview again.',
    })
  try {
    return await startManagedImport(
      userId,
      async (progress) => {
        const newIds: string[] = []
        const warnings: string[] = []
        let unchanged = 0
        let failed = 0
        for (const [index, record] of records.entries()) {
          if (!record) continue
          try {
            const outcome = await importStoredAlbumRecord(
              record,
              undefined,
              userId,
            )
            if (outcome.created) newIds.push(outcome.id)
            else unchanged++
          } catch {
            failed++
            if (warnings.length < 20)
              warnings.push(
                `${'spotifyId' in record ? record.title : (record.result.normalized.mediaPatch?.title ?? 'Album')}: import failed; check the album identifiers before retrying`,
              )
          }
          await progress({
            stage: 'Importing albums',
            processed: index + 1,
            total: records.length,
          })
        }
        if (spotifySavedAlbumImport && newIds.length)
          await progress({
            stage: 'Fetching selected album metadata',
            processed: records.length,
            total: records.length,
          })
        const queued =
          providers.length && newIds.length
            ? await queueMediaEnrichment(
                newIds.flatMap((mediaItemId) =>
                  providers.map((provider) => ({ mediaItemId, provider })),
                ),
                userId,
                {
                  batchId: preview.id,
                  missingOnly: true,
                  confirmBroadRun: options.confirmBroadRun,
                  mediaType: 'album',
                  spotifySavedAlbumImport,
                },
              )
            : { queued: 0, skipped: 0, warnings: [] }
        return {
          albums: newIds.length,
          films: 0,
          created: newIds.length,
          updated: 0,
          unchanged,
          skipped: unchanged,
          failed,
          warnings: [...warnings, ...queued.warnings],
          jobBatchId: preview.id,
          queuedJobs: spotifySavedAlbumImport
            ? await countEnrichmentJobs(preview.id)
            : queued.queued,
          skippedJobs: queued.skipped,
        }
      },
      'album',
    )
  } catch (error) {
    await db
      .update(filmImportPreview)
      .set({ claimed: false })
      .where(eq(filmImportPreview.id, preview.id))
    throw error
  }
}

export async function commitQueuedAlbumImportRow(
  storedRecords: unknown,
  row: number,
  tx: ImportTransaction,
  ownerId?: string,
) {
  const stored = z
    .object({ mediaType: z.literal('album'), records: z.array(z.unknown()) })
    .parse(storedRecords)
  const record = ImportRecordSchema.parse(stored.records[row])
  const outcome = await importStoredAlbumRecord(record, tx, ownerId)
  return { id: outcome.id, action: outcome.created ? 'new' : 'unchanged' }
}
