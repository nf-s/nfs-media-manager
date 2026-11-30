import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { QueryClient, QueryObserver } from '@tanstack/react-query'
import {
  albumDetailTiming,
  mediaDetailOptions,
  personDetailOptions,
  trackDetailOptions,
} from './detail-queries'
import { jobDetailOptions } from './job-data'
import { libraryPlaylistOptions } from './library-playlists'
import { clientQueryDefaults } from './query-cache'

const API = 'http://api.test'

type Call = { url: string; signal: AbortSignal | null | undefined }

/** A `fetch` that never answers and rejects with the signal's reason on abort. */
function stallFetch(t: TestContext) {
  const calls: Call[] = []
  t.mock.method(
    globalThis,
    'fetch',
    (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), signal: init?.signal })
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
  return calls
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

async function closeAndReopen(
  t: TestContext,
  open: (client: QueryClient) => () => void,
  path: string,
) {
  const calls = stallFetch(t)
  const client = newClient(t)
  const first = open(client)
  await flush()
  assert.equal(calls.length, 1)
  assert.equal(calls[0]?.url, `${API}${path}`)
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
  assert.equal(calls[1]?.url, `${API}${path}`)
  assert.equal(calls[1]?.signal?.aborted, false)
}

test('closing a track detail aborts its request and reopening sends a new one', async (t) => {
  await closeAndReopen(
    t,
    (client) =>
      new QueryObserver(client, trackDetailOptions(API, 'a1')).subscribe(
        () => undefined,
      ),
    '/api/v1/tracks/a1',
  )
})

test('closing an album detail aborts its request and reopening sends a new one', async (t) => {
  await closeAndReopen(
    t,
    (client) =>
      new QueryObserver(
        client,
        mediaDetailOptions(API, 'album', 'a1'),
      ).subscribe(() => undefined),
    '/api/v1/albums/a1',
  )
})

test('a refreshed Album detail retains timings with structurally shared data', async (t) => {
  const client = newClient(t)
  const query = { ...mediaDetailOptions(API, 'album', 'a1'), staleTime: 0 }
  let title = 'Album'
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json({
      statusCode: 200,
      message: 'OK',
      data: {
        id: 'a1',
        mediaType: 'album',
        slug: 'album',
        title,
        originalTitle: null,
        summary: null,
        artworkUrl: null,
        releaseDate: null,
        sourceLabel: null,
        metadata: null,
        tags: [],
        credits: [],
        links: [],
        providerReferences: [],
        playlists: [],
        createdAt: '2026-01-01',
        updatedAt: '2026-01-01',
        dateAdded: null,
        durationSec: null,
        spotifyUrl: null,
        trackCount: 0,
        tracks: [],
      },
    }),
  )
  await client.fetchQuery(query)
  const original = client.getQueryData(query.queryKey)
  assert.ok(original)
  const originalTiming = albumDetailTiming(original)
  assert.ok(originalTiming)

  title = 'Updated album'
  await client.fetchQuery(query)
  const refreshed = client.getQueryData(query.queryKey)
  assert.ok(refreshed)
  assert.equal(refreshed.title, title)
  assert.equal(refreshed.tags, original.tags)
  const timing = albumDetailTiming(refreshed)
  assert.ok(timing)
  assert.equal(timing.source, 'api')
  assert.ok(timing.requestedAt >= originalTiming.readyAt)
  assert.ok(timing.readyAt >= timing.requestedAt)
})

test('closing a film detail aborts its request and reopening sends a new one', async (t) => {
  await closeAndReopen(
    t,
    (client) =>
      new QueryObserver(
        client,
        mediaDetailOptions(API, 'film', 'f1'),
      ).subscribe(() => undefined),
    '/api/v1/films/f1',
  )
})

test('closing a person detail aborts its request and reopening sends a new one', async (t) => {
  await closeAndReopen(
    t,
    (client) =>
      new QueryObserver(client, personDetailOptions(API, 'p1')).subscribe(
        () => undefined,
      ),
    '/api/v1/people/p1',
  )
})

test('closing a library playlist aborts its request and reopening sends a new one', async (t) => {
  await closeAndReopen(
    t,
    (client) =>
      new QueryObserver(client, libraryPlaylistOptions(API, 'l1')).subscribe(
        () => undefined,
      ),
    '/api/v1/library-playlists/l1',
  )
})

test('closing a job detail aborts its request and reopening sends a new one', async (t) => {
  await closeAndReopen(
    t,
    (client) =>
      new QueryObserver(client, jobDetailOptions(API, 'j1')).subscribe(
        () => undefined,
      ),
    '/api/v1/scrape/jobs/j1',
  )
})

test('TanStack Query keeps a request whose query function ignores the signal (library rule, not app code)', async (t) => {
  const calls = stallFetch(t)
  const client = newClient(t)
  const observe = () =>
    new QueryObserver(client, {
      queryKey: ['control'],
      queryFn: () =>
        fetch(`${API}/stalled`, { signal: new AbortController().signal }),
      retry: false,
    })
  const first = observe().subscribe(() => undefined)
  await flush()
  first()
  await flush()
  const second = observe().subscribe(() => undefined)
  t.after(second)
  await flush()
  assert.equal(calls.length, 1)
})
