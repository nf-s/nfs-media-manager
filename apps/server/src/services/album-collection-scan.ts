import { isDeepStrictEqual } from 'node:util'
import { and, asc, desc, eq, sql } from 'drizzle-orm'
import { z } from 'zod'
import {
  AlbumCollectionProviderPageSchema,
  type MediaProviderPlugin,
} from '@repo/media-plugin-sdk'
import {
  ALBUM_COLLECTION_SCAN_TASK,
  AlbumCollectionQuerySchema,
  discogsListId,
} from '@repo/schemas/album-collections'
import { db } from '@/lib/db'
import { ServerError } from '@/lib/error'
import { createStableId, nativeCollectionId } from '@/lib/media-utils'
import { expandSourceTemplate } from '@/lib/source-navigation'
import {
  createProviderResponseRecorder,
  providerResponseSecretValues,
} from '@/lib/provider-response-history'
import { resolveProviderSecrets } from '@/lib/provider-secrets'
import { getScrapePlugin, listLoadedScrapePlugins } from '@/plugins/registry'
import { discogsListCapturePolicy } from '@/plugins/builtin/discogs'
import {
  albumCollectionScanPage,
  musicBrainzSeries,
  playlist,
  providerResponse,
  providerSecret,
  scrapeJob,
} from '@/schemas/db'
import { getAlbumCollection } from './collections'
import {
  createTaskJob,
  logJob,
  withRunningJob,
  type TaskJobContext,
  type TaskJobResult,
} from './jobs'
import { createProviderRequest } from './provider-requests'
import { saveProviderResponseCapture } from './provider-response-history'
import { publishAlbumCollectionScan } from './album-collection-publish'
import { orderedCollectionMembers } from './album-collection-members'
import {
  isPinnedAlbumSeries,
  PinnedCollectionScanPageSchema,
  readCoreCollectionScanPage,
  saveCoreSeriesScanReceipt,
  type CollectionScanPage,
} from './pinned-album-collection-scan'

const inputSchema = z.object({
  collectionId: z.string().min(1).max(200),
  provider: z.string().min(1).max(100),
})
const pinnedImportSchema = z.object({
  id: z.uuid(),
  revision: z
    .string()
    .regex(/^core-series-members-\d{4}-\d{2}-\d{2}-[a-f0-9]{12}-v[3-9]\d*$/),
})
const optionsSchema = inputSchema.extend({
  externalId: z.string().min(1).max(200),
  groupKey: z.string().min(1),
  pinnedSeries: z.boolean().optional(),
  pinnedSeriesImport: pinnedImportSchema.optional(),
})
const groupLimit = 10_000
// Leave room in a hosted invocation for the last request and its checkpoint.
const chunkBudgetMs = 8 * 60 * 1000

function idFromSource(template: string, url: string, name: string) {
  const parts = template.split('{id}')
  if (parts.length !== 2) return
  const [before, after] = parts
  if (before === undefined || after === undefined) return
  if (!url.startsWith(before) || !url.endsWith(after)) return
  const encoded = url.slice(before.length, url.length - after.length)
  try {
    const id = decodeURIComponent(encoded)
    if (
      id &&
      id.length <= 200 &&
      expandSourceTemplate(template, { id, name }) === url
    )
      return id
  } catch {
    return
  }
}

async function collectionScanTargets(collectionId: string) {
  const [collection] = await db
    .select({
      name: playlist.name,
      provider: playlist.catalogProvider,
      externalId: playlist.catalogExternalId,
    })
    .from(playlist)
    .where(and(eq(playlist.id, collectionId), eq(playlist.kind, 'collection')))
  if (!collection)
    throw new ServerError({ statusCode: 404, message: 'Collection not found' })
  const plugins = (await listLoadedScrapePlugins()).filter(
    (p) =>
      p.fetchAlbumCollectionPage && p.manifest.mediaTypes.includes('album'),
  )
  if (!plugins.length) return []
  if (collection.provider && collection.externalId) {
    const provider = plugins.find((p) => p.manifest.id === collection.provider)
    return provider
      ? [
          {
            id: provider.manifest.id,
            label:
              collection.provider === 'musicbrainz' &&
              (await isPinnedAlbumSeries(collection.externalId))
                ? 'MusicBrainz Core'
                : provider.manifest.displayName,
            externalId: collection.externalId,
          },
        ]
      : []
  }
  const detail = await getAlbumCollection(
    collectionId,
    AlbumCollectionQuerySchema.parse({
      size: 1,
      libraryScope: 'all',
      includeSources: 'true',
    }),
  )
  return plugins.flatMap(({ manifest }) => {
    const template = manifest.sourceNavigation?.collectionUrlTemplate
    if (!template) return []
    const ids = new Set(
      detail.sourceLinks
        .filter((link) => link.provider === manifest.id)
        .map((link) => idFromSource(template, link.url, collection.name))
        .filter((id) => id !== undefined),
    )
    const [externalId] = ids
    return ids.size === 1 && externalId
      ? [{ id: manifest.id, label: manifest.displayName, externalId }]
      : []
  })
}

