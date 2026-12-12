import { randomUUID } from 'node:crypto'
import { and, count, eq, gt, gte, lt, min, sql } from 'drizzle-orm'
import {
  PluginRequestTimeoutSchema,
  ProviderRequestError,
  ProviderItemAmbiguousError,
  ProviderItemNotFoundError,
  isProviderItemAmbiguousError,
  isProviderItemNotFoundError,
  sanitizeProviderResponseBody,
  type MediaProviderPlugin,
  type MediaPluginTestContext,
} from '@repo/media-plugin-sdk'
import { MAX_PROVIDER_RESPONSE_BYTES } from '@repo/schemas/provider-response-body'
import { db } from '@/lib/db'
import {
  PROVIDER_ERROR_BODY_BYTES,
  captureProviderResponseEvidence,
  type CapturedProviderBody,
} from '@/lib/job-diagnostics'
import {
  pairedProviderResponseCapture,
  ProviderResponseStorageError,
  responseFromRetryEvidence,
  type BeginProviderResponseCapture,
  type ProviderResponseCapture,
} from '@/lib/provider-response-history'
import {
  getProviderTransport,
  LOCAL_WORKER_DISPATCH_WINDOW_MS,
} from '@/services/provider-transport'
import {
  ProviderRequestBudgetSchema,
  ProviderQuotaHeadersSchema,
  type ProviderRequestBudget,
  type ProviderRequestDiagnostics,
} from '@repo/schemas/provider'
import { providerRequestState, providerRequestEvent } from '@/schemas/db'
import {
  FAILURE_COOLDOWN_MS,
  HOUR_MS,
  MAX_CONSECUTIVE_PROVIDER_FAILURES,
  hourlyBudget,
  retryAfterTime,
  responseQuota,
  rateLimitRetryAt,
  requestBudgetWindow,
  hasProviderQuotaError,
  fixedRequestWindow,
  unsignedHeaderInteger,
  SPOTIFY_QUOTA_ERROR,
  PROVIDER_RATE_LIMIT_ERROR,
  isSpotifyLimit,
  spotifyQuotaExceeded,
  requestSpacingMs,
} from '@/lib/request-policy'
import { writeRequestLog, spotifyRequestKind } from '@/lib/request-log'
import {
  sonosControlPath,
  sonosRateLimit,
  type SonosRateLimit,
} from '@/lib/sonos-rate-limit'
import { logSonosRateLimit } from '@/lib/sonos-request-log'
import {
  invalidateSpotifyClientToken,
  reuseSpotifyClientToken,
} from './spotify-client-token'
import {
  findRetryProviderResponse,
  hasJobRetryResponses,
  noteRetryDispatch,
  noteRetryReuse,
  usedOnlySavedResponses,
} from './job-retry-responses'

export function effectiveRequestBudget(
  rateLimit: MediaProviderPlugin['manifest']['rateLimit'],
  override: unknown,
) {
  if (
    rateLimit.configurableRequestBudget &&
    override !== null &&
    override !== undefined
  )
    return ProviderRequestBudgetSchema.parse(override)
  return rateLimit.requestBudget
}

// Query the durable event log, not the rolling-hour cache, so mode changes
// and process restarts never reset daily usage. Called under the reservation lock.
async function budgetUsage(
  client: Pick<typeof db, 'select'>,
  provider: string,
  budget: ProviderRequestBudget,
  now: number,
) {
  const window = requestBudgetWindow(budget.period, now)
  const [usage] = await client
    .select({ used: count(), oldest: min(providerRequestEvent.requestedAt) })
    .from(providerRequestEvent)
    .where(
      and(
        eq(providerRequestEvent.provider, provider),
        budget.period !== 'hour'
          ? gte(providerRequestEvent.requestedAt, new Date(window.from))
          : gt(providerRequestEvent.requestedAt, new Date(window.from)),
        lt(providerRequestEvent.requestedAt, new Date(now + 1)),
      ),
    )
  const resetsAt =
    budget.period === 'hour' && usage?.oldest
      ? new Date(usage.oldest).getTime() + HOUR_MS
      : window.resetsAt
  return {
    budget,
    used: usage?.used ?? 0,
    resetsAt: new Date(resetsAt).toISOString(),
  }
}

export async function getProviderBudgetStatus(
  provider: string,
  rateLimit: MediaProviderPlugin['manifest']['rateLimit'],
) {
  if (!rateLimit.requestBudget && !rateLimit.configurableRequestBudget)
    return undefined
  const [state] = await db
    .select()
    .from(providerRequestState)
    .where(eq(providerRequestState.provider, provider))
  const budget = effectiveRequestBudget(rateLimit, state?.requestBudgetOverride)
  return budget ? budgetUsage(db, provider, budget, Date.now()) : undefined
}

type ReadyReservation = {
  kind: 'ready'
  spacingMs: number
  token: string
  reservedAt: number
  dispatchBefore: number
}
type Reservation =
  | ReadyReservation
  | { kind: 'wait'; ms: number }
  | {
      kind: 'blocked'
      until: number | null
      reason: string
      source: 'local-cooldown' | 'local-budget' | 'local-access-halt'
    }
const delay = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms))
const LEASE_GRACE_MS = 5000
const DISPATCH_WINDOW_MS = 4000
const LOCAL_WORKER_LEASE_GRACE_MS = 1000
const RequestTimeoutSchema = PluginRequestTimeoutSchema.default(15000)
const TRANSIENT_MAX_ATTEMPTS = 3
const TRANSIENT_RETRY_WINDOW_MS = 60000
const ERROR_BODY_CAPTURE_TIMEOUT_MS = 1000

type TransientDisposition = 'retry' | 'backoff' | 'cooldown'

interface TransientFailure {
  retryAt: number
  retryBefore: number
  disposition: TransientDisposition
}

interface ProviderRequestRetry {
  error: ProviderRequestError
  attempt: number
  retryAt: number
}

interface PendingProviderRetry {
  error: ProviderRequestError
  retryAt: number
  retryBefore: number
}

type ProviderFetch = (url: string | URL, init: RequestInit) => Promise<Response>
const fetchProvider: ProviderFetch = (url, init) => fetch(url, init)

function responseDiagnostics(
  response: Response,
  receivedAt: number,
  quotaError: boolean,
): ProviderRequestDiagnostics {
  const quotaHeaders = ProviderQuotaHeadersSchema.parse(
    Object.fromEntries(
      ProviderQuotaHeadersSchema.keyof().options.flatMap((name) => {
        const value = unsignedHeaderInteger(response.headers.get(name))
        return value === null ? [] : [[name, value]]
      }),
    ),
  )
  const retryAfter = response.headers.get('retry-after')?.trim()
  const seconds = unsignedHeaderInteger(retryAfter ?? null)
  const at =
    retryAfter &&
    retryAfter.length <= 128 &&
    /^[A-Za-z]{3}, \d{2} [A-Za-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(
      retryAfter,
    )
      ? Date.parse(retryAfter)
      : NaN
  return {
    source: 'provider-response',
    httpStatus: response.status,
    responseReceivedAt: new Date(receivedAt).toISOString(),
    quotaError,
    ...(seconds !== null
      ? { retryAfter: { seconds } }
      : Number.isFinite(at)
        ? { retryAfter: { at: new Date(at).toISOString() } }
        : {}),
    ...(Object.keys(quotaHeaders).length ? { quotaHeaders } : {}),
  }
}

async function readBoundedBody(
  response: Response,
  limit = 10 * 1024 * 1024,
): Promise<string> {
  if (Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel()
    throw new Error('Response exceeds size limit')
  }
  if (!response.body) return ''
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let bytes = 0
  try {
    let chunk = await reader.read()
    while (!chunk.done) {
      bytes += chunk.value.byteLength
      if (bytes > limit) {
        await reader.cancel()
        throw new Error('Response exceeds size limit')
      }
      chunks.push(chunk.value)
      chunk = await reader.read()
    }
    return Buffer.concat(chunks).toString('utf8')
  } finally {
    reader.releaseLock()
  }
}

function responseContentType(response: Response): string | null {
  const type = response.headers.get('content-type')?.split(';', 1)[0]?.trim()
  return type &&
    /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,63}$/i.test(
      type,
    )
    ? type.toLowerCase()
    : null
}

