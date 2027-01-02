import assert from 'node:assert/strict'
import { mock, test } from 'node:test'
import React, { type ComponentProps, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  hashKey,
  QueryClient,
  QueryClientProvider,
  QueryObserver,
} from '@tanstack/react-query'
import {
  PathnameContext,
  SearchParamsContext,
} from 'next/dist/shared/lib/hooks-client-context.shared-runtime'
import { AppRouterContext } from 'next/dist/shared/lib/app-router-context.shared-runtime'
import {
  LibraryPlaylistDetailSchema,
  LibraryPlaylistEntriesPageSchema,
  type LibraryPlaylistLibrary,
} from '@repo/schemas/library-playlists'
import {
  LibraryPlaylistDetail,
  LibraryPlaylistEntryList,
} from './library-playlist-detail'
import LibraryPlaylistPageClient from './pages/library-playlist-page-client'
import { ConfigContext } from './providers'
import {
  libraryPlaylistEntriesKey,
  libraryPlaylistKey,
  libraryPlaylistMembershipsKey,
} from '@/utils/library-playlists'
import { DETAIL_REQUEST_TIMEOUT_MS } from '@/utils/detail-request'
import { libraryWriteState } from '@/utils/library-writes'
import type { BrowseView } from '@/utils/media-grid'
import { formatDate, formatDateTime } from '@repo/ui/lib/format'

/** The app router the detail lists' filter links navigate with. */
const testRouter = {
  back: () => undefined,
  forward: () => undefined,
  refresh: () => undefined,
  hmrRefresh: () => undefined,
  push: () => undefined,
  replace: () => undefined,
  prefetch: () => undefined,
}

const network = mock.method(globalThis, 'fetch', async () => {
  throw new Error('Network forbidden in UI tests')
})

const timestamp = '2026-11-01T00:00:00.000Z'
const media = {
  artworkUrl: null,
  originalTitle: null,
  summary: null,
  releaseDate: null,
  sourceLabel: null,
  metadata: null,
  tags: [],
  links: [],
  providerReferences: [],
  playlists: [],
  createdAt: timestamp,
  updatedAt: timestamp,
}
const items: Record<LibraryPlaylistLibrary, unknown> = {
  tracks: {
    id: 'track-1',
    mediaType: 'track',
    title: 'Harbour Lights',
    artworkUrl: null,
    releaseDate: null,
    artists: ['Mira Kestrel'],
    albumName: 'Paper Moons',
    album: null,
    albumLinkStrategy: null,
    albumTags: [],
    playlists: [],
    durationSec: 200,
    dateAdded: null,
    spotifyTrackId: '1234567890ABCDEFGHIJK1',
    spotifyMatch: 'spotify-import',
    spotifyUrl: null,
    isrc: null,
    scrobbles: 0,
    lastListenedAt: null,
  },
  albums: {
    ...media,
    metadata: { browse: { scrobbles: 24 } },
    id: 'album-1',
    mediaType: 'album',
    slug: 'paper-moons',
    title: 'Paper Moons',
    credits: [
      { id: 'artist-1', name: 'Mira Kestrel', role: 'artist', billingOrder: 0 },
    ],
    dateAdded: null,
    durationSec: null,
    spotifyUrl: null,
    trackCount: 9,
  },
  films: {
    ...media,
    id: 'film-1',
    mediaType: 'film',
    slug: 'winter-index',
    title: 'Winter Index',
    credits: [
      { id: 'person-1', name: 'Ada Lune', role: 'director', billingOrder: 0 },
    ],
    runtimeMinutes: 90,
    watched: false,
    sourceKind: null,
    budget: null,
    boxOffice: null,
  },
  subscriptions: {
    type: 'youtube',
    id: 'abcdefghijk',
    sourceId: `UC${'c'.repeat(22)}`,
    sourceTitle: 'Example Repairs',
    sourceThumbnailUrl: null,
    title: 'Fixing radios',
    description: 'Valves and dials.',
    tags: [],
    publishedAt: timestamp,
    publishedPrecision: 'time',
    durationSec: 754,
    url: 'https://www.youtube.com/watch?v=abcdefghijk',
    viewCount: 12,
    likeCount: null,
    commentCount: null,
    live: 'none',
  },
  mixes: {
    type: 'rinse',
    id: 'rinse.example-show-1',
    sourceId: 'rinse.example-show',
    sourceTitle: 'Lantern Club',
    sourceThumbnailUrl: null,
    title: 'Lantern Club late set',
    description: 'Late set.',
    tags: [],
    publishedAt: timestamp,
    publishedPrecision: 'day',
    durationSec: 3600,
    url: 'https://www.rinse.fm/episodes/example-show-1',
    artworkUrl: null,
    artists: [],
    audioUrl: null,
  },
}

