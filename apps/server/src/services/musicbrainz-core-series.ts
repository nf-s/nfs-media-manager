import { and, eq, inArray, isNotNull, sql } from 'drizzle-orm'
import { z } from 'zod'
import {
  MusicBrainzCoreEvidenceSchema,
  MusicBrainzIdSchema,
} from '@repo/schemas/musicbrainz-core'
import { db } from '@/lib/db'
import { readMusicBrainzSeriesMemberships } from '@/plugins/builtin/musicbrainz-series'
import {
  mediaItem,
  musicBrainzCoreMatch,
  providerCurrentState,
} from '@/schemas/db'
import { coreProvider } from './musicbrainz-core-match'

type Database = typeof db
const albumRecord = z.object({
  group: z.object({ id: MusicBrainzIdSchema }).passthrough(),
})

/** Use only the release group proved by the accepted album match. */
function coreSeriesMemberships(record: unknown, evidence: unknown) {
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
