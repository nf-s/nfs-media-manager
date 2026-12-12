import assert from 'node:assert/strict'
import { before, mock, test } from 'node:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { AppRouterContext } from 'next/dist/shared/lib/app-router-context.shared-runtime'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  PathnameContext,
  SearchParamsContext,
} from 'next/dist/shared/lib/hooks-client-context.shared-runtime'
import { ArtistDetailSchema } from '@repo/schemas/creators'
import { SpotifyArtistAlbumListingSchema } from '@repo/schemas/spotify-artist-albums'
import { LibraryChangeSchema } from '@repo/schemas/library-changes'
import { libraryChangesKey } from '@/utils/library-changes'
import { DETAIL_REQUEST_TIMEOUT_MS } from '@/utils/detail-request'
import { libraryWriteState } from '@/utils/library-writes'
import type {
  ArtistDetail as ArtistDetailComponent,
  keptArtistHref as keptArtistHrefFunction,
} from './artist-detail'
import type { CreatorScopeChip as CreatorScopeChipComponent } from './creator-scope-chip'
import { ConfigContext } from './providers'

// Node cannot load the Browse CSS modules. The rendered class names are not under test.
require.extensions['.css'] = (module) => {
  module.exports = {}
}

const network = mock.method(globalThis, 'fetch', async () => {
  throw new Error('Network forbidden in artist detail UI tests')
})

let ArtistDetail: typeof ArtistDetailComponent
let keptArtistHref: typeof keptArtistHrefFunction
let CreatorScopeChip: typeof CreatorScopeChipComponent
before(async () => {
  const detail = await import('./artist-detail')
  ArtistDetail = detail.ArtistDetail
  keptArtistHref = detail.keptArtistHref
  CreatorScopeChip = (await import('./creator-scope-chip')).CreatorScopeChip
})

const timestamp = '2026-01-01T00:00:00.000Z'
const kept = ArtistDetailSchema.parse({
  id: 'artist-lowlands',
  name: 'The Lowlands',
  sortName: null,
  artworkUrl: null,
  profile: { tags: [] },
  providers: [],
  identifiers: [],
  history: [],
  createdAt: timestamp,
  albumCount: 2,
  trackCount: 9,
  playlistCount: 0,
  keptNames: [
    { id: 'artist-lowlands-2', name: 'Lowlands' },
    { id: 'artist-lowlands-3', name: 'The Low Lands' },
  ],
})

const merge = LibraryChangeSchema.parse({
  id: 'change-1',
  kind: 'artist',
  action: 'merge',
  actor: 'owner',
  rule: null,
  batchId: null,
  target: {
    id: kept.id,
    title: kept.name,
    by: '',
    exists: true,
  },
  sources: [
    { id: 'artist-lowlands-2', title: 'Lowlands', by: '', exists: false },
  ],
  names: [],
  nameCount: 0,
  scrobbles: 0,
  details: { counts: { credit: 4, 'artist-name': 1 }, labels: ['Lowlands'] },
  createdAt: '2026-03-04T05:06:00.000Z',
  undoneAt: null,
  reversible: true,
  canUndo: true,
  canRedo: false,
  blocked: null,
})

function render(
  requestedId: string,
  search = '',
  cache: [readonly unknown[], unknown][] = [],
) {
  const client = new QueryClient()
  for (const [key, data] of cache) client.setQueryData(key, data)
  try {
    return renderView(client, requestedId, search)
  } finally {
    client.clear()
    assert.equal(network.mock.callCount(), 0)
  }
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

function renderView(client: QueryClient, requestedId: string, search = '') {
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <ConfigContext.Provider
        value={{
          appUrl: 'http://localhost:3001',
          apiBaseUrl: 'http://localhost:4001',
        }}
      >
        <PathnameContext.Provider value={`/artists/${requestedId}`}>
          <SearchParamsContext.Provider value={new URLSearchParams(search)}>
            <AppRouterContext.Provider value={router}>
              <ArtistDetail id={requestedId} />
            </AppRouterContext.Provider>
          </SearchParamsContext.Provider>
        </PathnameContext.Provider>
      </ConfigContext.Provider>
    </QueryClientProvider>,
  )
}

test('an artist page lists the names merged into the artist among its facts', () => {
  const html = render(kept.id, '', [[['artist', kept.id], kept]])
  assert.match(
    html,
    /class="ds-detail-facts" role="group" aria-label="Artist facts" tabindex="0"/i,
  )
  assert.match(
    html,
    /<div class="ds-detail-facts"[^>]*><span>2 albums<\/span><span>9 tracks<\/span><span>Also known as “Lowlands”, “The Low Lands”<\/span><a class="ds-fact-figure"/,
  )
  const plain = render(kept.id, '', [
    [['artist', kept.id], ArtistDetailSchema.parse({ ...kept, keptNames: [] })],
  ])
  assert.doesNotMatch(plain, /Also known as/)
})

