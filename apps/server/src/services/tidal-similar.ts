import { and, asc, desc, eq, gt, inArray, sql } from 'drizzle-orm'
import { z } from 'zod'
import type { JsonValue } from '@repo/schemas/common'
import { getJobActivityStage } from '@repo/schemas/job'
import { isProviderItemNotFoundError } from '@repo/media-plugin-sdk'
import {
  SPOTIFY_SIMILAR_LOOKUP_TASK,
  TIDAL_SIMILAR_LIMIT,
  TIDAL_SIMILAR_TASK,
  TIDAL_SIMILAR_TRACK_LIMIT,
  TIDAL_SIMILAR_TRACK_PAGES,
  TIDAL_TRACK_MATCH_TASK,
  TidalIdSchema,
  TidalSimilarKindSchema,
  TidalSimilarSchema,
  TidalSimilarSourceSchema,
  TidalSuggestionSchema,
  TidalTrackMatchReasonSchema,
  type SimilarLookupJobs,
  type SimilarProvider,
  type SimilarReadStep,
  type TidalSimilar,
  type TidalSimilarItem,
  type TidalSimilarJob,
  type TidalSimilarKind,
  type TidalSimilarSource,
  type TidalSimilarUnmatched,
  type TidalSuggestion,
} from '@repo/schemas/tidal'
import {
  SONOVAULT_REFRESH_MONTHS,
  SONOVAULT_SIMILAR_LOOKUP_TASK,
  SonovaultReferenceMetadataSchema,
} from '@repo/schemas/sonovault'
import { db } from '@/lib/db'
import { cloudQueue, type TidalSaveMessage } from '@/lib/runtime'
import { ServerError } from '@/lib/error'
import { validIsrc } from '@/lib/isrc'
import { createStableId } from '@/lib/media-utils'
import { sonovaultLinkReferenceTypes } from '@/lib/sonovault-api'
import {
  createProviderResponseRecorder,
  providerResponseSecretValues,
} from '@/lib/provider-response-history'
import {
  TidalSimilarDocumentSchema,
  tidalCountry,
  tidalToken,
} from '@/lib/tidal-api'
import {
  mediaItem,
  providerResponse,
  providerReference,
  scrapeJob,
  scrapeJobItem,
  scrapeJobLog,
  spotifyCodeLookup,
  tidalSimilar,
} from '@/schemas/db'
import {
  completeTaskJobCheckpoint,
  createJob,
  createTaskJob,
  failSimilarRead,
  withRunningJob,
  type JobTransaction,
  type TaskJobContext,
  type TaskJobResult,
} from './jobs'
import { providerOperation } from './manual-add'
import {
  latestCatalogResponseId,
  observeTidalSuggestions,
  observeTidalSimilarLibraryMatches,
  tidalSuggestionMedia,
} from './music-catalog-observations'
import {
  discoveryCoreBasis,
  discoveryCoreEvidence,
} from './catalog-core-discoveries'
import { resolveDiscoveryReferences } from './catalog-discoveries'
import { artistGenresByBilledName } from './music-tags'
import { createProviderRequest } from './provider-requests'
import { saveProviderResponseCapture } from './provider-response-history'
import { appendProviderTaskReplayStep } from './provider-task-replay'
import {
  libraryItemsByCode,
  libraryMembershipByTidalId,
  librarySimilarGenres,
  presentSimilarTrack,
  similarMatchReviews,
  similarTrackDetails,
  mapSuggestions,
  spotifyLookups,
  type MappedSimilarItem,
} from './similar-library-matches'
import {
  readSimilarMatchDecisions,
  type SimilarMatchDecision,
} from './similar-match-decisions'
import { codeKey } from './spotify-code-search'
import {
  lookupSimilarAlbumGenres,
  readSimilarSonovaultAlbums,
  SimilarAlbumResponsesSchema,
} from './sonovault-similar-albums'
import {
  mapSimilarTracksThroughSonovault,
  readSimilarSonovaultTracks,
  similarTrackCheck,
} from './sonovault-similar-lookup'
import {
  lookupTidalSimilar,
  similarSuggestions,
  similarSuggestionPages,
  similarTrackResponseUrl,
} from './tidal-similar-lookup'
import { reconcileSimilarArtistCredits } from './catalog-artist-reconciliation'
import { reconcileTidalJobArtists } from './tidal-artist-reconciliation'
import { matchTarget } from './tidal-track-match'
import { tryLockLibraryTrackWrites } from './album-library-tracks'
import { lockLibraryTrackWritesInTransaction } from './library-write-coordination'

type Reader = Pick<typeof db, 'select' | 'execute'>

const PROVIDER = 'tidal'
type SimilarJobTask =
  | typeof TIDAL_SIMILAR_TASK
  | typeof SPOTIFY_SIMILAR_LOOKUP_TASK
  | typeof SONOVAULT_SIMILAR_LOOKUP_TASK
/** A Spotify search that found nothing is tried again after this long. */
export const SPOTIFY_MISS_RETRY_MS = 30 * 24 * 60 * 60 * 1000

const itemId = z.string().trim().min(1).max(200)
const SimilarParamsSchema = z.object({
  kind: TidalSimilarKindSchema,
  itemId,
})
const TidalIdSourceSchema = TidalSimilarSourceSchema.shape.kind
const SimilarOptionsSchema = SimilarParamsSchema.extend({
  tidalId: TidalIdSchema,
  /** Where the TIDAL ID came from; reads queued before SONO-27 used TIDAL's. */
  tidalIdSource: TidalIdSourceSchema.default('tidal'),
  /** The job that recorded the TIDAL ID, when known. */
  tidalIdJobId: z.string().nullable().default(null),
  /** For a Sonovault ID: the stored response its record was read from. */
  sonovaultResponseId: z.string().nullable().default(null),
  groupKey: z.string().min(1),
  itemTitle: z.string().min(1).max(500),
})
/** What a read's job options say about the ID it used. */
const ReadSourceSchema = z.object({
  tidalId: TidalIdSchema,
  tidalIdSource: TidalIdSourceSchema.default('tidal'),
  tidalIdJobId: z.string().nullable().default(null),
})
const SimilarTrackResponsesSchema = z.object({
  sonovault: z.object({ responseId: z.string().optional() }).optional(),
  sonovaultTrackResponses: z
    .array(z.string())
    .max(TIDAL_SIMILAR_LIMIT)
    .default([]),
})
const SimilarAlbumReadSchema = z.object({
  sonovaultAlbumResponses: SimilarAlbumResponsesSchema,
})
const StoredItemsSchema = z
  .array(TidalSuggestionSchema)
  .max(TIDAL_SIMILAR_TRACK_LIMIT)

const kindOf = (kind: 'albums' | 'tracks'): TidalSimilarKind =>
  kind === 'albums' ? 'album' : 'track'

/**
 * A column of the outer query named with its table: drizzle writes a column
 * in the select list of a one-table query bare, which this subquery in the
 * select list would read as its own.
 */
const outerColumn = (table: string, column: string) =>
  sql`${sql.identifier(table)}.${sql.identifier(column)}`

/**
 * An explicit choice precedes an automatic track match, then an alignment.
 * Distinct IDs at the winning priority leave the seed unresolved.
 */
function currentTidalReference(kind: TidalSimilarKind) {
  return sql`(select jsonb_build_object('count', count(*), 'tidalId', min(external_id), 'jobId', min(job_id))
    from (select r.external_id, r.metadata->>'jobId' as job_id, dense_rank() over (order by
      case when r.metadata->>'matchReason' = 'manual' or r.metadata->>'manualOverride' = 'true' then 0
        when r.metadata->>'source' = 'tidal-track-match' then 1 else 2 end) as priority
    from provider_reference r
    where r.media_item_id = ${outerColumn('media_item', 'id')} and r.provider = 'tidal'
      and r.reference_type = ${kind} and r.external_id ~ '^[0-9]{1,20}$'
      and r.metadata->>'selection' is distinct from 'alternate'
      and r.metadata->>'verified' is distinct from 'false'
      and r.metadata->>'rejected' is distinct from 'true'
      and r.metadata->>'superseded' is distinct from 'true'
    ) ranked where priority = 1)`
}

const SeedReferenceSchema = z.object({
  count: z.number().int().nonnegative(),
  tidalId: TidalIdSchema.nullable(),
  jobId: z.string().nullable(),
})

type IdSource = TidalSimilarSource & { sonovaultResponseId: string | null }

/**
 * Each track's TIDAL ID from its Sonovault record (SONO-27): only a verified
 * record, since an unverified one may be another version of the recording,
 * and not an ID TIDAL said it does not know while the record is unchanged.
 * A track with two such records has none.
 */
