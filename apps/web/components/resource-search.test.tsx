import assert from 'node:assert/strict'
import { before, mock, test } from 'node:test'
import type { ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  PathnameContext,
  SearchParamsContext,
} from 'next/dist/shared/lib/hooks-client-context.shared-runtime'
import { AppRouterContext } from 'next/dist/shared/lib/app-router-context.shared-runtime'
import {
  ResourceSearchResponseSchema,
  ResourceSearchResultSchema,
  type ResourceSearchResponse,
} from '@repo/schemas/resource-search'
import type {
  ResourceSearch as ResourceSearchComponent,
  SearchResults as SearchResultsComponent,
  ShownGroup,
} from './resource-search'
import { ConfigContext } from './providers'

require.extensions['.css'] = (module) => {
  module.exports = {}
}

const network = mock.method(globalThis, 'fetch', async () => {
  throw new Error('Network forbidden in search page tests')
})

let ResourceSearch: typeof ResourceSearchComponent
let SearchResults: typeof SearchResultsComponent
before(async () => {
  const page = await import('./resource-search')
  ResourceSearch = page.ResourceSearch
  SearchResults = page.SearchResults
})

const base = {
  creators: [],
  artworkUrl: null,
  inLibrary: true,
  matchedName: null,
}
function album(id: string, title: string, extra: object = {}) {
  return ResourceSearchResultSchema.parse({
    ...base,
    kind: 'album',
    id,
    title,
    creators: [{ id: 'artist-1', name: 'Odile Varga' }],
    releaseDate: '2016-04-01',
    trackCount: 9,
    spotifyUrl: null,
    links: [],
    providerReferences: [],
    ...extra,
  })
}
const track = ResourceSearchResultSchema.parse({
  ...base,
  kind: 'track',
  id: 'track-1',
  title: 'Paper Boats',
  creators: [{ id: 'artist-1', name: 'Odile Varga' }],
  artists: ['Odile Varga'],
  artistCredits: [{ id: 'artist-1', name: 'Odile Varga' }],
  albumName: 'Paper Moons',
  album: null,
  spotifyTrackId: null,
  spotifyAlbumId: null,
})
const film = ResourceSearchResultSchema.parse({
  ...base,
  kind: 'film',
  id: 'film-1',
  title: 'Paper Lanterns',
  creators: [{ id: 'person-1', name: 'Hiro Tanabe' }],
  releaseDate: '2018-01-01',
})
const artist = ResourceSearchResultSchema.parse({
  ...base,
  kind: 'artist',
  id: 'artist-2',
  title: 'Paper Aeroplane Club',
  albumCount: 2,
  trackCount: 18,
})
const albums = [
  album('album-1', 'Paper Moons'),
  album('album-2', 'Paper Rooms'),
  album('album-3', 'Paper Harbour', {
    inLibrary: false,
    matchedName: 'Papierhafen',
  }),
  album('album-4', 'Paper Tigers'),
]

function searchResponse(
  groups: ResourceSearchResponse['groups'],
  o: Partial<ResourceSearchResponse> = {},
) {
  return ResourceSearchResponseSchema.parse({
    query: 'paper',
    libraryScope: 'all',
    groups,
    indexing: false,
    ...o,
  })
}

/** The film group ranked first: the server's order is kept. */
const response = searchResponse([
  { kind: 'film', total: 1, outsideTotal: 0, results: [film] },
  { kind: 'album', total: 12, outsideTotal: 0, results: albums },
  { kind: 'track', total: 1, outsideTotal: 0, results: [track] },
])

function wrap(children: ReactNode, search = '', client = newClient()) {
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <ConfigContext.Provider
        value={{
          appUrl: 'http://localhost:3001',
          apiBaseUrl: 'http://localhost:4001',
        }}
      >
        <AppRouterContext.Provider
          value={{
            back: () => undefined,
            forward: () => undefined,
            refresh: () => undefined,
            push: () => undefined,
            replace: () => undefined,
            prefetch: () => undefined,
          }}
        >
          <PathnameContext.Provider value="/search">
            <SearchParamsContext.Provider value={new URLSearchParams(search)}>
              {children}
            </SearchParamsContext.Provider>
          </PathnameContext.Provider>
        </AppRouterContext.Provider>
      </ConfigContext.Provider>
    </QueryClientProvider>,
  )
}

function newClient() {
  return new QueryClient({ defaultOptions: { queries: { retry: false } } })
}

const noMore = { hasNextPage: false, loading: false, load: () => undefined }