function capturedErrorText(
  text: string,
  relayed: boolean,
  maxBytes = PROVIDER_ERROR_BODY_BYTES,
): CapturedProviderBody {
  if (!text)
    return relayed
      ? { state: 'unavailable', reason: 'local-response' }
      : { state: 'empty' }
  if (Buffer.byteLength(text) > maxBytes)
    return { state: 'unavailable', reason: 'byte-limit' }
  return { state: 'captured', text, relayed }
}

async function readErrorBody(
  response: Response,
  signal: AbortSignal,
  relayed: boolean,
  contentType: string | null,
  maxBytes = PROVIDER_ERROR_BODY_BYTES,
): Promise<CapturedProviderBody> {
  if (!response.body) return capturedErrorText('', relayed)
  if (response.body.locked)
    return { state: 'unavailable', reason: 'read-failed' }
  if (Number(response.headers.get('content-length')) > maxBytes) {
    void response.body.cancel().catch(() => undefined)
    return { state: 'unavailable', reason: 'byte-limit' }
  }
  if (
    contentType &&
    !contentType.startsWith('text/') &&
    !/(?:\/|\+)(?:json|xml)$/.test(contentType)
  ) {
    void response.body.cancel().catch(() => undefined)
    return { state: 'unavailable', reason: 'unsupported-format' }
  }
  const reader = response.body.getReader()
  const cancel = () => {
    void reader.cancel().catch(() => undefined)
  }
  signal.addEventListener('abort', cancel, { once: true })
  let complete = false
  try {
    const chunks: Uint8Array[] = []
    let bytes = 0
    for (;;) {
      signal.throwIfAborted()
      const chunk = await reader.read()
      signal.throwIfAborted()
      if (chunk.done) {
        complete = true
        break
      }
      bytes += chunk.value.byteLength
      if (bytes > maxBytes)
        return { state: 'unavailable', reason: 'byte-limit' }
      chunks.push(chunk.value)
    }
    return capturedErrorText(
      new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
        Buffer.concat(chunks),
      ),
      relayed,
      maxBytes,
    )
  } catch {
    return { state: 'unavailable', reason: 'read-failed' }
  } finally {
    signal.removeEventListener('abort', cancel)
    if (!complete) cancel()
    reader.releaseLock()
  }
}

async function reserve(
  plugin: MediaProviderPlugin,
  method: string,
  timeoutMs: number,
  localWorker = false,
): Promise<Reservation> {
  return db.transaction(async (tx) => {
    const provider = plugin.manifest.id
    await tx
      .insert(providerRequestState)
      .values({ provider })
      .onConflictDoNothing()
    const [state] = await tx
      .select()
      .from(providerRequestState)
      .where(eq(providerRequestState.provider, provider))
      .for('update')
    if (!state) throw new Error('Missing provider request state')
    if (
      localWorker &&
      (plugin.manifest.rateLimit.concurrentRequests ||
        plugin.manifest.rateLimit.fixedWindow ||
        (effectiveRequestBudget(
          plugin.manifest.rateLimit,
          state.requestBudgetOverride,
        )?.period ?? 'hour') !== 'hour')
    )
      throw new ProviderRequestError(
        'Local workers currently require serial, rolling-hour provider limits',
        'request-failed',
        null,
        true,
      )
    const now = Date.now()
    if (state.halted)
      return {
        kind: 'blocked',
        source: 'local-access-halt',
        until: null,
        reason:
          'Provider access was denied. Requests are halted; check access before explicitly updating credentials.',
      }
    if (state.cooldownUntil && state.cooldownUntil.getTime() > now)
      return {
        kind: 'blocked',
        source: 'local-cooldown',
        until: state.cooldownUntil.getTime(),
        reason: cooldownReason(provider, state.lastError),
      }
    const requestClass = method.toUpperCase() === 'GET' ? 'read' : 'write'
    const fixedWindow = plugin.manifest.rateLimit.fixedWindow
    if (fixedWindow) {
      const window = fixedRequestWindow(fixedWindow.durationMs, now)
      const [usage] = await tx
        .select({ used: count() })
        .from(providerRequestEvent)
        .where(
          and(
            eq(providerRequestEvent.provider, provider),
            eq(providerRequestEvent.requestClass, requestClass),
            gte(providerRequestEvent.requestedAt, new Date(window.from)),
            lt(providerRequestEvent.requestedAt, new Date(window.resetsAt)),
          ),
        )
      const limit =
        requestClass === 'read' ? fixedWindow.reads : fixedWindow.writes
      if ((usage?.used ?? 0) >= limit)
        return {
          kind: 'blocked',
          source: 'local-budget',
          until: window.resetsAt,
          reason: `Fixed-window ${requestClass} request budget exhausted`,
        }
    }
    const requestBudget = effectiveRequestBudget(
      plugin.manifest.rateLimit,
      state.requestBudgetOverride,
    )
    if (requestBudget) {
      const usage = await budgetUsage(tx, provider, requestBudget, now)
      if (usage.used >= requestBudget.limit)
        return {
          kind: 'blocked',
          source: 'local-budget',
          until: Date.parse(usage.resetsAt),
          reason:
            requestBudget.period === 'month'
              ? 'Monthly request budget exhausted (resets on the 1st, UTC)'
              : requestBudget.period === 'day'
                ? 'Daily request budget exhausted (resets at midnight UTC)'
                : 'Hourly request budget exhausted',
        }
    }
    const hardHourlyLimit = plugin.manifest.rateLimit.maxRequestsPerHour
    const budget =
      hardHourlyLimit === undefined
        ? null
        : hourlyBudget(state.requests, now, hardHourlyLimit)
    if (budget && budget.retryAt !== null) {
      await tx
        .update(providerRequestState)
        .set({
          cooldownUntil: new Date(budget.retryAt),
          lastError: 'Hourly request budget exhausted',
          updatedAt: new Date(),
        })
        .where(eq(providerRequestState.provider, provider))
      return {
        kind: 'blocked',
        source: 'local-budget',
        until: budget.retryAt,
        reason: 'Hourly request budget exhausted',
      }
    }
    if (state.leaseUntil && state.leaseUntil.getTime() > now)
      return {
        kind: 'wait',
        ms: Math.min(
          plugin.manifest.rateLimit.concurrentRequests ? 10 : 500,
          state.leaseUntil.getTime() - now,
        ),
      }
    const spacingMs = requestSpacingMs(
      provider,
      plugin.manifest.rateLimit.minTimeMs,
      state.cooldownUntil,
      now,
    )
    // An expired dispatch lock may belong to a process that sent its request
    // but never persisted the start time. Do not reclaim it with stale spacing.
    const abandonedSpacing = state.leaseId
      ? (state.leaseUntil?.getTime() ?? 0) + spacingMs - now
      : 0
    if (abandonedSpacing > 0)
      return { kind: 'wait', ms: Math.min(abandonedSpacing, 1000) }
    const leases = state.requestLeases.filter((lease) => lease.expiresAt > now)
    const concurrency = plugin.manifest.rateLimit.concurrentRequests
      ? plugin.manifest.rateLimit.maxConcurrent
      : 1
    if (leases.length >= concurrency) return { kind: 'wait', ms: 50 }
    const wait = (state.nextAllowedAt?.getTime() ?? 0) - now
    if (wait > 0) return { kind: 'wait', ms: Math.min(wait, 1000) }
    const token = randomUUID()
    const dispatchBefore = Math.min(
      now +
        (localWorker ? LOCAL_WORKER_DISPATCH_WINDOW_MS : DISPATCH_WINDOW_MS),
      fixedWindow
        ? fixedRequestWindow(fixedWindow.durationMs, now).resetsAt
        : Infinity,
      requestBudget && requestBudget.period !== 'hour'
        ? requestBudgetWindow(requestBudget.period, now).resetsAt
        : Infinity,
    )
    // The worker may send at the end of the dispatch window. Keep the lease
    // through its full response deadline and allow for abort delivery.
    const expiresAt =
      timeoutMs +
      (localWorker
        ? dispatchBefore + LOCAL_WORKER_LEASE_GRACE_MS
        : now + LEASE_GRACE_MS)
    await tx
      .insert(providerRequestEvent)
      .values({ id: token, provider, requestedAt: new Date(now), requestClass })
    // Paced from reservations, a concurrent provider takes no dispatch lock:
    // the next reservation waits on nextAllowedAt alone.
    const paced = pacedFromReservation(plugin)
    await tx
      .update(providerRequestState)
      .set({
        // Configurable budgets use the event log. Only hard hourly limits
        // need the rolling cache on the provider state row.
        requests: budget ? [...budget.recent, now] : [],
        nextAllowedAt: new Date(now + spacingMs),
        // Concurrent providers also hold this lock until actual dispatch pacing
        // is durable; their in-flight slots remain in requestLeases afterwards.
        leaseId: paced ? null : token,
        leaseUntil: paced ? null : new Date(expiresAt),
        requestLeases: plugin.manifest.rateLimit.concurrentRequests
          ? [...leases, { id: token, expiresAt }]
          : leases,
        updatedAt: new Date(),
      })
      .where(eq(providerRequestState.provider, provider))
    return { kind: 'ready', token, reservedAt: now, dispatchBefore, spacingMs }
  })
}

