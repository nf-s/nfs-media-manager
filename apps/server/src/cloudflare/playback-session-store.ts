import { DurableObject } from 'cloudflare:workers'
import { z } from 'zod'
import {
  ConnectLeftoverSchema,
  SavedPlaybackSchema,
  SharedSonosRoomsReportSchema,
  SharedSonosRoomsStateSchema,
  type ConnectLeaveInput,
  type ConnectLeftoversInput,
  type PlaybackReleaseInput,
  type PlaybackSyncInput,
  type SavedPlayback,
} from '@repo/schemas/playback'
import {
  PlaybackDiagnosticsResultSchema,
  type PlaybackDiagnosticInput,
} from '@repo/schemas/playback-diagnostics'
import {
  PLAYBACK_DIAGNOSTIC_RETENTION_MS,
  updatePlaybackDiagnostics,
} from '@/services/playback-diagnostics'
import {
  acceptedPlaybackDiagnostic,
  observedConnectDiagnostics,
} from '@/services/playback-session-diagnostics'
import {
  canDispatchSonos,
  connectRun,
  EMPTY_PLAYBACK_SESSION,
  hasConnectPlanChange,
  leaveConnectPlayback,
  PlaybackDriverSchema,
  PlaybackSessionSonosSchema,
  releasePlaybackSession,
  syncPlaybackSession,
  transfersConnectAlbum,
  type PlaybackSessionRecord,
} from '@/services/playback-session'
import {
  CONNECT_QUEUE_RETRY_MS,
  connectLeftDiagnostic,
  ConnectQueueWorker,
} from '@/services/playback-session-store'
import {
  ConnectJournalSchema,
  connectLeftovers,
  emptyConnectJournal,
  runConnectQueue,
  type ConnectJournal,
  type ConnectLeaveReason,
} from '@/services/spotify-connect-queue'
import { withCloudDatabase } from './db'

const LEASE_KEY = 'lease'
const SONOS_KEY = 'sonos'
const SONOS_ROOMS_KEY = 'sonos-rooms'
const STATE_KEY = 'state'
const DIAGNOSTICS_KEY = 'playback-diagnostics'
const DIAGNOSTICS_DUE_KEY = 'playback-diagnostics-due'
const CONNECT_KEY = 'spotify-connect'
const CONNECT_JOURNAL_KEY = 'spotify-connect-journal'
const CONNECT_LEFTOVERS_KEY = 'spotify-connect-leftovers'
const CONNECT_RECOVERY_MS = 120_000
/** Characters per stored value; well under the per-value storage limit. */
const PART_LENGTH = 500_000
const MAX_PARTS = 64

const LeaseSchema = z
  .object({
    revision: z.number().int().nonnegative(),
    driver: PlaybackDriverSchema.nullable(),
  })
  .strict()

const PartsSchema = z.number().int().nonnegative().max(MAX_PARTS)
const SonosMetadataSchema = PlaybackSessionSonosSchema.omit({
  rooms: true,
}).extend({
  requested: SharedSonosRoomsStateSchema.shape.requested,
})
const ConnectScheduleSchema = z.object({
  userId: z.string(),
  run: z.string(),
  dueAt: z.number().nullable(),
})
type ConnectSchedule = z.infer<typeof ConnectScheduleSchema>
const ConnectLeftoversSchema = z.array(ConnectLeftoverSchema)

function retiredKey(run: string) {
  return `spotify-connect-retired:${run}`
}

function storedJson<T>(json: unknown, schema: z.ZodType<T>): T | null {
  if (typeof json !== 'string') return null
  try {
    const state = schema.safeParse(JSON.parse(json))
    return state.success ? state.data : null
  } catch {
    return null
  }
}

async function readParts<T>(
  storage: DurableObjectStorage | DurableObjectTransaction,
  key: string,
  schema: z.ZodType<T>,
): Promise<T | null> {
  const count = PartsSchema.safeParse(await storage.get(`${key}-parts`))
  if (!count.success || count.data === 0) return null
  let json = ''
  for (let index = 0; index < count.data; index++) {
    const part = await storage.get(`${key}-${index}`)
    if (typeof part !== 'string') return null
    json += part
  }
  return storedJson(json, schema)
}

