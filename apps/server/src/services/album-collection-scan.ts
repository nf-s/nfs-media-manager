import { isDeepStrictEqual } from 'node:util'
import { and, asc, desc, eq, gte, sql } from 'drizzle-orm'
import { z } from 'zod'
import {
  AlbumCollectionProviderPageSchema,
  ProviderRequestError,
  type MediaProviderPlugin,
} from '@repo/media-plugin-sdk'
import {
  ALBUM_COLLECTION_SCAN_TASK,
  AlbumCollectionQuerySchema,
  discogsListId,
} from '@repo/schemas/album-collections'
import type { SourceNavigationLink } from '@repo/schemas/tags'
import { db } from '@/lib/db'
import { ServerError } from '@/lib/error'
import { createStableId, nativeCollectionId } from '@/lib/media-utils'
import { expandSourceTemplate } from '@/lib/source-navigation'
import {
  createProviderResponseRecorder,
  ProviderResponseStorageError,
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
import { albumCollectionSourceDetails, getAlbumCollection } from './collections'
import {
  createTaskJob,
  logJob,
  withRunningJob,
  type TaskJobContext,
  type TaskJobResult,
} from './jobs'
import { createProviderRequest } from './provider-requests'
import {
  retryResponseLogData,
  withoutJobRetryResponses,
} from './job-retry-responses'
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
  const parts = template
    .replaceAll('{name}', encodeURIComponent(name))
    .split('{id}')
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

function verifiedCollectionExternalId(
  plugin: MediaProviderPlugin,
  name: string,
  links: SourceNavigationLink[],
) {
  const { manifest } = plugin
  const template = manifest.sourceNavigation?.collectionUrlTemplate
  if (!template) return
  const ids = new Set(
    links.flatMap((link) => {
      if (link.provider !== manifest.id) return []
      const id = idFromSource(template, link.url, name)
      return id ? [id] : []
    }),
  )
  return ids.size === 1 ? [...ids][0] : undefined
}

export async function verifiedLegacyAlbumCollectionIds(
  plugin: MediaProviderPlugin,
  collections: Parameters<typeof albumCollectionSourceDetails>[0],
) {
  if (
    !plugin.manifest.sourceNavigation?.collectionUrlTemplate ||
    !collections.length
  )
    return []
  const details = await albumCollectionSourceDetails(collections)
  return collections
    .filter((row) =>
      verifiedCollectionExternalId(
        plugin,
        row.name,
        details.get(row.id)?.sourceLinks ?? [],
      ),
    )
    .map(({ id }) => id)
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
  return plugins.flatMap((plugin) => {
    const { manifest } = plugin
    const externalId = verifiedCollectionExternalId(
      plugin,
      collection.name,
      detail.sourceLinks,
    )
    return externalId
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

function collectionPageValidator(externalId: string) {
  const ids = new Set<string>()
  const torrents = new Set<string>()
  let openingPage: CollectionScanPage | undefined
  let count = 0
  let occurrences = 0
  let declaredTotal: number | undefined
  return (page: CollectionScanPage) => {
    const first = openingPage ?? page
    const pageNumber = count + 1
    const members = orderedCollectionMembers(page)
    if (
      page.externalId !== externalId ||
      page.page !== pageNumber ||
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
    if (
      page.totalTorrents !== undefined &&
      declaredTotal !== undefined &&
      declaredTotal !== page.totalTorrents
    )
      throw new Error('Collection torrent total changed during the scan.')
    const totalTorrents = page.totalTorrents ?? declaredTotal
    const newIds = new Set<string>()
    const newTorrents = new Set<string>()
    for (const group of members) {
      if (
        (!page.core &&
          (ids.has(group.externalId) || newIds.has(group.externalId))) ||
        (first.groupIds &&
          first.groupIds[ids.size + newIds.size] !== group.externalId)
      )
        throw new Error('Duplicate or out-of-order collection group.')
      if (!ids.has(group.externalId)) newIds.add(group.externalId)
      for (const torrent of group.torrents) {
        if (
          torrents.has(torrent.externalId) ||
          newTorrents.has(torrent.externalId)
        )
          throw new Error('Duplicate torrent identity in the collection.')
        newTorrents.add(torrent.externalId)
      }
    }
    const complete = pageNumber === Math.max(1, first.pages)
    const distinctGroups = ids.size + newIds.size
    const groups = first.core ? occurrences + members.length : distinctGroups
    const torrentCount = torrents.size + newTorrents.size
    const oversized = first.totalGroups > groupLimit || groups > groupLimit
    if (
      !oversized &&
      complete &&
      (groups !== first.totalGroups ||
        (first.groupIds && distinctGroups !== first.groupIds.length) ||
        (totalTorrents !== undefined && totalTorrents !== torrentCount))
    )
      throw new Error('The final collection totals do not match its pages.')

    // Commit only valid pages so a malformed staged tail leaves a usable prefix.
    openingPage = first
    count = pageNumber
    occurrences += members.length
    declaredTotal = totalTorrents
    for (const id of newIds) ids.add(id)
    for (const torrent of newTorrents) torrents.add(torrent)
    return { complete, oversized, torrents: torrentCount, groups }
  }
}

/** A published scan must account for every advertised group and each unique torrent. */
export function checkCollectionPages(
  pages: readonly CollectionScanPage[],
  externalId: string,
) {
  const validate = collectionPageValidator(externalId)
  let check: ReturnType<typeof validate> | undefined
  for (const page of pages) check = validate(page)
  if (!check) throw new Error('Collection page one is missing.')
  return check
}

async function remoteCollectionReader(
  plugin: MediaProviderPlugin,
  context: TaskJobContext,
  provider: string,
  externalId: string,
  noteReceipt: (ordinal: number, successful: boolean) => void,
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
    async (capture) => {
      await saveProviderResponseCapture({
        jobId: context.jobId,
        provider,
        attempt: 1,
        capture,
      })
      const { status, notFound } = capture.response
      noteReceipt(
        capture.ordinal,
        status !== null && status >= 200 && status < 300 && !notFound,
      )
    },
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

function checkCollectionPageIdentity(
  page: CollectionScanPage,
  pageNumber: number,
  externalId: string,
  expectedRevision?: string,
) {
  if (page.page !== pageNumber || page.externalId !== externalId)
    throw new Error('The provider returned a different collection or page.')
  if (expectedRevision && page.core?.revision !== expectedRevision)
    throw new Error('The pinned MusicBrainz series import revision changed.')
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
  const manualRetry = typeof raw.retryOf === 'string'
  let scanId = context.jobId
  let freshReadsRequired = false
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
    ) {
      scanId =
        typeof prior.options.scanId === 'string'
          ? prior.options.scanId
          : prior.id
      freshReadsRequired =
        prior.options.collectionScanRequiresFreshReads === true
    }
  }
  const staged = await db
    .select({
      index: albumCollectionScanPage.page,
      page: albumCollectionScanPage.payload,
      responseId: albumCollectionScanPage.responseId,
    })
    .from(albumCollectionScanPage)
    .where(eq(albumCollectionScanPage.scanId, scanId))
    .orderBy(asc(albumCollectionScanPage.page))
  const expectedRevision = options.pinnedSeriesImport?.revision
  let validatePage = collectionPageValidator(externalId)
  let check: ReturnType<typeof validatePage> | undefined
  let invalidStagedPage: number | undefined
  const saved: { page: CollectionScanPage; responseId: string }[] = []
  for (const entry of staged) {
    try {
      const page = PinnedCollectionScanPageSchema.parse(entry.page)
      checkCollectionPageIdentity(
        page,
        entry.index,
        externalId,
        expectedRevision,
      )
      check = validatePage(page)
      saved.push({ page, responseId: entry.responseId })
    } catch (error) {
      if (!manualRetry) throw error
      invalidStagedPage = entry.index
      break
    }
  }

  const first = saved[0]?.page
  const unversionedPartialScan =
    manualRetry &&
    first &&
    !first.groupIds &&
    !first.core &&
    !check?.complete &&
    !check?.oversized
  const unusableCheckpoint =
    manualRetry && !first && invalidStagedPage !== undefined
  const restartScan = unversionedPartialScan || unusableCheckpoint
  if (restartScan) {
    scanId = context.jobId
    validatePage = collectionPageValidator(externalId)
    check = undefined
    saved.length = 0
    invalidStagedPage = undefined
    freshReadsRequired = true
  }
  // A failed restart can leave no new checkpoint. Earlier receipts still
  // describe the abandoned scan.
  let freshReads =
    invalidStagedPage !== undefined || (freshReadsRequired && !saved.length)
  if (
    (!local || saved.length > 0 || freshReadsRequired) &&
    !(await withRunningJob(context.jobId, async (tx, job) => {
      await tx
        .update(scrapeJob)
        .set({
          options: {
            ...job.options,
            scanId,
            ...(freshReadsRequired
              ? { collectionScanRequiresFreshReads: true }
              : {}),
          },
        })
        .where(eq(scrapeJob.id, context.jobId))
    }))
  )
    return { outcome: 'stopped' }
  await context.activity('Reading collection pages')
  // A manual retry picks up the saved scan. An automatic continuation still
  // checks page one against its checkpoint before fetching more pages.
  let checkpoint = manualRetry ? saved.at(-1)?.page : undefined
  if (restartScan)
    await context.log(
      'info',
      unversionedPartialScan
        ? 'Started a fresh scan because the saved pages have no membership manifest or pinned revision.'
        : 'Started a fresh scan because the first saved collection page is invalid.',
    )
  if (checkpoint)
    await context.log(
      'info',
      `Reused ${saved.length} saved collection ${saved.length === 1 ? 'page' : 'pages'}.`,
    )
  let pageNumber = checkpoint ? saved.length : 1
  let firstReceiptOrdinal: number | undefined
  let receivedSuccessfulResponse = false
  const noteReceipt = (ordinal: number, successful: boolean) => {
    firstReceiptOrdinal = Math.min(firstReceiptOrdinal ?? ordinal, ordinal)
    receivedSuccessfulResponse ||= successful
  }
  let readPage: ((page: number) => Promise<CollectionScanPage>) | undefined
  while (true) {
    await context.assertActive()
    let page = checkpoint
    checkpoint = undefined
    if (!page) {
      const loadPage = (readPage ??= pinned
        ? (page) => readCoreCollectionScanPage(externalId, page)
        : await remoteCollectionReader(
            plugin,
            context,
            provider,
            externalId,
            noteReceipt,
          ))
      firstReceiptOrdinal = undefined
      receivedSuccessfulResponse = false
      try {
        let fetched: CollectionScanPage = freshReads
          ? await withoutJobRetryResponses(() => loadPage(pageNumber))
          : await loadPage(pageNumber)
        // A crash may have saved the HTTP response before staging page one.
        // A multi-page list without a roster cannot mix that receipt with live pages.
        if (
          manualRetry &&
          pageNumber === 1 &&
          !freshReads &&
          fetched.pages > 1 &&
          !fetched.groupIds &&
          !fetched.core &&
          fetched.totalGroups <= groupLimit
        ) {
          freshReads = true
          if (retryResponseLogData().reusedResponses) {
            firstReceiptOrdinal = undefined
            receivedSuccessfulResponse = false
            fetched = await withoutJobRetryResponses(() => loadPage(pageNumber))
          }
        }
        checkCollectionPageIdentity(
          fetched,
          pageNumber,
          externalId,
          expectedRevision,
        )
        const savedFirst = saved[0]?.page
        if (pageNumber === 1 && savedFirst) {
          if (
            (!fetched.core && (!savedFirst.groupIds || !fetched.groupIds)) ||
            // JSONB reorders object keys and omits undefined optional fields.
            !isDeepStrictEqual(savedFirst, JSON.parse(JSON.stringify(fetched)))
          )
            throw new Error(
              'Collection membership or page one changed before the scan could continue.',
            )
        } else {
          check = validatePage(fetched)
        }
        page = fetched
      } catch (error) {
        const ordinal = firstReceiptOrdinal
        if (
          ordinal !== undefined &&
          receivedSuccessfulResponse &&
          !(error instanceof ProviderRequestError) &&
          !(error instanceof ProviderResponseStorageError)
        )
          await withRunningJob(context.jobId, async (tx, job) => {
            await tx
              .update(scrapeJob)
              .set({
                options: {
                  ...job.options,
                  invalidCollectionFromOrdinal: ordinal,
                },
              })
              .where(eq(scrapeJob.id, context.jobId))
          })
        throw error
      }
    }
    if (pageNumber > saved.length) {
      const [receipt] =
        page.core || firstReceiptOrdinal === undefined
          ? []
          : await db
              .select({
                id: providerResponse.id,
              })
              .from(providerResponse)
              .where(
                and(
                  eq(providerResponse.jobId, context.jobId),
                  eq(providerResponse.provider, provider),
                  eq(providerResponse.status, 200),
                  gte(providerResponse.ordinal, firstReceiptOrdinal),
                ),
              )
              .orderBy(desc(providerResponse.ordinal))
              .limit(1)
      if (!page.core && !receipt)
        throw new Error('The collection page has no saved provider receipt.')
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
          if (invalidStagedPage !== undefined)
            await tx
              .delete(albumCollectionScanPage)
              .where(
                and(
                  eq(albumCollectionScanPage.scanId, scanId),
                  gte(albumCollectionScanPage.page, invalidStagedPage),
                ),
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
      invalidStagedPage = undefined
      saved.push({ page, responseId: stagedId })
    }
    if (!check) throw new Error('Collection page one is missing.')
    if (!local)
      await context.progress({
        pagesRead: saved.length,
        totalPages: page.pages,
      })
    if (check.oversized)
      return {
        outcome: 'complete',
        noProviderRequests: pinned || !readPage,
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
      readPage &&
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
    noProviderRequests: pinned || !readPage,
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
