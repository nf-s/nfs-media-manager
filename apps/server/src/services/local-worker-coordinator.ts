import { randomUUID, timingSafeEqual } from 'node:crypto'
import { z } from 'zod'
import {
  ProviderLocalWorkerModeSchema,
  type ProviderLocalWorkerMode,
  type ProviderLocalWorkerStatus,
} from '@repo/schemas/provider'
import {
  isLocalWorkerUrlAllowed,
  LocalWorkerPolicySchema,
  LocalWorkerResultSchema,
  LocalWorkerTaskSchema,
  type LocalWorkerPolicy,
  type LocalWorkerResult,
  type LocalWorkerTask,
} from '@repo/media-plugin-sdk/local-worker'
import { LOCAL_WORKER_DISPATCH_WINDOW_MS } from './provider-transport'

export const LOCAL_WORKER_HEARTBEAT_MS = 35000
const deliveryLeaseMs = 3000
const TokenHashSchema = z.string().regex(/^[a-f0-9]{64}$/)
const TaskStateSchema = z
  .object({
    task: LocalWorkerTaskSchema.refine(
      (task) => task.dispatchBefore < task.expiresAt,
    ),
    tokenHash: TokenHashSchema,
    phase: z.enum(['offered', 'consumed', 'started']),
    delivery: z
      .object({
        id: z.string().uuid(),
        retryAt: z.number().int().positive(),
        superseded: z
          .array(z.string().uuid())
          .max(
            Math.ceil(LOCAL_WORKER_DISPATCH_WINDOW_MS / deliveryLeaseMs) - 1,
          ),
      })
      .optional(),
    result: LocalWorkerResultSchema.nullable(),
  })
  .strict()
  .refine(
    ({ delivery, phase }) =>
      !delivery ||
      (phase !== 'offered' && !delivery.superseded.includes(delivery.id)),
  )
  .refine(
    (entry) =>
      entry.result === null ||
      (entry.result.id === entry.task.id &&
        entry.phase !== 'offered' &&
        (entry.result.kind !== 'response' || entry.phase === 'started')),
  )
const StateSchema = z
  .object({
    mode: ProviderLocalWorkerModeSchema.optional(),
    policy: LocalWorkerPolicySchema.nullable(),
    tokenHash: TokenHashSchema.nullable(),
    lastSeenAt: z.number().int().positive().nullable(),
    blocked: z.boolean(),
    active: TaskStateSchema.nullable(),
    retired: TaskStateSchema.nullable(),
  })
  .strict()
  .refine(
    (state) =>
      (state.policy !== null ||
        (state.tokenHash === null &&
          state.lastSeenAt === null &&
          state.active === null)) &&
      (state.active === null ||
        (state.policy !== null &&
          isLocalWorkerUrlAllowed(state.active.task.url, state.policy))) &&
      (state.active === null ||
        state.active.task.id !== state.retired?.task.id) &&
      (state.blocked || state.active?.result?.kind !== 'error'),
  )

export type LocalWorkerCoordinatorState = z.infer<typeof StateSchema>
export interface LocalWorkerCoordinatorStorage {
  load(): Promise<unknown>
  save(state: LocalWorkerCoordinatorState): Promise<void>
}
export interface LocalWorkerCoordinatorDependencies {
  storage: LocalWorkerCoordinatorStorage
  now?: () => number
}
export type LocalWorkerCoordinatorStatus = Omit<
  ProviderLocalWorkerStatus,
  'supportsModeSwitch'
>

function matchesHash(expected: string | null, supplied: string): boolean {
  if (expected === null || !TokenHashSchema.safeParse(supplied).success)
    return false
  return timingSafeEqual(
    Buffer.from(expected, 'hex'),
    Buffer.from(supplied, 'hex'),
  )
}

function identicalResult(a: LocalWorkerResult, b: LocalWorkerResult): boolean {
  if (a.id !== b.id || a.kind !== b.kind) return false
  if (JSON.stringify(a.capture) !== JSON.stringify(b.capture)) return false
  if (a.kind === 'error' && b.kind === 'error') return a.error === b.error
  if (a.kind !== 'response' || b.kind !== 'response') return false
  return (
    a.status === b.status &&
    a.nativeBody?.redacted === b.nativeBody?.redacted &&
    a.body === b.body &&
    Object.keys(a.headers).length === Object.keys(b.headers).length &&
    Object.entries(a.headers).every(([key, value]) => b.headers[key] === value)
  )
}

