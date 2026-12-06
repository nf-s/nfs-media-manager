import { z } from 'zod'
import {
  SeriesMemberRosterPageSchema,
  type SeriesMember,
  type SeriesMemberEntityType,
} from '@repo/schemas/musicbrainz-series-directory'

const SeriesAlbumReferenceSchema = z.object({
  seriesId: z.uuid(),
  relationId: z
    .string()
    .regex(/^[1-9]\d*$/)
    .pipe(z.coerce.number<string>().int()),
})

export type SeriesAlbumReference = z.output<typeof SeriesAlbumReferenceSchema>

export function parseSeriesAlbumDetailId(
  id: string,
): SeriesAlbumReference | null {
  const [seriesId, relationId, extra] = id.split(':')
  if (extra !== undefined) return null
  return (
    SeriesAlbumReferenceSchema.safeParse({ seriesId, relationId }).data ?? null
  )
}

export function seriesRosterPage(position: number) {
  return Math.ceil(position / SeriesMemberRosterPageSchema.shape.pageSize.value)
}

export function seriesAlbumMemberDestination(
  seriesId: string,
  member: SeriesMember,
  page: number,
): {
  kind: 'album' | 'musicbrainz-series-album'
  id: string
  detailView?: Record<string, string>
} {
  if (member.savedAlbumId)
    return {
      kind: 'album',
      id: member.savedAlbumId,
      detailView: member.matchId
        ? {
            seriesId,
            seriesPage: String(page),
            seriesRelation: String(member.relationId),
          }
        : undefined,
    }
  return {
    kind: 'musicbrainz-series-album',
    id: `${seriesId}:${member.relationId}`,
    detailView: { page: String(page) },
  }
}

export const seriesMemberHref = (
  member: Pick<SeriesMember, 'entityType' | 'id'>,
) =>
  `https://musicbrainz.org/${member.entityType.replace('_', '-')}/${member.id}`

const seriesCollectionPrefix = 'musicbrainz-series:'

/**
 * The collection detail ID of a series: its collection when it has one, or
 * `musicbrainz-series:<MBID>` for a series listed without a collection.
 */
export function seriesCollectionId(series: {
  id: string
  collectionId: string | null
}) {
  return series.collectionId ?? seriesCollectionPrefix + series.id
}

/** The series MBID of a collection detail ID that names a series alone. */
export function parseSeriesCollectionId(id: string) {
  if (!id.startsWith(seriesCollectionPrefix)) return null
  return (
    z.uuid().safeParse(id.slice(seriesCollectionPrefix.length)).data ?? null
  )
}

const entityLabels: Record<SeriesMemberEntityType, string> = {
  release_group: 'Release group',
  release: 'Release',
  recording: 'Recording',
  artist: 'Artist',
  work: 'Work',
  event: 'Event',
  series: 'Series',
}

/** A series or member entity type in words; unknown types are shown as stored. */
export function seriesEntityLabel(type: string) {
  const known = Object.entries(entityLabels).find(([key]) => key === type)
  return known ? known[1] : type
}

export const seriesHref = (id: string) => `https://musicbrainz.org/series/${id}`
