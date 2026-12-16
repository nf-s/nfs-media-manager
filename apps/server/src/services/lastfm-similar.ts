import { and, desc, eq, inArray, sql } from 'drizzle-orm'
import { z } from 'zod'
import { isProviderItemNotFoundError } from '@repo/media-plugin-sdk'
import {
  LASTFM_SIMILAR_LIMIT,
  LASTFM_SIMILAR_MATCHES_TASK,
  LASTFM_SIMILAR_TASK,
  LastfmSimilarItemSchema,
  LastfmSimilarSchema,
  LastfmSuggestionPathSchema,
  LastfmSuggestionSchema,
  type LastfmSimilar,
  type LastfmSimilarItem,
  type LastfmSuggestion,
  type SimilarReadStep,
} from '@repo/schemas/tidal'
import { getJobActivityStage } from '@repo/schemas/job'
import { albumNameKey } from '@/lib/album-import-candidates'
import { db } from '@/lib/db'
import { ServerError } from '@/lib/error'
import { createStableId } from '@/lib/media-utils'
import {
  createProviderResponseRecorder,
  providerResponseSecretValues,
} from '@/lib/provider-response-history'
import { lastfmPlugin, requestLastFm } from '@/plugins/builtin/lastfm'
import { libraryTrack, mediaItem, scrapeJob, tidalSimilar } from '@/schemas/db'
import {
  createTaskJob,
  type JobTransaction,
  type TaskJobContext,
  type TaskJobResult,
} from './jobs'
import {
  lookUpLastfmSuggestions,
  mapLastfmSpotify,
  MUSICBRAINZ_SIMILAR_STAGE,
  SONOVAULT_SIMILAR_STAGE,
} from './lastfm-similar-lookup'
import { readLastfmTrackTargets } from './lastfm-track-facts'
import { providerOperation } from './manual-add'
import {
  lastfmSimilarMatchChanges,
  latestCatalogResponseId,
  observeLastfmSimilarMatches,
} from './music-catalog-observations'
import { createProviderRequest } from './provider-requests'
import { saveProviderResponseCapture } from './provider-response-history'
import {
  mapLastfmSuggestions,
  presentSimilarTrack,
  similarMatchReviews,
  similarTrackDetails,
} from './similar-library-matches'
import { readSimilarMatchDecisions } from './similar-match-decisions'
import {
  similarLookupJobs,
  similarReadColumns,
  summarizeSimilarRead,
} from './tidal-similar'

type Reader = Pick<typeof db, 'select' | 'execute'>

const PROVIDER = 'lastfm'

const itemId = z.string().trim().min(1).max(200)
const SimilarParamsSchema = z.object({ itemId })
const SimilarOptionsSchema = SimilarParamsSchema.extend({
  kind: z.literal('track'),
  /** The artist and track Last.fm is asked for. */
  artist: z.string().min(1).max(500),
  track: z.string().min(1).max(500),
  groupKey: z.string().min(1),
  itemTitle: z.string().min(1).max(500),
})
const StoredItemsSchema = z
  .array(LastfmSuggestionSchema)
  .max(LASTFM_SIMILAR_LIMIT)

// Last.fm writes numbers as strings in some responses and numbers in others.
const NumberSchema = z.union([
  z.number().finite(),
  z
    .string()
    .regex(/^\d{1,15}(?:\.\d{1,15})?$/)
    .transform(Number),
])
const OptionalText = z
  .string()
  .trim()
  .max(500)
  .optional()
  .transform((value) => value || undefined)
const SimilarTrackSchema = z.object({
  name: z.string().trim().min(1).max(500),
  url: z.url({ protocol: /^https?$/ }).max(2000),
  mbid: OptionalText.pipe(z.uuid().optional()).catch(undefined),
  match: NumberSchema.pipe(z.number().min(0).max(1)),
  playcount: NumberSchema.pipe(z.number().int().nonnegative()).optional(),
  duration: NumberSchema.pipe(z.number().nonnegative()).optional(),
  artist: z.object({ name: z.string().trim().min(1).max(500) }),
})
const SimilarTracksBodySchema = z.object({
  similartracks: z.object({
    track: z.union([z.array(z.unknown()), z.unknown()]),
  }),
})

/**
 * The normalized artist/track path of a Last.fm track URL
 * (`/music/Artist/_/Track`), a suggestion's identity. Null for another URL.
 */