const outsideArtist = ArtistDetailSchema.parse({
  ...kept,
  id: 'artist-harbour',
  name: 'Harbour Lights',
  inLibrary: false,
  albumCount: 0,
  trackCount: 0,
  outsideAlbumCount: 2,
  outsideTrackCount: 3,
  keptNames: [],
})

test('an outside artist shows known counts, related lists and no invented addition date', () => {
  const html = render(outsideArtist.id, '', [
    [['artist', outsideArtist.id], outsideArtist],
  ])
  assert.match(
    html,
    /<div class="ds-detail-facts"[^>]*><span>Outside library<\/span><span>2 albums<\/span><span>3 tracks<\/span><a class="ds-fact-figure"/,
  )
  assert.doesNotMatch(html, /<h3[^>]*>Outside library<\/h3>/)
  assert.doesNotMatch(html, /tracks outside library|libraryScope=outside/i)
  assert.match(html, /Added <span class="ds-empty-value">–<\/span>/)
  assert.match(html, /Show in Albums/)
  assert.match(html, /Show in Tracks/)
  assert.match(html, /libraryScope=all/)
})

test('a library artist with outside-library tracks shows only its library counts', () => {
  const artist = ArtistDetailSchema.parse({ ...kept, outsideTrackCount: 1 })
  const html = render(artist.id, '', [[['artist', artist.id], artist]])
  assert.match(
    html,
    /<div class="ds-detail-facts"[^>]*><span>2 albums<\/span><span>9 tracks<\/span><span>Also known as/,
  )
  assert.doesNotMatch(html, /outside library|Outside library/)
})

test('the header links scrobbles to Listening and the playlist count to Appears in', () => {
  const artist = ArtistDetailSchema.parse({ ...kept, playlistCount: 1 })
  const html = render(kept.id, '', [[['artist', kept.id], artist]])
  const facts = html.match(
    /<div class="ds-detail-facts"[^>]*>(.*?)<\/div>/,
  )?.[1]
  const figures = (facts ?? '')
    .split(/(?=<(?:a|span) class="ds-fact-figure")/)
    .slice(1)
    .map((figure) => figure.replace(/<[^>]+>/g, ''))
  assert.deepEqual(figures, [
    '– scrobbles',
    'Last played –',
    'Added 1 Jan 2026',
    '1 playlist',
  ])
  assert.match(
    html,
    /<div class="ds-detail-facts"[^>]*>[^]*?<a class="ds-fact-figure" data-workspace-href="\/artists\/artist-lowlands\?tab=listening" data-workspace-label="Open Listening"[^>]*href="\/artists\/artist-lowlands\?tab=listening"[^>]*>[^<]*<span class="ds-empty-value">–<\/span> scrobbles<\/a>/,
  )
  assert.match(
    facts ?? '',
    /<a class="ds-fact-figure"[^>]* href="\/artists\/artist-lowlands\?tab=appearances"[^>]*>1 playlist<\/a>/,
  )
  assert.doesNotMatch(html, /ds-stats/)
})

test('a merged name’s page shows the artist it was merged into', () => {
  // The server answers a merged ID with the kept artist.
  const html = render('artist-lowlands-2', '', [
    [['artist', 'artist-lowlands-2'], kept],
  ])
  assert.match(html, /<h2 class="ds-detail-title">The Lowlands<\/h2>/)
})

test('the artist album control shows the page while the notice gives counts and evidence', () => {
  const listing = SpotifyArtistAlbumListingSchema.parse({
    market: 'AU',
    artistUrl: 'https://open.spotify.com/artist/1234567890ABCDEFGHIJKL',
    unavailableReason: null,
    retryAt: null,
    pagesSaved: 1,
    releasesSeen: 5,
    expectedTotal: null,
    completedAt: null,
    job: {
      jobId: 'synthetic-listing',
      status: 'running',
      errorMessage: null,
      finishedAt: null,
    },
  })
  const html = render(kept.id, 'tab=albums', [
    [['artist', kept.id], kept],
    [['artist', kept.id, 'spotify-albums'], listing],
  ])
  assert.match(
    html,
    /aria-label="Running\. Open job: Fetch Spotify albums" href="\/jobs\/synthetic-listing"/,
  )
  assert.equal(
    (html.replace(/<[^>]*>/g, '').match(/Fetching page 2/g) ?? []).length,
    1,
  )
  assert.match(html, /1 page saved · 5 release entries/)
  assert.match(html, /aria-label="Fetch albums"/)
  assert.doesNotMatch(html, /View listing job|data-feedback="running"/)
})

