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
  ProviderSearchResponseSchema,
  type ProviderSearchResponse,
} from '@repo/schemas/provider-search'
import {
  ResourceSearchResponseSchema,
  ResourceSearchResultSchema,
  type ResourceSearchResponse,
} from '@repo/schemas/resource-search'
import { EMPTY_VALUE, formatUntil } from '@repo/ui/lib/format'
import type { RecentSource } from '@/utils/recently-played'
import {
  playableSearchProviders,
  providerSearchView,
} from '@/utils/resource-search'
import type {
  ResourceSearch as ResourceSearchComponent,
  SearchResults as SearchResultsComponent,
  ShownGroup,
} from './resource-search'
import { ConfigContext } from './providers'

type Views = typeof import('./resource-search-row') &
  typeof import('./track-browse-views') &
  typeof import('./media-browse-views') &
  typeof import('./artist-browse-views') &
  typeof import('./creator-links') &
  typeof import('./track-browse-cells') &
  typeof import('./item-more') &
  typeof import('./play-controls')

require.extensions['.css'] = (module) => {
  module.exports = {}
}

const network = mock.method(globalThis, 'fetch', async () => {
  throw new Error('Network forbidden in search page tests')
})

let ResourceSearch: typeof ResourceSearchComponent
let SearchResults: typeof SearchResultsComponent
let views: Views
before(async () => {
  const page = await import('./resource-search')
  ResourceSearch = page.ResourceSearch
  SearchResults = page.SearchResults
  views = {
    ...(await import('./resource-search-row')),
    ...(await import('./track-browse-views')),
    ...(await import('./media-browse-views')),
    ...(await import('./artist-browse-views')),
    ...(await import('./creator-links')),
    ...(await import('./track-browse-cells')),
    ...(await import('./item-more')),
    ...(await import('./play-controls')),
  }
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
  durationSec: 245,
  scrobbles: 12,
  dateAdded: '2026-11-02T09:00:00.000Z',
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
  client = newClient(),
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
      providers={[]}
      onSearchProvider={() => undefined}
      onToggleProvider={() => undefined}
      onRetryProvider={async () => undefined}
      {...o}
    />,
    '',
    client,
  )
}

/** Each row's second line as text, without its links. */
const byLines = (html: string) =>
  [...html.matchAll(/class="ds-row-by">([\s\S]*?)<\/span><\/div>/g)].map(
    (match) => (match[1] ?? '').replace(/<!-- -->|<[^>]+>/g, ''),
  )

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
  assert.match(html, /class="ds-row" data-action="" id="row-5"/)
  assert.equal(html.match(/aria-selected="true"/g)?.length, 1)
  // The title link is the row's title, which Enter and Recently opened read.
  assert.match(
    html,
    /<a[^>]*class="ds-row-title"[^>]*href="\/films\/film-1"[^>]*>Paper Lanterns<\/a>/,
  )
  assert.equal(network.mock.callCount(), 0)
})

