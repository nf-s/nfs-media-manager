import { retainMixBillings } from './match-aliases'
import { and, desc, eq, sql } from 'drizzle-orm'
import { nanoid } from 'nanoid'
import { z } from 'zod'
import { ProviderRequestError } from '@repo/media-plugin-sdk'
import {
  MIX_METADATA_REFRESH_TASK as task,
  RefreshMixMetadataParamsSchema,
} from '@repo/schemas/subscriptions'
import { db } from '@/lib/db'
import { ServerError } from '@/lib/error'
import { readLotRadioEpisodeMetadata } from '@/lib/lotradio-api'
import { replaceMixDescription } from '@/lib/mix-description'
import { mixStationCapturePolicy } from '@/lib/mix-station-archive'
import { createProviderResponseRecorder } from '@/lib/provider-response-history'
import { readRinseEpisode } from '@/lib/rinse-api'
import { mixStationPlugins } from '@/plugins/builtin/mix-stations'
import {
  catalogObservation,
  providerResponse,
  scrapeJob,
  subscriptionItem,
  subscriptionSource,
} from '@/schemas/db'
import { observeCatalogOccurrences } from './catalog-discoveries'
import { withRunningJob, type TaskJobContext, type TaskJobResult } from './jobs'
import { createProviderRequest } from './provider-requests'
import { saveProviderResponseCapture } from './provider-response-history'
import {
  storedLotRadioEpisodeFields,
  storedMixEpisodeMetadata,
} from './stored-mix-episode-metadata'
import { subscriptionSearchVector } from './subscription-library'

type EpisodeMetadata = {
  description: string
  tags: string[]
  artists: string[]
}

const RefreshFields = z.object({
  tags: z.array(z.string()).nullable(),
  artists: z.array(z.string()).nullable(),
})
type RefreshFields = z.infer<typeof RefreshFields>

function sameNames(left: string[], right: string[]) {
  return (
    left.length === right.length &&
    left.every((name, index) => name === right[index])
  )
}

function lotRadioField(
  current: string[],
  detail: string[],
  episode: string[] | undefined,
  show: string[] | undefined,
  previousDetail: string[] | null | undefined,
) {
  if (episode?.length) return { names: episode, detail: null }
  const detailWasApplied = previousDetail && sameNames(current, previousDetail)
  if (!episode && current.length && !detailWasApplied)
    return { names: current, detail: null }
  if (detail.length) return { names: detail, detail }
  if (show?.length) return { names: show, detail: null }
  return { names: current, detail: detailWasApplied ? current : null }
}

export function stationEpisodeUrl(
  value: string | null,
  station: 'rinse' | 'lotradio',
) {
  if (!value || !URL.canParse(value)) return null
  const url = new URL(value)
  const path =
    station === 'rinse'
      ? /^\/episodes\/[a-zA-Z0-9_~-]+\/?$/
      : /^\/shows\/[a-zA-Z0-9_~-]+\/[a-zA-Z0-9_~-]+\/?$/
  return url.origin === mixStationPlugins[station].manifest.siteUrl &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash &&
    path.test(url.pathname)
    ? value
    : null
}

export const MixMetadataStationSchema = z.enum(['rinse', 'lotradio'])
const MixRefreshJobSchema = z.object({
  station: MixMetadataStationSchema,
  mixId: RefreshMixMetadataParamsSchema.shape.id,
})

async function readMixRefreshTarget(id: string) {
  if (!RefreshMixMetadataParamsSchema.safeParse({ id }).success)
    throw new ServerError({
      statusCode: 422,
      message: 'Expected a saved Rinse FM or The Lot Radio mix ID.',
    })

  const [item] = await db
    .select({
      type: subscriptionItem.type,
      url: subscriptionItem.url,
      sourceId: subscriptionItem.sourceId,
      revision: sql<string>`${subscriptionItem}.xmin::text`,
      tags: subscriptionItem.tags,
    })
    .from(subscriptionItem)
    .where(eq(subscriptionItem.id, id))
  if (
    !item ||
    (item.type !== 'rinse' && item.type !== 'lotradio') ||
    !id.startsWith(`${item.type}.`)
  )
    throw new ServerError({
      statusCode: 404,
      message: 'The saved mix was not found at the requested station.',
    })
  const station = MixMetadataStationSchema.parse(item.type)
  const url = stationEpisodeUrl(item.url, station)
  if (!url)
    throw new ServerError({
      statusCode: 422,
      message: 'The saved mix has no valid station episode URL.',
    })

  return { id, station, url, item }
}

