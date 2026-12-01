import { and, eq, inArray } from 'drizzle-orm'
import { HTTPException } from 'hono/http-exception'
import type { z } from 'zod'
import {
  CoreAlbumSeriesPageSchema,
  type AlbumCollectionMembership,
  type AlbumCollectionMembershipQuerySchema,
} from '@repo/schemas/musicbrainz-series-directory'
import { db } from '@/lib/db'
import {
  catalogObservation,
  musicBrainzSeries,
  musicBrainzSeriesMatchVeto,
  playlist,
  playlistItem,
} from '@/schemas/db'
import { musicBrainzCatalogueBatchLookup } from './album-catalogue'
import { albumSeriesIdentities } from './album-series-identities'
import { coreSeriesObservation } from './musicbrainz-core-import-evidence'
import { readPinnedSeriesAlbum } from './pinned-series-members'

type Evidence = AlbumCollectionMembership['evidence'][number]
type Query = z.infer<typeof AlbumCollectionMembershipQuerySchema>

export async function storedCollectionMemberships(
  id: string,
): Promise<AlbumCollectionMembership[]> {
  const rows = await db
    .select({
      name: playlist.name,
      collectionId: playlist.id,
      seriesId: musicBrainzSeries.id,
      provider: playlist.catalogProvider,
      position: playlistItem.position,
      snapshotId: playlistItem.musicBrainzCoreSnapshotId,
    })
    .from(playlistItem)
    .innerJoin(
      playlist,
      and(
        eq(playlistItem.playlistId, playlist.id),
        eq(playlist.kind, 'collection'),
      ),
    )
    .leftJoin(
      musicBrainzSeries,
      and(
        eq(playlist.catalogProvider, 'musicbrainz'),
        eq(musicBrainzSeries.id, playlist.catalogExternalId),
      ),
    )
    .where(eq(playlistItem.mediaItemId, id))
  if (!rows.length) return []
  const observations = await db
    .select({
      id: catalogObservation.id,
      collectionId: catalogObservation.subjectId,
      provider: catalogObservation.provider,
      operation: catalogObservation.operation,
      details: catalogObservation.details,
      position: catalogObservation.position,
    })
    .from(catalogObservation)
    .where(
      and(
        eq(catalogObservation.mediaItemId, id),
        eq(catalogObservation.targetId, id),
        eq(catalogObservation.subjectKind, 'collection'),
        eq(catalogObservation.relationshipRole, 'collection-member'),
        inArray(
          catalogObservation.subjectId,
          rows.map((row) => row.collectionId),
        ),
      ),
    )
  return rows.map((row) => {
    const evidence: Evidence[] = observations
      .filter((o) => o.collectionId === row.collectionId)
      .map((o) => ({
        provider: coreSeriesObservation(o) ? 'musicbrainz-core' : o.provider,
        source: o.operation,
        sourceId: o.id,
        rank:
          typeof o.details?.rank === 'string'
            ? o.details.rank
            : !row.seriesId && o.position
              ? String(o.position)
              : null,
        storedPosition: row.position,
        snapshotDate:
          typeof o.details?.snapshotDate === 'string'
            ? o.details.snapshotDate
            : undefined,
        revision:
          typeof o.details?.revision === 'string'
            ? o.details.revision
            : undefined,
      }))
    if (!evidence.length)
      evidence.push({
        provider: row.snapshotId
          ? 'musicbrainz-core'
          : (row.provider ?? 'library'),
        source: row.snapshotId
          ? 'Saved Core snapshot'
          : 'Saved collection membership',
        sourceId: row.snapshotId ?? row.collectionId,
        rank: !row.seriesId && row.position ? String(row.position) : null,
        storedPosition: row.position,
      })
    return {
      name: row.name,
      collectionId: row.collectionId,
      seriesId: row.seriesId,
      evidence,
    }
  })
}

