import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash, randomUUID } from 'node:crypto'
import { DrizzleQueryError } from 'drizzle-orm'
import type { Logger } from 'drizzle-orm/logger'
import { ZodError } from 'zod'
import {
  albumBrowseFields,
  filmBrowseFields,
  LIBRARY_PLAYLIST_FILTER_FIELD,
  PLAYLIST_FOLDER_FILTER_FIELD,
  trackBrowseFields,
} from '@repo/schemas/browse'
import type { BrowserBrowseTiming } from '@repo/schemas/performance'
import {
  SONOS_PAGE_HEADER,
  SONOS_REASON_HEADER,
  SonosPageHeaderSchema,
  SonosStateReasonSchema,
  type SonosStateReason,
} from '@repo/schemas/sonos'
import { env } from '@/env'
import { ServerError } from '@/lib/error'
import type { DeviceFeedInterruption } from '@/services/device-feed'
import { ProviderResponseStorageError } from '@/lib/provider-response-history'
import type { SonosRateLimit } from '@/lib/sonos-rate-limit'
import type { CatalogLockBlocker } from '@/services/catalog-write-diagnostics'

interface RequestLogDetails {
  requestId: string
  route: string
  page?: string
  visibility?: 'visible' | 'hidden'
  playbackRole?: 'driver' | 'follower'
  stateReason?: SonosStateReason
}

type RequestPhase =
  | 'accessCheck'
  | 'deviceChanges'
  | 'catalogWriteLock'
  | 'catalogLookupLock'
  | 'catalogAlbumRead'
  | 'ids'
  | 'hydrate'
  | 'trackDetailHydrate'
  | 'trackDetailListening'
  | 'trackDetailNames'
  | 'trackDetailAlternate'
  | 'count'
  | 'facets'
  | 'facetRead'
  | 'facetBuild'
  | 'facetLive'
  | 'facetTitleOverlay'

export interface ListeningRuleProfile {
  count: 'one' | 'multiple'
  match: 'all' | 'any'
  period: 'all' | 'dates' | 'rolling' | 'mixed'
  threshold:
    | 'present'
    | 'absent'
    | 'presentAndAbsent'
    | 'count'
    | 'presenceAndCount'
}

interface RequestBrowseProfile {
  grouped: boolean
  depth: 'first' | 'near' | 'deep'
  listening: boolean
  listeningUse?: 'filter' | 'column' | 'both'
  listeningRules?: ListeningRuleProfile
  filtered: boolean
  searchTerms?: 'one' | 'multiple'
  creatorScoped?: boolean
  sort: 'added' | 'title' | 'plays' | 'other'
  sortField?: string
  ratingsDisplay?: 'native' | 'adjusted'
  filterFields?: string[]
  rangeFields?: string[]
  /** Where Tags filters and the Tags sort read tags: `auto` or `track,album`. */
  tagLevels?: string
  playSort?: 'scrobbles' | 'listeningScrobbles'
  recordingOrderLookup?: 'hit' | 'miss'
}

interface PhaseMetrics {
  durationMs: number
  drizzleStatementCount: number
}

/** Device feed rows that could not be rendered, by entity: no IDs or content. */
type DeviceRenderFailures = Partial<Record<string, number>>

interface RequestLogContext {
  details: RequestLogDetails
  drizzleStatementCount: number
  phases: Partial<Record<RequestPhase, PhaseMetrics>>
  browse?: RequestBrowseProfile
  catalogFailure?: CatalogFailure
  catalogLockSample?: { error: unknown; blocker: CatalogLockBlocker }
  localWorkerPollFailure?: LocalWorkerPollFailure
  localWorkerPollRecovery?: LocalWorkerPollRecovery
  recordingOrderRefreshDue?: boolean
  deviceFeedRefreshDue?: boolean
}

type CatalogFailure =
  | 'lock-timeout'
  | 'query-cancelled'
  | 'transaction-conflict'
  | 'database'
  | 'provider-evidence'
  | 'data-validation'
  | 'other'

interface LocalWorkerPollFailure {
  phase: 'body' | 'wake' | 'policy' | 'wait' | 'take'
  kind:
    | 'code-update-reset'
    | 'storage-timeout-reset'
    | 'overloaded'
    | 'retryable'
    | 'remote'
    | 'other'
}

type LocalWorkerPollRecovery = Extract<
  LocalWorkerPollFailure['kind'],
  'code-update-reset' | 'retryable'
>

interface SonosDispatch {
  attemptId: string
  operation: string
  method: string
}

interface SpotifyRequestKind {
  operation: 'token' | 'search' | 'tracks' | 'albums' | 'other'
  items?: number
}

