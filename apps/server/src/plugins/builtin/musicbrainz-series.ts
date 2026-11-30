import {
  AlbumCollectionProviderPageSchema,
  type AlbumCollectionGroup,
} from '@repo/media-plugin-sdk'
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
const ToGroupSchema = PartOfSeriesSchema.extend({
  direction: z.literal('backward'),
  'target-type': z.enum(['release_group', 'release-group']),
})
const SeriesLookupSchema = SeriesIdentitySchema.extend({
  relations: z.array(z.unknown()),
})
const AlbumSeriesPayloadSchema = z.object({
  releaseGroup: MusicBrainzReleaseGroupSchema.extend({
    relations: z.array(z.unknown()).optional(),
  }),
})
const GroupInSeriesSchema = MusicBrainzReleaseGroupSchema.pick({
  id: true,
  title: true,
  'artist-credit': true,
  'first-release-date': true,
  'primary-type': true,
}).partial({ 'artist-credit': true })
const GroupTargetSchema = z.object({
  release_group: GroupInSeriesSchema.optional(),
  'release-group': GroupInSeriesSchema.optional(),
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

export function readMusicBrainzSeriesPage(
  externalId: string,
  payload: unknown,
) {
  const series = SeriesLookupSchema.parse(payload)
  if (series.id.toLowerCase() !== externalId.toLowerCase())
    throw new Error('MusicBrainz returned a different series.')

  const groups: AlbumCollectionGroup[] = []
  const ids = new Set<string>()
  for (const raw of series.relations) {
    const relation = ToGroupSchema.safeParse(raw)
    if (!relation.success) continue
    const group = GroupTargetSchema.parse(raw)[relation.data['target-type']]
    if (!group)
      throw new Error(
        'MusicBrainz returned a series member without a release group.',
      )
    const groupId = group.id.toLowerCase()
    if (ids.has(groupId))
      throw new Error(
        'MusicBrainz returned a release group more than once in the series.',
      )
    ids.add(groupId)
    const year = Number(
      /^(\d{4})(?:-|$)/.exec(group['first-release-date'] ?? '')?.[1],
    )
    groups.push({
      externalId: groupId,
      title: group.title,
      artists: (group['artist-credit'] ?? []).map(
        (credit) => credit.name ?? credit.artist.name,
      ),
      ...(year > 0 ? { year } : {}),
      ...(group['primary-type'] ? { releaseType: group['primary-type'] } : {}),
      position: positionInSeries(relation.data),
      torrents: [],
    })
  }
  groups.sort(
    (a, b) =>
      (a.position || Number.MAX_SAFE_INTEGER) -
        (b.position || Number.MAX_SAFE_INTEGER) ||
      a.externalId.localeCompare(b.externalId),
  )
  return AlbumCollectionProviderPageSchema.parse({
    externalId,
    referenceType: 'release-group',
    name: series.name,
    page: 1,
    pages: groups.length ? 1 : 0,
    groupIds: groups.map((group) => group.externalId),
    totalGroups: groups.length,
    groups,
  })
}