async function indexedMemberships(albumId: string, page: number) {
  const read = musicBrainzCatalogueBatchLookup('series-members')
  if (!read) return { items: [], hasMore: false }
  const resolve = await albumSeriesIdentities([albumId])
  const { identities, blocked } = resolve(albumId)
  const group = identities.find(
    (ref) => ref.referenceType === 'release-group',
  )?.externalId
  const edition = identities.find(
    (ref) => ref.referenceType === 'release',
  )?.externalId
  const key = (type: string, id: string, n: number) =>
    `album-series:${type}:${id}:${n}`
  async function readOne(
    type: 'release' | 'release_group',
    id: string,
    n: number,
  ) {
    const address = key(type, id, n)
    const record = (await read?.([address]))?.get(address)
    if (!record) return
    const data = CoreAlbumSeriesPageSchema.parse(record.value)
    if (
      data.id !== id ||
      data.entityType !== type ||
      data.page !== n ||
      data.memberships.length !==
        Math.min(
          data.pageSize,
          Math.max(0, data.total - (n - 1) * data.pageSize),
        ) ||
      !record.revision.startsWith(
        'core-series-members-' + record.snapshotDate + '-',
      )
    )
      throw new HTTPException(503, {
        message: 'Invalid pinned series membership page',
      })
    return {
      data,
      revision: record.revision,
      snapshotDate: record.snapshotDate,
    }
  }
  const [release, knownGroup] = await Promise.all([
    edition ? readOne('release', edition, 1) : undefined,
    group ? readOne('release_group', group, page) : undefined,
  ])
  const editionGroup = release?.data.groupId
  if (
    editionGroup &&
    ((group && group !== editionGroup) ||
      blocked({ referenceType: 'release-group', externalId: editionGroup }))
  )
    return { items: [], hasMore: false }
  const [editionPage, groupPage] = await Promise.all([
    page === 1
      ? release
      : release && (page - 1) * 50 < release.data.total && edition
        ? readOne('release', edition, page)
        : undefined,
    !group && editionGroup
      ? readOne('release_group', editionGroup, page)
      : knownGroup,
  ])
  const pages = [groupPage, editionPage].flatMap((entry) =>
    entry ? [entry] : [],
  )
  const ids = [
    ...new Set(
      pages.flatMap((entry) => entry.data.memberships.map((m) => m.seriesId)),
    ),
  ]
  if (!ids.length) return { items: [], hasMore: false }
  const [directory, vetoes] = await Promise.all([
    db
      .select({
        seriesId: musicBrainzSeries.id,
        revision: musicBrainzSeries.revision,
        snapshotDate: musicBrainzSeries.snapshotDate,
        collectionId: playlist.id,
      })
      .from(musicBrainzSeries)
      .leftJoin(
        playlist,
        and(
          eq(playlist.kind, 'collection'),
          eq(playlist.catalogProvider, 'musicbrainz'),
          eq(playlist.catalogExternalId, musicBrainzSeries.id),
        ),
      )
      .where(inArray(musicBrainzSeries.id, ids)),
    db.query.musicBrainzSeriesMatchVeto.findMany({
      columns: { seriesId: true, relationId: true, groupId: true },
      where: and(
        eq(musicBrainzSeriesMatchVeto.albumId, albumId),
        inArray(musicBrainzSeriesMatchVeto.seriesId, ids),
      ),
    }),
  ])
  const targets = new Map(directory.map((row) => [row.seriesId, row]))
  const items: AlbumCollectionMembership[] = pages.flatMap(
    ({ data, revision, snapshotDate }) =>
      data.memberships.flatMap((m) => {
        const target = targets.get(m.seriesId)
        if (
          !target ||
          target.snapshotDate !== snapshotDate ||
          !['v3', 'v4'].some(
            (version) =>
              revision ===
              `core-series-members-${snapshotDate}-${target.revision.slice(0, 12)}-${version}`,
          )
        )
          throw new HTTPException(409, {
            message:
              'The membership and directory MusicBrainz snapshots differ',
          })
        if (
          vetoes.some(
            (v) =>
              v.seriesId === m.seriesId &&
              v.relationId === m.relationId &&
              v.groupId === data.id,
          )
        )
          return []
        return [
          {
            name: m.seriesName,
            seriesId: m.seriesId,
            collectionId: target.collectionId,
            evidence: [
              {
                provider: 'musicbrainz-core',
                source: 'Pinned series relationship',
                seriesId: m.seriesId,
                entityId: data.id,
                entityType: data.entityType,
                relationId: m.relationId,
                rosterPage: m.rosterPage,
                rank: m.number,
                sourceOrder: m.sourceOrder,
                sourcePosition: m.sourcePosition,
                ended: m.ended,
                revision,
                snapshotDate,
              },
            ],
          },
        ]
      }),
  )
  return {
    items,
    hasMore: pages.some(({ data }) => data.page * data.pageSize < data.total),
  }
}

async function originatingMembership(
  albumId: string,
  query: Query,
): Promise<AlbumCollectionMembership[]> {
  if (
    query.page !== 1 ||
    !query.seriesId ||
    !query.seriesRelation ||
    !query.seriesPage
  )
    return []
  const origin = await readPinnedSeriesAlbum(
    query.seriesId,
    query.seriesRelation,
    query.seriesPage,
  ).catch((error: unknown) => {
    if (error instanceof HTTPException && error.status === 404) return null
    throw error
  })
  if (!origin) return []
  const { series, member, revision, snapshotDate } = origin
  if (
    member.savedAlbumId !== albumId ||
    (member.entityType !== 'release' && member.entityType !== 'release_group')
  )
    return []
  return [
    {
      name: series.name,
      collectionId: series.collectionId,
      seriesId: series.id,
      evidence: [
        {
          provider: 'musicbrainz-core',
          source: 'Pinned series relationship',
          rank: member.number,
          sourceOrder: member.sourceOrder,
          sourcePosition: member.sourcePosition,
          ended: member.ended,
          seriesId: series.id,
          relationId: member.relationId,
          rosterPage: query.seriesPage,
          entityType: member.entityType,
          entityId: member.id,
          explanation: member.matchReason,
          revision,
          snapshotDate,
        },
      ],
    },
  ]
}

export async function listAlbumCollectionMemberships(
  albumId: string,
  query: Query,
) {
  const [stored, indexed, origin] = await Promise.all([
    query.page === 1 ? storedCollectionMemberships(albumId) : [],
    indexedMemberships(albumId, query.page),
    originatingMembership(albumId, query),
  ])
  const combined = new Map<string, AlbumCollectionMembership>()
  for (const row of [...origin, ...indexed.items, ...stored]) {
    const key = row.seriesId ?? row.collectionId
    if (!key) continue
    const existing = combined.get(key)
    if (!existing) combined.set(key, row)
    else
      for (const evidence of row.evidence) {
        if (
          !evidence.relationId ||
          !existing.evidence.some(
            (e) =>
              e.relationId === evidence.relationId &&
              e.entityType === evidence.entityType,
          )
        )
          existing.evidence.push(evidence)
      }
  }
  return {
    items: [...combined.values()].sort((a, b) => a.name.localeCompare(b.name)),
    nextPage: indexed.hasMore ? query.page + 1 : null,
  }
}
