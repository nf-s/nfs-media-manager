import { and, desc, eq, inArray, or, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import {
  MusicBrainzCoreAlbumImportSchema,
  MusicBrainzCoreEvidenceSchema,
  MusicBrainzIdSchema,
} from '@repo/schemas/musicbrainz-core'
import { createAlbumMatchRejectionPredicate } from '@/lib/album-match-identities'
import { db } from '@/lib/db'
import {
  coreProvider,
  trustedCoreReference,
} from '@/lib/musicbrainz-reference-identities'
import {
  album,
  mediaItem,
  musicBrainzCoreMatch,
  playlistItem,
  providerCurrentState,
  providerReference,
  providerReferenceOverride,
} from '@/schemas/db'
import { readAlbumMatchRejectionsForItems } from './album-match-rejections'
import { coreSeriesMemberships } from './musicbrainz-core-series'

const live = 'musicbrainz'
const referenceTypes = ['release-group', 'release']

export async function readVerifiedCollectionAlbums(
  collectionId: string | null,
  groupIds: string[],
) {
  if (!collectionId) return new Map<string, string | null>()
  return (
    (await readVerifiedCollectionAlbumScopes([{ collectionId, groupIds }])).get(
      collectionId,
    ) ?? new Map<string, string | null>()
  )
}

export async function readVerifiedCollectionAlbumScopes(
  scopes: readonly {
    collectionId: string
    groupIds: readonly string[]
  }[],
) {
  const albums = new Map<string, Map<string, string | null>>()
  const wanted = new Map<string, Set<string>>()
  for (const { collectionId, groupIds } of scopes) {
    const groups = wanted.get(collectionId) ?? new Set<string>()
    for (const id of groupIds) groups.add(id)
    wanted.set(collectionId, groups)
  }
  const groupIds = [
    ...new Set([...wanted.values()].flatMap((groups) => [...groups])),
  ]
  if (!groupIds.length) return albums
  const liveState = alias(providerCurrentState, 'live_state')
  const candidate = alias(providerReference, 'candidate_group')
  const coreRecord = sql<unknown>`${providerCurrentState.payload}->'record'`
  const coreGroup = sql`${providerCurrentState.payload} #>> '{record,group,id}'`
  const candidateRef = db
    .select({ id: candidate.id })
    .from(candidate)
    .where(
      and(
        eq(candidate.mediaItemId, mediaItem.id),
        inArray(candidate.provider, [live, coreProvider]),
        eq(candidate.referenceType, 'release-group'),
        inArray(sql`lower(btrim(${candidate.externalId}))`, groupIds),
      ),
    )
  const latestOverride = db
    .select({
      referenceType: providerReferenceOverride.referenceType,
      externalId: providerReferenceOverride.externalId,
    })
    .from(providerReferenceOverride)
    .where(
      and(
        eq(providerReferenceOverride.mediaItemId, mediaItem.id),
        eq(providerReferenceOverride.provider, live),
        inArray(providerReferenceOverride.referenceType, referenceTypes),
      ),
    )
    .orderBy(
      desc(providerReferenceOverride.createdAt),
      desc(providerReferenceOverride.id),
    )
    .limit(1)
    .as('latest_musicbrainz_override')
  const proof = db
    .select({
      collectionId: playlistItem.playlistId,
      albumId: mediaItem.id,
      coreRecord,
      coreMatch: musicBrainzCoreMatch.evidence,
      coreMatchStatus: musicBrainzCoreMatch.status,
      liveGroupId: sql<
        string | null
      >`${liveState.payload} #>> '{releaseGroup,id}'`,
      ref: {
        provider: providerReference.provider,
        referenceType: providerReference.referenceType,
        externalId: providerReference.externalId,
        metadata: providerReference.metadata,
        isPrimary: providerReference.isPrimary,
        updatedAt: providerReference.updatedAt,
      },
      override: {
        referenceType: latestOverride.referenceType,
        externalId: latestOverride.externalId,
      },
    })
    .from(playlistItem)
    .innerJoin(mediaItem, eq(mediaItem.id, playlistItem.mediaItemId))
    .innerJoin(album, eq(album.mediaItemId, mediaItem.id))
    .leftJoin(
      musicBrainzCoreMatch,
      eq(musicBrainzCoreMatch.mediaItemId, mediaItem.id),
    )
    .leftJoin(
      providerCurrentState,
      and(
        eq(providerCurrentState.mediaItemId, mediaItem.id),
        eq(providerCurrentState.provider, coreProvider),
        eq(providerCurrentState.status, 'ready'),
        inArray(musicBrainzCoreMatch.status, ['automatic', 'manual']),
      ),
    )
    .leftJoin(
      liveState,
      and(
        eq(liveState.mediaItemId, mediaItem.id),
        eq(liveState.provider, live),
        eq(liveState.status, 'ready'),
      ),
    )
    .leftJoin(
      providerReference,
      and(
        eq(providerReference.mediaItemId, mediaItem.id),
        inArray(providerReference.provider, [live, coreProvider]),
        eq(providerReference.referenceType, 'release-group'),
      ),
    )
    .leftJoinLateral(latestOverride, sql`true`)
    .where(
      and(
        inArray(playlistItem.playlistId, [...wanted.keys()]),
        eq(mediaItem.mediaType, 'album'),
        sql`${mediaItem.metadata}->>'legacyHidden' is distinct from 'true'`,
        or(
          inArray(coreGroup, groupIds),
          sql`exists (${candidateRef})`,
          and(
            eq(latestOverride.referenceType, 'release-group'),
            inArray(sql`lower(btrim(${latestOverride.externalId}))`, groupIds),
          ),
        ),
      ),
    )
  const rows = await proof
  const candidates = new Map<
    string,
    { groups: Set<string>; rejected: Set<string>; collections: Set<string> }
  >()

  for (const row of rows) {
    if (
      row.coreMatchStatus === 'dismissed' ||
      row.override?.referenceType === 'release'
    )
      continue
    const groups = candidates.get(row.albumId) ?? {
      groups: new Set(),
      rejected: new Set(),
      collections: new Set(),
    }
    groups.collections.add(row.collectionId)
    const liveGroup = MusicBrainzIdSchema.safeParse(
      row.liveGroupId?.trim(),
    ).data
    if (liveGroup) groups.groups.add(liveGroup)
    for (const identity of MusicBrainzCoreEvidenceSchema.safeParse(
      row.coreMatch,
    ).data?.identities ?? []) {
      if (
        identity.provider === live &&
        identity.referenceType === 'release-group'
      ) {
        const coreGroupId = MusicBrainzIdSchema.safeParse(
          identity.externalId.trim(),
        ).data
        if (coreGroupId) groups.groups.add(coreGroupId)
      }
    }
    const acceptedGroup = coreSeriesMemberships(
      row.coreRecord,
      row.coreMatch,
    )?.groupId
    if (acceptedGroup) groups.groups.add(acceptedGroup)
    const ref = row.ref
    const group =
      ref && MusicBrainzIdSchema.safeParse(ref.externalId.trim()).data
    if (ref && group) {
      if (
        !trustedCoreReference({ ...ref, metadata: ref.metadata ?? undefined })
      ) {
        if (
          String(ref.metadata?.rejected) === 'true' ||
          String(ref.metadata?.verified) === 'false'
        )
          groups.rejected.add(group)
      } else if (
        (row.liveGroupId?.toLowerCase() === group && ref.provider === live) ||
        ref.metadata?.verified === true ||
        (ref.metadata?.source === 'MusicBrainz Core dump' &&
          MusicBrainzCoreAlbumImportSchema.safeParse({
            groupId: group,
            revision: ref.metadata.sourceRevision ?? ref.metadata.revision,
            snapshotDate: ref.metadata.snapshotDate,
            mirrorCommit: ref.metadata.mirrorCommit,
            updatedAt: ref.updatedAt.toISOString(),
          }).success)
      ) {
        groups.groups.add(group)
      }
    }
    if (row.override?.referenceType === 'release-group') {
      const manual = MusicBrainzIdSchema.safeParse(
        row.override.externalId.trim(),
      ).data
      if (manual) groups.groups.add(manual)
    }
    candidates.set(row.albumId, groups)
  }
  const verified = [...candidates].flatMap(
    ([id, { groups, rejected, collections }]) => {
      const [group] = groups
      return groups.size === 1 && group && !rejected.has(group)
        ? [{ id, group, collections }]
        : []
    },
  )
  const explicitRejections = await readAlbumMatchRejectionsForItems(
    db,
    verified.map(({ id }) => id),
  )
  for (const { id, group, collections } of verified) {
    const rejections = explicitRejections.get(id) ?? []
    if (
      [live, coreProvider].some((provider) => {
        const rejected = createAlbumMatchRejectionPredicate(
          provider,
          rejections,
        )
        return (
          rejected({ referenceType: 'release-group', externalId: group }) ||
          rejected({
            referenceType: 'url',
            externalId: `https://musicbrainz.org/release-group/${group}`,
          })
        )
      })
    )
      continue
    for (const collection of collections) {
      if (!wanted.get(collection)?.has(group)) continue
      const local = albums.get(collection) ?? new Map<string, string | null>()
      local.set(group, local.has(group) ? null : id)
      albums.set(collection, local)
    }
  }
  return albums
}
