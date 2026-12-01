import { and, desc, eq, inArray, sql } from 'drizzle-orm'
import {
  MusicBrainzCoreAlbumImportSchema,
  MusicBrainzCoreAlbumPinSchema,
  MusicBrainzIdSchema,
  type MusicBrainzCoreState,
} from '@repo/schemas/musicbrainz-core'
import { z } from 'zod'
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
  album,
  catalogObservation,
  playlist,
  playlistItem,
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
const seriesProviders = [liveProvider, coreProvider]
const acceptedOutcome = z.enum(['reuse', 'existing', 'shadow']).optional()

const observationColumns = {
  albumId: catalogObservation.mediaItemId,
  targetId: catalogObservation.targetId,
  seriesId: playlist.catalogExternalId,
  operation: catalogObservation.operation,
  provider: catalogObservation.provider,
  details: catalogObservation.details,
  observedAt: catalogObservation.observedAt,
}

type ImportObservation = Pick<
  typeof catalogObservation.$inferSelect,
  'targetId' | 'operation' | 'provider' | 'details' | 'observedAt'
> & { albumId: string | null; seriesId: string | null }
type ImportReference = Pick<
  typeof providerReference.$inferSelect,
  'externalId' | 'referenceType' | 'isPrimary' | 'metadata' | 'updatedAt'
>

export function coreSeriesObservation(
  observation: Pick<
    typeof catalogObservation.$inferSelect,
    'operation' | 'provider' | 'details'
  >,
) {
  return (
    operations.includes(observation.operation) &&
    seriesProviders.includes(observation.provider) &&
    observation.details?.source === source
  )
}

function acceptedObservation(row: ImportObservation) {
  const { details } = row
  const recordedSeries =
    details?.seriesId === undefined
      ? undefined
      : MusicBrainzIdSchema.safeParse(details.seriesId)
  if (
    !coreSeriesObservation(row) ||
    row.albumId !== row.targetId ||
    !acceptedOutcome.safeParse(details?.outcome).success ||
    (details?.albumId !== undefined && details.albumId !== row.albumId) ||
    (recordedSeries &&
      (!recordedSeries.success ||
        (row.seriesId && recordedSeries.data !== row.seriesId)))
  )
    return
  return MusicBrainzCoreAlbumImportSchema.safeParse({
    groupId: row.details?.groupId,
    releaseId: row.details?.releaseId ?? undefined,
    revision: row.details?.revision,
    snapshotDate: row.details?.snapshotDate,
    mirrorCommit: row.details?.mirrorCommit,
    updatedAt: row.observedAt.toISOString(),
  }).data
}

export function acceptedCoreSeriesImportReference(ref: ImportReference) {
  if (
    ref.referenceType !== 'release-group' ||
    ref.metadata?.source !== source ||
    !trustedCoreReference({ ...ref, metadata: ref.metadata })
  )
    return
  return MusicBrainzCoreAlbumImportSchema.safeParse({
    groupId: ref.externalId.trim(),
    revision: ref.metadata.sourceRevision ?? ref.metadata.revision,
    snapshotDate: ref.metadata.snapshotDate,
    mirrorCommit: ref.metadata.mirrorCommit,
    updatedAt: ref.updatedAt.toISOString(),
  }).data
}

export function agreedCoreSeriesImportPin(
  references: readonly ImportReference[],
  observations: readonly ImportObservation[],
) {
  const proofs = [
    ...references.map(acceptedCoreSeriesImportReference),
    ...observations.map(acceptedObservation),
  ].filter((proof) => proof !== undefined)
  const proof = proofs.sort(
    (a, b) =>
      b.snapshotDate.localeCompare(a.snapshotDate) ||
      b.updatedAt.localeCompare(a.updatedAt),
  )[0]
  if (!proof || proofs.some(({ groupId }) => groupId !== proof.groupId))
    return null
  const releases = new Set(proofs.flatMap(({ releaseId }) => releaseId ?? []))
  return {
    ...proof,
    releaseId: releases.size === 1 ? [...releases][0] : undefined,
  }
}

function collectionMemberObservation() {
  return and(
    eq(catalogObservation.targetKind, 'album'),
    eq(catalogObservation.subjectKind, 'collection'),
    eq(catalogObservation.relationshipRole, 'collection-member'),
    inArray(catalogObservation.operation, operations),
    inArray(catalogObservation.provider, seriesProviders),
  )
}

function musicBrainzObservationCollection() {
  return and(
    eq(playlist.id, catalogObservation.subjectId),
    eq(playlist.kind, 'collection'),
    eq(playlist.catalogProvider, liveProvider),
  )
}

