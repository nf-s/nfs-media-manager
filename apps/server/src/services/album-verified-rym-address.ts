import { and, asc, eq, inArray, sql } from 'drizzle-orm'
import type { PluginReference } from '@repo/media-plugin-sdk'
import {
  AlbumRymUrlSchema,
  isAcceptedAlbumReference,
} from '@repo/schemas/provider-identification'
import { z } from 'zod'
import {
  albumMatchUrlHasIdentityQuery,
  createAlbumMatchRejectionPredicate,
  effectiveReferenceOverrides,
} from '@/lib/album-match-identities'
import { db } from '@/lib/db'
import { providerReference, providerReferenceOverride } from '@/schemas/db'
import { readAlbumMatchRejectionsForItems } from './album-match-rejections'
import {
  effectiveCoreAlbumAddress,
  readCoreAlbumAddresses,
} from './musicbrainz-core-album-addresses'

type AddressDatabase =
  | typeof db
  | Parameters<Parameters<typeof db.transaction>[0]>[0]
const provider = 'serply'
const referenceType = 'rym-url'
const LocalReleaseSchema = z.object({
  source: z.object({ entityType: z.literal('release') }),
  basis: z.literal('id'),
  decidedBy: z.enum(['only', 'library', 'release', 'edition']),
  ended: z.literal(false),
})

function releaseUrl(externalId: string) {
  const parsed = AlbumRymUrlSchema.safeParse(externalId)
  if (!parsed.success) return undefined
  const url = new URL(parsed.data)
  return url.pathname.startsWith('/release/') &&
    !albumMatchUrlHasIdentityQuery(url)
    ? parsed.data
    : undefined
}

export async function verifiedRymAlbumAddresses(
  albumIds: string[],
  database: AddressDatabase = db,
) {
  const result = new Map<string, PluginReference>()
  if (!albumIds.length) return result
  const ids = sql.param(albumIds)
  const [references, overrides, rejections] = await Promise.all([
    database
      .select()
      .from(providerReference)
      .where(
        and(
          sql`${providerReference.mediaItemId} = any(${ids}::text[])`,
          eq(providerReference.referenceType, referenceType),
          inArray(providerReference.provider, [provider, 'rym']),
        ),
      ),
    database
      .select()
      .from(providerReferenceOverride)
      .where(
        and(
          sql`${providerReferenceOverride.mediaItemId} = any(${ids}::text[])`,
          eq(providerReferenceOverride.referenceType, referenceType),
          eq(providerReferenceOverride.provider, provider),
        ),
      )
      .orderBy(
        asc(providerReferenceOverride.createdAt),
        asc(providerReferenceOverride.id),
      ),
    readAlbumMatchRejectionsForItems(database, albumIds),
  ])
  const group = <T extends { mediaItemId: string }>(rows: T[]) => {
    const grouped = new Map<string, T[]>()
    for (const row of rows) {
      const entries = grouped.get(row.mediaItemId)
      if (entries) entries.push(row)
      else grouped.set(row.mediaItemId, [row])
    }
    return grouped
  }
  const referencesById = group(references)
  const overridesById = group(overrides)
  for (const id of albumIds) {
    const rejected = createAlbumMatchRejectionPredicate(
      provider,
      rejections.get(id) ?? [],
    )
    const manual = effectiveReferenceOverrides(
      overridesById.get(id) ?? [],
      rejected,
    ).active
    const refs = referencesById.get(id) ?? []
    const native = refs.filter(
      (ref) => ref.provider === provider && isAcceptedAlbumReference(ref),
    )
    const choices = manual.length
      ? manual
      : native.length
        ? native
        : refs.filter(
            (ref) =>
              isAcceptedAlbumReference(ref) &&
              LocalReleaseSchema.safeParse(ref.metadata?.musicBrainzLocal)
                .success,
          )
    const urls = new Set(
      choices.flatMap((ref) => {
        const url = releaseUrl(ref.externalId)
        return url && !rejected(ref) ? [url] : []
      }),
    )
    const [url] = urls
    if (urls.size === 1 && url)
      result.set(id, {
        referenceType,
        externalId: url,
        isPrimary: true,
        metadata: {
          sourceProvider: provider,
          ...(manual.length && { manualOverride: true }),
        },
      })
  }
  return result
}

export async function verifiedRymAlbumAddress(
  albumId: string,
): Promise<PluginReference | undefined> {
  const stored = (await verifiedRymAlbumAddresses([albumId])).get(albumId)
  if (stored) return stored
  const read = await readCoreAlbumAddresses(albumId)
  const pinned =
    read &&
    effectiveCoreAlbumAddress(
      { id: provider, identifierTypes: [referenceType] },
      read,
    )
  const url = pinned && releaseUrl(pinned.externalId)
  if (url)
    return {
      referenceType,
      externalId: url,
      isPrimary: false,
      metadata: { sourceProvider: provider },
    }
}