export function lastfmTrackPath(value: string) {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return null
  }
  const [music, artist, separator, track, ...rest] = url.pathname
    .split('/')
    .filter(Boolean)
  if (
    !['www.last.fm', 'last.fm'].includes(url.hostname) ||
    music !== 'music' ||
    separator !== '_' ||
    !artist ||
    !track ||
    rest.length
  )
    return null
  const name = (segment: string) => {
    try {
      return albumNameKey(decodeURIComponent(segment.replaceAll('+', ' ')))
    } catch {
      return ''
    }
  }
  const artistName = name(artist)
  const trackName = name(track)
  return artistName && trackName ? `${artistName}/${trackName}` : null
}

/**
 * The similar tracks in a `track.getSimilar` body, in Last.fm's order. A
 * malformed entry, or one without a Last.fm track URL, is left out; a body
 * of another shape is refused.
 */
export function parseLastfmSimilarTracks(body: unknown): LastfmSuggestion[] {
  const { track } = SimilarTracksBodySchema.parse(body).similartracks
  // A single similar track is an object rather than a list.
  const entries = Array.isArray(track) ? track : track ? [track] : []
  const seen = new Set<string>()
  return entries.slice(0, LASTFM_SIMILAR_LIMIT).flatMap((entry) => {
    const parsed = SimilarTrackSchema.safeParse(entry)
    if (!parsed.success) return []
    const item = parsed.data
    const lastfmPath = lastfmTrackPath(item.url)
    if (!lastfmPath || seen.has(lastfmPath)) return []
    seen.add(lastfmPath)
    const suggestion = LastfmSuggestionSchema.safeParse({
      provider: PROVIDER,
      lastfmPath,
      title: item.name,
      artists: [item.artist.name],
      url: item.url.replace(/^http:/, 'https:'),
      durationSec: item.duration ? Math.round(item.duration) : null,
      match: item.match,
      ...(item.mbid ? { mbid: item.mbid } : {}),
      ...(item.playcount === undefined ? {} : { playcount: item.playcount }),
    })
    return suggestion.success ? [suggestion.data] : []
  })
}

async function requireTrack(id: string) {
  const [track] = await db
    .select({ id: mediaItem.id })
    .from(mediaItem)
    .innerJoin(libraryTrack, eq(libraryTrack.mediaItemId, mediaItem.id))
    .where(
      and(
        eq(mediaItem.id, id),
        eq(mediaItem.mediaType, 'track'),
        sql`${mediaItem.metadata}->>'legacyHidden' is distinct from 'true'`,
      ),
    )
  if (!track)
    throw new ServerError({
      statusCode: 404,
      message: 'Library track not found.',
    })
}

/**
 * The seed is the name the track's scrobbles were recorded under, otherwise
 * its title and first credited artist.
 */
export async function prepareLastfmSimilar(
  userId: string | null,
  input: Record<string, unknown>,
) {
  const { itemId: id } = SimilarParamsSchema.parse(input)
  await requireTrack(id)
  const [target] = await readLastfmTrackTargets(db, [id])
  if (!target)
    throw new ServerError({
      statusCode: 409,
      message: 'The track has no artist to ask Last.fm about.',
    })
  return SimilarOptionsSchema.parse({
    kind: 'track',
    itemId: id,
    artist: target.artistName.slice(0, 500),
    track: target.trackName.slice(0, 500),
    groupKey: createStableId(LASTFM_SIMILAR_TASK, JSON.stringify([userId, id])),
    itemTitle: target.title.trim().slice(0, 500) || id,
  })
}

/**
 * One `track.getSimilar` request through Last.fm's request gate, its
 * response stored with the job. A seed Last.fm does not know (error 6) has
 * no similar tracks; the empty list is stored like any other. The
 * suggestions are then identified for playback (SIMILAR-14 to SIMILAR-16):
 * MusicBrainz and the first Sonovault batch in this request, the rest queued.
 */