/**
 * Other requests held the provider's slots for longer than the caller could
 * wait. Nothing was sent, so it is not recorded as a provider failure.
 */
function slotWaitExpired(plugin: MediaProviderPlugin, waitMs: number) {
  const retryAt =
    Date.now() + Math.max(waitMs, plugin.manifest.rateLimit.minTimeMs)
  return new ProviderRequestError(
    `${plugin.manifest.displayName} is busy with other requests`,
    'cooldown',
    retryAt,
    true,
    { diagnostics: { source: 'local-cooldown' } },
  )
}

function expiredReservation() {
  return new ProviderRequestError(
    'Provider request reservation expired before dispatch',
    'request-failed',
    null,
    true,
  )
}

function cooldownReason(provider: string, lastError: string | null) {
  return provider === 'spotify' && lastError === SPOTIFY_QUOTA_ERROR
    ? SPOTIFY_QUOTA_ERROR
    : 'Provider cooldown is active'
}

function cooldownDiagnostics(reason: string): ProviderRequestDiagnostics {
  return reason === SPOTIFY_QUOTA_ERROR
    ? { source: 'local-cooldown', spotifyLimit: 'quota' }
    : { source: 'local-cooldown' }
}

/** The provider's request state; throws while access is halted or cooling down. */
async function openProviderState(provider: string) {
  const [state] = await db
    .select()
    .from(providerRequestState)
    .where(eq(providerRequestState.provider, provider))
  if (state?.halted)
    throw new ProviderRequestError(
      'Provider access is halted',
      'access-denied',
      null,
      true,
      { diagnostics: { source: 'local-access-halt' } },
    )
  if (state?.cooldownUntil && state.cooldownUntil.getTime() > Date.now()) {
    const reason = cooldownReason(provider, state.lastError)
    throw new ProviderRequestError(
      `${reason}. Retry after ${state.cooldownUntil.toISOString()}.`,
      'cooldown',
      state.cooldownUntil.getTime(),
      true,
      { diagnostics: cooldownDiagnostics(reason) },
    )
  }
  return state
}

/** Whether the provider's requests are paced from their reservations. */
const pacedFromReservation = (plugin: MediaProviderPlugin) =>
  plugin.manifest.rateLimit.concurrentRequests === true &&
  plugin.manifest.rateLimit.paceFromReservation === true

async function checkDispatch(
  plugin: MediaProviderPlugin,
  reservation: ReadyReservation,
) {
  const state = await openProviderState(plugin.manifest.id)
  const held = pacedFromReservation(plugin)
    ? state?.requestLeases.some((lease) => lease.id === reservation.token)
    : state?.leaseId === reservation.token
  if (!held) throw expiredReservation()
}

async function recordDispatch(
  plugin: MediaProviderPlugin,
  reservation: ReadyReservation,
  startedAt: number,
) {
  // Paced from its reservation, a request only records when it started; the
  // provider's state, and so other jobs' reservations, are not held up.
  if (pacedFromReservation(plugin)) {
    await db
      .update(providerRequestEvent)
      .set({ requestedAt: new Date(startedAt) })
      .where(eq(providerRequestEvent.id, reservation.token))
    return
  }
  await db.transaction(async (tx) => {
    const [state] = await tx
      .select()
      .from(providerRequestState)
      .where(eq(providerRequestState.provider, plugin.manifest.id))
      .for('update')
    if (!state || state.leaseId !== reservation.token)
      throw new Error('Provider dispatch lease lost')
    // Move, never refund, the reservation so rolling budgets cannot age out
    // earlier than the actual request. The dispatch lock excludes new reserves.
    const requestIndex = state.requests.lastIndexOf(reservation.reservedAt)
    await tx
      .update(providerRequestEvent)
      .set({ requestedAt: new Date(startedAt) })
      .where(eq(providerRequestEvent.id, reservation.token))
    await tx
      .update(providerRequestState)
      .set({
        requests: state.requests.map((time, index) =>
          index === requestIndex ? Math.max(time, startedAt) : time,
        ),
        nextAllowedAt: new Date(
          Math.max(
            state.nextAllowedAt?.getTime() ?? 0,
            startedAt + reservation.spacingMs,
          ),
        ),
        ...(plugin.manifest.rateLimit.concurrentRequests
          ? { leaseId: null, leaseUntil: null }
          : {}),
        updatedAt: new Date(),
      })
      .where(eq(providerRequestState.provider, plugin.manifest.id))
  })
}

export async function recordProviderFailure(
  plugin: MediaProviderPlugin,
  error: unknown,
  transient?: TransientDisposition,
  sonosLimit?: SonosRateLimit,
) {
  const recorded = await recordFailure(plugin, error, transient, sonosLimit)
  return recorded?.cooldownUntil
}

/**
 * Records a failure. `ownCooldownUntil` is the cooldown this failure itself
 * set: null when it adds none or an existing cooldown lasts as long or longer.
 */
