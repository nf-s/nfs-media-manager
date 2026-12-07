import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { QueryClient } from '@tanstack/react-query'
import { z } from 'zod'
import { fetchApiData } from './api'
import { DeviceSnapshotResponseSchema } from '@repo/schemas/device'
import {
  deviceStoreStatusText,
  storeErrorText,
} from '../components/device-store-setting'
import {
  clearDeviceStore,
  enterSignedInPage,
  startDeviceStore,
  syncDeviceStoreBeforeRefresh,
} from './device-store/bootstrap'
import {
  createDeviceController,
  PENDING_RETRY_MS,
  READ_TIMEOUT_MS,
  START_WAIT_MS,
  type DeviceStoreHost,
  type HostEvents,
  type HostReadAnswer,
  type HostSyncOutcome,
} from './device-store/controller'
import {
  FeedStatusError,
  FeedUnreachableError,
  storeErrorOf,
} from './device-store/errors'
import { createWorkerHost } from './device-store/host'
import {
  STORE_DIRECTORY,
  STORE_LOCK,
  StoreErrorSchema,
  WorkerMessageSchema,
  type StoreError,
} from './device-store/protocol'
import { deviceSeam, installDeviceSeam } from './device-store/seam'
import { clearSessionData } from './logout'
import { setDeviceStoreSetting } from './device-store/setting'
import {
  deviceStoreStatus,
  type DeviceStoreStatus,
} from './device-store/status'

const countPath = '/api/v1/tracks/browse-count?q=example'
const CountSchema = z
  .object({ totalCount: z.number().int() })
  .transform(({ totalCount }) => ({ totalCount, parsed: true }))
const synced: HostSyncOutcome = {
  outcome: 'synced',
  rowsApplied: 0,
  refilled: false,
  pending: false,
}

function flush() {
  return new Promise<void>((resolve) => setImmediate(resolve))
}

async function settle() {
  for (let index = 0; index < 10; index += 1) await flush()
}

type FakeHost = DeviceStoreHost & {
  reads: string[]
  syncs: number
  closed: number
  destroyed: number
  events?: HostEvents
  nextSync: () => Promise<HostSyncOutcome>
}

function fakeHost(overrides: Partial<DeviceStoreHost> = {}): FakeHost {
  const host: FakeHost = {
    reads: [],
    syncs: 0,
    closed: 0,
    destroyed: 0,
    nextSync: async () => synced,
    async open(events) {
      host.events = events
      return { kind: 'opened', ready: true, syncedAt: 1, fillRows: null }
    },
    isLibraryRead: (path) => path.startsWith('/api/v1/tracks/'),
    async read(path) {
      host.reads.push(path)
      return { kind: 'served', data: { totalCount: 3 } }
    },
    async sync() {
      host.syncs += 1
      host.events?.verified()
      return host.nextSync()
    },
    async close() {
      host.closed += 1
    },
    async destroy() {
      host.destroyed += 1
    },
    ...overrides,
  }
  return host
}

function mockApi(t: TestContext, status = 200) {
  const calls: Array<{ url: string; method: string }> = []
  t.mock.method(
    globalThis,
    'fetch',
    async (url: string, init: RequestInit = {}) => {
      calls.push({ url, method: init.method ?? 'GET' })
      return Response.json(
        status === 200
          ? { statusCode: 200, message: 'OK', data: { totalCount: 9 } }
          : { statusCode: status, message: 'Unauthorized' },
        { status },
      )
    },
  )
  return calls
}

async function startController(
  t: TestContext,
  host: FakeHost,
  refresh: () => void = () => undefined,
) {
  const statuses: DeviceStoreStatus[] = []
  const controller = createDeviceController({
    loadHost: async () => host,
    publish: (status) => statuses.push(status),
    refreshLibraryQueries: refresh,
    isVisible: () => true,
  })
  installDeviceSeam(controller)
  t.after(async () => {
    installDeviceSeam(undefined)
    await controller.stop()
  })
  void controller.start()
  await settle()
  return { controller, statuses }
}

function browserGlobals(t: TestContext) {
  const saved = new Map<string, string>()
  const target = new EventTarget()
  const window = {
    localStorage: {
      getItem: (key: string) => saved.get(key) ?? null,
      setItem: (key: string, value: string) => saved.set(key, value),
      removeItem: (key: string) => saved.delete(key),
    },
    addEventListener: target.addEventListener.bind(target),
    removeEventListener: target.removeEventListener.bind(target),
  }
  const document = {
    visibilityState: 'visible',
    addEventListener: target.addEventListener.bind(target),
    removeEventListener: target.removeEventListener.bind(target),
  }
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: window,
  })
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: document,
  })
  t.after(() => {
    Reflect.deleteProperty(globalThis, 'window')
    Reflect.deleteProperty(globalThis, 'document')
  })
  /** Where the page's `window` and `document` events are dispatched. */
  return target
}

/** Counts the store's channels opened while the test runs; the library writes' own channel is not the store's. */
function countChannels(t: TestContext) {
  const opened = { count: 0 }
  const Original = globalThis.BroadcastChannel
  class CountedChannel extends Original {
    constructor(name: string) {
      super(name)
      if (name === 'media-device-store') opened.count += 1
    }
  }
  Object.defineProperty(globalThis, 'BroadcastChannel', {
    configurable: true,
    writable: true,
    value: CountedChannel,
  })
  t.after(() => {
    Object.defineProperty(globalThis, 'BroadcastChannel', {
      configurable: true,
      writable: true,
      value: Original,
    })
  })
  return opened
}

