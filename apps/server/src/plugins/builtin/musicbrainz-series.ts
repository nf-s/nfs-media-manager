import { z } from 'zod'
import { MusicBrainzReleaseGroupSchema } from '@/lib/album-provider-details'
import { AlbumMbidSchema } from './album-provider-helpers'

// https://musicbrainz.org/relationships/release_group-series
const PartOfSeriesSchema = z.object({
  type: z.literal('part of'),
  'type-id': z.literal('01018437-91d8-36b9-bf89-3f885d53b5bd'),
  'attribute-values': z.unknown().optional(),
})
const SeriesIdentitySchema = z.object({
  id: AlbumMbidSchema,
  name: z.string().trim().min(1),
  type: z
    .enum(['Release group series', 'Release group award', 'Podcast'])
    .optional(),
})
const ToSeriesSchema = PartOfSeriesSchema.extend({
  direction: z.literal('forward'),
  'target-type': z.literal('series'),
  series: SeriesIdentitySchema,
})
const AlbumSeriesPayloadSchema = z.object({
  releaseGroup: MusicBrainzReleaseGroupSchema.extend({
    relations: z.array(z.unknown()).optional(),
  }),
})
const OrdinalSchema = z.object({ number: z.string().trim().regex(/^\d+$/) })
const seriesRank = z.number().int().positive().max(2_147_483_647)

function positionInSeries(relation: z.infer<typeof PartOfSeriesSchema>) {
  // MusicBrainz keeps the supplied number and its internal ordering key separately.
  const number = OrdinalSchema.safeParse(relation['attribute-values']).data
    ?.number
  if (number === undefined) return 0
  return seriesRank.safeParse(Number(number)).data ?? 0
}

export function readMusicBrainzSeriesMemberships(payload: unknown) {
  const album = AlbumSeriesPayloadSchema.safeParse(payload)
  if (!album.success) return []
  const memberships = new Map<
    string,
    { id: string; name: string; position: number }
  >()
  for (const raw of album.data.releaseGroup.relations ?? []) {
    const relation = ToSeriesSchema.safeParse(raw)
    if (!relation.success) continue
    const { series } = relation.data
    const id = series.id.toLowerCase()
    const position = positionInSeries(relation.data)
    const previous = memberships.get(id)
    memberships.set(id, {
      id,
      name: series.name,
      position: previous && previous.position !== position ? 0 : position,
    })
  }
  return [...memberships.values()]
}
