import { and, asc, desc, eq, gt, inArray, or, sql } from 'drizzle-orm'
import { requireTrackSelectionScope } from './catalog-scope'
import { withSpotifyDeclineReasons } from './spotify-track-search-evidence'
import { nanoid } from 'nanoid'
import { z } from 'zod'
import { checksumJson } from '@/lib/media-utils'
import type { JsonValue } from '@repo/schemas/common'
import { EnrichmentResultSchema, JobScopeSchema } from '@repo/schemas/job'
import {
  TRACK_RECORDING_LOOKUP_SOURCE,
  TrackRecordingLookupEvidenceSchema,
} from '@repo/schemas/track-recording-lookup'
import {
  SPOTIFY_INTERACTIVE_TRACK_SEARCH,
  SPOTIFY_TRACK_SEARCH_LIMIT,
  SPOTIFY_TRACK_SEARCH_TASK,
  SpotifyInteractiveTrackSearchInputSchema,
  SpotifyInteractiveTrackSearchResultSchema,
  SpotifyTrackSearchCandidateSchema,
  SpotifyTrackSearchInputSchema,
  SpotifyTrackSearchJobSchema,
  SpotifyTrackSearchMarketSchema,
  SpotifyTrackSearchParamsSchema,
  SpotifyTrackSearchQuerySchema,
  SpotifyTrackSearchSchema,
  SpotifyTrackSearchStatusInputSchema,
  SpotifyTrackSearchStatusSchema,
  spotifyInteractiveTrackSearchQuery,
  spotifyTrackSearchQuery,
  type SpotifyTrackSearchFreshness,
  type SpotifyTrackSearchInput,
} from '@repo/schemas/spotify-track-search'
import { parseTrackNumberPrefix } from '@/lib/album-track-aliases'
import { albumNameKey } from '@/lib/album-import-candidates'
import { db } from '@/lib/db'
import { ServerError } from '@/lib/error'
import { validIsrc } from '@/lib/isrc'
import { createStableId } from '@/lib/media-utils'
import { spotifyTrackReferenceTypes } from '@/lib/musicbrainz-reference-identities'
import { SpotifyIdSchema } from '@/lib/spotify-api'
import {
  isInteractiveSpotifyTrackSearchResponse,
  isSupplementalSpotifyTrackSearchResponse,
  spotifyInteractiveSearchMetadata,
} from '@/lib/spotify-interactive-search'
import {
  catalogObservation,
  lastfmTrackSource,
  libraryTrack,
  mediaItem,
  providerSnapshot,
  scrapeJob,
  scrapeJobLog,
} from '@/schemas/db'
import { lockLibraryTrackWrites } from './album-library-tracks'
import { musicBrainzCatalogueLookup } from './album-catalogue'
import { acceptedRecordingReference } from './effective-recording-mbid'
import { createTaskJob, type TaskJobContext, type TaskJobResult } from './jobs'
import {
  lookupSpotifyTrackCandidates,
  prepareSpotifyCatalogTrackSearch,
  searchSpotifyTrackCandidates,
  searchSpotifyTrackCandidatesInRequest,
} from './manual-add'
import {
  completeSonovaultSpotifyStep,
  sonovaultSpotifyStepIsCurrent,
} from './sonovault-track-candidates'
import { closeChangeBatch, openChangeBatch } from './library-changes'
import {
  latestCatalogResponseId,
  observeSpotifySearchResults,
  observeSpotifySearchTrack,
} from './music-catalog-observations'
import { matchCoreIdentity } from './musicbrainz-core-match'
import type { SpotifySearchObservation } from './provider-search-task-replay'
import {
  reconcileSpotifySearchCandidates,
  reconcileSpotifyTrackSearchInTransaction,
} from './spotify-track-search-acceptance'
import {
  sameSpotifySearchArtists,
  spotifySearchArtistNames,
  spotifySearchMatchesKnownRecordingDetails,
  spotifySearchMatchesTitleVersion,
} from './spotify-track-search-evidence'
import {
  listTracksNeedingSpotifyMatch,
  spotifySearchRecordingId,
  spotifyTrackSearchHistory,
  trackMatchesSpotifySearchFreshness,
  tracksNeedingSpotifyMatchIds,
} from './track-match-diagnostics'
import {
  lookupTrackRecordingEvidence,
  trackRecordingLookupKey,
  TrackRecordingLookupKeySchema,
} from './track-recording-lookup'

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0]
type SearchReader = Pick<typeof db, 'select' | 'selectDistinctOn'>

const SearchOptionsSchema = SpotifyTrackSearchParamsSchema.extend({
  trackTitle: z.string().min(1).max(500),
  trackArtists: z.array(z.string()).optional(),
  groupKey: z.string().min(1),
  market: SpotifyTrackSearchMarketSchema.optional(),
  query: SpotifyTrackSearchQuerySchema,
  reviewOnly: z.literal(true).optional(),
  /**
   * Read this one catalog track instead of searching: the Spotify ID of a
   * Sonovault candidate accepted for the track (SONO-25).
   */
  spotifyTrackId: z
    .string()
    .regex(/^[A-Za-z0-9]{22}$/)
    .optional(),
  sonovaultTrackId: z.string().min(1).max(100).optional(),
})
const SonovaultStepSchema = SearchOptionsSchema.pick({
  spotifyTrackId: true,
  sonovaultTrackId: true,
}).required()

const InteractiveSearchSchema = SpotifyInteractiveTrackSearchResultSchema.omit({
  searchId: true,
  searchedAt: true,
}).extend({
  trackId: SearchOptionsSchema.shape.trackId,
  trackTitle: z.string().min(1),
  trackArtists: z.array(z.string()),
  kind: z.literal(SPOTIFY_INTERACTIVE_TRACK_SEARCH),
  ownerKey: z.string(),
  acceptedSpotifyTrackId:
    SpotifyTrackSearchCandidateSchema.shape.spotifyTrackId.optional(),
})

export async function readSpotifyTrackSearchSnapshotIds(
  tx: Transaction,
  trackId: string,
) {
  const rows = await tx
    .select({ id: providerSnapshot.id })
    .from(providerSnapshot)
    .where(
      and(
        eq(providerSnapshot.mediaItemId, trackId),
        or(
          isInteractiveSpotifyTrackSearchResponse,
          isSupplementalSpotifyTrackSearchResponse,
          and(
            eq(providerSnapshot.provider, 'musicbrainz'),
            eq(providerSnapshot.source, TRACK_RECORDING_LOOKUP_SOURCE),
          ),
        ),
      ),
    )
  return rows.map(({ id }) => id)
}
const StoredResultSchema = z.object({
  diagnostics: z.array(
    z.object({
      kind: z.literal(SPOTIFY_TRACK_SEARCH_TASK),
      query: SearchOptionsSchema.shape.query,
      musicBrainzEvidence: TrackRecordingLookupEvidenceSchema.optional(),
      lookupKeyChecksum: z.string().optional(),
      candidates: z
        .array(SpotifyTrackSearchCandidateSchema)
        .max(SPOTIFY_TRACK_SEARCH_LIMIT),
    }),
  ),
})