function playlist(
  library: LibraryPlaylistLibrary,
  entryCount: number,
  repeatCount = 0,
) {
  return LibraryPlaylistDetailSchema.parse({
    id: `pl-${library}`,
    library,
    type: 'playlist',
    name: 'Late Shift',
    entryCount,
    view: null,
    updatedAt: '2026-11-28T08:00:00.000Z',
    createdAt: timestamp,
    repeatCount,
  })
}

/**
 * The detail, or with `view` its entries alone in that view: a server render
 * shows the stored view's default.
 */
function render(
  library: LibraryPlaylistLibrary,
  entryCount = 1,
  repeats = 0,
  view?: BrowseView,
  browse?: ComponentProps<typeof LibraryPlaylistDetail>['browse'],
  location: PageLocation = defaultLocation,
  position = 1,
) {
  const detail = playlist(library, entryCount, repeats)
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  client.setQueryData(libraryPlaylistKey(detail.id), detail)
  const parsed = LibraryPlaylistEntriesPageSchema.safeParse({
    library,
    page: 1,
    size: 100,
    hasMore: false,
    items: entryCount
      ? [
          {
            id: 'entry-1',
            position,
            addedAt: '2026-11-20T10:00:00.000Z',
            item: items[library],
          },
        ]
      : [],
  })
  assert.ok(parsed.success, `${library}: ${parsed.error?.message}`)
  const page = parsed.data
  client.setQueryData(
    [...libraryPlaylistEntriesKey(detail.id), entryCount, detail.updatedAt, 1],
    {
      items: page.items.map((entry) => ({ ...entry, library })),
      hasMore: false,
      totalCount: entryCount,
    },
  )
  try {
    return renderContent(
      client,
      view ? (
        <LibraryPlaylistEntryList
          playlist={detail}
          view={view}
          onViewChange={() => undefined}
        />
      ) : (
        <LibraryPlaylistDetail id={detail.id} browse={browse} />
      ),
      location,
    )
  } finally {
    client.clear()
    assert.equal(network.mock.callCount(), 0)
  }
}

function renderView(client: QueryClient, id: string) {
  return renderContent(client, <LibraryPlaylistDetail id={id} />)
}

/** The page the detail is shown on. */
type PageLocation = { pathname: string; search: string }
const defaultLocation: PageLocation = { pathname: '/playlists', search: '' }

function renderContent(
  client: QueryClient,
  content: ReactNode,
  location: PageLocation = defaultLocation,
) {
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <ConfigContext.Provider
        value={{
          appUrl: 'http://localhost:3001',
          apiBaseUrl: 'http://localhost:4001',
        }}
      >
        <AppRouterContext.Provider value={testRouter}>
          <PathnameContext.Provider value={location.pathname}>
            <SearchParamsContext.Provider
              value={new URLSearchParams(location.search)}
            >
              {content}
            </SearchParamsContext.Provider>
          </PathnameContext.Provider>
        </AppRouterContext.Provider>
      </ConfigContext.Provider>
    </QueryClientProvider>,
  )
}

