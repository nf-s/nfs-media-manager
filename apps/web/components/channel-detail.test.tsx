import assert from 'node:assert/strict'
import { before, mock, test } from 'node:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  PathnameContext,
  SearchParamsContext,
} from 'next/dist/shared/lib/hooks-client-context.shared-runtime'
import {
  SubscriptionSourceDetailSchema,
  type SubscriptionLibrary,
} from '@repo/schemas/subscriptions'
import { findCachedRow } from '@/utils/detail-placeholder'
import {
  channelPlaceholder,
  showPlaceholder,
} from '@/utils/detail-placeholders/subscription-source'
import { DETAIL_REQUEST_TIMEOUT_MS } from '@/utils/detail-request'
import { libraryWriteState } from '@/utils/library-writes'
import type { ChannelDetail as ChannelDetailComponent } from './channel-detail'
import { ConfigContext } from './providers'

// The item lists import CSS modules, which Node cannot load; class names are not under test.
require.extensions['.css'] = (module) => {
  module.exports = {}
}

const network = mock.method(globalThis, 'fetch', async () => {
  throw new Error('Network forbidden in channel detail tests')
})

let ChannelDetail: typeof ChannelDetailComponent
before(async () => {
  ChannelDetail = (await import('./channel-detail')).ChannelDetail
})

const timestamp = '2026-01-01T00:00:00.000Z'
const channelId = `UC${'c'.repeat(22)}`
const showId = 'lotradio.example-show'

/** A channel's row in the Channels list, with values that differ from its record. */
const channelRow = {
  type: 'youtube',
  id: channelId,
  inLibrary: false,
  subscribed: true,
  title: 'Listed channel',
  description: 'Listed description.',
  thumbnailUrl: null,
  url: `https://www.youtube.com/channel/${channelId}`,
  storedItems: 3,
  latestItemAt: timestamp,
  historyComplete: false,
  handle: '@listed',
  subscriberCount: 1234,
}
const showRow = {
  type: 'lotradio',
  id: showId,
  title: 'Listed show',
  description: null,
  thumbnailUrl: null,
  url: 'https://www.thelotradio.com/shows/example-show',
  storedItems: 2,
  latestItemAt: timestamp,
  historyComplete: true,
  itemTotal: 12,
}
const record = SubscriptionSourceDetailSchema.parse({
  source: {
    ...channelRow,
    inLibrary: true,
    title: 'Recorded channel',
    historyComplete: true,
  },
  items: { items: [], page: 1, size: 1, pageCount: 0, totalCount: 0 },
})

/** Later than any write settled so far. */
function fresh() {
  return Math.max(Date.now(), libraryWriteState().settledAt) + 1
}

function seedRows(client: QueryClient) {
  client.setQueryData(
    ['subscriptions', 'sources', ''],
    { items: [channelRow] },
    { updatedAt: fresh() },
  )
  client.setQueryData(
    ['mixes', 'sources', 'library=mixes'],
    { items: [showRow] },
    { updatedAt: fresh() },
  )
}

function renderView(
  client: QueryClient,
  id = channelId,
  library: SubscriptionLibrary = 'subscriptions',
) {
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <ConfigContext.Provider
        value={{
          appUrl: 'http://localhost:3001',
          apiBaseUrl: 'http://localhost:4001',
        }}
      >
        <PathnameContext.Provider value={`/channels/${id}`}>
          <SearchParamsContext.Provider value={new URLSearchParams()}>
            <ChannelDetail id={id} library={library} />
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
    .find({ queryKey: ['subscriptions', 'source', channelId], exact: true })
  assert.ok(query)
  return query
}

/** Subscribed, the library action, More, the tabs and the item list act or read on their own. */
const writeControls =
  /<button|role="tab"|Subscribed|More actions|<h3>Videos<\/h3>|<h3>Mixes<\/h3>/