export class LocalWorkerCoordinator {
  private pending: Promise<unknown> = Promise.resolve()
  private readonly taskWaiters = new Set<() => void>()

  constructor(
    private readonly dependencies: LocalWorkerCoordinatorDependencies,
  ) {}

  private now(): number {
    return this.dependencies.now?.() ?? Date.now()
  }

  private exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.pending.then(operation)
    this.pending = result.catch(() => undefined)
    return result
  }

  private async state(): Promise<LocalWorkerCoordinatorState> {
    const stored = await this.dependencies.storage.load()
    const state =
      stored === undefined || stored === null
        ? StateSchema.parse({
            policy: null,
            tokenHash: null,
            lastSeenAt: null,
            blocked: false,
            active: null,
            retired: null,
          })
        : StateSchema.parse(stored)
    // A result without cloud acknowledgement may still contain unapplied safety evidence.
    const now = this.now()
    if (
      state.active &&
      !state.blocked &&
      (state.active.task.expiresAt <= now ||
        (state.active.phase !== 'started' &&
          state.active.task.dispatchBefore <= now))
    ) {
      state.blocked = true
      await this.dependencies.storage.save(state)
    }
    return state
  }

  private online(state: LocalWorkerCoordinatorState): boolean {
    const now = this.now()
    return (
      state.policy !== null &&
      state.tokenHash !== null &&
      state.lastSeenAt !== null &&
      state.lastSeenAt <= now &&
      now - state.lastSeenAt < LOCAL_WORKER_HEARTBEAT_MS
    )
  }

  private taskAvailability(state: LocalWorkerCoordinatorState, hash: string) {
    const active = state.active
    if (
      state.mode === 'cloud' ||
      !matchesHash(state.tokenHash, hash) ||
      !this.online(state) ||
      state.blocked ||
      !active ||
      active.result !== null ||
      active.task.dispatchBefore <= this.now()
    )
      return null
    if (active.phase === 'offered') return { active, availableAt: 0 }
    if (active.phase === 'consumed' && active.delivery)
      return { active, availableAt: active.delivery.retryAt }
    return null
  }

  configure(
    policy: LocalWorkerPolicy,
    tokenHash: string | null,
    mode?: 'local',
  ): Promise<boolean> {
    return this.exclusive(async () => {
      const parsedPolicy = LocalWorkerPolicySchema.parse(policy)
      const parsedHash = TokenHashSchema.nullable().parse(tokenHash)
      const state = await this.state()
      if (state.active) return false
      if (mode) state.mode = mode
      state.policy = parsedPolicy
      state.tokenHash = parsedHash
      state.lastSeenAt = null
      await this.dependencies.storage.save(state)
      return true
    })
  }

  revoke(): Promise<void> {
    return this.exclusive(async () => {
      const state = await this.state()
      state.tokenHash = null
      state.lastSeenAt = null
      if (state.active) state.blocked = true
      await this.dependencies.storage.save(state)
    })
  }

  unconfigure(): Promise<boolean> {
    return this.exclusive(async () => {
      const state = await this.state()
      if (state.active || state.blocked) return false
      delete state.mode
      state.policy = null
      state.tokenHash = null
      state.lastSeenAt = null
      await this.dependencies.storage.save(state)
      return true
    })
  }

  setMode(mode: ProviderLocalWorkerMode): Promise<boolean> {
    return this.exclusive(async () => {
      const state = await this.state()
      if (state.active || state.blocked) return false
      state.mode = ProviderLocalWorkerModeSchema.parse(mode)
      await this.dependencies.storage.save(state)
      return true
    })
  }

  status(
    defaultMode: ProviderLocalWorkerMode = 'cloud',
  ): Promise<LocalWorkerCoordinatorStatus> {
    return this.exclusive(async () => {
      const state = await this.state()
      return {
        mode: state.mode ?? (state.policy ? 'local' : defaultMode),
        configured: state.policy !== null,
        paired: state.tokenHash !== null,
        online: this.online(state),
        lastSeenAt: state.lastSeenAt,
        blocked: state.blocked,
        active: state.active !== null,
      }
    })
  }

  getPolicy(): Promise<LocalWorkerPolicy | null> {
    return this.exclusive(async () => (await this.state()).policy)
  }

  authorize(hash: string): Promise<boolean> {
    return this.exclusive(async () =>
      matchesHash((await this.state()).tokenHash, hash),
    )
  }

  authorizeResult(hash: string): Promise<boolean> {
    return this.exclusive(async () => {
      const state = await this.state()
      const active = matchesHash(state.active?.tokenHash ?? null, hash)
      const retired = matchesHash(state.retired?.tokenHash ?? null, hash)
      return active || retired
    })
  }

  heartbeat(hash: string): Promise<boolean> {
    return this.exclusive(async () => {
      const state = await this.state()
      if (!matchesHash(state.tokenHash, hash)) return false
      state.lastSeenAt = this.now()
      await this.dependencies.storage.save(state)
      return true
    })
  }

  disconnect(hash: string): Promise<boolean> {
    return this.exclusive(async () => {
      const state = await this.state()
      if (!matchesHash(state.tokenHash, hash)) return false
      state.lastSeenAt = null
      await this.dependencies.storage.save(state)
      return true
    })
  }

  enqueue(input: LocalWorkerTask): Promise<boolean> {
    return this.exclusive(async () => {
      const task = LocalWorkerTaskSchema.parse(input)
      const state = await this.state()
      if (
        state.mode === 'cloud' ||
        !state.policy ||
        !state.tokenHash ||
        !this.online(state)
      )
        throw new Error('Local worker is unavailable')
      if (state.blocked) throw new Error('Local worker is blocked')
      if (state.active)
        throw new Error('Local worker already has an active request')
      if (state.retired?.task.id === task.id)
        throw new Error('Local worker request ID was already used')
      if (!isLocalWorkerUrlAllowed(task.url, state.policy))
        throw new Error('Local worker URL is not allowed')
      const now = this.now()
      if (
        task.dispatchBefore <= now ||
        task.dispatchBefore > now + LOCAL_WORKER_DISPATCH_WINDOW_MS ||
        task.expiresAt <= task.dispatchBefore
      )
        throw new Error('Invalid local worker request deadlines')
      state.active = {
        task,
        tokenHash: state.tokenHash,
        phase: 'offered',
        result: null,
      }
      await this.dependencies.storage.save(state)
      for (const wake of this.taskWaiters) wake()
      return true
    })
  }

  async waitForTask(hash: string, maxWaitMs = 10000): Promise<boolean> {
    const waitMs = Math.min(
      10000,
      z.number().int().nonnegative().parse(maxWaitMs),
    )
    const deadline = this.now() + waitMs
    let timer: ReturnType<typeof setTimeout> | undefined
    let wake: (() => void) | undefined
    // Register before checking state so an enqueue cannot miss this waiter.
    const changed = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, waitMs)
      this.taskWaiters.add(resolve)
      wake = resolve
    })
    const availableAt = () =>
      this.exclusive(
        async () =>
          this.taskAvailability(await this.state(), hash)?.availableAt,
      )
    try {
      const next = await availableAt()
      if (next !== undefined && next <= this.now()) return true
      if (next !== undefined && next < deadline && wake) {
        clearTimeout(timer)
        timer = setTimeout(wake, Math.max(0, next - this.now()))
      }
      // Never hold the serialization queue while waiting for another operation.
      await changed
      const available = await availableAt()
      return available !== undefined && available <= this.now()
    } finally {
      clearTimeout(timer)
      if (wake) this.taskWaiters.delete(wake)
    }
  }

  take(hash: string): Promise<LocalWorkerTask | null> {
    return this.exclusive(async () => {
      const state = await this.state()
      const availability = this.taskAvailability(state, hash)
      const now = this.now()
      if (!availability || availability.availableAt > now) return null
      const { active } = availability
      const previous = active.delivery
      // A lost poll response can only be reoffered before a permit is issued.
      // Rotate its wire ID so a late client cannot start or fail the new delivery.
      const id = previous ? randomUUID() : active.task.id
      active.delivery = {
        id,
        retryAt: Math.min(now + deliveryLeaseMs, active.task.dispatchBefore),
        superseded: previous ? [...previous.superseded, previous.id] : [],
      }
      active.phase = 'consumed'
      await this.dependencies.storage.save(state)
      return active.task.dispatchBefore > this.now()
        ? { ...active.task, id }
        : null
    })
  }

  confirmStart(
    hash: string,
    id: string,
  ): Promise<{
    serverTime: number
    dispatchBefore: number
    expiresAt: number
  } | null> {
    return this.exclusive(async () => {
      const state = await this.state()
      const active = state.active
      if (
        state.mode === 'cloud' ||
        !matchesHash(state.tokenHash, hash) ||
        !this.online(state) ||
        state.blocked ||
        !active ||
        (active.delivery?.id ?? active.task.id) !== id ||
        active.phase !== 'consumed' ||
        active.result !== null ||
        active.task.dispatchBefore <= this.now()
      )
        return null
      active.phase = 'started'
      await this.dependencies.storage.save(state)
      const serverTime = this.now()
      if (active.task.dispatchBefore <= serverTime) return null
      return {
        serverTime,
        dispatchBefore: active.task.dispatchBefore,
        expiresAt: active.task.expiresAt,
      }
    })
  }

  result(hash: string, input: LocalWorkerResult): Promise<boolean> {
    return this.exclusive(async () => {
      const received = LocalWorkerResultSchema.parse(input)
      const state = await this.state()
      const entry = [state.active, state.retired].find(
        (entry) =>
          entry &&
          ((entry.delivery?.id ?? entry.task.id) === received.id ||
            entry.delivery?.superseded.includes(received.id)),
      )
      // Revocation removes dispatch authority, not this task's result-only capability.
      if (
        !entry ||
        !matchesHash(entry.tokenHash, hash) ||
        entry.phase === 'offered'
      )
        return false
      if (entry.delivery?.superseded.includes(received.id))
        return received.kind === 'error'
      const result = { ...received, id: entry.task.id }
      if (entry.result) return identicalResult(entry.result, result)
      if (result.kind === 'response' && entry.phase !== 'started') return false
      entry.result = result
      if (result.kind === 'error') state.blocked = true
      await this.dependencies.storage.save(state)
      return true
    })
  }

  readResult(id: string): Promise<LocalWorkerResult | null> {
    return this.exclusive(async () => {
      const state = await this.state()
      if (state.active?.task.id === id) return state.active.result
      if (state.retired?.task.id === id) return state.retired.result
      return null
    })
  }

  expire(id: string): Promise<boolean> {
    return this.exclusive(async () => {
      const state = await this.state()
      return (
        state.active?.task.id === id &&
        state.active.task.expiresAt <= this.now()
      )
    })
  }

  consumeResult(id: string): Promise<boolean> {
    return this.exclusive(async () => {
      const state = await this.state()
      const active = state.active
      if (!active || active.task.id !== id) return false
      if (
        active.result?.kind !== 'response' &&
        active.task.expiresAt > this.now()
      )
        return false
      // Keep bounded late evidence; uncertainty prevents new work until owner review.
      state.retired = active
      state.active = null
      await this.dependencies.storage.save(state)
      return true
    })
  }

  getReviewResult(): Promise<LocalWorkerResult | null> {
    return this.exclusive(async () => {
      const state = await this.state()
      return state.active
        ? state.active.result
        : (state.retired?.result ?? null)
    })
  }

  review(): Promise<boolean> {
    return this.exclusive(async () => {
      const state = await this.state()
      const now = this.now()
      if (
        (state.active && state.active.task.expiresAt > now) ||
        (state.retired && state.retired.task.expiresAt > now)
      )
        return false
      if (state.active) state.retired = state.active
      state.active = null
      state.blocked = false
      await this.dependencies.storage.save(state)
      return true
    })
  }
}