const searchTrackId = sql<string>`${scrapeJob.options}->>'trackId'`
const retainedTrackId = spotifySearchRecordingId(sql`${scrapeJob.options}`)
const isTrackSearch = sql`${scrapeJob.options}->>'task' = ${sql.raw(`'${SPOTIFY_TRACK_SEARCH_TASK}'`)}`
const searchJobColumns = {
  id: scrapeJob.id,
  status: scrapeJob.status,
  errorMessage: scrapeJob.errorMessage,
  createdAt: scrapeJob.createdAt,
  startedAt: scrapeJob.startedAt,
  finishedAt: scrapeJob.finishedAt,
  scope: scrapeJob.scope,
  options: scrapeJob.options,
  requestedByUserId: scrapeJob.requestedByUserId,
}
type SearchJob = Pick<
  typeof scrapeJob.$inferSelect,
  keyof typeof searchJobColumns
>

async function trackSearchTargets(
  database: Pick<typeof db, 'select'>,
  trackIds: string[],
) {
  const artists = spotifySearchArtistNames(sql`${mediaItem.id}`)
  const tracks = await database
    .select({
      trackId: mediaItem.id,
      title: mediaItem.title,
      sourceLabel: mediaItem.sourceLabel,
      artists: sql<string[]>`case
        when ${mediaItem.sourceLabel} = 'soundcharts' and cardinality(${artists}) = 0
        then array(select trim(o.details->>'artist') from catalog_observation o
          where o.media_item_id = ${mediaItem.id} and o.target_kind = 'track'
            and o.provider = 'soundcharts' and o.operation = 'playlist-contents'
            and nullif(trim(o.details->>'artist'), '') is not null
          order by o.observed_at desc, o.id desc limit 1)
        else ${artists} end`,
      durationSec: libraryTrack.durationSec,
    })
    .from(mediaItem)
    .innerJoin(libraryTrack, eq(libraryTrack.mediaItemId, mediaItem.id))
    .where(
      and(
        inArray(mediaItem.id, trackIds),
        eq(mediaItem.mediaType, 'track'),
        sql`${mediaItem.metadata}->>'legacyHidden' is distinct from 'true'`,
      ),
    )
  return tracks.map((track) => {
    const numbered =
      track.sourceLabel === 'lastfm'
        ? parseTrackNumberPrefix(track.title.trim())
        : undefined
    return {
      trackId: track.trackId,
      source: track.sourceLabel,
      trackTitle: track.title.trim(),
      trackArtists: track.artists,
      durationSec: track.durationSec,
      query: spotifyTrackSearchQuery(
        numbered?.title ?? track.title,
        track.artists[0] ?? '',
      ),
    }
  })
}

async function trackSearchTarget(
  database: Pick<typeof db, 'select'>,
  trackId: string,
) {
  const [target] = await trackSearchTargets(database, [trackId])
  return target
}

export async function browseSpotifyTrackSearchTargets(
  database: Pick<typeof db, 'select'>,
  ids: string[],
) {
  return (await trackSearchTargets(database, ids)).filter(
    ({ query }) => query.length > 0,
  )
}

function trackSearchGroupKey(userId: string | null, trackId: string) {
  return createStableId(
    SPOTIFY_TRACK_SEARCH_TASK,
    JSON.stringify([userId, trackId]),
  )
}

/** The normal queued search options for each explicit track, under the track write lock. */
export async function prepareBrowseSpotifyTrackSearch(
  tx: Transaction,
  userId: string,
  ids: string[],
) {
  await lockLibraryTrackWrites(tx)
  const eligible = await listTracksNeedingSpotifyMatch(tx, ids)
  return (await browseSpotifyTrackSearchTargets(tx, eligible)).map((target) =>
    SearchOptionsSchema.parse({
      ...target,
      trackTitle: target.trackTitle.slice(0, 500),
      groupKey: trackSearchGroupKey(userId, target.trackId),
    }),
  )
}

async function needsMatch(
  database: Pick<typeof db, 'execute'>,
  trackId: string,
) {
  return (await listTracksNeedingSpotifyMatch(database, [trackId])).length > 0
}

const SpotifyKeyEvidenceSchema = z.object({
  override: z.string().nullable(),
  accepted: z.array(z.string()),
  rejected: z.array(z.string()),
})
const KeyEvidenceSchema = SpotifyKeyEvidenceSchema.extend({
  isrcs: z.array(z.string().nullable()),
  rejectedIsrcs: z.array(z.string()),
  coreDismissed: z.boolean(),
  lookupKey: TrackRecordingLookupKeySchema,
})

function spotifyKeyEvidenceColumns() {
  const referenceType = sql`((r.provider='spotify' and r.reference_type=any(${sql.param(spotifyTrackReferenceTypes)}::text[]))
    or (r.provider='sonovault' and r.reference_type='spotify-track'))`
  return sql`
      (select btrim(o.external_id) from provider_reference_override o
        where o.media_item_id=lt.media_item_id and o.provider='spotify'
          and o.reference_type=any(${sql.param(spotifyTrackReferenceTypes)}::text[])
        order by o.created_at desc, o.id desc limit 1) as override,
      array(select distinct id from (
        select btrim(r.external_id) as id from provider_reference r
        where r.media_item_id=lt.media_item_id and ${referenceType}
          and ${acceptedRecordingReference(sql`r.metadata`, sql`r.provider`)}
        union
        select i.value->>'externalId' from musicbrainz_core_match c
        cross join lateral jsonb_array_elements(c.evidence->'identities') i(value)
        where c.media_item_id=lt.media_item_id and c.status in ('automatic','manual')
          and i.value->>'provider'='spotify' and i.value->>'referenceType'='track'
      ) eligible where id is not null order by id) as accepted,
      array(select distinct btrim(r.external_id) from provider_reference r
        where r.media_item_id=lt.media_item_id and ${referenceType}
          and r.metadata->>'rejected'='true' order by btrim(r.external_id)) as rejected`
}

async function readKeyEvidence(
  database: Pick<typeof db, 'execute'>,
  trackId: string,
) {
  const result = await database.execute(sql`
    select ${spotifyKeyEvidenceColumns()},
      array[lt.isrc] || array(select distinct r.external_id from provider_reference r
        where r.media_item_id=lt.media_item_id and r.reference_type='isrc'
          and ${acceptedRecordingReference(sql`r.metadata`, sql`r.provider`)}
        order by r.external_id) as isrcs,
      array(select distinct r.external_id from provider_reference r
        where r.media_item_id=lt.media_item_id and r.reference_type='isrc'
          and r.metadata->>'rejected'='true' order by r.external_id) as "rejectedIsrcs",
      ${trackRecordingLookupKey(sql`lt.media_item_id`)} as "lookupKey",
      exists(select from musicbrainz_core_match c
        where c.media_item_id=lt.media_item_id and c.status='dismissed') as "coreDismissed"
    from library_track lt where lt.media_item_id=${trackId}
  `)
  const [evidence] = KeyEvidenceSchema.array().parse(result.rows)
  return (
    evidence && {
      ...evidence,
      recordingId:
        evidence.lookupKey.recordingIds.length === 1
          ? evidence.lookupKey.recordingIds[0]
          : undefined,
    }
  )
}

type LookupPlan =
  | { kind: 'track'; value: string }
  | { kind: 'isrc'; value: string }
  | { kind: 'text'; value: string }
  | { kind: 'review' }

type PlannedLookup = LookupPlan & {
  musicBrainzEvidence?: z.infer<typeof TrackRecordingLookupEvidenceSchema>
}

function hasRejectedIsrc(value: string | null, rejected: readonly string[]) {
  const isrc = validIsrc(value)
  return Boolean(isrc && rejected.some((other) => validIsrc(other) === isrc))
}