export async function readCoreSeriesImportObservations(albumIds: string[]) {
  return albumIds.length
    ? db
        .select(observationColumns)
        .from(catalogObservation)
        .leftJoin(playlist, musicBrainzObservationCollection())
        .where(
          and(
            inArray(catalogObservation.mediaItemId, albumIds),
            collectionMemberObservation(),
          ),
        )
    : []
}

/** Count retained claims when detecting ambiguity. Only current members can match. */
export async function readCollectionImportClaims(
  collectionId: string | null,
  seriesId: string,
  groupIds: string[],
) {
  const claims = new Map<string, Map<string, boolean>>()
  if (!collectionId) return claims
  return (
    (
      await readCollectionImportClaimsForScopes([
        { collectionId, seriesId, groupIds },
      ])
    ).get(collectionId) ?? claims
  )
}

export async function readCollectionImportClaimsForScopes(
  scopes: readonly {
    collectionId: string
    seriesId: string
    groupIds: readonly string[]
  }[],
) {
  const requested = new Map<string, { seriesId: string; groups: Set<string> }>()
  for (const { collectionId, seriesId, groupIds } of scopes) {
    const entry = requested.get(collectionId) ?? {
      seriesId,
      groups: new Set<string>(),
    }
    for (const groupId of groupIds) entry.groups.add(groupId)
    requested.set(collectionId, entry)
  }
  const claims = new Map<string, Map<string, Map<string, boolean>>>()
  const groupIds = [
    ...new Set([...requested.values()].flatMap(({ groups }) => [...groups])),
  ]
  if (!groupIds.length) return claims
  const rows = await db
    .select({
      member: playlistItem.mediaItemId,
      collectionId: playlist.id,
      ...observationColumns,
    })
    .from(catalogObservation)
    .innerJoin(album, eq(album.mediaItemId, catalogObservation.targetId))
    .innerJoin(
      playlist,
      and(
        musicBrainzObservationCollection(),
        inArray(playlist.catalogExternalId, [
          ...new Set(scopes.map(({ seriesId }) => seriesId)),
        ]),
      ),
    )
    .leftJoin(
      playlistItem,
      and(
        eq(playlistItem.playlistId, playlist.id),
        eq(playlistItem.mediaItemId, catalogObservation.targetId),
      ),
    )
    .where(
      and(
        inArray(catalogObservation.subjectId, [...requested.keys()]),
        eq(catalogObservation.mediaItemId, catalogObservation.targetId),
        collectionMemberObservation(),
        inArray(
          sql`lower(btrim(${catalogObservation.details}->>'groupId'))`,
          groupIds,
        ),
      ),
    )
  for (const row of rows) {
    const proof = acceptedObservation(row)
    const wanted = requested.get(row.collectionId)
    if (
      !proof ||
      wanted?.seriesId !== row.seriesId ||
      !wanted.groups.has(proof.groupId)
    )
      continue
    const collection =
      claims.get(row.collectionId) ?? new Map<string, Map<string, boolean>>()
    const owners = collection.get(proof.groupId) ?? new Map<string, boolean>()
    owners.set(row.targetId, row.member !== null)
    collection.set(proof.groupId, owners)
    claims.set(row.collectionId, collection)
  }
  return claims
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
        inArray(providerReference.provider, seriesProviders),
        inArray(providerReference.referenceType, albumReferenceTypes),
      ),
    }),
    readCoreSeriesImportObservations([id]),
  ])
  const proof = agreedCoreSeriesImportPin(references, observations)
  if (!proof) return null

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
  function rejected(
    referenceType: 'release' | 'release-group',
    externalId: string,
  ) {
    return seriesProviders.some((provider) => {
      const rejects = createAlbumMatchRejectionPredicate(provider, rejections)
      return (
        rejects({ referenceType, externalId }) ||
        rejects({
          referenceType: 'url',
          externalId: `https://musicbrainz.org/${referenceType}/${externalId}`,
        })
      )
    })
  }
  if (rejected('release-group', proof.groupId)) return null

  const groupIdFor = (externalId: string) =>
    MusicBrainzIdSchema.safeParse(externalId.trim()).data
  if (
    proof.releaseId &&
    (rejected('release', proof.releaseId) ||
      references.some((ref) => {
        if (
          ref.referenceType !== 'release' ||
          ref.metadata?.superseded === true
        )
          return false
        const release = groupIdFor(ref.externalId)
        return (
          release &&
          (isAcceptedAlbumReference(ref)
            ? release !== proof.releaseId
            : release === proof.releaseId)
        )
      }))
  )
    proof.releaseId = undefined
  if (override) {
    const selected = groupIdFor(override.externalId)
    return selected &&
      selected ===
        (override.referenceType === 'release-group'
          ? proof.groupId
          : proof.releaseId)
      ? proof
      : null
  }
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