export async function prepareMixMetadataRefresh(
  _userId: string | null,
  input: Record<string, unknown>,
) {
  const parsed = MixRefreshJobSchema.parse(input)
  const { station } = await readMixRefreshTarget(parsed.mixId)
  if (station !== parsed.station)
    throw new ServerError({
      statusCode: 422,
      message: 'The mix belongs to a different station.',
    })
  return { ...parsed, groupKey: parsed.mixId }
}

async function refreshMixInJob(
  jobId: string,
  { id, station, url, item }: Awaited<ReturnType<typeof readMixRefreshTarget>>,
  context?: TaskJobContext,
) {
  const record = createProviderResponseRecorder(
    (capture) =>
      saveProviderResponseCapture({
        jobId,
        provider: station,
        attempt: 1,
        capture,
      }),
    [],
    undefined,
    undefined,
    mixStationCapturePolicy(station),
  )
  const request = createProviderRequest(
    mixStationPlugins[station],
    context?.assertActive,
    {
      beginResponseCapture: record('task'),
    },
  )
  const responses = () =>
    db
      .select({ id: providerResponse.id, state: providerResponse.bodyState })
      .from(providerResponse)
      .where(eq(providerResponse.jobId, jobId))
  function observe(
    tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
    operation: string,
    saved: Awaited<ReturnType<typeof responses>>,
    episodeMetadata?: EpisodeMetadata,
    lotRadioRefreshFields?: RefreshFields,
  ) {
    return observeCatalogOccurrences(
      tx,
      saved.map((response) => ({
        target: { kind: 'subscription-item', id },
        origin: {
          provider: station,
          operation,
          occurrenceKey: response.id,
          jobId,
          responseId: response.id,
          ...(episodeMetadata && response.state === 'captured'
            ? {
                details: {
                  episodeMetadata,
                  ...(lotRadioRefreshFields
                    ? {
                        lotRadioDetailFields: {
                          artists: episodeMetadata.artists,
                          tags: episodeMetadata.tags,
                        },
                        lotRadioRefreshFields,
                      }
                    : {}),
                },
              }
            : {}),
        },
      })),
    )
  }

  try {
    const metadata =
      station === 'rinse'
        ? await readRinseEpisode(request, url, id)
        : await readLotRadioEpisodeMetadata(request, url, item.tags)
    record.assertStored()
    const saved = await responses()
    if (!metadata || !saved.some((response) => response.state === 'captured'))
      throw new ServerError({
        statusCode: 502,
        message:
          'The station returned no verified episode metadata with a saved response.',
      })

    const persist = async (
      tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
    ) => {
      const [current] = await tx
        .select({
          title: subscriptionItem.title,
          showTitle: subscriptionSource.title,
          artists: subscriptionItem.artists,
          tags: subscriptionItem.tags,
          description: subscriptionItem.description,
        })
        .from(subscriptionItem)
        .innerJoin(
          subscriptionSource,
          eq(subscriptionSource.id, subscriptionItem.sourceId),
        )
        .where(
          and(
            eq(subscriptionItem.id, id),
            eq(subscriptionItem.type, station),
            eq(subscriptionItem.url, url),
            eq(subscriptionItem.sourceId, item.sourceId),
            sql`${subscriptionItem}.xmin::text = ${item.revision}`,
          ),
        )
        .for('update', { of: subscriptionItem })
      if (!current)
        throw new ServerError({
          statusCode: 409,
          message:
            'The saved mix changed during the refresh. Retry with its current data.',
        })

      let artists = metadata.artists.length ? metadata.artists : current.artists
      let tags = metadata.tags.length ? metadata.tags : current.tags
      let lotRadioRefreshFields: RefreshFields | undefined
      if (station === 'lotradio') {
        const episode = (await storedLotRadioEpisodeFields(tx, [id])).get(id)
        const source = sql`${catalogObservation.details}->'lotRadioRefreshFields'`
        const [row] = await tx
          .select({ source })
          .from(catalogObservation)
          .where(
            and(
              eq(catalogObservation.targetKind, 'subscription-item'),
              eq(catalogObservation.targetId, id),
              eq(catalogObservation.operation, task),
              sql`${source} is not null`,
            ),
          )
          .orderBy(
            desc(catalogObservation.observedAt),
            desc(catalogObservation.id),
          )
          .limit(1)
        const previousFields = row ? RefreshFields.parse(row.source) : undefined
        const billing = lotRadioField(
          current.artists,
          metadata.artists,
          episode?.artists,
          episode?.showArtists,
          previousFields?.artists,
        )
        const genres = lotRadioField(
          current.tags,
          metadata.tags,
          episode?.tags,
          episode?.showTags,
          previousFields?.tags,
        )
        artists = billing.names
        tags = genres.names
        lotRadioRefreshFields = { artists: billing.detail, tags: genres.detail }
      }
      const previous =
        station === 'lotradio' && metadata.description
          ? (await storedMixEpisodeMetadata(tx, [id])).get(id)
          : undefined
      const description =
        station === 'lotradio'
          ? replaceMixDescription(
              metadata.description,
              current.description,
              previous?.description ?? null,
            )
          : metadata.description || current.description
      const changed =
        !sameNames(artists, current.artists) ||
        !sameNames(tags, current.tags) ||
        description !== current.description
      if (changed) {
        await tx
          .update(subscriptionItem)
          .set({
            artists,
            tags,
            description,
            search: subscriptionSearchVector(
              sql`${current.title}::text`,
              sql`${current.showTitle}::text`,
              sql`${[...tags, ...artists].join(' ')}::text`,
              sql`${description}::text`,
            ),
          })
          .where(eq(subscriptionItem.id, id))
      }
      await retainMixBillings(tx, [id])
      await observe(
        tx,
        task,
        saved,
        {
          description: metadata.description,
          artists: metadata.artists,
          tags: metadata.tags,
        },
        lotRadioRefreshFields,
      )
      if (!context)
        await tx
          .update(scrapeJob)
          .set({ status: 'succeeded', finishedAt: new Date() })
          .where(eq(scrapeJob.id, jobId))
      return changed
    }
    if (context) {
      await context.assertActive()
      let updated = false
      const saved = await withRunningJob(jobId, async (tx) => {
        updated = await persist(tx)
      })
      return saved ? updated : undefined
    }
    return await db.transaction(persist)
  } catch (error) {
    const saved = await responses()
    await db.transaction(async (tx) => {
      await observe(tx, `${task}-failed`, saved)
      if (!context)
        await tx
          .update(scrapeJob)
          .set({
            status: 'failed',
            finishedAt: new Date(),
            errorMessage: 'The single-mix refresh did not update the episode.',
          })
          .where(eq(scrapeJob.id, jobId))
    })
    throw error
  }
}

