import { z } from 'zod'
import type { CreditSchema } from './common'
import {
  MusicBrainzCoreAlbumPinSchema,
  MusicBrainzIdSchema,
} from './musicbrainz-core'

export const coreSeriesCreditsMetadataKey =
  'plugin.musicbrainz-core.seriesCredits'

/**
 * Credits pinned to the source that wrote them: the Core mirror (with its
 * commit) or the local MusicBrainz database (without one).
 */
export const MusicBrainzCoreSeriesCreditsSchema =
  MusicBrainzCoreAlbumPinSchema.pick({
    revision: true,
    snapshotDate: true,
    mirrorCommit: true,
  })
    .required({ revision: true, snapshotDate: true })
    .extend({
      credits: z.array(
        z.object({
          name: z.string().refine((name) => name.trim().length > 0),
          musicbrainzId: MusicBrainzIdSchema,
          billingOrder: z.number().int().nonnegative(),
        }),
      ),
    })

export type MusicBrainzCoreSeriesCredits = z.infer<
  typeof MusicBrainzCoreSeriesCreditsSchema
>

export function readCoreSeriesArtistCredits(value: unknown) {
  return MusicBrainzCoreSeriesCreditsSchema.safeParse(value).data
}

type Credit = z.infer<typeof CreditSchema>

/** Local credits keep their links and take precedence at their own billing positions. */
export function albumDisplayArtists(item: {
  credits: Credit[]
  sourceArtistCredits?: MusicBrainzCoreSeriesCredits
}): Credit[] {
  const artists = item.credits.filter((credit) => credit.role === 'artist')
  if (!item.sourceArtistCredits) return artists
  const linkedPositions = new Set(
    artists.map(({ billingOrder }) => billingOrder),
  )
  return [
    ...artists,
    ...item.sourceArtistCredits.credits
      .filter(({ billingOrder }) => !linkedPositions.has(billingOrder))
      .map(({ name, billingOrder }) => ({
        id: null,
        role: 'artist',
        name,
        billingOrder,
      })),
  ].sort(
    (left, right) =>
      left.billingOrder - right.billingOrder ||
      left.name.localeCompare(right.name),
  )
}