function storedSpotifyLookup(
  evidence: z.infer<typeof SpotifyKeyEvidenceSchema>,
): LookupPlan | undefined {
  const accepted = new Set(
    evidence.accepted.flatMap((value) => {
      const id = SpotifyIdSchema.safeParse(value).data
      return id && !evidence.rejected.includes(id) ? [id] : []
    }),
  )
  const override = SpotifyIdSchema.safeParse(evidence.override).data
  if (override) return { kind: 'track', value: override }
  if (evidence.override || accepted.size > 1) return { kind: 'review' }
  const [directId] = accepted
  if (directId) return { kind: 'track', value: directId }
  if (
    evidence.rejected.some((value) => SpotifyIdSchema.safeParse(value).success)
  )
    return { kind: 'review' }
}

async function currentLookupPlan(
  trackId: string,
  query: string,
  evidence: Awaited<ReturnType<typeof readKeyEvidence>>,
  jobId?: string,
): Promise<PlannedLookup> {
  if (!evidence) return { kind: 'review' }
  const stored = storedSpotifyLookup(evidence)
  if (stored) return stored

  const musicBrainzEvidence = evidence.coreDismissed
    ? undefined
    : (
        await lookupTrackRecordingEvidence([trackId], {
          ...(jobId ? { jobId } : {}),
          expectedKey: evidence.lookupKey,
        })
      ).get(trackId)
  const withEvidence = (plan: LookupPlan): PlannedLookup => ({
    ...plan,
    ...(musicBrainzEvidence ? { musicBrainzEvidence } : {}),
  })
  if (musicBrainzEvidence?.status === 'conflict')
    return withEvidence({ kind: 'review' })

  const blockedIsrcs = new Set(
    evidence.rejectedIsrcs.flatMap((value) => validIsrc(value) ?? []),
  )
  const isrcs = new Set(
    evidence.isrcs.flatMap((value) => {
      const isrc = validIsrc(value)
      return isrc && !blockedIsrcs.has(isrc) ? [isrc] : []
    }),
  )
  if (musicBrainzEvidence?.status === 'confirmed') {
    const spotifyIds = new Set(
      musicBrainzEvidence.recordings.flatMap(({ spotifyTrackIds }) =>
        spotifyTrackIds.flatMap(
          (value) => SpotifyIdSchema.safeParse(value).data ?? [],
        ),
      ),
    )
    const localIsrcs = new Set(
      musicBrainzEvidence.recordings.flatMap(({ isrcs }) =>
        isrcs.flatMap((value) => validIsrc(value) ?? []),
      ),
    )
    if (
      spotifyIds.size > 1 ||
      isrcs.size > 1 ||
      [...localIsrcs].some((isrc) => blockedIsrcs.has(isrc)) ||
      (localIsrcs.size > 0 && [...isrcs].some((isrc) => !localIsrcs.has(isrc)))
    )
      return withEvidence({ kind: 'review' })
    const [id] = spotifyIds
    if (id) return withEvidence({ kind: 'track', value: id })
    const [isrc] = localIsrcs
    if (isrc && localIsrcs.size === 1)
      return withEvidence({ kind: 'isrc', value: isrc })
  }

  if (evidence.recordingId && !evidence.coreDismissed) {
    const lookup = musicBrainzCatalogueLookup('core-entities')
    const target = lookup && (await trackSearchTarget(db, trackId))
    if (target && lookup) {
      const core = await matchCoreIdentity(
        {
          kind: 'track',
          title: target.trackTitle,
          artists: target.trackArtists,
          durationSec: target.durationSec ?? undefined,
          references: [
            {
              referenceType: 'recording',
              externalId: evidence.recordingId,
              isPrimary: true,
              metadata: { sourceProvider: 'musicbrainz' },
            },
          ],
        },
        lookup,
      )
      const ids = new Set(
        core?.identities.flatMap(({ provider, referenceType, externalId }) =>
          provider === 'spotify' &&
          referenceType === 'track' &&
          SpotifyIdSchema.safeParse(externalId).success
            ? [externalId]
            : [],
        ),
      )
      const [id] = ids
      if (ids.size > 1) return withEvidence({ kind: 'review' })
      if (id) return withEvidence({ kind: 'track', value: id })
    }
  }

  const [isrc] = isrcs
  if (isrcs.size === 1 && isrc)
    return withEvidence({ kind: 'isrc', value: isrc })
  if (
    isrcs.size > 1 ||
    blockedIsrcs.size ||
    evidence.lookupKey.recordingIds.length ||
    evidence.lookupKey.trackIds.length
  )
    return withEvidence({ kind: 'review' })
  return withEvidence({ kind: 'text', value: query })
}

function sameSearchTarget(
  target: Awaited<ReturnType<typeof trackSearchTarget>>,
  saved: { trackTitle: string; trackArtists: string[] },
) {
  return (
    target !== undefined &&
    albumNameKey(target.trackTitle) === albumNameKey(saved.trackTitle) &&
    (sameSpotifySearchArtists(target.trackArtists, saved.trackArtists) ||
      (target.source === 'soundcharts' &&
        !target.trackArtists.length &&
        !saved.trackArtists.length))
  )
}

/** A sibling can share a read only if its job would pick that ID from the
 * library alone. Recording lookups must run with their own job evidence. */
export async function spotifyBatchTrackTargets(
  jobs: readonly { id: string; options: Record<string, JsonValue> }[],
): Promise<Map<string, string>> {
  const candidates = jobs.flatMap(({ id, options }) => {
    const search = SearchOptionsSchema.safeParse(options).data
    if (
      !search ||
      search.reviewOnly ||
      search.spotifyTrackId ||
      search.sonovaultTrackId ||
      !search.trackArtists
    )
      return []
    return [{ id, ...search, trackArtists: search.trackArtists }]
  })
  const targets = new Map<string, string>()
  if (!candidates.length) return targets
  const eligible = tracksNeedingSpotifyMatchIds(
    inArray(
      mediaItem.id,
      candidates.map(({ trackId }) => trackId),
    ),
  )
  const result = await db.execute(sql`
    select lt.media_item_id as id, ${spotifyKeyEvidenceColumns()}
    from library_track lt join (${eligible}) t on t.id = lt.media_item_id`)
  const direct = new Map<string, string>()
  for (const row of SpotifyKeyEvidenceSchema.extend({ id: z.string() })
    .array()
    .parse(result.rows)) {
    const lookup = storedSpotifyLookup(row)
    if (lookup?.kind === 'track' && !row.rejected.includes(lookup.value))
      direct.set(row.id, lookup.value)
  }
  if (!direct.size) return targets
  const current = new Map(
    (await trackSearchTargets(db, [...direct.keys()])).map((target) => [
      target.trackId,
      target,
    ]),
  )
  for (const candidate of candidates) {
    const target = current.get(candidate.trackId)
    const value = direct.get(candidate.trackId)
    if (
      value &&
      target?.query === candidate.query &&
      sameSearchTarget(target, candidate)
    )
      targets.set(candidate.id, value)
  }
  return targets
}

