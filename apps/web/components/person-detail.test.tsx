import assert from 'node:assert/strict'
import { before, mock, test } from 'node:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { AppRouterContext } from 'next/dist/shared/lib/app-router-context.shared-runtime'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  PathnameContext,
  SearchParamsContext,
} from 'next/dist/shared/lib/hooks-client-context.shared-runtime'
import { PersonDetailSchema } from '@repo/schemas/creators'
import { findCachedRow } from '@/utils/detail-placeholder'
import { personPlaceholder } from '@/utils/detail-placeholders/person'
import { DETAIL_REQUEST_TIMEOUT_MS } from '@/utils/detail-request'
import { libraryWriteState } from '@/utils/library-writes'
import type { PersonDetail as PersonDetailComponent } from './person-detail'
import { ConfigContext } from './providers'

// The person's Films list imports CSS modules, which Node cannot load; class names are not under test.
require.extensions['.css'] = (module) => {
  module.exports = {}
}

const network = mock.method(globalThis, 'fetch', async () => {
  throw new Error('Network forbidden in person detail tests')
})

let PersonDetail: typeof PersonDetailComponent
before(async () => {
  PersonDetail = (await import('./person-detail')).PersonDetail
})

const timestamp = '2026-01-01T00:00:00.000Z'
const record = PersonDetailSchema.parse({
  id: 'person-fixture',
  name: 'Recorded person',
  sortName: null,
  createdAt: timestamp,
  inLibrary: true,
  filmCount: 5,
  directorCount: 2,
  actorCount: 3,
  roles: ['director', 'actor'],
})

/** The person's People row, with values that differ from the record. */
const listRow = {
  ...record,
  name: 'Listed person',
  inLibrary: false,
  filmCount: 2,
  directorCount: 0,
  actorCount: 2,
  roles: ['actor'],
}

function page(items: unknown[]) {
  return { items, page: 1, size: 50, hasMore: false }
}

/** Later than any write settled so far. */
function fresh() {
  return Math.max(Date.now(), libraryWriteState().settledAt) + 1
}

function seedRow(client: QueryClient) {
  client.setQueryData(
    ['people', 'size=50&sortBy=name&direction=asc', 1],
    page([listRow]),
    { updatedAt: fresh() },
  )
}

function noNavigation(): never {
  throw new Error('Unexpected navigation')
}
const router = {
  back: noNavigation,
  forward: noNavigation,
  refresh: noNavigation,
  hmrRefresh: noNavigation,
  push: noNavigation,
  replace: noNavigation,
  prefetch: noNavigation,
}