/** Only fixed labels and counts leave the gate, never the URL or its values. */
export function spotifyRequestKind(input: string | URL): SpotifyRequestKind {
  const url = URL.parse(String(input))
  if (
    url?.origin === 'https://accounts.spotify.com' &&
    url.pathname === '/api/token'
  )
    return { operation: 'token' }
  if (url?.origin === 'https://api.spotify.com') {
    if (url.pathname === '/v1/search') return { operation: 'search' }
    if (url.pathname === '/v1/tracks' || url.pathname === '/v1/albums')
      return {
        operation: url.pathname === '/v1/tracks' ? 'tracks' : 'albums',
        items: url.searchParams.get('ids')?.split(',').length ?? 0,
      }
  }
  return { operation: 'other' }
}

type RequestEvent =
  | ({ event: 'browser.browse' } & BrowserBrowseTiming)
  | {
      event: 'job.activity'
      outcome: 'stage' | 'failed'
      stage: string
      previousStage?: string
      previousDurationMs?: number
    }
  | { event: 'database.probe'; outcome: 'ok' | 'failed'; durationMs: number }
  | {
      event:
        | 'database.facet-maintenance'
        | 'database.album-facet-maintenance'
        | 'database.film-facet-maintenance'
        | 'database.recording-order-maintenance'
        | 'database.duplicate-maintenance'
        | 'database.device-feed-maintenance'
        | 'database.device-feed-on-demand'
        | 'database.browse-search-maintenance'
        | 'database.resource-search-maintenance'
        | 'database.musicbrainz-id-pass-maintenance'
      source?: 'scheduled' | 'browse'
      outcome: 'published' | 'skipped' | 'deferred' | 'failed'
      durationMs: number
      renderFailures?: DeviceRenderFailures
      // Device feed maintenance counters and its bounded interruption reason.
      marksRead?: number
      idsSwept?: number
      rowsRendered?: number
      rowsWritten?: number
      stoppedAtCeiling?: boolean
      interruption?: DeviceFeedInterruption
    }
  | ({ event: 'api.request'; method: string; status: number } & PhaseMetrics & {
        phases?: RequestLogContext['phases']
        browse?: RequestBrowseProfile
        catalogFailure?: CatalogFailure
        localWorkerPollFailure?: LocalWorkerPollFailure
        localWorkerPollRecovery?: LocalWorkerPollRecovery
      })
  | (SpotifyRequestKind & {
      event: 'spotify.request'
      startedAtMs: number
      gateWaitMs: number
      spacingMs: number
      status: number | null
      limit?: 'burst' | 'quota'
      cooldownMs?: number
    })
  | (SonosDispatch & { event: 'sonos.dispatch' })
  | (SonosDispatch & {
      event: 'sonos.request'
      status: number | null
      durationMs: number
      outcome:
        | 'success'
        | 'http_error'
        | 'network_error'
        | 'timeout'
        | 'aborted'
      retryAfterMs?: number
    })
  | (SonosDispatch & {
      event: 'sonos.rate-limit'
      reason: SonosRateLimit['reason']
      retryAt: number | null
    })
  | {
      event: 'sonos.blocked'
      reason: 'cooldown' | 'access-denied'
      retryAt?: number
    }

const context = new AsyncLocalStorage<RequestLogContext>()
const phaseContext = new AsyncLocalStorage<{
  request: RequestLogContext
  drizzleStatementCount: number
}>()
const methods = new Set([
  'GET',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'HEAD',
  'OPTIONS',
])

const catalogRoutes = new Set([
  '/api/v1/catalog/:kind/:id/add',
  '/api/v1/catalog/spotify-album-reference',
  '/api/v1/playback/catalog',
])
const catalogLockRoutes = new Set([
  ...catalogRoutes,
  '/api/v1/library-changes/track-merges',
  '/api/v1/tracks/:id/merge',
  '/api/v1/tidal/similar/:kind/:id',
])

export function localWorkerPollFailureKind(
  error: unknown,
): LocalWorkerPollFailure['kind'] {
  if (error instanceof Error) {
    // Log only known Cloudflare categories. Error messages can contain private data.
    if ('overloaded' in error && error.overloaded === true) return 'overloaded'
    if (error.message === 'Durable Object reset because its code was updated.')
      return 'code-update-reset'
    if (
      error.message ===
      'Durable Object storage operation exceeded timeout which caused object to be reset.'
    )
      return 'storage-timeout-reset'
    if ('retryable' in error && error.retryable === true) return 'retryable'
    if ('remote' in error && error.remote === true) return 'remote'
  }
  return 'other'
}