export async function runMixMetadataRefresh(
  context: TaskJobContext,
  input: Record<string, unknown>,
): Promise<TaskJobResult> {
  const parsed = MixRefreshJobSchema.parse(input)
  const target = await readMixRefreshTarget(parsed.mixId)
  if (target.station !== parsed.station)
    return {
      outcome: 'failed',
      error: new Error('The mix belongs to a different station.'),
    }
  const updated = await refreshMixInJob(context.jobId, target, context)
  return updated === undefined
    ? { outcome: 'stopped' }
    : {
        outcome: 'complete',
        message: 'Station metadata read.',
        metadata: { updated },
      }
}

/** Refresh the station metadata for one saved episode and retain the provider read. */
export async function refreshMixMetadata(id: string) {
  const target = await readMixRefreshTarget(id)
  const jobId = nanoid()
  await db.insert(scrapeJob).values({
    id: jobId,
    provider: target.station,
    scope: { mediaType: null, mediaItemIds: [], limit: 1 },
    options: { task, station: target.station, mixId: id },
    status: 'running',
    startedAt: new Date(),
  })
  try {
    const updated = await refreshMixInJob(jobId, target)
    return { jobId, updated: updated ?? false }
  } catch (error) {
    if (error instanceof ProviderRequestError) {
      const throttled = error.code === 'rate-limit' || error.code === 'cooldown'
      throw new ServerError({
        statusCode: throttled ? 429 : 502,
        message: throttled
          ? 'The station is rate-limiting requests. Try again later.'
          : 'The station could not return this episode.',
        data: { jobId, retryAt: error.retryAt },
      })
    }
    throw error
  }
}