export async function runLastfmSimilar(
  context: TaskJobContext,
  input: Record<string, unknown>,
): Promise<TaskJobResult> {
  try {
    const options = SimilarOptionsSchema.parse(input)
    await context.assertActive()
    await context.activity('Reading similar tracks from Last.fm')
    const read = await providerOperation(
      PROVIDER,
      async ({ secrets }) => {
        const recorder = createProviderResponseRecorder(
          (capture) =>
            saveProviderResponseCapture({
              jobId: context.jobId,
              provider: PROVIDER,
              attempt: 1,
              capture,
            }),
          providerResponseSecretValues(secrets),
          lastfmPlugin.sanitizeResponseCapture,
          lastfmPlugin.sanitizeNativeJsonResponseCapture,
        )
        const request = createProviderRequest(
          lastfmPlugin,
          context.assertActive,
          {
            ...(context.maxSlotWaitMs === undefined
              ? {}
              : { maxSlotWaitMs: context.maxSlotWaitMs }),
            beginResponseCapture: recorder('task'),
          },
        )
        try {
          const body = await requestLastFm(
            { secrets, request, recordDiagnostic: () => undefined },
            'track.getSimilar',
            {
              artist: options.artist,
              track: options.track,
              autocorrect: '1',
              limit: String(LASTFM_SIMILAR_LIMIT),
            },
          )
          recorder.assertStored()
          return { known: true, suggestions: parseLastfmSimilarTracks(body) }
        } catch (error) {
          if (!isProviderItemNotFoundError(error)) throw error
          recorder.assertStored()
          return { known: false, suggestions: [] }
        }
      },
      context.assertActive,
      'reading similar tracks',
      context.maxSlotWaitMs,
    )
    if (!(await context.isActive())) return { outcome: 'stopped' }
    const [mapped, previous] = await Promise.all([
      mapLastfmSuggestions(db, read.suggestions),
      storedPage(db, options.itemId),
    ])
    const lookup = await lookUpLastfmSuggestions(context, {
      itemId: options.itemId,
      mapped,
      previous: previous?.items ?? [],
    })
    if (!lookup || !(await context.isActive())) return { outcome: 'stopped' }
    const readAt = new Date()
    const items = StoredItemsSchema.parse(lookup.items)
    // What each row opens, recorded with the list (SIMILAR-27).
    const [rows, responseId] = await Promise.all([
      presentedRows(options.itemId, items),
      latestCatalogResponseId(db, context.jobId, PROVIDER),
    ])
    return {
      outcome: 'complete',
      message: [
        read.known
          ? `Read ${items.length} similar tracks from Last.fm.`
          : 'Last.fm does not know the track: no similar tracks.',
        lookup.message,
      ]
        .filter(Boolean)
        .join(' '),
      options: {
        count: items.length,
        ...(read.known ? {} : { known: false }),
        ...lookup.options,
      },
      persist: async (tx) => {
        const [item] = await tx
          .select({ id: mediaItem.id })
          .from(mediaItem)
          .where(eq(mediaItem.id, options.itemId))
        if (!item) return
        const values = {
          kind: 'track',
          items,
          scrapeJobId: context.jobId,
          readAt,
        }
        await tx
          .insert(tidalSimilar)
          .values({
            mediaItemId: options.itemId,
            provider: PROVIDER,
            ...values,
          })
          .onConflictDoUpdate({
            target: [tidalSimilar.mediaItemId, tidalSimilar.provider],
            set: { ...values, updatedAt: readAt },
          })
        await observeLastfmSimilarMatches(
          tx,
          rows.map((row, index) => ({ row, position: index + 1 })),
          {
            seedId: options.itemId,
            complete: true,
            jobId: context.jobId,
            responseId,
            observedAt: readAt,
          },
        )
      },
    }
  } catch (error) {
    if (!(await context.isActive())) return { outcome: 'stopped' }
    return { outcome: 'failed', error }
  }
}

async function storedPage(database: Reader, id: string) {
  const [row] = await database
    .select({
      items: tidalSimilar.items,
      readAt: tidalSimilar.readAt,
      jobId: tidalSimilar.scrapeJobId,
      savedReadCreatedAt: scrapeJob.createdAt,
    })
    .from(tidalSimilar)
    .leftJoin(scrapeJob, eq(scrapeJob.id, tidalSimilar.scrapeJobId))
    .innerJoin(mediaItem, eq(mediaItem.id, tidalSimilar.mediaItemId))
    .where(
      and(
        eq(tidalSimilar.mediaItemId, id),
        eq(tidalSimilar.provider, PROVIDER),
        eq(mediaItem.mediaType, 'track'),
        sql`${mediaItem.metadata}->>'legacyHidden' is distinct from 'true'`,
      ),
    )
  if (!row) return null
  const items = StoredItemsSchema.safeParse(row.items)
  return {
    items: items.success ? items.data : [],
    readAt: row.readAt,
    jobId: row.jobId,
    savedReadCreatedAt: row.savedReadCreatedAt,
  }
}