async function recordFailure(
  plugin: MediaProviderPlugin,
  error: unknown,
  transient?: TransientDisposition,
  sonosLimit?: SonosRateLimit,
) {
  if (
    isProviderItemNotFoundError(error) ||
    (plugin.manifest.id === 'soundcharts' &&
      isProviderItemAmbiguousError(error))
  )
    return
  if (error instanceof ProviderRequestError && error.recorded && !transient)
    return
  const provider = plugin.manifest.id
  if (usedOnlySavedResponses(provider)) return
  return db.transaction(async (tx) => {
    await tx
      .insert(providerRequestState)
      .values({ provider })
      .onConflictDoNothing()
    const [state] = await tx
      .select()
      .from(providerRequestState)
      .where(eq(providerRequestState.provider, provider))
      .for('update')
    if (!state) return
    const count = state.failureCount + (transient === 'retry' ? 0 : 1)
    const failureCooldown =
      plugin.manifest.rateLimit.failureCooldownMs ?? FAILURE_COOLDOWN_MS
    const now = Date.now()
    const retryAt =
      sonosLimit?.retryAt(now, count) ??
      (error instanceof ProviderRequestError ? (error.retryAt ?? 0) : 0)
    const delaysNextRequest = transient
      ? transient !== 'cooldown'
      : failureCooldown === 0 &&
        error instanceof ProviderRequestError &&
        error.code === 'request-failed'
    const requestBackoff = delaysNextRequest ? retryAt : 0
    const requested = requestBackoff ? 0 : retryAt
    const scheduledRateLimit =
      sonosLimit !== undefined ||
      (plugin.manifest.rateLimit.retryAfterIsAuthoritative &&
        error instanceof ProviderRequestError &&
        error.code === 'rate-limit')
    const existing = state.cooldownUntil?.getTime() ?? 0
    const own = Math.max(
      requested,
      transient !== 'retry' &&
        count >= MAX_CONSECUTIVE_PROVIDER_FAILURES &&
        failureCooldown > 0 &&
        !scheduledRateLimit
        ? now + failureCooldown
        : 0,
    )
    const until = Math.max(existing, own)
    const cooldownUntil = until > now ? new Date(until) : null
    await tx
      .update(providerRequestState)
      .set({
        failureCount: count,
        halted:
          state.halted ||
          (error instanceof ProviderRequestError &&
            error.code === 'access-denied'),
        // Spotify uses the last deadline for recovery spacing even if the
        // next request times out. Report only an active hold to the caller.
        cooldownUntil:
          cooldownUntil ??
          (provider === 'spotify' ? state.cooldownUntil : null),
        ...(requestBackoff
          ? {
              nextAllowedAt: new Date(
                Math.max(state.nextAllowedAt?.getTime() ?? 0, requestBackoff),
              ),
            }
          : {}),
        lastError:
          existing > now && isSpotifyLimit(provider, state.lastError)
            ? state.lastError
            : error instanceof ProviderRequestError
              ? error.message
              : 'Provider execution failed',
        updatedAt: new Date(),
      })
      .where(eq(providerRequestState.provider, provider))
    return {
      cooldownUntil: cooldownUntil?.getTime() ?? null,
      ownCooldownUntil: own > existing && own > now ? own : null,
    }
  })
}

/** The cooldown a failure's recording sets itself; a failed recording sets none. */
function ownCooldown(recording: ReturnType<typeof recordFailure>) {
  return recording.then(
    (recorded) => recorded?.ownCooldownUntil ?? null,
    () => null,
  )
}

export async function recordProviderSuccess(provider: string) {
  if (usedOnlySavedResponses(provider)) return
  await db.transaction(async (tx) => {
    const [state] = await tx
      .select()
      .from(providerRequestState)
      .where(eq(providerRequestState.provider, provider))
      .for('update')
    if (!state) return
    const blocked =
      state.halted || (state.cooldownUntil?.getTime() ?? 0) > Date.now()
    await tx
      .update(providerRequestState)
      .set({
        failureCount: blocked ? state.failureCount : 0,
        lastError: blocked ? state.lastError : null,
        updatedAt: new Date(),
      })
      .where(eq(providerRequestState.provider, provider))
  })
}

async function recordResponseQuota(provider: string, resetAt: number) {
  await db.transaction(async (tx) => {
    const [state] = await tx
      .select()
      .from(providerRequestState)
      .where(eq(providerRequestState.provider, provider))
      .for('update')
    if (!state || (state.cooldownUntil?.getTime() ?? 0) >= resetAt) return
    await tx
      .update(providerRequestState)
      .set({
        cooldownUntil: new Date(resetAt),
        lastError: state.halted
          ? state.lastError
          : 'Provider response quota exhausted',
        updatedAt: new Date(),
      })
      .where(eq(providerRequestState.provider, provider))
  })
}

export async function clearProviderAccessHalt(provider: string) {
  // An explicit credential update may clear access denial, but never quota cooldowns.
  await db
    .update(providerRequestState)
    .set({ halted: false, updatedAt: new Date() })
    .where(eq(providerRequestState.provider, provider))
}

export async function getProviderSafety(
  provider: string,
  database: Pick<typeof db, 'select'> = db,
) {
  const now = Date.now()
  const recent = database
    .select({ used: count() })
    .from(providerRequestEvent)
    .where(
      and(
        eq(providerRequestEvent.provider, provider),
        gt(providerRequestEvent.requestedAt, new Date(now - HOUR_MS)),
      ),
    )
  const [state] = await database
    .select({
      halted: providerRequestState.halted,
      cooldownUntil: providerRequestState.cooldownUntil,
      failureCount: providerRequestState.failureCount,
      requests: providerRequestState.requests,
      lastError: providerRequestState.lastError,
      uncachedRequestsLastHour:
        sql`case when ${providerRequestState.requests} = '[]'::jsonb then (${recent}) end`.mapWith(
          Number,
        ),
    })
    .from(providerRequestState)
    .where(eq(providerRequestState.provider, provider))
  return {
    halted: state?.halted ?? false,
    cooldownUntil:
      state?.cooldownUntil && state.cooldownUntil.getTime() > now
        ? state.cooldownUntil.toISOString()
        : null,
    consecutiveFailures: state?.failureCount ?? 0,
    requestsLastHour:
      state?.uncachedRequestsLastHour ??
      state?.requests.filter((time) => time > now - HOUR_MS).length ??
      0,
    lastError: state?.lastError ?? null,
  }
}

// Local responses may arrive after their job has timed out. Preserve restrictive
// safety evidence independently of job completion; never clear a prior restriction.
export async function protectProviderFromLocalResponse(
  plugin: MediaProviderPlugin,
  status: number,
  headers: Headers,
  body: string,
) {
  let quotaError = false
  if (headers.get('content-type')?.includes('json')) {
    try {
      quotaError = hasProviderQuotaError(
        JSON.parse(body),
        status >= 200 && status < 300,
      )
    } catch {
      /* HTTP status remains authoritative. */
    }
  }
  const limited = status === 429 || quotaError
  const denied = !limited && (status === 401 || status === 403)
  if (!limited && !denied) return
  const retryAt = limited
    ? rateLimitRetryAt(
        headers,
        Date.now(),
        plugin.manifest.rateLimit.rateLimitCooldownMs ?? 60000,
        responseQuota(
          headers,
          Date.now(),
          plugin.manifest.rateLimit.ietfRateLimitHeaders,
        ),
        plugin.manifest.rateLimit.retryAfterIsAuthoritative,
        plugin.manifest.rateLimit.ietfRateLimitHeaders,
      )
    : null
  await db.transaction(async (tx) => {
    await tx
      .insert(providerRequestState)
      .values({ provider: plugin.manifest.id })
      .onConflictDoNothing()
    const [state] = await tx
      .select()
      .from(providerRequestState)
      .where(eq(providerRequestState.provider, plugin.manifest.id))
      .for('update')
    if (!state) throw new Error('Missing provider safety state')
    await tx
      .update(providerRequestState)
      .set({
        halted: state.halted || denied,
        cooldownUntil:
          retryAt === null
            ? state.cooldownUntil
            : new Date(Math.max(state.cooldownUntil?.getTime() ?? 0, retryAt)),
        lastError: limited
          ? 'Local worker reported a provider rate limit'
          : 'Local worker reported provider access denial',
        updatedAt: new Date(),
      })
      .where(eq(providerRequestState.provider, plugin.manifest.id))
  })
}

/**
 * A request sent straight to the provider for an action someone is waiting
 * on, such as a playback control. The durable reservation costs many database
 * round trips per request, so this skips it: requests are not paced or
 * counted, and it is only for providers whose manifest sets no request
 * budget. The returned function sends at most the manifest's `maxConcurrent`
 * requests at once. It still refuses while the provider is halted or cooling
 * down, and records every failure as the gate does, so a rate limit or a
 * rejected sign-in stops the provider's requests on every path. A monthly
 * budget is allowed: each request is counted towards it but never refused by
 * it, so the budget leaves room for these requests, and requests are spaced
 * at least the manifest's `minTimeMs` apart within this process.
 *
 * `answeredStatuses` lists failed statuses whose response is returned instead,
 * unrecorded, for a provider whose error body says whether one account or the
 * whole app was refused. The caller must record any failure it reads there.
 */
