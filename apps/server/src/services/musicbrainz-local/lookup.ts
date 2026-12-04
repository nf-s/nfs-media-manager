import {
  MUSICBRAINZ_LOCAL_LOOKUP_RECORDING_LIMIT,
  MusicBrainzLocalRecordingLookupRequestSchema,
  MUSICBRAINZ_LOCAL_LOOKUP_CONTRACT_VERSION,
  type MusicBrainzLocalLookupStatus,
  type MusicBrainzLocalLookupUnavailableReason,
  type MusicBrainzLocalRecordingIdentifiers,
  type MusicBrainzLocalRecordingLookupInput,
  type MusicBrainzLocalRecordingLookupRequest,
  type MusicBrainzLocalRecordingLookupResult,
} from '@repo/schemas/musicbrainz-local'
import { z } from 'zod'
import { env } from '@/env'
import {
  musicBrainzLocalLookupPool,
  type MusicBrainzLocalDatabase,
} from './database'
import {
  createMusicBrainzLocalRemoteLookup,
  musicBrainzLocalLookupCarrier,
  type MusicBrainzLookupObserver,
} from './remote'
import {
  matchMusicBrainzLocalRecordingIdentifiers,
  musicBrainzLocalInputRow,
  readMusicBrainzLocalExport,
  type MusicBrainzLocalRecordingIdentifierMatches,
} from './resolver'

/** Where a lookup gets its session: a `pg` pool, or anything shaped like one. */
export type MusicBrainzLocalLookupSessions = {
  connect: () => Promise<
    MusicBrainzLocalDatabase & { release: (destroy?: boolean) => void }
  >
}

/**
 * Answers one validated lookup without throwing. Each runtime has one:
 * `lookupMusicBrainzLocalRecordings` chooses it, so its callers do not change
 * when a runtime gains another way to reach the local database.
 */
export type MusicBrainzLocalRecordingLookupTransport = (
  request: MusicBrainzLocalRecordingLookupRequest,
) => Promise<MusicBrainzLocalRecordingLookupResult>

/**
 * Names matched per statement. A statement the deadline cancels answers none
 * of its names, so small chunks keep what the earlier ones found.
 */
const nameChunkSize = 25

const retryAfterMs = {
  'not-configured': null,
  unreachable: 30_000,
  timeout: 0,
  'out-of-date': null,
  error: 30_000,
} satisfies Record<MusicBrainzLocalLookupUnavailableReason, number | null>

function unavailable(
  reason: MusicBrainzLocalLookupUnavailableReason,
): MusicBrainzLocalRecordingLookupResult {
  return { status: 'unavailable', reason, retryAfterMs: retryAfterMs[reason] }
}

const ErrorCodeSchema = z.object({ code: z.string() })

function errorCode(error: unknown) {
  return (
    ErrorCodeSchema.safeParse(error).data?.code ??
    (error instanceof Error
      ? ErrorCodeSchema.safeParse(error.cause).data?.code
      : undefined)
  )
}

/** PostgreSQL's code for a statement its `statement_timeout` cancelled. */
const statementCancelled = '57014'

/**
 * Socket errors, and the PostgreSQL codes of a server that is starting,
 * stopping, full or without the database, as during a rebuild's swap.
 */
const unreachableCodes = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENOTFOUND',
  'EPIPE',
  'ETIMEDOUT',
  '08000',
  '08001',
  '08003',
  '08004',
  '08006',
  '3D000',
  '53300',
  '57P01',
  '57P02',
  '57P03',
])

type Answers = Map<string, MusicBrainzLocalRecordingIdentifierMatches>

/** What a lookup has answered so far; read when it ends or its deadline comes. */
type Progress = {
  exportName: string | null
  /** Set once every MBID is answered: the ID matches and the keys whose name is still to try. */
  ids: { found: Answers; named: ReadonlySet<string> } | null
  names: Answers
}

const hasCode = (recording: MusicBrainzLocalRecordingIdentifiers) =>
  recording.isrcs.length > 0 || recording.spotifyTrackIds.length > 0

/** Rows are keyed by the input's position: callers' keys can be long. */
function idRows(request: MusicBrainzLocalRecordingLookupRequest) {
  return request.inputs.flatMap((input, index) =>
    input.mbid === undefined
      ? []
      : [
          musicBrainzLocalInputRow({
            type: 'mbid',
            key: String(index),
            mbid: input.mbid,
          }),
        ],
  )
}

/**
 * The names to match: every input with a name whose MBID, if it has one,
 * found no recording carrying an ISRC or a Spotify track ID. A name without
 * an artist key or a title key has nothing to compare and is left out.
 */