export async function albumCollectionScanProviders(id: string) {
  return {
    providers: (await collectionScanTargets(id)).map(({ id, label }) => ({
      id,
      label,
    })),
  }
}

export async function prepareAlbumCollectionScan(
  _userId: string | null,
  raw: Record<string, unknown>,
) {
  const input = inputSchema.parse(raw)
  if (raw.pinnedSeriesImport !== undefined) {
    const { id, revision } = pinnedImportSchema.parse(raw.pinnedSeriesImport)
    const [series] = await db
      .select({
        revision: musicBrainzSeries.revision,
        snapshotDate: musicBrainzSeries.snapshotDate,
        entityType: musicBrainzSeries.entityType,
        savedCollectionId: playlist.id,
      })
      .from(musicBrainzSeries)
      .leftJoin(
        playlist,
        and(
          eq(playlist.kind, 'collection'),
          eq(playlist.catalogProvider, 'musicbrainz'),
          eq(playlist.catalogExternalId, musicBrainzSeries.id),
        ),
      )
      .where(eq(musicBrainzSeries.id, id))
    if (
      input.provider !== 'musicbrainz' ||
      !series ||
      (series.entityType !== 'release' &&
        series.entityType !== 'release_group') ||
      input.collectionId !==
        (series.savedCollectionId ?? nativeCollectionId('musicbrainz', id)) ||
      !revision.startsWith(
        `core-series-members-${series.snapshotDate}-${series.revision.slice(0, 12)}-v`,
      )
    )
      throw new ServerError({
        statusCode: 422,
        message: 'The collection does not match the pinned Album series.',
      })
    return {
      ...input,
      externalId: id,
      pinnedSeries: true,
      pinnedSeriesImport: { id, revision },
      groupKey: collectionScanGroupKey(input.provider, id),
    }
  }
  const importId =
    typeof raw.discogsListUrl === 'string'
      ? discogsListId(raw.discogsListUrl)
      : undefined
  const isImport =
    importId &&
    input.provider === 'discogs' &&
    input.collectionId === nativeCollectionId('discogs', importId)
  const externalId = isImport
    ? importId
    : (await collectionScanTargets(input.collectionId)).find(
        (row) => row.id === input.provider,
      )?.externalId
  if (!externalId)
    throw new ServerError({
      statusCode: 422,
      message: 'This collection has no verified ID for the selected provider.',
    })
  return {
    ...input,
    externalId,
    ...(input.provider === 'musicbrainz' &&
    (await isPinnedAlbumSeries(externalId))
      ? { pinnedSeries: true }
      : {}),
    ...(isImport
      ? { discogsListUrl: `https://api.discogs.com/lists/${externalId}` }
      : {}),
    groupKey: collectionScanGroupKey(input.provider, externalId),
  }
}

function collectionScanGroupKey(provider: string, externalId: string) {
  return createStableId(
    ALBUM_COLLECTION_SCAN_TASK,
    JSON.stringify([provider, externalId]),
  )
}

export async function queuePinnedAlbumSeriesImport(input: {
  seriesId: string
  collectionId: string
  revision: string
  batchId: string
  localLease?: () => Promise<boolean>
  retryOf?: string
}) {
  return createTaskJob(ALBUM_COLLECTION_SCAN_TASK, null, {
    scheduled: true,
    localPinnedSeriesLease: input.localLease,
    retryOf: input.retryOf,
    taskOptions: {
      provider: 'musicbrainz',
      collectionId: input.collectionId,
      pinnedSeriesImport: { id: input.seriesId, revision: input.revision },
      batchId: input.batchId,
    },
  })
}