test('with the setting off nothing loads and fetchApiData calls the API as before', async (t) => {
  browserGlobals(t)
  t.after(enterSignedInPage())
  const channels = countChannels(t)
  const calls = mockApi(t)
  let loads = 0
  setDeviceStoreSetting('off')
  const stopFollowing = startDeviceStore({
    apiBaseUrl: '',
    client: new QueryClient(),
    loadHost: async () => {
      loads += 1
      return fakeHost()
    },
  })
  assert.equal(deviceSeam(), undefined)
  assert.deepEqual(await fetchApiData('', countPath, CountSchema), {
    totalCount: 9,
    parsed: true,
  })
  assert.equal(syncDeviceStoreBeforeRefresh(), undefined)
  await clearDeviceStore()
  await fetchApiData('', '/api/v1/albums/example', z.unknown(), {
    method: 'PATCH',
    body: '{}',
  })
  stopFollowing()
  assert.equal(loads, 0)
  assert.equal(channels.count, 0)
  assert.deepEqual(calls, [
    { url: countPath, method: 'GET' },
    { url: '/api/v1/albums/example', method: 'PATCH' },
  ])
})

test('turning the setting on loads the host once and turning it off deletes the copy', async (t) => {
  browserGlobals(t)
  t.after(enterSignedInPage())
  const host = fakeHost()
  let loads = 0
  setDeviceStoreSetting('off')
  const stopFollowing = startDeviceStore({
    apiBaseUrl: '',
    client: new QueryClient(),
    loadHost: async () => {
      loads += 1
      return host
    },
  })
  setDeviceStoreSetting('on')
  setDeviceStoreSetting('on')
  await settle()
  assert.equal(loads, 1)
  assert.ok(deviceSeam())
  assert.equal(deviceStoreStatus().state, 'ready')
  setDeviceStoreSetting('off')
  await settle()
  assert.equal(deviceSeam(), undefined)
  assert.equal(host.destroyed, 1)
  assert.deepEqual(deviceStoreStatus(), { state: 'off' })
  stopFollowing()
})

test('a sync that changes rows refreshes the mounted library reads, library playlists included', async (t) => {
  const events = browserGlobals(t)
  t.after(enterSignedInPage())
  mockApi(t)
  const client = new QueryClient()
  const library = [
    ['tracks', 'browse-page'],
    ['playlists', 'browse-page'],
    ['library-playlists', 'tracks'],
    ['listening-histogram', 'tracks'],
  ]
  for (const key of [...library, ['jobs']]) client.setQueryData(key, 1)
  const host = fakeHost()
  setDeviceStoreSetting('off')
  const stopFollowing = startDeviceStore({
    apiBaseUrl: '',
    client,
    loadHost: async () => host,
  })
  try {
    setDeviceStoreSetting('on')
    await settle()
    host.nextSync = async () => ({ ...synced, rowsApplied: 2 })
    events.dispatchEvent(new Event('online'))
    await settle()
    for (const key of library)
      assert.equal(
        client.getQueryState(key)?.isInvalidated,
        true,
        key.join('/'),
      )
    assert.equal(client.getQueryState(['jobs'])?.isInvalidated, false)
  } finally {
    setDeviceStoreSetting('off')
    await settle()
    stopFollowing()
  }
})

test('a served read is parsed by the caller schema and makes no request', async (t) => {
  const calls = mockApi(t)
  const host = fakeHost()
  await startController(t, host)
  const sources: string[] = []
  assert.deepEqual(
    await fetchApiData('', countPath, CountSchema, {
      onAnswer: (source) => sources.push(source),
    }),
    { totalCount: 3, parsed: true },
  )
  assert.deepEqual(host.reads, [countPath])
  assert.deepEqual(calls, [])
  assert.deepEqual(sources, ['device'])
})

test('reads the copy does not serve, cannot answer or answers wrongly go to the API', async (t) => {
  const calls = mockApi(t)
  const answers: HostReadAnswer[] = [
    { kind: 'not-served', reason: 'ai-search' },
    { kind: 'failed' },
    { kind: 'served', data: { totalCount: 'three' } },
  ]
  const host = fakeHost({
    async read() {
      return answers.shift() ?? { kind: 'failed' }
    },
  })
  await startController(t, host)
  for (let index = 0; index < 3; index += 1)
    assert.deepEqual(await fetchApiData('', countPath, CountSchema), {
      totalCount: 9,
      parsed: true,
    })
  await fetchApiData('', '/api/v1/tracks/example-id', z.unknown())
  assert.equal(calls.length, 4)
})

test('a read the Worker does not answer in time goes to the API', async (t) => {
  const calls = mockApi(t)
  const host = fakeHost({ read: () => new Promise(() => undefined) })
  await startController(t, host)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const answer = fetchApiData('', countPath, CountSchema)
  await settle()
  assert.equal(calls.length, 0)
  t.mock.timers.tick(READ_TIMEOUT_MS)
  assert.deepEqual(await answer, { totalCount: 9, parsed: true })
  assert.equal(calls.length, 1)
})

test('an aborted device read rejects with the signal reason, as fetch does', async (t) => {
  mockApi(t)
  const host = fakeHost({ read: () => new Promise(() => undefined) })
  await startController(t, host)
  const abort = new AbortController()
  const answer = fetchApiData('', countPath, CountSchema, {
    signal: abort.signal,
  })
  abort.abort()
  await assert.rejects(answer, (error: unknown) => {
    assert.ok(error instanceof DOMException)
    assert.equal(error.name, 'AbortError')
    return true
  })
})