function nameRows(
  request: MusicBrainzLocalRecordingLookupRequest,
  ids: Answers,
) {
  return request.inputs.flatMap((input, index) => {
    if (input.artist === undefined || input.title === undefined) return []
    const key = String(index)
    if (ids.get(key)?.recordings.some(hasCode)) return []
    const row = musicBrainzLocalInputRow({
      type: 'recording',
      key,
      artist: input.artist,
      title: input.title,
    })
    return row.artistKey && row.titleKey ? [row] : []
  })
}

async function limitStatements(
  session: MusicBrainzLocalDatabase,
  deadline: number,
) {
  // Zero would switch the timeout off.
  const remaining = Math.max(1, Math.ceil(deadline - performance.now()))
  await session.query(`select set_config('statement_timeout', $1, true)`, [
    `${String(remaining)}ms`,
  ])
}

async function answer(
  session: MusicBrainzLocalDatabase,
  request: MusicBrainzLocalRecordingLookupRequest,
  deadline: number,
  progress: Progress,
) {
  await session.query('begin')
  await limitStatements(session, deadline)
  const source = await readMusicBrainzLocalExport(session)
  if (!source) {
    throw new Error('The local MusicBrainz database has no export record')
  }
  const found = await matchMusicBrainzLocalRecordingIdentifiers(
    session,
    idRows(request),
    { limit: MUSICBRAINZ_LOCAL_LOOKUP_RECORDING_LIMIT },
  )
  const names = nameRows(request, found)
  progress.exportName = source.exportName
  progress.ids = { found, named: new Set(names.map((row) => row.key)) }
  for (let start = 0; start < names.length; start += nameChunkSize) {
    if (performance.now() >= deadline) break
    await limitStatements(session, deadline)
    const chunk = names.slice(start, start + nameChunkSize)
    // Twice the limit: a name can match again the recordings the MBID found,
    // and those are listed once.
    const matched = await matchMusicBrainzLocalRecordingIdentifiers(
      session,
      chunk,
      { limit: MUSICBRAINZ_LOCAL_LOOKUP_RECORDING_LIMIT * 2 },
    )
    for (const row of chunk) {
      progress.names.set(
        row.key,
        matched.get(row.key) ?? { matched: 0, recordings: [] },
      )
    }
  }
  await session.query('commit')
}

async function run(
  sessions: MusicBrainzLocalLookupSessions,
  request: MusicBrainzLocalRecordingLookupRequest,
  deadline: number,
  progress: Progress,
) {
  const session = await sessions.connect()
  if (performance.now() >= deadline) {
    session.release()
    return
  }
  try {
    await answer(session, request, deadline, progress)
  } catch (error) {
    const reusable = await session.query('rollback').then(
      () => true,
      () => false,
    )
    session.release(!reusable)
    throw error
  }
  session.release()
}

function results(
  request: MusicBrainzLocalRecordingLookupRequest,
  ids: NonNullable<Progress['ids']>,
  names: Answers,
) {
  return request.inputs.map((input, index) => {
    const key = String(index)
    const byId = ids.found.get(key)
    const byName = names.get(key)
    const listed = new Set(byId?.recordings.map((recording) => recording.mbid))
    const named = byName?.recordings ?? []
    const added = named.filter((recording) => !listed.has(recording.mbid))
    const matched =
      (byId?.matched ?? 0) +
      (byName?.matched ?? 0) -
      (named.length - added.length)
    const recordings = [...(byId?.recordings ?? []), ...added].slice(
      0,
      MUSICBRAINZ_LOCAL_LOOKUP_RECORDING_LIMIT,
    )
    return {
      key: input.key,
      // A key whose name was not reached is skipped even when its MBID found
      // a recording: the name may still add one that carries a code.
      outcome:
        ids.named.has(key) && !byName
          ? ('skipped' as const)
          : recordings.length > 0
            ? ('matched' as const)
            : ('unmatched' as const),
      truncated: matched > MUSICBRAINZ_LOCAL_LOOKUP_RECORDING_LIMIT,
      recordings,
    }
  })
}

/**
 * Answers a lookup from the local database within the request's deadline.
 * MBIDs are answered first, in one statement; names follow in chunks while
 * time remains. When the deadline comes after the MBIDs, the keys whose name
 * was not yet tried are `skipped` and list what their MBID found; before
 * that, or on any failure, nothing is answered and the result is
 * `unavailable`.
 */
