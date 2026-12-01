import { z } from 'zod'
import {
  SeriesMemberRosterPageSchema,
  type SeriesMember,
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