test('reads go to the API from the start of a write until a sync with no pending marks', async (t) => {
  const calls = mockApi(t)
  const host = fakeHost()
  await startController(t, host)
  const syncs: Array<(outcome: HostSyncOutcome) => void> = []
  host.nextSync = () =>
    new Promise((resolve) => {
      syncs.push(resolve)
    })
  let finishWrite: (() => void) | undefined
  t.mock.method(
    globalThis,
    'fetch',
    async (url: string, init: RequestInit = {}) => {
      calls.push({ url, method: init.method ?? 'GET' })
      if (init.method === 'PATCH')
        await new Promise<void>((resolve) => {
          finishWrite = resolve
        })
      return Response.json({
        statusCode: 200,
        message: 'OK',
        data: { totalCount: 9 },
      })
    },
  )
  const write = fetchApiData('', '/api/v1/albums/example', z.unknown(), {
    method: 'PATCH',
    body: '{}',
  })
  await settle()
  await fetchApiData('', countPath, CountSchema)
  assert.ok(finishWrite)
  finishWrite()
  await write
  await settle()
  assert.equal(syncs.length, 1)
  await fetchApiData('', countPath, CountSchema)
  syncs.shift()?.({ ...synced, pending: true })
  await settle()
  await fetchApiData('', countPath, CountSchema)
  assert.deepEqual(host.reads, [])
  await new Promise((resolve) => setTimeout(resolve, 600))
  await settle()
  assert.equal(syncs.length, 1)
  syncs.shift()?.(synced)
  await settle()
  assert.deepEqual(await fetchApiData('', countPath, CountSchema), {
    totalCount: 3,
    parsed: true,
  })
  assert.deepEqual(host.reads, [countPath])
  assert.deepEqual(
    calls.map(({ method }) => method),
    ['PATCH', 'GET', 'GET', 'GET'],
  )
})

test('player and AI requests with a body do not hold reads on the API', async (t) => {
  mockApi(t)
  const host = fakeHost()
  await startController(t, host)
  await fetchApiData('', '/api/v1/playback/session', z.unknown(), {
    method: 'POST',
    body: '{}',
  })
  await fetchApiData('', '/api/v1/ai/search', z.unknown(), {
    method: 'POST',
    body: '{}',
  })
  await settle()
  assert.deepEqual(await fetchApiData('', countPath, CountSchema), {
    totalCount: 3,
    parsed: true,
  })
  assert.equal(host.syncs, 1)
})

test('a 401 from the API deletes the copy and later reads go to the API', async (t) => {
  const host = fakeHost()
  const { statuses } = await startController(t, host)
  mockApi(t, 401)
  await assert.rejects(fetchApiData('', '/api/v1/jobs', z.unknown()))
  await settle()
  assert.equal(host.destroyed, 1)
  assert.deepEqual(statuses.at(-1), { state: 'signed-out' })
  t.mock.restoreAll()
  const calls = mockApi(t)
  await fetchApiData('', countPath, CountSchema)
  assert.deepEqual(host.reads, [])
  assert.equal(calls.length, 1)
})

test('a 401 or 403 from the feed deletes the copy', async (t) => {
  const host = fakeHost()
  host.nextSync = async () => ({ outcome: 'unauthorized' })
  const { statuses } = await startController(t, host)
  assert.equal(host.destroyed, 1)
  assert.deepEqual(statuses.at(-1), { state: 'signed-out' })
})

test('while another tab holds the copy, reads go straight to the API', async (t) => {
  const calls = mockApi(t)
  const host = fakeHost({
    open(events) {
      events.otherTab()
      return new Promise(() => undefined)
    },
  })
  const { statuses } = await startController(t, host)
  assert.deepEqual(statuses.at(-1), { state: 'other-tab' })
  await fetchApiData('', countPath, CountSchema)
  assert.deepEqual(host.reads, [])
  assert.equal(calls.length, 1)
})

test('reads at page start wait for the session check, then go to the API if it is late', async (t) => {
  const calls = mockApi(t)
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  const host = fakeHost({ sync: () => new Promise(() => undefined) })
  const controller = createDeviceController({
    loadHost: async () => host,
    publish: () => undefined,
    refreshLibraryQueries: () => undefined,
    isVisible: () => true,
  })
  installDeviceSeam(controller)
  t.after(async () => {
    installDeviceSeam(undefined)
    await controller.stop()
  })
  void controller.start()
  const answer = fetchApiData('', countPath, CountSchema)
  await settle()
  assert.equal(calls.length, 0)
  t.mock.timers.tick(START_WAIT_MS)
  await answer
  assert.deepEqual(host.reads, [])
  assert.equal(calls.length, 1)
})

test('an unfilled copy and a feed that is not built leave reads on the API', async (t) => {
  const calls = mockApi(t)
  const host = fakeHost({
    async open(events) {
      host.events = events
      return { kind: 'opened', ready: false, syncedAt: null, fillRows: null }
    },
  })
  host.nextSync = async () => ({ outcome: 'feed-not-ready' })
  const { statuses } = await startController(t, host)
  assert.deepEqual(statuses.at(-1), { state: 'waiting-for-feed' })
  await fetchApiData('', countPath, CountSchema)
  assert.deepEqual(host.reads, [])
  assert.equal(calls.length, 1)
})

test('a sync that changes rows refreshes library queries; one after a write does not', async (t) => {
  mockApi(t)
  const host = fakeHost()
  let refreshes = 0
  const { controller } = await startController(t, host, () => {
    refreshes += 1
  })
  host.nextSync = async () => ({ ...synced, rowsApplied: 2 })
  await controller.requestSync('interval')
  assert.equal(refreshes, 1)
  await fetchApiData('', '/api/v1/tags/merge', z.unknown(), {
    method: 'POST',
    body: '{}',
  })
  await settle()
  assert.equal(refreshes, 1)
})