export async function answerMusicBrainzLocalRecordingLookup(
  sessions: MusicBrainzLocalLookupSessions,
  request: MusicBrainzLocalRecordingLookupRequest,
): Promise<MusicBrainzLocalRecordingLookupResult> {
  const started = performance.now()
  const progress: Progress = { exportName: null, ids: null, names: new Map() }
  let timer: ReturnType<typeof setTimeout> | undefined
  const expired = new Promise<'expired'>((resolve) => {
    timer = setTimeout(() => {
      resolve('expired')
    }, request.timeoutMs)
  })
  // Each statement's timeout is what was left of the deadline when its step
  // began, so work still running when the timer wins is cancelled by the
  // server soon after and releases its session.
  const ended = await Promise.race([
    run(sessions, request, started + request.timeoutMs, progress).then(
      () => 'finished' as const,
      (error: unknown) => ({ error }),
    ),
    expired,
  ])
  clearTimeout(timer)
  if (typeof ended === 'object') {
    const code = errorCode(ended.error)
    if (code !== statementCancelled) {
      if (code !== undefined && unreachableCodes.has(code)) {
        return unavailable('unreachable')
      }
      console.error(
        `Local MusicBrainz lookup failed${code ? ` (${code})` : ''}.`,
      )
      return unavailable('error')
    }
  }
  if (progress.exportName === null || progress.ids === null) {
    return unavailable('timeout')
  }
  return {
    status: 'ok',
    exportName: progress.exportName,
    elapsedMs: Math.round(performance.now() - started),
    results: results(request, progress.ids, new Map(progress.names)),
  }
}

let localSessions: MusicBrainzLocalLookupSessions | undefined

/** The lookup service's client; on Workers, one per isolate. */
const remote = createMusicBrainzLocalRemoteLookup()

/** Sessions on the local database, where this runtime has one configured. */
function localDatabase() {
  const url =
    env.RUNTIME_KIND === 'node' ? env.MUSICBRAINZ_LOCAL_DATABASE_URL : undefined
  return url ? (localSessions ??= musicBrainzLocalLookupPool(url)) : undefined
}

/**
 * The transport of this runtime: the local database where one is configured,
 * else the lookup service where the hosted runtime supplies a carrier for it.
 */
function transport(
  observe?: MusicBrainzLookupObserver,
): MusicBrainzLocalRecordingLookupTransport {
  const sessions = localDatabase()
  if (sessions) {
    return (request) => answerMusicBrainzLocalRecordingLookup(sessions, request)
  }
  const carrier = musicBrainzLocalLookupCarrier()
  if (carrier) return (request) => remote.lookup(carrier, request, observe)
  return () => Promise.resolve(unavailable('not-configured'))
}

/** How long a status check may wait for the local database. */
const statusTimeoutMs = 1_000

/**
 * Whether this runtime can answer lookups now, and from which export. It
 * checks every time: in-process by reading the export, through the service by
 * a status probe.
 */
export async function readMusicBrainzLocalLookupStatus(): Promise<MusicBrainzLocalLookupStatus> {
  const started = performance.now()
  const elapsedMs = () => Math.round(performance.now() - started)
  const sessions = localDatabase()
  if (sessions) {
    const read = await answerMusicBrainzLocalRecordingLookup(sessions, {
      inputs: [],
      timeoutMs: statusTimeoutMs,
    })
    return {
      configured: true,
      carrier: 'local',
      reachable: read.status === 'ok',
      reason: read.status === 'ok' ? null : read.reason,
      exportName: read.status === 'ok' ? read.exportName : null,
      contractVersion: MUSICBRAINZ_LOCAL_LOOKUP_CONTRACT_VERSION,
      buildCommit: null,
      elapsedMs: elapsedMs(),
    }
  }
  const carrier = musicBrainzLocalLookupCarrier()
  if (!carrier) {
    return {
      configured: false,
      carrier: null,
      reachable: false,
      reason: 'not-configured',
      exportName: null,
      contractVersion: null,
      buildCommit: null,
      elapsedMs: elapsedMs(),
    }
  }
  const probed = await remote.status(carrier)
  return {
    configured: true,
    carrier: 'service',
    reachable: probed.ok,
    reason: probed.ok ? null : probed.reason,
    exportName: probed.ok ? probed.status.exportName : null,
    contractVersion: probed.ok ? probed.status.contractVersion : null,
    buildCommit: probed.ok ? probed.status.buildCommit : null,
    elapsedMs: elapsedMs(),
  }
}

/**
 * Looks up tracks in the local MusicBrainz database and answers, for each,
 * the recordings it matches with their ISRCs, length and Spotify and TIDAL
 * track IDs. It answers within `timeoutMs` and throws only for invalid input:
 * a runtime without the database, or one that cannot reach it, gets
 * `unavailable`.
 */
export async function lookupMusicBrainzLocalRecordings(
  inputs: readonly MusicBrainzLocalRecordingLookupInput[],
  options: { timeoutMs?: number; observe?: MusicBrainzLookupObserver } = {},
): Promise<MusicBrainzLocalRecordingLookupResult> {
  const request = MusicBrainzLocalRecordingLookupRequestSchema.parse({
    inputs,
    timeoutMs: options.timeoutMs,
  })
  return transport(options.observe)(request)
}