const libraries = [
  ['tracks', 'Tracks', 'Artists', 'Mira Kestrel', 'Harbour Lights', 'track'],
  ['albums', 'Albums', 'Artists', 'Mira Kestrel', 'Paper Moons', 'album'],
  ['films', 'Films', 'Directors', 'Ada Lune', 'Winter Index', 'film'],
  [
    'subscriptions',
    'Items',
    'Channel',
    'Example Repairs',
    'Fixing radios',
    'subscription',
  ],
  ['mixes', 'Mixes', 'Show', 'Lantern Club', 'Lantern Club late set', 'mix'],
] as const

test('the header has the kind, the name, its facts and the Filter action', () => {
  const html = render('tracks', 52)
  assert.match(html, /<span class="ds-detail-kind">Playlist<\/span>|>Playlist</)
  assert.match(html, /<h2 class="ds-detail-title">Late Shift<\/h2>/)
  assert.match(html, /52 tracks/)
  assert.match(html, /Updated 28 Nov 2026/)
  assert.match(html, />Library</)
  const filter = html.match(/<a[^>]*href="([^"]+)"[^>]*>Filter tracks<\/a>/)
  assert.ok(filter?.[1], 'Filter tracks')
  const url = new URL(filter[1].replaceAll('&amp;', '&'), 'http://x')
  assert.equal(url.pathname, '/tracks')
  assert.deepEqual(JSON.parse(url.searchParams.get('filters') ?? ''), [
    { field: 'libraryPlaylist', value: 'pl-tracks', mode: 'required' },
  ])
  assert.match(render('albums'), />Filter albums<\/a>/)
  for (const [library, label] of [
    ['films', 'Filter films'],
    ['subscriptions', 'Filter items'],
    ['mixes', 'Filter mixes'],
  ] as const) {
    const link = render(library).match(
      new RegExp(`<a[^>]*href="([^"]+)"[^>]*>${label}</a>`),
    )
    assert.ok(link?.[1], label)
    assert.equal(
      new URL(link[1].replaceAll('&amp;', '&'), 'http://x').pathname,
      `/${library}`,
    )
  }
})

test('smart playlist details show the saved query and Open in Browse without manual entries', (t) => {
  for (const [library] of libraries) {
    const detail = playlist(library, 0)
    const client = new QueryClient()
    t.after(() => client.clear())
    client.setQueryData(libraryPlaylistKey(detail.id), {
      ...detail,
      type: 'smart',
      entryCount: null,
      view: { q: 'night' },
    })
    const html = renderView(client, detail.id)
    assert.match(html, />Smart playlist</)
    assert.match(html, /Search: “night”/)
    assert.match(
      html,
      new RegExp(
        `href="/${library}\\?q=night&amp;smartPlaylist=${detail.id}"[^>]*>Open in Browse`,
      ),
    )
    assert.match(html, /Delete smart playlist/)
    assert.doesNotMatch(
      html,
      /Empty playlist|Remove repeats|Remove from this playlist/,
    )
    const music = library === 'tracks' || library === 'albums'
    for (const label of [
      'Overview',
      'Explore',
      'Listening',
      'Coverage',
      'Sources',
    ])
      assert.equal(html.includes(`>${label}<`), music, `${library} ${label}`)
    assert.equal(
      html.includes('>Play<'),
      library === 'tracks' || library === 'albums',
    )
    assert.equal(
      client.getQueriesData({ queryKey: libraryPlaylistEntriesKey(detail.id) })
        .length,
      0,
    )
  }
})

test('Explore is a playlist tab even for libraries where reading lists is refused', () => {
  for (const [library] of libraries)
    assert.match(render(library), /role="tab"[^>]*>Explore</)
})