test('Refresh syncs before reloading, and a failed sync sends reads to the API', async (t) => {
  const calls = mockApi(t)
  const host = fakeHost()
  const { controller } = await startController(t, host)
  host.nextSync = async () => ({ outcome: 'failed', error: 'unreachable' })
  await controller.syncBeforeRefresh()
  assert.equal(host.syncs, 2)
  await fetchApiData('', countPath, CountSchema)
  assert.deepEqual(host.reads, [])
  assert.equal(calls.length, 1)
  host.nextSync = async () => synced
  await controller.syncBeforeRefresh()
  await fetchApiData('', countPath, CountSchema)
  assert.deepEqual(host.reads, [countPath])
})

test('Refresh uses the API while publication is pending and retries the device copy', async (t) => {
  const calls = mockApi(t)
  const host = fakeHost()
  const { controller } = await startController(t, host)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  host.nextSync = async () => ({ ...synced, pending: true })
  await controller.syncBeforeRefresh()
  await fetchApiData('', countPath, CountSchema)
  assert.equal(calls.length, 1)
  assert.deepEqual(host.reads, [])

  t.mock.timers.tick(PENDING_RETRY_MS)
  await settle()
  assert.equal(host.syncs, 3)
  host.nextSync = async () => synced
  t.mock.timers.tick(PENDING_RETRY_MS)
  await settle()
  assert.equal(host.syncs, 3)
  t.mock.timers.tick(PENDING_RETRY_MS)
  await settle()
  assert.equal(host.syncs, 4)
  await fetchApiData('', countPath, CountSchema)
  assert.deepEqual(host.reads, [countPath])
})

test('sign-out deletes the copy before navigating and leaves the API in charge', async (t) => {
  browserGlobals(t)
  t.after(enterSignedInPage())
  const host = fakeHost()
  setDeviceStoreSetting('on')
  const stopFollowing = startDeviceStore({
    apiBaseUrl: '',
    client: new QueryClient(),
    loadHost: async () => host,
  })
  await settle()
  assert.ok(deviceSeam())
  const destinations: string[] = []
  await clearSessionData(new QueryClient(), (path) => {
    assert.equal(host.destroyed, 1)
    assert.equal(deviceSeam(), undefined)
    destinations.push(path)
  })
  assert.deepEqual(destinations, ['/login'])
  assert.deepEqual(deviceStoreStatus(), { state: 'signed-out' })
  setDeviceStoreSetting('off')
  stopFollowing()
})

function mockCopyStorage(t: TestContext, owner = Promise.resolve()) {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  let notifyRemoval: () => void = () => undefined
  const removed = new Promise<void>((resolve) => {
    notifyRemoval = resolve
  })
  const storage: { copyExists: boolean; removeError?: DOMException } = {
    copyExists: true,
  }
  let queued = owner
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      locks: {
        async request(
          name: string,
          options: LockOptions,
          task: (lock: Lock) => Promise<unknown>,
        ) {
          assert.equal(name, STORE_LOCK)
          const prior = queued
          let release: () => void = () => undefined
          queued = new Promise<void>((resolve) => {
            release = resolve
          })
          await prior
          try {
            options.signal?.throwIfAborted()
            return await task({ name, mode: 'exclusive' })
          } finally {
            release()
          }
        },
      },
      storage: {
        async getDirectory() {
          return {
            async getDirectoryHandle(name: string) {
              assert.equal(name, STORE_DIRECTORY)
              if (!storage.copyExists)
                throw new DOMException('', 'NotFoundError')
              return { name }
            },
            async removeEntry(name: string, options: FileSystemRemoveOptions) {
              assert.equal(name, STORE_DIRECTORY)
              assert.equal(options.recursive, true)
              if (storage.removeError) throw storage.removeError
              if (!storage.copyExists)
                throw new DOMException('', 'NotFoundError')
              storage.copyExists = false
              notifyRemoval()
            },
          }
        },
      },
    },
  })
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'navigator', original)
  })
  return Object.assign(storage, { removed })
}

test('sign-out deletes a saved copy even when this page has no controller', async (t) => {
  browserGlobals(t)
  const storage = mockCopyStorage(t)
  for (const setting of ['on', 'off'] satisfies Array<'on' | 'off'>) {
    setDeviceStoreSetting(setting)
    storage.copyExists = true
    assert.equal(deviceSeam(), undefined)
    await clearSessionData(new QueryClient(), (path, copyCleared) => {
      assert.equal(storage.copyExists, false)
      assert.equal(copyCleared, true)
      assert.equal(path, '/login')
    })
  }
  assert.equal(await clearDeviceStore(), true)
})

test(
  'an API 401 clears an existing copy before a controller has started',
  { timeout: 1_000 },
  async (t) => {
    browserGlobals(t)
    const storage = mockCopyStorage(t)
    mockApi(t, 401)
    setDeviceStoreSetting('on')
    assert.equal(deviceSeam(), undefined)
    await assert.rejects(fetchApiData('', '/api/v1/jobs', z.unknown()), {
      statusCode: 401,
    })
    await storage.removed
    assert.equal(storage.copyExists, false)
  },
)

test('sign-out waits for the actual copy owner to release the lock', async (t) => {
  browserGlobals(t)
  setDeviceStoreSetting('on')
  let release: () => void = () => undefined
  const owner = new Promise<void>((resolve) => {
    release = resolve
  })
  const storage = mockCopyStorage(t, owner)
  let navigated = false
  const logout = clearSessionData(new QueryClient(), () => {
    navigated = true
  })
  await settle()
  try {
    assert.equal(storage.copyExists, true)
    assert.equal(navigated, false)
  } finally {
    release()
    await logout
  }
  assert.equal(storage.copyExists, false)
  assert.equal(navigated, true)
})