test('the kept artist’s URL replaces the merged name’s and keeps the view', () => {
  assert.equal(
    keptArtistHref(kept.id, { search: '?tab=sources', hash: '#changes' }),
    '/artists/artist-lowlands?tab=sources#changes',
  )
  assert.equal(
    keptArtistHref('artist/with space', { search: '', hash: '' }),
    '/artists/artist%2Fwith%20space',
  )
})

test('an artist’s Sources tab ends with its Changes list', () => {
  const html = render(kept.id, 'tab=sources', [
    [['artist', kept.id], kept],
    [
      libraryChangesKey({ kind: 'artist', recordId: kept.id, size: 10 }),
      { page: 1, size: 10, totalCount: 1, pageCount: 1, items: [merge] },
    ],
  ])
  assert.match(html, />Changes</)
  assert.match(
    html,
    /<span title="Merged “Lowlands” into “The Lowlands”">Merged “Lowlands” into “The Lowlands”<\/span>/,
  )
  assert.match(html, />Undo<\/button>/)
  const overview = render(kept.id, '', [
    [['artist', kept.id], kept],
    [
      libraryChangesKey({ kind: 'artist', recordId: kept.id, size: 10 }),
      { page: 1, size: 10, totalCount: 1, pageCount: 1, items: [merge] },
    ],
  ])
  assert.doesNotMatch(overview, />Changes</)
})

/** The artist's Artists Browse row, with values that differ from its record. */
const listRow = {
  id: kept.id,
  name: 'Listed name',
  sortName: null,
  createdAt: '2025-06-07T00:00:00.000Z',
  inLibrary: false,
  artworkUrl: null,
  albumCount: 4,
  trackCount: 12,
  playlistCount: 5,
  scrobbleCount: 30,
  listeningScrobbles: 2,
}

/** Caches an Artists Browse page holding the row, fetched after any write settled. */
function seedRow(client: QueryClient) {
  client.setQueryData(
    ['artists', 'browse', '{}', 1],
    { items: [listRow], page: 1, size: 50, hasMore: false },
    { updatedAt: Math.max(Date.now(), libraryWriteState().settledAt) + 1 },
  )
}

/** Lets pending promises and response bodies settle. */
async function flush() {
  for (let turn = 0; turn < 5; turn += 1)
    await new Promise((resolve) => setImmediate(resolve))
}

const writeControls =
  /<button|role="tab"|aria-label="More actions"|Merge with|Mixes/

test('a cached list row shows at once while the artist loads, without controls that act', () => {
  const client = new QueryClient()
  seedRow(client)
  const html = renderView(client, kept.id)
  assert.match(html, /<h2 class="ds-detail-title">Listed name<\/h2>/)
  assert.match(
    html,
    /<div class="ds-detail-facts"[^>]*><span>Outside library<\/span><span>4 albums<\/span><span>12 tracks<\/span><span class="ds-fact-figure">/,
  )
  assert.match(
    html,
    /<span class="ds-fact-figure"><span class="ds-empty-value">–<\/span> playlists<\/span><\/div>/,
  )
  assert.match(
    html,
    /role="status" aria-label="Loading the rest of this artist"/,
  )
  // The tabs come with the record, so scrobbles does not open Listening yet.
  assert.doesNotMatch(html, /Open Listening/)
  assert.doesNotMatch(html, writeControls)
  assert.doesNotMatch(html, /aria-label="Loading artist"/)
  assert.equal(client.getQueryData(['artist', kept.id]), undefined)
  assert.equal(network.mock.callCount(), 0)
})

test("the API's record replaces the placeholder and brings the controls", () => {
  const client = new QueryClient()
  seedRow(client)
  client.setQueryData(['artist', kept.id], kept)
  const html = renderView(client, kept.id)
  assert.match(html, /<h2 class="ds-detail-title">The Lowlands<\/h2>/)
  assert.match(html, /<span>2 albums<\/span><span>9 tracks<\/span>/)
  assert.doesNotMatch(html, /Listed name|Outside library|Loading the rest/)
  assert.match(html, /<a class="ds-fact-figure"[^>]*>0 playlists<\/a><\/div>/)
  assert.match(html, /role="tab"/)
  assert.match(html, /aria-label="More actions"/)
  assert.match(html, /Merge with…/)
})

