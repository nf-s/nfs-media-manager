import {
  and,
  asc,
  count,
  desc,
  eq,
  gt,
  inArray,
  sql,
  type SQL,
} from 'drizzle-orm'
import type { z } from 'zod'
import { JsonValueSchema } from '@repo/media-plugin-sdk'
import {
  SPOTIFY_SAVED_ALBUM_TASK,
  type SpotifySavedAlbumListQuerySchema,
} from '@repo/schemas/spotify'
import { db } from '@/lib/db'
import { ServerError } from '@/lib/error'
import {
  normalizeSpotifyAlbum,
  type SpotifySavedPageSchema,
} from '@/lib/spotify-api'
import {
  catalogMediaAlias,
  mediaItem,
  scrapeJob,
  spotifySavedAlbum,
  spotifySavedAlbumSchedule,
} from '@/schemas/db'
import { lockLibraryTrackWrites } from './album-library-tracks'
import { observeSavedAlbumReleases } from './album-import-observations'
import {
  promoteCatalogMediaInTransaction,
  resolveCatalogReferences,
} from './catalog-discoveries'
import { latestCatalogResponseId } from './music-catalog-observations'
import { applyProviderResultInTransaction } from './provider-state'
import { currentSchedule } from './spotify-saved-album-schedule'

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0]
const catalogId = sql<string>`coalesce(${catalogMediaAlias.mediaItemId}, ${spotifySavedAlbum.mediaItemId})`
const visibleAlbum = and(
  eq(mediaItem.id, catalogId),
  eq(mediaItem.mediaType, 'album'),
  sql`${mediaItem.metadata}->>'legacyHidden' is distinct from 'true'`,
)

export async function saveSpotifySavedAlbumJobPage(
  userId: string,
  jobId: string,
  page: z.infer<typeof SpotifySavedPageSchema>,
  autoImportSince?: string,
) {
  await db.transaction(async (tx) => {
    const [active] = await tx
      .select({ id: scrapeJob.id })
      .from(scrapeJob)
      .where(
        and(
          eq(scrapeJob.id, jobId),
          eq(scrapeJob.status, 'running'),
          eq(scrapeJob.requestedByUserId, userId),
          sql`${scrapeJob.options}->>'task' = ${SPOTIFY_SAVED_ALBUM_TASK}`,
        ),
      )
      .for('update')
    if (!active) return
    if (autoImportSince) {
      const [schedule] = await tx
        .select({ userId: spotifySavedAlbumSchedule.userId })
        .from(spotifySavedAlbumSchedule)
        .where(currentSchedule(userId, autoImportSince))
        .for('share')
      if (!schedule) return
    }
    const ids = await observeSavedAlbumReleases(tx, page, {
      operation: SPOTIFY_SAVED_ALBUM_TASK,
      occurrencePrefix: jobId,
      jobId,
      responseId: await latestCatalogResponseId(tx, jobId, 'spotify'),
    })
    const rows = page.items.map(({ added_at, album }) => {
      const mediaItemId = ids.get(album.id)
      if (!mediaItemId)
        throw new Error('Spotify album was not saved in the catalog.')
      return {
        userId,
        spotifyId: album.id,
        mediaItemId,
        dateAdded: new Date(added_at),
        artists: album.artists.map(({ name }) => name),
        payload: JsonValueSchema.parse(album),
      }
    })
    if (rows.length)
      await tx
        .insert(spotifySavedAlbum)
        .values(rows)
        .onConflictDoUpdate({
          target: [spotifySavedAlbum.userId, spotifySavedAlbum.spotifyId],
          set: {
            mediaItemId: sql`excluded.media_item_id`,
            dateAdded: sql`excluded.date_added`,
            artists: sql`excluded.artists`,
            payload: sql`excluded.payload`,
          },
          setWhere: sql`(${spotifySavedAlbum.mediaItemId}, ${spotifySavedAlbum.dateAdded}, ${spotifySavedAlbum.payload})
            is distinct from (excluded.media_item_id, excluded.date_added, excluded.payload)`,
        })
    if (autoImportSince && rows.length) {
      const pending = await tx
        .select({ spotifyId: spotifySavedAlbum.spotifyId })
        .from(spotifySavedAlbum)
        .where(
          and(
            eq(spotifySavedAlbum.userId, userId),
            inArray(
              spotifySavedAlbum.spotifyId,
              rows.map((r) => r.spotifyId),
            ),
            gt(spotifySavedAlbum.dateAdded, new Date(autoImportSince)),
            sql`${spotifySavedAlbum.autoImportedSavedAt} is distinct from ${spotifySavedAlbum.dateAdded}`,
          ),
        )
      for (const { spotifyId } of pending)
        await promoteStoredSpotifySavedAlbum(tx, userId, spotifyId)
      if (pending.length)
        await tx
          .update(spotifySavedAlbum)
          .set({ autoImportedSavedAt: sql`${spotifySavedAlbum.dateAdded}` })
          .where(
            and(
              eq(spotifySavedAlbum.userId, userId),
              inArray(
                spotifySavedAlbum.spotifyId,
                pending.map((r) => r.spotifyId),
              ),
            ),
          )
    }
  })
}

