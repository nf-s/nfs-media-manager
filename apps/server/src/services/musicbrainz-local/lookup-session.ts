import {
  type MusicBrainzLocalLookupUnavailable,
  type MusicBrainzLocalLookupUnavailableReason,
} from '@repo/schemas/musicbrainz-local'
import { z } from 'zod'
import { type MusicBrainzLocalDatabase } from './database'

/** Where a lookup gets its session: a `pg` pool, or anything shaped like one. */
export type MusicBrainzLocalLookupSessions = {
  connect: () => Promise<
    MusicBrainzLocalDatabase & { release: (destroy?: boolean) => void }
  >
}

const retryAfterMs = {
  'not-configured': null,
  unreachable: 30_000,
  timeout: 0,
  'out-of-date': null,
  error: 30_000,
} satisfies Record<MusicBrainzLocalLookupUnavailableReason, number | null>

export function musicBrainzLocalLookupUnavailable(
  reason: MusicBrainzLocalLookupUnavailableReason,
): MusicBrainzLocalLookupUnavailable {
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

/** Gives the session's next statements what is left of the deadline. */
export async function limitMusicBrainzLocalLookupStatements(
  session: MusicBrainzLocalDatabase,
  deadline: number,
) {
  // Zero would switch the timeout off.
  const remaining = Math.max(1, Math.ceil(deadline - performance.now()))
  await session.query(`select set_config('statement_timeout', $1, true)`, [
    `${String(remaining)}ms`,
  ])
}

async function run(
  sessions: MusicBrainzLocalLookupSessions,
  deadline: number,
  answer: (
    session: MusicBrainzLocalDatabase,
    deadline: number,
  ) => Promise<void>,
) {
  const session = await sessions.connect()
  if (performance.now() >= deadline) {
    session.release()
    return
  }
  try {
    await session.query('begin')
    await limitMusicBrainzLocalLookupStatements(session, deadline)
    await answer(session, deadline)
    await session.query('commit')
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

/**
 * Runs `answer` on one session, in a transaction whose statements are limited
 * to the deadline, and returns when it ends or `timeoutMs` passes, whichever
 * comes first. `failure` is set when the database could not be reached or the
 * work failed; it is null when the work finished, and also when the deadline
 * came first, so the caller answers from what `answer` recorded by then.
 */
export async function withinMusicBrainzLocalLookupDeadline(
  sessions: MusicBrainzLocalLookupSessions,
  timeoutMs: number,
  answer: (
    session: MusicBrainzLocalDatabase,
    deadline: number,
  ) => Promise<void>,
): Promise<{
  started: number
  failure: MusicBrainzLocalLookupUnavailable | null
}> {
  const started = performance.now()
  let timer: ReturnType<typeof setTimeout> | undefined
  const expired = new Promise<'expired'>((resolve) => {
    timer = setTimeout(() => {
      resolve('expired')
    }, timeoutMs)
  })
  // Each statement's timeout is what was left of the deadline when its step
  // began, so work still running when the timer wins is cancelled by the
  // server soon after and releases its session.
  const ended = await Promise.race([
    run(sessions, started + timeoutMs, answer).then(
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
        return {
          started,
          failure: musicBrainzLocalLookupUnavailable('unreachable'),
        }
      }
      console.error(
        `Local MusicBrainz lookup failed${code ? ` (${code})` : ''}.`,
      )
      return { started, failure: musicBrainzLocalLookupUnavailable('error') }
    }
  }
  return { started, failure: null }
}
