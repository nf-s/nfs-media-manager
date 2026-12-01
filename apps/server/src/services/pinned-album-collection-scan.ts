import { createHash } from 'node:crypto'
import { and, eq, inArray } from 'drizzle-orm'
import { z } from 'zod'
import { AlbumCollectionProviderPageSchema } from '@repo/media-plugin-sdk'
import { ProviderResponseCaptureSchema } from '@repo/schemas/provider-response'
import {
  coreSeriesCoverArtUrl,
  SeriesMemberRosterPageSchema,
} from '@repo/schemas/musicbrainz-series-directory'
import { db } from '@/lib/db'
import { musicBrainzSeries, providerResponse } from '@/schemas/db'
import { readPinnedSeriesRosterPage } from './pinned-series-roster'
import { saveProviderResponseCapture } from './provider-response-history'

export const PinnedCollectionScanPageSchema =
  AlbumCollectionProviderPageSchema.extend({
    core: z
      .object({
        revision: z.string(),
        snapshotDate: z.iso.date(),
        mirrorCommit: z.string().regex(/^[a-f0-9]{40}$/),
        roster: SeriesMemberRosterPageSchema,
      })
      .optional(),
  })

export type CollectionScanPage = z.infer<typeof PinnedCollectionScanPageSchema>
export type CoreCollectionPage = NonNullable<CollectionScanPage['core']>
const numericRank = z.number().int().nonnegative().max(2_147_483_647)

export async function isPinnedAlbumSeries(id: string) {
  const [series] = await db
    .select({ id: musicBrainzSeries.id })
    .from(musicBrainzSeries)
    .where(
      and(
        eq(musicBrainzSeries.id, id),
        inArray(musicBrainzSeries.entityType, ['release', 'release_group']),
      ),
    )
  return Boolean(series)
}

export async function readCoreCollectionScanPage(id: string, page: number) {
  return coreCollectionScanPageFromRoster(
    await readPinnedSeriesRosterPage(id, page),
  )
}

export function coreCollectionScanPageFromRoster({
  series,
  roster,
  revision,
  snapshotDate,
}: {
  series: { id: string; entityType: string; name: string; revision: string }
  roster: z.infer<typeof SeriesMemberRosterPageSchema>
  revision: string
  snapshotDate: string
}) {
  const { id } = series
  if (!/-v[34]$/.test(revision))
    throw new Error('The pinned MusicBrainz series lacks import metadata.')
  const entityType = series.entityType
  if (
    (entityType !== 'release_group' && entityType !== 'release') ||
    roster.members.some((member) => member.entityType !== entityType)
  )
    throw new Error('The pinned series has invalid album member types.')
  return PinnedCollectionScanPageSchema.parse({
    externalId: id,
    sourceUrl: `https://musicbrainz.org/series/${id}`,
    referenceType: entityType === 'release' ? 'release' : 'release-group',
    name: series.name,
    page: roster.page,
    pages: Math.ceil(roster.total / roster.pageSize),
    totalGroups: roster.total,
    groups: roster.members.map((member) => ({
      externalId: member.id,
      title: member.title,
      artists: member.artistCredits?.map(({ name }) => name) ?? [],
      year: member.releaseDate
        ? Number(member.releaseDate.slice(0, 4))
        : undefined,
      artworkUrl: coreSeriesCoverArtUrl(member) ?? undefined,
      position: /^\d+$/.test(member.number ?? '')
        ? (numericRank.safeParse(Number(member.number)).data ?? 0)
        : 0,
      torrents: [],
    })),
    core: { revision, snapshotDate, mirrorCommit: series.revision, roster },
  })
}

export function coreSeriesScanReceiptInput(
  jobId: string,
  page: CollectionScanPage,
) {
  const { core } = page
  if (!core) throw new Error('The collection page has no pinned source proof.')
  return {
    jobId,
    jobProvider: 'musicbrainz',
    provider: 'musicbrainz-core',
    attempt: 1,
    capture: ProviderResponseCaptureSchema.parse({
      ordinal: page.page,
      phase: 'task',
      request: {
        method: 'GET',
        url: null,
        key: createHash('sha256')
          .update(
            JSON.stringify([core.revision, core.roster.seriesId, page.page]),
          )
          .digest('hex'),
      },
      response: {
        status: 200,
        receivedAt: new Date().toISOString(),
        contentType: 'application/json',
        body: { state: 'captured', text: JSON.stringify(core) },
      },
    }),
  }
}

export async function saveCoreSeriesScanReceipt(
  jobId: string,
  page: CollectionScanPage,
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
) {
  await saveProviderResponseCapture(coreSeriesScanReceiptInput(jobId, page), tx)
  const [receipt] = await tx
    .select({ id: providerResponse.id })
    .from(providerResponse)
    .where(
      and(
        eq(providerResponse.jobId, jobId),
        eq(providerResponse.provider, 'musicbrainz-core'),
        eq(providerResponse.ordinal, page.page),
        eq(providerResponse.status, 200),
        eq(providerResponse.bodyState, 'captured'),
      ),
    )
  if (!receipt) throw new Error('The pinned series page was not retained.')
  return receipt.id
}