test('sign-out finishes after three seconds if the other tab still owns the copy', async (t) => {
  browserGlobals(t)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  setDeviceStoreSetting('on')
  let release: () => void = () => undefined
  const owner = new Promise<void>((resolve) => {
    release = resolve
  })
  const storage = mockCopyStorage(t, owner)
  const receipts: boolean[] = []
  const logout = clearSessionData(new QueryClient(), (path, copyCleared) => {
    assert.equal(path, '/login')
    receipts.push(copyCleared)
  })
  await settle()
  assert.deepEqual(receipts, [])
  t.mock.timers.tick(3_000)
  await logout
  assert.deepEqual(receipts, [false])
  release()
  await settle()
  assert.equal(storage.copyExists, true)
})

test('sign-out reports a failed removal and the next host deletes the old copy before opening', async (t) => {
  browserGlobals(t)
  const storage = mockCopyStorage(t)
  storage.removeError = new DOMException('', 'SecurityError')
  setDeviceStoreSetting('on')
  await clearSessionData(new QueryClient(), (path, copyCleared) => {
    assert.equal(path, '/login')
    assert.equal(copyCleared, false)
  })
  assert.deepEqual(deviceStoreStatus(), {
    state: 'error',
    error: 'removal-failed',
  })
  assert.equal(storage.copyExists, true)

  const observedCopies: boolean[] = []
  class UnavailableWorker {
    constructor() {
      observedCopies.push(storage.copyExists)
      throw new Error('Workers are unavailable in this test')
    }
  }
  Object.defineProperty(globalThis, 'Worker', {
    configurable: true,
    value: UnavailableWorker,
  })
  t.after(() => {
    Reflect.deleteProperty(globalThis, 'Worker')
  })
  const eventHandlers = {
    otherTab() {},
    verified() {},
    progress() {},
  }
  assert.deepEqual(await createWorkerHost('').open(eventHandlers), {
    kind: 'failed',
    error: 'removal-failed',
  })
  assert.deepEqual(observedCopies, [])

  storage.removeError = undefined
  assert.deepEqual(await createWorkerHost('').open(eventHandlers), {
    kind: 'unavailable',
  })
  assert.deepEqual(observedCopies, [false])
})

test('sign-out distinguishes an absent copy from one it cannot remove without Web Locks', async (t) => {
  browserGlobals(t)
  const storage = mockCopyStorage(t)
  Reflect.deleteProperty(navigator, 'locks')
  setDeviceStoreSetting('off')
  storage.copyExists = false
  assert.equal(await clearDeviceStore(), true)
  storage.copyExists = true
  assert.equal(await clearDeviceStore(), false)
  assert.equal(storage.copyExists, true)

  Reflect.deleteProperty(navigator, 'storage')
  assert.equal(await clearDeviceStore(), false)
})

test('sign-out succeeds without OPFS when there is no known copy or pending removal', async (t) => {
  browserGlobals(t)
  setDeviceStoreSetting('on')
  assert.equal(await clearDeviceStore(), true)
})

test('API-only reads go to the API at page start without waiting for the copy', async (t) => {
  const calls = mockApi(t)
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  const host = fakeHost({
    isLibraryRead: () => true,
    open: () => new Promise(() => undefined),
  })
  const controller = createDeviceController({
    loadHost: async () => host,
    publish: () => undefined,
    refreshLibraryQueries: () => undefined,
    isVisible: () => true,
  })
  installDeviceSeam(controller)
  t.after(async () => {
    installDeviceSeam(undefined)
    await controller.stop()
  })
  void controller.start()
  const paths = [
    '/api/v1/jobs/activity',
    '/api/v1/providers/overview',
    '/api/v1/ai/status',
    '/api/v1/spotify/status',
    '/api/v1/albums/browse-page?ratings=%7B%7D&page=1',
    '/api/v1/albums/browse-count?ratings=%7B%7D',
    '/api/v1/films/browse-page/?ratings=%7B%7D&page=1',
    '/api/v1/films/browse-count?ratings=%7B%7D',
  ]
  const answers = paths.map((path) => fetchApiData('', path, z.unknown()))
  const library = fetchApiData('', countPath, CountSchema)
  await settle()
  assert.deepEqual(
    calls.map(({ url }) => url),
    paths,
  )
  await Promise.all(answers)
  t.mock.timers.tick(START_WAIT_MS)
  await library
  assert.equal(calls.length, paths.length + 1)
  assert.deepEqual(host.reads, [])
})

/** Waits for messages between channels, which Node delivers on a later turn. */
async function deliver() {
  for (let index = 0; index < 5; index += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5))
    await settle()
  }
}

/** Turns the setting off and stops following it; registered before `browserGlobals`, whose clean-up runs after it. */
function followSetting(t: TestContext) {
  let stopFollowing: () => void = () => undefined
  t.after(async () => {
    setDeviceStoreSetting('off')
    stopFollowing()
    await settle()
  })
  browserGlobals(t)
  return (stop: () => void) => {
    stopFollowing = stop
  }
}

async function startSignedIn(t: TestContext, host: FakeHost) {
  const follow = followSetting(t)
  t.after(enterSignedInPage())
  setDeviceStoreSetting('on')
  follow(
    startDeviceStore({
      apiBaseUrl: '',
      client: new QueryClient(),
      loadHost: async () => host,
    }),
  )
  await settle()
}

test('an unauthorized library write preserves its 401 when the store stops', async (t) => {
  mockApi(t, 401)
  const host = fakeHost()
  await startSignedIn(t, host)
  await assert.rejects(
    fetchApiData('', '/api/v1/films/example', z.unknown(), {
      method: 'PATCH',
      body: '{}',
    }),
    { statusCode: 401 },
  )
  await settle()
  assert.equal(host.destroyed, 1)
})

