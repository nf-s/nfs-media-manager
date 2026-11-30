import { and, eq, inArray, sql } from 'drizzle-orm'
import { z } from 'zod'
import { DIRECT_PROVIDER_RESPONSE_SOURCE } from '@repo/schemas/provider-response'
import {
  isAcceptedAlbumReference,
  spotifyAlbumBarcodeReferences,
} from '@repo/schemas/provider-identification'
import type { db } from '@/lib/db'
import { SpotifyIdSchema, UpcSchema } from '@/lib/spotify-api'
import { providerReference } from '@/schemas/db'
import { lockLibraryTrackWrites } from './album-library-tracks'
import {
  resolveCatalogReferences,
  type CatalogMedia,
} from './catalog-discoveries'
import { recordSpotifyCatalogCodes } from './spotify-catalog-codes'

const SpotifyAlbumCode = z.object({
  id: SpotifyIdSchema,
  name: z.string().min(1),
  external_ids: z.object({
    upc: UpcSchema.optional().catch(undefined),
    ean: UpcSchema.optional().catch(undefined),
  }),
})
const AlbumSearchPage = z.object({
  albums: z.object({ items: z.array(z.unknown()).max(50) }),
})
const AlbumEvidence = z.object({
  cursor: z.string(),
  responseId: z.string().nullable(),
  jobId: z.string().nullable(),
  snapshotId: z.string().nullable(),
  importId: z.string().nullable(),
  mediaItemId: z.string().nullable(),
  requestUrl: z.string().nullable(),
  text: z.string().nullable(),
  upc: UpcSchema.nullable(),
  ean: UpcSchema.nullable(),
})
type Candidate = {
  album: CatalogMedia & { externalId: string }
  barcodes: ReturnType<typeof spotifyAlbumBarcodeReferences>
  evidence: z.infer<typeof AlbumEvidence>
}
type PendingBarcode = {
  barcode: string
  code: Parameters<typeof recordSpotifyCatalogCodes>[1][number]
}

function albumCodeCandidates(
  evidence: z.infer<typeof AlbumEvidence>,
): Candidate[] {
  if (!evidence.text || !evidence.requestUrl) return []
  let body: unknown
  try {
    body = JSON.parse(evidence.text)
  } catch {
    return []
  }
  const [url] = evidence.requestUrl.split('?')
  const items =
    url === 'https://api.spotify.com/v1/search'
      ? (AlbumSearchPage.safeParse(body).data?.albums.items ?? [])
      : [body]
  return items.flatMap((entry) => {
    const parsed = SpotifyAlbumCode.safeParse(entry)
    if (!parsed.success) return []
    const { id, name, external_ids } = parsed.data
    if (
      url !== 'https://api.spotify.com/v1/search' &&
      url !== `https://api.spotify.com/v1/albums/${id}`
    )
      return []
    const barcodes = spotifyAlbumBarcodeReferences(external_ids)
    if (!barcodes.length) return []
    return [
      {
        album: {
          kind: 'album',
          title: name,
          provider: 'spotify',
          referenceType: 'spotify',
          externalId: id,
        },
        barcodes,
        evidence,
      },
    ]
  })
}