function savedAlbumRows(where: SQL | undefined) {
  return db
    .select({
      spotifyId: spotifySavedAlbum.spotifyId,
      mediaItemId: mediaItem.id,
      title: mediaItem.title,
      artists: spotifySavedAlbum.artists,
      dateAdded: spotifySavedAlbum.dateAdded,
      inLibrary: mediaItem.inLibrary,
    })
    .from(spotifySavedAlbum)
    .leftJoin(
      catalogMediaAlias,
      eq(catalogMediaAlias.aliasId, spotifySavedAlbum.mediaItemId),
    )
    .innerJoin(mediaItem, visibleAlbum)
    .where(where)
}

export function listStoredSpotifySavedAlbums(
  userId: string,
  spotifyIds: string[],
) {
  return savedAlbumRows(
    and(
      eq(spotifySavedAlbum.userId, userId),
      inArray(spotifySavedAlbum.spotifyId, spotifyIds),
    ),
  )
}

export async function pageSpotifySavedAlbums(
  userId: string,
  query: z.infer<typeof SpotifySavedAlbumListQuerySchema>,
) {
  const artists = sql<string>`array_to_string(${spotifySavedAlbum.artists}, ', ')`
  const where = and(
    eq(spotifySavedAlbum.userId, userId),
    query.membership === 'all'
      ? undefined
      : eq(mediaItem.inLibrary, query.membership === 'library'),
    query.q
      ? sql`strpos(lower(concat_ws(' ', ${mediaItem.title}, ${artists}, ${spotifySavedAlbum.spotifyId})), lower(${query.q})) > 0`
      : undefined,
  )
  const order = query.direction === 'asc' ? asc : desc
  const column = {
    dateAdded: spotifySavedAlbum.dateAdded,
    title: sql`lower(${mediaItem.title})`,
    artists: sql`lower(${artists})`,
    inLibrary: mediaItem.inLibrary,
  }[query.sort]
  const [rows, [total]] = await Promise.all([
    savedAlbumRows(where)
      .orderBy(order(column), spotifySavedAlbum.spotifyId)
      .limit(query.size)
      .offset((query.page - 1) * query.size),
    db
      .select({ count: count() })
      .from(spotifySavedAlbum)
      .leftJoin(
        catalogMediaAlias,
        eq(catalogMediaAlias.aliasId, spotifySavedAlbum.mediaItemId),
      )
      .innerJoin(mediaItem, visibleAlbum)
      .where(where),
  ])
  const totalCount = total?.count ?? 0
  return {
    page: query.page,
    size: query.size,
    totalCount,
    pageCount: Math.ceil(totalCount / query.size),
    items: rows.map((row) => ({
      ...row,
      dateAdded: row.dateAdded.toISOString(),
    })),
  }
}

export async function promoteStoredSpotifySavedAlbum(
  tx: Transaction,
  ownerId: string,
  spotifyId: string,
) {
  await lockLibraryTrackWrites(tx)
  const [row] = await tx
    .select({
      id: mediaItem.id,
      title: mediaItem.title,
      inLibrary: mediaItem.inLibrary,
      dateAdded: spotifySavedAlbum.dateAdded,
      payload: spotifySavedAlbum.payload,
    })
    .from(spotifySavedAlbum)
    .leftJoin(
      catalogMediaAlias,
      eq(catalogMediaAlias.aliasId, spotifySavedAlbum.mediaItemId),
    )
    .innerJoin(mediaItem, visibleAlbum)
    .where(
      and(
        eq(spotifySavedAlbum.userId, ownerId),
        eq(spotifySavedAlbum.spotifyId, spotifyId),
      ),
    )
  if (!row)
    throw new ServerError({
      statusCode: 422,
      message: 'Selected Spotify album is unavailable.',
    })
  if (row.inLibrary) return { id: row.id, created: false }
  const matches = await resolveCatalogReferences(tx, [
    {
      kind: 'album',
      title: row.title,
      provider: 'spotify',
      referenceType: 'spotify',
      externalId: spotifyId,
    },
  ])
  if (!matches.get(spotifyId)?.references.has(row.id))
    throw new ServerError({
      statusCode: 409,
      message: 'The Spotify album match changed. Scan saved albums again.',
    })
  const { payload, normalized } = normalizeSpotifyAlbum(
    row.payload,
    row.dateAdded.toISOString(),
  )
  const added = await promoteCatalogMediaInTransaction(tx, row.id, ownerId)
  if (added.created)
    await applyProviderResultInTransaction(
      {
        mediaItemId: row.id,
        mediaType: 'album',
        provider: 'spotify',
        source: 'file-import',
        payload: { source: 'Spotify saved albums', data: payload },
        normalized,
      },
      tx,
    )
  return { id: row.id, created: added.created }
}
