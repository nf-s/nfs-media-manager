import { and, desc, eq, gte, inArray, lt, sql } from 'drizzle-orm'
import { z } from 'zod'
import { ProviderRequestError, type JsonValue } from '@repo/media-plugin-sdk'
import {
  SPOTIFY_LISTING_TASK,
  PublicPlaylistReadSchema,
  SoundchartsIdSchema,
  SpotifyListingProviderSchema,
} from '@repo/schemas/soundcharts'
import { db } from '@/lib/db'
import { ServerError } from '@/lib/error'
import { createStableId } from '@/lib/media-utils'
import {
  createProviderResponseRecorder,
  ProviderResponseStorageError,
  providerResponseSecretValues,
} from '@/lib/provider-response-history'
import {
  fetchSpotifyListingPage,
  spotifyListingCapturePolicy,
} from '@/plugins/builtin/public-spotify'
import { catalogObservation, providerResponse, scrapeJob } from '@/schemas/db'
import {
  observeCatalogOccurrences,
  type CatalogOccurrence,
  type CatalogOrigin,
} from './catalog-discoveries'
import type { TaskJobContext, TaskJobResult } from './jobs'
import { providerOperation } from './manual-add'
import {
  createProviderRequest,
  getProviderBudgetStatus,
} from './provider-requests'
import {
  continueTaskResponseCapture,
  saveProviderResponseCapture,
} from './provider-response-history'
import {
  listingRequested,
  playlistSources,
  publicPlaylistSource,
} from './public-playlist-source'
import {
  lookUpListingAlbumAnswers,
  type ListingAlbumAnswers,
  type ListingAlbumCredits,
} from './public-spotify-album-credits'
import { observeSpotifyListingRecordings } from './public-spotify-recordings'
import {
  assertPublicSpotifyReadAllowed,
  retainLinkedPlaylistTitle,
} from './public-spotify-playlist-catalog'
import {
  copyPlaylistEntries,
  checkPlaylistSync,
  playlistDateOrder,
  readPlaylistEntries,
  readPlaylistGeneration,
} from './public-playlist-incremental'

const Options = z.object({
  playlistId: SoundchartsIdSchema,
  provider: SpotifyListingProviderSchema,
  read: PublicPlaylistReadSchema.optional(),
})
const Checkpoint = z.object({
  loaded: z.number().int().nonnegative(),
  total: z.number().int().nonnegative().max(10000),
  nextCursor: z.string().nullable(),
  revision: z.string().nullable(),
  seen: z.array(z.string()),
  pages: z.number().int().positive(),
  credits: z.number().nonnegative(),
  estimated: z.boolean(),
  responseId: z.string(),
  spotifyId: z.string(),
  linkedPlaylistTitle: z.string().optional(),
  baseLoaded: z.number().int().nonnegative().optional(),
  pauseReason: z.string().optional(),
})
type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0]
type Page = Awaited<ReturnType<typeof fetchSpotifyListingPage>>
type State = z.infer<typeof Checkpoint>

export async function prepareSpotifyListing(
  userId: string | null,
  input: Record<string, unknown>,
) {
  const { provider, playlistId, read } = Options.parse(input)
  if (!userId)
    throw new ServerError({
      statusCode: 401,
      message: 'Sign in to load a playlist.',
    })
  const source = await publicPlaylistSource(db, playlistId, userId)
  const availability = (await playlistSources(source)).find(
    (item) => item.provider === provider,
  )
  if (
    !source.spotifyId ||
    source.selectedProvider !== provider ||
    availability?.unavailableReason
  )
    throw new ServerError({
      statusCode: 422,
      message:
        availability?.unavailableReason ??
        'Select this playlist source before loading it.',
    })
  return {
    provider,
    playlistId: source.playlistId,
    ...(read && { read }),
    groupKey: createStableId(
      SPOTIFY_LISTING_TASK,
      JSON.stringify([provider, source.playlistId]),
    ),
  }
}