/** Activities of a Last.fm read that name a step of their own. */
const readStepStages = new Map<string, SimilarReadStep>([
  [MUSICBRAINZ_SIMILAR_STAGE, 'musicbrainz'],
  [SONOVAULT_SIMILAR_STAGE, 'sonovault'],
])

/**
 * The read the list shows, with its steps: the one just made, else one of
 * the track's still queued or running, else the read that stored the list.
 */
async function readSummary(
  database: Reader,
  id: string,
  jobId: string | null,
  storedJobId: string | null,
) {
  const [active] = jobId
    ? []
    : await database
        .select(similarReadColumns)
        .from(scrapeJob)
        .where(
          and(
            inArray(scrapeJob.status, ['queued', 'running']),
            eq(scrapeJob.provider, PROVIDER),
            sql`${scrapeJob.options}->>'task' = ${LASTFM_SIMILAR_TASK}`,
            sql`${scrapeJob.options}->>'itemId' = ${id}`,
          ),
        )
        .orderBy(desc(scrapeJob.createdAt), desc(scrapeJob.id))
        .limit(1)
  const readId = jobId ?? storedJobId
  const [read] = active
    ? [active]
    : readId
      ? await database
          .select(similarReadColumns)
          .from(scrapeJob)
          .where(eq(scrapeJob.id, readId))
      : []
  if (!read) return null
  const stage = getJobActivityStage(read.options)?.stage
  return summarizeSimilarRead(
    read,
    PROVIDER,
    stage ? readStepStages.get(stage) : undefined,
  )
}

/** Current review candidates for a stored Last.fm suggestion, under the caller's transaction. */
export async function findStoredLastfmMatchReview(
  database: Reader,
  seedId: string,
  suggestionKey: string,
) {
  const page = await storedPage(database, seedId)
  const suggestion = page?.items.find(
    ({ lastfmPath }) => lastfmPath === suggestionKey,
  )
  if (!suggestion) return null
  const [item] = await mapLastfmSuggestions(database, [suggestion])
  if (!item?.reviewEvidence) return null
  const reviews = await similarMatchReviews(database, [
    { key: suggestionKey, evidence: item.reviewEvidence },
  ])
  return reviews.get(suggestionKey) ?? null
}

/**
 * Suggestions of the seed's stored list with what each maps to now, as its
 * Similar tab shows them.
 */
async function presentLastfmSuggestions(
  id: string,
  suggestions: readonly LastfmSuggestion[],
  browse: boolean,
  eligibleOnly = false,
) {
  const [mapped, decisions] = await Promise.all([
    mapLastfmSuggestions(db, suggestions),
    readSimilarMatchDecisions(
      db,
      PROVIDER,
      id,
      suggestions.map(({ lastfmPath }) => lastfmPath),
      browse,
    ),
  ])
  const reviews = await similarMatchReviews(
    db,
    mapped.map((item) => ({
      key: item.lastfmPath,
      evidence: item.reviewEvidence,
    })),
    decisions,
  )
  const trackIds = [
    ...new Set(
      mapped.flatMap(
        (item) => reviews.get(item.lastfmPath)?.targetId ?? item.trackId ?? [],
      ),
    ),
  ]
  const [tracks, spotify] = await Promise.all([
    similarTrackDetails(db, trackIds, browse, eligibleOnly),
    mapLastfmSpotify(db, mapped),
  ])
  // The schema leaves out what only the mapping needed.
  return mapped.flatMap(({ trackId, ...item }, index) => {
    const review = reviews.get(item.lastfmPath)
    const targetId = review?.targetId ?? trackId
    const track = targetId ? tracks.get(targetId) : undefined
    if (eligibleOnly && !track) return []
    const presentation = presentSimilarTrack(
      track,
      review,
      decisions.get(item.lastfmPath)?.listeningTimes,
    )
    const verifiedPlays = review?.candidates.some(
      ({ id, spotifyTrackId }) =>
        spotifyTrackId !== null && review.decision?.trackIds.includes(id),
    )
    return [
      {
        ...item,
        ...(verifiedPlays
          ? { spotify: null, spotifySource: null }
          : spotify[index]),
        ...presentation,
      },
    ]
  })
}

