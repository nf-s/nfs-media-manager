import { lockLibraryTrackWrites } from '@/services/library-write-coordination'
import {
  and,
  asc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  notInArray,
  sql,
} from 'drizzle-orm'
import { z } from 'zod'
import {
  MusicBrainzCoreEvidenceSchema,
  MusicBrainzIdSchema,
} from '@repo/schemas/musicbrainz-core'
import { db } from '@/lib/db'
import { nativeCollectionId } from '@/lib/media-utils'
import { readMusicBrainzSeriesMemberships } from '@/plugins/builtin/musicbrainz-series'
import {
  mediaItem,
  musicBrainzCoreMatch,
  playlist,
  playlistItem,
  providerCurrentState,
} from '@/schemas/db'
import { coreProvider } from './musicbrainz-core-match'

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0]
type Database = typeof db | Transaction
const albumRecord = z.object({
  group: z.object({ id: MusicBrainzIdSchema }).passthrough(),
})

/** Use only the release group proved by the accepted album match. */
export function coreSeriesMemberships(record: unknown, evidence: unknown) {
  const album = albumRecord.safeParse(record).data
  const identities =
    MusicBrainzCoreEvidenceSchema.safeParse(evidence).data?.identities
  if (
    !album ||
    !identities?.some(
      ({ provider, referenceType, externalId }) =>
        provider === 'musicbrainz' &&
        referenceType === 'release-group' &&
        externalId.toLowerCase() === album.group.id,
    )
  )
    return null
  return {
    groupId: album.group.id,
    memberships: readMusicBrainzSeriesMemberships({
      releaseGroup: album.group,
    }),
  }
}

function acceptedAlbumSeries(database: Database) {
  return database
    .select({
      id: mediaItem.id,
      updatedAt: musicBrainzCoreMatch.updatedAt,
      snapshotId: providerCurrentState.latestSnapshotId,
      record: sql<unknown>`${providerCurrentState.payload}->'record'`,
      evidence: musicBrainzCoreMatch.evidence,
    })
    .from(musicBrainzCoreMatch)
    .innerJoin(
      mediaItem,
      and(
        eq(mediaItem.id, musicBrainzCoreMatch.mediaItemId),
        eq(mediaItem.mediaType, 'album'),
        sql`${mediaItem.metadata}->>'legacyHidden' is distinct from 'true'`,
      ),
    )
    .innerJoin(
      providerCurrentState,
      and(
        eq(providerCurrentState.mediaItemId, mediaItem.id),
        eq(providerCurrentState.provider, coreProvider),
        eq(providerCurrentState.status, 'ready'),
        inArray(musicBrainzCoreMatch.status, ['automatic', 'manual']),
        isNotNull(providerCurrentState.latestSnapshotId),
      ),
    )
    .$dynamic()
}

export async function listStoredCoreSeries(albumId: string) {
  const [row] = await acceptedAlbumSeries(db).where(eq(mediaItem.id, albumId))
  return (
    row && {
      updatedAt: row.updatedAt.toISOString(),
      memberships:
        coreSeriesMemberships(row.record, row.evidence)?.memberships ?? [],
    }
  )
}

export async function removeCoreSeriesMemberships(
  tx: Transaction,
  albumId: string,
  keepCollections: string[] = [],
) {
  await tx
    .delete(playlistItem)
    .where(
      and(
        eq(playlistItem.mediaItemId, albumId),
        isNotNull(playlistItem.musicBrainzCoreSnapshotId),
        keepCollections.length
          ? notInArray(playlistItem.playlistId, keepCollections)
          : undefined,
      ),
    )
}