test('a write in another tab holds reads on the API in the tab holding the copy until a sync after it has settled', async (t) => {
  const calls = mockApi(t)
  const host = fakeHost()
  await startSignedIn(t, host)
  assert.deepEqual(await fetchApiData('', countPath, CountSchema), {
    totalCount: 3,
    parsed: true,
  })
  const otherTab = new BroadcastChannel('media-device-store')
  t.after(() => otherTab.close())
  otherTab.postMessage({
    type: 'write-started',
    id: 'other-tab:0',
    path: '/api/v1/films/example',
  })
  await deliver()
  await fetchApiData('', countPath, CountSchema)
  assert.equal(calls.length, 1)
  const syncs = host.syncs
  otherTab.postMessage({ type: 'write-settled', id: 'other-tab:0' })
  // A second settling, or one for a write this tab never saw, changes nothing.
  otherTab.postMessage({ type: 'write-settled', id: 'other-tab:0' })
  otherTab.postMessage({ type: 'write-settled', id: 'unknown' })
  await deliver()
  assert.equal(host.syncs, syncs + 1)
  assert.deepEqual(await fetchApiData('', countPath, CountSchema), {
    totalCount: 3,
    parsed: true,
  })
  assert.equal(calls.length, 1)
})

test('a write through fetchApiData tells the other tabs when it starts and settles', async (t) => {
  mockApi(t)
  await startSignedIn(t, fakeHost())
  const holdingTab = new BroadcastChannel('media-device-store')
  t.after(() => holdingTab.close())
  const messages: unknown[] = []
  holdingTab.addEventListener('message', (event: MessageEvent<unknown>) =>
    messages.push(event.data),
  )
  await fetchApiData('', '/api/v1/films/example', z.unknown(), {
    method: 'PATCH',
    body: '{}',
  })
  await fetchApiData('', '/api/v1/playback/session', z.unknown(), {
    method: 'POST',
    body: '{}',
  })
  await deliver()
  const [started, settled, ...rest] = messages
  assert.deepEqual(rest, [])
  assert.ok(typeof started === 'object' && started !== null && 'id' in started)
  assert.deepEqual(started, {
    type: 'write-started',
    id: started.id,
    path: '/api/v1/films/example',
  })
  assert.deepEqual(settled, { type: 'write-settled', id: started.id })
})

test('a signed-out page does not start the store; a signed-in page starts it without a reload', async (t) => {
  const follow = followSetting(t)
  const host = fakeHost()
  let loads = 0
  setDeviceStoreSetting('on')
  follow(
    startDeviceStore({
      apiBaseUrl: '',
      client: new QueryClient(),
      loadHost: async () => {
        loads += 1
        return host
      },
    }),
  )
  await settle()
  assert.equal(loads, 0)
  assert.equal(deviceSeam(), undefined)
  assert.equal(host.syncs, 0)
  const leave = enterSignedInPage()
  t.after(leave)
  await settle()
  assert.equal(loads, 1)
  assert.ok(deviceSeam())
  assert.equal(deviceStoreStatus().state, 'ready')
  // Leaving the signed-in page, as a remount does, keeps the copy.
  leave()
  await settle()
  assert.ok(deviceSeam())
  assert.equal(host.destroyed, 0)
})

// The workspace's signed-in mark is a layout effect of a child of
// `Providers`, so it runs before `Providers` starts following the setting.
test('a signed-in mark made before the store follows the setting starts it at once, and only with the setting on', async (t) => {
  const follow = followSetting(t)
  const host = fakeHost()
  const channels = countChannels(t)
  let loads = 0
  const options = {
    apiBaseUrl: '',
    client: new QueryClient(),
    loadHost: async () => {
      loads += 1
      return host
    },
  }
  t.after(enterSignedInPage())
  setDeviceStoreSetting('off')
  const stopOff = startDeviceStore(options)
  await settle()
  assert.equal(loads, 0)
  assert.equal(deviceSeam(), undefined)
  assert.equal(channels.count, 0)
  stopOff()
  setDeviceStoreSetting('on')
  follow(startDeviceStore(options))
  assert.ok(deviceSeam())
  await settle()
  assert.equal(loads, 1)
  assert.equal(deviceStoreStatus().state, 'ready')
})

test('rows the client schema rejects end the fill not ready, with no refill until the next page load', async (t) => {
  const calls = mockApi(t)
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  const host = fakeHost({
    async open(events) {
      host.events = events
      return { kind: 'opened', ready: false, syncedAt: null, fillRows: null }
    },
  })
  host.nextSync = async () => {
    host.events?.progress({
      phase: 'snapshot',
      fill: { saved: 500, total: 2_000 },
    })
    return { outcome: 'failed', error: 'version-mismatch' }
  }
  const { controller, statuses } = await startController(t, host)
  assert.deepEqual(statuses.at(-1), {
    state: 'error',
    error: 'version-mismatch',
    fill: { rows: 500, total: 2_000 },
  })
  assert.equal(host.syncs, 1)
  await fetchApiData('', countPath, CountSchema)
  assert.deepEqual(host.reads, [])
  assert.equal(calls.length, 1)
  for (let tick = 0; tick < 20; tick += 1) {
    t.mock.timers.tick(5 * 60_000)
    await settle()
  }
  assert.equal(await controller.requestSync('visible'), false)
  assert.equal(host.syncs, 1)
  // The next page load opens the copy and tries again.
  const next = createDeviceController({
    loadHost: async () => host,
    publish: () => undefined,
    refreshLibraryQueries: () => undefined,
    isVisible: () => true,
  })
  t.after(async () => {
    await next.stop()
  })
  await next.start()
  await settle()
  assert.equal(host.syncs, 2)
})

