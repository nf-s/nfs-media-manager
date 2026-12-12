import assert from 'node:assert/strict'
import { mock, test } from 'node:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  PathnameContext,
  SearchParamsContext,
} from 'next/dist/shared/lib/hooks-client-context.shared-runtime'
import { AppRouterContext } from 'next/dist/shared/lib/app-router-context.shared-runtime'
import {
  SubscriptionItemSchema,
  type SubscriptionItem,
  type SubscriptionLibrary,
} from '@repo/schemas/subscriptions'
import { TrackListItemSchema } from '@repo/schemas/tracks'
import { findCachedRow } from '@/utils/detail-placeholder'
import {
  mixPlaceholder,
  subscriptionItemPlaceholder,
} from '@/utils/detail-placeholders/subscription-item'
import { DETAIL_REQUEST_TIMEOUT_MS } from '@/utils/detail-request'
import { libraryWriteState } from '@/utils/library-writes'
import { ConfigContext } from './providers'
import { SubscriptionItemDetails } from './subscription-item-details'

const network = mock.method(globalThis, 'fetch', async () => {
  throw new Error('Network forbidden in subscription item detail tests')
})

const noNavigation = () => {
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

const channelId = `UC${'c'.repeat(22)}`
const videoId = 'v'.repeat(11)
const showId = 'lotradio.example-show'
const mixId = 'lotradio.example-show-2026-04-02'

/** A video's Browse row, with values that differ from its record. */
const videoRow = SubscriptionItemSchema.parse({
  type: 'youtube',
  id: videoId,
  sourceId: channelId,
  inLibrary: true,
  sourceTitle: 'Example channel',
  sourceThumbnailUrl: null,
  title: 'Listed video',
  description: 'Listed description.',
  tags: ['Listed tag'],
  publishedAt: '2026-03-01T00:00:00.000Z',
  publishedPrecision: 'day',
  durationSec: 125,
  url: `https://www.youtube.com/watch?v=${videoId}`,
  viewCount: 4321,
  likeCount: 12,
  commentCount: 3,
  live: 'none',
})
const videoRecord = SubscriptionItemSchema.parse({
  ...videoRow,
  title: 'Recorded video',
})
/** A mix's Browse row: a page holds no tracklist. */
const mixRow = SubscriptionItemSchema.parse({
  type: 'lotradio',
  id: mixId,
  sourceId: showId,
  inLibrary: true,
  sourceTitle: 'Example show',
  sourceThumbnailUrl: null,
  title: 'Listed mix',
  description: 'Opening track - Example artist',
  tags: ['house'],
  publishedAt: '2026-04-02T09:00:00.000Z',
  publishedPrecision: 'day',
  durationSec: 3600,
  url: 'https://www.thelotradio.com/shows/example-show/2026-04-02',
  artworkUrl: null,
  artists: ['Example artist'],
  audioUrl: 'https://media.example.test/mix.mp3',
})

function page(items: unknown[]) {
  return { items, page: 1, size: 50, hasMore: false }
}

/** Later than any write settled so far. */
function fresh() {
  return Math.max(Date.now(), libraryWriteState().settledAt) + 1
}

function seedRows(client: QueryClient) {
  client.setQueryData(
    ['subscriptions', 'browse', 'identity', 1],
    page([videoRow]),
    { updatedAt: fresh() },
  )
  client.setQueryData(['mixes', 'browse', 'identity', 1], page([mixRow]), {
    updatedAt: fresh(),
  })
}

function renderView(
  client: QueryClient,
  id = videoId,
  library: SubscriptionLibrary = 'subscriptions',
  initialItem?: SubscriptionItem,
) {
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <ConfigContext.Provider
        value={{
          appUrl: 'http://localhost:3001',
          apiBaseUrl: 'http://localhost:4001',
        }}
      >
        <PathnameContext.Provider value={`/${library}/${id}`}>
          <SearchParamsContext.Provider value={new URLSearchParams()}>
            <AppRouterContext.Provider value={router}>
              <SubscriptionItemDetails
                id={id}
                library={library}
                initialItem={initialItem}
              />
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
    .find({ queryKey: ['subscriptions', 'item', videoId], exact: true })
  assert.ok(query)
  return query
}

/** Watched, the library action, Add to playlist, More, Open recording, the tabs and Playlists act or read on their own. */
const writeControls =
  /aria-pressed|Add to library|Add to playlist|More actions|Open recording|role="tab"|<h3>Playlists<\/h3>/

test('each library finds its own Browse and playlist entry rows', () => {
  const client = new QueryClient()
  seedRows(client)
  assert.equal(
    findCachedRow(client, subscriptionItemPlaceholder, videoId)?.title,
    'Listed video',
  )
  assert.equal(
    findCachedRow(client, mixPlaceholder, mixId)?.title,
    'Listed mix',
  )
  assert.equal(
    findCachedRow(client, subscriptionItemPlaceholder, mixId),
    undefined,
  )
  assert.equal(findCachedRow(client, mixPlaceholder, videoId), undefined)

  const entries = new QueryClient()
  entries.setQueryData(
    ['library-playlists', 'entries', 'playlist-1', 1],
    { library: 'subscriptions', ...page([{ id: 'entry-1', item: videoRow }]) },
    { updatedAt: fresh() },
  )
  entries.setQueryData(
    ['library-playlists', 'entries', 'playlist-2', 1],
    { library: 'mixes', ...page([{ id: 'entry-2', item: mixRow }]) },
    { updatedAt: fresh() },
  )
  assert.equal(
    findCachedRow(entries, subscriptionItemPlaceholder, videoId)?.title,
    'Listed video',
  )
  assert.equal(
    findCachedRow(entries, mixPlaceholder, mixId)?.title,
    'Listed mix',
  )
  // A mix is not a video, even in a Subscriptions page.
  const mixed = new QueryClient()
  mixed.setQueryData(
    ['subscriptions', 'browse', 'identity', 1],
    page([mixRow]),
    { updatedAt: fresh() },
  )
  assert.equal(
    findCachedRow(mixed, subscriptionItemPlaceholder, mixId),
    undefined,
  )
})

test('a cached video row shows at once while the item loads, without controls that act', () => {
  const client = new QueryClient()
  seedRows(client)
  const html = renderView(client)
  assert.match(html, /<div class="ds-kicker">Video<\/div>/)
  assert.match(html, /<h2 class="ds-detail-title">Listed video<\/h2>/)
  assert.match(html, /from <a[^>]*>Example channel<\/a>/)
  assert.match(html, /<span>4,321 views<\/span>/)
  assert.match(html, /<h3>About<\/h3>.*Listed description\./)
  assert.match(html, /<h3>Tags<\/h3>.*Listed tag/)
  assert.match(html, /<h3>Details<\/h3>/)
  assert.match(html, /role="status" aria-label="Loading the rest of this item"/)
  assert.doesNotMatch(html, writeControls)
  assert.doesNotMatch(html, /aria-label="Loading item"/)
  assert.equal(
    client.getQueryData(['subscriptions', 'item', videoId]),
    undefined,
  )
  assert.equal(network.mock.callCount(), 0)
})

test('the tracklist selects catalog tracks while preserving the station order', () => {
  const client = new QueryClient()
  client.setQueryData(
    ['mixes', 'item', mixId],
    SubscriptionItemSchema.parse({
      ...mixRow,
      tracklist: [
        { id: 'track-a', title: 'First', artist: null, position: 1 },
        { id: 'track-b', title: 'Next', artist: null, position: 2 },
      ],
    }),
  )
  const html = renderView(client, mixId, 'mixes')
  assert.match(html, /Select row 1, First/)
  assert.match(html, /Select row 2, Next/)
  assert.doesNotMatch(html, /ds-selection-footer/)
})

/** A tracklist track's Tracks Browse item, outside the library. */
const tracklistItem = TrackListItemSchema.parse({
  id: 'track-a',
  inLibrary: false,
  mediaType: 'track',
  title: 'First',
  artworkUrl: null,
  releaseDate: '2019-04-02',
  artists: ['Mira Kestrel'],
  albumName: 'Paper Moons',
  album: null,
  albumLinkStrategy: null,
  trackTags: ['Deep House'],
  albumTags: [],
  playlists: [],
  durationSec: 225,
  dateAdded: null,
  spotifyTrackId: '1234567890ABCDEFGHIJK1',
  spotifyMatch: 'spotify-import',
  spotifyUrl: null,
  isrc: null,
  scrobbles: 4,
  lastListenedAt: null,
})

test('the tracklist draws its tracks as Tracks Browse list rows in station order', () => {
  const client = new QueryClient()
  client.setQueryData(
    ['mixes', 'item', mixId],
    SubscriptionItemSchema.parse({
      ...mixRow,
      tracklist: [
        {
          id: 'track-a',
          title: 'First',
          artist: 'Mira Kestrel',
          position: 1,
          item: tracklistItem,
        },
        // A track without its Browse record keeps the plain row.
        { id: 'track-b', title: 'Next', artist: 'Other Artist', position: 2 },
      ],
    }),
  )
  const html = renderView(client, mixId, 'mixes').replace(/<!-- -->/g, '')
  const list = html.match(
    /<div class="ds-list" aria-label="Tracklist">[\s\S]*$/,
  )?.[0]
  assert.ok(list)
  // The Browse List head: Track, Tags and the values.
  assert.match(
    list,
    /class="ds-listhead"[\s\S]*Track[\s\S]*Tags[\s\S]*Duration[\s\S]*Scrobbles[\s\S]*Added/,
  )
  const [, row, plain] = list.split('<div class="ds-row"')
  assert.ok(row && plain, 'two rows')
  assert.match(row, /^ data-action="" data-item-index="0">/)
  // Browse thumb and title, both opening the track.
  assert.match(row, /class="bi-thumb-link"[^>]*href="\/tracks\/track-a"/)
  assert.match(row, /class="ds-row-title"[^>]*>First<\/a>/)
  // The mix position before the artists, then the album and the year.
  assert.match(row, /#1 · [\s\S]*Mira Kestrel[\s\S]*Paper Moons[\s\S]* · 2019/)
  assert.match(row, /Outside library/)
  assert.match(row, /Deep House/)
  // The values: duration and scrobbles, as Browse rows show them.
  assert.match(row, />3:45</)
  assert.match(row, /aria-valuetext="4 scrobbles, most played track 4"/)
  assert.doesNotMatch(plain, /data-meter=/)
  assert.match(row, /data-place="row"/)
  assert.match(row, /aria-label="Play First/)
  assert.match(row, /aria-label="More actions for First"/)
  // The selection is kept, in station order.
  assert.match(row, /Select row 1, First/)
  // The entry without a Browse record keeps its plain row, link and selection.
  assert.match(plain, /Select row 2, Next/)
  assert.match(plain, /href="\/tracks\/track-b"[^>]*>Next<\/a>/)
  assert.match(plain, /Other Artist/)
})

test('a cached mix row leaves its artists and tracklist loading', () => {
  const client = new QueryClient()
  seedRows(client)
  const html = renderView(client, mixId, 'mixes')
  assert.match(html, /<div class="ds-kicker">Mix<\/div>/)
  assert.match(html, /<h2 class="ds-detail-title">Listed mix<\/h2>/)
  assert.match(html, /<h3>Tags<\/h3>.*house/)
  assert.match(html, /<h3>Details<\/h3>.*Example show/)
  assert.doesNotMatch(html, /<h3>Artists<\/h3>|<h3>About<\/h3>|Tracklist/)
  assert.match(html, /aria-label="Loading the rest of this mix"/)
  assert.doesNotMatch(html, writeControls)
  assert.equal(client.getQueryData(['mixes', 'item', mixId]), undefined)
})

test('outside videos and mixes show membership before their facts and keep their tabs', () => {
  for (const library of [
    'subscriptions',
    'mixes',
  ] satisfies SubscriptionLibrary[]) {
    const record = library === 'mixes' ? mixRow : videoRecord
    const client = new QueryClient()
    client.setQueryData([library, 'item', record.id], {
      ...record,
      inLibrary: false,
    })
    const html = renderView(client, record.id, library)
    assert.match(html, /class="ds-detail-facts"><span>Outside library<\/span>/)
    assert.match(html, />Sources</)
    assert.match(html, /More actions/)
    assert.doesNotMatch(html, /aria-pressed="false"[^>]*>Watched/)
    client.clear()
  }
})

test("the API's record replaces the row and brings the controls", () => {
  const client = new QueryClient()
  seedRows(client)
  client.setQueryData(['subscriptions', 'item', videoId], videoRecord)
  const html = renderView(client)
  assert.match(html, /<h2 class="ds-detail-title">Recorded video<\/h2>/)
  assert.doesNotMatch(html, /Listed video|Loading the rest/)
  assert.match(html, /role="tab"/)
  assert.match(html, /aria-pressed="false"[^>]*>Watched/)
  assert.match(html, /More actions/)
})

test('a row handed in by the browser is used as before', () => {
  const client = new QueryClient()
  const html = renderView(client, videoId, 'subscriptions', videoRecord)
  assert.match(html, /<h2 class="ds-detail-title">Recorded video<\/h2>/)
  assert.match(html, /role="tab"/)
  assert.doesNotMatch(html, /Loading the rest/)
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
      : Response.json({ statusCode: 200, message: 'OK', data: videoRecord }),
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
  assert.match(html, /<h2 class="ds-detail-title">Listed video<\/h2>/)
  assert.match(html, /Could not load the rest of this item\./)
  assert.match(html, />Retry<\/button>/)
  assert.doesNotMatch(html, /aria-label="Loading/)

  answer = 'record'
  const retried = query.fetch()
  await flush()
  await retried
  const loaded = renderView(client)
  assert.match(loaded, /<h2 class="ds-detail-title">Recorded video<\/h2>/)
  assert.doesNotMatch(loaded, /Could not load|Listed video/)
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
  assert.match(renderView(client), /Could not load the rest of this item\./)
})

test('without a local row the loading and error states are unchanged', async () => {
  const pending = renderView(new QueryClient())
  assert.match(pending, /role="status" aria-label="Loading item"/)
  assert.doesNotMatch(pending, /Loading the rest/)
  const client = new QueryClient({
    defaultOptions: { queries: { retryOnMount: false } },
  })
  await client
    .prefetchQuery({
      queryKey: ['subscriptions', 'item', videoId],
      queryFn: () => Promise.reject(new Error('Request failed')),
      retry: false,
    })
    .catch(() => undefined)
  const failed = renderView(client)
  assert.match(failed, /Could not load this item/)
  assert.doesNotMatch(failed, /Could not load the rest/)
})