async function writeParts(
  tx: DurableObjectTransaction,
  key: string,
  data: object | null,
) {
  const json = data === null ? '' : JSON.stringify(data)
  const parts = Math.ceil(json.length / PART_LENGTH)
  if (parts > MAX_PARTS)
    throw new Error('Playback state exceeds the stored size limit')
  const countKey = `${key}-parts`
  const stored = PartsSchema.safeParse((await tx.get(countKey)) ?? 0)
  const stale = stored.success ? stored.data : MAX_PARTS
  for (let index = 0; index < parts; index++)
    await tx.put(
      `${key}-${index}`,
      json.slice(index * PART_LENGTH, (index + 1) * PART_LENGTH),
    )
  for (let index = parts; index < stale; index++)
    await tx.delete(`${key}-${index}`)
  await tx.put(countKey, parts)
}

function sameLease(a: PlaybackSessionRecord, b: PlaybackSessionRecord) {
  return (
    a.revision === b.revision &&
    a.driver?.clientId === b.driver?.clientId &&
    a.driver?.name === b.driver?.name &&
    a.driver?.expiresAt === b.driver?.expiresAt
  )
}

/**
 * One account's shared playback session. The lease and revision are saved on
 * every change; the state, which can be large, only when the revision moves.
 */
export class PlaybackSessionStore extends DurableObject<CloudflareBindings> {
  private record: PlaybackSessionRecord | undefined
  private readonly connectWorker = new ConnectQueueWorker()

  sync(userId: string, input: PlaybackSyncInput) {
    return this.update(
      (stored, retired) =>
        syncPlaybackSession(stored, input, Date.now(), retired),
      { userId, proposedRun: input.state?.connectRun },
    )
  }

  canDispatchSonos(clientId: string | null) {
    return this.ctx.blockConcurrencyWhile(async () => {
      const stored = this.record ?? (await this.load())
      this.record = stored
      return canDispatchSonos(stored, clientId, Date.now())
    })
  }

  release(userId: string, input: PlaybackReleaseInput) {
    return this.update(
      (stored, retired) =>
        releasePlaybackSession(stored, input, Date.now(), retired),
      { userId, proposedRun: input.state?.connectRun },
    )
  }

  async leaveConnect(input: ConnectLeaveInput) {
    await this.update(
      (stored) => ({
        stored: leaveConnectPlayback(stored, input),
        result: undefined,
      }),
      { retireRun: input.run },
    )
    await this.connectWorker.drain(input.run)
  }

  async takeConnectLeftovers(input: ConnectLeftoversInput) {
    const run = await this.update(
      (stored) => {
        const run = stored.state?.connectRun
        return {
          stored: run ? leaveConnectPlayback(stored, { run }) : stored,
          result: run,
        }
      },
      { retireRun: input.run },
    )
    if (run) await this.connectWorker.drain(run)
    return this.ctx.storage.transaction(async (tx) => {
      const tracks =
        storedJson(
          await tx.get(CONNECT_LEFTOVERS_KEY),
          ConnectLeftoversSchema,
        ) ?? []
      if (tracks.length) await tx.delete(CONNECT_LEFTOVERS_KEY)
      return { tracks }
    })
  }

  async appendDiagnostics(input: PlaybackDiagnosticInput[]) {
    await this.updateDiagnostics(input)
  }

  readDiagnostics() {
    return this.updateDiagnostics()
  }

