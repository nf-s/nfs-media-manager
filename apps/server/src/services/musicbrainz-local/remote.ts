import { AsyncLocalStorage } from 'node:async_hooks'
import {
  MUSICBRAINZ_LOCAL_LOOKUP_CONTRACT_VERSION,
  MUSICBRAINZ_LOCAL_LOOKUP_MIN_TIMEOUT_MS,
  MusicBrainzLocalAlbumCreditServiceAnswerSchema,
  MusicBrainzLocalLookupServiceAnswerSchema,
  MusicBrainzLocalLookupServiceStatusSchema,
  MusicBrainzLocalLookupServiceVersionSchema,
  type MusicBrainzLocalAlbumCreditLookupRequest,
  type MusicBrainzLocalAlbumCreditLookupResult,
  type MusicBrainzLocalLookupServiceStatus,
  type MusicBrainzLocalLookupUnavailable,
  type MusicBrainzLocalLookupUnavailableReason,
  type MusicBrainzLocalRecordingLookupRequest,
  type MusicBrainzLocalRecordingLookupResult,
} from '@repo/schemas/musicbrainz-local'
import {
  MusicBrainzLocalIdPassServiceAnswerSchema,
  type MusicBrainzLocalIdPassLookupRequest,
  type MusicBrainzLocalIdPassLookupResult,
} from '@repo/schemas/musicbrainz-local-id-pass'
import type { z } from 'zod'

/**
 * Sends one request to the MusicBrainz lookup service. The hosted runtime
 * supplies one per request, through its service binding or an address; it
 * adds the service's bearer token.
 */
type LookupPath = '/v1/lookup' | '/v1/album-credits' | '/v1/id-pass'
export type MusicBrainzLocalLookupCarrier = (
  path: LookupPath | '/v1/status',
  init: { method: 'GET' | 'POST'; body?: string; signal: AbortSignal },
) => Promise<Response>

/** How long a status probe may take, so "away" is answered in under a second. */
export const MUSICBRAINZ_LOOKUP_PROBE_TIMEOUT_MS = 800
/** A lookup probes first when the service has not answered for this long. */
export const MUSICBRAINZ_LOOKUP_PROBE_AFTER_MS = 60_000
/** After a failure, lookups answer `unavailable` without trying for this long. */
export const MUSICBRAINZ_LOOKUP_BACKOFF_MS = 30_000
/**
 * After a service answers that it has no album credit or ID pass lookup, that
 * lookup answers `out-of-date` without asking for this long.
 */
export const MUSICBRAINZ_LOOKUP_MISSING_RECHECK_MS = 5 * 60_000
/** Time kept back from the service's deadline for the round trip. */
const transportMarginMs = 300

/** Responses of a tunnel or proxy whose origin is down. */
const unreachableStatuses = new Set([502, 503, 504, 530])

type Failure = Exclude<
  MusicBrainzLocalLookupUnavailableReason,
  'not-configured'
>
type Exchanged =
  | { ok: true; status: number; text: string }
  | { ok: false; reason: 'timeout' | 'unreachable' }
/** The lookup response before interpretation; never includes a carrier address or headers. */
export type MusicBrainzLookupObserver = (exchange: Exchanged) => void
type Read<T> = { ok: true; value: T } | { ok: false; reason: Failure }

const carriers = new AsyncLocalStorage<MusicBrainzLocalLookupCarrier>()

/** Runs `execute` with lookups going to the service through `carrier`. */
export function withMusicBrainzLocalLookupCarrier<T>(
  carrier: MusicBrainzLocalLookupCarrier | null,
  execute: () => T,
): T {
  return carrier ? carriers.run(carrier, execute) : execute()
}

export function musicBrainzLocalLookupCarrier() {
  return carriers.getStore()
}

/**
 * Sends one request and reads its body before `timeoutMs`. The timer answers
 * even when the carrier ignores the abort signal.
 */
