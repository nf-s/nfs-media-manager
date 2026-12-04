import { and, asc, eq, inArray, type SQL } from 'drizzle-orm'
import type { z } from 'zod'
import type {
  AlbumCollectionMembership,
  AlbumCollectionMembershipQuerySchema,
} from '@repo/schemas/musicbrainz-series-directory'
import { db } from '@/lib/db'
import {
  catalogObservation,
  musicBrainzSeries,
  playlist,
  playlistItem,
  typedSeriesMember,
} from '@/schemas/db'
import { coreSeriesObservation } from './musicbrainz-core-import-evidence'
import {
  albumSeriesEntityTypes,
  seriesMemberFromRow,
  seriesMemberPageSize,
  seriesRevision,
} from './musicbrainz-series-members'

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

const seriesMemberColumns = {
  name: musicBrainzSeries.name,
  seriesId: musicBrainzSeries.id,
  revision: musicBrainzSeries.revision,
  exportName: musicBrainzSeries.exportName,
  snapshotDate: musicBrainzSeries.snapshotDate,
  collectionId: playlist.id,
  member: typedSeriesMember,
}

function seriesMembersOfAlbum(albumId: string, relation?: SQL) {
  return db
    .select(seriesMemberColumns)
    .from(typedSeriesMember)
    .innerJoin(
      musicBrainzSeries,
      eq(musicBrainzSeries.id, typedSeriesMember.seriesId),
    )
    .leftJoin(
      playlist,
      and(
        eq(playlist.kind, 'collection'),
        eq(playlist.catalogProvider, 'musicbrainz'),
        eq(playlist.catalogExternalId, musicBrainzSeries.id),
      ),
    )
    .where(
      and(
        eq(typedSeriesMember.albumId, albumId),
        inArray(typedSeriesMember.entityType, albumSeriesEntityTypes),
        relation,
      ),
    )
}

/** A series relationship the series pass linked to the album. */
function passMembership(
  row: Awaited<ReturnType<typeof seriesMembersOfAlbum>>[number],
): AlbumCollectionMembership {
  const member = seriesMemberFromRow(row.member)
  return {
    name: row.name,
    seriesId: row.seriesId,
    collectionId: row.collectionId,
    evidence: [
      {
        provider: 'musicbrainz',
        source: 'Series relationship',
        seriesId: row.seriesId,
        entityId: member.id,
        entityType:
          member.entityType === 'release' ? 'release' : 'release_group',
        relationId: member.relationId,
        rosterPage: Math.ceil(row.member.ordinal / seriesMemberPageSize),
        rank: member.number,
        sourceOrder: member.sourceOrder,
        sourcePosition: member.sourcePosition,
        ended: member.ended,
        explanation: member.matchReason,
        revision: seriesRevision(row),
        snapshotDate: row.snapshotDate,
      },
    ],
  }
}

async function linkedMemberships(albumId: string, page: number) {
  const rows = await seriesMembersOfAlbum(albumId)
    .orderBy(
      asc(musicBrainzSeries.name),
      asc(musicBrainzSeries.id),
      asc(typedSeriesMember.ordinal),
    )
    .limit(seriesMemberPageSize + 1)
    .offset((page - 1) * seriesMemberPageSize)
  return {
    items: rows.slice(0, seriesMemberPageSize).map(passMembership),
    hasMore: rows.length > seriesMemberPageSize,
  }
}

/** The relationship the album was opened from, even when it is on a later page. */
async function originatingMembership(
  albumId: string,
  query: Query,
): Promise<AlbumCollectionMembership[]> {
  if (query.page !== 1 || !query.seriesId || !query.seriesRelation) return []
  const rows = await seriesMembersOfAlbum(
    albumId,
    and(
      eq(typedSeriesMember.seriesId, query.seriesId),
      eq(typedSeriesMember.relationId, query.seriesRelation),
    ),
  )
  return rows.map(passMembership)
}

export async function listAlbumCollectionMemberships(
  albumId: string,
  query: Query,
) {
  const [stored, indexed, origin] = await Promise.all([
    query.page === 1 ? storedCollectionMemberships(albumId) : [],
    linkedMemberships(albumId, query.page),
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