export function validateListingProgress(page: Page, prior: State | undefined) {
  const offset = prior?.loaded ?? 0
  const loaded = offset + page.entries.length
  if (
    (prior &&
      (prior.total !== page.total || prior.revision !== page.revision)) ||
    !Number.isInteger(page.total) ||
    page.total > 10000 ||
    loaded > page.total ||
    page.entries.some(
      (entry, index) => entry.position !== offset + index + 1,
    ) ||
    (page.nextCursor === null
      ? loaded !== page.total
      : !page.nextCursor ||
        loaded === page.total ||
        !page.entries.length ||
        prior?.seen.includes(page.nextCursor))
  )
    throw new Error(
      'The playlist changed or a page was incomplete. Retry this source.',
    )
  return loaded
}

export async function stageSpotifyListingPage(
  tx: Transaction,
  jobId: string,
  options: z.infer<typeof Options>,
  page: Page,
  state: State,
  responseId: string,
  albumCredits: ListingAlbumCredits = new Map(),
  answers?: Pick<ListingAlbumAnswers, 'outcomes' | 'unavailable'>,
  publication?: {
    prefix?: Awaited<ReturnType<typeof readPlaylistEntries>>
    tail?: Awaited<ReturnType<typeof readPlaylistEntries>>
    preview?: Record<string, JsonValue>
  },
) {
  const { playlistId, provider } = options
  const observedAt = new Date()
  const offset = state.loaded - page.entries.length
  const progressId = createStableId('playlist-progress', jobId)
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${'public-listing:' + playlistId},0))`,
  )
  const [prior] = await tx
    .select({ details: catalogObservation.details })
    .from(catalogObservation)
    .where(eq(catalogObservation.id, progressId))
  if (
    (prior
      ? Checkpoint.parse(prior.details).loaded
      : (publication?.prefix?.length ?? 0)) !== offset ||
    prior?.details?.complete === true
  )
    throw new Error('This playlist page has been superseded.')
  if (!(await listingRequested(tx, playlistId, provider, jobId)))
    throw new Error('The playlist source changed.')
  if (publication?.prefix?.length)
    await copyPlaylistEntries(
      tx,
      playlistId,
      provider,
      jobId,
      publication.prefix,
      1,
    )
  const origin: CatalogOrigin = {
    provider,
    operation: 'playlist-contents',
    occurrenceKey: jobId,
    jobId,
    responseId,
    observedAt,
    subjectKind: 'playlist',
    subjectId: playlistId,
    page: offset,
  }
  if (offset === 0 && state.linkedPlaylistTitle)
    await retainLinkedPlaylistTitle(tx, playlistId, state.linkedPlaylistTitle, {
      provider,
      jobId,
      responseId,
      observedAt,
    })
  const tracks = await observeSpotifyListingRecordings(
    tx,
    page.entries,
    origin,
    albumCredits,
  )
  const occurrences = page.entries.flatMap(
    (entry, index): CatalogOccurrence[] => {
      const trackId = tracks[index] ?? null
      const key = createStableId(
        'playlist-entry',
        JSON.stringify([playlistId, entry.spotifyId ?? jobId, entry.position]),
      )
      const item = {
        ...origin,
        relationshipRole: 'playlist_entry',
        position: entry.position,
        details: {
          ...entry,
          ...(answers && entry.spotifyId
            ? {
                creditOutcome:
                  answers.outcomes.get(entry.spotifyId) ??
                  answers.unavailable ??
                  'not-checked',
              }
            : {}),
          artist: entry.artists.join(', ') || null,
          recordingId: null,
          version: jobId,
          responseId,
          trackId,
        },
      }
      return [
        { target: { kind: 'playlist-entry', id: key }, origin: item },
        ...(trackId
          ? [{ target: { kind: 'track', id: trackId }, origin: item }]
          : []),
      ]
    },
  )
  await observeCatalogOccurrences(tx, occurrences)
  if (publication?.tail?.length)
    await copyPlaylistEntries(
      tx,
      playlistId,
      provider,
      jobId,
      publication.tail,
      state.loaded + 1,
    )
  const complete = state.nextCursor === null && !publication?.preview
  const details = {
    ...state,
    version: jobId,
    complete,
    sourceObservedAt: null,
    ...(publication?.preview && { limited: true, ...publication.preview }),
  }
  const values = {
    provider,
    operation: 'playlist-contents',
    targetKind: 'playlist',
    targetId: playlistId,
    subjectKind: 'playlist',
    subjectId: playlistId,
    observedAt,
    jobId,
    responseId: state.responseId,
    relationshipRole: complete
      ? 'playlist_snapshot'
      : publication?.preview
        ? 'playlist_preview'
        : 'playlist_progress',
    details,
  }
  await tx
    .insert(catalogObservation)
    .values({ id: progressId, ...values })
    .onConflictDoUpdate({ target: catalogObservation.id, set: values })
}

export async function runSpotifyListing(
  context: TaskJobContext,
  input: Record<string, unknown>,
): Promise<TaskJobResult> {
  try {
    const options = Options.parse(input)
    const { playlistId, provider, read } = options
    const { jobId, requestedByUserId } = context
    if (
      !requestedByUserId ||
      !(await listingRequested(db, playlistId, provider, jobId))
    )
      return { outcome: 'stopped', stoppedMessage: 'Playlist source changed.' }
    const { spotifyId, storedSource } = await publicPlaylistSource(
      db,
      playlistId,
      requestedByUserId,
    )
    const [saved] = await db
      .select({ details: catalogObservation.details })
      .from(catalogObservation)
      .where(
        eq(catalogObservation.id, createStableId('playlist-progress', jobId)),
      )
    const current = saved ? Checkpoint.parse(saved.details) : undefined
    const previous =
      read?.version && (read.action === 'more' || read.action === 'sync')
        ? await readPlaylistGeneration(db, playlistId, provider, read.version)
        : undefined
    if (
      read?.action === 'more' &&
      (!previous || previous.marker.relationshipRole !== 'playlist_preview')
    )
      throw new Error(
        'The saved playlist preview is unavailable. Load tracks again.',
      )
    if (
      read?.action === 'sync' &&
      read.version &&
      (!previous || previous.marker.relationshipRole === 'playlist_progress')
    )
      throw new Error(
        'The saved playlist version is unavailable. Refresh the playlist.',
      )
    if (
      previous &&
      (previous.entries.length !==
        (previous.marker.details?.loaded ?? previous.marker.details?.total) ||
        previous.entries.some((row, index) => row.position !== index + 1))
    )
      throw new Error(
        'The saved playlist entries are incomplete. Refresh the playlist.',
      )
    const continuing =
      read?.action === 'more' && previous
        ? Checkpoint.parse(previous.marker.details)
        : undefined
    if (
      continuing &&
      (!continuing.nextCursor ||
        previous?.marker.details?.canResume === false ||
        previous?.entries.length !== continuing.loaded)
    )
      throw new Error(
        'The saved playlist cannot resume from its last page. Refresh the playlist.',
      )
    const prior =
      current ??
      (continuing && {
        ...continuing,
        pages: 0,
        credits: 0,
        estimated: false,
        baseLoaded: continuing.loaded,
      })
    if (!spotifyId || (prior && prior.spotifyId !== spotifyId))
      throw new Error('Playlist identity changed.')
    await assertPublicSpotifyReadAllowed(
      playlistId,
      storedSource.linked
        ? { spotifyPlaylistId: spotifyId, userId: requestedByUserId }
        : undefined,
    )
    const capture = await continueTaskResponseCapture(jobId)
    const { page, budget } = await providerOperation(
      provider,
      async ({ secrets }, plugin) => {
        const recorder = createProviderResponseRecorder(
          (data) =>
            saveProviderResponseCapture({
              jobId,
              provider,
              attempt: 1,
              capture: data,
            }),
          providerResponseSecretValues(secrets),
          undefined,
          undefined,
          spotifyListingCapturePolicy(provider),
          capture,
        )
        const request = createProviderRequest(plugin, context.assertActive, {
          beginResponseCapture: recorder('task'),
        })
        const read = async () => {
          const page = await fetchSpotifyListingPage(
            provider,
            request,
            secrets,
            spotifyId,
            prior?.nextCursor ?? null,
            prior?.loaded ?? 0,
          )
          validateListingProgress(page, prior)
          return page
        }
        const page = await read().catch(async (error: unknown) => {
          recorder.assertStored()
          if (
            !(error instanceof ProviderRequestError) ||
            error.code !== 'request-failed' ||
            (error.diagnostics?.httpStatus !== undefined &&
              error.diagnostics.httpStatus < 500)
          )
            throw error
          await context.log('warn', 'Retrying the same playlist page once.')
          await context.assertActive()
          if (!(await listingRequested(db, playlistId, provider, jobId)))
            throw error
          return read()
        })
        recorder.assertStored()
        return {
          page,
          budget: await getProviderBudgetStatus(
            provider,
            plugin.manifest.rateLimit,
          ),
        }
      },
      context.assertActive,
      'loading public Spotify playlists',
    )
    const loaded = validateListingProgress(page, prior)
    const [receipt] = await db
      .select({ id: providerResponse.id, ordinal: providerResponse.ordinal })
      .from(providerResponse)
      .where(
        and(
          eq(providerResponse.jobId, jobId),
          eq(providerResponse.provider, provider),
          eq(providerResponse.phase, 'task'),
          eq(providerResponse.bodyState, 'captured'),
          gte(providerResponse.status, 200),
          lt(providerResponse.status, 300),
          gte(providerResponse.ordinal, capture.firstOrdinal),
        ),
      )
      .orderBy(desc(providerResponse.ordinal))
      .limit(1)
    if (!receipt) throw new ProviderResponseStorageError()
    const state: State = {
      loaded,
      total: page.total,
      spotifyId,
      nextCursor: page.nextCursor,
      revision: page.revision,
      seen: [
        ...(prior?.seen ?? []),
        ...(page.nextCursor ? [page.nextCursor] : []),
      ],
      pages: (prior?.pages ?? 0) + 1,
      credits:
        (prior?.credits ?? 0) +
        (page.creditsCharged ?? 1) +
        receipt.ordinal -
        capture.firstOrdinal,
      estimated:
        !!prior?.estimated ||
        page.creditsCharged == null ||
        receipt.ordinal !== capture.firstOrdinal,
      responseId: current?.responseId ?? receipt.id,
      baseLoaded: prior?.baseLoaded,
      linkedPlaylistTitle: prior
        ? prior.linkedPlaylistTitle
        : storedSource.linked
          ? page.playlistTitle
          : undefined,
    }
    const bounded = read && read.action !== 'full'
    const pageSize = provider === 'social-fetch' ? 50 : 100
    const maximum =
      bounded && read.limit !== null
        ? Math.min(10000, (state.baseLoaded ?? 0) + read.limit)
        : page.total
    const remainingRows = Math.min(page.total, maximum) - loaded
    // The source chooses how many entries arrive per paid page. After a
    // short page, leave the cursor for an explicit continuation when a full
    // next page could exceed the chosen limit.
    const remaining = Math.max(
      0,
      Math.min(
        Math.ceil((page.total - loaded) / pageSize),
        Math.floor(remainingRows / pageSize) +
          (page.total <= maximum && remainingRows % pageSize !== 0 ? 1 : 0),
      ),
    )
    const publication: NonNullable<
      Parameters<typeof stageSpotifyListingPage>[8]
    > = {}
    if (continuing && !current) publication.prefix = previous?.entries
    if (bounded && (read.limit !== null || read.action === 'sync')) {
      const earlier = current
        ? await readPlaylistEntries(db, playlistId, provider, jobId)
        : (publication.prefix ?? [])
      const fresh = [
        ...earlier.map((row) => row.details ?? {}),
        ...page.entries,
      ]
      const dateProblem = playlistDateOrder(fresh)
      if (dateProblem) state.pauseReason = dateProblem
      // A complete traversal is authoritative even if the provider's order is
      // unsuitable for a bounded read or for lazy sync.
      if (
        page.nextCursor &&
        read.action === 'sync' &&
        previous?.entries.length
      ) {
        const overlap = checkPlaylistSync(
          fresh,
          previous,
          'spotifyId',
          page.total,
          remaining === 0,
        )
        const previousDetails = previous.marker.details ?? {}
        if (overlap.kind === 'overlap') {
          publication.tail = previous.entries.slice(overlap.matched)
          const mergedLoaded = loaded + publication.tail.length
          if (mergedLoaded > page.total)
            throw new Error(
              'The saved playlist overlap exceeds the reported total.',
            )
          publication.preview = {
            loaded: mergedLoaded,
            ...(publication.tail.length
              ? { nextCursor: null, canResume: false }
              : { canResume: true }),
          }
        } else if (overlap.kind === 'unsafe') {
          publication.preview = {
            ...previousDetails,
            version: previousDetails.version ?? read.version ?? jobId,
            loaded: previous.entries.length,
            responseId: state.responseId,
            pages: state.pages,
            credits: state.credits,
            estimated: state.estimated,
            complete: false,
            limited: true,
            nextCursor: null,
            canResume: false,
            pauseReason: overlap.reason,
          }
        }
      } else if (page.nextCursor && remaining === 0) {
        publication.preview = {
          canResume: true,
          ...(state.pauseReason && { pauseReason: state.pauseReason }),
        }
      }
    }
    const progress = {
      pagesRead: state.pages,
      totalPages: state.pages + (publication.preview ? 0 : remaining),
    }
    const message = `${loaded} of ${page.total} entries · ${state.credits} ${state.estimated ? 'estimated ' : ''}credits`
    if (!(await listingRequested(db, playlistId, provider, jobId)))
      return { outcome: 'stopped', stoppedMessage: 'Playlist source changed.' }
    // Asked before the page's transaction, which holds the library's write lock.
    const answers = await lookUpListingAlbumAnswers(page.entries)
    if (!page.nextCursor || publication.preview)
      return {
        outcome: 'complete',
        message,
        options: { progress },
        persist: (tx) =>
          stageSpotifyListingPage(
            tx,
            jobId,
            options,
            page,
            state,
            receipt.id,
            answers.credits,
            answers,
            publication,
          ),
      }
    await context.checkpoint(async (tx) => {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${'listing-budget:' + provider},0))`,
      )
      if (budget) {
        const [reserved] = await tx
          .select({
            pages: sql<number>`coalesce(sum((${scrapeJob.options}->'progress'->>'totalPages')::int - (${scrapeJob.options}->'progress'->>'pagesRead')::int),0)::int`,
          })
          .from(scrapeJob)
          .where(
            and(
              eq(scrapeJob.provider, provider),
              inArray(scrapeJob.status, ['queued', 'running']),
              sql`${scrapeJob.id} <> ${jobId}`,
              sql`${scrapeJob.options}->>'task' = ${SPOTIFY_LISTING_TASK}`,
            ),
          )
        if (
          budget.used + remaining + (reserved?.pages ?? 0) >
          budget.budget.limit
        )
          throw new Error(
            'Insufficient provider budget to finish this playlist.',
          )
      }
      await stageSpotifyListingPage(
        tx,
        jobId,
        options,
        page,
        state,
        receipt.id,
        answers.credits,
        answers,
        publication,
      )
    }, progress)
    await context.log('info', message)
    return { outcome: 'continue', noProviderRequests: false }
  } catch (error) {
    if (!(await context.isActive())) return { outcome: 'stopped' }
    return {
      outcome: 'failed',
      error: error instanceof ServerError && error.cause ? error.cause : error,
    }
  }
}