export async function searchSpotifyTrackInRequest(
  trackId: string,
  input: z.infer<typeof SpotifyInteractiveTrackSearchInputSchema>,
  userId: string,
) {
  const target = await trackSearchTarget(db, trackId)
  if (!target)
    throw new ServerError({
      statusCode: 404,
      message: 'Library track not found.',
    })
  const unavailable = () =>
    new ServerError({
      statusCode: 409,
      message:
        'The recording changed or already has a Spotify match. Review the current track.',
    })
  if (!(await needsMatch(db, trackId))) throw unavailable()

  const keys =
    input.intent === 'match' &&
    input.query ===
      spotifyInteractiveTrackSearchQuery(target.trackTitle, target.trackArtists)
      ? await readKeyEvidence(db, trackId)
      : undefined
  const [planned, searched] = await Promise.allSettled([
    keys && currentLookupPlan(trackId, input.query, keys),
    searchSpotifyTrackCandidatesInRequest(
      trackId,
      input.query,
      userId,
      input.market,
    ),
  ])
  if (searched.status === 'rejected') throw searched.reason
  if (planned.status === 'rejected') throw planned.reason
  const plan = planned.value
  const { items, observations, evidence } = searched.value
  const candidateMatchesPlan = (candidate: {
    spotifyTrackId: string
    isrc: string | null
  }) =>
    plan?.kind === 'track'
      ? candidate.spotifyTrackId === plan.value
      : plan?.kind === 'isrc' && validIsrc(candidate.isrc) === plan.value
  const exact =
    plan?.musicBrainzEvidence?.status === 'confirmed' &&
    (plan.kind === 'track' || plan.kind === 'isrc') &&
    !items.some(candidateMatchesPlan)
      ? await searchSpotifyTrackCandidatesInRequest(
          trackId,
          plan.kind === 'isrc' ? `isrc:${plan.value}` : input.query,
          userId,
          input.market,
          { ...(plan.kind === 'track' ? { spotifyTrackId: plan.value } : {}) },
        ).catch((error: unknown) => {
          if (
            error instanceof ServerError &&
            [422, 429].includes(error.response.statusCode)
          )
            return undefined
          throw error
        })
      : undefined
  const position = (index: number) => SPOTIFY_TRACK_SEARCH_LIMIT + index
  const exactItems = (exact?.items ?? [])
    .filter(
      (candidate) =>
        candidateMatchesPlan(candidate) &&
        !hasRejectedIsrc(candidate.isrc, keys?.rejectedIsrcs ?? []),
    )
    .map((candidate, index) => ({
      ...candidate,
      catalogPosition: position(candidate.catalogPosition ?? index + 1),
    }))
  const exactIds = new Set(
    exactItems.map(({ spotifyTrackId }) => spotifyTrackId),
  )
  const exactObservations = (exact?.observations ?? []).flatMap((item) =>
    item.track && exactIds.has(item.track.spotifyTrackId)
      ? [{ ...item, position: position(item.position) }]
      : [],
  )
  const searchId = evidence.snapshotId
  return db.transaction(async (tx) => {
    await lockLibraryTrackWrites(tx)
    if (
      !sameSearchTarget(await trackSearchTarget(tx, trackId), target) ||
      !(await needsMatch(tx, trackId))
    )
      throw unavailable()
    const unchangedKeys =
      keys &&
      JSON.stringify(await readKeyEvidence(tx, trackId)) ===
        JSON.stringify(keys)
    const saved = InteractiveSearchSchema.parse({
      ...spotifyInteractiveSearchMetadata(userId),
      trackId,
      trackTitle: target.trackTitle,
      trackArtists: target.trackArtists,
      query: input.query,
      candidates: await withSpotifyDeclineReasons(
        tx,
        trackId,
        unchangedKeys
          ? [
              ...exactItems,
              ...items.filter(
                ({ spotifyTrackId }) => !exactIds.has(spotifyTrackId),
              ),
            ]
          : items,
      ),
      ...(unchangedKeys && exact
        ? { exactSpotifySnapshotId: exact.evidence.snapshotId }
        : {}),
      ...(unchangedKeys && plan?.musicBrainzEvidence
        ? { musicBrainzEvidence: plan.musicBrainzEvidence }
        : {}),
    })
    await tx
      .update(providerSnapshot)
      .set({ normalizedData: saved })
      .where(eq(providerSnapshot.id, searchId))
    const ids = await observeSpotifySearchResults(tx, observations, {
      operation: 'spotify-match',
      key: searchId,
      subjectKind: 'track',
      subjectId: trackId,
      snapshotId: searchId,
      observedAt: evidence.observedAt,
    })
    if (unchangedKeys && exact && exactObservations.length) {
      const found = await observeSpotifySearchResults(tx, exactObservations, {
        operation: 'spotify-match',
        key: exact.evidence.snapshotId,
        subjectKind: 'track',
        subjectId: trackId,
        snapshotId: exact.evidence.snapshotId,
        observedAt: exact.evidence.observedAt,
      })
      for (const [spotifyId, id] of found) ids.set(spotifyId, id)
    }
    const match =
      saved.candidates.length > 0 &&
      exactItems.length === 0 &&
      keys &&
      plan &&
      plan.kind !== 'review' &&
      unchangedKeys
        ? await reconcileSpotifySearchCandidates(
            tx,
            {
              trackId,
              searchId,
              corroborates: (recording, candidate) => {
                const isrc = validIsrc(candidate.isrc)
                if (
                  !spotifySearchMatchesTitleVersion(recording, candidate) ||
                  keys.rejected.includes(candidate.spotifyTrackId) ||
                  hasRejectedIsrc(candidate.isrc, keys.rejectedIsrcs)
                )
                  return false
                if (plan.kind === 'track')
                  return candidate.spotifyTrackId === plan.value
                if (plan.kind === 'isrc') return isrc === plan.value
                return spotifySearchMatchesKnownRecordingDetails(
                  recording,
                  candidate,
                )
              },
            },
            saved.candidates,
          )
        : undefined
    const library = ids.size
      ? await tx
          .select({ id: mediaItem.id, inLibrary: mediaItem.inLibrary })
          .from(mediaItem)
          .where(inArray(mediaItem.id, [...ids.values()]))
      : []
    const membership = new Map(
      library.map(({ id, inLibrary }) => [id, inLibrary]),
    )
    return SpotifyInteractiveTrackSearchResultSchema.parse({
      ...saved,
      searchId,
      searchedAt: evidence.observedAt.toISOString(),
      ...(match?.status === 'matched'
        ? {
            acceptedTrackId: match.targetId,
            automaticChangeId: match.automaticChangeId,
          }
        : {}),
      candidates: saved.candidates.map((candidate) => {
        const id = ids.get(candidate.spotifyTrackId)
        return id
          ? {
              ...candidate,
              catalogMediaItemId: id,
              inLibrary: membership.get(id),
            }
          : candidate
      }),
    })
  })
}

