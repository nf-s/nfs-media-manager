import { resolveLibraryRead } from '@repo/library-source/resolve'
import {
  hasDeviceCopyLock,
  hasDeviceCopyStorage,
  noteDeviceCopyOpened,
  removeDeviceCopy,
  removePendingDeviceCopy,
} from './cleanup'
import type {
  DeviceStoreHost,
  HostEvents,
  HostOpenResult,
  HostReadAnswer,
  HostSyncOutcome,
} from './controller'
import {
  STORE_LOCK,
  WorkerMessageSchema,
  type HostMessage,
  type StoreError,
} from './protocol'

/**
 * The tab's side of the store's Worker, loaded only while the setting is
 * on. One tab at a time holds the store's Web Lock and runs the Worker,
 * because only one Worker can hold the OPFS pool's access handles; another
 * tab waits for the lock and reads from the API meanwhile (DEVICE-41).
 */

/** Leave time to remove the pool within the sign-out wait if the Worker does not answer. */
const DESTROY_TIMEOUT_MS = 1_000

function supportsDeviceStore() {
  return (
    typeof Worker === 'function' &&
    typeof WebAssembly === 'object' &&
    hasDeviceCopyLock() &&
    hasDeviceCopyStorage()
  )
}

function take<Value>(map: Map<number, Value>, id: number): Value | undefined {
  const value = map.get(id)
  map.delete(id)
  return value
}

export function createWorkerHost(apiBaseUrl: string): DeviceStoreHost {
  const waiting = new AbortController()
  const reads = new Map<number, (answer: HostReadAnswer) => void>()
  const syncs = new Map<number, (outcome: HostSyncOutcome) => void>()
  const destroys = new Map<number, () => void>()
  let worker: Worker | undefined
  let release: (() => void) | undefined
  let preparing: Promise<void> | undefined
  let closing: Promise<void> | undefined
  let destroying: Promise<void> | undefined
  let opening: ((result: HostOpenResult) => void) | undefined
  let events: HostEvents | undefined
  let nextId = 0

  function post(target: Worker, message: HostMessage) {
    target.postMessage(message)
  }

  function failPending(error: StoreError) {
    for (const resolve of reads.values()) resolve({ kind: 'failed' })
    reads.clear()
    for (const resolve of syncs.values()) resolve({ outcome: 'failed', error })
    syncs.clear()
    for (const resolve of destroys.values()) resolve()
    destroys.clear()
    opening?.({ kind: 'failed', error })
    opening = undefined
  }

  function onMessage(event: MessageEvent<unknown>) {
    const parsed = WorkerMessageSchema.safeParse(event.data)
    if (!parsed.success) return
    const message = parsed.data
    switch (message.type) {
      case 'opened':
        noteDeviceCopyOpened()
        opening?.({
          kind: 'opened',
          ready: message.ready,
          syncedAt: message.syncedAt,
          fillRows: message.fillRows,
        })
        opening = undefined
        return
      case 'open-failed':
        opening?.(
          message.unavailable
            ? { kind: 'unavailable' }
            : { kind: 'failed', error: message.error },
        )
        opening = undefined
        return
      case 'read':
        take(
          reads,
          message.id,
        )?.(
          message.result.served
            ? { kind: 'served', data: message.result.data }
            : { kind: 'not-served', reason: message.result.reason },
        )
        return
      case 'read-failed':
        take(reads, message.id)?.({ kind: 'failed' })
        return
      case 'verified':
        events?.verified()
        return
      case 'progress':
        events?.progress({ phase: message.phase, fill: message.fill })
        return
      case 'synced':
        take(syncs, message.id)?.(message.result)
        return
      case 'destroyed':
        take(destroys, message.id)?.()
        return
    }
  }

  /** Resolves once the lock is granted, or false when `ifAvailable` and another tab holds it. */
  function holdLock(ifAvailable: boolean) {
    return new Promise<boolean>((resolve, reject) => {
      navigator.locks
        .request(
          STORE_LOCK,
          ifAvailable ? { ifAvailable: true } : { signal: waiting.signal },
          (lock) => {
            if (!lock || waiting.signal.aborted) {
              resolve(false)
              return undefined
            }
            resolve(true)
            return new Promise<void>((done) => {
              release = done
            })
          },
        )
        .catch(reject)
    })
  }

  function freeLock() {
    release?.()
    release = undefined
  }

  /** Stops waiting for the lock and takes the Worker once a removal before opening has finished. */
  async function detachWorker() {
    waiting.abort()
    const current = worker
    worker = undefined
    if (preparing) await preparing.catch(() => undefined)
    return current
  }

  function stopWorker(current: Worker) {
    current.terminate()
    failPending('failed')
  }

  async function close() {
    try {
      const current = await detachWorker()
      if (current) stopWorker(current)
    } finally {
      freeLock()
    }
  }

  async function destroy() {
    try {
      const current = await detachWorker()
      if (current) {
        const id = nextId++
        let timeout: ReturnType<typeof setTimeout> | undefined
        try {
          await new Promise<void>((resolve) => {
            timeout = setTimeout(resolve, DESTROY_TIMEOUT_MS)
            destroys.set(id, resolve)
            post(current, { type: 'destroy', id })
          })
        } catch {
          // Terminating still closes the access handles for directory removal.
        } finally {
          clearTimeout(timeout)
          stopWorker(current)
        }
      }
      if (release) await removeDeviceCopy()
    } finally {
      freeLock()
    }
  }

  return {
    async open(handlers) {
      events = handlers
      if (!supportsDeviceStore()) return { kind: 'unavailable' }
      try {
        if (!(await holdLock(true))) {
          handlers.otherTab()
          await holdLock(false)
        }
      } catch {
        return { kind: 'stopped' }
      }
      if (waiting.signal.aborted) return { kind: 'stopped' }
      preparing = removePendingDeviceCopy()
      try {
        await preparing
      } catch {
        if (waiting.signal.aborted) return { kind: 'stopped' }
        freeLock()
        return { kind: 'failed', error: 'removal-failed' }
      } finally {
        preparing = undefined
      }
      if (waiting.signal.aborted) return { kind: 'stopped' }
      let started: Worker
      try {
        started = new Worker(new URL('./worker.ts', import.meta.url), {
          name: 'device-store',
        })
      } catch {
        freeLock()
        return { kind: 'unavailable' }
      }
      worker = started
      started.addEventListener('message', onMessage)
      // Before the copy opens, an error means the Worker's code did not load.
      started.addEventListener('error', () =>
        failPending(opening ? 'not-loaded' : 'failed'),
      )
      const result = new Promise<HostOpenResult>((resolve) => {
        opening = resolve
      })
      post(started, { type: 'open', apiBaseUrl })
      return result
    },
    isLibraryRead(path) {
      return resolveLibraryRead(path) !== undefined
    },
    read(path) {
      const current = worker
      if (!current) return Promise.resolve({ kind: 'failed' })
      const id = nextId++
      return new Promise((resolve) => {
        reads.set(id, resolve)
        post(current, { type: 'read', id, path })
      })
    },
    sync() {
      const current = worker
      if (!current)
        return Promise.resolve({ outcome: 'failed', error: 'failed' })
      const id = nextId++
      return new Promise((resolve) => {
        syncs.set(id, resolve)
        post(current, { type: 'sync', id })
      })
    },
    close() {
      return (closing ??= close())
    },
    destroy() {
      return (destroying ??= destroy())
    },
  }
}