test('track meters use all available results, never the first page of a larger group', () => {
  const group: ShownGroup['group'] = {
    kind: 'track',
    total: 2,
    outsideTotal: 0,
    results: [track],
  }
  const partial = results({
    groups: [{ group, results: [track], expanded: false }],
  })
  assert.doesNotMatch(partial, /data-meter=/)
  const second = ResourceSearchResultSchema.parse({
    ...track,
    id: 'track-second',
    scrobbles: 24,
  })
  const complete = results({
    groups: [{ group, results: [track, second], expanded: true }],
  })
  assert.match(complete, /aria-valuetext="12 scrobbles, most played track 24"/)
  assert.match(
    results({ text: '', recent: [film, track] }),
    /aria-valuetext="12 scrobbles, most played track 12"/,
  )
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

test('an outside row is labelled and its More offers Add to library and Add to playlist', () => {
  const html = results()
  const outside =
    /data-search-result="album:album-3"[\s\S]*?(?=data-search-result=|$)/.exec(
      html,
    )?.[0]
  assert.ok(outside)
  assert.deepEqual(byLines(outside), [
    'Outside library · Matched “Papierhafen” · Odile Varga · 2016',
  ])
  // The artist opens as it does in Albums Browse.
  assert.match(
    outside,
    /<a[^>]*href="\/artists\/artist-1"[^>]*>Odile Varga<\/a>/,
  )
  assert.match(outside, /aria-label="More actions for Paper Harbour"/)
  assert.match(outside, /role="menuitem"[^>]*>.*Add to library</)
  assert.match(outside, /Add to playlist…/)
  assert.doesNotMatch(outside, />Open details</)
  const inside =
    /data-search-result="album:album-1"[\s\S]*?(?=data-search-result=)/.exec(
      html,
    )?.[0]
  assert.ok(inside)
  assert.match(inside, /aria-label="More actions for Paper Moons"/)
  assert.match(inside, /aria-label="Play Paper Moons[^"]*"/)
  assert.match(inside, /aria-label="Add Paper Moons to queue[^"]*"/)
  assert.doesNotMatch(inside, /Add to library/)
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
      providers={[]}
      onSearchProvider={() => undefined}
      onToggleProvider={() => undefined}
      onRetryProvider={async () => undefined}
    />,
    '',
    client,
  )
  assert.deepEqual(byLines(html), [
    'Matched “Papierhafen” · Odile Varga · 2016',
  ])
  assert.doesNotMatch(html, /Add to library/)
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
  assert.match(row('track:track-1'), /Select row 1, Paper Boats/)
})

/* Each kind is drawn with the list row of its Browse page. */

test('results are 48px Browse list rows, not compact ones', () => {
  const html = results()
  assert.match(html, /<div class="ds-list"><div class="ds-row"/)
  assert.doesNotMatch(html, /data-compact/)
})

test('a track result is the Tracks Browse list row', () => {
  const {
    SearchResultRow,
    TrackListRow,
    TrackArtistLinks,
    TrackBrowseAlbum,
    LibraryTrackPlayButton,
    ItemMore,
    searchTrackSource,
  } = views
  if (track.kind !== 'track') throw new Error('Expected a track result')
  const rowProps = { id: 'row-0', 'data-search-result': 'track:track-1' }
  const browse = wrap(
    <TrackListRow
      rowProps={rowProps}
      selected={false}
      track={{
        id: 'track-1',
        title: 'Paper Boats',
        artworkUrl: null,
        durationSec: 245,
        scrobbles: 12,
        dateAdded: '2026-11-02T09:00:00.000Z',
      }}
      titleActions={null}
      by={
        <>
          <TrackArtistLinks track={track} />
          <>
            {' '}
            · <TrackBrowseAlbum track={track} />
          </>
        </>
      }
      play={
        <LibraryTrackPlayButton
          track={searchTrackSource(track)}
          more={
            <ItemMore
              library="tracks"
              item={{ id: 'track-1', title: 'Paper Boats' }}
            />
          }
        />
      }
      tags={null}
    />,
  )
  assert.equal(wrap(<SearchResultRow result={track} id="row-0" />), browse)
  // Duration, scrobbles and the library date come with the result.
  assert.ok(
    browse.includes(
      '<div class="ds-row-meta"><span class="ds-w-num">4:05</span><span class="ds-w-num">12</span><span class="ds-w-date">2 Nov 2026</span></div>',
    ),
  )
})

test('a track result without the Browse values shows the empty value', () => {
  const { SearchResultRow } = views
  const bare = ResourceSearchResultSchema.parse({
    ...track,
    durationSec: undefined,
    scrobbles: undefined,
    dateAdded: undefined,
  })
  const empty = `<span class="ds-w-num">${EMPTY_VALUE}</span>`
  assert.ok(
    wrap(<SearchResultRow result={bare} id="row-0" />).includes(
      `<div class="ds-row-meta">${empty}${empty}<span class="ds-w-date">${EMPTY_VALUE}</span></div>`,
    ),
  )
})

test('an album result is the Albums Browse list row', () => {
  const {
    SearchResultRow,
    MediaListRow,
    CreatorLinks,
    AlbumInlinePlayButton,
    ItemMore,
    searchAlbumSource,
  } = views
  const result = albums[0] ?? film
  if (result.kind !== 'album') throw new Error('An album fixture is needed')
  const rowProps = { id: 'row-0', 'data-search-result': 'album:album-1' }
  const browse = wrap(
    <MediaListRow
      rowProps={rowProps}
      selected={false}
      item={{
        kind: 'album',
        id: 'album-1',
        title: 'Paper Moons',
        artworkUrl: null,
      }}
      by={
        <>
          <CreatorLinks creators={result.creators} kind="artist" />
          {' · 2016'}
        </>
      }
      play={
        <AlbumInlinePlayButton
          album={searchAlbumSource(result)}
          more={
            <ItemMore
              library="albums"
              item={{ id: 'album-1', title: 'Paper Moons' }}
            />
          }
        />
      }
    />,
  )
  assert.equal(wrap(<SearchResultRow result={result} id="row-0" />), browse)
  // The search carries none of the rating, number and date Albums Browse
  // lists, so the row leaves those columns out rather than filling them.
  assert.ok(browse.includes('<div class="ds-row-meta"></div>'))
})

test('an artist result is the Artists Browse list row', () => {
  const { SearchResultRow, ArtistListRow } = views
  const rowProps = { id: 'row-0', 'data-search-result': 'artist:artist-2' }
  const browse = wrap(
    <ArtistListRow
      rowProps={rowProps}
      selected={false}
      artist={{
        id: 'artist-2',
        name: 'Paper Aeroplane Club',
        artworkUrl: null,
        albumCount: 2,
      }}
      by="2 albums · 18 tracks"
    />,
  )
  assert.equal(wrap(<SearchResultRow result={artist} id="row-0" />), browse)
})

test('videos and mixes are the Subscriptions and Mixes Browse list rows', () => {
  const video = ResourceSearchResultSchema.parse({
    ...base,
    kind: 'subscription',
    id: 'video-1',
    title: 'Paper Craft',
    creators: [{ id: 'channel-1', name: 'Fold Studio' }],
    type: 'youtube',
    publishedAt: '2024-03-01T00:00:00.000Z',
    publishedPrecision: 'month',
  })
  const mix = ResourceSearchResultSchema.parse({
    ...base,
    kind: 'mix',
    id: 'mix-1',
    title: 'Paper Hour',
    creators: [{ id: 'show-1', name: 'Night Paper' }],
    type: 'nts',
    publishedAt: '2024-03-01T12:00:00.000Z',
  })
  const html = results({
    response: searchResponse([
      { kind: 'subscription', total: 1, outsideTotal: 0, results: [video] },
      { kind: 'mix', total: 1, outsideTotal: 0, results: [mix] },
    ]),
  })
  const row = (key: string) =>
    new RegExp(
      `data-search-result="${key}"[\\s\\S]*?(?=data-search-result=|$)`,
    ).exec(html)?.[0] ?? ''
  // The channel or show on the second line, then Published, Duration and,
  // for a video, Views.
  const empty = `<span class="ds-w-num">${EMPTY_VALUE}</span>`
  const published = '<span class="ds-w-date">1 Mar 2024</span>'
  assert.match(
    row('subscription:video-1'),
    /<a[^>]*href="[^"]*channel-1"[^>]*>Fold Studio<\/a>/,
  )
  assert.ok(
    row('subscription:video-1').includes(
      `<div class="ds-row-meta"><span class="ds-w-date">Mar 2024</span>${empty}${empty}</div>`,
    ),
  )
  assert.match(
    row('mix:mix-1'),
    /<a[^>]*href="[^"]*show-1"[^>]*>Night Paper<\/a>/,
  )
  assert.ok(
    row('mix:mix-1').includes(
      `<div class="ds-row-meta">${published}${empty}</div>`,
    ),
  )
})