/** Store membership for the already matched album only. The catalogue write lock serializes publication. */
export async function reconcileCoreSeriesMemberships(
  tx: Transaction,
  albumId: string,
  snapshotId: string,
  series: ReturnType<typeof coreSeriesMemberships>,
) {
  if (!series?.memberships.length)
    return removeCoreSeriesMemberships(tx, albumId)
  const { groupId, memberships } = series

  // A saved album read establishes its own series list, including an empty list.
  const [independentAlbumRead] = await tx
    .select({ id: providerCurrentState.id })
    .from(providerCurrentState)
    .where(
      and(
        eq(providerCurrentState.mediaItemId, albumId),
        eq(providerCurrentState.provider, 'musicbrainz'),
        eq(providerCurrentState.status, 'ready'),
        sql`lower(${providerCurrentState.payload} #>> '{releaseGroup,id}') = ${groupId}`,
        sql`jsonb_typeof(${providerCurrentState.normalizedData} #> '{mediaPatch,metadata,plugin.musicbrainz.details,collections}') = 'array'`,
      ),
    )
    .limit(1)
  if (independentAlbumRead) return removeCoreSeriesMemberships(tx, albumId)

  await tx
    .insert(playlist)
    .values(
      memberships.map(({ id, name }): typeof playlist.$inferInsert => ({
        id: nativeCollectionId('musicbrainz', id),
        name,
        kind: 'collection',
        catalogProvider: 'musicbrainz',
        catalogExternalId: id,
      })),
    )
    .onConflictDoNothing()

  // A completed scan already established the collection's members and order.
  const collections = await tx
    .select({
      id: playlist.id,
      externalId: playlist.catalogExternalId,
    })
    .from(playlist)
    .where(
      and(
        eq(playlist.kind, 'collection'),
        eq(playlist.catalogProvider, 'musicbrainz'),
        isNull(playlist.checkedAt),
        inArray(
          playlist.catalogExternalId,
          memberships.map(({ id }) => id),
        ),
      ),
    )
  const positions = new Map(
    memberships.map(({ id, position }) => [id, position]),
  )
  const rows = collections.map(({ id, externalId }) => ({
    playlistId: id,
    mediaItemId: albumId,
    position: positions.get(externalId ?? '') ?? 0,
    admitsToLibrary: false,
    musicBrainzCoreSnapshotId: snapshotId,
  }))
  if (rows.length)
    await tx
      .insert(playlistItem)
      .values(rows)
      .onConflictDoUpdate({
        target: [playlistItem.playlistId, playlistItem.mediaItemId],
        set: {
          position: sql`excluded.position`,
          musicBrainzCoreSnapshotId: sql`excluded.musicbrainz_core_snapshot_id`,
        },
        setWhere: and(
          isNotNull(playlistItem.musicBrainzCoreSnapshotId),
          sql`(${playlistItem.position}, ${playlistItem.musicBrainzCoreSnapshotId})
          is distinct from (excluded.position, excluded.musicbrainz_core_snapshot_id)`,
        ),
      })
  await removeCoreSeriesMemberships(
    tx,
    albumId,
    collections.map(({ id }) => id),
  )
}

export const CoreSeriesBackfillPageSchema = z.object({
  after: z.string().min(1).optional(),
  limit: z.number().int().min(1).max(100),
  apply: z.boolean(),
})

/** Reconcile a bounded page of matches already saved before series publication was added. */
export async function backfillCoreSeriesPage(
  options: z.infer<typeof CoreSeriesBackfillPageSchema>,
) {
  const { after, limit, apply } = CoreSeriesBackfillPageSchema.parse(options)
  return db.transaction(async (tx) => {
    if (apply) await lockLibraryTrackWrites(tx)
    const page = await acceptedAlbumSeries(tx)
      .where(after ? gt(mediaItem.id, after) : undefined)
      .orderBy(asc(mediaItem.id))
      .limit(limit)
    let membershipsSeen = 0
    for (const row of page) {
      const series = coreSeriesMemberships(row.record, row.evidence)
      membershipsSeen += series?.memberships.length ?? 0
      if (apply && row.snapshotId)
        await reconcileCoreSeriesMemberships(tx, row.id, row.snapshotId, series)
    }
    return {
      scanned: page.length,
      membershipsSeen,
      nextCursor: page.length === limit ? (page.at(-1)?.id ?? null) : null,
    }
  })
}