async function sonovaultTidalIds(
  database: Pick<typeof db, 'select'>,
  trackIds: readonly string[],
): Promise<Map<string, IdSource>> {
  const found = new Map<string, IdSource>()
  if (!trackIds.length) return found
  const references = await database
    .select({
      trackId: providerReference.mediaItemId,
      externalId: providerReference.externalId,
      metadata: providerReference.metadata,
    })
    .from(providerReference)
    .where(
      and(
        inArray(providerReference.mediaItemId, [...trackIds]),
        eq(providerReference.provider, 'sonovault'),
        eq(providerReference.referenceType, sonovaultLinkReferenceTypes.tidal),
        sql`${providerReference.metadata}->'verified' = 'true'::jsonb
          and ${providerReference.externalId} ~ '^[0-9]{1,20}$'
          and ${providerReference.metadata}->>'rejected' is distinct from 'true'
          and ${providerReference.metadata}->>'superseded' is distinct from 'true'
          and not exists (
            select from provider_reference native
            where native.media_item_id = ${providerReference.mediaItemId}
              and native.provider = 'tidal' and native.reference_type = 'track'
              and native.external_id = ${providerReference.externalId}
              and (native.metadata->>'rejected' = 'true' or native.metadata->>'superseded' = 'true'
                or native.metadata->>'selection' = 'alternate')
          )`,
      ),
    )
    .orderBy(providerReference.mediaItemId, providerReference.id)
  const byTrack = new Map<string, typeof references>()
  for (const reference of references)
    byTrack.set(reference.trackId, [
      ...(byTrack.get(reference.trackId) ?? []),
      reference,
    ])
  const sources = [...byTrack].flatMap(([trackId, rows]) => {
    const [reference] = rows
    if (rows.length !== 1 || !reference) return []
    const tidalId = TidalIdSchema.safeParse(reference.externalId)
    const metadata = SonovaultReferenceMetadataSchema.safeParse(
      reference.metadata,
    )
    if (!tidalId.success || !metadata.success || !metadata.data.verified)
      return []
    return [{ trackId, tidalId: tidalId.data, metadata: metadata.data }]
  })
  if (!sources.length) return found
  const dead = await database
    .select({
      itemId: sql<string | null>`${scrapeJob.options}->>'itemId'`,
      tidalId: sql<string | null>`${scrapeJob.options}->>'tidalId'`,
      responseId: sql<
        string | null
      >`${scrapeJob.options}->>'sonovaultResponseId'`,
    })
    .from(scrapeJob)
    .where(
      and(
        sql`${scrapeJob.options}->>'task' = ${sql.raw(`'${TIDAL_SIMILAR_TASK}'`)}`,
        inArray(
          sql`${scrapeJob.options}->>'itemId'`,
          sources.map(({ trackId }) => trackId),
        ),
        sql`${scrapeJob.options}->>'tidalIdDead' = 'true'`,
      ),
    )
  const deadKeys = new Set(
    dead.map(({ itemId, tidalId, responseId }) =>
      JSON.stringify([itemId, tidalId, responseId]),
    ),
  )
  for (const { trackId, tidalId, metadata } of sources)
    if (!deadKeys.has(JSON.stringify([trackId, tidalId, metadata.responseId])))
      found.set(trackId, {
        kind: 'sonovault',
        tidalId,
        jobId: metadata.jobId,
        sonovaultResponseId: metadata.responseId,
      })
  return found
}

/**
 * The TIDAL ID of each track among `ids` that has one, by the rule a
 * track's similar-tracks read follows: TIDAL's own match, else a verified
 * Sonovault record's. Tracks without one are left out.
 */
export async function trackTidalIds(
  database: Pick<typeof db, 'select'>,
  ids: readonly string[],
): Promise<Map<string, string>> {
  const found = new Map<string, string>()
  if (!ids.length) return found
  const rows = await database
    .select({ id: mediaItem.id, native: currentTidalReference('track') })
    .from(mediaItem)
    .where(
      and(
        inArray(mediaItem.id, [...ids]),
        eq(mediaItem.mediaType, 'track'),
        sql`${mediaItem.metadata}->>'legacyHidden' is distinct from 'true'`,
      ),
    )
  const open: string[] = []
  for (const row of rows) {
    const native = SeedReferenceSchema.parse(row.native)
    if (native.count === 1 && native.tidalId) found.set(row.id, native.tidalId)
    else if (native.count === 0) open.push(row.id)
  }
  for (const [id, source] of await sonovaultTidalIds(database, open))
    found.set(id, source.tidalId)
  return found
}

/**
 * A visible library album or track, its TIDAL ID and its stored read. The ID
 * is TIDAL's own match or album job, which includes the owner's choice in
 * review; for a track without one, its verified Sonovault record's.
 */
async function similarTarget(
  database: Pick<typeof db, 'select'>,
  kind: TidalSimilarKind,
  id: string,
) {
  const [target] = await database
    .select({
      title: mediaItem.title,
      versionGroupId:
        kind === 'track'
          ? sql<string | null>`(select lt.version_group_id from library_track lt
              where lt.media_item_id = ${mediaItem.id})`
          : sql<null>`null`,
      nativeReference: currentTidalReference(kind),
      items: tidalSimilar.items,
      readAt: tidalSimilar.readAt,
      savedJobId: tidalSimilar.scrapeJobId,
      savedReadCreatedAt: scrapeJob.createdAt,
      readOptions: scrapeJob.options,
    })
    .from(mediaItem)
    .leftJoin(
      tidalSimilar,
      and(
        eq(tidalSimilar.mediaItemId, mediaItem.id),
        eq(tidalSimilar.provider, PROVIDER),
      ),
    )
    .leftJoin(scrapeJob, eq(scrapeJob.id, tidalSimilar.scrapeJobId))
    .where(
      and(
        eq(mediaItem.id, id),
        eq(mediaItem.mediaType, kind),
        sql`${mediaItem.metadata}->>'legacyHidden' is distinct from 'true'`,
      ),
    )
  if (!target) return undefined
  const native = SeedReferenceSchema.parse(target.nativeReference)
  const items = StoredItemsSchema.safeParse(target.items)
  const read = ReadSourceSchema.safeParse(target.readOptions)
  const tracks = SimilarTrackResponsesSchema.safeParse(target.readOptions)
  const albums = SimilarAlbumReadSchema.safeParse(target.readOptions)
  const source: IdSource | null =
    native.count === 1 && native.tidalId
      ? {
          kind: 'tidal',
          tidalId: native.tidalId,
          jobId: native.jobId,
          sonovaultResponseId: null,
        }
      : kind === 'track' && native.count === 0
        ? ((await sonovaultTidalIds(database, [id])).get(id) ?? null)
        : null
  return {
    title: target.title.trim(),
    versionGroupId: target.versionGroupId,
    id,
    savedJobId: target.savedJobId,
    savedReadCreatedAt: target.savedReadCreatedAt,
    tidalId: source?.tidalId ?? null,
    source,
    items: items.success ? items.data : [],
    readAt: target.readAt,
    sonovaultTrackResponses: tracks.success
      ? [
          ...(tracks.data.sonovault?.responseId
            ? [tracks.data.sonovault.responseId]
            : []),
          ...tracks.data.sonovaultTrackResponses,
        ]
      : [],
    sonovaultAlbumResponses: albums.success
      ? albums.data.sonovaultAlbumResponses
      : [],
    readSource:
      target.readAt && read.success
        ? TidalSimilarSourceSchema.parse({
            kind: read.data.tidalIdSource,
            tidalId: read.data.tidalId,
            jobId: read.data.tidalIdJobId,
          })
        : null,
  }
}

function notFound(kind: TidalSimilarKind): never {
  throw new ServerError({
    statusCode: 404,
    message: kind === 'album' ? 'Album not found.' : 'Library track not found.',
  })
}

export async function prepareTidalSimilar(
  userId: string | null,
  input: Record<string, unknown>,
) {
  const { kind, itemId: id } = SimilarParamsSchema.parse(input)
  const target = await similarTarget(db, kind, id)
  if (!target) notFound(kind)
  if (!target.source)
    throw new ServerError({
      statusCode: 409,
      message: 'Not matched on TIDAL.',
    })
  return SimilarOptionsSchema.parse({
    kind,
    itemId: id,
    tidalId: target.source.tidalId,
    tidalIdSource: target.source.kind,
    tidalIdJobId: target.source.jobId,
    sonovaultResponseId: target.source.sonovaultResponseId,
    groupKey: createStableId(
      TIDAL_SIMILAR_TASK,
      JSON.stringify([userId, kind, id]),
    ),
    itemTitle: target.title.slice(0, 500) || id,
  })
}

/**
 * The suggestions that still need a Spotify lookup: not in the library, with
 * a valid code, and never looked up, missed longer ago than the retry
 * interval, or mapped by Sonovault longer ago than its refresh interval
 * (SONO-10). At most one per code.
 */
export async function suggestionsNeedingSpotify(
  database: Reader,
  kind: TidalSimilarKind,
  suggestions: readonly TidalSuggestion[],
  now = new Date(),
) {
  return uniqueSpotifyCodes(
    await eligibleSpotifyLookups(database, kind, suggestions, now),
  )
}

