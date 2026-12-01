import assert from 'node:assert/strict'
import { before, mock, test } from 'node:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  PathnameContext,
  SearchParamsContext,
} from 'next/dist/shared/lib/hooks-client-context.shared-runtime'
import { FilmCollectionDetailSchema } from '@repo/schemas/film-collections'
import { findCachedRow } from '@/utils/detail-placeholder'
import { collectionPlaceholders } from '@/utils/detail-placeholders/collection'
import { DETAIL_REQUEST_TIMEOUT_MS } from '@/utils/detail-request'
import { libraryWriteState } from '@/utils/library-writes'
import type { MediaScope } from '@/utils/media-scope'
import { clientCacheStaleTime } from '@/utils/query-cache'
import type { CollectionEntries as CollectionEntriesComponent } from './collection-detail'
import { ConfigContext } from './providers'

// The member views import CSS modules, which Node cannot load; class names are not under test.
require.extensions['.css'] = (module) => {
  module.exports = {}
}

const network = mock.method(globalThis, 'fetch', async () => {
  throw new Error('Network forbidden in collection detail tests')
})

let CollectionEntries: typeof CollectionEntriesComponent
before(async () => {
  CollectionEntries = (await import('./collection-detail')).CollectionEntries
})

const timestamp = '2026-01-01T00:00:00.000Z'
const record = FilmCollectionDetailSchema.parse({
  id: 'collection-fixture',
  name: 'Recorded collection',
  createdAt: timestamp,
  filmCount: 2,
  items: { page: 1, size: 50, totalCount: 0, pageCount: 0, items: [] },
})
/** The collection's Collections row, with values that differ from its record. */
const listRow = {
  id: record.id,
  name: 'Listed collection',
  createdAt: timestamp,
  inLibrary: false,
  filmCount: 7,
  sourceLinks: [],
}
/** The detail's first page of members, as `CollectionEntries` caches it. */
const pageKey = ['film-collection', record.id, 'position', 'asc', '', [], {}, 1]
const sourcesKey = ['film-collection', record.id, 'sources', {}]

/** Later than any write settled so far. */
function fresh() {
  return Math.max(Date.now(), libraryWriteState().settledAt) + 1
}

function seedRow(client: QueryClient) {
  client.setQueryData(
    ['film-collections', 'browse', '', 'name', 'asc', {}, false, 1],
    { items: [listRow], page: 1, size: 100, hasMore: false },
    { updatedAt: fresh() },
  )
}

function renderView(client: QueryClient, mediaType: MediaScope = 'film') {
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <ConfigContext.Provider
        value={{
          appUrl: 'http://localhost:3001',
          apiBaseUrl: 'http://localhost:4001',
        }}
      >
        <PathnameContext.Provider value={`/collections/${record.id}`}>
          <SearchParamsContext.Provider value={new URLSearchParams()}>
            <CollectionEntries id={record.id} mediaType={mediaType} />
          </SearchParamsContext.Provider>
        </PathnameContext.Provider>
      </ConfigContext.Provider>
    </QueryClientProvider>,
  )
}

/** Lets pending promises and response bodies settle. */
async function flush() {
  for (let turn = 0; turn < 5; turn += 1)
    await new Promise((resolve) => setImmediate(resolve))
}

/** The library action and More act; they come with the record. */
const writeControls = /Add to Library|More actions|Filter films/

test('a Collections row is found by its library, without the count its scope sets', () => {
  const client = new QueryClient()
  seedRow(client)
  assert.deepEqual(
    findCachedRow(client, collectionPlaceholders.film, record.id),
    { id: record.id, name: 'Listed collection' },
  )
  assert.equal(
    findCachedRow(client, collectionPlaceholders.album, record.id),
    undefined,
  )
})

test('a cached row names the collection while it loads, without its count or controls that act', () => {
  const client = new QueryClient()
  seedRow(client)
  const html = renderView(client)
  assert.match(html, /<h2 class="ds-detail-title">Listed collection<\/h2>/)
  assert.doesNotMatch(html, /7 films|ds-detail-facts/)
  assert.doesNotMatch(html, writeControls)
  assert.equal(client.getQueryData(pageKey), undefined)
  assert.equal(client.getQueryData(sourcesKey), undefined)
  assert.equal(network.mock.callCount(), 0)
})

