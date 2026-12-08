import { AsyncLocalStorage } from 'node:async_hooks'
import { clearTimeout, setTimeout } from 'node:timers'
import type {
  ConnectLeaveInput,
  ConnectLeftover,
  ConnectLeftoversInput,
  ConnectLeftoversResult,
  PlaybackReleaseInput,
  PlaybackSyncInput,
  PlaybackSyncResult,
  SavedPlayback,
} from '@repo/schemas/playback'
import type {
  PlaybackDiagnostic,
  PlaybackDiagnosticInput,
  PlaybackDiagnosticsAppendInput,
  PlaybackDiagnosticsResult,
} from '@repo/schemas/playback-diagnostics'
import { env } from '@/env'
import { ServerError } from '@/lib/error'
import { updatePlaybackDiagnostics } from './playback-diagnostics'
import {
  acceptedPlaybackDiagnostic,
  observedConnectDiagnostics,
} from './playback-session-diagnostics'
import {
  canDispatchSonos,
  connectRun,
  EMPTY_PLAYBACK_SESSION,
  hasConnectPlanChange,
  leaveConnectPlayback,
  releasePlaybackSession,
  syncPlaybackSession,
  transfersConnectAlbum,
  type PlaybackReleaseResult,
  type PlaybackSessionRecord,
} from './playback-session'
import {
  connectLeftovers,
  emptyConnectJournal,
  runConnectQueue,
  type ConnectJournal,
  type ConnectLeaveReason,
} from './spotify-connect-queue'

export const CONNECT_QUEUE_RETRY_MS = 30_000

/** The timeline entry for a queue the server stopped running. */
export function connectLeftDiagnostic(
  reason: ConnectLeaveReason,
  at: number,
): PlaybackDiagnosticInput {
  return {
    attemptId: crypto.randomUUID(),
    at,
    browser: 'other',
    stage: 'connect',
    target: 'spotify',
    reason,
  }
}

/** Serializes Spotify work for an account while browser edits continue. */
export class ConnectQueueWorker {
  private active?: {
    run: string
    controller: AbortController
    done: Promise<void>
  }

  get busy() {
    return this.active !== undefined
  }

  start(run: string, execute: (signal: AbortSignal) => Promise<void>) {
    const controller = new AbortController()
    const done = Promise.resolve()
      .then(() => execute(controller.signal))
      .finally(() => {
        this.active = undefined
      })
    this.active = { run, controller, done }
    return done
  }

  invalidate() {
    this.active?.controller.abort()
  }

  async drain(run: string) {
    if (this.active?.run === run) await this.active.done.catch(() => undefined)
  }
}

/** Keeps one shared playback session per signed-in user. */
export interface PlaybackSessions {
  sync(userId: string, input: PlaybackSyncInput): Promise<PlaybackSyncResult>
  canDispatchSonos(userId: string, clientId: string | null): Promise<boolean>
  release(
    userId: string,
    input: PlaybackReleaseInput,
  ): Promise<PlaybackReleaseResult>
  leaveConnect(userId: string, input: ConnectLeaveInput): Promise<void>
  /**
   * Ends the running queue for a new start and hands over what this app left
   * in Spotify's queue, for the starting page to skip.
   */
  takeConnectLeftovers(
    userId: string,
    input: ConnectLeftoversInput,
  ): Promise<ConnectLeftoversResult>
  appendDiagnostics(
    userId: string,
    input: PlaybackDiagnosticInput[],
  ): Promise<void>
  readDiagnostics(userId: string): Promise<PlaybackDiagnosticsResult>
}

type MemoryPlaybackAccount = {
  record: PlaybackSessionRecord
  retired: Set<string>
  connect: { run: string; journal: ConnectJournal } | null
  leftovers: ConnectLeftover[]
  timer?: ReturnType<typeof setTimeout>
  worker: ConnectQueueWorker
}

