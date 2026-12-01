import { and, desc, eq, inArray } from 'drizzle-orm'
import {
  MusicBrainzCoreAlbumImportSchema,
  MusicBrainzCoreAlbumPinSchema,
  MusicBrainzIdSchema,
  type MusicBrainzCoreState,
} from '@repo/schemas/musicbrainz-core'
import {
  createAlbumMatchRejectionPredicate,
  isAcceptedAlbumReference,
} from '@/lib/album-match-identities'
import { db } from '@/lib/db'
import {
  coreProvider,
  trustedCoreReference,
} from '@/lib/musicbrainz-reference-identities'
import {
  catalogObservation,
  providerReference,
  providerReferenceOverride,
} from '@/schemas/db'
import { readAlbumMatchRejections } from './album-match-rejections'

const source = 'MusicBrainz Core dump'
const liveProvider = 'musicbrainz'
const operations = [
  'musicbrainz-core-series-import',
  'musicbrainz-core-series-credit-recovery',
]
const albumReferenceTypes = ['release-group', 'release']

export function coreSeriesObservation(
  observation: Pick<
    typeof catalogObservation.$inferSelect,
    'operation' | 'provider' | 'details'
  >,
) {
  return (
    operations.includes(observation.operation) &&
    [liveProvider, coreProvider].includes(observation.provider) &&
    observation.details?.source === source
  )
}

export function savedCoreAlbumPin(core: MusicBrainzCoreState) {
  if (core.status === 'dismissed') return null
  const identities = core.evidence.identities.filter(
    ({ provider }) => provider === liveProvider,
  )
  return (
    MusicBrainzCoreAlbumPinSchema.safeParse({
      groupId: identities.find(
        ({ referenceType }) => referenceType === 'release-group',
      )?.externalId,
      releaseId: identities.find(
        ({ referenceType }) => referenceType === 'release',
      )?.externalId,
      revision: core.evidence.revision,
      snapshotDate: core.evidence.snapshotDate,
    }).data ?? null
  )
}

/** Read proof retained by pinned series imports that predate Core match rows. */
export async function readCoreSeriesImport(id: string) {
  const [references, observations] = await Promise.all([
    db.query.providerReference.findMany({
      columns: {
        externalId: true,
        referenceType: true,
        isPrimary: true,
        metadata: true,
        updatedAt: true,
      },
      where: and(
        eq(providerReference.mediaItemId, id),
        inArray(providerReference.provider, [liveProvider, coreProvider]),
        inArray(providerReference.referenceType, albumReferenceTypes),
      ),
    }),
    db.query.catalogObservation.findMany({
      columns: {
        operation: true,
        provider: true,
        details: true,
        observedAt: true,
      },
      where: and(
        eq(catalogObservation.mediaItemId, id),
        eq(catalogObservation.targetKind, 'album'),
        eq(catalogObservation.subjectKind, 'collection'),
        eq(catalogObservation.relationshipRole, 'collection-member'),
        inArray(catalogObservation.operation, operations),
      ),
    }),
  ])
  const proofs = [
    ...references.flatMap((ref) => {
      if (
        ref.referenceType !== 'release-group' ||
        ref.metadata?.source !== source ||
        !trustedCoreReference({ ...ref, metadata: ref.metadata ?? undefined })
      )
        return []
      const proof = MusicBrainzCoreAlbumImportSchema.safeParse({
        groupId: ref.externalId.trim(),
        revision: ref.metadata.sourceRevision ?? ref.metadata.revision,
        snapshotDate: ref.metadata.snapshotDate,
        mirrorCommit: ref.metadata.mirrorCommit,
        updatedAt: ref.updatedAt.toISOString(),
      }).data
      return proof ? [proof] : []
    }),
    ...observations.flatMap((row) => {
      if (!coreSeriesObservation(row) || row.details?.outcome === 'held')
        return []
      const proof = MusicBrainzCoreAlbumImportSchema.safeParse({
        groupId: row.details?.groupId,
        revision: row.details?.revision,
        snapshotDate: row.details?.snapshotDate,
        mirrorCommit: row.details?.mirrorCommit,
        updatedAt: row.observedAt.toISOString(),
      }).data
      return proof ? [proof] : []
    }),
  ]
  const proof = proofs.sort(
    (a, b) =>
      b.snapshotDate.localeCompare(a.snapshotDate) ||
      b.updatedAt.localeCompare(a.updatedAt),
  )[0]
  if (!proof || proofs.some(({ groupId }) => groupId !== proof.groupId))
    return null

  const [override, rejections] = await Promise.all([
    db.query.providerReferenceOverride.findFirst({
      columns: { externalId: true, referenceType: true },
      where: and(
        eq(providerReferenceOverride.mediaItemId, id),
        eq(providerReferenceOverride.provider, liveProvider),
        inArray(providerReferenceOverride.referenceType, albumReferenceTypes),
      ),
      orderBy: [
        desc(providerReferenceOverride.createdAt),
        desc(providerReferenceOverride.id),
      ],
    }),
    readAlbumMatchRejections(db, id),
  ])
  const identity = { referenceType: 'release-group', externalId: proof.groupId }
  const url = {
    referenceType: 'url',
    externalId: `https://musicbrainz.org/release-group/${proof.groupId}`,
  }
  if (
    [liveProvider, coreProvider].some((provider) => {
      const rejects = createAlbumMatchRejectionPredicate(provider, rejections)
      return rejects(identity) || rejects(url)
    })
  )
    return null

  const groupIdFor = (externalId: string) =>
    MusicBrainzIdSchema.safeParse(externalId.trim()).data
  if (override)
    return override.referenceType === 'release-group' &&
      groupIdFor(override.externalId) === proof.groupId
      ? proof
      : null
  if (
    references.some((ref) => {
      if (
        ref.referenceType !== 'release-group' ||
        ref.metadata?.superseded === true
      )
        return false
      const groupId = groupIdFor(ref.externalId)
      const accepted = isAcceptedAlbumReference(ref)
      return (
        groupId &&
        (accepted ? groupId !== proof.groupId : groupId === proof.groupId)
      )
    })
  )
    return null

  return proof
}