test('the entries section has the filter button with Show in Browse for this playlist', () => {
  for (const [library, title] of libraries) {
    const name = library === 'subscriptions' ? 'Subscriptions' : title
    const aside = render(library).match(
      new RegExp(
        `<h3>${title}</h3><span class="ds-section-aside">([\\s\\S]*?)</span>`,
      ),
    )?.[1]
    assert.ok(aside, `${title} aside`)
    assert.match(
      aside,
      /<button[^>]*aria-label="Filter options" title="Filter options"[^>]*>/,
    )
    const link = aside.match(
      new RegExp(`role="menuitem"[^>]*href="([^"]+)"[^>]*>Show in ${name}</a>`),
    )
    assert.ok(link?.[1], `Show in ${name}`)
    // Outside a Browse page there is nothing behind the drawer to filter.
    assert.doesNotMatch(aside, /Add as filter/)
    const url = new URL(link[1].replaceAll('&amp;', '&'), 'http://x')
    assert.equal(url.pathname, `/${library}`)
    assert.deepEqual(JSON.parse(url.searchParams.get('filters') ?? ''), [
      { field: 'libraryPlaylist', value: `pl-${library}`, mode: 'required' },
    ])
  }
  assert.doesNotMatch(
    render('tracks', 0),
    />Show in Tracks<\/a>|aria-label="Filter options"/,
  )
})

test('in front of the same library’s Browse page the filter menu has Add as filter', () => {
  const addFilter = () => undefined
  for (const [library] of libraries) {
    assert.match(
      render(library, 1, 0, undefined, { library, addFilter }),
      /role="menuitem"[^>]*>Add as filter</,
      library,
    )
    const other = library === 'tracks' ? 'albums' : 'tracks'
    assert.doesNotMatch(
      render(library, 1, 0, undefined, { library: other, addFilter }),
      /Add as filter/,
      library,
    )
  }
})

test('More has Rename and Delete playlist', () => {
  const html = render('tracks')
  const menu = html.match(
    /<div[^>]*role="menu" aria-label="More actions"[\s\S]*?<\/div>/,
  )?.[0]
  assert.ok(menu, 'More actions menu')
  const labels = [
    ...menu.matchAll(/role="menuitem"[^>]*>(?:<svg[\s\S]*?<\/svg>)?([^<]+)</g),
  ].map(([, label]) => label)
  assert.deepEqual(labels.slice(0, 2), ['Rename', 'Delete playlist'])
})

/** Each library's table header: Position, its Browse columns and Added to playlist. */
const tableHeads: Record<LibraryPlaylistLibrary, string[]> = {
  tracks: [
    '',
    'Position',
    'Title',
    'Artists',
    'Album',
    'Duration',
    'Added to playlist',
    'Scrobbles',
    'Share',
    'Playlists',
    'Tags',
  ],
  albums: [
    'Position',
    'Title',
    'Artists',
    'Released',
    'Added',
    'Tracks',
    'Scrobbles',
    'RYM',
    'Added to playlist',
    'Tags',
  ],
  films: [
    'Position',
    'Title',
    'Directors',
    'Released',
    'Runtime',
    'Watched',
    'Added',
    'IMDb',
    'Metacritic',
    'RT',
    'Added to playlist',
    'Tags',
  ],
  subscriptions: [
    'Position',
    'Title',
    'Channel',
    'Published',
    'Duration',
    'Watched',
    'Added to playlist',
  ],
  mixes: [
    'Position',
    'Title',
    'Show',
    'Station',
    'Artist',
    'Broadcast',
    'Duration',
    'Listened',
    'Added to playlist',
  ],
}