test('playlist search and Recently opened show the same nested folders', () => {
  const playlist = ResourceSearchResultSchema.parse({
    ...base,
    kind: 'playlist',
    library: 'films',
    id: 'weekly',
    title: 'Screenings',
    playlistType: 'library',
    itemCount: 3,
    view: null,
    source: null,
    ownerName: null,
  })
  const local = searchResponse([
    { kind: 'playlist', total: 1, outsideTotal: 0, results: [playlist] },
  ])
  const client = newClient()
  client.setQueryData(['library-playlists', 'folders', 'films'], {
    folders: [
      { id: 'parent', name: 'Archive', parentId: null },
      { id: 'nested', name: 'Cinema', parentId: 'parent' },
    ],
    members: [{ folderId: 'nested', origin: 'library', playlistId: 'weekly' }],
  })
  try {
    const recent = results({ text: '', recent: [film, playlist] }, client)
    assert.match(recent, /Paper Lanterns/)
    for (const markup of [recent, results({ response: local }, client)]) {
      assert.match(
        markup,
        /Collapse Archive[\s\S]*Collapse Cinema[\s\S]*Screenings/,
      )
      assert.match(markup, /Browse films in Archive \/ Cinema/)
    }
  } finally {
    client.clear()
  }
})

test('Recently played from opens smart playlist details and keeps its Browse action and folder path', () => {
  const client = newClient()
  client.setQueryData(['library-playlists', 'folders', 'albums'], {
    folders: [
      { id: 'parent', name: 'Archive', parentId: null },
      { id: 'nested', name: 'Weekend', parentId: 'parent' },
    ],
    members: [{ folderId: 'nested', origin: 'library', playlistId: 'weekly' }],
  })
  const entry: RecentSource = {
    kind: 'library-playlist',
    key: 'library-playlist:weekly',
    itemId: 'weekly',
    title: 'Sunday',
    detail: 'Smart playlist',
    href: '/albums?smartPlaylist=weekly',
    artworkUrl: null,
    mix: null,
    playedAt: '2026-01-01T12:00:00.000Z',
    replay: {
      descriptor: { type: 'browse', collection: 'albums', params: '' },
      label: 'Sunday',
      length: 3,
    },
  }
  try {
    const markup = wrap(
      <views.RecentSourceRow entry={entry} removed={false} />,
      '',
      client,
    )
    assert.match(markup, /href="\/playlists\/library\/weekly"[^>]*>Sunday<\/a>/)
    assert.match(markup, /href="\/albums\?smartPlaylist=weekly"/)
    assert.match(markup, /Archive \/ Weekend/)
    assert.doesNotMatch(
      wrap(<views.RecentSourceRow entry={entry} removed />, '', client),
      /Archive \/ Weekend/,
    )
  } finally {
    client.clear()
  }
})

