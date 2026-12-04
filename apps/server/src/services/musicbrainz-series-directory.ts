import {
  and,
  asc,
  count,
  eq,
  getTableColumns,
  ilike,
  inArray,
  or,
  sql,
} from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import type { SeriesDirectoryQuery } from '@repo/schemas/musicbrainz-series-directory'
import { db } from '@/lib/db'
import { ServerError } from '@/lib/error'
import {
  musicBrainzSeries as series,
  musicBrainzSeriesRelationship as edge,
  playlist,
} from '@/schemas/db'

const collection = and(
  eq(playlist.kind, 'collection'),
  eq(playlist.catalogProvider, 'musicbrainz'),
  eq(playlist.catalogExternalId, series.id),
)
function rows() {
  return db
    .select({ ...getTableColumns(series), collectionId: playlist.id })
    .from(series)
    .leftJoin(playlist, collection)
}

export async function browseMusicBrainzSeries({
  q,
  type,
  page,
  size,
}: SeriesDirectoryQuery) {
  const pattern = '%' + q.replace(/[\\%_]/g, '\\$&') + '%'
  const where = and(
    type ? eq(series.type, type) : undefined,
    q
      ? or(
          eq(series.id, q.toLowerCase()),
          ilike(series.name, pattern),
          ilike(series.disambiguation, pattern),
          sql`exists(select from unnest(${series.aliases}) a where a ilike ${pattern})`,
        )
      : undefined,
  )
  const [items, [total], types] = await Promise.all([
    rows()
      .where(where)
      .orderBy(asc(series.name), asc(series.id))
      .limit(size)
      .offset((page - 1) * size),
    db.select({ n: count() }).from(series).where(where),
    db
      .select({ name: series.type, count: count() })
      .from(series)
      .groupBy(series.type)
      .orderBy(series.type),
  ])
  return { items, total: total?.n ?? 0, types, page }
}

export async function requireMusicBrainzSeries(id: string) {
  const [item] = await rows().where(eq(series.id, id))
  if (!item)
    throw new ServerError({ statusCode: 404, message: 'Series not found' })
  return item
}

/** An album series and the collection the series pass keeps for it. Older
 * links name the series as `core-series:<MBID>`. */
export async function requireSavedAlbumSeries(collectionId: string) {
  const [item] = await rows().where(
    and(
      collectionId.startsWith('core-series:')
        ? eq(series.id, collectionId.slice('core-series:'.length))
        : eq(playlist.id, collectionId),
      inArray(series.entityType, ['release_group', 'release']),
    ),
  )
  if (!item?.collectionId)
    throw new ServerError({
      statusCode: 404,
      message: 'MusicBrainz album series collection not found',
    })
  return { ...item, collectionId: item.collectionId }
}

export async function getMusicBrainzSeries(id: string) {
  const item = await requireMusicBrainzSeries(id)
  const other = alias(series, 'related_series')
  const edges = await db
    .select({
      ...getTableColumns(edge),
      relatedId: other.id,
      relatedName: other.name,
      relatedType: other.type,
    })
    .from(edge)
    .innerJoin(
      other,
      eq(
        other.id,
        sql`case when ${edge.source} = ${id} then ${edge.target} else ${edge.source} end`,
      ),
    )
    .where(or(eq(edge.source, id), eq(edge.target, id)))
    .orderBy(asc(edge.type), asc(edge.linkOrder), asc(other.name), asc(edge.id))
  return {
    ...item,
    relationships: edges.map((row) => {
      const direction: 'forward' | 'reverse' =
        row.source === id ? 'forward' : 'reverse'
      const relativeRole = relatedSeriesRole(row.typeId, direction)
      return { ...row, direction, relativeRole, label: row[direction] }
    }),
  }
}

/** MusicBrainz gives these two structural types opposite forward directions. */
export function relatedSeriesRole(
  typeId: string,
  direction: 'forward' | 'reverse',
): 'child' | 'parent' | null {
  if (typeId === 'a3af4c16-de83-4d63-b9b8-77e074c9babe')
    return direction === 'forward' ? 'child' : 'parent'
  if (typeId === '8fe04b66-fe39-40ce-a28f-76b816d3f55a')
    return direction === 'forward' ? 'parent' : 'child'
  return null
}