async function interactiveSearchHistory(trackId: string, userId: string) {
  const rows = await db
    .select({
      searchId: providerSnapshot.id,
      searchedAt: providerSnapshot.createdAt,
      data: providerSnapshot.normalizedData,
    })
    .from(providerSnapshot)
    .where(
      and(
        isInteractiveSpotifyTrackSearchResponse,
        eq(providerSnapshot.mediaItemId, trackId),
        sql`${providerSnapshot.normalizedData} ? 'candidates'`,
        sql`${providerSnapshot.normalizedData}->>'ownerKey' = ${spotifyInteractiveSearchMetadata(userId).ownerKey}`,
      ),
    )
    .orderBy(desc(providerSnapshot.createdAt), desc(providerSnapshot.id))
  const searches = rows.flatMap(({ searchId, searchedAt, data }) => {
    const saved = InteractiveSearchSchema.safeParse(data)
    if (!saved.success) return []
    return [{ saved: saved.data, searchId, searchedAt }]
  })
  if (!searches.length) return []
  const observations = await db
    .select({
      searchId: catalogObservation.snapshotId,
      position: catalogObservation.position,
      catalogMediaItemId: mediaItem.id,
      inLibrary: mediaItem.inLibrary,
    })
    .from(catalogObservation)
    .innerJoin(mediaItem, eq(mediaItem.id, catalogObservation.mediaItemId))
    .where(
      and(
        eq(catalogObservation.operation, 'spotify-match'),
        eq(catalogObservation.subjectKind, 'track'),
        eq(catalogObservation.targetKind, 'track'),
        inArray(catalogObservation.subjectId, [
          ...new Set(searches.map(({ saved }) => saved.trackId)),
        ]),
        inArray(
          catalogObservation.snapshotId,
          searches.flatMap(({ searchId, saved }) =>
            saved.exactSpotifySnapshotId
              ? [searchId, saved.exactSpotifySnapshotId]
              : [searchId],
          ),
        ),
      ),
    )
  const byPosition = new Map(
    observations.map((row) => [
      JSON.stringify([row.searchId, row.position]),
      row,
    ]),
  )
  return searches.map(({ saved, searchId, searchedAt }) =>
    SpotifyInteractiveTrackSearchResultSchema.parse({
      ...saved,
      searchId,
      searchedAt: searchedAt.toISOString(),
      candidates: saved.candidates.map((candidate, index) => {
        const position = candidate.catalogPosition ?? index + 1
        const source =
          position > SPOTIFY_TRACK_SEARCH_LIMIT
            ? saved.exactSpotifySnapshotId
            : searchId
        const hit = byPosition.get(JSON.stringify([source, position]))
        return hit
          ? {
              ...candidate,
              catalogMediaItemId: hit.catalogMediaItemId,
              inLibrary: hit.inLibrary,
            }
          : candidate
      }),
    }),
  )
}

export async function readInteractiveSpotifyTrackSearch(
  tx: Transaction,
  {
    trackId,
    searchId,
    spotifyTrackId,
    userId,
  }: {
    trackId: string
    searchId: string
    spotifyTrackId: string
    userId: string
  },
) {
  const [row] = await tx
    .select({ data: providerSnapshot.normalizedData })
    .from(providerSnapshot)
    .where(
      and(
        isInteractiveSpotifyTrackSearchResponse,
        eq(providerSnapshot.id, searchId),
      ),
    )
  const saved = InteractiveSearchSchema.safeParse(row?.data)
  if (
    !saved.success ||
    saved.data.trackId !== trackId ||
    saved.data.ownerKey !== spotifyInteractiveSearchMetadata(userId).ownerKey
  )
    throw new ServerError({
      statusCode: 404,
      message: 'Saved Spotify search not found.',
    })
  const candidate = saved.data.candidates.find(
    (item) => item.spotifyTrackId === spotifyTrackId,
  )
  if (!candidate)
    throw new ServerError({
      statusCode: 404,
      message: 'Spotify candidate was not found in the stored search.',
    })
  if (
    saved.data.acceptedTrackId === undefined &&
    !sameSearchTarget(await trackSearchTarget(tx, trackId), saved.data)
  )
    throw new ServerError({
      statusCode: 409,
      message: 'The library recording has changed. Review the current track.',
    })
  return { candidate, options: saved.data }
}

export async function prepareSpotifyTrackSearch(
  userId: string | null,
  input: Record<string, unknown>,
) {
  const { trackId } = SpotifyTrackSearchParamsSchema.parse(input)
  const target = await trackSearchTarget(db, trackId)
  if (!target)
    throw new ServerError({
      statusCode: 404,
      message: 'Library track not found.',
    })
  const groupKey = trackSearchGroupKey(userId, trackId)
  const sonovault =
    input.sonovaultTrackId === undefined
      ? undefined
      : SonovaultStepSchema.parse(input)
  const reviewQuery = sonovault
    ? `spotify:track:${sonovault.spotifyTrackId}`
    : input.reviewOnly === true
      ? SpotifyTrackSearchQuerySchema.parse(input.query)
      : undefined
  if (
    (input.groupKey !== undefined && input.groupKey !== groupKey) ||
    !(reviewQuery ?? target.query)
  )
    throw new ServerError({
      statusCode: 409,
      message: 'The track is unavailable for this search.',
    })
  const market = SearchOptionsSchema.shape.market.parse(input.market)
  await prepareSpotifyCatalogTrackSearch(userId, market)
  return SearchOptionsSchema.parse({
    groupKey,
    ...target,
    ...(sonovault
      ? {
          ...sonovault,
          query: reviewQuery,
          ...(input.reviewOnly === true ? { reviewOnly: true } : {}),
        }
      : reviewQuery
        ? { query: reviewQuery, reviewOnly: true }
        : {}),
    trackTitle: target.trackTitle.slice(0, 500),
    ...(market ? { market } : {}),
  })
}

/** Serialize the final eligibility and replay checks with track identity writes. */
export async function validateQueuedSpotifyTrackSearch(
  tx: Transaction,
  input: {
    trackId: string
    userId: string | null
    batchId?: string
    retryOf?: string
    freshness?: SpotifyTrackSearchFreshness
  },
) {
  await lockLibraryTrackWrites(tx)
  if (!(await needsMatch(tx, input.trackId)))
    throw new ServerError({
      statusCode: 409,
      message: 'The track is missing or already has a Spotify match.',
    })
  if (
    input.freshness?.length &&
    !(await trackMatchesSpotifySearchFreshness(
      tx,
      input.trackId,
      input.userId,
      input.freshness,
    ))
  )
    throw new ServerError({
      statusCode: 409,
      message:
        'The track no longer meets the selected Spotify search freshness.',
    })
  if (input.retryOf) {
    const jobs = await latestTrackSearchJobs(tx, [input.trackId], input.userId)
    const newest = jobs[0]
    if (!newest || newest.id !== input.retryOf)
      throw new ServerError({
        statusCode: 409,
        message: 'A newer Spotify search already exists.',
      })
  } else if (input.batchId) {
    const [sameBatch] = await tx
      .select({ id: scrapeJob.id })
      .from(scrapeJob)
      .where(
        and(
          isTrackSearch,
          eq(searchTrackId, input.trackId),
          requesterIs(input.userId),
          sql`${scrapeJob.options}->>'batchId' = ${input.batchId}`,
        ),
      )
      .limit(1)
    if (sameBatch)
      throw new ServerError({
        statusCode: 409,
        message: 'This track already has a search in the batch.',
      })
  }
}