test("every library's table has Position, its Browse columns and Added to playlist", () => {
  for (const [library, title, , by, item, kind] of libraries) {
    const html = render(library, 1, 0, 'table')
    const table = html.match(
      new RegExp(
        `<table class="ds-table" aria-label="${title}" aria-rowcount="2"[\\s\\S]*?</table>`,
      ),
    )?.[0]
    assert.ok(table, `${library} table`)
    assert.equal(table.includes('Select visible rows'), library === 'tracks')
    if (library === 'tracks')
      assert.match(table, /Select row 1, Harbour Lights/)
    const heads = [...table.matchAll(/<th[^>]*>([\s\S]*?)<\/th>/g)].map(
      ([, cell = '']) =>
        cell.replace(/<span class="ds-th-resizer"[\s\S]*?<\/span>/g, ''),
    )
    assert.deepEqual(
      heads.map((cell) => cell.replace(/<[^>]+>/g, '')),
      tableHeads[library],
      library,
    )
    assert.match(table, new RegExp(`>${item}</a>`))
    assert.match(table, new RegExp(`>${by}<`))
    assert.match(
      table,
      /<time dateTime="2026-11-20T10:00:00.000Z"[^>]*>20 Nov 2026<\/time>/,
    )
    assert.match(table, /aria-label="More actions for [^"]+"/)
    assert.match(table, />Add to another playlist…</)
    assert.match(table, />Remove from this playlist</)
    assert.match(table, />Open details</)
    const plays = /aria-label="Play [^"]+"/.test(table)
    assert.equal(plays, library === 'tracks' || library === 'albums', kind)
  }
})

test("Grid and List draw each library's Browse card and row, and the table its title cell", () => {
  const hrefs: Record<LibraryPlaylistLibrary, string> = {
    tracks: '/tracks/track-1',
    albums: '/albums/album-1',
    films: '/films/film-1',
    subscriptions: '/subscriptions/abcdefghijk',
    mixes: '/mixes/rinse.example-show-1',
  }
  for (const [library, , , by, item] of libraries) {
    const href = hrefs[library]
    // Albums and Films draw MediaCard; the other kinds draw ItemArt.
    const link = library === 'albums' || library === 'films' ? 'browse' : 'bi'
    const plays = library === 'tracks' || library === 'albums'
    const cards = render(library, 1, 0, 'grid')
    assert.match(cards, /aria-pressed="true" aria-label="Grid view"/, library)
    assert.doesNotMatch(cards, /<table/)
    const card = cards.match(/<article class="ds-card"[\s\S]*?<\/article>/)?.[0]
    assert.ok(card, `${library} card`)
    assert.match(
      card,
      new RegExp(`class="${link}-art-link"[^>]*href="${href}"`),
      library,
    )
    assert.match(card, new RegExp(`class="ds-card-title"[^>]*>${item}</a>`))
    assert.match(card, new RegExp(`>${by}<`))
    // The playlist position leads the byline, as the old entry list showed it.
    assert.match(card, /#(<!-- -->)?1(<!-- -->)? · /, library)
    assert.match(card, /data-place="tile"/)
    assert.match(card, />Remove from this playlist</)
    assert.equal(/aria-label="Play [^"]+"/.test(card), plays, library)

    const rows = render(library, 1, 0, 'list')
    assert.match(rows, /aria-pressed="true" aria-label="List view"/, library)
    assert.doesNotMatch(rows, /<table/)
    const row = rows.match(
      /<div class="ds-row" data-item-index="0">[\s\S]*?role="menu"/,
    )?.[0]
    assert.ok(row, `${library} row`)
    if (library === 'albums') {
      assert.match(rows, /aria-valuetext="24 scrobbles, most played album 24"/)
      assert.doesNotMatch(render(library, 101, 0, 'list'), /role="meter"/)
    }
    assert.match(
      row,
      new RegExp(`class="${link}-thumb-link"[^>]*href="${href}"`),
      library,
    )
    assert.match(row, new RegExp(`class="ds-row-title"[^>]*>${item}</a>`))
    assert.match(row, new RegExp(`>${by}<`))
    assert.match(row, /#(<!-- -->)?1(<!-- -->)? · /, library)
    assert.match(row, /data-place="row"/)
    assert.equal(/aria-label="Play [^"]+"/.test(row), plays, library)

    const table = render(library, 1, 0, 'table')
    assert.match(
      table,
      new RegExp(
        `<span class="ds-cell-id"><a[^>]*class="${link}-thumb-link"[^>]*href="${href}"[\\s\\S]*?<a class="ds-cell-title"[^>]*>${item}</a>`,
      ),
      library,
    )
  }
})

test('the table formats Position and gives Added to playlist its date and time', () => {
  const addedAt = '2026-11-20T10:00:00.000Z'
  for (const [library] of libraries) {
    const html = render(library, 1, 0, 'table', undefined, undefined, 1234)
    assert.match(
      html,
      /<td[^>]*class="[^"]*ds-muted[^"]*"[^>]*>1,234<\/td>/,
      library,
    )
    assert.ok(
      html.includes(
        `<time dateTime="${addedAt}" title="${formatDateTime(addedAt)}">${formatDate(addedAt)}</time>`,
      ),
      library,
    )
  }
})

/** Where the artist value in a tracks playlist's list row leads. */
function artistHref(location?: { pathname: string; search: string }) {
  const html = render('tracks', 1, 0, 'list', undefined, location)
  const href = html.match(
    /data-workspace-href="([^"]+)" data-workspace-label="Mira Kestrel"/,
  )?.[1]
  assert.ok(href, 'artist value')
  const url = new URL(href.replaceAll('&amp;', '&'), 'http://x')
  return {
    pathname: url.pathname,
    filters: JSON.parse(url.searchParams.get('filters') ?? '[]'),
  }
}