/**
 * The stored list with what each suggestion maps to now, and the job that
 * stored it, or `jobId`: the read just made.
 */
async function readLastfmSimilar(
  id: string,
  {
    browse = false,
    jobId,
    eligibleOnly = false,
  }: {
    browse?: boolean
    jobId?: string
    eligibleOnly?: boolean
  } = {},
): Promise<LastfmSimilar> {
  await requireTrack(id)
  const page = await storedPage(db, id)
  const [items, job, { lookupJob, lookupJobs }, responseId] = await Promise.all(
    [
      presentLastfmSuggestions(id, page?.items ?? [], browse, eligibleOnly),
      readSummary(db, id, jobId ?? null, page?.jobId ?? null),
      similarLookupJobs(db, id, PROVIDER),
      page?.jobId ? latestCatalogResponseId(db, page.jobId, PROVIDER) : null,
    ],
  )
  return LastfmSimilarSchema.parse({
    provider: PROVIDER,
    kind: 'track',
    itemId: id,
    job,
    lookupJob,
    lookupJobs,
    readAt: page?.readAt.toISOString() ?? null,
    savedReadCreatedAt: page?.savedReadCreatedAt?.toISOString(),
    response:
      page?.jobId && responseId ? { jobId: page.jobId, responseId } : null,
    items,
  })
}

/** The rows as the seed's Similar tab shows them, to record what they open. */
async function presentedRows(
  seedId: string,
  suggestions: readonly LastfmSuggestion[],
): Promise<LastfmSimilarItem[]> {
  return LastfmSimilarItemSchema.array().parse(
    await presentLastfmSuggestions(seedId, suggestions, false),
  )
}

/**
 * The rows of the seed's stored list (one, with `lastfmPath`) with what each
 * opens now, and when the list was read; null when the seed has no stored
 * list.
 */
async function presentStoredLastfmRows(seedId: string, lastfmPath?: string) {
  const page = await storedPage(db, seedId)
  if (!page) return null
  const suggestions = lastfmPath
    ? page.items.filter((item) => item.lastfmPath === lastfmPath)
    : page.items
  const positions = new Map(
    page.items.map((item, index) => [item.lastfmPath, index + 1]),
  )
  const rows = suggestions.length
    ? await presentedRows(seedId, suggestions)
    : []
  return {
    readAt: page.readAt,
    rows: rows.map((row) => ({
      row,
      position: positions.get(row.lastfmPath) ?? 0,
    })),
  }
}

/**
 * Whether the seed's stored list is still the one read at `readAt`, locking
 * it until the transaction ends, so a read made meanwhile, which records its
 * own rows, is not overwritten by rows presented from the list it replaced.
 */
async function sameStoredList(
  tx: JobTransaction,
  seedId: string,
  readAt: Date,
) {
  const [row] = await tx
    .select({ readAt: tidalSimilar.readAt })
    .from(tidalSimilar)
    .where(
      and(
        eq(tidalSimilar.mediaItemId, seedId),
        eq(tidalSimilar.provider, PROVIDER),
      ),
    )
    .for('update')
  return row?.readAt.getTime() === readAt.getTime()
}

/**
 * Records what one row of the seed's stored list opens after the owner
 * decided or matched it (SIMILAR-27).
 */
export async function recordLastfmSimilarMatch(
  seedId: string,
  lastfmPath: string,
) {
  const page = await presentStoredLastfmRows(seedId, lastfmPath)
  if (!page?.rows.length) return
  await db.transaction(async (tx) => {
    if (await sameStoredList(tx, seedId, page.readAt))
      await observeLastfmSimilarMatches(tx, page.rows, {
        seedId,
        complete: false,
        observedAt: new Date(),
      })
  })
}

const MatchesOptionsSchema = z.object({
  itemId: itemId.optional(),
  apply: z.boolean().default(false),
})