test('a failed request keeps the row with a notice and Retry, and Retry shows the record', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  // The view stays mounted after a failure; a fresh static render must not refetch.
  const client = new QueryClient({
    defaultOptions: { queries: { retryOnMount: false } },
  })
  seedRow(client)
  let answer: 'fail' | 'record' = 'fail'
  const fetches = t.mock.method(globalThis, 'fetch', async () =>
    answer === 'fail'
      ? Response.json({ statusCode: 500, message: 'Failed' }, { status: 500 })
      : Response.json({ statusCode: 200, message: 'OK', data: kept }),
  )
  assert.match(renderView(client, kept.id), /Loading the rest/)
  const query = client.getQueryCache().find({ queryKey: ['artist', kept.id] })
  assert.ok(query)
  const failed = query.fetch().catch(() => undefined)
  for (let step = 0; step < 10; step += 1) {
    await flush()
    t.mock.timers.tick(1000)
  }
  await failed
  assert.equal(query.state.status, 'error')
  assert.equal(fetches.mock.callCount(), 4)
  const html = renderView(client, kept.id)
  assert.match(html, /<h2 class="ds-detail-title">Listed name<\/h2>/)
  assert.match(html, /<span>12 tracks<\/span>/)
  assert.match(html, /Could not load the rest of this artist\./)
  assert.match(html, />Retry<\/button>/)
  assert.doesNotMatch(html, /aria-label="Loading/)

  answer = 'record'
  const retried = query.fetch()
  await flush()
  await retried
  const loaded = renderView(client, kept.id)
  assert.match(loaded, /<h2 class="ds-detail-title">The Lowlands<\/h2>/)
  assert.doesNotMatch(loaded, /Could not load|Listed name/)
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
  renderView(client, kept.id)
  const query = client.getQueryCache().find({ queryKey: ['artist', kept.id] })
  assert.ok(query)
  const request = query.fetch().catch(() => undefined)
  await flush()
  t.mock.timers.tick(DETAIL_REQUEST_TIMEOUT_MS)
  await flush()
  await request
  assert.equal(query.state.status, 'error')
  assert.equal(query.state.error?.name, 'TimeoutError')
  assert.equal(query.options.networkMode, 'always')
  assert.equal(fetches.mock.callCount(), 1)
  const html = renderView(client, kept.id)
  assert.match(html, /Listed name/)
  assert.match(html, /Could not load the rest of this artist\./)
  assert.doesNotMatch(html, /aria-label="Loading/)
})

test("the artist scope chip's request, which the detail can join, has the detail's time limit", async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const client = new QueryClient({
    defaultOptions: { queries: { retryOnMount: false } },
  })
  const fetches = t.mock.method(
    globalThis,
    'fetch',
    (_url: string, init: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        const signal = init.signal
        signal?.addEventListener('abort', () => reject(signal.reason))
      }),
  )
  renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <ConfigContext.Provider
        value={{
          appUrl: 'http://localhost:3001',
          apiBaseUrl: 'http://localhost:4001',
        }}
      >
        <CreatorScopeChip
          scope={{ creatorId: kept.id }}
          onMoved={() => undefined}
          onRemove={() => undefined}
        />
      </ConfigContext.Provider>
    </QueryClientProvider>,
  )
  const query = client.getQueryCache().find({ queryKey: ['artist', kept.id] })
  assert.ok(query)
  void query.fetch().catch(() => undefined)
  await flush()
  t.mock.timers.tick(DETAIL_REQUEST_TIMEOUT_MS)
  await flush()
  assert.equal(query.state.status, 'error')
  assert.equal(query.state.error?.name, 'TimeoutError')
  assert.deepEqual(
    fetches.mock.calls.map((call) => call.arguments[0]),
    [`http://localhost:4001/api/v1/artists/${kept.id}`],
  )
  assert.equal(query.options.networkMode, 'always')
})

test('without a local row the loading and error states are unchanged', async () => {
  const pending = renderView(new QueryClient(), kept.id)
  assert.match(pending, /role="status" aria-label="Loading artist"/)
  assert.doesNotMatch(pending, /Loading the rest/)
  const client = new QueryClient({
    defaultOptions: { queries: { retryOnMount: false } },
  })
  await client
    .prefetchQuery({
      queryKey: ['artist', kept.id],
      queryFn: () => Promise.reject(new Error('Request failed')),
      retry: false,
    })
    .catch(() => undefined)
  const failed = renderView(client, kept.id)
  assert.match(failed, /Could not load this artist/)
  assert.doesNotMatch(failed, /Could not load the rest/)
})