export async function queueDiscogsListImport(
  url: string,
  userId: string | null,
) {
  const id = discogsListId(url)
  if (!id)
    throw new ServerError({
      statusCode: 422,
      message: 'Enter a Discogs list URL.',
    })
  const collectionId = nativeCollectionId('discogs', id)
  const job = await createTaskJob(ALBUM_COLLECTION_SCAN_TASK, userId, {
    taskOptions: {
      provider: 'discogs',
      collectionId,
      discogsListUrl: `https://api.discogs.com/lists/${id}`,
    },
  })
  return { jobId: job.id, collectionId }
}

export async function queueAlbumCollectionScan(
  collectionId: string,
  provider: string,
  userId: string | null,
) {
  const job = await createTaskJob(ALBUM_COLLECTION_SCAN_TASK, userId, {
    taskOptions: { collectionId, provider },
  })
  return { jobId: job.id }
}

/** A published scan must account for every advertised group and each unique torrent. */
export function checkCollectionPages(
  pages: readonly CollectionScanPage[],
  externalId: string,
) {
  const [first] = pages
  if (!first) throw new Error('Collection page one is missing.')
  const ids = new Set<string>()
  const torrents = new Set<string>()
  let occurrences = 0
  let declaredTotal: number | undefined
  for (const [index, page] of pages.entries()) {
    const members = orderedCollectionMembers(page)
    if (
      page.externalId !== externalId ||
      page.page !== index + 1 ||
      page.pages !== first.pages ||
      page.totalGroups !== first.totalGroups ||
      page.referenceType !== first.referenceType ||
      page.name !== first.name ||
      page.page > Math.max(1, page.pages) ||
      (!members.length && page.pages > 1) ||
      (!page.pages && members.length)
    )
      throw new Error('Collection pagination changed or is incomplete.')
    if (
      Boolean(page.core) !== Boolean(first.core) ||
      (page.core &&
        first.core &&
        (page.core.revision !== first.core.revision ||
          page.core.snapshotDate !== first.core.snapshotDate ||
          page.core.mirrorCommit !== first.core.mirrorCommit ||
          page.core.roster.seriesId !== externalId ||
          page.core.roster.page !== page.page ||
          page.core.roster.total !== page.totalGroups ||
          page.core.roster.members.length !== members.length))
    )
      throw new Error('The pinned series snapshot changed during the scan.')
    if (
      page.groupIds &&
      (!first.groupIds ||
        page.groupIds.length !== first.groupIds.length ||
        page.groupIds.some((id, i) => first.groupIds?.[i] !== id))
    )
      throw new Error('Collection membership changed during the scan.')
    if (page.totalTorrents !== undefined) {
      if (declaredTotal !== undefined && declaredTotal !== page.totalTorrents)
        throw new Error('Collection torrent total changed during the scan.')
      declaredTotal = page.totalTorrents
    }
    for (const group of members) {
      if (
        (!page.core && ids.has(group.externalId)) ||
        (first.groupIds && first.groupIds[ids.size] !== group.externalId)
      )
        throw new Error('Duplicate or out-of-order collection group.')
      ids.add(group.externalId)
      occurrences++
      for (const torrent of group.torrents) {
        if (torrents.has(torrent.externalId))
          throw new Error('Duplicate torrent identity in the collection.')
        torrents.add(torrent.externalId)
      }
    }
  }
  const complete = pages.length === Math.max(1, first.pages)
  const groups = first.core ? occurrences : ids.size
  const oversized = first.totalGroups > groupLimit || groups > groupLimit
  if (
    !oversized &&
    complete &&
    (groups !== first.totalGroups ||
      (first.groupIds && ids.size !== first.groupIds.length) ||
      (declaredTotal !== undefined && declaredTotal !== torrents.size))
  )
    throw new Error('The final collection totals do not match its pages.')
  return { complete, oversized, torrents: torrents.size, groups }
}