test('a ready copy whose change rows the client rejects stops serving', async (t) => {
  const calls = mockApi(t)
  const host = fakeHost()
  const { controller, statuses } = await startController(t, host)
  host.nextSync = async () => ({ outcome: 'failed', error: 'version-mismatch' })
  await controller.requestSync('interval')
  assert.deepEqual(statuses.at(-1), {
    state: 'error',
    error: 'version-mismatch',
  })
  await fetchApiData('', countPath, CountSchema)
  assert.deepEqual(host.reads, [])
  assert.equal(calls.length, 1)
})

/** A copy whose fill was interrupted after saving `fillRows` rows. */
function fillingHost(fillRows: number | null) {
  const host = fakeHost({
    async open(events) {
      host.events = events
      return { kind: 'opened', ready: false, syncedAt: null, fillRows }
    },
  })
  return host
}

test('an interrupted fill shows its saved rows on opening, before any sync reports', async (t) => {
  mockApi(t)
  const host = fillingHost(120_000)
  let releaseSync: () => void = () => undefined
  host.nextSync = () =>
    new Promise((resolve) => {
      releaseSync = () => resolve(synced)
    })
  const { statuses } = await startController(t, host)
  assert.deepEqual(statuses.at(-1), {
    state: 'filling',
    rows: 120_000,
    total: null,
  })
  releaseSync()
  await settle()
  assert.equal(statuses.at(-1)?.state, 'ready')
})

test('a copy with no fill under way opens filling from zero', async (t) => {
  mockApi(t)
  const host = fillingHost(null)
  host.nextSync = async () => ({ outcome: 'feed-not-ready' })
  const { statuses } = await startController(t, host)
  assert.deepEqual(statuses.slice(1, 2), [
    { state: 'filling', rows: 0, total: null },
  ])
})

test('progress during a fill states rows and total; progress outside a fill states nothing', async (t) => {
  mockApi(t)
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  const host = fillingHost(120_000)
  host.nextSync = async () => {
    host.events?.progress({
      phase: 'snapshot',
      fill: { saved: 120_000, total: 275_000 },
    })
    host.events?.progress({
      phase: 'snapshot',
      fill: { saved: 130_000, total: 275_000 },
    })
    return { outcome: 'failed', error: 'unreachable' }
  }
  const { controller, statuses } = await startController(t, host)
  assert.deepEqual(
    statuses.filter((status) => status.state === 'filling'),
    [
      { state: 'filling', rows: 120_000, total: null },
      { state: 'filling', rows: 120_000, total: 275_000 },
      { state: 'filling', rows: 130_000, total: 275_000 },
    ],
  )
  // A failed sync during the fill keeps its figures in the error state.
  assert.deepEqual(statuses.at(-1), {
    state: 'error',
    error: 'unreachable',
    fill: { rows: 130_000, total: 275_000 },
  })
  // The fill completes: its figures are cleared, and ordinary progress states nothing.
  host.nextSync = async () => {
    host.events?.progress({
      phase: 'changes',
      fill: { saved: 275_000, total: 275_000 },
    })
    return synced
  }
  assert.equal(await controller.requestSync('retry'), true)
  assert.equal(statuses.at(-1)?.state, 'ready')
  const count = statuses.length
  host.nextSync = async () => {
    host.events?.progress({ phase: 'changes', fill: null })
    return { outcome: 'failed', error: 'version-mismatch' }
  }
  await controller.requestSync('interval')
  assert.equal(statuses.length, count + 1)
  assert.deepEqual(statuses.at(-1), {
    state: 'error',
    error: 'version-mismatch',
  })
})

test('a fill interrupted before any progress keeps its opened figure through a failed sync', async (t) => {
  mockApi(t)
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  const host = fillingHost(40_000)
  host.nextSync = async () => ({ outcome: 'failed', error: 'unreachable' })
  const { statuses } = await startController(t, host)
  assert.deepEqual(statuses.at(-1), {
    state: 'error',
    error: 'unreachable',
    fill: { rows: 40_000, total: null },
  })
})

/** A copy that fails to open with `error`, then opens part-filled with 40,000 rows saved. */
function failingHost(error: StoreError) {
  let opens = 0
  const host = fakeHost({
    async open(events) {
      host.events = events
      opens += 1
      return opens === 1
        ? { kind: 'failed', error }
        : { kind: 'opened', ready: false, syncedAt: null, fillRows: 40_000 }
    },
  })
  // The fill's sync stays under way, so the opened figure is what the line shows.
  host.nextSync = () => new Promise<HostSyncOutcome>(() => undefined)
  return host
}

const keptOnRetry: StoreError[] = ['storage-unavailable', 'not-loaded']
for (const error of keptOnRetry) {
  test(`Retry after the copy fails to open with ${error} keeps the copy and opens it again`, async (t) => {
    mockApi(t)
    const host = failingHost(error)
    const { controller, statuses } = await startController(t, host)
    assert.deepEqual(statuses.at(-1), { state: 'error', error })
    controller.retry()
    await settle()
    assert.equal(host.closed, 1)
    assert.equal(host.destroyed, 0)
    assert.deepEqual(statuses.at(-1), {
      state: 'filling',
      rows: 40_000,
      total: null,
    })
  })
}

test('Retry after the copy cannot be read deletes it and fills it again', async (t) => {
  mockApi(t)
  const host = failingHost('unreadable')
  const { controller, statuses } = await startController(t, host)
  assert.deepEqual(statuses.at(-1), { state: 'error', error: 'unreadable' })
  controller.retry()
  await settle()
  assert.equal(host.destroyed, 1)
  assert.equal(host.closed, 0)
  assert.equal(statuses.at(-1)?.state, 'filling')
})

