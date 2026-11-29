import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  environmentManager,
  onlineManager,
  QueryClient,
  QueryObserver,
} from '@tanstack/react-query'
import { jobActivityOptions } from '../components/job-activity'
import { mediaProvidersOptions } from '../components/film-provider-selection'
import {
  browseCountOptions,
  requestBrowsePage,
} from '../hooks/useVirtualBrowse'
import { countedTableLoaders } from '../hooks/useVirtualTable'
import { fetchApiData } from './api'
import { isDetailTimeout } from './detail-request'
import { clientQueryDefaults } from './query-cache'
import {
  BROWSE_REQUEST_TIMEOUT_MS,
  browsePageOptions,
  browseRequestSignal,
} from './virtual-browse'
import { z } from 'zod'

const API = 'http://api.test'

type Call = { url: string; signal: AbortSignal | null | undefined }

/**
 * A `fetch` that records each call and, until `answer` is set, never answers:
 * it rejects with the signal's reason when the signal aborts.
 */
function scriptedFetch(t: TestContext) {
  const calls: Call[] = []
  const script: { answer: unknown } = { answer: undefined }
  t.mock.method(
    globalThis,
    'fetch',
    (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), signal: init?.signal })
      if (script.answer !== undefined)
        return Promise.resolve(
          Response.json({
            statusCode: 200,
            message: 'ok',
            data: script.answer,
          }),
        )
      return new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal
        if (!signal) return
        if (signal.aborted) reject(signal.reason)
        else
          signal.addEventListener('abort', () => reject(signal.reason), {
            once: true,
          })
      })
    },
  )
  return { calls, script }
}

async function flush() {
  for (let turn = 0; turn < 5; turn += 1)
    await new Promise((resolve) => setImmediate(resolve))
}

function newClient(t: TestContext) {
  const client = new QueryClient({
    defaultOptions: { queries: clientQueryDefaults },
  })
  client.mount()
  t.after(() => {
    client.clear()
    client.unmount()
  })
  return client
}

/** Subscribe, unsubscribe while the request stalls, subscribe again. */
async function closeAndReopen(
  t: TestContext,
  open: (client: QueryClient) => () => void,
  pathStart: string,
) {
  const { calls } = scriptedFetch(t)
  const client = newClient(t)
  const first = open(client)
  await flush()
  assert.equal(calls.length, 1)
  assert.ok(calls[0]?.url.startsWith(`${API}${pathStart}`))
  const firstSignal = calls[0]?.signal
  assert.ok(firstSignal)
  assert.equal(firstSignal.aborted, false)

  first()
  await flush()
  assert.equal(firstSignal.aborted, true)

  const second = open(client)
  t.after(second)
  await flush()
  assert.equal(calls.length, 2)
  assert.ok(calls[1]?.url.startsWith(`${API}${pathStart}`))
  assert.equal(calls[1]?.signal?.aborted, false)
}

test('closing a list aborts its request and reopening sends a new one', async (t) => {
  await closeAndReopen(
    t,
    (client) =>
      new QueryObserver(client, mediaProvidersOptions(API)).subscribe(
        () => undefined,
      ),
    '/api/v1/providers',
  )
})

test('closing a count aborts its request and reopening sends a new one', async (t) => {
  await closeAndReopen(
    t,
    (client) =>
      new QueryObserver(
        client,
        browseCountOptions({
          apiBaseUrl: API,
          collection: 'tracks',
          params: new URLSearchParams(),
        }),
      ).subscribe(() => undefined),
    '/api/v1/tracks/browse-count',
  )
})

test('closing a Browse page aborts its request and reopening sends a new one', async (t) => {
  await closeAndReopen(
    t,
    (client) =>
      new QueryObserver(
        client,
        browsePageOptions('tracks', 'identity', 1, (page, signal) =>
          fetchApiData(
            API,
            `/api/v1/tracks/browse-page?page=${page}`,
            z.unknown(),
            { signal },
          ),
        ),
      ).subscribe(() => undefined),
    '/api/v1/tracks/browse-page',
  )
})

