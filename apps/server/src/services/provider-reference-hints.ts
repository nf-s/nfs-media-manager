import type { PluginMediaType, PluginReference } from '@repo/media-plugin-sdk'
import { and, asc, eq, inArray } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '@/lib/db'
import {
  AlbumHttpUrlSchema,
  AlbumRymUrlSchema,
} from '@/plugins/builtin/album-provider-helpers'
import { externalLink } from '@/schemas/db'
import {
  albumLookupAddress,
  isAcceptedAlbumReference,
} from '@repo/schemas/provider-identification'
import {
  createAlbumMatchRejectionPredicate,
  effectiveReferenceOverrides,
  legacySpotifyAlbumReference,
} from '@/lib/album-match-identities'

/** Reconstruct the same typed lookup addresses for a job and its offline replay. */
export function albumRequestAddressHints(
  provider: string,
  input: Parameters<typeof legacySpotifyAlbumReference>[0],
  useSpotifyUrl: boolean,
): PluginReference[] {
  const rejected = createAlbumMatchRejectionPredicate(provider, input.rejected)
  const own = input.references.filter(
    (ref) =>
      ref.provider === provider &&
      isAcceptedAlbumReference(ref) &&
      !rejected(ref),
  )
  const { active } = effectiveReferenceOverrides(
    input.overrides.filter((ref) => ref.provider === provider),
    rejected,
  )
  const hints: PluginReference[] = []
  const hasLastFmAddress =
    provider === 'lastfm' &&
    [...own, ...active].some((ref) =>
      ['mbid', 'url'].includes(ref.referenceType),
    )
  const donorOverrides =
    provider === 'lastfm'
      ? input.overrides.filter(
          (ref) =>
            ref.provider === 'musicbrainz' &&
            ['release', 'release-group'].includes(ref.referenceType),
        )
      : []
  const donors: typeof input.references = donorOverrides.length
    ? effectiveReferenceOverrides(
        donorOverrides,
        createAlbumMatchRejectionPredicate('musicbrainz', input.rejected),
      ).active
    : input.references
  if (!hasLastFmAddress) {
    for (const ref of donors) {
      const address = albumLookupAddress(provider, ref)
      if (
        !address ||
        rejected(address) ||
        active.some(
          (override) => override.referenceType === address.referenceType,
        ) ||
        createAlbumMatchRejectionPredicate(ref.provider, input.rejected)(ref)
      )
        continue
      const snapshotId = ref.metadata?.sourceSnapshotId
      hints.push({
        ...address,
        isPrimary: false,
        metadata: {
          sourceProvider: provider,
          identifiedBy: ref.provider,
          sourceReferenceType: ref.referenceType,
          ...(typeof snapshotId === 'string'
            ? { sourceSnapshotId: snapshotId }
            : {}),
        },
      })
    }
  }
  const legacy = useSpotifyUrl ? legacySpotifyAlbumReference(input) : null
  if (legacy)
    hints.push({
      ...legacy,
      metadata: { ...legacy.metadata, sourceProvider: legacy.provider },
    })
  return hints
}

const LegacyProviderSchema = z.enum(['google-custom-search', 'legacy-browser'])
const LegacyLinkSchema = z.object({
  provider: LegacyProviderSchema,
  url: AlbumHttpUrlSchema.transform((value) => {
    const url = new URL(value)
    // Strip only known children of a complete release path, not a title slug.
    url.pathname = url.pathname.replace(
      /^(\/release\/[^/]+\/[^/]+\/[^/]+)\/(?:reviews|lists)(?:\/\d+)?\/?$/,
      '$1/',
    )
    return url.href
  }).pipe(AlbumRymUrlSchema),
})

export async function getProviderReferenceHints(input: {
  provider: string
  mediaType: PluginMediaType
  mediaItemId: string
  existingReferences: readonly Pick<PluginReference, 'referenceType'>[]
}): Promise<PluginReference[]> {
  if (
    input.provider !== 'serply' ||
    input.mediaType !== 'album' ||
    input.existingReferences.some(
      ({ referenceType }) => referenceType === 'rym-url',
    )
  )
    return []

  const links = await db
    .select({ provider: externalLink.provider, url: externalLink.url })
    .from(externalLink)
    .where(
      and(
        eq(externalLink.mediaItemId, input.mediaItemId),
        inArray(externalLink.provider, LegacyProviderSchema.options),
      ),
    )
    .orderBy(asc(externalLink.id))
    .limit(8)

  const hints: PluginReference[] = []
  const seen = new Set<string>()
  for (const link of links) {
    const parsed = LegacyLinkSchema.safeParse(link)
    if (!parsed.success || seen.has(parsed.data.url)) continue
    seen.add(parsed.data.url)
    hints.push({
      referenceType: 'rym-url',
      externalId: parsed.data.url,
      isPrimary: false,
      metadata: { sourceProvider: parsed.data.provider, searchHint: true },
    })
  }
  return hints
}