function results(
  o: Partial<Parameters<typeof SearchResultsComponent>[0]> = {},
) {
  const groups: ShownGroup[] = (o.response ?? response).groups.map((group) => ({
    group,
    results: group.results,
    expanded: false,
  }))
  return wrap(
    <SearchResults
      text="paper"
      response={response}
      failed={false}
      groups={groups}
      recent={[]}
      highlighted={0}
      rowId={(index) => `row-${index}`}
      more={noMore}
      onRetry={async () => undefined}
      onToggleGroup={() => undefined}
      onIncludeOutside={() => undefined}
      {...o}
    />,
  )
}

const headings = (html: string) =>
  [...html.matchAll(/<h3>([^<]+)<\/h3><span class="ds-muted">([^<]+)</g)].map(
    (match) => `${match[1]} ${match[2]}`,
  )

test('groups keep the order the search ranked them, with their counts and Show all', () => {
  const html = results()
  assert.deepEqual(headings(html), ['Films 1', 'Albums 12', 'Tracks 1'])
  assert.match(html, /aria-expanded="false"[^>]*>Show all 12<\/button>/)
  assert.equal(html.match(/>Show all/g)?.length, 1)
  // Rows are numbered through every group; the first result is highlighted.
  assert.match(html, /class="ds-row" aria-selected="true" id="row-0"/)
  assert.match(html, /class="ds-row" id="row-5"/)
  assert.equal(html.match(/aria-selected="true"/g)?.length, 1)
  // The title link is the row's title, which Enter and Recently opened read.
  assert.match(
    html,
    /<a[^>]*class="ds-row-title"[^>]*href="\/films\/film-1"[^>]*>Paper Lanterns<\/a>/,
  )
  assert.equal(network.mock.callCount(), 0)
})

test('Show all lists every loaded page of its group, then placeholders for the next', () => {
  const more = [...albums, album('album-5', 'Paper Weight')]
  const groups: ShownGroup[] = [
    {
      group: { kind: 'album', total: 12, outsideTotal: 0, results: albums },
      results: more,
      expanded: true,
    },
  ]
  const html = results({
    groups,
    highlighted: 4,
    more: { hasNextPage: true, loading: false, load: () => undefined },
  })
  assert.match(html, /aria-expanded="true"[^>]*>Show fewer<\/button>/)
  assert.match(html, /Paper Weight/)
  assert.match(html, /class="ds-row" aria-selected="true" id="row-4"/)
  // Seven more of twelve: the next page's first four placeholders.
  assert.equal(html.match(/data-placeholder=""/g)?.length, 4)
})

test('an outside row is labelled, offers Add to Library and no More until added', () => {
  const html = results()
  const outside =
    /data-search-result="album:album-3"[\s\S]*?(?=data-search-result=|$)/.exec(
      html,
    )?.[0]
  assert.ok(outside)
  assert.match(
    outside,
    /class="ds-row-by">Outside library · Matched “Papierhafen” · Odile Varga · 2016</,
  )
  assert.match(outside, /aria-label="Add album to library · Paper Harbour"/)
  assert.doesNotMatch(outside, /More actions/)
  const inside =
    /data-search-result="album:album-1"[\s\S]*?(?=data-search-result=)/.exec(
      html,
    )?.[0]
  assert.ok(inside)
  assert.match(inside, /aria-label="More actions for Paper Moons"/)
  assert.match(inside, /aria-label="Play Paper Moons[^"]*"/)
  assert.match(inside, /aria-label="Add Paper Moons to queue[^"]*"/)
  assert.doesNotMatch(inside, /Add album to library/)
})

test('once added, an outside row loses Outside library and Add, and gains More', () => {
  const client = newClient()
  client.setQueryData(
    ['library-addition-receipt', 'album', 'catalog', 'album-3'],
    {
      revision: 1,
      committedId: 'album-3',
    },
  )
  const groups: ShownGroup[] = [
    {
      group: {
        kind: 'album',
        total: 1,
        outsideTotal: 0,
        results: [albums[2] ?? film],
      },
      results: [albums[2] ?? film],
      expanded: false,
    },
  ]
  const html = wrap(
    <SearchResults
      text="paper"
      response={response}
      failed={false}
      groups={groups}
      recent={[]}
      highlighted={0}
      rowId={(index) => `row-${index}`}
      more={noMore}
      onRetry={async () => undefined}
      onToggleGroup={() => undefined}
      onIncludeOutside={() => undefined}
    />,
    '',
    client,
  )
  assert.match(
    html,
    /class="ds-row-by">Matched “Papierhafen” · Odile Varga · 2016</,
  )
  assert.doesNotMatch(html, /Add album to library/)
  assert.match(html, /More actions for Paper Harbour/)
})