async function remoteCollectionReader(
  plugin: MediaProviderPlugin,
  context: TaskJobContext,
  provider: string,
  externalId: string,
) {
  const fetchPage = plugin.fetchAlbumCollectionPage
  if (!fetchPage)
    throw new Error('Collection scanning is unavailable for this provider.')
  const secrets = resolveProviderSecrets(
    provider,
    await db
      .select()
      .from(providerSecret)
      .where(eq(providerSecret.provider, provider)),
    plugin.manifest.secrets,
  )
  const capture = createProviderResponseRecorder(
    (capture) =>
      saveProviderResponseCapture({
        jobId: context.jobId,
        provider,
        attempt: 1,
        capture,
      }),
    providerResponseSecretValues(secrets),
    plugin.sanitizeResponseCapture,
    plugin.sanitizeNativeJsonResponseCapture,
    provider === 'discogs' ? discogsListCapturePolicy : undefined,
  )
  const request = createProviderRequest(plugin, context.assertActive, {
    beginResponseCapture: capture('task'),
    // A collection page can carry every edition of dozens of release groups.
    timeoutMs: plugin.manifest.rateLimit.requestTimeoutMs ?? 30_000,
  })
  return async (page: number) => {
    const result = AlbumCollectionProviderPageSchema.parse(
      await fetchPage({ externalId, page, request, secrets }),
    )
    capture.assertStored()
    return result
  }
}