export async function runSpotifyTrackSearch(
  context: TaskJobContext,
  input: Record<string, unknown>,
): Promise<TaskJobResult> {
  try {
    const options = SearchOptionsSchema.parse(input)
    await context.assertActive()
    await context.activity('Checking the track match')
    const eligible = await db.transaction(async (tx) => {
      await lockLibraryTrackWrites(tx)
      return needsMatch(tx, options.trackId)
    })
    if (!eligible)
      return {
        outcome: 'complete',
        message:
          'Search skipped: the track is missing or already has a Spotify match.',
      }
    const sonovault =
      options.sonovaultTrackId && options.spotifyTrackId
        ? {
            sonovaultTrackId: options.sonovaultTrackId,
            spotifyTrackId: options.spotifyTrackId,
          }
        : null
    if (
      sonovault &&
      !(await sonovaultSpotifyStepIsCurrent(db, {
        trackId: options.trackId,
        ...sonovault,
      }))
    )
      return {
        outcome: 'complete',
        message:
          'Lookup skipped: the Sonovault candidate is no longer accepted.',
      }
    const evidence =
      sonovault || options.reviewOnly
        ? undefined
        : await readKeyEvidence(db, options.trackId)
    const lookup: PlannedLookup = sonovault
      ? { kind: 'track', value: sonovault.spotifyTrackId }
      : options.reviewOnly
        ? { kind: 'text', value: options.query }
        : await currentLookupPlan(
            options.trackId,
            options.query,
            evidence,
            context.jobId,
          )
    if (lookup.kind === 'review')
      return {
        outcome: 'complete',
        message:
          'Spotify search skipped because the saved identifiers need review.',
        noProviderRequests: true,
        options: { resultCount: 0 },
        ...(lookup.musicBrainzEvidence
          ? {
              metadata: {
                diagnostics: [
                  {
                    kind: SPOTIFY_TRACK_SEARCH_TASK,
                    query: options.query,
                    candidates: [],
                    musicBrainzEvidence: lookup.musicBrainzEvidence,
                  },
                ],
              },
            }
          : {}),
      }
    const query =
      lookup.kind === 'track'
        ? `spotify:track:${lookup.value}`
        : lookup.kind === 'isrc'
          ? `isrc:${lookup.value}`
          : lookup.value
    let observed: SpotifySearchObservation[] | undefined
    const capture = (results: SpotifySearchObservation[]) => {
      observed = results
    }
    await context.activity(
      lookup.kind === 'track'
        ? 'Reading the Spotify track'
        : lookup.kind === 'isrc'
          ? 'Looking up the recording ISRC on Spotify'
          : 'Searching Spotify for the track',
    )
    const results =
      lookup.kind === 'track'
        ? await lookupSpotifyTrackCandidates(
            lookup.value,
            context.requestedByUserId,
            context.assertActive,
            options.market,
            context.jobId,
            capture,
          )
        : await searchSpotifyTrackCandidates(
            query,
            context.requestedByUserId,
            context.assertActive,
            options.market,
            context.jobId,
            capture,
          )
    const candidates = await withSpotifyDeclineReasons(
      db,
      options.trackId,
      lookup.kind === 'isrc'
        ? results.filter(({ isrc }) => validIsrc(isrc) === lookup.value)
        : results,
    )
    if (!(await context.isActive())) return { outcome: 'stopped' }
    return {
      outcome: 'complete',
      message: `Spotify search returned ${candidates.length} tracks.`,
      options: { query, resultCount: candidates.length },
      metadata: {
        diagnostics: [
          {
            kind: SPOTIFY_TRACK_SEARCH_TASK,
            query,
            candidates,
            ...(lookup.musicBrainzEvidence
              ? { musicBrainzEvidence: lookup.musicBrainzEvidence }
              : {}),
            ...(lookup.musicBrainzEvidence?.status === 'confirmed' && evidence
              ? { lookupKeyChecksum: checksumJson(evidence) }
              : {}),
          },
        ],
      },
      persist: async (tx) => {
        if (sonovault && context.requestedByUserId) {
          await completeSonovaultSpotifyStep(tx, {
            trackId: options.trackId,
            jobId: context.jobId,
            userId: context.requestedByUserId,
            ...sonovault,
          })
        } else if (!options.reviewOnly && context.requestedByUserId) {
          await lockLibraryTrackWrites(tx)
          const current = await readKeyEvidence(tx, options.trackId)
          if (JSON.stringify(current) === JSON.stringify(evidence)) {
            const batchId = await openChangeBatch(tx, 'spotify-search')
            await reconcileSpotifyTrackSearchInTransaction(
              tx,
              {
                trackId: options.trackId,
                userId: context.requestedByUserId,
                jobId: context.jobId,
              },
              false,
              batchId,
            )
            await closeChangeBatch(tx, batchId)
          }
        }
        if (observed?.length) {
          const responseId = await latestCatalogResponseId(
            tx,
            context.jobId,
            'spotify',
          )
          await observeSpotifySearchResults(tx, observed, {
            operation: 'spotify-match',
            key: context.jobId,
            subjectKind: 'track',
            subjectId: options.trackId,
            jobId: context.jobId,
            responseId,
          })
        } else {
          await observeSpotifyMatchCandidates(
            tx,
            context.jobId,
            options.trackId,
            candidates,
          )
        }
      },
    }
  } catch (error) {
    if (!(await context.isActive())) return { outcome: 'stopped' }
    return { outcome: 'failed', error }
  }
}

async function observeSpotifyMatchCandidates(
  tx: Transaction,
  jobId: string,
  trackId: string,
  candidates: z.infer<typeof SpotifyTrackSearchCandidateSchema>[],
  observedAt?: Date,
) {
  if (candidates.length === 0) return
  const responseId = await latestCatalogResponseId(tx, jobId, 'spotify')
  for (const [index, candidate] of candidates.entries()) {
    await observeSpotifySearchTrack(tx, candidate, {
      operation: 'spotify-match',
      key: jobId,
      subjectKind: 'track',
      subjectId: trackId,
      jobId,
      responseId,
      position: candidate.catalogPosition ?? index + 1,
      observedAt,
    })
  }
}

export async function queueSpotifyTrackSearches(
  input: SpotifyTrackSearchInput,
  userId: string | null,
) {
  const {
    trackIds,
    batchId = nanoid(),
    freshness,
    market,
    query,
    catalogScope,
  } = SpotifyTrackSearchInputSchema.parse(input)
  await requireTrackSelectionScope(trackIds, catalogScope)
  const eligible = await listTracksNeedingSpotifyMatch(db, [
    ...new Set(trackIds),
  ])
  let queued = 0
  for (const trackId of eligible) {
    try {
      await createTaskJob(SPOTIFY_TRACK_SEARCH_TASK, userId, {
        taskOptions: {
          trackId,
          batchId,
          ...(query ? { query, reviewOnly: true } : {}),
          ...(freshness?.length ? { freshness } : {}),
          ...(market ? { market } : {}),
        },
        skipActive: true,
      })
      queued += 1
    } catch (error) {
      if (
        !(
          error instanceof ServerError &&
          [404, 409].includes(error.response.statusCode)
        )
      )
        throw error
    }
  }
  const skipped = trackIds.length - queued
  return EnrichmentResultSchema.parse({
    batchId,
    queued,
    skipped,
    warnings: skipped
      ? [
          freshness?.length
            ? 'Tracks outside the selected freshness filters, missing tracks, covered tracks and duplicate requests were skipped.'
            : 'Missing, covered, duplicate or already queued tracks were skipped.',
        ]
      : [],
  })
}

function requesterIs(userId: string | null) {
  return sql`${scrapeJob.requestedByUserId} is not distinct from ${userId}`
}

function latestTrackSearchJobs(
  database: SearchReader,
  trackIds: string[],
  userId: string | null | undefined,
  scope: 'requested' | 'retained' = 'requested',
) {
  const visibleId = scope === 'retained' ? retainedTrackId : searchTrackId
  return database
    .selectDistinctOn([visibleId], {
      trackId: visibleId,
      ...searchJobColumns,
    })
    .from(scrapeJob)
    .where(
      and(
        eq(scrapeJob.provider, 'spotify'),
        isTrackSearch,
        userId === undefined ? undefined : requesterIs(userId),
        inArray(visibleId, trackIds),
      ),
    )
    .orderBy(
      visibleId,
      sql`${scrapeJob.createdAt} desc nulls last`,
      sql`${scrapeJob.id} desc nulls last`,
    )
}