  async alarm() {
    await this.updateDiagnostics([], false)
    const work = await this.ctx.blockConcurrencyWhile(async () => {
      if (this.connectWorker.busy) return
      const connect = await this.readConnect(this.ctx.storage)
      if (!connect || connect.dueAt === null || connect.dueAt > Date.now())
        return
      const record = this.record ?? (await this.load())
      this.record = record
      const state = record.state
      const journal = await readParts(
        this.ctx.storage,
        CONNECT_JOURNAL_KEY,
        ConnectJournalSchema,
      )
      if (!state || connectRun(state) !== connect.run || !journal) {
        // A lost journal cannot establish whether Spotify accepted an append.
        const stopped =
          state?.connectRun === connect.run
            ? {
                ...record,
                revision: record.revision + 1,
                state: { ...state, connectRun: undefined, session: null },
              }
            : record
        await this.ctx.storage.transaction(async (tx) => {
          await this.clearConnect(tx)
          await tx.put(retiredKey(connect.run), true)
          await this.save(tx, record, stopped)
        })
        this.record = stopped
        return
      }
      // Keep a wake if the object is reset after a checkpoint but before the
      // Spotify response or the next schedule can be stored.
      await this.ctx.storage.transaction(async (tx) => {
        await this.writeConnect(tx, {
          ...connect,
          dueAt: Date.now() + CONNECT_RECOVERY_MS,
        })
        await this.scheduleAlarm(tx)
      })
      return {
        done: this.connectWorker.start(connect.run, (signal) =>
          this.runConnect(record.revision, state, connect, journal, signal),
        ),
      }
    })
    await work?.done
    await this.ctx.storage.transaction((tx) => this.scheduleAlarm(tx))
  }

  private async runConnect(
    revision: number,
    state: SavedPlayback,
    connect: ConnectSchedule,
    journal: ConnectJournal,
    signal: AbortSignal,
  ) {
    let observed = journal
    const commit = (
      saved: SavedPlayback,
      journal: ConnectJournal,
      left?: ConnectLeaveReason,
    ) =>
      this.ctx.blockConcurrencyWhile(async () => {
        const previous = this.record ?? (await this.load())
        if (
          previous.revision !== revision ||
          connectRun(previous.state) !== connect.run
        )
          return false
        const next =
          saved === previous.state
            ? previous
            : { ...previous, revision: revision + 1, state: saved }
        const committed = await this.ctx.storage.transaction(async (tx) => {
          const active = await this.readConnect(tx)
          if (active?.run !== connect.run) return false
          await this.save(tx, previous, next)
          if (connectRun(saved) === connect.run) {
            await writeParts(tx, CONNECT_JOURNAL_KEY, journal)
          } else {
            await this.clearConnect(tx)
            await tx.put(retiredKey(connect.run), true)
            await this.scheduleAlarm(tx)
          }
          return true
        })
        if (!committed) return false
        this.record = next
        revision = next.revision
        const at = Date.now()
        const events = observedConnectDiagnostics(
          previous,
          next,
          observed,
          journal,
          at,
        )
        observed = journal
        if (left && connectRun(saved) !== connect.run)
          events.push(connectLeftDiagnostic(left, at))
        this.recordDiagnosticsLater(events)
        return true
      })
    let delay: number | null = CONNECT_QUEUE_RETRY_MS
    try {
      delay = await withCloudDatabase(() =>
        runConnectQueue(connect.userId, state, journal, commit, signal),
      )
    } catch {
      // A persisted intent is reconciled before retrying an uncertain write.
    }
    await this.ctx.blockConcurrencyWhile(async () => {
      const record = this.record ?? (await this.load())
      await this.ctx.storage.transaction(async (tx) => {
        const active = await this.readConnect(tx)
        if (active?.run !== connect.run) return
        const dueAt =
          record.revision !== revision
            ? Date.now()
            : delay === null
              ? null
              : Date.now() + delay
        await this.writeConnect(tx, { ...active, dueAt })
        await this.scheduleAlarm(tx)
      })
    })
  }

  private recordDiagnosticsLater(events: PlaybackDiagnosticInput[]) {
    if (!events.length) return
    // Start the diagnostic transaction after the state commit has returned.
    // Its storage writes must stay off the queue's response path.
    this.ctx.waitUntil(
      new Promise<void>((resolve) => setTimeout(resolve, 0))
        .then(() => this.updateDiagnostics(events))
        .catch(() => undefined),
    )
  }