export function recordLocalWorkerPollFailure(
  phase: LocalWorkerPollFailure['phase'],
  error: unknown,
) {
  const current = context.getStore()
  if (current)
    current.localWorkerPollFailure = {
      phase,
      kind: localWorkerPollFailureKind(error),
    }
}

export function recordLocalWorkerPollRecovery(kind: LocalWorkerPollRecovery) {
  const current = context.getStore()
  if (current) current.localWorkerPollRecovery = kind
}

export function recordCatalogRequestFailure(error: unknown) {
  const current = context.getStore()
  if (!current || !catalogRoutes.has(current.details.route)) return

  if (error instanceof ServerError && error.cause !== undefined)
    error = error.cause
  if (current.catalogLockSample?.error !== error)
    delete current.catalogLockSample
  let failure: CatalogFailure = 'other'
  if (error instanceof ProviderResponseStorageError)
    failure = 'provider-evidence'
  else if (error instanceof ZodError) failure = 'data-validation'
  else {
    const cause = error instanceof DrizzleQueryError ? error.cause : error
    const code =
      cause && typeof cause === 'object' && 'code' in cause ? cause.code : null
    if (code === '55P03') failure = 'lock-timeout'
    else if (code === '57014') failure = 'query-cancelled'
    else if (code === '40P01' || code === '40001')
      failure = 'transaction-conflict'
    else if (error instanceof DrizzleQueryError) failure = 'database'
  }
  current.catalogFailure = failure
}

export function measureCatalogWriteLock<T>(acquire: () => Promise<T>) {
  const current = context.getStore()
  return current && catalogLockRoutes.has(current.details.route)
    ? measureRequestPhase('catalogWriteLock', async () => acquire())
    : acquire()
}

export function recordsCatalogLockBlockers() {
  const current = context.getStore()
  return Boolean(current && catalogRoutes.has(current.details.route))
}

export function recordCatalogLockBlocker(
  error: unknown,
  blocker: CatalogLockBlocker,
) {
  const current = context.getStore()
  if (current) current.catalogLockSample = { error, blocker }
}

export function writeRequestLog(event: RequestEvent) {
  const record = {
    timestamp: new Date().toISOString(),
    ...(event.event === 'job.activity' ? {} : context.getStore()?.details),
    ...event,
  }
  // Workers indexes object fields. Node process logs use one JSON record per line.
  try {
    console.info(
      env.RUNTIME_KIND === 'cloudflare' ? record : JSON.stringify(record),
    )
  } catch {
    // Log delivery failures must not replace an API response or provider result.
  }
}

/** route is a registered handler pattern, never the requested URL. */
export function setRequestLogRoute(route: string, headers: Headers) {
  const current = context.getStore()?.details
  if (!current || current.route === route) return
  current.route = route
  delete current.page
  delete current.visibility
  delete current.stateReason
  if (
    !route.startsWith('/api/v1/sonos/') &&
    route !== '/api/v1/playback/session'
  )
    return
  const parsed = SonosPageHeaderSchema.safeParse(headers.get(SONOS_PAGE_HEADER))
  if (parsed.success) {
    const [id, visibility] = parsed.data
    current.page = createHash('sha256').update(id).digest('hex').slice(0, 16)
    current.visibility = visibility
  }
  if (route.endsWith('/state')) {
    const reason = SonosStateReasonSchema.safeParse(
      headers.get(SONOS_REASON_HEADER),
    )
    if (reason.success) current.stateReason = reason.data
  }
}

export function setPlaybackLogRole(role: 'driver' | 'follower') {
  const current = context.getStore()?.details
  if (current) current.playbackRole = role
}

// Plugin and caller-defined fields can contain installation-specific names.
const publicBrowseFields = new Set([
  ...[...albumBrowseFields, ...filmBrowseFields, ...trackBrowseFields].map(
    (field) => field.key,
  ),
  'listeningScrobbles',
  LIBRARY_PLAYLIST_FILTER_FIELD,
  PLAYLIST_FOLDER_FILTER_FIELD,
])

const ratingsSortFields = new Set([
  'score',
  'spread',
  'counted',
  'position',
  'furthest',
  'criticGap',
  'personalGap',
])

function logBrowseField(key: string) {
  return publicBrowseFields.has(key) ? key : 'other'
}

function logBrowseFields(fields?: string[]) {
  if (fields?.length) return [...new Set(fields.map(logBrowseField))].sort()
}