test('turning the setting off after the copy fails to open deletes it', async (t) => {
  browserGlobals(t)
  t.after(enterSignedInPage())
  const host = failingHost('storage-unavailable')
  setDeviceStoreSetting('on')
  const stopFollowing = startDeviceStore({
    apiBaseUrl: '',
    client: new QueryClient(),
    loadHost: async () => host,
  })
  await settle()
  assert.deepEqual(deviceStoreStatus(), {
    state: 'error',
    error: 'storage-unavailable',
  })
  setDeviceStoreSetting('off')
  await settle()
  assert.equal(host.destroyed, 1)
  assert.equal(host.closed, 0)
  assert.deepEqual(deviceStoreStatus(), { state: 'off' })
  stopFollowing()
})

test('sign-out after the copy fails to open deletes it', async (t) => {
  browserGlobals(t)
  t.after(enterSignedInPage())
  const host = failingHost('storage-unavailable')
  setDeviceStoreSetting('on')
  const stopFollowing = startDeviceStore({
    apiBaseUrl: '',
    client: new QueryClient(),
    loadHost: async () => host,
  })
  await settle()
  assert.equal(deviceStoreStatus().state, 'error')
  await clearSessionData(new QueryClient(), () => undefined)
  assert.equal(host.destroyed, 1)
  assert.equal(host.closed, 0)
  assert.deepEqual(deviceStoreStatus(), { state: 'signed-out' })
  setDeviceStoreSetting('off')
  stopFollowing()
})

test('the state line states the fill as rows saved of the total', () => {
  assert.equal(
    deviceStoreStatusText('on', {
      state: 'filling',
      rows: 120_000,
      total: 275_000,
    }),
    'Filling: 120,000 of 275,000 rows saved. Browse pages read from the server until it is full.',
  )
  assert.equal(
    deviceStoreStatusText('on', {
      state: 'filling',
      rows: 120_000,
      total: null,
    }),
    'Filling: 120,000 rows saved. Browse pages read from the server until it is full.',
  )
  // Saved never exceeds the total shown.
  assert.equal(
    deviceStoreStatusText('on', { state: 'filling', rows: 300, total: 200 }),
    'Filling: 300 of 300 rows saved. Browse pages read from the server until it is full.',
  )
  assert.equal(
    deviceStoreStatusText('on', {
      state: 'error',
      error: 'unreachable',
      fill: { rows: 120_000, total: 275_000 },
    }),
    `${storeErrorText.unreachable} 120,000 of 275,000 rows are saved. Browse pages read from the server.`,
  )
  assert.equal(
    deviceStoreStatusText('on', {
      state: 'error',
      error: 'unreachable',
      fill: { rows: 120_000, total: null },
    }),
    `${storeErrorText.unreachable} 120,000 rows are saved. Browse pages read from the server.`,
  )
})

test('the state line shows a fixed sentence for each failure, never exception text', () => {
  const sentences = new Set<string>()
  for (const error of StoreErrorSchema.options) {
    const text = deviceStoreStatusText('on', { state: 'error', error })
    assert.equal(
      text,
      `${storeErrorText[error]} Browse pages read from the server.`,
    )
    assert.ok(text.length <= 120, text)
    sentences.add(storeErrorText[error])
    assert.equal(
      deviceStoreStatusText('on', {
        state: 'ready',
        syncedAt: null,
        failed: error,
      }).endsWith(`The last sync failed. ${storeErrorText[error]}`),
      true,
    )
  }
  assert.equal(sentences.size, StoreErrorSchema.options.length)
  // The server may be newer or older than the page: the sentence names neither.
  assert.equal(
    deviceStoreStatusText('on', { state: 'error', error: 'version-mismatch' }),
    "The server's library rows do not match this page's version. Reloading may fix it. Browse pages read from the server.",
  )
  // The Worker cannot send text: a failure carries only its category.
  assert.equal(
    WorkerMessageSchema.safeParse({
      type: 'open-failed',
      unavailable: false,
      error: 'Aborted(both async and sync fetching of the wasm failed)',
    }).success,
    false,
  )
  assert.equal(
    WorkerMessageSchema.safeParse({
      type: 'synced',
      id: 1,
      result: { outcome: 'failed', message: 'QuotaExceededError' },
    }).success,
    false,
  )
})

test('Worker failures are named by category', () => {
  const rejected = DeviceSnapshotResponseSchema.safeParse({
    rows: [{ unexpected: true }],
  })
  assert.ok(!rejected.success)
  assert.equal(storeErrorOf(rejected.error, 'failed'), 'version-mismatch')
  assert.equal(
    storeErrorOf(new DOMException('full', 'QuotaExceededError'), 'failed'),
    'storage-full',
  )
  const sqliteError = (resultCode: number) =>
    Object.assign(new Error('sqlite'), { resultCode })
  assert.equal(storeErrorOf(sqliteError(13), 'failed'), 'storage-full')
  assert.equal(storeErrorOf(sqliteError(11), 'failed'), 'unreadable')
  assert.equal(storeErrorOf(sqliteError(26 | 0x100), 'failed'), 'unreadable')
  assert.equal(
    storeErrorOf(new FeedUnreachableError(), 'failed'),
    'unreachable',
  )
  assert.equal(storeErrorOf(new FeedStatusError(503), 'failed'), 'unreachable')
  assert.equal(storeErrorOf(new FeedStatusError(404), 'failed'), 'failed')
  assert.equal(
    storeErrorOf(new Error('Aborted(wasm)'), 'not-loaded'),
    'not-loaded',
  )
  assert.equal(
    storeErrorOf(
      new DOMException('denied', 'SecurityError'),
      'storage-unavailable',
    ),
    'storage-unavailable',
  )
})