/** When each provider's latest direct request starts, for spacing. */
const lastDirectStart = new Map<string, number>()
const DIRECT_SPACING_HORIZON_MS = 60000

export function createDirectProviderRequest(
  plugin: MediaProviderPlugin,
  answeredStatuses: readonly number[] = [],
  dispatchFetch: ProviderFetch = fetchProvider,
): MediaPluginTestContext['request'] {
  if (plugin.manifest.localWorkerRequired)
    throw new Error('Direct requests are unavailable for local-only providers')
  const provider = plugin.manifest.id
  const limits = plugin.manifest.rateLimit
  if (
    limits.maxRequestsPerHour !== undefined ||
    (limits.requestBudget && limits.requestBudget.period !== 'month') ||
    limits.configurableRequestBudget ||
    limits.fixedWindow ||
    limits.respectRateLimitHeaders
  )
    throw new Error('Direct requests are not available with a request budget')
  const countsTowardBudget = limits.requestBudget !== undefined
  // Spacing is shared by every direct requester of the provider in this process.
  const paced = async () => {
    const now = Date.now()
    const previous = lastDirectStart.get(provider)
    // A start far ahead of now means the clock went back; it no longer applies.
    const after =
      previous === undefined || previous > now + DIRECT_SPACING_HORIZON_MS
        ? now
        : previous + limits.minTimeMs
    const start = Math.max(now, after)
    lastDirectStart.set(provider, start)
    if (start > now) await delay(start - now)
  }
  const timeoutMs = RequestTimeoutSchema.parse(limits.requestTimeoutMs)
  let active = 0
  const waiting: (() => void)[] = []
  const send: MediaPluginTestContext['request'] = async (url, init) => {
    init?.signal?.throwIfAborted()
    const state = await openProviderState(provider)
    if (countsTowardBudget) {
      await paced()
      await db.insert(providerRequestEvent).values({
        id: randomUUID(),
        provider,
        requestedAt: new Date(),
        requestClass:
          (init?.method ?? 'GET').toUpperCase() === 'GET' ? 'read' : 'write',
      })
    }
    let response: Response
    let body: string
    let answered = false
    let sonosLimit: { response: Response; policy: SonosRateLimit } | undefined
    try {
      const timeout = AbortSignal.timeout(timeoutMs)
      const signal = init?.signal
        ? AbortSignal.any([init.signal, timeout])
        : timeout
      noteRetryDispatch(provider)
      response = await dispatchFetch(url, {
        ...init,
        redirect: 'manual',
        signal,
      })
      const receivedAt = Date.now()
      answered = !response.ok && answeredStatuses.includes(response.status)
      if (!response.ok && !answered) {
        const limited = response.status === 429
        if (limited && provider === 'sonos' && sonosControlPath(url)) {
          const captured = await readErrorBody(
            response,
            AbortSignal.any([
              signal,
              AbortSignal.timeout(ERROR_BODY_CAPTURE_TIMEOUT_MS),
            ]),
            false,
            responseContentType(response),
          )
          sonosLimit = {
            response,
            policy: sonosRateLimit(
              response.headers,
              receivedAt,
              captured.state === 'captured' ? captured.text : undefined,
            ),
          }
        } else {
          void response.body?.cancel().catch(() => undefined)
        }
        const retryAfter = response.headers.get('retry-after')
        const errorBackoff = limits.errorBackoffMs ?? 60000
        throw new ProviderRequestError(
          limited
            ? PROVIDER_RATE_LIMIT_ERROR
            : `Provider request failed (HTTP ${response.status})`,
          limited
            ? 'rate-limit'
            : response.status === 401 || response.status === 403
              ? 'access-denied'
              : 'request-failed',
          limited
            ? sonosLimit
              ? null
              : rateLimitRetryAt(
                  response.headers,
                  receivedAt,
                  limits.rateLimitCooldownMs ?? 60000,
                  null,
                  limits.retryAfterIsAuthoritative,
                  limits.ietfRateLimitHeaders,
                )
            : (response.status === 400 || response.status >= 500) &&
                (errorBackoff > 0 || retryAfter !== null)
              ? retryAfterTime(retryAfter, receivedAt, errorBackoff)
              : null,
          false,
          { diagnostics: responseDiagnostics(response, receivedAt, false) },
        )
      }
      body = await readBoundedBody(response)
    } catch (error) {
      const safe =
        error instanceof ProviderRequestError
          ? error
          : new ProviderRequestError(
              'Provider request failed or timed out',
              'request-failed',
              null,
              false,
              { cause: error },
            )
      const cooldownUntil = await recordProviderFailure(
        plugin,
        safe,
        undefined,
        sonosLimit?.policy,
      )
      if (sonosLimit)
        logSonosRateLimit(
          sonosLimit.response,
          sonosLimit.policy,
          cooldownUntil ?? null,
        )
      throw new ProviderRequestError(
        safe.message,
        safe.code,
        sonosLimit ? (cooldownUntil ?? null) : safe.retryAt,
        true,
        { cause: safe, diagnostics: safe.diagnostics },
      )
    }
    // Earlier failures count towards a cooldown until a request succeeds.
    if (
      !answered &&
      state &&
      (state.failureCount > 0 || state.lastError !== null)
    )
      await recordProviderSuccess(provider)
    return new Response(
      response.status === 204 || response.status === 205 ? null : body,
      {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      },
    )
  }
  return async (url, init) => {
    if (active >= limits.maxConcurrent)
      await new Promise<void>((resolve) => waiting.push(resolve))
    else active += 1
    try {
      return await send(url, init)
    } finally {
      // A finished request hands its place to the one that waited longest.
      const next = waiting.shift()
      if (next) next()
      else active -= 1
    }
  }
}