export function setRequestBrowseProfile({
  grouped,
  depth,
  listening,
  listeningUse,
  listeningRules,
  filtered,
  searchTerms,
  creatorScoped,
  sort,
  sortField,
  ratingsDisplay,
  filterFields,
  rangeFields,
  tagLevels,
  playSort,
}: RequestBrowseProfile) {
  const current = context.getStore()
  if (current)
    current.browse = {
      grouped,
      depth,
      listening,
      listeningUse,
      listeningRules:
        grouped && listeningRules
          ? {
              count: listeningRules.count,
              match: listeningRules.match,
              period: listeningRules.period,
              threshold: listeningRules.threshold,
            }
          : undefined,
      filtered,
      searchTerms,
      creatorScoped,
      sort,
      sortField:
        sortField &&
        (ratingsDisplay && ratingsSortFields.has(sortField)
          ? sortField
          : logBrowseField(sortField)),
      ratingsDisplay,
      filterFields: logBrowseFields(filterFields),
      rangeFields: logBrowseFields(rangeFields),
      tagLevels,
      playSort,
    }
}

export function recordRecordingOrderLookup(
  outcome: 'hit' | 'miss',
  canRefreshAfterBrowse = false,
) {
  const current = context.getStore()
  if (!current?.browse) return
  current.browse.recordingOrderLookup = outcome
  current.recordingOrderRefreshDue = outcome === 'miss' && canRefreshAfterBrowse
}

export function requestDeviceFeedRefresh() {
  const current = context.getStore()
  if (current) current.deviceFeedRefreshDue = true
}

/** Drizzle calls the hook at execution time, including for prepared statements. */
export const requestQueryLogger: Logger = {
  logQuery() {
    const current = context.getStore()
    if (!current) return
    current.drizzleStatementCount += 1
    const phase = phaseContext.getStore()
    if (phase?.request === current) phase.drizzleStatementCount += 1
  },
}

export function hasRequestPhase(phase: RequestPhase) {
  return context.getStore()?.phases[phase] !== undefined
}

export async function measureRequestPhase<T>(
  phase: RequestPhase,
  execute: () => Promise<T>,
): Promise<T> {
  const current = context.getStore()
  if (!current) return execute()

  const metrics = { request: current, drizzleStatementCount: 0 }
  const start = performance.now()
  try {
    return await phaseContext.run(metrics, execute)
  } finally {
    const previous = current.phases[phase]
    current.phases[phase] = {
      durationMs: (previous?.durationMs ?? 0) + (performance.now() - start),
      drizzleStatementCount:
        (previous?.drizzleStatementCount ?? 0) + metrics.drizzleStatementCount,
    }
  }
}

/** Owns one access record at the HTTP entry point, including early responses. */
export async function logApiRequest(
  request: Request,
  respond: () => Response | Promise<Response>,
  maintenance?: { recordingOrder?: () => void; deviceFeed?: () => void },
) {
  const current: RequestLogContext = {
    details: { requestId: randomUUID(), route: 'unmatched' },
    drizzleStatementCount: 0,
    phases: {},
  }
  const response = await context.run(current, async () => {
    const start = performance.now()
    let status = 500
    try {
      const response = await respond()
      status = response.status
      return response
    } finally {
      writeRequestLog({
        event: 'api.request',
        method: methods.has(request.method) ? request.method : 'OTHER',
        status,
        durationMs: performance.now() - start,
        drizzleStatementCount: current.drizzleStatementCount,
        ...(current.browse && { browse: current.browse }),
        ...(status >= 500 &&
          current.catalogFailure && { catalogFailure: current.catalogFailure }),
        ...(status === 503 &&
          current.catalogFailure === 'lock-timeout' &&
          current.catalogLockSample && {
            catalogLockBlocker: current.catalogLockSample.blocker,
          }),
        ...(status === 503 &&
          current.localWorkerPollFailure && {
            localWorkerPollFailure: current.localWorkerPollFailure,
          }),
        ...(status === 200 &&
          current.localWorkerPollRecovery && {
            localWorkerPollRecovery: current.localWorkerPollRecovery,
          }),
        ...(Object.keys(current.phases).length && {
          phases: { ...current.phases },
        }),
      })
    }
  })
  if (response.ok && request.method === 'GET') {
    const route = current.details.route
    try {
      if (current.deviceFeedRefreshDue && route === '/api/v1/device/changes')
        maintenance?.deviceFeed?.()
      if (
        current.recordingOrderRefreshDue &&
        (route === '/api/v1/tracks/browse-page' ||
          route === '/api/v1/tracks/browse-count')
      )
        maintenance?.recordingOrder?.()
    } catch {
      // A best-effort maintenance registration must not change the response.
    }
  }
  return response
}