function summarizeSearch(job: SearchJob) {
  return SpotifyTrackSearchJobSchema.parse({
    jobId: job.id,
    status: job.status,
    acceptedTrackId: job.options.acceptedTrackId,
    matchMethod: job.options.matchMethod,
    resultCount: job.options.resultCount ?? null,
    errorMessage: job.errorMessage,
    createdAt: job.createdAt.toISOString(),
    startedAt: job.startedAt?.toISOString() ?? null,
    finishedAt: job.finishedAt?.toISOString() ?? null,
  })
}

export async function listSpotifyTrackSearchStatuses(
  input: z.input<typeof SpotifyTrackSearchStatusInputSchema>,
  userId: string,
) {
  const { trackIds } = SpotifyTrackSearchStatusInputSchema.parse(input)
  const ids = [...new Set(trackIds)]
  const [jobRows, historyRows] = await Promise.all([
    latestTrackSearchJobs(db, ids, userId, 'retained'),
    db
      .select({
        trackId: sql<string>`search_history.id`,
        lastAttemptAt: sql<Date | null>`search_history.last_attempt`.mapWith(
          scrapeJob.startedAt,
        ),
        lastSuccessfulAt: sql<Date | null>`search_history.last_success`.mapWith(
          scrapeJob.finishedAt,
        ),
        latestStatus: sql<string>`search_history.latest_attempt_status`,
        latestResultCount: sql<
          number | null
        >`search_history.latest_result_count`,
        latestInteractive: sql<boolean>`search_history.latest_attempt_interactive`,
      })
      .from(sql`(${spotifyTrackSearchHistory(userId, ids)}) search_history`),
  ])
  const jobs = new Map(jobRows.map((job) => [job.trackId, job]))
  const history = new Map(historyRows.map((row) => [row.trackId, row]))
  return SpotifyTrackSearchStatusSchema.parse({
    items: ids.map((trackId) => {
      const job = jobs.get(trackId)
      const dates = history.get(trackId)
      return {
        trackId,
        job: job ? summarizeSearch(job) : null,
        lastAttemptAt: dates?.lastAttemptAt?.toISOString() ?? null,
        lastSuccessfulAt: dates?.lastSuccessfulAt?.toISOString() ?? null,
        ...(dates?.latestInteractive
          ? {
              interactive: {
                status: dates.latestStatus,
                resultCount: dates.latestResultCount,
              },
            }
          : {}),
      }
    }),
  })
}

function parseStoredSearch(metadata: unknown) {
  const parsed = StoredResultSchema.safeParse(metadata)
  return parsed.success ? (parsed.data.diagnostics[0] ?? null) : null
}

async function storedSearch(
  database: Pick<SearchReader, 'select'>,
  jobId: string,
) {
  const logs = await database
    .select({ metadata: scrapeJobLog.metadata })
    .from(scrapeJobLog)
    .where(
      and(
        eq(scrapeJobLog.jobId, jobId),
        sql`${scrapeJobLog.metadata} ? 'diagnostics'`,
      ),
    )
    .orderBy(desc(scrapeJobLog.createdAt), desc(scrapeJobLog.id))
  for (const log of logs) {
    const result = parseStoredSearch(log.metadata)
    if (result) return result
  }
  return null
}

/** Projects a bounded batch of saved candidate lists without calling Spotify. */
export async function backfillSpotifyTrackDiscoveries(input: {
  after?: string
  limit: number
  apply: boolean
}) {
  const jobs = await db
    .select({
      id: scrapeJob.id,
      options: scrapeJob.options,
      scope: scrapeJob.scope,
      finishedAt: scrapeJob.finishedAt,
    })
    .from(scrapeJob)
    .where(
      and(
        isTrackSearch,
        eq(scrapeJob.provider, 'spotify'),
        eq(scrapeJob.status, 'succeeded'),
        input.after ? gt(scrapeJob.id, input.after) : undefined,
      ),
    )
    .orderBy(asc(scrapeJob.id))
    .limit(input.limit)
  let candidates = 0
  let skipped = 0
  for (const job of jobs) {
    const trackId = SpotifyTrackSearchParamsSchema.shape.trackId.safeParse(
      job.options.trackId,
    )
    const result = await storedSearch(db, job.id)
    if (!trackId.success || !result || !savedSearchScopeMatches(job)) {
      skipped += 1
      continue
    }
    candidates += result.candidates.length
    if (input.apply)
      await db.transaction((tx) =>
        observeSpotifyMatchCandidates(
          tx,
          job.id,
          trackId.data,
          result.candidates,
          job.finishedAt ?? undefined,
        ),
      )
  }
  return { next: jobs.at(-1)?.id ?? null, candidates, skipped }
}

function trackSearchHistoryScope(trackId: string, userId?: string) {
  return and(
    eq(scrapeJob.provider, 'spotify'),
    isTrackSearch,
    userId === undefined ? undefined : requesterIs(userId),
    or(eq(searchTrackId, trackId), eq(retainedTrackId, trackId)),
  )
}

function savedSearchScopeMatches(job: Pick<SearchJob, 'scope' | 'options'>) {
  const scope = JobScopeSchema.safeParse(job.scope)
  return (
    scope.success &&
    scope.data.mediaType === 'track' &&
    scope.data.mediaItemIds.length === 1 &&
    scope.data.mediaItemIds[0] === job.options.trackId
  )
}

async function savedSearchesWithCandidates(
  database: Pick<SearchReader, 'select'>,
  trackId: string,
  userId: string,
) {
  const rows = await database
    .select({ job: searchJobColumns, metadata: scrapeJobLog.metadata })
    .from(scrapeJob)
    .innerJoin(scrapeJobLog, eq(scrapeJobLog.jobId, scrapeJob.id))
    .where(
      and(
        trackSearchHistoryScope(trackId, userId),
        eq(scrapeJob.status, 'succeeded'),
        sql`jsonb_path_exists(${scrapeJobLog.metadata}, '$.diagnostics[*].candidates[0]')`,
      ),
    )
    .orderBy(
      desc(scrapeJob.createdAt),
      desc(scrapeJob.id),
      desc(scrapeJobLog.createdAt),
      desc(scrapeJobLog.id),
    )
  const jobs = new Set<string>()
  const spotifyIds = new Set<string>()
  return rows.flatMap(({ job, metadata }) => {
    if (jobs.has(job.id)) return []
    const result = parseStoredSearch(metadata)
    if (
      !result?.candidates.length ||
      (job.options.query !== undefined && result.query !== job.options.query) ||
      (job.options.resultCount !== undefined &&
        result.candidates.length !== job.options.resultCount) ||
      !savedSearchScopeMatches(job)
    )
      return []

    jobs.add(job.id)
    const candidates = result.candidates.filter(({ spotifyTrackId }) => {
      if (spotifyIds.has(spotifyTrackId)) return false
      spotifyIds.add(spotifyTrackId)
      return true
    })
    return candidates.length
      ? [
          {
            job,
            query: result.query,
            musicBrainzEvidence: result.musicBrainzEvidence,
            resultCount: result.candidates.length,
            peers: result.candidates,
            candidates,
          },
        ]
      : []
  })
}

export async function readSpotifySearchHistory(
  database: Pick<SearchReader, 'select'>,
  trackId: string,
  userId: string,
) {
  const [[job], searches] = await Promise.all([
    database
      .select(searchJobColumns)
      .from(scrapeJob)
      .where(trackSearchHistoryScope(trackId, userId))
      .orderBy(desc(scrapeJob.createdAt), desc(scrapeJob.id))
      .limit(1),
    savedSearchesWithCandidates(database, trackId, userId),
  ])
  return { job, searches }
}