test("an entry's values open its library's Browse, keeping that page's filters when it is open", () => {
  const artist = { field: 'artist', value: 'Mira Kestrel' }
  assert.deepEqual(artistHref(), { pathname: '/tracks', filters: [artist] })
  const genre = { field: 'genre', value: 'Ambient' }
  assert.deepEqual(
    artistHref({
      pathname: '/tracks',
      search: `filters=${encodeURIComponent(JSON.stringify([genre]))}`,
    }),
    { pathname: '/tracks', filters: [genre, artist] },
  )
  // Another library's Browse page keeps its own filters to itself.
  assert.deepEqual(
    artistHref({
      pathname: '/albums',
      search: `filters=${encodeURIComponent(JSON.stringify([genre]))}`,
    }),
    { pathname: '/tracks', filters: [artist] },
  )
})

test('the header plays the entries in Albums and Tracks only', () => {
  for (const [library] of libraries) {
    const html = render(library)
    const header = html.slice(0, html.indexOf('<section'))
    assert.equal(
      /aria-label="Play Late Shift[^"]*"/.test(header),
      library === 'tracks' || library === 'albums',
      library,
    )
  }
})

test('repeated entries show the notice with Remove repeats', () => {
  const html = render('tracks', 6, 3)
  assert.match(
    html,
    /<div class="ds-notice" role="status">[\s\S]*?<span>3 tracks are in this playlist more than once\.<\/span>[\s\S]*?>Remove repeats<\/button>/,
  )
  assert.ok(html.indexOf('more than once') < html.indexOf('<h3>Tracks</h3>'))
  assert.doesNotMatch(render('tracks', 6, 0), /more than once|Remove repeats/)
})

test('an empty playlist says so in its library’s words', () => {
  for (const [library, title] of libraries) {
    const html = render(library, 0)
    assert.match(
      html,
      new RegExp(
        `<h3>${title}</h3>[\\s\\S]*?<div class="ds-state" data-size="sm" role="status"><strong>Empty playlist</strong><span>Add ${title.toLowerCase()} from Browse\\.</span></div>`,
      ),
    )
    assert.doesNotMatch(html, /<table/)
  }
})

const record = playlist('tracks', 52, 3)

/** The playlist's row among an item's playlists, with values that differ from its record. */
const listRow = {
  id: record.id,
  library: 'tracks',
  type: 'playlist',
  name: 'Listed shift',
  entryCount: 9,
  view: null,
  updatedAt: '2026-11-20T08:00:00.000Z',
  containsItem: true,
}