test('only a fresh directory row can start the series roster before the collection record', () => {
  const series = {
    id: 'series-fixture',
    type: 'Release group series',
    entityType: 'release_group',
  }
  for (const isFresh of [true, false]) {
    const client = new QueryClient()
    client.setQueryData(
      ['album-collections', 'browse', '', 'name', 'asc', {}, false, 1],
      { items: [{ ...listRow, series }], page: 1, size: 100, hasMore: false },
      { updatedAt: isFresh ? fresh() : Date.now() - clientCacheStaleTime - 1 },
    )
    const html = renderView(client, 'album')
    assert.match(html, /Listed collection/)
    assert.doesNotMatch(html, /Show in Albums|More actions/)
    assert.equal(
      client.getQueryCache().findAll({
        queryKey: ['album-collection', record.id, 'series-roster', series.id],
      }).length,
      isFresh ? 1 : 0,
    )
  }
})

test("the API's record replaces the row and brings the controls", () => {
  const client = new QueryClient()
  seedRow(client)
  client.setQueryData(pageKey, { ...record.items, summary: record })
  const html = renderView(client)
  assert.match(html, /<h2 class="ds-detail-title">Recorded collection<\/h2>/)
  assert.match(html, /<span>2 films<\/span>/)
  assert.doesNotMatch(html, /Listed collection/)
  assert.match(html, /More actions/)
})

test('a failed request keeps the row with a notice and Retry', async (t) => {
  const client = new QueryClient({
    defaultOptions: { queries: { retryOnMount: false } },
  })
  seedRow(client)
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ statusCode: 500, message: 'Failed' }, { status: 500 }),
  )
  renderView(client)
  const query = client.getQueryCache().find({ queryKey: pageKey, exact: true })
  assert.ok(query)
  await query.fetch().catch(() => undefined)
  assert.equal(query.state.status, 'error')
  const html = renderView(client)
  assert.match(html, /<h2 class="ds-detail-title">Listed collection<\/h2>/)
  assert.match(html, /Could not load the rest of this collection\./)
  assert.match(html, />Retry<\/button>/)
  assert.doesNotMatch(html, /role="tab"|Could not load this collection/)
  assert.doesNotMatch(html, writeControls)
})

test('a sources request that never answers ends after the time limit', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const client = new QueryClient({
    defaultOptions: { queries: { retryOnMount: false } },
  })
  seedRow(client)
  const fetches = t.mock.method(
    globalThis,
    'fetch',
    (_url: string, init: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        const signal = init.signal
        signal?.addEventListener('abort', () => reject(signal.reason))
      }),
  )
  renderView(client)
  const query = client
    .getQueryCache()
    .find({ queryKey: sourcesKey, exact: true })
  assert.ok(query)
  const request = query.fetch().catch(() => undefined)
  await flush()
  t.mock.timers.tick(DETAIL_REQUEST_TIMEOUT_MS)
  await flush()
  await request
  assert.equal(query.state.error?.name, 'TimeoutError')
  assert.equal(fetches.mock.callCount(), 1)
  assert.equal(query.options.networkMode, 'always')
  assert.equal(Reflect.get(query.options, 'refetchOnReconnect'), true)
})

test('a member page that never answers ends after the time limit, with the row or in the error state', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  t.mock.method(
    globalThis,
    'fetch',
    (_url: string, init: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        const signal = init.signal
        signal?.addEventListener('abort', () => reject(signal.reason))
      }),
  )
  for (const cached of [true, false]) {
    const client = new QueryClient({
      defaultOptions: { queries: { retryOnMount: false } },
    })
    if (cached) seedRow(client)
    renderView(client)
    const query = client
      .getQueryCache()
      .find({ queryKey: pageKey, exact: true })
    assert.ok(query)
    void query.fetch().catch(() => undefined)
    await flush()
    t.mock.timers.tick(DETAIL_REQUEST_TIMEOUT_MS)
    await flush()
    assert.equal(query.state.error?.name, 'TimeoutError')
    assert.equal(query.options.networkMode, 'always')
    assert.equal(Reflect.get(query.options, 'refetchOnReconnect'), true)
    const html = renderView(client)
    if (cached) {
      assert.match(html, /<h2 class="ds-detail-title">Listed collection<\/h2>/)
      assert.match(html, /Could not load the rest of this collection\./)
      assert.match(html, />Retry<\/button>/)
    } else assert.match(html, /Could not load this collection/)
  }
})

test('without a local row the loading and error states are unchanged', async () => {
  const pending = renderView(new QueryClient())
  assert.match(pending, /<h2 class="ds-detail-title">Collection<\/h2>/)
  const client = new QueryClient({
    defaultOptions: { queries: { retryOnMount: false } },
  })
  await client
    .prefetchQuery({
      queryKey: pageKey,
      queryFn: () => Promise.reject(new Error('Request failed')),
      retry: false,
    })
    .catch(() => undefined)
  const failed = renderView(client)
  assert.match(failed, /Could not load this collection/)
  assert.doesNotMatch(failed, /Could not load the rest/)
})