  private updateDiagnostics(
    input: PlaybackDiagnosticInput[] = [],
    reschedule = true,
  ) {
    return this.ctx.storage.transaction(async (tx) => {
      const due = await tx.get<number | null>(DIAGNOSTICS_DUE_KEY)
      if (
        !reschedule &&
        (due === null || (due !== undefined && due > Date.now()))
      )
        return { events: [] }
      const stored = await tx.get(DIAGNOSTICS_KEY)
      const previous =
        storedJson(stored, PlaybackDiagnosticsResultSchema)?.events ?? []
      const { events, changed } = updatePlaybackDiagnostics(
        previous,
        Date.now(),
        input,
      )
      if (changed && events.length)
        await tx.put(DIAGNOSTICS_KEY, JSON.stringify({ events }))
      else if (!events.length && stored !== undefined)
        await tx.delete(DIAGNOSTICS_KEY)
      const expiry = events.length
        ? Math.min(...events.map((event) => event.receivedAt)) +
          PLAYBACK_DIAGNOSTIC_RETENTION_MS
        : null
      if (due !== expiry) await tx.put(DIAGNOSTICS_DUE_KEY, expiry)
      if (reschedule) await this.scheduleAlarm(tx)
      return { events }
    })
  }

  private readConnect(
    storage: DurableObjectStorage | DurableObjectTransaction,
  ) {
    return storage
      .get(CONNECT_KEY)
      .then((value) => storedJson(value, ConnectScheduleSchema))
  }

  private writeConnect(
    tx: DurableObjectTransaction,
    schedule: ConnectSchedule,
  ) {
    return tx.put(CONNECT_KEY, JSON.stringify(schedule))
  }

  /** Forgets the run, keeping what it left in Spotify's queue. */
  private async clearConnect(tx: DurableObjectTransaction) {
    await this.keepLeftovers(tx)
    await tx.delete(CONNECT_KEY)
    await writeParts(tx, CONNECT_JOURNAL_KEY, null)
  }

  private async keepLeftovers(tx: DurableObjectTransaction) {
    const kept =
      storedJson(await tx.get(CONNECT_LEFTOVERS_KEY), ConnectLeftoversSchema) ??
      []
    const next = connectLeftovers(
      kept,
      await readParts(tx, CONNECT_JOURNAL_KEY, ConnectJournalSchema),
    )
    if (next !== kept) await tx.put(CONNECT_LEFTOVERS_KEY, JSON.stringify(next))
  }

  private async scheduleAlarm(tx: DurableObjectTransaction) {
    const connect = await this.readConnect(tx)
    let diagnosticsAt = await tx.get<number | null>(DIAGNOSTICS_DUE_KEY)
    if (diagnosticsAt === undefined) {
      const stored = await tx.get(DIAGNOSTICS_KEY)
      const events =
        storedJson(stored, PlaybackDiagnosticsResultSchema)?.events ?? []
      diagnosticsAt = events.length
        ? Math.min(...events.map((event) => event.receivedAt)) +
          PLAYBACK_DIAGNOSTIC_RETENTION_MS
        : null
      await tx.put(DIAGNOSTICS_DUE_KEY, diagnosticsAt)
    }
    const connectAt = connect?.dueAt ?? null
    const next =
      connectAt === null
        ? diagnosticsAt
        : diagnosticsAt === null
          ? connectAt
          : Math.min(connectAt, diagnosticsAt)
    if ((await tx.getAlarm()) === next) return
    if (next === null) await tx.deleteAlarm()
    else await tx.setAlarm(next)
  }

  private update<T>(
    change: (
      stored: PlaybackSessionRecord,
      retired: boolean,
    ) => {
      stored: PlaybackSessionRecord
      result: T
    },
    options: { userId?: string; proposedRun?: string; retireRun?: string },
  ): Promise<T> {
    return this.ctx.blockConcurrencyWhile(async () => {
      const previous = this.record ?? (await this.load())
      const { userId, proposedRun, retireRun } = options
      const retired =
        proposedRun !== undefined &&
        proposedRun !== previous.state?.connectRun &&
        (await this.ctx.storage.get(retiredKey(proposedRun))) === true
      const next = change(previous, retired)
      const changed = next.stored.revision !== previous.revision
      if (
        retireRun ||
        !sameLease(previous, next.stored) ||
        previous.sonos !== next.stored.sonos
      )
        await this.ctx.storage.transaction(async (tx) => {
          if (retireRun) await tx.put(retiredKey(retireRun), true)
          await this.save(tx, previous, next.stored)
          if (changed)
            await this.updateConnectSchedule(tx, previous, next.stored, userId)
        })
      if (changed) this.connectWorker.invalidate()
      this.record = next.stored
      if (changed) {
        const diagnostic = acceptedPlaybackDiagnostic(
          previous,
          next.stored,
          Date.now(),
        )
        if (diagnostic) this.recordDiagnosticsLater([diagnostic])
      }
      return next.result
    })
  }