test('each kind has the controls of its own list', () => {
  const html = results({
    response: searchResponse([
      { kind: 'artist', total: 1, outsideTotal: 0, results: [artist] },
      { kind: 'film', total: 1, outsideTotal: 0, results: [film] },
      { kind: 'track', total: 1, outsideTotal: 0, results: [track] },
    ]),
  })
  const row = (key: string) =>
    new RegExp(
      `data-search-result="${key}"[\\s\\S]*?(?=data-search-result=|$)`,
    ).exec(html)?.[0] ?? ''
  // An artist row has no play group in Artists either.
  assert.doesNotMatch(row('artist:artist-2'), /aria-label="(Play|More actions)/)
  assert.match(row('artist:artist-2'), /2 albums · 18 tracks/)
  // A film cannot be played: More alone.
  assert.doesNotMatch(row('film:film-1'), /aria-label="Play/)
  assert.match(row('film:film-1'), /More actions for Paper Lanterns/)
  assert.match(row('track:track-1'), /aria-label="Play Paper Boats/)
  assert.match(row('track:track-1'), /More actions for Paper Boats/)
})

test('the empty field lists Recently opened with each kind named, and nothing when there is none', () => {
  const html = results({ text: '', recent: [film, albums[0] ?? film] })
  assert.match(html, /<h3>Recently opened<\/h3>/)
  assert.match(html, /class="ds-row-by">Film · Hiro Tanabe · 2018</)
  assert.match(html, /class="ds-row-by">Album · Odile Varga · 2016</)
  assert.doesNotMatch(html, /aria-selected/)
  assert.equal(results({ text: '', recent: [] }), '')
})

test('no results offers Include outside library from In library only', () => {
  const none = searchResponse([], { query: 'zzz', libraryScope: 'library' })
  const html = results({ text: 'zzz', response: none, groups: [] })
  assert.match(html, /<strong>No results for “zzz”<\/strong>/)
  assert.match(html, /Searched the library only\./)
  assert.match(html, />Include outside library<\/button>/)
  const all = results({
    text: 'zzz',
    response: { ...none, libraryScope: 'all' },
    groups: [],
  })
  assert.doesNotMatch(all, /Include outside library|Searched the library/)
})

test('before the first answer the page shows placeholders, or Retry after a failure', () => {
  const waiting = results({ response: undefined, groups: [] })
  assert.equal(waiting.match(/data-placeholder=""/g)?.length, 4)
  const failed = results({ response: undefined, groups: [], failed: true })
  assert.match(failed, /role="alert"><strong>Could not search<\/strong>/)
  assert.match(failed, />Retry</)
})

function page(search: string, seed?: (client: QueryClient) => void) {
  const client = newClient()
  seed?.(client)
  return wrap(<ResourceSearch />, search, client)
}

test('the URL restores the text, the scope and the status line, with the indexing statement', () => {
  const html = page('q=paper&libraryScope=all', (client) => {
    client.setQueryData(
      ['resource-search', 'paper', 'all'],
      searchResponse(
        [
          { kind: 'film', total: 1, outsideTotal: 1, results: [film] },
          { kind: 'album', total: 12, outsideTotal: 1, results: albums },
          { kind: 'track', total: 1, outsideTotal: 0, results: [track] },
        ],
        { indexing: true },
      ),
    )
  })
  assert.match(
    html,
    /<input type="search" aria-label="Search everything"[^>]*value="paper"/,
  )
  assert.match(
    html,
    /aria-pressed="true"[^>]*aria-label="Include outside library"/,
  )
  assert.match(
    html,
    /class="ds-toolbar-count" role="status">14 results · 2 outside library</,
  )
  assert.match(
    html,
    /The search index is still being built, so some results can be missing\./,
  )
})

test('In library is the default scope; a Show all group in the URL opens with its loaded pages', () => {
  const html = page('q=paper&kind=album', (client) => {
    client.setQueryData(['resource-search', 'paper', 'library'], {
      ...response,
      libraryScope: 'library',
    })
    client.setQueryData(
      ['resource-search', 'paper', 'library', 'group', 'album'],
      {
        pages: [
          searchResponse(
            [
              {
                kind: 'album',
                total: 12,
                outsideTotal: 0,
                results: [...albums, album('album-5', 'Paper Weight')],
              },
            ],
            { libraryScope: 'library' },
          ),
        ],
        pageParams: [0],
      },
    )
  })
  assert.match(
    html,
    /aria-pressed="false"[^>]*aria-label="Include outside library"/,
  )
  assert.match(html, /role="status">14 results</)
  assert.match(html, />Show fewer<\/button>/)
  assert.match(html, /Paper Weight/)
  assert.doesNotMatch(html, /still being built/)
})

test('an empty field has no status and no results to highlight', () => {
  const html = page('')
  assert.match(html, /class="ds-toolbar-count" role="status"><\/span>/)
  assert.doesNotMatch(html, /aria-selected/)
})

test('results are not fetched while rendering on the server', () => {
  assert.equal(network.mock.callCount(), 0)
})