function uniqueSpotifyCodes<T extends { key: string }>(items: T[]) {
  const seen = new Set<string>()
  return items.filter(({ key }) => {
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

/**
 * The suggestions not in the library by code or TIDAL ID, with a valid code
 * whose Spotify lookup is due, each with its code key.
 */
export async function eligibleSpotifyLookups(
  database: Reader,
  kind: TidalSimilarKind,
  suggestions: readonly TidalSuggestion[],
  now = new Date(),
) {
  const keyed = suggestions.flatMap((suggestion) => {
    const key = suggestion.code ? codeKey(kind, suggestion.code) : null
    return key && suggestion.code
      ? [{ key, code: suggestion.code, suggestion }]
      : []
  })
  const keys = [...new Set(keyed.map(({ key }) => key))]
  const [byTidalId, byCode, lookups] = await Promise.all([
    libraryMembershipByTidalId(
      database,
      kind,
      keyed.map(({ suggestion }) => suggestion.tidalId),
    ),
    libraryItemsByCode(database, kind, keys),
    spotifyLookups(database, kind, keys),
  ])
  return keyed.filter(({ key, suggestion }) => {
    if (
      byCode.items.has(key) ||
      byCode.ambiguous.has(key) ||
      byTidalId.visible.has(suggestion.tidalId) ||
      byTidalId.ambiguous.has(suggestion.tidalId)
    )
      return false
    return spotifyLookupDue(lookups.get(key), now)
  })
}

/**
 * Whether a code needs a Spotify lookup given its stored one: none yet, a
 * miss older than the retry interval, or a Sonovault match older than its
 * refresh interval (SONO-10). The owner's choice is never due.
 */
export function spotifyLookupDue(
  lookup:
    | Pick<
        typeof spotifyCodeLookup.$inferSelect,
        'spotifyId' | 'source' | 'searchedAt'
      >
    | undefined,
  now = new Date(),
) {
  if (!lookup) return true
  if (lookup.source === 'manual') return false
  const refreshBefore = new Date(now)
  refreshBefore.setUTCMonth(
    refreshBefore.getUTCMonth() - SONOVAULT_REFRESH_MONTHS,
  )
  return (
    (lookup.spotifyId === null &&
      now.getTime() - lookup.searchedAt.getTime() > SPOTIFY_MISS_RETRY_MS) ||
    (lookup.source === 'sonovault' && lookup.searchedAt < refreshBefore)
  )
}

/** Queues the Spotify search of the suggestions' codes. */
async function queueSpotifySearch(
  userId: string | null,
  input: { kind: TidalSimilarKind; itemId: string; codes: readonly string[] },
) {
  try {
    await createTaskJob(SPOTIFY_SIMILAR_LOOKUP_TASK, userId, {
      taskOptions: {
        kind: input.kind,
        itemId: input.itemId,
        codes: [...input.codes],
      },
    })
    return `Looking up ${input.codes.length} on Spotify.`
  } catch (error) {
    if (!(error instanceof ServerError)) throw error
    return `Not looked up on Spotify: ${error.message}`
  }
}

/**
 * A suggestion that Core neither owns nor matches, so a paid lookup may
 * enrich it: what a read sends on of its first 20 positions.
 */
export const unfamiliarSuggestion = (
  item: MappedSimilarItem,
  coreOwners: ReadonlySet<string>,
) =>
  !coreOwners.has(item.tidalId) &&
  !item.catalogCoreMatched &&
  !item.coreSpotifyCorroborated

type SpotifyMapping = {
  message: string | null
  options: Record<string, JsonValue>
}

/** Resolve reuse before lookups that enrich an unfamiliar suggestion. */
export async function similarCoreOwners(
  kind: TidalSimilarKind,
  suggestions: readonly TidalSuggestion[],
) {
  if (!suggestions.length) return new Set<string>()
  return db.transaction(async (tx) => {
    const entries = suggestions.map((item) => tidalSuggestionMedia(kind, item))
    const resolved = await resolveDiscoveryReferences(tx, entries)
    const owners = new Set<string>()
    for (const entry of entries) {
      if (!entry.externalId) continue
      const refs = resolved.get(entry.externalId)?.references
      const id = refs?.size === 1 ? refs.values().next().value : undefined
      if (
        (id && discoveryCoreBasis(entry, id)) ||
        discoveryCoreEvidence(entry)?.identities.some(
          (identity) =>
            identity.provider === 'spotify' && identity.referenceType === kind,
        )
      )
        owners.add(entry.externalId)
    }
    return owners
  })
}

/**
 * Maps the suggestions that need a Spotify lookup. A track's go to Sonovault
 * in this read, one bulk request through Sonovault's request gate (SONO-26),
 * stored with this job; what it does not map, and all of them when Sonovault
 * cannot be used, go to a queued Spotify search. Albums are searched on
 * Spotify directly. Null when the job stopped.
 */
async function mapToSpotify(
  context: TaskJobContext,
  input: {
    kind: TidalSimilarKind
    itemId: string
    codes: { code: string; suggestion: TidalSuggestion }[]
    items: readonly MappedSimilarItem[]
    previousTrackResponses: readonly string[]
  },
): Promise<SpotifyMapping | null> {
  const userId = context.requestedByUserId
  const codes = input.codes.map(({ code }) => code)
  const spotifyOnly = (pending: readonly string[]) =>
    pending.length
      ? queueSpotifySearch(userId, { ...input, codes: pending })
      : null
  if (input.kind === 'album')
    return {
      message: await spotifyOnly(codes),
      options: {},
    }
  const cached = await readSimilarSonovaultTracks(
    db,
    sonovaultTrackCandidates(input.items, input.previousTrackResponses),
  )
  const spotifyCodes = new Set(codes.flatMap((code) => validIsrc(code) ?? []))
  const tracks = input.items.flatMap((item) => {
    const check = similarTrackCheck(item)
    if (!check || cached.has(item.tidalId)) return []
    return spotifyCodes.has(check.code) ||
      (!item.library && !item.genres.length)
      ? [check]
      : []
  })
  const pending = new Set(tracks.map(({ code }) => code))
  const cachedResponses = {
    sonovaultTrackResponses: [
      ...new Set([...cached.values()].map(({ responseId }) => responseId)),
    ],
  }
  if (!tracks.length)
    return { message: await spotifyOnly(codes), options: cachedResponses }
  try {
    const mapping = await mapSimilarTracksThroughSonovault(
      {
        jobId: context.jobId,
        jobProvider: PROVIDER,
        assertActive: context.assertActive,
        isActive: context.isActive,
        ...(context.maxSlotWaitMs === undefined
          ? {}
          : { maxSlotWaitMs: context.maxSlotWaitMs }),
      },
      {
        userId,
        itemId: input.itemId,
        tracks,
        spotifyCodes,
        spotifyOnlyCodes: [...spotifyCodes].filter(
          (code) => !pending.has(code),
        ),
      },
    )
    if (!mapping) return null
    return {
      message: mapping.message,
      options: {
        ...cachedResponses,
        sonovault: mapping.summary,
        ...mapping.credits,
      },
    }
  } catch (error) {
    // The TIDAL read stands when the Sonovault step fails.
    if (!(await context.isActive())) return null
    const reason = error instanceof Error ? error.message : 'unknown error'
    const spotify = await spotifyOnly(codes)
    return {
      message: [`Sonovault lookup failed (${reason}).`, spotify]
        .filter(Boolean)
        .join(' '),
      options: { ...cachedResponses, sonovault: { sent: 0, mapped: 0 } },
    }
  }
}

export async function runTidalSimilar(
  context: TaskJobContext,
  input: Record<string, unknown>,
): Promise<TaskJobResult> {
  try {
    const options = SimilarOptionsSchema.parse(input)
    await context.assertActive()
    await context.activity('Checking the saved TIDAL match')
    const target = await similarTarget(db, options.kind, options.itemId)
    if (
      !target?.source ||
      target.source.tidalId !== options.tidalId ||
      target.source.kind !== options.tidalIdSource
    )
      return {
        outcome: 'complete',
        message: 'Read skipped: the item or its TIDAL match has changed.',
        noProviderRequests: true,
      }
    const fromSonovault = options.tidalIdSource === 'sonovault'
    await context.activity('Reading similar items from TIDAL')
    const read = await providerOperation(
      PROVIDER,
      async ({ secrets, request }, plugin) => {
        const token = await tidalToken(secrets, request)
        const lookup = {
          countryCode: tidalCountry(secrets),
          kind: options.kind,
          tidalId: options.tidalId,
          pages: options.kind === 'track' ? TIDAL_SIMILAR_TRACK_PAGES : 1,
        }
        await appendProviderTaskReplayStep(
          context.jobId,
          PROVIDER,
          TIDAL_SIMILAR_TASK,
          { operation: 'similar', args: lookup },
        )
        const recorder = createProviderResponseRecorder(
          (capture) =>
            saveProviderResponseCapture({
              jobId: context.jobId,
              provider: PROVIDER,
              attempt: 1,
              capture,
            }),
          providerResponseSecretValues(secrets),
        )
        const similarRequest = createProviderRequest(
          plugin,
          context.assertActive,
          {
            ...(context.maxSlotWaitMs === undefined
              ? {}
              : { maxSlotWaitMs: context.maxSlotWaitMs }),
            beginResponseCapture: recorder('task'),
          },
        )
        try {
          const found = await lookupTidalSimilar(
            similarRequest,
            token,
            lookup,
            {
              notFoundOn404: fromSonovault,
            },
          )
          recorder.assertStored()
          return found
        } catch (error) {
          // A Sonovault ID TIDAL does not know is not a TIDAL failure.
          if (!fromSonovault || !isProviderItemNotFoundError(error)) throw error
          recorder.assertStored()
          return null
        }
      },
      context.assertActive,
      'reading similar items',
      context.maxSlotWaitMs,
    )
    if (!(await context.isActive())) return { outcome: 'stopped' }
    if (!read)
      return {
        outcome: 'complete',
        message: `TIDAL has no track ${options.tidalId}, the TIDAL ID from Sonovault.`,
        options: { tidalIdDead: true },
      }
    const noun = options.kind === 'album' ? 'albums' : 'tracks'
    const readAt = new Date()
    const listed = await withoutSeed(
      db,
      options.itemId,
      read.suggestions.map((suggestion, index) => ({
        suggestion,
        page: read.pages[index] ?? 1,
      })),
    )
    const suggestions = listed.map(({ suggestion }) => suggestion)
    // Only these positions can use a paid lookup. The save resolves catalogue
    // identities for the whole list one batch at a time.
    const candidates = suggestions.slice(0, TIDAL_SIMILAR_LIMIT)
    const [items, coreOwners, pending] = await Promise.all([
      mapSuggestions(db, options.kind, candidates),
      similarCoreOwners(options.kind, candidates),
      eligibleSpotifyLookups(db, options.kind, candidates),
    ])
    const unfamiliar = items.filter((item) =>
      unfamiliarSuggestion(item, coreOwners),
    )
    const unfamiliarIds = new Set(unfamiliar.map((item) => item.tidalId))
    const codes = uniqueSpotifyCodes(
      pending.filter(({ suggestion }) => unfamiliarIds.has(suggestion.tidalId)),
    )
    await context.assertActive()
    await context.activity('Matching similar items to Spotify')
    const spotify = await mapToSpotify(context, {
      kind: options.kind,
      itemId: options.itemId,
      codes,
      items: unfamiliar,
      previousTrackResponses: target.sonovaultTrackResponses,
    })
    if (!spotify) return { outcome: 'stopped' }
    if (options.kind === 'album')
      await context.activity('Looking up similar album genres')
    const albums =
      options.kind === 'album'
        ? await lookupSimilarAlbumGenres(
            context,
            unfamiliar,
            target.sonovaultAlbumResponses,
          )
        : null
    if (!(await context.isActive())) return { outcome: 'stopped' }
    const pageNote =
      read.laterPageError === null
        ? null
        : `Page ${read.pagesRead + 1} failed (${read.laterPageError instanceof Error ? read.laterPageError.message : 'unknown error'}); kept the ${read.pagesRead === 1 ? 'first page' : `first ${read.pagesRead} pages`}.`
    const message = [
      `Read ${suggestions.length} similar ${noun} from TIDAL${fromSonovault ? ' with the TIDAL ID from Sonovault' : ''}${options.kind === 'track' ? ` over ${read.pagesRead} ${read.pagesRead === 1 ? 'page' : 'pages'}` : ''}.`,
      pageNote,
      spotify.message,
      albums?.message,
    ]
      .filter(Boolean)
      .join(' ')
    const resultOptions = {
      count: suggestions.length,
      pages: read.pagesRead,
      ...(pageNote ? { laterPageError: pageNote } : {}),
      ...spotify.options,
      ...albums?.options,
    }
    if (options.kind === 'track' && suggestions.length > TIDAL_SIMILAR_LIMIT)
      return startTrackSave(
        context,
        {
          readAt: readAt.toISOString(),
          previousJobId: target.savedJobId,
          rows: listed.map(({ suggestion, page }, index) => ({
            id: suggestion.tidalId,
            page,
            position: suggestion.catalogPosition ?? index + 1,
          })),
          catalogIds: [],
          message,
        },
        resultOptions,
      )
    return {
      outcome: 'complete',
      message,
      options: resultOptions,
      persist: async (tx) => {
        const [item] = await tx
          .select({ id: mediaItem.id })
          .from(mediaItem)
          .where(eq(mediaItem.id, options.itemId))
        if (!item) return
        const observed = await observeStoredTidalSuggestions(tx, {
          kind: options.kind,
          itemId: options.itemId,
          jobId: context.jobId,
          observedAt: readAt,
          suggestions,
          pages: listed.map(({ page }) => page),
        })
        await storeSimilarList(tx, options, context.jobId, readAt, observed)
      },
    }
  } catch (error) {
    if (!(await context.isActive())) return { outcome: 'stopped' }
    return { outcome: 'failed', error }
  }
}

/** A read's stored similar-items pages, in the order they were requested. */
async function similarPageResponses(
  database: Pick<typeof db, 'select'>,
  jobId: string,
  options: { tidalId?: string; captured?: boolean; ids?: string[] } = {},
) {
  const rows = await database
    .select({
      id: providerResponse.id,
      attempt: providerResponse.attempt,
      text: options.captured
        ? sql<string | null>`${providerResponse.body}->>'text'`
        : sql<string | null>`null`,
    })
    .from(providerResponse)
    .where(
      and(
        eq(providerResponse.jobId, jobId),
        eq(providerResponse.provider, PROVIDER),
        eq(providerResponse.phase, 'task'),
        eq(providerResponse.status, 200),
        options.ids ? inArray(providerResponse.id, options.ids) : undefined,
        options.tidalId
          ? eq(
              providerResponse.requestUrl,
              similarTrackResponseUrl(options.tidalId),
            )
          : sql`${providerResponse.requestUrl} ~ '/relationships/similar(Tracks|Albums)$'`,
        options.captured
          ? eq(providerResponse.bodyState, 'captured')
          : undefined,
      ),
    )
    .orderBy(desc(providerResponse.attempt), asc(providerResponse.ordinal))
  const attempt = rows[0]?.attempt
  return rows.filter((row) => row.attempt === attempt)
}

const similarPageResponseIds = async (
  database: Pick<typeof db, 'select'>,
  jobId: string,
) => (await similarPageResponses(database, jobId)).map(({ id }) => id)

/**
 * Drops the seed's own recording from its list: TIDAL can list it under a
 * second TIDAL ID. A suggestion is the seed when its ID or ISRC is one the
 * seed already has.
 */
async function withoutSeed<T extends { suggestion: TidalSuggestion }>(
  database: Pick<typeof db, 'select'>,
  seedId: string,
  listed: readonly T[],
): Promise<T[]> {
  if (!listed.length) return []
  const references = await database
    .select({
      provider: providerReference.provider,
      type: providerReference.referenceType,
      id: providerReference.externalId,
    })
    .from(providerReference)
    .where(
      and(
        eq(providerReference.mediaItemId, seedId),
        inArray(providerReference.referenceType, ['isrc', 'track']),
      ),
    )
  const isrcs = new Set(
    references.flatMap(({ type, id }) =>
      type === 'isrc' ? [id.toUpperCase()] : [],
    ),
  )
  const tidalIds = new Set(
    references.flatMap(({ provider, type, id }) =>
      provider === 'tidal' && type === 'track' ? [id] : [],
    ),
  )
  return listed.filter(
    ({ suggestion }) =>
      !tidalIds.has(suggestion.tidalId) &&
      !(suggestion.code && isrcs.has(suggestion.code.toUpperCase())),
  )
}

type StoredObservation = {
  kind: TidalSimilarKind
  itemId: string
  jobId: string | null
  observedAt?: Date
  suggestions: TidalSuggestion[]
  /** The page, counted from 1, each suggestion came from. */
  pages?: readonly number[]
}

async function observeTidalBatch(
  tx: JobTransaction,
  input: StoredObservation,
  pageResponses: readonly string[],
  responseId?: string,
) {
  if (!input.suggestions.length) return []
  // A stored list keeps no page, but pages before the last hold 20 each.
  const pageOf = (item: TidalSuggestion, index: number) =>
    input.pages?.[index] ??
    (item.catalogPosition
      ? Math.ceil(item.catalogPosition / TIDAL_SIMILAR_LIMIT)
      : 1)
  const ids = await observeTidalSuggestions(
    tx,
    input.kind,
    input.suggestions.map((item, index) => ({
      item,
      origin: {
        operation: 'similar',
        key: input.jobId ?? input.itemId,
        subjectKind: input.kind,
        subjectId: input.itemId,
        jobId: input.jobId ?? undefined,
        responseId: pageResponses[pageOf(item, index) - 1] ?? responseId,
        page: pageOf(item, index),
        position: item.catalogPosition ?? index + 1,
        observedAt: input.observedAt,
      },
    })),
  )
  return input.suggestions.map((item, index) => {
    const id = ids[index]
    if (!id) throw new Error('Missing observed TIDAL suggestion')
    return { ...item, catalogCoreMatched: undefined, catalogMediaItemId: id }
  })
}

async function observeStoredTidalSuggestions(
  tx: JobTransaction,
  input: StoredObservation,
) {
  if (!input.suggestions.length) return []
  const pageResponses = input.jobId
    ? await similarPageResponseIds(tx, input.jobId)
    : []
  const responseId = input.jobId
    ? await latestCatalogResponseId(tx, input.jobId, PROVIDER)
    : undefined
  const items = await observeTidalBatch(tx, input, pageResponses, responseId)
  return linkTidalList(tx, input, items, responseId)
}

async function linkTidalList(
  tx: JobTransaction,
  input: Pick<StoredObservation, 'kind' | 'jobId' | 'itemId' | 'observedAt'>,
  items: TidalSuggestion[],
  responseId?: string,
) {
  const mapped = await observeTidalSimilarLibraryMatches(
    tx,
    items,
    {
      seedId: input.itemId,
      jobId: input.jobId ?? undefined,
      responseId,
      observedAt: input.observedAt,
    },
    input.kind,
  )
  if (input.kind === 'track') {
    if (input.jobId) await reconcileTidalJobArtists(tx, input.jobId)
    await reconcileSimilarArtistCredits(tx, items)
  }
  return items.map<TidalSuggestion>((item, index) =>
    mapped[index]?.catalogCoreMatched
      ? { ...item, catalogCoreMatched: true }
      : item,
  )
}

async function storeSimilarList(
  tx: JobTransaction,
  target: { kind: TidalSimilarKind; itemId: string },
  jobId: string,
  readAt: Date,
  items: TidalSuggestion[],
) {
  const values = {
    kind: target.kind,
    items: StoredItemsSchema.parse(items),
    scrapeJobId: jobId,
    readAt,
  }
  await tx
    .insert(tidalSimilar)
    .values({ mediaItemId: target.itemId, ...values })
    .onConflictDoUpdate({
      target: [tidalSimilar.mediaItemId, tidalSimilar.provider],
      set: { ...values, updatedAt: readAt },
    })
}

// Rebuild the ordered selection from its original receipts.
// The completed prefix and its catalogue evidence commit together.
const TrackSaveSchema = z.object({
  readAt: z.string().datetime(),
  previousJobId: z.string().nullable(),
  rows: z
    .array(
      z.object({
        id: TidalIdSchema,
        page: z.number().int().min(1).max(TIDAL_SIMILAR_TRACK_PAGES),
        position: z.number().int().positive(),
      }),
    )
    .min(1)
    .max(TIDAL_SIMILAR_TRACK_LIMIT),
  receipts: z.array(itemId).min(1).max(TIDAL_SIMILAR_TRACK_PAGES),
  catalogIds: z.array(itemId).max(TIDAL_SIMILAR_TRACK_LIMIT),
  message: z.string(),
})
type TrackSave = z.infer<typeof TrackSaveSchema>

async function startTrackSave(
  context: TaskJobContext,
  save: Omit<TrackSave, 'receipts'>,
  options: Record<string, JsonValue>,
): Promise<TaskJobResult> {
  const { jobId } = context
  const queue = cloudQueue()
  const first: TidalSaveMessage = {
    type: 'tidal-similar-save',
    jobId,
    offset: 0,
  }
  await context.activity('Saving job results', {
    done: 0,
    total: save.rows.length,
    unit: 'tracks',
  })
  await context.checkpoint(async (tx) => {
    const receipts = await similarPageResponseIds(tx, jobId)
    if (receipts.length < Math.max(...save.rows.map((row) => row.page)))
      throw new Error('Missing TIDAL response for a saved page')
    const value = JSON.stringify({
      ...options,
      tidalSave: TrackSaveSchema.parse({ ...save, receipts }),
    })
    await tx
      .update(scrapeJob)
      .set({
        options: sql`${scrapeJob.options} || ${value}::jsonb`,
        updatedAt: new Date(),
      })
      .where(eq(scrapeJob.id, jobId))
    // Send under the same row lock the consumer takes. A delivery from a
    // rolled-back transaction cannot advance a missing checkpoint.
    if (queue) await queue.send(first)
  })
  if (queue) return { outcome: 'saving' }
  await executeTidalSimilarSave(first, 1)
  return { outcome: 'checkpoint-complete' }
}

function currentSave(job: typeof scrapeJob.$inferSelect, offset: number) {
  if (
    job.provider !== PROVIDER ||
    job.options.task !== TIDAL_SIMILAR_TASK ||
    job.options.kind !== 'track' ||
    !job.options.tidalSave
  )
    return
  const save = TrackSaveSchema.parse(job.options.tidalSave)
  if (save.catalogIds.length === offset) return save
}

/** One locked slice per hosted delivery. Local jobs use the same commits inline. */
export async function executeTidalSimilarSave(
  message: TidalSaveMessage,
  attempts: number,
) {
  const queue = cloudQueue()
  const { jobId } = message
  let offset = message.offset
  for (;;) {
    let next: TidalSaveMessage | undefined
    try {
      await withRunningJob(jobId, async (tx, job) => {
        const save = currentSave(job, offset)
        if (!save) return
        // A redelivery with the same cursor lost the previous transaction.
        // A duplicate after commit has an older cursor and was ignored above.
        if (attempts > 1) {
          await failSimilarRead(tx, job, 'worker_interrupted')
          return
        }
        const pending = await saveTrackBatch(tx, job, save)
        if (pending === undefined) return
        next = { ...message, offset: pending }
        if (queue) await queue.send(next)
      })
    } catch {
      await withRunningJob(jobId, async (tx, job) => {
        if (currentSave(job, offset))
          await failSimilarRead(tx, job, 'save_failed')
      })
      return
    }
    if (queue || !next) return
    offset = next.offset
  }
}

async function saveTrackBatch(
  tx: JobTransaction,
  job: typeof scrapeJob.$inferSelect,
  save: TrackSave,
) {
  const options = SimilarOptionsSchema.parse(job.options)
  const activity = getJobActivityStage(job.options)
  if (!activity) throw new Error('Missing TIDAL save activity')
  const { itemId, tidalId } = options
  const jobId = job.id
  const readAt = new Date(save.readAt)
  const offset = save.catalogIds.length
  const finished = offset === save.rows.length
  const rows = finished
    ? save.rows
    : save.rows.slice(offset, offset + TIDAL_SIMILAR_LIMIT)
  const receiptFor = (page: number) => {
    const id = save.receipts[page - 1]
    if (!id) throw new Error('Missing TIDAL response for a saved page')
    return id
  }
  const pageIds = [...new Set(rows.map(({ page }) => receiptFor(page)))]
  const receipts = await similarPageResponses(tx, jobId, {
    tidalId,
    captured: true,
    ids: pageIds,
  })
  const pages = new Map(
    receipts.map(({ id, text }) => {
      const document = TidalSimilarDocumentSchema.parse(JSON.parse(text ?? ''))
      return [id, similarSuggestions('track', tidalId, document)]
    }),
  )
  const suggestions = rows.map(({ id, page, position }) => {
    const item = pages.get(receiptFor(page))?.find((row) => row.tidalId === id)
    if (!item) throw new Error('Missing saved TIDAL page')
    return { ...item, catalogPosition: position }
  })
  await lockLibraryTrackWritesInTransaction(tx, 'tidal-observation')
  const target = await similarTarget(tx, 'track', itemId)
  if (
    target?.tidalId !== tidalId ||
    target.savedJobId !== save.previousJobId ||
    target.source?.kind !== options.tidalIdSource
  )
    throw new Error('TIDAL match or saved list changed during the read')
  const origin = { kind: options.kind, itemId, jobId, observedAt: readAt }
  if (!finished) {
    const observed = await observeTidalBatch(
      tx,
      {
        ...origin,
        suggestions,
        pages: rows.map(({ page }) => page),
      },
      save.receipts,
    )
    const catalogIds = [
      ...save.catalogIds,
      ...observed.map((item) => item.catalogMediaItemId),
    ]
    const value = JSON.stringify({
      tidalSave: { ...save, catalogIds },
      activity: { ...activity, done: catalogIds.length },
    })
    await tx
      .update(scrapeJob)
      .set({
        options: sql`${scrapeJob.options} || ${value}::jsonb`,
        updatedAt: new Date(),
      })
      .where(eq(scrapeJob.id, jobId))
    return catalogIds.length
  }

  // The matching rules compare credits across pages. Run them once with the
  // full list, in a fresh invocation, and publish only the finished list.
  const items = suggestions.map((item, index) => {
    const id = save.catalogIds[index]
    if (!id) throw new Error('Missing observed TIDAL suggestion')
    return { ...item, catalogMediaItemId: id }
  })
  await tx
    .update(scrapeJob)
    .set({
      options: sql`${scrapeJob.options} - 'tidalSave'`,
    })
    .where(eq(scrapeJob.id, jobId))
  await completeTaskJobCheckpoint(tx, jobId, save.message, {})
  const linked = await linkTidalList(tx, origin, items, save.receipts.at(-1))
  await storeSimilarList(tx, options, jobId, readAt, linked)
}

/** Projects a bounded batch of the Similar pages still cached by the app. */
export async function backfillTidalSimilarDiscoveries(input: {
  after?: string
  limit: number
  apply: boolean
}) {
  const rows = await db
    .select()
    .from(tidalSimilar)
    .where(
      and(
        eq(tidalSimilar.provider, PROVIDER),
        input.after ? gt(tidalSimilar.mediaItemId, input.after) : undefined,
      ),
    )
    .orderBy(asc(tidalSimilar.mediaItemId))
    .limit(input.limit)
  let candidates = 0
  let skipped = 0
  for (const row of rows) {
    const suggestions = StoredItemsSchema.safeParse(row.items)
    const kind = TidalSimilarKindSchema.safeParse(row.kind)
    if (!suggestions.success || !kind.success) {
      skipped += 1
      continue
    }
    candidates += suggestions.data.length
    if (input.apply) {
      await db.transaction(async (tx) => {
        const items = await observeStoredTidalSuggestions(tx, {
          kind: kind.data,
          itemId: row.mediaItemId,
          jobId: row.scrapeJobId,
          observedAt: row.readAt,
          suggestions: suggestions.data,
        })
        await tx
          .update(tidalSimilar)
          .set({ items })
          .where(
            and(
              eq(tidalSimilar.mediaItemId, row.mediaItemId),
              eq(tidalSimilar.provider, PROVIDER),
              eq(tidalSimilar.readAt, row.readAt),
            ),
          )
      })
    }
  }
  return { next: rows.at(-1)?.mediaItemId ?? null, candidates, skipped }
}

const jobColumns = {
  jobId: scrapeJob.id,
  status: scrapeJob.status,
  errorMessage: scrapeJob.errorMessage,
  createdAt: scrapeJob.createdAt,
  finishedAt: scrapeJob.finishedAt,
}
type JobRow = {
  jobId: string
  status: TidalSimilarJob['status']
  errorMessage: string | null
  createdAt: Date
  finishedAt: Date | null
}
const summarize = (job: JobRow | undefined): TidalSimilarJob | null =>
  job
    ? {
        ...job,
        createdAt: job.createdAt.toISOString(),
        finishedAt: job.finishedAt?.toISOString() ?? null,
      }
    : null
export { jobColumns as similarJobColumns, summarize as summarizeSimilarJob }

/** A read's job with the options that record the steps it ran. */
export const similarReadColumns = { ...jobColumns, options: scrapeJob.options }
type ReadRow = JobRow & { options: Record<string, JsonValue> }

/**
 * A TIDAL or Last.fm read's job with the steps its record shows: the
 * provider's own, then MusicBrainz and Sonovault where the finished job
 * stored their summary or `current` says the read is on that step now.
 */
export function summarizeSimilarRead(
  read: ReadRow | undefined,
  provider: SimilarProvider,
  current?: SimilarReadStep,
): TidalSimilarJob | null {
  if (!read) return null
  const { options, ...job } = read
  const ran = (['musicbrainz', 'sonovault'] as const).filter(
    (step) => step in options || step === current,
  )
  return {
    ...job,
    createdAt: job.createdAt.toISOString(),
    finishedAt: job.finishedAt?.toISOString() ?? null,
    steps: [provider, ...ran],
  }
}

/**
 * The latest job of the item among the similar tasks, in the partial index's
 * order. A track's Spotify lookup is the Spotify search the read queues, or
 * a Sonovault job queued before the read did the Sonovault lookup itself.
 * Lookups a Last.fm read queued (`similarProvider` `lastfm`) belong to the
 * Last.fm list, where one still queued or running comes first, since a read
 * can queue several. Lookups an Explore Match click queued (`explore`)
 * belong to neither list.
 */
export async function latestSimilarJob(
  database: Pick<typeof db, 'select'>,
  tasks: readonly SimilarJobTask[],
  id: string,
  provider: SimilarProvider = 'tidal',
) {
  const lastfm = provider === 'lastfm'
  const [job] = await database
    .select(jobColumns)
    .from(scrapeJob)
    .where(
      and(
        sql`${scrapeJob.options}->>'task' in (${sql.raw(tasks.map((task) => `'${task}'`).join(', '))})`,
        sql`${scrapeJob.options}->>'itemId' = ${id}`,
        lastfm
          ? sql`${scrapeJob.options}->>'similarProvider' = 'lastfm'`
          : sql`coalesce(${scrapeJob.options}->>'similarProvider', 'tidal') not in ('lastfm', 'explore')`,
      ),
    )
    .orderBy(
      ...(lastfm
        ? [desc(sql`${scrapeJob.status} in ('queued', 'running')`)]
        : []),
      desc(scrapeJob.createdAt),
      desc(scrapeJob.id),
    )
    .limit(1)
  return job
}

/** The item's latest TIDAL read, with the options that record its steps. */
async function latestSimilarRead(
  database: Pick<typeof db, 'select'>,
  id: string,
) {
  const [read] = await database
    .select(similarReadColumns)
    .from(scrapeJob)
    .where(
      and(
        sql`${scrapeJob.options}->>'task' in (${sql.raw(`'${TIDAL_SIMILAR_TASK}'`)})`,
        sql`${scrapeJob.options}->>'itemId' = ${id}`,
        sql`coalesce(${scrapeJob.options}->>'similarProvider', 'tidal') not in ('lastfm', 'explore')`,
      ),
    )
    .orderBy(desc(scrapeJob.createdAt), desc(scrapeJob.id))
    .limit(1)
  return read
}

/**
 * The item's Sonovault and Spotify lookups for one list, in one statement:
 * `lookupJobs` has each task's job still queued or running, else its latest,
 * and `lookupJob` is the one of those two at work, else the newer.
 */
export async function similarLookupJobs(
  database: Pick<typeof db, 'selectDistinctOn'>,
  id: string,
  provider: SimilarProvider,
): Promise<{
  lookupJob: TidalSimilarJob | null
  lookupJobs: SimilarLookupJobs
}> {
  const task = sql<string>`${scrapeJob.options}->>'task'`
  const active = sql`${scrapeJob.status} in ('queued', 'running')`
  const rows = await database
    .selectDistinctOn([task], {
      ...jobColumns,
      task,
      active: sql<boolean>`${active}`,
    })
    .from(scrapeJob)
    .where(
      and(
        sql`${task} in (${sql.raw(`'${SONOVAULT_SIMILAR_LOOKUP_TASK}', '${SPOTIFY_SIMILAR_LOOKUP_TASK}'`)})`,
        sql`${scrapeJob.options}->>'itemId' = ${id}`,
        provider === 'lastfm'
          ? sql`${scrapeJob.options}->>'similarProvider' = 'lastfm'`
          : sql`coalesce(${scrapeJob.options}->>'similarProvider', 'tidal') not in ('lastfm', 'explore')`,
      ),
    )
    .orderBy(task, desc(active), desc(scrapeJob.createdAt), desc(scrapeJob.id))
  const jobOf = (row: (typeof rows)[number] | undefined): JobRow | undefined =>
    row && {
      jobId: row.jobId,
      status: row.status,
      errorMessage: row.errorMessage,
      createdAt: row.createdAt,
      finishedAt: row.finishedAt,
    }
  const pick = (name: string) => jobOf(rows.find((row) => row.task === name))
  const first = rows.reduce<(typeof rows)[number] | undefined>(
    (best, row) =>
      !best ||
      Number(row.active) - Number(best.active) > 0 ||
      (row.active === best.active && row.createdAt > best.createdAt)
        ? row
        : best,
    undefined,
  )
  return {
    lookupJob: summarize(jobOf(first)),
    lookupJobs: {
      sonovault: summarize(pick(SONOVAULT_SIMILAR_LOOKUP_TASK)),
      spotify: summarize(pick(SPOTIFY_SIMILAR_LOOKUP_TASK)),
    },
  }
}

/** The latest TIDAL album job or track match of the item. */
async function latestMatchJob(
  database: Pick<typeof db, 'select'>,
  kind: TidalSimilarKind,
  id: string,
) {
  if (kind === 'track') {
    const [job] = await database
      .select(jobColumns)
      .from(scrapeJob)
      .where(
        and(
          eq(scrapeJob.provider, PROVIDER),
          sql`${scrapeJob.options}->>'task' = ${sql.raw(`'${TIDAL_TRACK_MATCH_TASK}'`)}`,
          sql`${scrapeJob.options}->>'trackId' = ${id}`,
        ),
      )
      .orderBy(desc(scrapeJob.createdAt), desc(scrapeJob.id))
      .limit(1)
    return job
  }
  const [job] = await database
    .select(jobColumns)
    .from(scrapeJobItem)
    .innerJoin(scrapeJob, eq(scrapeJob.id, scrapeJobItem.jobId))
    .where(
      and(
        eq(scrapeJobItem.provider, PROVIDER),
        eq(scrapeJobItem.mediaItemId, id),
      ),
    )
    .orderBy(desc(scrapeJob.createdAt), desc(scrapeJob.id))
    .limit(1)
  return job
}

/** What a track match job's options and log say about its result. */
const MatchOutcomeSchema = z.object({
  isrc: z.string().max(40).optional(),
  reason: TidalTrackMatchReasonSchema.optional(),
  candidateCount: z.number().int().optional(),
  acceptedTidalTrackId: z.string().optional(),
})

/**
 * Why a track is not matched on TIDAL, from its latest track match and its
 * ISRC: TIDAL tracks left for the owner's review, no ISRC to match by, or no
 * TIDAL track with the ISRC. Null while a match runs and when not known.
 */
async function unmatchedTrack(
  database: Pick<typeof db, 'select'>,
  id: string,
  matchJob: JobRow | undefined,
): Promise<TidalSimilarUnmatched | null> {
  if (matchJob?.status === 'queued' || matchJob?.status === 'running')
    return null
  const jobId = matchJob?.jobId ?? null
  const [track, [job], [notFound]] = await Promise.all([
    matchTarget(database, id),
    jobId
      ? database
          .select({ options: scrapeJob.options })
          .from(scrapeJob)
          .where(eq(scrapeJob.id, jobId))
      : [],
    jobId && matchJob?.status === 'failed'
      ? database
          .select({ id: scrapeJobLog.id })
          .from(scrapeJobLog)
          .where(
            and(
              eq(scrapeJobLog.jobId, jobId),
              sql`${scrapeJobLog.metadata}->>'classification' = 'not-found'`,
            ),
          )
          .limit(1)
      : [],
  ])
  const options = MatchOutcomeSchema.safeParse(job?.options)
  const result = options.success ? options.data : {}
  if (
    matchJob?.status === 'succeeded' &&
    result.reason === 'ambiguous' &&
    !result.acceptedTidalTrackId &&
    result.candidateCount
  )
    return { reason: 'review', candidateCount: result.candidateCount }
  if (!track?.isrc) return { reason: 'no-isrc' }
  if (notFound && result.isrc) return { reason: 'not-found', isrc: result.isrc }
  return null
}

function sonovaultTrackCandidates(
  items: readonly MappedSimilarItem[],
  responseIds: readonly string[],
) {
  return items.flatMap((suggestion) => {
    if (suggestion.genres.length) return []
    const ids = suggestion.sonovaultResponseId
      ? [...responseIds, suggestion.sonovaultResponseId]
      : responseIds
    return ids.length ? [{ suggestion, responseIds: ids }] : []
  })
}

async function mapSimilarGenres(
  database: Reader,
  kind: TidalSimilarKind,
  items: readonly MappedSimilarItem[],
  evidence: Pick<
    NonNullable<Awaited<ReturnType<typeof similarTarget>>>,
    'sonovaultTrackResponses' | 'sonovaultAlbumResponses'
  >,
): Promise<TidalSimilarItem[]> {
  const trackIds: string[] = []
  const albumIds: string[] = []
  const spotifyAlbumIds: string[] = []
  const billedArtists: string[] = []
  const spotifyAlbumId = (item: MappedSimilarItem) =>
    item.spotify?.spotifyId ?? item.library?.spotifyId
  for (const item of items) {
    if (kind === 'track') {
      if (item.library) {
        trackIds.push(item.library.id)
        if (item.library.album) albumIds.push(item.library.album.id)
      }
    } else {
      if (item.library) albumIds.push(item.library.id)
      if (!item.genres.length && !item.spotify?.genres?.length) {
        const id = spotifyAlbumId(item)
        if (id) spotifyAlbumIds.push(id)
        const [artist] = item.artists
        if (artist && item.artists.length === 1) billedArtists.push(artist)
      }
    }
  }
  const [library, sonovault, artistGenres, sonovaultAlbums] = await Promise.all(
    [
      librarySimilarGenres(database, { trackIds, albumIds, spotifyAlbumIds }),
      readSimilarSonovaultTracks(
        database,
        kind === 'track'
          ? sonovaultTrackCandidates(items, evidence.sonovaultTrackResponses)
          : [],
      ),
      artistGenresByBilledName(database, billedArtists),
      readSimilarSonovaultAlbums(
        database,
        kind === 'album' ? items : [],
        kind === 'album' ? evidence.sonovaultAlbumResponses : [],
      ),
    ],
  )
  return items.map((item) => {
    const direct = item.library ? library[kind].get(item.library.id) : undefined
    if (direct?.length)
      return { ...item, genres: direct, genreSource: 'library' }
    if (item.genres.length) return item
    if (kind === 'track') {
      const external = sonovault.get(item.tidalId)
      // A hidden or owner-removed library tag stays hidden when a provider
      // response has the same recording's genres.
      if (external?.genres.length && direct === undefined)
        return {
          ...item,
          genres: external.genres,
          genreSource: 'sonovault',
          genreEvidence: {
            jobId: external.jobId,
            responseId: external.responseId,
          },
        }
      const album =
        item.library?.album && library.album.get(item.library.album.id)
      if (album?.length)
        return { ...item, genres: album, genreSource: 'track-album' }
      return item
    }
    if (item.spotify?.genres?.length)
      return { ...item, genres: item.spotify.genres, genreSource: 'spotify' }
    const external = sonovaultAlbums.get(item.tidalId)
    if (external?.genres.length && direct === undefined)
      return {
        ...item,
        genres: external.genres,
        genreSource: 'sonovault-album-tracks',
        genreEvidence: {
          jobId: external.jobId,
          responseId: external.ref.responseId,
        },
      }
    const id = spotifyAlbumId(item)
    const members = id ? library['member-tracks'].get(id) : undefined
    if (members?.length)
      return { ...item, genres: members, genreSource: 'album-tracks' }
    const [artist] = item.artists
    const profile =
      artist && item.artists.length === 1 ? artistGenres.get(artist) : undefined
    return profile?.genres.length
      ? {
          ...item,
          genres: profile.genres,
          genreSource: 'artist',
          genreArtist: profile.artist,
        }
      : item
  })
}

async function readStoredTidalSuggestion(
  database: Reader,
  kind: TidalSimilarKind,
  sourceId: string,
  tidalId: string,
) {
  const target = await similarTarget(database, kind, sourceId)
  if (!target) return undefined
  const index = target.items.findIndex((item) => item.tidalId === tidalId)
  const item = target.items[index]
  return item
    ? { target, item, position: item.catalogPosition ?? index + 1 }
    : null
}

/** Find one suggestion from the source's saved read using current library matches. */
export async function findStoredTidalSuggestion(
  database: Reader,
  kind: TidalSimilarKind,
  sourceId: string,
  tidalId: string,
): Promise<MappedSimilarItem | null | undefined> {
  const found = await readStoredTidalSuggestion(
    database,
    kind,
    sourceId,
    tidalId,
  )
  if (!found) return found
  const [mapped] = await mapSuggestions(database, kind, [found.item])
  return mapped ?? null
}

/** Current review candidates for a stored TIDAL suggestion, under the caller's transaction. */
export async function findStoredTidalMatchReview(
  database: Reader,
  seedId: string,
  suggestionKey: string,
) {
  const found = await readStoredTidalSuggestion(
    database,
    'track',
    seedId,
    suggestionKey,
  )
  if (!found) return null
  const [item] = await mapSuggestions(database, 'track', [found.item], true)
  if (!item?.reviewEvidence) return null
  const reviews = await similarMatchReviews(database, [
    { key: suggestionKey, evidence: item.reviewEvidence },
  ])
  return reviews.get(suggestionKey) ?? null
}

/** A saved page can predate Core or the introduction of a matching local item. */
export async function findStoredTidalSuggestionForAdd(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  kind: TidalSimilarKind,
  sourceId: string,
  tidalId: string,
): Promise<MappedSimilarItem | null | undefined> {
  const found = await readStoredTidalSuggestion(tx, kind, sourceId, tidalId)
  if (!found) return found
  const { target, item, position } = found
  const jobId = target.savedJobId ?? undefined
  const [id] = await observeTidalSuggestions(
    tx,
    kind,
    [
      {
        item,
        origin: {
          operation: 'similar',
          key: jobId ?? sourceId,
          subjectKind: kind,
          subjectId: sourceId,
          jobId,
          responseId: jobId
            ? await latestCatalogResponseId(tx, jobId, PROVIDER)
            : undefined,
          observedAt: target.readAt ?? undefined,
          page: 1,
          position,
        },
      },
    ],
    { requireCoreDecision: true },
  )
  const [mapped] = await mapSuggestions(tx, kind, [
    id ? { ...item, catalogMediaItemId: id } : item,
  ])
  return mapped ?? null
}

async function presentSimilarItems(
  database: Reader,
  kind: TidalSimilarKind,
  target: NonNullable<Awaited<ReturnType<typeof similarTarget>>>,
  browse: boolean,
  eligibleOnly = false,
) {
  const reviewable = kind === 'track' && target.readAt !== null
  const [mapped, decisions] = await Promise.all([
    mapSuggestions(database, kind, target.items, reviewable),
    reviewable
      ? readSimilarMatchDecisions(
          database,
          PROVIDER,
          target.id,
          target.items.map(({ tidalId }) => tidalId),
          browse,
        )
      : new Map<string, SimilarMatchDecision>(),
  ])
  // Imports can identify a library release after this Similar page was saved.
  // Already linked results and in-flight previews stay on the read-only path.
  const newlyLinked = mapped.filter(
    (item) =>
      item.missingLibraryTidalId &&
      (item.libraryMatch?.basis !== 'spotify-id' ||
        (kind === 'track' && item.spotifySource === 'spotify')),
  )
  if (!browse && target.readAt && newlyLinked.length) {
    const origin = {
      seedId: target.id,
      jobId: target.savedJobId ?? undefined,
      observedAt: target.readAt,
    }
    await db.transaction(async (tx) => {
      // The library mapping is already available. If another writer holds the
      // lock, show the rows now and let the next read retry the evidence write.
      if (!(await tryLockLibraryTrackWrites(tx, 'tidal-observation'))) return
      await observeTidalSimilarLibraryMatches(
        tx,
        newlyLinked,
        {
          ...origin,
          responseId: origin.jobId
            ? await latestCatalogResponseId(tx, origin.jobId, 'tidal')
            : undefined,
        },
        kind,
      )
    })
  }
  if (kind === 'album') return mapSimilarGenres(database, kind, mapped, target)
  const reviews = await similarMatchReviews(
    database,
    mapped.map((item) => ({
      key: item.tidalId,
      evidence: item.reviewEvidence,
    })),
    decisions,
  )
  const idOf = (item: TidalSimilarItem) =>
    reviews.get(item.tidalId)?.targetId ??
    item.library?.id ??
    item.catalogMediaItemId
  const ids = [...new Set(mapped.flatMap((item) => idOf(item) ?? []))]
  const [items, tracks] = await Promise.all([
    mapSimilarGenres(database, kind, mapped, target),
    similarTrackDetails(database, ids, browse, eligibleOnly),
  ])
  return items.flatMap((item) => {
    const id = idOf(item)
    const track = id ? tracks.get(id) : undefined
    if (eligibleOnly && !track) return []
    return [
      {
        ...item,
        ...presentSimilarTrack(
          track,
          reviews.get(item.tidalId),
          decisions.get(item.tidalId)?.listeningTimes,
        ),
      },
    ]
  })
}

/** Read the list from its receipts while catalog identities are being saved,
 * or if the save failed. A cancelled read never supplies recommendations. */
async function capturedTrackSuggestions(jobId: string, tidalId: string) {
  const [job] = await db
    .select({ id: scrapeJob.id })
    .from(scrapeJob)
    .where(
      and(
        eq(scrapeJob.id, jobId),
        sql`${scrapeJob.status} in ('running', 'failed')`,
      ),
    )
  if (!job) return []
  const receipts = await similarPageResponses(db, jobId, {
    tidalId,
    captured: true,
  })
  try {
    const documents = receipts.map(({ text }) =>
      TidalSimilarDocumentSchema.parse(JSON.parse(text ?? '')),
    )
    return similarSuggestionPages('track', tidalId, documents).suggestions
  } catch {
    return []
  }
}

async function readTidalSimilar(
  kind: TidalSimilarKind,
  id: string,
  browse = false,
  eligibleOnly = false,
): Promise<TidalSimilar> {
  // A terminal status stops polling. Read it before the list so publication
  // between these queries cannot pair success with the previous result.
  const job = await latestSimilarRead(db, id)
  const target = await similarTarget(db, kind, id)
  if (!target) notFound(kind)
  const [matchJob, { lookupJob, lookupJobs }, items] = await Promise.all([
    latestMatchJob(db, kind, id),
    similarLookupJobs(db, id, PROVIDER),
    target.items.length
      ? presentSimilarItems(db, kind, target, browse, eligibleOnly)
      : [],
  ])
  let visibleItems = items
  if (
    kind === 'track' &&
    !target.readAt &&
    target.tidalId &&
    job &&
    (job.status === 'running' || job.status === 'failed')
  ) {
    const suggestions = (
      await withoutSeed(
        db,
        id,
        (await capturedTrackSuggestions(job.jobId, target.tidalId)).map(
          (suggestion) => ({ suggestion }),
        ),
      )
    ).map(({ suggestion }) => suggestion)
    if (suggestions.length)
      visibleItems = await presentSimilarItems(
        db,
        kind,
        {
          ...target,
          items: suggestions,
        },
        browse,
        eligibleOnly,
      )
  }
  const unmatched =
    kind === 'track' && target.tidalId === null
      ? await unmatchedTrack(db, id, matchJob)
      : null
  return TidalSimilarSchema.parse({
    kind,
    itemId: id,
    itemTitle: target.title,
    itemVersionGroupId: target.versionGroupId,
    matched: target.tidalId !== null,
    matchJob: summarize(matchJob),
    unmatched,
    job: summarizeSimilarRead(job, PROVIDER),
    lookupJob,
    lookupJobs,
    readAt: target.readAt?.toISOString() ?? null,
    savedReadCreatedAt: target.savedReadCreatedAt?.toISOString(),
    source: target.readSource,
    items: visibleItems,
  })
}

export async function getTidalSimilar(input: {
  kind: 'albums' | 'tracks'
  id: string
  browse?: boolean
  eligibleOnly?: 'true' | 'false'
}) {
  const kind = kindOf(input.kind)
  return readTidalSimilar(
    kind,
    itemId.parse(input.id),
    kind === 'track' && input.browse,
    kind === 'track' && input.browse === true && input.eligibleOnly === 'true',
  )
}

async function albumHasSpotifyUpc(id: string) {
  const [row] = await db
    .select({ id: providerReference.id })
    .from(providerReference)
    .where(
      and(
        eq(providerReference.mediaItemId, id),
        eq(providerReference.provider, 'spotify'),
        eq(providerReference.referenceType, 'upc'),
      ),
    )
    .limit(1)
  return row !== undefined
}

/**
 * Matches an item not yet matched on TIDAL, or else reads its similar items,
 * in this request through the request gate, and returns the Similar state.
 * A track with a verified Sonovault TIDAL ID is read without a match; when
 * TIDAL does not know that ID, the track is matched and then read, once
 * (SONO-27). A track's suggestions are mapped through Sonovault in the same
 * read; the Spotify search of what is left stays a queued job.
 */
export async function refreshTidalSimilar(
  input: { kind: 'albums' | 'tracks'; id: string },
  userId: string | null,
): Promise<TidalSimilar> {
  const kind = kindOf(input.kind)
  const id = itemId.parse(input.id)
  const target = await similarTarget(db, kind, id)
  if (!target) notFound(kind)
  if (target.tidalId) {
    const read = await createTaskJob(TIDAL_SIMILAR_TASK, userId, {
      taskOptions: { kind, itemId: id },
    })
    if (read.options.tidalIdDead === true) {
      await createTaskJob(TIDAL_TRACK_MATCH_TASK, userId, {
        taskOptions: { trackId: id },
      })
      const matched = await similarTarget(db, kind, id)
      if (matched?.source?.kind === 'tidal')
        await createTaskJob(TIDAL_SIMILAR_TASK, userId, {
          taskOptions: { kind, itemId: id },
        })
    }
  } else if (kind === 'track') {
    await createTaskJob(TIDAL_TRACK_MATCH_TASK, userId, {
      taskOptions: { trackId: id },
    })
  } else {
    if (!(await albumHasSpotifyUpc(id)))
      throw new ServerError({
        statusCode: 409,
        message: 'The album has no UPC from Spotify.',
      })
    await createJob(
      {
        provider: PROVIDER,
        scope: { mediaType: 'album', mediaItemIds: [id], limit: 1 },
        options: {},
        confirmBroadRun: false,
      },
      userId,
    )
  }
  return readTidalSimilar(kind, id)
}