/** Reuse retained Spotify evidence without creating or merging catalog records. */
export async function recoverStoredSpotifyAlbumUpcs(
  database: Pick<typeof db, 'transaction' | 'execute'>,
  {
    apply = false,
    limit = 100,
    after,
  }: { apply?: boolean; limit?: number; after?: string } = {},
) {
  const { rows } = await database.execute(sql`
    with retained as (
      select 'response:' || id as cursor, id as "responseId", job_id as "jobId", null::text as "snapshotId",
        null::text as "importId", null::text as "mediaItemId", request_url as "requestUrl", body->>'text' as text,
        null::text as upc, null::text as ean
      from provider_response
      where provider = 'spotify' and method = 'GET' and status between 200 and 299 and body_state = 'captured'
        and request_url ~ '^https://api[.]spotify[.]com/v1/(search([?]|$)|albums/[A-Za-z0-9]{22}([?]|$))'
      union all
      select 'snapshot:' || id, null, null, id, null, null, payload #>> '{request,url}',
        payload #>> '{response,body,text}', null, null
      from provider_snapshot
      where provider = 'spotify' and source = ${DIRECT_PROVIDER_RESPONSE_SOURCE}
        and payload #>> '{response,status}' ~ '^2[0-9]{2}$'
        and payload #>> '{response,body,state}' = 'captured'
        and payload #>> '{request,url}' ~ '^https://api[.]spotify[.]com/v1/albums/[A-Za-z0-9]{22}([?]|$)'
      union all
      select 'preview:' || id, null, null, null, import_id, media_item_id, null, null,
        case when details->>'upc' ~ '^[0-9]{8,14}$' then details->>'upc' end,
        case when details->>'ean' ~ '^[0-9]{8,14}$' then details->>'ean' end
      from catalog_observation
      where provider = 'spotify' and operation = 'album-import-preview' and relationship_role = 'preview_album'
        and target_kind = 'album' and import_id is not null and media_item_id is not null
        and (details->>'upc' ~ '^[0-9]{8,14}$' or details->>'ean' ~ '^[0-9]{8,14}$')
    )
    select * from retained
    ${after ? sql`where cursor > ${after}` : sql``}
    order by cursor limit ${limit}
  `)
  const evidence = AlbumEvidence.array().parse(rows)
  return database.transaction(async (tx) => {
    if (apply) await lockLibraryTrackWrites(tx)
    const candidates = evidence.flatMap(albumCodeCandidates)
    const previews = evidence.flatMap((row) =>
      row.mediaItemId ? [row.mediaItemId] : [],
    )
    const refs = previews.length
      ? await tx
          .select({
            id: providerReference.mediaItemId,
            externalId: providerReference.externalId,
          })
          .from(providerReference)
          .where(
            and(
              inArray(providerReference.mediaItemId, previews),
              eq(providerReference.provider, 'spotify'),
              inArray(providerReference.referenceType, [
                'album',
                'spotify',
                'spotify_album',
              ]),
            ),
          )
      : []
    const native = new Map<string, Set<string>>()
    for (const { id, externalId } of refs) {
      const ids = native.get(id) ?? new Set<string>()
      if (SpotifyIdSchema.safeParse(externalId).success) ids.add(externalId)
      native.set(id, ids)
    }
    for (const row of evidence) {
      if (!row.mediaItemId) continue
      const barcodes = spotifyAlbumBarcodeReferences({
        upc: row.upc ?? undefined,
        ean: row.ean ?? undefined,
      })
      const ids = native.get(row.mediaItemId)
      const externalId = ids?.size === 1 ? ids.values().next().value : undefined
      if (externalId && barcodes.length)
        candidates.push({
          album: {
            kind: 'album',
            title: 'Spotify album',
            provider: 'spotify',
            referenceType: 'spotify',
            externalId,
          },
          barcodes,
          evidence: row,
        })
    }
    const matches = await resolveCatalogReferences(
      tx,
      candidates.map(({ album }) => album),
    )
    const codes = new Map<string, Map<string, PendingBarcode>>()
    for (const { album, barcodes, evidence } of candidates) {
      const references = matches.get(album.externalId)?.references
      const mediaItemId =
        references?.size === 1 ? references.values().next().value : undefined
      if (
        !mediaItemId ||
        (evidence.mediaItemId && evidence.mediaItemId !== mediaItemId)
      )
        continue
      const itemCodes =
        codes.get(mediaItemId) ?? new Map<string, PendingBarcode>()
      for (const { externalId, referenceType } of barcodes) {
        const key = JSON.stringify([referenceType, externalId])
        if (/^0+$/.test(externalId) || itemCodes.has(key)) continue
        itemCodes.set(key, {
          barcode: externalId.padStart(14, '0'),
          code: {
            mediaItemId,
            kind: 'album',
            ...(referenceType === 'upc'
              ? { value: externalId }
              : { ean: externalId }),
            origin: {
              operation: 'spotify-upc-recovery',
              ...(evidence.jobId ? { jobId: evidence.jobId } : {}),
              ...(evidence.responseId
                ? { responseId: evidence.responseId }
                : {}),
              ...(evidence.snapshotId
                ? { snapshotId: evidence.snapshotId }
                : {}),
              ...(evidence.importId ? { importId: evidence.importId } : {}),
            },
          },
        })
      }
      if (itemCodes.size) codes.set(mediaItemId, itemCodes)
    }
    const saved = codes.size
      ? await tx
          .select({
            id: providerReference.mediaItemId,
            externalId: providerReference.externalId,
            referenceType: providerReference.referenceType,
            metadata: providerReference.metadata,
          })
          .from(providerReference)
          .where(
            and(
              inArray(providerReference.mediaItemId, [...codes.keys()]),
              eq(providerReference.provider, 'spotify'),
              inArray(providerReference.referenceType, ['upc', 'ean']),
            ),
          )
      : []
    const savedById = new Map<string, typeof saved>()
    for (const row of saved) {
      const entries = savedById.get(row.id) ?? []
      entries.push(row)
      savedById.set(row.id, entries)
    }
    const pending = [...codes].flatMap(([id, itemCodes]) => {
      const recorded = savedById.get(id) ?? []
      const distinct = new Set([
        ...[...itemCodes.values()].map(({ barcode }) => barcode),
        ...recorded.flatMap((reference) =>
          isAcceptedAlbumReference(reference) &&
          UpcSchema.safeParse(reference.externalId).success &&
          !/^0+$/.test(reference.externalId)
            ? [reference.externalId.padStart(14, '0')]
            : [],
        ),
      ])
      if (distinct.size !== 1) return []
      for (const { externalId, referenceType } of recorded)
        itemCodes.delete(JSON.stringify([referenceType, externalId]))
      return [...itemCodes.values()].map(({ code }) => code)
    })
    return {
      inspected: evidence.length,
      candidates: candidates.length,
      pendingReferences: pending.length,
      references: apply ? await recordSpotifyCatalogCodes(tx, pending) : 0,
      next: evidence.at(-1)?.cursor ?? null,
    }
  })
}