test('closing a polled status aborts its request, and polling continues without duplicating a request', async (t) => {
  // Polling is off while the runtime counts as a server, as it does in Node.
  environmentManager.setIsServer(() => false)
  t.after(() => environmentManager.setIsServer(() => true))
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  const { calls, script } = scriptedFetch(t)
  const client = newClient(t)
  const open = () =>
    new QueryObserver(client, jobActivityOptions(API)).subscribe(
      () => undefined,
    )

  // A stalled request is aborted on close, and reopening sends a new one.
  const first = open()
  await flush()
  assert.equal(calls.length, 1)
  const firstSignal = calls[0]?.signal
  assert.ok(firstSignal)
  first()
  await flush()
  assert.equal(firstSignal.aborted, true)

  // Answered with queued work, the status polls every 4 seconds.
  script.answer = {
    queued: 1,
    running: 0,
    failed: 0,
    imports: 0,
    completed: 0,
    completedImports: 0,
  }
  const second = open()
  t.after(second)
  await flush()
  assert.equal(calls.length, 2)
  assert.equal(calls[1]?.signal?.aborted, false)

  t.mock.timers.tick(4000)
  await flush()
  assert.equal(calls.length, 3)

  // An unanswered poll request is not duplicated by the next tick.
  script.answer = undefined
  t.mock.timers.tick(4000)
  await flush()
  assert.equal(calls.length, 4)
  t.mock.timers.tick(4000)
  await flush()
  assert.equal(calls.length, 4)
})

test('the Browse signal aborts with a TimeoutError at the time limit, or with the query signal and its reason', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const open = new AbortController()
  const limited = browseRequestSignal(open.signal)
  t.mock.timers.tick(BROWSE_REQUEST_TIMEOUT_MS - 1)
  assert.equal(limited.aborted, false)
  t.mock.timers.tick(1)
  assert.equal(limited.aborted, true)
  assert.ok(isDetailTimeout(limited.reason))
  assert.equal(open.signal.aborted, false)

  const closed = new AbortController()
  const followed = browseRequestSignal(closed.signal)
  const reason = new DOMException('Closed', 'AbortError')
  closed.abort(reason)
  assert.equal(followed.reason, reason)
})

test('a Browse count that is never answered fails at the time limit; Retry count sends a new request', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { calls } = scriptedFetch(t)
  const client = newClient(t)
  const observer = new QueryObserver(
    client,
    browseCountOptions({
      apiBaseUrl: API,
      collection: 'tracks',
      params: new URLSearchParams(),
    }),
  )
  t.after(observer.subscribe(() => undefined))
  await flush()
  assert.equal(calls.length, 1)

  t.mock.timers.tick(BROWSE_REQUEST_TIMEOUT_MS - 1)
  await flush()
  assert.equal(observer.getCurrentResult().isPending, true)

  t.mock.timers.tick(1)
  await flush()
  const failed = observer.getCurrentResult()
  assert.equal(failed.isError, true)
  assert.equal(failed.isFetching, false)
  assert.ok(isDetailTimeout(failed.error))
  assert.equal(calls[0]?.signal?.aborted, true)
  assert.equal(calls.length, 1)

  void observer.refetch({ cancelRefetch: false })
  await flush()
  assert.equal(calls.length, 2)
  assert.equal(calls[1]?.signal?.aborted, false)
})

test('a Browse page that is never answered fails at the time limit; Retry sends a new request', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { calls } = scriptedFetch(t)
  const client = newClient(t)
  const observer = new QueryObserver(
    client,
    browsePageOptions('tracks', 'identity', 1, (page, signal) =>
      requestBrowsePage(
        API,
        'tracks',
        new URLSearchParams({ page: String(page) }),
        z.unknown(),
        { signal },
      ),
    ),
  )
  t.after(observer.subscribe(() => undefined))
  await flush()
  assert.equal(calls.length, 1)
  assert.equal(calls[0]?.url, `${API}/api/v1/tracks/browse-page?page=1`)

  t.mock.timers.tick(BROWSE_REQUEST_TIMEOUT_MS)
  await flush()
  const failed = observer.getCurrentResult()
  assert.equal(failed.isError, true)
  assert.ok(isDetailTimeout(failed.error))
  assert.equal(calls.length, 1)

  void observer.refetch()
  await flush()
  assert.equal(calls.length, 2)
})

test('a counted table hands its count and page loaders a signal that aborts at the time limit', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const signals: AbortSignal[] = []
  const stall = (signal: AbortSignal) => {
    signals.push(signal)
    return new Promise<never>((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), {
        once: true,
      })
    })
  }
  const loaders = countedTableLoaders(stall, (_page, _size, signal) =>
    stall(signal),
  )
  const open = new AbortController()
  const count = loaders.count(open.signal)
  const page = loaders.page(1, 100, open.signal)
  t.mock.timers.tick(BROWSE_REQUEST_TIMEOUT_MS)
  await assert.rejects(count, isDetailTimeout)
  await assert.rejects(page, isDetailTimeout)
  assert.equal(signals.length, 2)
  assert.equal(open.signal.aborted, false)

  const whole = countedTableLoaders(stall, async () => ({
    items: ['a', 'b'],
    hasMore: false,
  }))
  assert.equal((await whole.page(1, 100, open.signal)).totalCount, 2)
})