/** Caches an item's playlists holding the row, fetched after any write settled. */
function seedRow(client: QueryClient) {
  client.setQueryData(
    libraryPlaylistMembershipsKey('tracks', 'track-1'),
    [listRow],
    { updatedAt: Math.max(Date.now(), libraryWriteState().settledAt) + 1 },
  )
}

/** Lets pending promises and response bodies settle. */
async function flush() {
  for (let turn = 0; turn < 5; turn += 1)
    await new Promise((resolve) => setImmediate(resolve))
}

const writeControls =
  /<button|<table|aria-label="More actions"|Filter tracks|Rename|Delete playlist|Remove repeats|aria-label="Play /

test('a cached list row shows at once while the playlist loads, without controls that act', () => {
  const client = new QueryClient()
  seedRow(client)
  const html = renderView(client, record.id)
  assert.match(html, /<h2 class="ds-detail-title">Listed shift<\/h2>/)
  assert.match(
    html,
    /<span>9 tracks<\/span><span>Updated 20 Nov 2026<\/span><span>Library<\/span>/,
  )
  assert.match(
    html,
    /role="status" aria-label="Loading the rest of this playlist"/,
  )
  assert.doesNotMatch(html, writeControls)
  assert.doesNotMatch(html, /aria-label="Loading playlist"/)
  assert.equal(client.getQueryData(libraryPlaylistKey(record.id)), undefined)
  assert.equal(network.mock.callCount(), 0)
})