export function createProviderRequest(
  plugin: MediaProviderPlugin,
  assertActive?: () => Promise<void>,
  configuration: {
    timeoutMs?: number
    onRetry?: (retry: ProviderRequestRetry) => Promise<void>
    dispatchFetch?: ProviderFetch
    beginResponseCapture?: BeginProviderResponseCapture
    /** Apply this caller's response validation before using an archived body. */
    acceptSavedResponse?: (url: string | URL, body: string) => boolean
    /**
     * How long a request waits for a slot before it is refused as busy. A
     * caller in a browser request sets it; jobs wait for as long as it takes.
     */
    maxSlotWaitMs?: number
    /**
     * Receives, as soon as each final failure's recording starts, the cooldown
     * that failure itself sets (null for none).
     */
    onFinalFailure?: (ownCooldownUntil: Promise<number | null>) => void
  } = {},
): MediaPluginTestContext['request'] {
  const dispatchFetch = configuration.dispatchFetch ?? fetchProvider
  const timeoutMs = RequestTimeoutSchema.parse(
    configuration.timeoutMs === undefined
      ? plugin.manifest.rateLimit.requestTimeoutMs
      : configuration.timeoutMs,
  )
  const failRetry = async (
    pending: PendingProviderRetry,
    reason: string,
  ): Promise<never> => {
    const error = new ProviderRequestError(
      `${pending.error.message}. ${reason}`,
      pending.error.code,
      pending.retryAt,
      true,
      { cause: pending.error, diagnostics: pending.error.diagnostics },
    )
    const recording = recordFailure(plugin, error, 'backoff')
    configuration.onFinalFailure?.(ownCooldown(recording))
    await recording
    throw error
  }
  const expireRetry = (pending: PendingProviderRetry) =>
    failRetry(pending, 'Request retry window expired.')
  const requestOnce = async (
    retryPolicy: { attempt: number; pending?: PendingProviderRetry } | null,
    ...[url, init, options]: Parameters<MediaPluginTestContext['request']>
  ) => {
    await assertActive?.()
    configuration.beginResponseCapture?.assertStored()
    init?.signal?.throwIfAborted()
    if (
      !retryPolicy?.pending &&
      configuration.beginResponseCapture &&
      hasJobRetryResponses()
    ) {
      const prepared = configuration.beginResponseCapture.prepareRetry(
        url,
        init,
        options,
      )
      if (prepared) {
        const { phase, artistId, requestKey } = prepared
        const saved = await findRetryProviderResponse({
          provider: plugin.manifest.id,
          phase,
          artistId,
          requestKey,
        })
        const response =
          saved && responseFromRetryEvidence(plugin.manifest.id, saved)
        if (
          saved &&
          response &&
          configuration.acceptSavedResponse?.(
            url,
            saved.body.state === 'captured' ? saved.body.text : '',
          ) !== false
        ) {
          await assertActive?.()
          configuration.beginResponseCapture.assertStored()
          init?.signal?.throwIfAborted()
          await prepared.save(saved)
          await assertActive?.()
          init?.signal?.throwIfAborted()
          noteRetryReuse(plugin.manifest.id)
          return response
        }
      }
    }
    const transport = await getProviderTransport(plugin)
    if (options?.requireLocalTransport && !transport)
      throw new ProviderRequestError(
        'Provider credentials are required for direct provider requests',
        'request-failed',
        null,
        true,
      )
    if (
      transport &&
      ((init?.method ?? 'GET').toUpperCase() !== 'GET' || init?.body)
    )
      throw new ProviderRequestError(
        'Local workers support metadata GET requests only',
        'request-failed',
        null,
        true,
      )
    const pending = retryPolicy?.pending
    if (pending && Date.now() >= pending.retryBefore) await expireRetry(pending)
    const gateEnteredAt = Date.now()
    let reservation = await reserve(
      plugin,
      init?.method ?? 'GET',
      timeoutMs,
      transport !== null,
    )
    const waitStartedAt = Date.now()
    while (reservation.kind === 'wait') {
      const { maxSlotWaitMs } = configuration
      if (
        maxSlotWaitMs !== undefined &&
        Date.now() + reservation.ms - waitStartedAt > maxSlotWaitMs
      )
        throw slotWaitExpired(plugin, reservation.ms)
      await delay(reservation.ms)
      await assertActive?.()
      init?.signal?.throwIfAborted()
      if (pending && Date.now() >= pending.retryBefore)
        await expireRetry(pending)
      reservation = await reserve(
        plugin,
        init?.method ?? 'GET',
        timeoutMs,
        transport !== null,
      )
    }
    if (reservation.kind === 'blocked')
      throw new ProviderRequestError(
        reservation.until === null
          ? reservation.reason
          : `${reservation.reason}. Retry after ${new Date(reservation.until).toISOString()}.`,
        reservation.until === null ? 'access-denied' : 'cooldown',
        reservation.until,
        true,
        {
          diagnostics:
            reservation.source === 'local-cooldown'
              ? cooldownDiagnostics(reservation.reason)
              : { source: reservation.source },
        },
      )
    const token = reservation.token
    const reservedAt = reservation.reservedAt
    const spacingMs = reservation.spacingMs
    let spotifyLimit: ProviderRequestDiagnostics['spotifyLimit']
    let cooldownMs: number | undefined
    let requestStartedAt: number | undefined
    let remoteAccountingComplete = false
    let transient: TransientFailure | undefined
    let retainResponseEvidence: (() => Promise<void>) | undefined
    let captureStarted = false
    let finishCapture: ReturnType<BeginProviderResponseCapture>
    let captureFailure: ProviderResponseStorageError | undefined
    const beginCapture = () => {
      captureStarted = true
      finishCapture = configuration.beginResponseCapture?.(url, init, options)
    }
    let archiveResponse: {
      status: number | null
      receivedAt: string | null
      contentType: string | null
    } = { status: null, receivedAt: null, contentType: null }
    const capture = async (
      body: ProviderResponseCapture['response']['body'],
      notFound = false,
      paired?: ReturnType<typeof pairedProviderResponseCapture>,
    ) => {
      const save = finishCapture
      finishCapture = undefined
      if (!save) return
      try {
        await save(
          {
            ...archiveResponse,
            ...(paired
              ? {
                  contentType: paired.contentType,
                  status: paired.status ?? archiveResponse.status,
                }
              : {}),
            body: paired?.body ?? body,
            ...(notFound ? { notFound } : {}),
            ...(retryPolicy ? { retry: retryPolicy.attempt } : {}),
          },
          paired?.representation,
        )
      } catch (error) {
        captureFailure =
          error instanceof ProviderResponseStorageError
            ? error
            : new ProviderResponseStorageError()
      }
    }
    try {
      await checkDispatch(plugin, reservation)
      configuration.beginResponseCapture?.assertStored()
      init?.signal?.throwIfAborted()
      // The local transport owns its execution deadline. Its response is
      // already buffered when it reaches the separate evidence capture timer.
      const timeout = transport ? undefined : AbortSignal.timeout(timeoutMs)
      const signal =
        init?.signal && timeout
          ? AbortSignal.any([init.signal, timeout])
          : (timeout ?? init?.signal)
      const dispatchBefore = pending
        ? Math.min(reservation.dispatchBefore, pending.retryBefore)
        : reservation.dispatchBefore
      const startedAt = Date.now()
      // No async work between this deadline check and fetch. The full timeout
      // still fits inside the durable lease, with a margin for abort delivery.
      if (pending && startedAt >= pending.retryBefore)
        await expireRetry(pending)
      if (startedAt >= dispatchBefore) throw expiredReservation()
      requestStartedAt = startedAt
      noteRetryDispatch(plugin.manifest.id)
      const responsePromise = (
        transport
          ? transport.execute(String(url), {
              dispatchBefore,
              expiresAt: dispatchBefore + timeoutMs,
            })
          : dispatchFetch(url, { ...init, redirect: 'manual', signal })
      ).then((response) => ({ response, receivedAt: Date.now() }))
      beginCapture()
      const activeReservation = reservation
      const recordRemoteReceipt = async () => {
        requestStartedAt = Date.now()
        await recordDispatch(plugin, activeReservation, requestStartedAt)
        remoteAccountingComplete = true
      }
      // Remote attempts retain their lease until completion or the full execution
      // horizon. Receipt-time accounting deliberately overestimates usage/spacing.
      const dispatchPromise = transport
        ? responsePromise.then(recordRemoteReceipt, recordRemoteReceipt)
        : recordDispatch(plugin, reservation, startedAt)
      const [responseResult, dispatchResult] = await Promise.allSettled([
        responsePromise,
        dispatchPromise,
      ])
      if (responseResult.status === 'rejected') throw responseResult.reason
      const { response: result, receivedAt: responseReceivedAt } =
        responseResult.value
      const response = 'response' in result ? result.response : result
      const paired = transport
        ? pairedProviderResponseCapture(result)
        : undefined
      const quota = plugin.manifest.rateLimit.respectRateLimitHeaders
        ? responseQuota(
            response.headers,
            Date.now(),
            plugin.manifest.rateLimit.ietfRateLimitHeaders,
          )
        : null
      // Persist before reading the body: a parsing/size failure must not lose quota state.
      if (response.ok && quota?.exhausted && quota.resetAt !== null)
        await recordResponseQuota(plugin.manifest.id, quota.resetAt)
      const contentType = responseContentType(response)
      archiveResponse = {
        status: response.status,
        receivedAt: new Date(responseReceivedAt).toISOString(),
        contentType,
      }
      const jsonResponse =
        response.headers.get('content-type')?.toLowerCase().includes('json') ??
        false
      let body = ''
      const captureConfigured = configuration.beginResponseCapture !== undefined
      const recordingResponse = finishCapture !== undefined
      let errorBody: CapturedProviderBody | undefined
      const spotify429 =
        response.status === 429 && plugin.manifest.id === 'spotify'
      const inspectDenial =
        (response.status === 403 && jsonResponse) || spotify429
      const captureErrorBody = () => {
        const captureTimeout = AbortSignal.timeout(
          ERROR_BODY_CAPTURE_TIMEOUT_MS,
        )
        return readErrorBody(
          response,
          signal ? AbortSignal.any([signal, captureTimeout]) : captureTimeout,
          transport !== null,
          contentType,
          recordingResponse && !transport
            ? MAX_PROVIDER_RESPONSE_BYTES
            : undefined,
        )
      }
      if (response.ok) {
        try {
          body = await readBoundedBody(response)
        } catch (error) {
          await capture(
            {
              state: 'unavailable',
              reason:
                error instanceof Error &&
                error.message === 'Response exceeds size limit'
                  ? 'byte-limit'
                  : 'read-failed',
            },
            false,
            paired,
          )
          throw error
        }
      } else if (inspectDenial) {
        // Reuse the bounded evidence read for denials whose reason determines policy.
        errorBody = await captureErrorBody()
        if (
          errorBody.state === 'captured' &&
          Buffer.byteLength(errorBody.text) <= PROVIDER_ERROR_BODY_BYTES
        ) {
          body = errorBody.text
        }
      }
      let apiLimit = false
      let privatePlaylist = false
      if (spotify429) {
        spotifyLimit = 'burst'
        try {
          if (spotifyQuotaExceeded(JSON.parse(body))) spotifyLimit = 'quota'
        } catch {
          // An absent or malformed reason still triggers the normal 429 hold.
        }
      } else if (jsonResponse && (response.ok || response.status === 403)) {
        try {
          const payload: unknown = JSON.parse(body)
          apiLimit = hasProviderQuotaError(payload, response.ok)
          privatePlaylist =
            response.status === 403 &&
            options?.notFoundOn404 === true &&
            (plugin.manifest.id === 'groundsocial' ||
              plugin.manifest.id === 'social-fetch') &&
            typeof payload === 'object' &&
            payload !== null &&
            'error' in payload &&
            typeof payload.error === 'object' &&
            payload.error !== null &&
            'code' in payload.error &&
            payload.error.code === 'target_private'
        } catch {
          /* Malformed success bodies reach the adapter; failed responses retain HTTP classification. */
        }
      }
      const redirected = response.status >= 300 && response.status < 400
      if (redirected || !response.ok || apiLimit) {
        const transientStatus = [502, 503, 504].includes(response.status)
        const transientQuota =
          retryPolicy !== null && transientStatus && quota?.exhausted === true
        const soundchartsQuotaExhausted =
          plugin.manifest.id === 'soundcharts' &&
          response.status === 429 &&
          unsignedHeaderInteger(response.headers.get('x-quota-remaining')) === 0
        const diagnostics = responseDiagnostics(
          response,
          responseReceivedAt,
          apiLimit ||
            transientQuota ||
            soundchartsQuotaExhausted ||
            spotifyLimit === 'quota',
        )
        if (spotifyLimit) diagnostics.spotifyLimit = spotifyLimit
        const attachEvidence = (error: Error) => {
          retainResponseEvidence = async () => {
            const evidenceBody =
              errorBody ??
              (response.ok
                ? capturedErrorText(body, transport !== null)
                : transport && recordingResponse
                  ? ({
                      state: 'unavailable',
                      reason: 'local-response',
                    } satisfies CapturedProviderBody)
                  : await captureErrorBody())
            await capture(
              transport
                ? { state: 'unavailable', reason: 'local-response' }
                : response.ok
                  ? { state: 'captured', text: body }
                  : evidenceBody.state === 'empty'
                    ? { state: 'unavailable', reason: 'empty' }
                    : evidenceBody,
              isProviderItemNotFoundError(error),
              paired,
            )
            const diagnosticBody = (() => {
              if (configuration.beginResponseCapture?.scopedBodyPolicy)
                return {
                  state: 'unavailable',
                  reason: 'policy',
                } satisfies CapturedProviderBody
              if (recordingResponse && transport)
                return {
                  state: 'unavailable',
                  reason: 'local-response',
                } satisfies CapturedProviderBody
              if (evidenceBody.state !== 'captured') return evidenceBody
              if (captureConfigured && !recordingResponse) {
                return {
                  state: 'unavailable',
                  reason: 'unsupported-format',
                } satisfies CapturedProviderBody
              }
              if (!recordingResponse) return evidenceBody
              const capped = capturedErrorText(evidenceBody.text, false)
              if (capped.state !== 'captured') return capped
              if (plugin.sanitizeResponseCapture && contentType === 'text/html')
                return {
                  state: 'unavailable',
                  reason: 'unsupported-format',
                } satisfies CapturedProviderBody
              const safe = sanitizeProviderResponseBody(capped, contentType, [])
              return safe.state === 'captured'
                ? capturedErrorText(safe.text, false)
                : ({
                    state: 'unavailable',
                    reason: 'unsupported-format',
                  } satisfies CapturedProviderBody)
            })()
            captureProviderResponseEvidence(
              error,
              diagnostics,
              contentType,
              diagnosticBody,
              url,
              init?.headers,
            )
          }
        }
        if (privatePlaylist && !apiLimit) {
          const error = new ProviderItemNotFoundError(
            'The Spotify playlist is private.',
          )
          attachEvidence(error)
          throw error
        }
        if (
          !apiLimit &&
          response.status === 403 &&
          plugin.manifest.id === 'soundcharts' &&
          /^https:\/\/customer\.api\.soundcharts\.com\/api\/(?:v2\/playlist\/search\/|v2\.8\/playlist\/by-platform\/spotify\/)/.test(
            String(url),
          )
        ) {
          // Soundcharts documents these denials as entitlement for one endpoint.
          // Record the failed request without pausing unrelated catalogue reads.
          const error = new ProviderRequestError(
            'Soundcharts denied access to this playlist endpoint (HTTP 403).',
            'request-failed',
            null,
            true,
            { diagnostics },
          )
          attachEvidence(error)
          await retainResponseEvidence?.()
          throw error
        }
        if (response.status === 404 && options?.notFoundOn404) {
          const error = new ProviderItemNotFoundError(
            'Provider has no matching item (HTTP 404)',
          )
          attachEvidence(error)
          throw error
        }
        if (
          plugin.manifest.id === 'soundcharts' &&
          response.status === 410 &&
          /^https:\/\/customer\.api\.soundcharts\.com\/api\/v2\.25\/song\/by-(?:isrc|platform)\//.test(
            String(url),
          )
        ) {
          const error = new ProviderItemAmbiguousError(
            'Soundcharts found conflicting recordings for this identifier (HTTP 410).',
          )
          attachEvidence(error)
          throw error
        }
        const limited = response.status === 429 || apiLimit || transientQuota
        const creditsExhausted =
          response.status === 402 &&
          (plugin.manifest.id === 'groundsocial' ||
            plugin.manifest.id === 'social-fetch')
        const denied =
          response.status === 401 || response.status === 403 || creditsExhausted
        const now = Date.now()
        const retryAfter = response.headers.get('retry-after')
        const errorBackoff = plugin.manifest.rateLimit.errorBackoffMs ?? 60000
        if (
          retryPolicy &&
          !limited &&
          !denied &&
          dispatchResult.status === 'fulfilled' &&
          transientStatus
        ) {
          const wait = retryPolicy.attempt === 1 ? 5000 : 10000
          const retryAt = retryAfterTime(
            retryAfter,
            responseReceivedAt,
            Math.max(wait, plugin.manifest.rateLimit.errorBackoffMs ?? 0),
          )
          const retryBefore =
            pending?.retryBefore ??
            responseReceivedAt + TRANSIENT_RETRY_WINDOW_MS
          const canRetry =
            retryPolicy.attempt < TRANSIENT_MAX_ATTEMPTS &&
            Math.max(now, retryAt) < retryBefore
          transient = {
            retryAt,
            retryBefore,
            disposition:
              retryAt > responseReceivedAt + TRANSIENT_RETRY_WINDOW_MS
                ? 'cooldown'
                : canRetry
                  ? 'retry'
                  : 'backoff',
          }
        }
        const until = limited
          ? rateLimitRetryAt(
              response.headers,
              responseReceivedAt,
              plugin.manifest.rateLimit.rateLimitCooldownMs ?? 60000,
              quota,
              plugin.manifest.rateLimit.retryAfterIsAuthoritative,
              plugin.manifest.rateLimit.ietfRateLimitHeaders,
            )
          : (transient?.retryAt ??
            ((response.status === 400 || response.status >= 500) &&
            (errorBackoff > 0 || retryAfter !== null)
              ? retryAfterTime(retryAfter, responseReceivedAt, errorBackoff)
              : null))
        const error = new ProviderRequestError(
          spotifyLimit === 'quota'
            ? SPOTIFY_QUOTA_ERROR
            : creditsExhausted
              ? 'Provider credits exhausted (HTTP 402)'
              : soundchartsQuotaExhausted
                ? 'Soundcharts catalogue quota exhausted (HTTP 429)'
                : limited
                  ? response.status === 429
                    ? PROVIDER_RATE_LIMIT_ERROR
                    : `Provider quota error (HTTP ${response.status})`
                  : `Provider request failed (HTTP ${response.status})`,
          limited ? 'rate-limit' : denied ? 'access-denied' : 'request-failed',
          until,
          false,
          { diagnostics },
        )
        attachEvidence(error)
        throw error
      }
      await capture(
        transport
          ? { state: 'unavailable', reason: 'local-response' }
          : { state: 'captured', text: body },
        false,
        paired,
      )
      // HTTP safety signals take precedence over dispatch bookkeeping errors.
      if (dispatchResult.status === 'rejected') throw dispatchResult.reason
      return new Response(
        response.status === 204 || response.status === 205 ? null : body,
        {
          status: response.status,
          statusText: response.statusText,
          headers: response.headers,
        },
      )
    } catch (error) {
      if (requestStartedAt === undefined) throw error
      if (!captureStarted) beginCapture()
      const pairedError = transport
        ? pairedProviderResponseCapture(error)
        : undefined
      if (pairedError) archiveResponse.receivedAt = new Date().toISOString()
      if (
        isProviderItemNotFoundError(error) ||
        isProviderItemAmbiguousError(error)
      ) {
        await retainResponseEvidence?.()
        throw error
      }
      if (error instanceof ProviderRequestError && error.recorded) {
        await capture(
          { state: 'unavailable', reason: 'transport-error' },
          false,
          pairedError,
        )
        throw error
      }
      const safe =
        error instanceof ProviderRequestError
          ? error
          : new ProviderRequestError(
              'Provider request failed or timed out',
              'request-failed',
              null,
              false,
              { cause: error },
            )
      const recording = recordFailure(plugin, safe, transient?.disposition)
      if (transient?.disposition !== 'retry')
        configuration.onFinalFailure?.(ownCooldown(recording))
      const recordedFailure = await recording
      if (
        spotifyLimit &&
        recordedFailure?.cooldownUntil &&
        archiveResponse.receivedAt
      )
        cooldownMs =
          recordedFailure.cooldownUntil - Date.parse(archiveResponse.receivedAt)
      await retainResponseEvidence?.()
      await capture(
        { state: 'unavailable', reason: 'transport-error' },
        false,
        pairedError,
      )
      if (
        plugin.manifest.id === 'spotify' &&
        safe.diagnostics?.httpStatus === 401
      ) {
        const bearer = new Headers(init?.headers)
          .get('authorization')
          ?.match(/^Bearer (.+)$/i)?.[1]
        // A cache failure must not replace the access halt and its evidence.
        if (bearer)
          await invalidateSpotifyClientToken(bearer).catch(() => undefined)
      }
      const recorded = new ProviderRequestError(
        safe.message,
        safe.code,
        safe.retryAt,
        true,
        { cause: safe, diagnostics: safe.diagnostics },
      )
      if (transient?.disposition === 'retry')
        return {
          error: recorded,
          retryAt: transient.retryAt,
          retryBefore: transient.retryBefore,
        }
      throw recorded
    } finally {
      if (plugin.manifest.id === 'spotify' && requestStartedAt !== undefined) {
        writeRequestLog({
          event: 'spotify.request',
          ...spotifyRequestKind(url),
          startedAtMs: requestStartedAt,
          gateWaitMs: Math.max(0, requestStartedAt - gateEnteredAt),
          spacingMs,
          status: archiveResponse.status,
          ...(spotifyLimit ? { limit: spotifyLimit, cooldownMs } : {}),
        })
      }
      if (pacedFromReservation(plugin) && transport === null)
        // One statement frees this request's slot without locking the row
        // across round trips; pacing was set when it was reserved.
        await db.execute(sql`
          update provider_request_state set request_leases = coalesce((
              select jsonb_agg(lease) from jsonb_array_elements(request_leases) lease
              where lease->>'id' <> ${token}
                and (lease->>'expiresAt')::bigint > ${Date.now()}), '[]'::jsonb),
            updated_at = now()
          where provider = ${plugin.manifest.id}`)
      else
        await db.transaction(async (tx) => {
          const [state] = await tx
            .select()
            .from(providerRequestState)
            .where(eq(providerRequestState.provider, plugin.manifest.id))
            .for('update')
          if (state) {
            const accountingAt = requestStartedAt
            const recoverRemoteAccounting =
              transport !== null &&
              !remoteAccountingComplete &&
              accountingAt !== undefined
            if (recoverRemoteAccounting && accountingAt !== undefined)
              await tx
                .update(providerRequestEvent)
                .set({ requestedAt: new Date(accountingAt) })
                .where(eq(providerRequestEvent.id, token))
            await tx
              .update(providerRequestState)
              .set({
                ...(recoverRemoteAccounting && accountingAt !== undefined
                  ? {
                      requests: state.requests.map((time, index) =>
                        index === state.requests.lastIndexOf(reservedAt)
                          ? Math.max(time, accountingAt)
                          : time,
                      ),
                    }
                  : {}),
                ...(requestStartedAt === undefined
                  ? {}
                  : {
                      nextAllowedAt: new Date(
                        Math.max(
                          state.nextAllowedAt?.getTime() ?? 0,
                          requestStartedAt + spacingMs,
                        ),
                      ),
                    }),
                ...(state.leaseId === token
                  ? { leaseId: null, leaseUntil: null }
                  : {}),
                requestLeases: state.requestLeases.filter(
                  (lease) => lease.id !== token && lease.expiresAt > Date.now(),
                ),
              })
              .where(eq(providerRequestState.provider, plugin.manifest.id))
          }
        })
      if (captureFailure) throw captureFailure
    }
  }
  const onRetry = configuration.onRetry
  const request: MediaPluginTestContext['request'] = async (...args) => {
    const [, init] = args
    const retryEnabled =
      onRetry !== undefined &&
      !plugin.manifest.rateLimit.concurrentRequests &&
      (init?.method ?? 'GET').toUpperCase() === 'GET' &&
      init?.body == null
    let pending: PendingProviderRetry | undefined
    for (let attempt = 1; ; attempt += 1) {
      const result = await requestOnce(
        retryEnabled ? { attempt, pending } : null,
        ...args,
      )
      if (!('retryBefore' in result)) return result
      pending = result
      if (Date.now() >= result.retryBefore) await expireRetry(result)
      try {
        await onRetry?.({
          error: result.error,
          attempt: attempt + 1,
          retryAt: result.retryAt,
        })
      } catch {
        await failRetry(result, 'Could not record the request retry.')
      }
    }
  }
  if (plugin.manifest.id === 'spotify')
    Object.assign(request, { reuseSpotifyClientToken })
  return request
}