test('a Browse count requested while the browser reports itself offline is sent, fails at the time limit and is requested again on reconnect', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  t.after(() => onlineManager.setOnline(true))
  onlineManager.setOnline(false)
  const { calls } = scriptedFetch(t)
  const client = newClient(t)
  const observer = new QueryObserver(
    client,
    browseCountOptions({
      apiBaseUrl: API,
      collection: 'tracks',
      params: new URLSearchParams(),
    }),
  )
  t.after(observer.subscribe(() => undefined))
  await flush()
  assert.equal(calls.length, 1)
  assert.equal(observer.getCurrentResult().fetchStatus, 'fetching')

  t.mock.timers.tick(BROWSE_REQUEST_TIMEOUT_MS)
  await flush()
  assert.equal(observer.getCurrentResult().isError, true)

  onlineManager.setOnline(true)
  await flush()
  assert.equal(calls.length, 2)
})

// The guard below reads the source and checks that every query function takes
// `signal` in its parameters and mentions it again in its body. It does not
// follow the signal through every helper it reaches.
const exceptions = [
  {
    file: 'components/player-connections.tsx',
    mark: 'queryFn: loadSonosRooms',
    reason:
      'The room loader asks the page driving playback to refresh, not a plain read.',
  },
  {
    file: 'components/spotify-album-reference-link.tsx',
    mark: "queryKey: ['spotify-album-reference'",
    reason:
      'A POST that writes and then invalidates other queries; an abort would skip them.',
  },
]

const skipped = new Set(['node_modules', '.next'])

async function sourceFiles(directory: URL): Promise<URL[]> {
  const found: URL[] = []
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (skipped.has(entry.name)) continue
    if (entry.isDirectory())
      found.push(...(await sourceFiles(new URL(`${entry.name}/`, directory))))
    else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name))
      found.push(new URL(entry.name, directory))
  }
  return found
}

/** The text of the value after `queryFn:` up to its closing `,`, `}` or `)`. */
function queryFnValue(source: string, from: number) {
  let depth = 0
  let end = from
  for (; end < source.length; end += 1) {
    const char = source.charAt(end)
    if ('([{'.includes(char)) depth += 1
    else if (')]}'.includes(char)) {
      if (depth === 0) break
      depth -= 1
    } else if (char === ',' && depth === 0) break
  }
  return source.slice(from, end)
}

function problem(value: string) {
  const arrow = value.indexOf('=>')
  if (arrow < 0)
    return /\bskipToken\b|\.queryFn\b/.test(value)
      ? undefined
      : 'is not an arrow function'
  const head = value.slice(0, arrow)
  if (!/\bsignal\b/.test(head)) return 'does not take signal'
  if (!/\bsignal\b/.test(value.slice(arrow))) return 'does not use signal'
  return undefined
}

test('every query function takes the abort signal', async () => {
  const root = new URL('../', import.meta.url)
  const files = (
    await Promise.all(
      ['app', 'components', 'hooks', 'utils'].map((name) =>
        sourceFiles(new URL(`${name}/`, root)),
      ),
    )
  ).flat()
  const failures: string[] = []
  const used = new Set<string>()
  for (const file of files) {
    const source = await readFile(file, 'utf8')
    const relative = fileURLToPath(file).slice(fileURLToPath(root).length)
    for (const match of source.matchAll(/(?<!\.)\bqueryFn\b(\s*:)?/g)) {
      const line = source.slice(0, match.index).split('\n').length
      if (!match[1]) {
        failures.push(`${relative}:${line} queryFn has no value of its own`)
        continue
      }
      const value = queryFnValue(source, match.index + match[0].length)
      const found = problem(value.trim())
      if (!found) continue
      const before = source.slice(Math.max(0, match.index - 300), match.index)
      const exception = exceptions.find(
        (item) =>
          item.file === relative &&
          (before + source.slice(match.index, match.index + 80)).includes(
            item.mark,
          ),
      )
      if (exception) used.add(exception.mark)
      else failures.push(`${relative}:${line} query function ${found}`)
    }
  }
  for (const item of exceptions)
    if (!used.has(item.mark))
      failures.push(`${item.file} no longer needs the exception "${item.mark}"`)
  assert.deepEqual(failures, [])
})