function renderView(client: QueryClient) {
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <ConfigContext.Provider
        value={{
          appUrl: 'http://localhost:3001',
          apiBaseUrl: 'http://localhost:4001',
        }}
      >
        <PathnameContext.Provider value={`/people/${record.id}`}>
          <SearchParamsContext.Provider value={new URLSearchParams()}>
            <AppRouterContext.Provider value={router}>
              <PersonDetail id={record.id} />
            </AppRouterContext.Provider>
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

function detailQuery(client: QueryClient) {
  const query = client
    .getQueryCache()
    .find({ queryKey: ['person', record.id], exact: true })
  assert.ok(query)
  return query
}

/** The library action, More, the tabs and the Films list act or read on their own. */
const writeControls =
  /<button|role="tab"|More actions|Filter films as|<h3>Films<\/h3>/

test("a People row is found without the counts that depend on the table's scope", () => {
  const client = new QueryClient()
  seedRow(client)
  client.setQueryData(
    ['artists', 'size=50', 1],
    page([{ ...listRow, id: 'artist-fixture', name: 'Listed artist' }]),
    { updatedAt: fresh() },
  )
  const row = findCachedRow(client, personPlaceholder, record.id)
  assert.deepEqual(row, {
    id: record.id,
    name: 'Listed person',
    inLibrary: false,
  })
  assert.equal(
    findCachedRow(client, personPlaceholder, 'artist-fixture'),
    undefined,
  )
})

test('a cached People row shows at once while the person loads, without controls that act', () => {
  const client = new QueryClient()
  seedRow(client)
  const html = renderView(client)
  assert.match(html, /<h2 class="ds-detail-title">Listed person<\/h2>/)
  assert.match(html, /<span>Outside library<\/span>/)
  assert.doesNotMatch(html, /2 films|Actor/)
  assert.match(
    html,
    /role="status" aria-label="Loading the rest of this person"/,
  )
  assert.doesNotMatch(html, writeControls)
  assert.doesNotMatch(html, /aria-label="Loading person"/)
  assert.equal(client.getQueryData(['person', record.id]), undefined)
  assert.equal(network.mock.callCount(), 0)
})

test("the API's record replaces the row and brings the controls", () => {
  const client = new QueryClient()
  seedRow(client)
  client.setQueryData(['person', record.id], record)
  const html = renderView(client)
  assert.match(html, /<h2 class="ds-detail-title">Recorded person<\/h2>/)
  assert.match(html, /<span>Director, Actor<\/span><span>5 films<\/span>/)
  assert.doesNotMatch(html, /Listed person|Outside library|Loading the rest/)
  assert.match(html, /role="tab"/)
  assert.match(html, /More actions/)
})

test('a failed request keeps the row with a notice and Retry, and Retry shows the record', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const client = new QueryClient({
    defaultOptions: { queries: { retryOnMount: false } },
  })
  seedRow(client)
  let answer: 'fail' | 'record' = 'fail'
  const fetches = t.mock.method(globalThis, 'fetch', async () =>
    answer === 'fail'
      ? Response.json({ statusCode: 500, message: 'Failed' }, { status: 500 })
      : Response.json({ statusCode: 200, message: 'OK', data: record }),
  )
  renderView(client)
  const query = detailQuery(client)
  const failed = query.fetch().catch(() => undefined)
  for (let step = 0; step < 10; step += 1) {
    await flush()
    t.mock.timers.tick(1000)
  }
  await failed
  assert.equal(query.state.status, 'error')
  assert.equal(fetches.mock.callCount(), 4)
  const html = renderView(client)
  assert.match(html, /<h2 class="ds-detail-title">Listed person<\/h2>/)
  assert.match(html, /Could not load the rest of this person\./)
  assert.match(html, />Retry<\/button>/)
  assert.doesNotMatch(html, /aria-label="Loading/)

  answer = 'record'
  const retried = query.fetch()
  await flush()
  await retried
  const loaded = renderView(client)
  assert.match(loaded, /<h2 class="ds-detail-title">Recorded person<\/h2>/)
  assert.doesNotMatch(loaded, /Could not load|Listed person/)
})

test('a request that never answers ends in the failure state after the time limit', async (t) => {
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
  const query = detailQuery(client)
  const request = query.fetch().catch(() => undefined)
  await flush()
  t.mock.timers.tick(DETAIL_REQUEST_TIMEOUT_MS)
  await flush()
  await request
  assert.equal(query.state.error?.name, 'TimeoutError')
  assert.equal(query.options.networkMode, 'always')
  assert.equal(fetches.mock.callCount(), 1)
  assert.match(renderView(client), /Could not load the rest of this person\./)
})

test('without a local row the loading and error states are unchanged', async () => {
  const pending = renderView(new QueryClient())
  assert.match(pending, /role="status" aria-label="Loading person"/)
  assert.doesNotMatch(pending, /Loading the rest/)
  const client = new QueryClient({
    defaultOptions: { queries: { retryOnMount: false } },
  })
  await client
    .prefetchQuery({
      queryKey: ['person', record.id],
      queryFn: () => Promise.reject(new Error('Request failed')),
      retry: false,
    })
    .catch(() => undefined)
  const failed = renderView(client)
  assert.match(failed, /Could not load this person/)
  assert.doesNotMatch(failed, /Could not load the rest/)
})