test('the empty field lists Recently opened with each kind named, and nothing when there is none', () => {
  const html = results({ text: '', recent: [film, albums[0] ?? film] })
  assert.match(html, /<h3>Recently opened<\/h3>/)
  assert.deepEqual(byLines(html), [
    'Film · Hiro Tanabe · 2018',
    'Album · Odile Varga · 2016',
  ])
  assert.doesNotMatch(html, /aria-selected/)
  assert.match(
    results({ text: '', recent: [film, track] }),
    /Select row 1, Paper Boats/,
  )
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

test('previous text or scope keeps its rows but loses its count and keyboard highlight', () => {
  for (const [q, scope] of [
    ['boats', 'all'],
    ['paper', 'library'],
  ]) {
    const html = page(`q=${q}&libraryScope=${scope}`, (client) => {
      client.setQueryData(['resource-search', q, scope], response)
    })
    assert.match(html, /Paper Lanterns/)
    assert.match(html, /role="status">Searching…</)
    assert.doesNotMatch(html, /aria-selected="true"|14 results/)
  }
})

test('an empty field has no status and no results to highlight', () => {
  const html = page('')
  assert.match(html, /class="ds-toolbar-count" role="status"><\/span>/)
  assert.doesNotMatch(html, /aria-selected/)
})

test('results are not fetched while rendering on the server', () => {
  assert.equal(network.mock.callCount(), 0)
})

/* The Spotify toggle and section (SEARCH-26 to 31) */

const spotify = playableSearchProviders[0] ?? { id: 'spotify', name: 'Spotify' }
const spotifyId = (n: number) =>
  `${'a'.repeat(20)}${String(n).padStart(2, '0')}`
const onSpotify = (n: number, kind: string, title: string, extra = {}) => ({
  kind,
  id: spotifyId(n),
  title,
  url: `https://open.spotify.com/${kind}/${spotifyId(n)}`,
  artworkUrl: null,
  ...extra,
})
const spotifyAlbum = onSpotify(1, 'album', 'Paper Satellites', {
  artists: ['Juno Halvorsen'],
  artistCredits: [{ id: spotifyId(5), name: 'Juno Halvorsen' }],
  releaseDate: '2022-03-04',
  trackCount: 11,
})
const spotifyTrack = onSpotify(2, 'track', 'Paperweight Summer', {
  artists: ['Tamsin Rook', 'Ines Moravec'],
  artistCredits: [
    { id: spotifyId(6), name: 'Tamsin Rook' },
    { id: null, name: 'Ines Moravec' },
  ],
  albumId: spotifyId(9),
  albumName: 'Lowland Hours',
})
const spotifyArtist = onSpotify(3, 'artist', 'Paper Orchard')
const spotifyPlaylist = onSpotify(4, 'playlist', 'Paper Trail Sundays', {
  trackCount: 32,
})

function spotifyResponse(
  results: object[] = [
    spotifyAlbum,
    spotifyTrack,
    spotifyArtist,
    spotifyPlaylist,
  ],
  o: Partial<ProviderSearchResponse> = {},
) {
  return ProviderSearchResponseSchema.parse({
    provider: 'spotify',
    query: 'paper',
    snapshotId: 'fixture-search-snapshot',
    status: 'ok',
    retryAt: null,
    cached: false,
    results,
    ...o,
  })
}

function spotifyView({
  text = 'paper',
  data = spotifyResponse(),
  isPlaceholderData = false,
  isError = false,
  expanded = false,
}: {
  text?: string
  data?: ProviderSearchResponse
  isPlaceholderData?: boolean
  isError?: boolean
  expanded?: boolean
} = {}) {
  return providerSearchView({
    provider: spotify,
    text,
    settled: text,
    query: { data, isPlaceholderData, isError },
    expanded,
  })
}

/** The markup of the Spotify section, from its head to the end. */
const spotifySection = (html: string) =>
  /<section[^>]*><div class="ds-section-head"><span class="ds-logo"[\s\S]*?<h3>Spotify<\/h3>[\s\S]*$/.exec(
    html,
  )?.[0] ?? ''

function spotifyRow(html: string, title: string) {
  const start = html.indexOf(`title="${title}"`)
  const row = html.lastIndexOf('<div class="ds-row"', start)
  const end = html.indexOf('<div class="ds-row"', start)
  return html.slice(row, end === -1 ? undefined : end)
}

test('the Spotify toggle is off by default and nothing of Spotify shows', () => {
  const html = page('q=paper', (client) => {
    client.setQueryData(['resource-search', 'paper', 'library'], {
      ...response,
      libraryScope: 'library',
    })
  })
  assert.match(
    html,
    /aria-pressed="false"[^>]*aria-label="Search Spotify"[^>]*title="Search Spotify as well · plays on your Spotify devices"[^>]*><span class="ds-logo"[^>]*aria-hidden="true"><\/span>Spotify<\/button>/,
  )
  assert.doesNotMatch(html, /<h3>Spotify<\/h3>/)
  assert.match(html, /role="status">14 results</)
  assert.equal(network.mock.callCount(), 0)
})

test('with providers=spotify the toggle is pressed and the section follows every library group', () => {
  const html = page('q=paper&libraryScope=all&providers=spotify', (client) => {
    client.setQueryData(
      ['resource-search', 'paper', 'all'],
      searchResponse([
        { kind: 'film', total: 1, outsideTotal: 1, results: [film] },
        { kind: 'album', total: 12, outsideTotal: 1, results: albums },
        { kind: 'track', total: 1, outsideTotal: 0, results: [track] },
      ]),
    )
    client.setQueryData(
      ['provider-search', 'spotify', 'paper', 'all'],
      spotifyResponse(),
    )
  })
  assert.match(html, /aria-pressed="true"[^>]*aria-label="Search Spotify"/)
  assert.deepEqual(headings(html), [
    'Films 1',
    'Albums 12',
    'Tracks 1',
    'Spotify 4',
  ])
  assert.ok(html.indexOf('<h3>Spotify</h3>') > html.indexOf('<h3>Tracks</h3>'))
  assert.match(
    html,
    /role="status">14 results · 2 outside library · 4 on Spotify</,
  )
  // The library's six rows come first; Spotify's continue the numbering.
  assert.match(spotifySection(html), /class="ds-row" id="[^"]*-result-6"/)
  assert.equal(network.mock.callCount(), 0)
})

test('an empty field has no Spotify section while the toggle is on', () => {
  const html = page('providers=spotify', () => undefined)
  assert.match(html, /aria-pressed="true"[^>]*aria-label="Search Spotify"/)
  assert.doesNotMatch(html, /<h3>Spotify<\/h3>/)
  assert.equal(network.mock.callCount(), 0)
})

test('before its first answer the section says Searching… over three placeholders', () => {
  const html = page('q=paper&providers=spotify', (client) => {
    client.setQueryData(['resource-search', 'paper', 'library'], {
      ...response,
      libraryScope: 'library',
    })
  })
  const section = spotifySection(html)
  assert.match(
    html,
    /<section class="ds-section" data-flush="" aria-busy="true"><div class="ds-section-head"><span class="ds-logo"/,
  )
  assert.match(
    section,
    /<h3>Spotify<\/h3><span class="ds-muted">Searching…<\/span>/,
  )
  assert.match(section, /<div class="ds-list" aria-hidden="true">/)
  assert.equal(section.match(/data-placeholder=""/g)?.length, 3)
  // No answer for the current text: the status line has no Spotify part.
  assert.match(html, /role="status">14 results</)
})

test('an earlier answer stays on screen, busy, while the next one loads', () => {
  const html = results({
    providers: [spotifyView({ isPlaceholderData: true })],
  })
  const section = spotifySection(html)
  assert.match(
    html,
    /aria-busy="true"><div class="ds-section-head"><span class="ds-logo"/,
  )
  assert.match(section, /<span class="ds-muted">Searching…<\/span>/)
  assert.match(section, /Paper Satellites/)
  assert.doesNotMatch(section, /data-placeholder/)
})

test('each Spotify kind has the controls the app has for it', () => {
  const html = results({ providers: [spotifyView()] })
  const section = spotifySection(html)
  assert.doesNotMatch(section, /data-search-result|Outside library/)
  for (const { title, kind } of [
    { title: 'Paper Satellites', kind: 'album' },
    { title: 'Paperweight Summer', kind: 'track' },
  ]) {
    const row = spotifyRow(section, title)
    const order = [
      `aria-label="Play ${title}`,
      `aria-label="Add ${title} to queue`,
      `aria-label="More actions for ${title}"`,
      `aria-label="Open on Spotify: ${title} (opens in a new tab)"`,
    ].map((label) => row.indexOf(label))
    assert.ok(
      order.every((at) => at > 0),
      title,
    )
    assert.deepEqual(
      order,
      [...order].sort((a, b) => a - b),
      title,
    )
    assert.match(row, /role="menuitem"[^>]*>.*Add to library</, kind)
    assert.match(row, /Add to playlist…/, kind)
  }
  for (const title of ['Paper Orchard', 'Paper Trail Sundays']) {
    const row = spotifyRow(section, title)
    assert.match(
      row,
      new RegExp(
        `aria-label="Open on Spotify: ${title} \\(opens in a new tab\\)"`,
      ),
    )
    assert.doesNotMatch(row, /aria-label="(Play|Add |More actions)/)
  }
  // Artwork and title point into the app; the service icon still opens Spotify.
  const album = spotifyRow(section, 'Paper Satellites')
  const artworkAndTitle = [
    ...album.matchAll(/<a\b[^>]*class="(?:bi-thumb-link|ds-row-title)"[^>]*>/g),
  ]
  assert.equal(artworkAndTitle.length, 2)
  for (const [link] of artworkAndTitle) {
    assert.match(link, /href="\//)
    assert.ok(link.includes(spotifyId(1)))
    assert.doesNotMatch(link, /target="_blank"/)
  }
  const track = spotifyRow(section, 'Paperweight Summer')
  assert.match(track, /<a[^>]+>Tamsin Rook<\/a>/)
  assert.ok(track.includes(spotifyId(6)))
  assert.match(track, /<a[^>]+href="\/artists\?[^"]+"[^>]*>Ines Moravec<\/a>/)
  assert.match(track, /<a[^>]+>Lowland Hours<\/a>/)
  assert.ok(track.includes(spotifyId(9)))
})

test("a Spotify row's line starts with its kind", () => {
  const section = spotifySection(results({ providers: [spotifyView()] }))
  assert.deepEqual(
    [...section.matchAll(/class="ds-row-by">([\s\S]*?)<\/span>/g)].map(
      ([, contents]) => contents?.replace(/<[^>]*>/g, ''),
    ),
    [
      'Album · Juno Halvorsen · 2022',
      'Track · Tamsin Rook, Ines Moravec · Lowland Hours',
      'Artist',
      'Playlist · 32 tracks',
    ],
  )
})

test('Show all appears above six Spotify results and lists them all', () => {
  const many = (count: number) =>
    spotifyResponse(
      Array.from({ length: count }, (_, index) =>
        onSpotify(index + 10, 'artist', `Paper Kite ${index + 1}`),
      ),
    )
  const six = spotifySection(
    results({ providers: [spotifyView({ data: many(6) })] }),
  )
  assert.doesNotMatch(six, /Show all/)
  assert.equal(six.match(/class="ds-row"/g)?.length, 6)
  const nine = spotifySection(
    results({ providers: [spotifyView({ data: many(9) })] }),
  )
  assert.match(nine, /<span class="ds-muted">9<\/span>/)
  assert.match(nine, /aria-expanded="false"[^>]*>Show all 9<\/button>/)
  assert.equal(nine.match(/class="ds-row"/g)?.length, 6)
  const open = spotifySection(
    results({ providers: [spotifyView({ data: many(9), expanded: true })] }),
  )
  assert.match(open, /aria-expanded="true"[^>]*>Show fewer<\/button>/)
  assert.equal(open.match(/class="ds-row"/g)?.length, 9)
})

test('the arrow keys move on from the library rows into the Spotify rows', () => {
  const html = results({ providers: [spotifyView()], highlighted: 7 })
  const section = spotifySection(html)
  assert.match(html, /class="ds-row" data-action="" id="row-5"/)
  assert.match(section, /class="ds-row" id="row-6"/)
  assert.match(section, /class="ds-row" aria-selected="true" id="row-7"/)
  assert.match(section, /class="ds-row" id="row-9"/)
  assert.equal(html.match(/aria-selected="true"/g)?.length, 1)
})

test('Spotify says why it cannot search, or that a search failed', () => {
  const status = (o: Partial<ProviderSearchResponse>) =>
    spotifySection(
      results({
        providers: [spotifyView({ data: spotifyResponse([], o) })],
      }),
    )
  const offline = status({ status: 'not-connected' })
  assert.match(offline, /<span class="ds-muted">Not connected<\/span>/)
  assert.match(
    offline,
    /<span>Spotify is not connected\.<\/span><a[^>]*href="\/providers\/spotify\?tab=settings"[^>]*>Open Providers<\/a>/,
  )
  const market = status({ status: 'market-required' })
  assert.match(market, /<span class="ds-muted">Market needed<\/span>/)
  assert.match(
    market,
    /<span>Set a Spotify market in Providers to search\.<\/span><a[^>]*>Open Providers<\/a>/,
  )
  const retryAt = '2026-11-29T14:20:00.000Z'
  const paused = status({ status: 'cooldown', retryAt })
  assert.match(paused, /<span class="ds-muted">Paused<\/span>/)
  assert.match(
    paused,
    /paused until [^<]*<\/span><button[^>]*>.*Retry<\/button>/,
  )
  assert.doesNotMatch(offline, />Retry</)
  assert.doesNotMatch(market, />Retry</)
  assert.ok(
    paused.includes(
      `<span>Spotify requests are paused until ${formatUntil(retryAt)}.</span>`,
    ),
  )
  assert.match(
    status({ status: 'cooldown' }),
    /<span>Spotify requests are paused\. Try again shortly\.<\/span>/,
  )
  assert.match(
    status({}),
    /<h3>Spotify<\/h3><span class="ds-muted">No results<\/span><\/div><\/section>/,
  )
  const failed = spotifySection(
    results({ providers: [spotifyView({ isError: true })] }),
  )
  assert.match(
    failed,
    /<h3>Spotify<\/h3><\/div><div class="ds-state" data-size="sm" role="alert"><strong>Could not search Spotify<\/strong>/,
  )
  assert.match(failed, />Retry</)
  assert.doesNotMatch(failed, /class="ds-row"/)
})

test('with one letter the section asks for more', () => {
  const section = spotifySection(
    results({ text: 'p', providers: [spotifyView({ text: 'p' })] }),
  )
  assert.match(
    section,
    /<h3>Spotify<\/h3><span class="ds-muted">Type two letters or more<\/span><\/div><\/section>/,
  )
})

test('no library results offer Spotify while it is off, and head its section while it is on', () => {
  const none = searchResponse([], { query: 'zzz', libraryScope: 'library' })
  const off = results({ text: 'zzz', response: none, groups: [] })
  assert.match(
    off,
    /<strong>No results for “zzz”<\/strong><span>Searched the library only\.<\/span><span class="ds-actions"><button[^>]*>.*Include outside library<\/button><button[^>]*aria-pressed="false"[^>]*aria-label="Search Spotify"[^>]*title="Search Spotify as well · plays on your Spotify devices"[^>]*><span class="ds-logo"[^>]*><\/span>Spotify<\/button><\/span>/,
  )
  const outside = results({
    text: 'zzz',
    response: { ...none, libraryScope: 'all' },
    groups: [],
  })
  assert.doesNotMatch(outside, /Include outside library/)
  assert.match(outside, /aria-label="Search Spotify"/)
  const on = results({
    text: 'zzz',
    response: none,
    groups: [],
    providers: [spotifyView({ text: 'zzz' })],
  })
  assert.match(
    on,
    /^<div class="ds-state" data-size="sm" role="status"><strong>No results in the library<\/strong><\/div><section/,
  )
  assert.doesNotMatch(on, /No results for|Include outside library/)
  assert.match(
    spotifySection(on),
    /class="ds-row" aria-selected="true" id="row-0"/,
  )
})