async function exchange(
  carrier: MusicBrainzLocalLookupCarrier,
  path: LookupPath | '/v1/status',
  timeoutMs: number,
  body?: string,
): Promise<Exchanged> {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const expired = new Promise<'expired'>((resolve) => {
    timer = setTimeout(() => {
      controller.abort()
      resolve('expired')
    }, timeoutMs)
  })
  const attempt = carrier(path, {
    method: body === undefined ? 'GET' : 'POST',
    body,
    signal: controller.signal,
  })
    .then(async (response) => ({
      status: response.status,
      text: await response.text(),
    }))
    .catch(() => 'failed' as const)
  const outcome = await Promise.race([attempt, expired])
  clearTimeout(timer)
  if (outcome === 'expired') return { ok: false, reason: 'timeout' }
  if (outcome === 'failed') {
    return {
      ok: false,
      reason: controller.signal.aborted ? 'timeout' : 'unreachable',
    }
  }
  return { ok: true, ...outcome }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/**
 * Reads a service answer: a proxy's "origin down" is `unreachable`, another
 * contract version `out-of-date`, anything else unexpected `error`.
 */
function readAnswer<T>(exchanged: Exchanged, schema: z.ZodType<T>): Read<T> {
  if (!exchanged.ok) return exchanged
  if (unreachableStatuses.has(exchanged.status)) {
    return { ok: false, reason: 'unreachable' }
  }
  const json = exchanged.status === 200 ? parseJson(exchanged.text) : undefined
  const version = MusicBrainzLocalLookupServiceVersionSchema.safeParse(json)
  if (!version.success) {
    console.error(
      `MusicBrainz lookup service answered unexpectedly (HTTP ${String(exchanged.status)}).`,
    )
    return { ok: false, reason: 'error' }
  }
  if (
    version.data.contractVersion !== MUSICBRAINZ_LOCAL_LOOKUP_CONTRACT_VERSION
  ) {
    return { ok: false, reason: 'out-of-date' }
  }
  const answer = schema.safeParse(json)
  if (!answer.success) {
    console.error('MusicBrainz lookup service answered unexpectedly.')
    return { ok: false, reason: 'error' }
  }
  return { ok: true, value: answer.data }
}

const answersRequest = (
  result: MusicBrainzLocalRecordingLookupResult,
  request: MusicBrainzLocalRecordingLookupRequest,
) =>
  result.status === 'unavailable' ||
  (result.results.length === request.inputs.length &&
    result.results.every(
      (entry, index) => entry.key === request.inputs[index]?.key,
    ))

const answersAlbums = (
  result: MusicBrainzLocalAlbumCreditLookupResult,
  request: MusicBrainzLocalAlbumCreditLookupRequest,
) =>
  result.status === 'unavailable' ||
  (result.albums.length === request.albums.length &&
    result.albums.every((album, index) => {
      const asked = request.albums[index]
      return (
        album.spotifyAlbumId === asked?.spotifyAlbumId &&
        album.entries.length === asked.entries.length &&
        album.entries.every(
          (entry, position) => entry.key === asked.entries[position]?.key,
        )
      )
    }))

const answersItems = (
  result: MusicBrainzLocalIdPassLookupResult,
  request: MusicBrainzLocalIdPassLookupRequest,
) =>
  result.status === 'unavailable' ||
  (result.resolutions.length === request.items.length &&
    result.resolutions.every(
      (resolution, index) =>
        resolution.kind === request.kind &&
        resolution.id === request.items[index]?.id,
    ))

/** One lookup as the client sends it, whatever it looks up. */
type Asked<Result> = {
  path: LookupPath
  timeoutMs: number
  /** The request body, given the deadline the service is to keep. */
  body: (serviceTimeoutMs: number) => string
  schema: z.ZodType<{ result: Result }>
  /** Whether the answer is for this request's keys, in order. */
  answers: (result: Result) => boolean
  /**
   * True for a lookup added after the service's first release. A service
   * without it answers 404, which is `out-of-date` for this lookup alone, and
   * a deadline it misses or an answer that does not fit holds off this lookup
   * alone: recording lookups go on as if it had not been asked.
   */
  mayBeMissing: boolean
  observe?: MusicBrainzLookupObserver
}

export type MusicBrainzLocalRemoteStatus =
  | { ok: true; elapsedMs: number; status: MusicBrainzLocalLookupServiceStatus }
  | { ok: false; elapsedMs: number; reason: Failure }

/**
 * The hosted client of the lookup service. It remembers when the service last
 * answered and when it last failed, so a service that is away is answered in
 * under a second and then at once for the back-off. On Workers that memory
 * belongs to one isolate: each isolate probes and backs off on its own.
 */
export function createMusicBrainzLocalRemoteLookup() {
  let answeredAt: number | null = null
  let failure: { at: number; reason: Failure } | null = null
  let probing: Promise<Read<MusicBrainzLocalLookupServiceStatus>> | null = null
  /** When the service last answered that it has no such lookup. */
  const missing = new Map<LookupPath, number>()
  /** The last failure of a later lookup that holds off that lookup alone. */
  const held = new Map<LookupPath, { at: number; reason: Failure }>()

  function fail(reason: Failure): MusicBrainzLocalLookupUnavailable {
    failure = { at: Date.now(), reason }
    return {
      status: 'unavailable',
      reason,
      retryAfterMs:
        reason === 'out-of-date' ? null : MUSICBRAINZ_LOOKUP_BACKOFF_MS,
    }
  }

  async function probe(
    carrier: MusicBrainzLocalLookupCarrier,
    timeoutMs: number,
  ) {
    // A probe the service does not answer in time means it is away.
    probing ??= exchange(carrier, '/v1/status', timeoutMs)
      .then((exchanged) =>
        readAnswer(
          exchanged.ok || exchanged.reason === 'unreachable'
            ? exchanged
            : { ok: false, reason: 'unreachable' },
          MusicBrainzLocalLookupServiceStatusSchema,
        ),
      )
      .finally(() => {
        probing = null
      })
    const read = await probing
    if (read.ok) {
      answeredAt = Date.now()
      failure = null
    }
    return read
  }

  async function ask<
    Result extends { status: 'ok' } | MusicBrainzLocalLookupUnavailable,
  >(
    carrier: MusicBrainzLocalLookupCarrier,
    asked: Asked<Result>,
  ): Promise<Result | MusicBrainzLocalLookupUnavailable> {
    const started = Date.now()
    const deadline = started + asked.timeoutMs
    const holding = [failure, held.get(asked.path)].find(
      (last) => last && started - last.at < MUSICBRAINZ_LOOKUP_BACKOFF_MS,
    )
    if (holding) {
      return {
        status: 'unavailable',
        reason: holding.reason,
        retryAfterMs:
          holding.reason === 'out-of-date'
            ? null
            : MUSICBRAINZ_LOOKUP_BACKOFF_MS - (started - holding.at),
      }
    }
    // A service that is away or speaks another version is so for every
    // lookup. Anything else a later lookup fails on is its own.
    const failed = (reason: Failure): MusicBrainzLocalLookupUnavailable => {
      if (
        !asked.mayBeMissing ||
        reason === 'unreachable' ||
        reason === 'out-of-date'
      ) {
        return fail(reason)
      }
      held.set(asked.path, { at: Date.now(), reason })
      return {
        status: 'unavailable',
        reason,
        retryAfterMs: MUSICBRAINZ_LOOKUP_BACKOFF_MS,
      }
    }
    const outOfDate: MusicBrainzLocalLookupUnavailable = {
      status: 'unavailable',
      reason: 'out-of-date',
      retryAfterMs: null,
    }
    const missingAt = missing.get(asked.path)
    if (
      missingAt !== undefined &&
      started - missingAt < MUSICBRAINZ_LOOKUP_MISSING_RECHECK_MS
    ) {
      return outOfDate
    }
    if (
      answeredAt === null ||
      started - answeredAt > MUSICBRAINZ_LOOKUP_PROBE_AFTER_MS
    ) {
      const probed = await probe(
        carrier,
        Math.min(MUSICBRAINZ_LOOKUP_PROBE_TIMEOUT_MS, asked.timeoutMs),
      )
      if (!probed.ok) return fail(probed.reason)
    }
    const remainingMs = deadline - Date.now()
    const timedOut: MusicBrainzLocalLookupUnavailable = {
      status: 'unavailable',
      reason: 'timeout',
      retryAfterMs: 0,
    }
    if (remainingMs <= 0) return timedOut
    // A short deadline leaves the round trip less than the margin: the
    // service still gets the shortest deadline it accepts, and running out
    // of time then says nothing about whether the service is there.
    const short =
      remainingMs - transportMarginMs < MUSICBRAINZ_LOCAL_LOOKUP_MIN_TIMEOUT_MS
    const serviceTimeoutMs = short
      ? MUSICBRAINZ_LOCAL_LOOKUP_MIN_TIMEOUT_MS
      : remainingMs - transportMarginMs
    const exchanged = await exchange(
      carrier,
      asked.path,
      remainingMs,
      asked.body(serviceTimeoutMs),
    )
    asked.observe?.(exchanged)
    if (short && !exchanged.ok && exchanged.reason === 'timeout')
      return timedOut
    if (asked.mayBeMissing && exchanged.ok && exchanged.status === 404) {
      // The service is there and older than this lookup. Its other lookups
      // are not held off.
      answeredAt = Date.now()
      missing.set(asked.path, answeredAt)
      return outOfDate
    }
    const read = readAnswer(exchanged, asked.schema)
    if (!read.ok) return failed(read.reason)
    const { result } = read.value
    if (!asked.answers(result)) {
      console.error('MusicBrainz lookup service answered other keys.')
      return failed('error')
    }
    answeredAt = Date.now()
    missing.delete(asked.path)
    // The service answered, but its database could not: hold off as for a
    // failure. A deadline it reached is not one.
    const answered: { status: 'ok' } | MusicBrainzLocalLookupUnavailable =
      result
    const reported =
      answered.status === 'unavailable' &&
      (answered.reason === 'unreachable' || answered.reason === 'error')
        ? { at: answeredAt, reason: answered.reason }
        : null
    if (!asked.mayBeMissing) {
      failure = reported
    } else if (reported?.reason === 'unreachable') {
      failure = reported
    } else if (reported) {
      held.set(asked.path, reported)
    } else {
      held.delete(asked.path)
    }
    return result
  }

  function lookup(
    carrier: MusicBrainzLocalLookupCarrier,
    request: MusicBrainzLocalRecordingLookupRequest,
    observe?: MusicBrainzLookupObserver,
  ): Promise<MusicBrainzLocalRecordingLookupResult> {
    return ask(carrier, {
      path: '/v1/lookup',
      timeoutMs: request.timeoutMs,
      body: (timeoutMs) =>
        JSON.stringify({ inputs: request.inputs, timeoutMs }),
      schema: MusicBrainzLocalLookupServiceAnswerSchema,
      answers: (result) => answersRequest(result, request),
      mayBeMissing: false,
      observe,
    })
  }

  /**
   * As `lookup`, for album credits. A service older than this lookup answers
   * `out-of-date`, and is asked again after
   * `MUSICBRAINZ_LOOKUP_MISSING_RECHECK_MS`.
   */
  function albumCredits(
    carrier: MusicBrainzLocalLookupCarrier,
    request: MusicBrainzLocalAlbumCreditLookupRequest,
  ): Promise<MusicBrainzLocalAlbumCreditLookupResult> {
    return ask(carrier, {
      path: '/v1/album-credits',
      timeoutMs: request.timeoutMs,
      body: (timeoutMs) =>
        JSON.stringify({ albums: request.albums, timeoutMs }),
      schema: MusicBrainzLocalAlbumCreditServiceAnswerSchema,
      answers: (result) => answersAlbums(result, request),
      mayBeMissing: true,
    })
  }

  /**
   * As `albumCredits`, for what the local database knows of ID pass items:
   * one resolution per item, in item order, or `error`.
   */
  function idPass(
    carrier: MusicBrainzLocalLookupCarrier,
    request: MusicBrainzLocalIdPassLookupRequest,
  ): Promise<MusicBrainzLocalIdPassLookupResult> {
    return ask(carrier, {
      path: '/v1/id-pass',
      timeoutMs: request.timeoutMs,
      body: (timeoutMs) =>
        JSON.stringify({ kind: request.kind, items: request.items, timeoutMs }),
      schema: MusicBrainzLocalIdPassServiceAnswerSchema,
      answers: (result) => answersItems(result, request),
      mayBeMissing: true,
    })
  }

  /** Probes the service now, whatever it answered last. */
  async function status(
    carrier: MusicBrainzLocalLookupCarrier,
  ): Promise<MusicBrainzLocalRemoteStatus> {
    const started = Date.now()
    const read = await probe(carrier, MUSICBRAINZ_LOOKUP_PROBE_TIMEOUT_MS)
    const elapsedMs = Date.now() - started
    if (read.ok) return { ok: true, elapsedMs, status: read.value }
    failure = { at: Date.now(), reason: read.reason }
    return { ok: false, elapsedMs, reason: read.reason }
  }

  return { lookup, albumCredits, idPass, status }
}