test("the API's record replaces the placeholder and brings the controls", () => {
  const client = new QueryClient()
  seedRow(client)
  client.setQueryData(libraryPlaylistKey(record.id), record)
  const html = renderView(client, record.id)
  assert.match(html, /<h2 class="ds-detail-title">Late Shift<\/h2>/)
  assert.match(html, /<span>52 tracks<\/span><span>Updated 28 Nov 2026<\/span>/)
  assert.doesNotMatch(html, /Listed shift|Loading the rest/)
  assert.match(html, /aria-label="More actions"/)
  assert.match(html, />Filter tracks<\/a>/)
  assert.match(html, /Remove repeats/)
  assert.match(html, /aria-label="Play Late Shift/)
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
      : Response.json({ statusCode: 200, message: 'OK', data: record }),
  )
  assert.match(renderView(client, record.id), /Loading the rest/)
  const query = client
    .getQueryCache()
    .find({ queryKey: libraryPlaylistKey(record.id), exact: true })
  assert.ok(query)
  const failed = query.fetch().catch(() => undefined)
  for (let step = 0; step < 10; step += 1) {
    await flush()
    t.mock.timers.tick(1000)
  }
  await failed
  assert.equal(query.state.status, 'error')
  assert.equal(fetches.mock.callCount(), 4)
  const html = renderView(client, record.id)
  assert.match(html, /<h2 class="ds-detail-title">Listed shift<\/h2>/)
  assert.match(html, /<span>9 tracks<\/span>/)
  assert.match(html, /Could not load the rest of this playlist\./)
  assert.match(html, />Retry<\/button>/)
  assert.doesNotMatch(html, /aria-label="Loading/)

  answer = 'record'
  const retried = query.fetch()
  await flush()
  await retried
  const loaded = renderView(client, record.id)
  assert.match(loaded, /<h2 class="ds-detail-title">Late Shift<\/h2>/)
  assert.doesNotMatch(loaded, /Could not load the rest|Listed shift/)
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
  renderView(client, record.id)
  const query = client
    .getQueryCache()
    .find({ queryKey: libraryPlaylistKey(record.id), exact: true })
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
  const html = renderView(client, record.id)
  assert.match(html, /Listed shift/)
  assert.match(html, /Could not load the rest of this playlist\./)
  assert.doesNotMatch(html, /aria-label="Loading/)
})

test('a request the page starts ends in the failure state after the time limit', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const observers = t.mock.method(QueryObserver.prototype, 'setOptions')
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
  const noNavigation = () => undefined
  const router = {
    back: noNavigation,
    forward: noNavigation,
    refresh: noNavigation,
    hmrRefresh: noNavigation,
    push: noNavigation,
    replace: noNavigation,
    prefetch: noNavigation,
  }
  const renderPage = () =>
    renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <ConfigContext.Provider
          value={{
            appUrl: 'http://localhost:3001',
            apiBaseUrl: 'http://localhost:4001',
          }}
        >
          <AppRouterContext.Provider value={router}>
            <AppRouterContext.Provider value={testRouter}>
              <PathnameContext.Provider value={`/playlists/${record.id}`}>
                <SearchParamsContext.Provider value={new URLSearchParams()}>
                  <LibraryPlaylistPageClient playlistId={record.id} />
                </SearchParamsContext.Provider>
              </PathnameContext.Provider>
            </AppRouterContext.Provider>
          </AppRouterContext.Provider>
        </ConfigContext.Provider>
      </QueryClientProvider>,
    )
  assert.match(renderPage(), /Listed shift/)
  // The page's observer is created first. After a commit its options are the
  // query's (effects run child first), so a refetch runs its function.
  const key = hashKey(libraryPlaylistKey(record.id))
  const page = observers.mock.calls
    .map((call) => call.this)
    .find(
      (observer) =>
        observer instanceof QueryObserver &&
        hashKey(observer.options.queryKey) === key,
    )
  assert.ok(page instanceof QueryObserver)
  const query = client
    .getQueryCache()
    .find({ queryKey: libraryPlaylistKey(record.id), exact: true })
  assert.ok(query)
  const request = page.refetch()
  await flush()
  t.mock.timers.tick(DETAIL_REQUEST_TIMEOUT_MS)
  await flush()
  await request
  assert.equal(query.state.status, 'error')
  assert.equal(query.state.error?.name, 'TimeoutError')
  assert.equal(query.options.networkMode, 'always')
  assert.equal(fetches.mock.callCount(), 1)
  const html = renderPage()
  assert.match(html, /Listed shift/)
  assert.match(html, /Could not load the rest of this playlist\./)
  assert.doesNotMatch(html, /aria-label="Loading/)
})

test('without a local row the loading and error states are unchanged', async () => {
  const pending = renderView(new QueryClient(), record.id)
  assert.match(pending, /role="status" aria-label="Loading playlist"/)
  assert.doesNotMatch(pending, /Loading the rest/)
  const client = new QueryClient({
    defaultOptions: { queries: { retryOnMount: false } },
  })
  await client
    .prefetchQuery({
      queryKey: libraryPlaylistKey(record.id),
      queryFn: () => Promise.reject(new Error('Request failed')),
      retry: false,
    })
    .catch(() => undefined)
  const failed = renderView(client, record.id)
  assert.match(failed, /Could not load this playlist/)
  assert.doesNotMatch(failed, /Could not load the rest/)
})

test('an imported playlist row in the directory is not shown as a library playlist', () => {
  const client = new QueryClient()
  client.setQueryData(
    ['playlists', 'browse', { library: 'tracks', q: '' }, 'name', 'asc', 1],
    {
      items: [
        {
          id: record.id,
          inLibrary: true,
          name: 'Imported mix',
          source: 'spotify',
          ownerName: null,
          description: null,
          artworkUrl: null,
          spotifyUrl: null,
          importedAt: '2026-11-01T00:00:00.000Z',
          trackCount: 4,
          linkedTrackCount: 0,
          albumCount: 0,
          durationSec: 600,
          origin: 'imported',
          type: 'playlist',
          library: null,
          view: null,
          updatedAt: '2026-11-01T00:00:00.000Z',
          itemCount: 4,
        },
      ],
      page: 1,
      size: 100,
      hasMore: false,
    },
    { updatedAt: Math.max(Date.now(), libraryWriteState().settledAt) + 1 },
  )
  const html = renderView(client, record.id)
  assert.doesNotMatch(html, /Imported mix/)
  assert.match(html, /aria-label="Loading playlist"/)
})