export async function getSpotifyTrackSearch(trackId: string, userId: string) {
  const [{ job, searches }, interactiveResults] = await Promise.all([
    readSpotifySearchHistory(db, trackId, userId),
    interactiveSearchHistory(trackId, userId),
  ])
  const observations = searches.length
    ? await db
        .select({
          jobId: catalogObservation.jobId,
          position: catalogObservation.position,
          id: mediaItem.id,
          inLibrary: mediaItem.inLibrary,
        })
        .from(catalogObservation)
        .innerJoin(mediaItem, eq(mediaItem.id, catalogObservation.mediaItemId))
        .where(
          and(
            eq(catalogObservation.operation, 'spotify-match'),
            eq(mediaItem.mediaType, 'track'),
            inArray(
              catalogObservation.jobId,
              searches.map(({ job }) => job.id),
            ),
          ),
        )
    : []
  const byPosition = new Map(
    observations.map((item) => [
      JSON.stringify([item.jobId, item.position]),
      item,
    ]),
  )
  const [saved, ...earlier] = searches.map((search) => ({
    job: { ...summarizeSearch(search.job), resultCount: search.resultCount },
    query: search.query,
    musicBrainzEvidence: search.musicBrainzEvidence,
    candidates: search.candidates.map((candidate) => {
      const position =
        candidate.catalogPosition ?? search.peers.indexOf(candidate) + 1
      const observed = byPosition.get(JSON.stringify([search.job.id, position]))
      return observed
        ? {
            ...candidate,
            catalogMediaItemId: observed.id,
            inLibrary: observed.inLibrary,
          }
        : candidate
    }),
  }))
  const latestJobMusicBrainzEvidence =
    job?.status === 'succeeded'
      ? job.id === saved?.job.jobId
        ? saved.musicBrainzEvidence
        : (await storedSearch(db, job.id))?.musicBrainzEvidence
      : undefined
  let query = saved?.query ?? job?.options.query ?? interactiveResults[0]?.query
  if (query === undefined || query === null) {
    const target = await trackSearchTarget(db, trackId)
    if (!target)
      throw new ServerError({
        statusCode: 404,
        message: 'Library track not found.',
      })
    query = target.query
  }
  return SpotifyTrackSearchSchema.parse({
    job: job ? summarizeSearch(job) : null,
    resultJob: saved?.job ?? null,
    query,
    musicBrainzEvidence: saved?.musicBrainzEvidence,
    ...(latestJobMusicBrainzEvidence ? { latestJobMusicBrainzEvidence } : {}),
    candidates: saved?.candidates ?? [],
    earlierResults: earlier,
    interactiveResults,
  })
}

async function savedSearchTargetMatches(
  database: Pick<SearchReader, 'select'>,
  trackId: string,
  options: SearchJob['options'],
) {
  const saved = SearchOptionsSchema.safeParse(options)
  if (!saved.success) return false
  const target = await trackSearchTarget(database, trackId)
  return (
    target !== undefined &&
    albumNameKey(target.trackTitle) === albumNameKey(saved.data.trackTitle) &&
    (saved.data.trackArtists
      ? sameSpotifySearchArtists(target.trackArtists, saved.data.trackArtists)
      : albumNameKey(target.query) === albumNameKey(saved.data.query))
  )
}

/** Re-check the latest saved result and the current subject within the library write lock. */
export async function readSpotifyTrackSearchForAutomaticMatch(
  database: Transaction,
  {
    trackId,
    jobId,
    userId,
  }: { trackId: string; jobId: string; userId: string | null },
) {
  const [job] = await latestTrackSearchJobs(database, [trackId], undefined)
  if (
    !job ||
    job.id !== jobId ||
    job.status !== 'succeeded' ||
    job.requestedByUserId !== userId ||
    !userId ||
    job.options.reviewOnly === true ||
    job.options.acceptedTrackId !== undefined ||
    job.options.acceptedSpotifyTrackId !== undefined
  )
    return null
  if (
    !savedSearchScopeMatches(job) ||
    !(await savedSearchTargetMatches(database, trackId, job.options))
  )
    return null
  const result = await storedSearch(database, jobId)
  if (
    !result ||
    result.query !== job.options.query ||
    result.candidates.length !== job.options.resultCount
  )
    return null
  if (result.musicBrainzEvidence?.status === 'confirmed') {
    const evidence = await readKeyEvidence(database, trackId)
    if (!evidence || checksumJson(evidence) !== result.lookupKeyChecksum)
      return null
    return result.candidates.filter(
      (candidate) =>
        !evidence.rejected.includes(candidate.spotifyTrackId) &&
        !hasRejectedIsrc(candidate.isrc, evidence.rejectedIsrcs),
    )
  }
  return result.candidates
}

/** The caller holds the library track write lock throughout acceptance. */
export async function readSpotifyTrackSearchCandidate(
  database: Transaction,
  {
    trackId,
    jobId,
    spotifyTrackId,
    userId,
  }: { trackId: string; jobId: string; spotifyTrackId: string; userId: string },
) {
  const searches = await savedSearchesWithCandidates(database, trackId, userId)
  const saved = searches.find((search) => search.job.id === jobId)
  if (!saved)
    throw new ServerError({
      statusCode: 409,
      message: 'The Spotify search has changed. Review the latest results.',
    })
  const candidate = saved.candidates.find(
    (item) => item.spotifyTrackId === spotifyTrackId,
  )
  if (!candidate)
    throw new ServerError({
      statusCode: 404,
      message: 'Spotify candidate was not found in the stored search.',
    })
  const [newer] = await database
    .select({ status: scrapeJob.status, options: scrapeJob.options })
    .from(scrapeJob)
    .where(
      and(
        trackSearchHistoryScope(trackId),
        sql`(${scrapeJob.createdAt}, ${scrapeJob.id}) >
          (select created_at, id from scrape_job where id = ${jobId})`,
        or(
          requesterIs(userId),
          inArray(scrapeJob.status, ['queued', 'running']),
          sql`${scrapeJob.options} ?| array['acceptedTrackId', 'acceptedSpotifyTrackId']`,
        ),
      ),
    )
    .orderBy(
      sql`(${scrapeJob.status} in ('queued', 'running') or
        ${scrapeJob.options} ?| array['acceptedTrackId', 'acceptedSpotifyTrackId']) desc`,
      desc(scrapeJob.createdAt),
      desc(scrapeJob.id),
    )
    .limit(1)
  if (
    newer?.status === 'queued' ||
    newer?.status === 'running' ||
    newer?.options.acceptedTrackId !== undefined ||
    newer?.options.acceptedSpotifyTrackId !== undefined
  )
    throw new ServerError({
      statusCode: 409,
      message: 'The Spotify search has changed. Review the latest results.',
    })
  if (newer && saved.job.options.acceptedTrackId === undefined) {
    if (
      !(await savedSearchTargetMatches(database, trackId, {
        ...saved.job.options,
        query: saved.query,
      }))
    )
      throw new ServerError({
        statusCode: 409,
        message: 'The library recording has changed. Review the current track.',
      })
    const [manual] = await database
      .select({ id: lastfmTrackSource.trackMediaItemId })
      .from(lastfmTrackSource)
      .where(
        and(
          eq(lastfmTrackSource.trackMediaItemId, trackId),
          eq(lastfmTrackSource.manuallyMatched, true),
        ),
      )
      .limit(1)
    if (manual)
      throw new ServerError({
        statusCode: 409,
        message: 'This recording has a manual match. Review its Sources.',
      })
  }
  return candidate
}