  private async updateConnectSchedule(
    tx: DurableObjectTransaction,
    previous: PlaybackSessionRecord,
    next: PlaybackSessionRecord,
    userId: string | undefined,
  ) {
    const before = previous.state?.connectRun
    const after = connectRun(next.state)
    if (!before && !after) return
    if (before && before !== after) await tx.put(retiredKey(before), true)
    const connect = await this.readConnect(tx)
    if (connect && connect.run === after) {
      if (
        connect.dueAt !== null &&
        !hasConnectPlanChange(previous.state, next.state)
      )
        return
      await this.writeConnect(tx, { ...connect, dueAt: Date.now() })
    } else if (after && userId) {
      await this.writeConnect(tx, {
        userId,
        run: after,
        dueAt: Date.now(),
      })
      const prior = transfersConnectAlbum(previous.state, next.state)
        ? await readParts(tx, CONNECT_JOURNAL_KEY, ConnectJournalSchema)
        : null
      if (prior?.current) {
        await writeParts(tx, CONNECT_JOURNAL_KEY, {
          ...prior,
          run: after,
          beganAt: Date.now(),
        })
      } else {
        await this.keepLeftovers(tx)
        await writeParts(tx, CONNECT_JOURNAL_KEY, emptyConnectJournal())
      }
    } else if (connect) {
      await this.clearConnect(tx)
    } else return
    await this.scheduleAlarm(tx)
  }

  /**
   * Reads the stored record. Anything saved under an earlier contract, or
   * left incomplete, is dropped rather than failing every later exchange.
   */
  private async load(): Promise<PlaybackSessionRecord> {
    const storage = this.ctx.storage
    const [leaseValue, sonosValue, roomsValue] = await Promise.all([
      storage.get(LEASE_KEY),
      storage.get(SONOS_KEY),
      storage.get(SONOS_ROOMS_KEY),
    ])
    const lease = LeaseSchema.safeParse(leaseValue)
    const metadata = storedJson(sonosValue, SonosMetadataSchema)
    const completed = storedJson(roomsValue, SharedSonosRoomsReportSchema)
    const shared =
      metadata || completed
        ? {
            sonos: {
              managed: metadata?.managed ?? false,
              clientId: metadata?.clientId ?? null,
              observed: metadata?.observed ?? null,
              rooms: {
                requested: Math.max(
                  metadata?.requested ?? 0,
                  completed?.id ?? 0,
                ),
                completed,
              },
            },
          }
        : {}
    if (!lease.success) return { ...EMPTY_PLAYBACK_SESSION, ...shared }
    const { revision, driver } = lease.data
    const state = await readParts(storage, STATE_KEY, SavedPlaybackSchema)
    return { revision, driver, state, ...shared }
  }

  private async save(
    tx: DurableObjectTransaction,
    previous: PlaybackSessionRecord,
    next: PlaybackSessionRecord,
  ) {
    if (next.revision !== previous.revision)
      await writeParts(tx, STATE_KEY, next.state)
    if (!sameLease(previous, next))
      await tx.put(LEASE_KEY, {
        revision: next.revision,
        driver: next.driver,
      })
    // Keep the completed list off the lease and observation write paths.
    if (next.sonos && previous.sonos !== next.sonos) {
      const { rooms, ...metadata } = next.sonos
      const before = previous.sonos
      if (
        metadata.managed !== before?.managed ||
        metadata.clientId !== before?.clientId ||
        metadata.observed !== before?.observed ||
        rooms.requested !== (before?.rooms.requested ?? 0)
      )
        await tx.put(
          SONOS_KEY,
          JSON.stringify({ ...metadata, requested: rooms.requested }),
        )
      if (rooms.completed && rooms.completed !== before?.rooms.completed)
        await tx.put(SONOS_ROOMS_KEY, JSON.stringify(rooms.completed))
    }
  }
}
