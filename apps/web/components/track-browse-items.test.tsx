import assert from 'node:assert/strict'
import { mock, test } from 'node:test'
import type { ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  PathnameContext,
  SearchParamsContext,
} from 'next/dist/shared/lib/hooks-client-context.shared-runtime'
import { AppRouterContext } from 'next/dist/shared/lib/app-router-context.shared-runtime'
import type { BrowseFilter } from '@repo/schemas/browse'
import { TrackListItemSchema } from '@repo/schemas/tracks'
import {
  TrackBrowseCard,
  TrackBrowseRow,
  useDetailListFiltering,
  type TrackBrowseFiltering,
} from './track-browse-items'
import { ConfigContext } from './providers'

const testRouter = {
  back: () => undefined,
  forward: () => undefined,
  refresh: () => undefined,
  hmrRefresh: () => undefined,
  push: () => undefined,
  replace: () => undefined,
  prefetch: () => undefined,
}

const genre: BrowseFilter = { field: 'genre', value: 'Ambient' }
const artist: BrowseFilter = { field: 'artist', value: 'Mira Kestrel' }

/**
 * A detail list's filtering on `pathname?search`, with the router's pushes
 * and the Browse page's added filters.
 */
function filtering(
  pathname: string,
  search: string,
  withAddFilter: boolean,
  path = '/tracks',
) {
  const push = mock.fn((href: string) => href)
  const addFilter = mock.fn((filter: BrowseFilter) => filter)
  const router = {
    back: () => undefined,
    forward: () => undefined,
    refresh: () => undefined,
    hmrRefresh: () => undefined,
    push,
    replace: () => undefined,
    prefetch: () => undefined,
  }
  let result: TrackBrowseFiltering | undefined
  function Probe() {
    result = useDetailListFiltering(path, withAddFilter ? addFilter : undefined)
    return null
  }
  renderToStaticMarkup(
    <AppRouterContext.Provider value={router}>
      <PathnameContext.Provider value={pathname}>
        <SearchParamsContext.Provider value={new URLSearchParams(search)}>
          <Probe />
        </SearchParamsContext.Provider>
      </PathnameContext.Provider>
    </AppRouterContext.Provider>,
  )
  assert.ok(result)
  return { ...result, push, addFilter }
}

function hrefFilters(href: unknown) {
  assert.equal(typeof href, 'string')
  const url = new URL(String(href), 'http://x')
  return {
    pathname: url.pathname,
    filters: JSON.parse(url.searchParams.get('filters') ?? '[]'),
    params: url.searchParams,
  }
}

test("over the list's Browse page a value adds its filter there and keeps the detail", () => {
  const list = filtering(
    '/tracks',
    `filters=${encodeURIComponent(JSON.stringify([genre]))}&inspect=x`,
    true,
  )
  list.onFilter(artist)
  assert.deepEqual(
    list.addFilter.mock.calls.map((call) => call.arguments[0]),
    [artist],
  )
  assert.equal(list.push.mock.callCount(), 0)
  // The link keeps the page's filters and leaves the inspector.
  const href = hrefFilters(list.filterHref?.(artist))
  assert.equal(href.pathname, '/tracks')
  assert.deepEqual(href.filters, [genre, artist])
  assert.equal(href.params.has('inspect'), false)
})

test("on the list's Browse page without addFilter a value keeps the current filters", () => {
  const list = filtering(
    '/albums',
    `filters=${encodeURIComponent(JSON.stringify([genre]))}&sortBy=title`,
    false,
    '/albums',
  )
  list.onFilter(artist)
  list.onFilter(genre)
  const [first, second] = list.push.mock.calls.map((call) =>
    hrefFilters(call.arguments[0]),
  )
  assert.ok(first && second)
  assert.equal(first.pathname, '/albums')
  assert.deepEqual(first.filters, [genre, artist])
  assert.equal(first.params.get('sortBy'), 'title')
  // A filter already chosen is not added twice.
  assert.deepEqual(second.filters, [genre])
})

test("over another page a value opens the list's Browse page with its filter alone", () => {
  for (const withAddFilter of [true, false]) {
    const list = filtering(
      '/albums',
      `filters=${encodeURIComponent(JSON.stringify([genre]))}`,
      withAddFilter,
    )
    list.onFilter(artist)
    assert.equal(list.addFilter.mock.callCount(), 0)
    const [href] = list.push.mock.calls.map((call) =>
      hrefFilters(call.arguments[0]),
    )
    assert.ok(href)
    assert.equal(href.pathname, '/tracks')
    assert.deepEqual(href.filters, [artist])
  }
})

test('a compact playlist entry carries its duration in the byline, which its values would show', () => {
  const track = TrackListItemSchema.parse({
    id: 'track-1',
    mediaType: 'track',
    title: 'Harbour Lights',
    artworkUrl: null,
    releaseDate: '2019-04-02',
    artists: ['Mira Kestrel'],
    albumName: 'Paper Moons',
    album: null,
    albumLinkStrategy: null,
    albumTags: [],
    playlists: [],
    durationSec: 225,
    dateAdded: null,
    spotifyTrackId: '1234567890ABCDEFGHIJK1',
    spotifyMatch: 'spotify-import',
    spotifyUrl: null,
    isrc: null,
    scrobbles: 0,
    lastListenedAt: null,
  })
  const { onFilter, filterHref } = filtering('/playlists', '', false)
  const props = { track, play: null, position: 3, onFilter, filterHref }
  const client = new QueryClient()
  const text = (node: ReactNode) =>
    renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <ConfigContext.Provider
          value={{
            appUrl: 'http://localhost:3001',
            apiBaseUrl: 'http://localhost:4001',
          }}
        >
          <AppRouterContext.Provider value={testRouter}>
            <PathnameContext.Provider value="/playlists">
              <SearchParamsContext.Provider value={new URLSearchParams()}>
                {node}
              </SearchParamsContext.Provider>
            </PathnameContext.Provider>
          </AppRouterContext.Provider>
        </ConfigContext.Provider>
      </QueryClientProvider>,
    ).replace(/<!-- -->/g, '')
  const card = (durationInByline: boolean) =>
    text(
      <TrackBrowseCard
        {...props}
        compact
        durationInByline={durationInByline}
      />,
    )
  const row = (durationInByline: boolean) =>
    text(<TrackBrowseRow {...props} durationInByline={durationInByline} />)
  assert.match(card(true), /#3 · [\s\S]*Mira Kestrel[\s\S]* · 3:45/)
  assert.doesNotMatch(card(false), / · 3:45/)
  assert.match(row(true), /Paper Moons[\s\S]* · 2019 · 3:45/)
  // Wide rows show the duration among their values, not twice.
  assert.match(row(false), /Paper Moons[\s\S]* · 2019</)
})