test('each library finds its own sources rows, without the counts its scope sets', () => {
  const client = new QueryClient()
  seedRows(client)
  const channel = findCachedRow(client, channelPlaceholder, channelId)
  assert.equal(channel?.title, 'Listed channel')
  assert.equal(channel !== undefined && 'storedItems' in channel, false)
  assert.equal(channel !== undefined && 'latestItemAt' in channel, false)
  assert.equal(
    findCachedRow(client, showPlaceholder, showId)?.title,
    'Listed show',
  )
  assert.equal(findCachedRow(client, channelPlaceholder, showId), undefined)
  assert.equal(findCachedRow(client, showPlaceholder, channelId), undefined)
  // A show's row is not a channel's even where a channels list holds it.
  client.setQueryData(
    ['subscriptions', 'sources', 'libraryScope=all'],
    { items: [showRow] },
    { updatedAt: fresh() },
  )
  assert.equal(findCachedRow(client, channelPlaceholder, showId), undefined)
})

test('a cached channel row shows at once while the channel loads, without controls that act', () => {
  const client = new QueryClient()
  seedRows(client)
  const html = renderView(client)
  assert.match(html, /<div class="ds-kicker">Channel<\/div>/)
  assert.match(html, /<h2 class="ds-detail-title">Listed channel<\/h2>/)
  assert.match(
    html,
    /<span>YouTube<\/span><span>@listed<\/span><span>1,234 subscribers<\/span><span>Reading history<\/span><span>Outside library<\/span>/,
  )
  assert.match(html, /<h3>About<\/h3>.*Listed description\./)
  assert.match(
    html,
    /role="status" aria-label="Loading the rest of this channel"/,
  )
  assert.doesNotMatch(html, writeControls)
  assert.equal(
    client.getQueryData(['subscriptions', 'source', channelId]),
    undefined,
  )
  assert.equal(network.mock.callCount(), 0)
})

test('a cached show row shows as a show while it loads', () => {
  const client = new QueryClient()
  seedRows(client)
  const html = renderView(client, showId, 'mixes')
  assert.match(html, /<div class="ds-kicker">Show<\/div>/)
  assert.match(html, /<h2 class="ds-detail-title">Listed show<\/h2>/)
  assert.match(html, /<span>The Lot Radio<\/span><span>12 episodes<\/span>/)
  assert.match(html, /aria-label="Loading the rest of this show"/)
  assert.doesNotMatch(html, writeControls)
})

test("the API's record replaces the row and brings the controls", () => {
  const client = new QueryClient()
  seedRows(client)
  client.setQueryData(['subscriptions', 'source', channelId], record)
  const html = renderView(client)
  assert.match(html, /<h2 class="ds-detail-title">Recorded channel<\/h2>/)
  assert.doesNotMatch(html, /Listed channel|Reading history|Loading the rest/)
  assert.match(html, /role="tab"/)
  assert.match(html, />Subscribed</)
})

test('a failed request keeps the row with a notice and Retry, and Retry shows the record', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const client = new QueryClient({
    defaultOptions: { queries: { retryOnMount: false } },
  })
  seedRows(client)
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
  assert.match(html, /<h2 class="ds-detail-title">Listed channel<\/h2>/)
  assert.match(html, /Could not load the rest of this channel\./)
  assert.match(html, />Retry<\/button>/)
  assert.doesNotMatch(html, /aria-label="Loading/)

  answer = 'record'
  const retried = query.fetch()
  await flush()
  await retried
  const loaded = renderView(client)
  assert.match(loaded, /<h2 class="ds-detail-title">Recorded channel<\/h2>/)
  assert.doesNotMatch(loaded, /Could not load|Listed channel/)
})

test('a request that never answers ends in the failure state after the time limit', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const client = new QueryClient({
    defaultOptions: { queries: { retryOnMount: false } },
  })
  seedRows(client)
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
  assert.match(renderView(client), /Could not load the rest of this channel\./)
})

test('without a local row the loading and error states are unchanged', async () => {
  const pending = renderView(new QueryClient())
  assert.match(pending, /role="status" aria-label="Loading channel"/)
  assert.doesNotMatch(pending, /Loading the rest/)
  const client = new QueryClient({
    defaultOptions: { queries: { retryOnMount: false } },
  })
  await client
    .prefetchQuery({
      queryKey: ['subscriptions', 'source', channelId],
      queryFn: () => Promise.reject(new Error('Request failed')),
      retry: false,
    })
    .catch(() => undefined)
  const failed = renderView(client)
  assert.match(failed, /Could not load this channel/)
  assert.doesNotMatch(failed, /Could not load the rest/)
})