/** Sessions held in this process; for the Node runtime and tests. */
export function createMemoryPlaybackSessions(
  now: () => number = Date.now,
  reconcile: typeof runConnectQueue = runConnectQueue,
): PlaybackSessions {
  const accounts = new Map<string, MemoryPlaybackAccount>()
  const diagnostics = new Map<string, PlaybackDiagnostic[]>()

  function accountFor(userId: string) {
    const existing = accounts.get(userId)
    if (existing) return existing
    const account: MemoryPlaybackAccount = {
      record: EMPTY_PLAYBACK_SESSION,
      retired: new Set(),
      connect: null,
      leftovers: [],
      worker: new ConnectQueueWorker(),
    }
    accounts.set(userId, account)
    return account
  }

  function schedule(
    userId: string,
    account: MemoryPlaybackAccount,
    delay: number,
  ) {
    if (!account.connect || account.timer || account.worker.busy) return
    account.timer = setTimeout(() => {
      account.timer = undefined
      const { connect, record } = account
      const state = record.state
      if (!connect || !state || connectRun(state) !== connect.run) return
      let next: number | null = CONNECT_QUEUE_RETRY_MS
      let revision = record.revision
      let current = state
      const commit = async (
        saved: SavedPlayback,
        journal: ConnectJournal,
        left?: ConnectLeaveReason,
      ) => {
        if (account.connect !== connect || account.record.revision !== revision)
          return false
        const previous = account.record
        const before = connect.journal
        if (saved !== current) {
          current = saved
          revision += 1
          account.record = { ...account.record, revision, state: saved }
        }
        if (connectRun(saved) !== connect.run) {
          account.leftovers = connectLeftovers(
            account.leftovers,
            connect.journal,
          )
          account.retired.add(connect.run)
          account.connect = null
        } else connect.journal = journal
        const at = now()
        const events = observedConnectDiagnostics(
          previous,
          account.record,
          before,
          journal,
          at,
        )
        if (left && account.connect === null)
          events.push(connectLeftDiagnostic(left, at))
        if (events.length) recordDiagnostics(userId, events)
        return true
      }
      const work = account.worker.start(connect.run, async (signal) => {
        try {
          next = await reconcile(userId, state, connect.journal, commit, signal)
        } catch {
          // A persisted intent is reconciled before retrying an uncertain write.
        }
      })
      void work.then(() => {
        if (account.connect !== connect || account.record.revision !== revision)
          next = 0
        if (next !== null) schedule(userId, account, next)
      })
    }, delay)
    account.timer.unref()
  }

  function save(
    userId: string,
    account: MemoryPlaybackAccount,
    record: PlaybackSessionRecord,
  ) {
    const previous = account.record
    account.record = record
    if (previous.revision === record.revision) return
    account.worker.invalidate()
    const before = previous.state?.connectRun
    const after = connectRun(record.state)
    if (before && before !== after) account.retired.add(before)
    if (account.connect?.run !== after) {
      clearTimeout(account.timer)
      account.timer = undefined
      const prior = account.connect?.journal ?? null
      const carried =
        prior?.current && transfersConnectAlbum(previous.state, record.state)
          ? prior
          : null
      if (!carried)
        account.leftovers = connectLeftovers(account.leftovers, prior)
      account.connect = after
        ? {
            run: after,
            journal: carried
              ? { ...carried, run: after, beganAt: now() }
              : emptyConnectJournal(),
          }
        : null
    } else if (after && hasConnectPlanChange(previous.state, record.state)) {
      clearTimeout(account.timer)
      account.timer = undefined
    }
    schedule(userId, account, 0)
    const diagnostic = acceptedPlaybackDiagnostic(previous, record, now())
    if (diagnostic) recordDiagnostics(userId, [diagnostic])
  }

  function recordDiagnostics(userId: string, input: PlaybackDiagnosticInput[]) {
    const { events } = updatePlaybackDiagnostics(
      diagnostics.get(userId) ?? [],
      now(),
      input,
    )
    diagnostics.set(userId, events)
  }

  return {
    async canDispatchSonos(userId, clientId) {
      return canDispatchSonos(
        accounts.get(userId)?.record ?? EMPTY_PLAYBACK_SESSION,
        clientId,
        now(),
      )
    },
    async sync(userId, input) {
      const account = accountFor(userId)
      const run = input.state?.connectRun
      const next = syncPlaybackSession(
        account.record,
        input,
        now(),
        run !== undefined && account.retired.has(run),
      )
      save(userId, account, next.stored)
      return next.result
    },
    async release(userId, input) {
      const account = accountFor(userId)
      const run = input.state?.connectRun
      const next = releasePlaybackSession(
        account.record,
        input,
        now(),
        run !== undefined && account.retired.has(run),
      )
      save(userId, account, next.stored)
      return next.result
    },
    async leaveConnect(userId, input) {
      const account = accountFor(userId)
      account.retired.add(input.run)
      save(userId, account, leaveConnectPlayback(account.record, input))
      await account.worker.drain(input.run)
    },
    async takeConnectLeftovers(userId, input) {
      const account = accountFor(userId)
      const run = account.record.state?.connectRun
      if (input.run) account.retired.add(input.run)
      if (run) {
        account.retired.add(run)
        save(userId, account, leaveConnectPlayback(account.record, { run }))
        await account.worker.drain(run)
      }
      const tracks = account.leftovers
      account.leftovers = []
      return { tracks }
    },
    async appendDiagnostics(userId, input) {
      recordDiagnostics(userId, input)
    },
    async readDiagnostics(userId) {
      const { events } = updatePlaybackDiagnostics(
        diagnostics.get(userId) ?? [],
        now(),
        [],
      )
      if (events.length) diagnostics.set(userId, events)
      else diagnostics.delete(userId)
      return { events }
    },
  }
}

const runtimeSessions = new AsyncLocalStorage<PlaybackSessions>()
const memorySessions = createMemoryPlaybackSessions()

export function withPlaybackSessions<T>(
  sessions: PlaybackSessions,
  execute: () => T,
): T {
  return runtimeSessions.run(sessions, execute)
}

function playbackSessions(): PlaybackSessions {
  const sessions = runtimeSessions.getStore()
  if (sessions) return sessions
  if (env.RUNTIME_KIND === 'cloudflare')
    throw new ServerError({
      statusCode: 503,
      message: 'Playback sessions unavailable',
    })
  return memorySessions
}

export function syncUserPlayback(userId: string, input: PlaybackSyncInput) {
  return playbackSessions().sync(userId, input)
}

export function canUserDispatchSonos(userId: string, clientId: string | null) {
  return playbackSessions().canDispatchSonos(userId, clientId)
}

export function releaseUserPlayback(
  userId: string,
  input: PlaybackReleaseInput,
) {
  return playbackSessions().release(userId, input)
}

export function leaveUserConnectPlayback(
  userId: string,
  input: ConnectLeaveInput,
) {
  return playbackSessions().leaveConnect(userId, input)
}

export function takeUserConnectLeftovers(
  userId: string,
  input: ConnectLeftoversInput,
) {
  return playbackSessions().takeConnectLeftovers(userId, input)
}

export function appendUserPlaybackDiagnostics(
  userId: string,
  input: PlaybackDiagnosticsAppendInput,
) {
  return playbackSessions().appendDiagnostics(
    userId,
    'events' in input ? input.events : [input],
  )
}

export function readUserPlaybackDiagnostics(userId: string) {
  return playbackSessions().readDiagnostics(userId)
}
