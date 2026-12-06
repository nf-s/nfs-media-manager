import { and, asc, eq, getTableColumns, inArray, or, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import { parseSeriesCollectionId } from '@repo/schemas/musicbrainz-series-directory'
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

/**
 * The ID and name of each series that a list of collection detail IDs names
 * alone, under the ID as it was requested.
 */
export function seriesCollectionTitles(ids: readonly string[]) {
  const named = ids.flatMap((id) => {
    const seriesId = parseSeriesCollectionId(id)
    return seriesId ? [{ id, seriesId }] : []
  })
  return sql`select r.id, s.name as title
    from unnest(${sql.param(named.map(({ id }) => id))}::text[],
      ${sql.param(named.map(({ seriesId }) => seriesId))}::text[]) r(id, series_id)
    join musicbrainz_series s on s.id = r.series_id`
}

export async function requireMusicBrainzSeries(id: string) {
  const [item] = await rows().where(eq(series.id, id))
  if (!item)
    throw new ServerError({ statusCode: 404, message: 'Series not found' })
  return item
}

/** An album series and the collection the series pass keeps for it, by the
 * collection's ID or an ID that names the series alone. */
export async function requireSavedAlbumSeries(collectionId: string) {
  const seriesId = parseSeriesCollectionId(collectionId)
  const [item] = await rows().where(
    and(
      seriesId ? eq(series.id, seriesId) : eq(playlist.id, collectionId),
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
  const relatedCollection = alias(playlist, 'related_collection')
  const edges = await db
    .select({
      ...getTableColumns(edge),
      relatedId: other.id,
      relatedName: other.name,
      relatedType: other.type,
      relatedCollectionId: relatedCollection.id,
    })
    .from(edge)
    .innerJoin(
      other,
      eq(
        other.id,
        sql`case when ${edge.source} = ${id} then ${edge.target} else ${edge.source} end`,
      ),
    )
    .leftJoin(
      relatedCollection,
      and(
        eq(relatedCollection.kind, 'collection'),
        eq(relatedCollection.catalogProvider, 'musicbrainz'),
        eq(relatedCollection.catalogExternalId, other.id),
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