export async function runAlbumCollectionScan(
  context: TaskJobContext,
  raw: Record<string, unknown>,
): Promise<TaskJobResult> {
  const options = optionsSchema.parse(raw)
  const { provider, externalId, collectionId } = options
  const plugin = await getScrapePlugin(provider)
  if (!plugin)
    throw new Error('Collection scanning is unavailable for this provider.')
  const pinned =
    provider === 'musicbrainz' &&
    (options.pinnedSeries || (await isPinnedAlbumSeries(externalId)))
  const local = raw.localPinnedSeriesImport === true
  const deadline = local ? Infinity : Date.now() + chunkBudgetMs
  // Only a linked job for this target may resume its staged pages.
  let scanId = context.jobId
  const previousJobId = raw.retryOf ?? raw.continues
  if (typeof previousJobId === 'string') {
    const [prior] = await db
      .select({ id: scrapeJob.id, options: scrapeJob.options })
      .from(scrapeJob)
      .where(
        and(eq(scrapeJob.id, previousJobId), eq(scrapeJob.provider, provider)),
      )
    if (
      prior &&
      prior.options.task === ALBUM_COLLECTION_SCAN_TASK &&
      prior.options.collectionId === collectionId &&
      prior.options.externalId === externalId
    )
      scanId =
        typeof prior.options.scanId === 'string'
          ? prior.options.scanId
          : prior.id
  }
  const staged = await db
    .select({
      page: albumCollectionScanPage.payload,
      responseId: albumCollectionScanPage.responseId,
    })
    .from(albumCollectionScanPage)
    .where(eq(albumCollectionScanPage.scanId, scanId))
    .orderBy(asc(albumCollectionScanPage.page))
  const saved = staged.map(({ page, responseId }) => ({
    page: PinnedCollectionScanPageSchema.parse(page),
    responseId,
  }))
  const expectedRevision = options.pinnedSeriesImport?.revision
  if (
    expectedRevision &&
    saved.some(({ page }) => page.core?.revision !== expectedRevision)
  )
    throw new Error('Staged pages have a different MusicBrainz revision.')
  const readPage = pinned
    ? (page: number) => readCoreCollectionScanPage(externalId, page)
    : await remoteCollectionReader(plugin, context, provider, externalId)
  if (
    (!local || saved.length > 0) &&
    !(await withRunningJob(context.jobId, async (tx, job) => {
      await tx
        .update(scrapeJob)
        .set({ options: { ...job.options, scanId } })
        .where(eq(scrapeJob.id, context.jobId))
    }))
  )
    return { outcome: 'stopped' }
  await context.activity('Reading collection pages')
  let pageNumber = 1
  let lastReceiptOrdinal = 0
  while (true) {
    await context.assertActive()
    const page: CollectionScanPage = await readPage(pageNumber)
    if (page.page !== pageNumber || page.externalId !== externalId)
      throw new Error('The provider returned a different collection or page.')
    if (expectedRevision && page.core?.revision !== expectedRevision)
      throw new Error('The pinned MusicBrainz series import revision changed.')
    // A retry confirms the full membership manifest before using staged data.
    const first = saved[0]?.page
    if (pageNumber === 1 && first) {
      if (
        (!page.core && (!first.groupIds || !page.groupIds)) ||
        // JSONB reorders object keys and omits undefined optional fields.
        !isDeepStrictEqual(first, JSON.parse(JSON.stringify(page)))
      ) {
        if (raw.continues && !raw.retryOf)
          throw new Error(
            'Collection membership or page one changed before the scan could continue.',
          )
        if (
          !(await withRunningJob(context.jobId, async (tx) => {
            await tx
              .delete(albumCollectionScanPage)
              .where(eq(albumCollectionScanPage.scanId, scanId))
          }))
        )
          return { outcome: 'stopped' }
        saved.length = 0
      }
    }
    if (pageNumber > saved.length) {
      const [receipt] = page.core
        ? []
        : await db
            .select({
              id: providerResponse.id,
              ordinal: providerResponse.ordinal,
            })
            .from(providerResponse)
            .where(
              and(
                eq(providerResponse.jobId, context.jobId),
                eq(providerResponse.provider, provider),
                eq(providerResponse.status, 200),
              ),
            )
            .orderBy(desc(providerResponse.ordinal))
            .limit(1)
      if (!page.core && (!receipt || receipt.ordinal <= lastReceiptOrdinal))
        throw new Error('The collection page has no saved provider receipt.')
      if (receipt) lastReceiptOrdinal = receipt.ordinal
      let stagedId: string | undefined
      if (
        !(await withRunningJob(context.jobId, async (tx, job) => {
          if (local && job.options.scanId !== scanId)
            await tx
              .update(scrapeJob)
              .set({ options: { ...job.options, scanId } })
              .where(eq(scrapeJob.id, context.jobId))
          const responseId = page.core
            ? await saveCoreSeriesScanReceipt(context.jobId, page, tx)
            : receipt?.id
          if (!responseId)
            throw new Error(
              'The collection page has no saved provider receipt.',
            )
          await tx.insert(albumCollectionScanPage).values({
            scanId,
            page: pageNumber,
            responseId,
            payload: page,
          })
          stagedId = responseId
        }))
      )
        return { outcome: 'stopped' }
      if (!stagedId) throw new Error('The collection page was not staged.')
      saved.push({ page, responseId: stagedId })
    }
    const check = checkCollectionPages(
      saved.map((row) => row.page),
      externalId,
    )
    if (!local)
      await context.progress({
        pagesRead: saved.length,
        totalPages: page.pages,
      })
    if (check.oversized)
      return {
        outcome: 'complete',
        noProviderRequests: pinned,
        message: 'Collection exceeds the 10,000 group limit.',
        options: {
          collectionScan: {
            status: 'oversized',
            pages: saved.length,
            totalGroups: page.totalGroups,
            observedGroups: check.groups,
            observedTorrents: check.torrents,
          },
        },
      }
    if (check.complete) break
    if (
      (page.core || saved[0]?.page.groupIds) &&
      pageNumber > 1 &&
      Date.now() >= deadline
    )
      return {
        outcome: 'continue',
        noProviderRequests: pinned,
        message: `Read through collection page ${saved.length} of ${page.pages}. The next job continues the scan.`,
        nextOptions: {
          ...options,
          scanId,
          ...(typeof raw.batchId === 'string' ? { batchId: raw.batchId } : {}),
        },
      }
    pageNumber = saved.length + 1
  }
  return {
    outcome: 'complete',
    noProviderRequests: pinned,
    message: 'Validated and saved the collection.',
    persist: async (tx) => {
      const counts = await publishAlbumCollectionScan(tx, {
        scanId,
        collectionId,
        provider,
        externalId,
        jobId: context.jobId,
        pinnedImportRevision: expectedRevision,
        pages: saved,
        plugin,
      })
      await logJob(context.jobId, 'info', 'Collection scan results', counts, tx)
      await tx
        .update(scrapeJob)
        .set({
          options: sql`${scrapeJob.options} || ${JSON.stringify({ ...(local ? { scanId, progress: { pagesRead: saved.length, totalPages: saved[0]?.page.pages ?? 0 } } : {}), collectionScan: { status: 'complete', pages: saved.length, ...counts } })}::jsonb`,
        })
        .where(eq(scrapeJob.id, context.jobId))
    },
  }
}