export async function prepareLastfmSimilarMatches(
  _userId: string | null,
  input: Record<string, unknown>,
) {
  const { itemId: id, apply } = MatchesOptionsSchema.parse(input)
  if (id && !(await storedPage(db, id)))
    throw new ServerError({
      statusCode: 404,
      message: 'The track has no stored Last.fm Similar list.',
    })
  // One pass per scope at a time: a second request joins the active one.
  return {
    ...(id && { itemId: id }),
    apply,
    groupKey: createStableId(
      LASTFM_SIMILAR_MATCHES_TASK,
      `${apply ? 'apply' : 'plan'}:${id ?? 'library'}`,
    ),
  }
}

/**
 * Brings the records of what each stored Last.fm Similar row opens up to
 * date (SIMILAR-27): one seed's list with `itemId`, otherwise every stored
 * list, one list at a time. Without `apply` it only counts the records it
 * would write. Rows already recorded as they are add nothing, so running it
 * again writes nothing new. Reads stored lists only and sends no provider
 * request.
 */
export async function runLastfmSimilarMatches(
  context: TaskJobContext,
  input: Record<string, unknown>,
): Promise<TaskJobResult> {
  const { itemId: id, apply } = MatchesOptionsSchema.parse(input)
  await context.assertActive()
  const seeds = id
    ? [id]
    : (
        await db
          .select({ id: tidalSimilar.mediaItemId })
          .from(tidalSimilar)
          .where(
            and(
              eq(tidalSimilar.provider, PROVIDER),
              eq(tidalSimilar.kind, 'track'),
            ),
          )
          .orderBy(tidalSimilar.mediaItemId)
      ).map((row) => row.id)
  const counts = { lists: 0, rows: 0, recorded: 0, released: 0, skipped: 0 }
  for (const [index, seedId] of seeds.entries()) {
    await context.activity(
      `Reading stored Last.fm Similar lists (${index + 1} of ${seeds.length})`,
    )
    const page = await presentStoredLastfmRows(seedId)
    if (page) {
      const changes = apply
        ? await context.checkpoint(async (tx) =>
            (await sameStoredList(tx, seedId, page.readAt))
              ? observeLastfmSimilarMatches(tx, page.rows, {
                  seedId,
                  complete: true,
                  jobId: context.jobId,
                  observedAt: new Date(),
                })
              : null,
          )
        : await lastfmSimilarMatchChanges(db, seedId, page.rows, true)
      counts.lists += 1
      counts.rows += page.rows.length
      if (changes) {
        counts.released += changes.filter(
          ({ details }) => details.released,
        ).length
        counts.recorded += changes.filter(
          ({ details }) => !details.released,
        ).length
      } else counts.skipped += 1
    }
    if (!(await context.isActive())) return { outcome: 'stopped' }
  }
  const verb = apply ? 'Recorded' : 'Would record'
  return {
    outcome: 'complete',
    message: `${verb} ${counts.recorded} rows and ${counts.released} releases for ${counts.lists} Last.fm Similar lists.`,
    noProviderRequests: true,
    options: { apply, ...counts },
  }
}

/**
 * One suggestion of the track's stored Last.fm list, by its path, with what
 * it maps to now; null when the list has no such suggestion. Refused for a
 * track that is not in the library.
 */
export async function findStoredLastfmSuggestion(input: {
  id: string
  lastfmPath: string
}) {
  const id = itemId.parse(input.id)
  const lastfmPath = LastfmSuggestionPathSchema.parse(input.lastfmPath)
  const list = await readLastfmSimilar(id)
  return list.items.find((item) => item.lastfmPath === lastfmPath) ?? null
}

export async function getLastfmSimilar(input: {
  id: string
  browse?: boolean
  eligibleOnly?: 'true' | 'false'
}) {
  return readLastfmSimilar(itemId.parse(input.id), {
    browse: input.browse,
    eligibleOnly: input.browse === true && input.eligibleOnly === 'true',
  })
}

/**
 * Reads the track's similar tracks from Last.fm in this request, through the
 * request gate, and returns the Last.fm source of its Similar tab.
 */
export async function refreshLastfmSimilar(
  input: { id: string },
  userId: string | null,
): Promise<LastfmSimilar> {
  const id = itemId.parse(input.id)
  await requireTrack(id)
  const job = await createTaskJob(LASTFM_SIMILAR_TASK, userId, {
    taskOptions: { itemId: id },
  })
  return readLastfmSimilar(id, { jobId: job.id })
}
