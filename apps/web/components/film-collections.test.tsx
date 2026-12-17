import assert from 'node:assert/strict'
import { mock, test } from 'node:test'
import React, { type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { AppRouterContext } from 'next/dist/shared/lib/app-router-context.shared-runtime'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  PathnameContext,
  SearchParamsContext,
} from 'next/dist/shared/lib/hooks-client-context.shared-runtime'
import {
  FilmCollectionDetailSchema,
  type FilmCollectionBrowsePage,
  type FilmCollectionDetail,
} from '@repo/schemas/film-collections'
import {
  AlbumCollectionDetailSchema,
  type AlbumCollectionBrowsePage,
  type AlbumCollectionDetail,
} from '@repo/schemas/album-collections'
import { ConfigContext } from './providers'
import { PlaylistSummarySchema } from '@repo/schemas/tracks'
import AppNavigation from './app-navigation'
import { DetailInspectorProvider } from './detail-inspector-context'
import { detailEntries } from '@/utils/detail-inspector'
import CollectionPageClient from './pages/collection-page-client'

const network = mock.method(globalThis, 'fetch', async () => {
  throw new Error('Network forbidden in collection UI tests')
})
const timestamp = '2026-01-01T00:00:00.000Z'
/** The fields an Albums or Films Browse item shares. */
const media = {
  originalTitle: null,
  summary: null,
  artworkUrl: null,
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
/** A member's Films Browse item. */
function filmItem(
  id: string,
  title: string,
  runtimeMinutes: number,
  watched: boolean,
) {
  return {
    ...media,
    id,
    mediaType: 'film',
    slug: id,
    title,
    credits: [
      { id: 'person-1', name: 'Ada Lune', role: 'director', billingOrder: 0 },
    ],
    runtimeMinutes,
    watched,
    sourceKind: null,
    budget: null,
    boxOffice: null,
  }
}
const collection = FilmCollectionDetailSchema.parse({
  id: 'collection',
  name: 'Synthetic collection',
  createdAt: '2026-01-01T00:00:00.000Z',
  filmCount: 2,
  sourceLinks: [
    {
      provider: 'fixture',
      providerLabel: 'Fixture',
      name: 'Synthetic collection',
      url: 'https://example.test/collections/17',
    },
  ],
  items: {
    page: 1,
    size: 100,
    totalCount: 2,
    pageCount: 1,
    items: [
      {
        id: 'later-title',
        position: 2,
        title: 'Z first film',
        artworkUrl: null,
        releaseDate: null,
        runtimeMinutes: 90,
        watched: false,
        source: null,
        dateAdded: '2026-01-01T00:00:00.000Z',
        browseItem: filmItem('later-title', 'Z first film', 90, false),
      },
      {
        id: 'earlier-title',
        position: 8,
        title: 'A later film',
        artworkUrl: null,
        releaseDate: null,
        runtimeMinutes: 120,
        watched: true,
        source: null,
        dateAdded: '2026-01-01T00:00:00.000Z',
        browseItem: filmItem('earlier-title', 'A later film', 120, true),
      },
    ],
  },
})
const albumCollection = AlbumCollectionDetailSchema.parse({
  id: collection.id,
  name: 'Synthetic album collection',
  createdAt: collection.createdAt,
  albumCount: 2,
  sourceLinks: [
    {
      provider: 'fixture',
      providerLabel: 'Fixture',
      name: 'First destination',
      url: 'https://example.test/album-collections/17',
    },
    {
      provider: 'fixture',
      providerLabel: 'Fixture',
      name: 'Second destination',
      url: 'https://example.test/album-collections/18',
    },
  ],
  items: {
    ...collection.items,
    items: collection.items.items.map((item) => ({
      ...item,
      id: `${item.id}-album`,
      title: item.title.replace('film', 'album'),
      artists: ['Fixture artist'],
      durationSec: 1500,
      browseItem: {
        ...media,
        id: `${item.id}-album`,
        mediaType: 'album',
        slug: `${item.id}-album`,
        title: item.title.replace('film', 'album'),
        credits: [
          {
            id: 'artist-1',
            name: 'Fixture artist',
            role: 'artist',
            billingOrder: 0,
          },
        ],
        dateAdded: null,
        durationSec: 1500,
        spotifyUrl: null,
        trackCount: 9,
      },
    })),
  },
})

async function render(
  search: string,
  path = '/playlists',
  directory: {
    page?: FilmCollectionBrowsePage | AlbumCollectionBrowsePage | null
    totalCount?: number
  } = {},
  members?: FilmCollectionDetail | AlbumCollectionDetail,
  workspace?: ReactNode,
) {
  require.extensions['.css'] = (module) => {
    module.exports = {}
  }
  const { default: PlaylistsWorkspace } = await import('./playlists-workspace')
  const { AppDetailInspector } = await import('./detail-inspector')
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  const params = new URLSearchParams(search)
  const mediaType = params.get('mediaType') === 'album' ? 'album' : 'film'
  if (path === '/playlists') {
    params.set('mediaType', mediaType)
    params.set('directory', 'collections')
  }
  const fixture = mediaType === 'album' ? albumCollection : collection
  const details = members ?? fixture
  const page =
    directory.page === undefined
      ? { items: [fixture], page: 1, size: 100, hasMore: false }
      : directory.page
  const matchParams = {
    q: '',
    library: `${mediaType}s`,
    includeCollections: 'true',
    types: JSON.stringify(
      mediaType === 'album' ? ['collection', 'series'] : ['collection'],
    ),
  }
  if (page)
    client.setQueryData(
      ['playlists', 'browse', matchParams, 'name', 'asc', true, 1],
      {
        ...page,
        items: page.items.map((item) =>
          PlaylistSummarySchema.parse({
            ...item,
            origin: 'collection',
            type: 'collection',
            collection: item,
            itemCount: 'albumCount' in item ? item.albumCount : item.filmCount,
            source: null,
            ownerName: null,
            description: null,
            artworkUrl: null,
            spotifyUrl: null,
            importedAt: null,
            trackCount: 0,
            linkedTrackCount: 0,
            albumCount: 0,
            durationSec: 0,
          }),
        ),
        totalCount: page.hasMore ? undefined : page.items.length,
      },
    )
  if (directory.totalCount !== undefined) {
    const countParams = new URLSearchParams(matchParams)
    countParams.sort()
    client.setQueryData(['playlists', 'browse-count', countParams.toString()], {
      totalCount: directory.totalCount,
    })
  }
  client.setQueryData(
    [`${mediaType}-collection`, fixture.id, 'position', 'asc', '', [], {}, 1],
    { ...details.items, summary: { ...details, sourceLinks: [] } },
  )
  client.setQueryData(
    [`${mediaType}-collection`, fixture.id, 'sources', {}],
    details,
  )
  try {
    return renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <AppRouterContext.Provider value={router}>
          <ConfigContext.Provider
            value={{
              appUrl: 'http://localhost:3001',
              apiBaseUrl: 'http://localhost:4001',
            }}
          >
            <PathnameContext.Provider value={path}>
              <SearchParamsContext.Provider value={params}>
                <DetailInspectorProvider>
                  <AppNavigation />
                  {workspace ??
                    (path === `/playlists/collections/${fixture.id}` ? (
                      <CollectionPageClient collectionId={fixture.id} />
                    ) : (
                      <PlaylistsWorkspace />
                    ))}
                  <AppDetailInspector />
                </DetailInspectorProvider>
              </SearchParamsContext.Provider>
            </PathnameContext.Provider>
          </ConfigContext.Provider>
        </AppRouterContext.Provider>
      </QueryClientProvider>,
    )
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

test('the collection directory renders a bounded window before and after counting', async () => {
  const items = Array.from({ length: 100 }, (_, index) => ({
    ...collection,
    id: `collection-${index + 1}`,
    name: `Fixture collection ${index + 1}`,
  }))
  const page = { items, page: 1, size: 100, hasMore: true }
  for (const totalCount of [undefined, 305]) {
    const html = await render('', '/playlists', { page, totalCount })
    const rowCount = (
      html.match(/<tbody>[\s\S]*?<\/tbody>/)?.[0].match(/<tr\b/g) ?? []
    ).length
    assert.ok(
      rowCount <= 30,
      `Expected the visible window, rendered ${rowCount} rows`,
    )
    assert.match(html, /aria-rowindex="2"[^>]*>.*?>Fixture collection 1<\/a>/)
    assert.ok(!html.includes('Fixture collection 100'))
    if (totalCount === undefined) {
      assert.match(html, /ds-skel/)
      assert.doesNotMatch(html, /aria-rowcount=/)
    } else {
      assert.match(html, /305 results/)
      assert.match(html, /aria-rowcount="306"/)
      assert.match(html, /style="height:9152px;padding:0;border:0"/)
    }
  }
})

test('the collection directory reserves initial row placeholders', async () => {
  const html = await render('', '/playlists', { page: null })
  assert.match(
    html,
    /<span class="ds-toolbar-count" role="status"><div class="ds-skel"/,
  )
  assert.doesNotMatch(html, /Loading collections/)
  assert.equal(
    (html.match(/class="virtual-browse-placeholder"/g) ?? []).length,
    14,
  )
  assert.doesNotMatch(html, /aria-rowcount=/)
})

test('Films navigation exposes Playlists and its shared sortable table controls', async () => {
  const html = await render('')
  assert.match(
    html,
    /aria-current="page" href="\/playlists\?mediaType=film&amp;directory=collections"><svg.*?<\/svg><span>Playlists</,
  )
  assert.match(html, /aria-label="Search and filter library"/)
  assert.match(html, /secondary-table-scroll/)
  assert.match(html, /title="Sort by Playlist"/)
  assert.match(html, /title="Sort by Films"/)
  assert.match(html, /aria-label="Visible columns"/)
  assert.match(html, />Source<\/label>/)
  assert.match(html, />Added to library<\/label>/)
  assert.doesNotMatch(html, /aria-label="Film collection details"/)
  assert.match(html, /href="https:\/\/example.test\/collections\/17"/)
  assert.match(html, /title="Filter films by Synthetic collection"/)
})

test('a collection deep link opens its films in the Grid view with grid size in the Filters drawer', async () => {
  const html = await render('collection=collection')
  const drawer = html.slice(
    html.indexOf('aria-label="Film collection details"'),
  )
  assert.match(drawer, /aria-pressed="true" aria-label="Grid view"/)
  // The Filters button is there for grid size alone; the control is not on the toolbar.
  assert.match(drawer, /data-filters="short"/)
  assert.doesNotMatch(drawer, /aria-label="Grid size"/)
  assert.match(
    drawer,
    /<article class="ds-card"[^>]*><span class="ds-art" data-ratio="poster"/,
  )
  assert.doesNotMatch(drawer, /<thead>/)
})

test('collection deep links open members in source order without renumbering gaps', async () => {
  const entry = { kind: 'collection', id: 'collection', view: 'view=table' }
  const html = await render(
    new URLSearchParams({ inspect: JSON.stringify([entry]) }).toString(),
  )
  const drawer = html.slice(
    html.indexOf('aria-label="Film collection details"'),
  )
  assert.match(drawer, /Synthetic collection/)
  assert.match(drawer, /aria-label="Collection films"/)
  assert.ok(
    drawer.indexOf('aria-label="Search collection films"') <
      drawer.indexOf('<thead>'),
  )
  assert.ok(
    drawer.indexOf('aria-label="Filter Watched"') > drawer.indexOf('<thead>'),
  )
  assert.match(drawer, /aria-label="Resize details panel"/)
  assert.match(
    drawer,
    /<div class="ds-detail-links"><span class="service-links"[^>]*><a href="https:\/\/example.test\/collections\/17" target="_blank" rel="noopener noreferrer"[^>]*aria-label="Open on Fixture: [^"]+ \(opens in a new tab\)"/,
  )
  assert.match(drawer, /aria-pressed="true" aria-label="Table view"/)
  assert.match(
    drawer,
    /href="\/films\?filters=[^"]*Synthetic\+collection[^"]*">Filter films</,
  )

  assert.match(
    drawer,
    /aria-sort="ascending"><div[^>]*><button[^>]*title="Sort by Stored position"/,
  )
  assert.match(drawer, /<td[^>]*data-align="end"[^>]*>2<\/td>/)
  assert.match(drawer, /<td[^>]*data-align="end"[^>]*>8<\/td>/)
  assert.ok(drawer.indexOf('Z first film') < drawer.indexOf('A later film'))
  const memberHref = /href="([^"]+)">Z first film<\/a>/.exec(drawer)?.[1]
  assert.ok(memberHref)
  const url = new URL(memberHref.replaceAll('&amp;', '&'), 'http://localhost')
  assert.equal(url.pathname, '/playlists')
  assert.deepEqual(
    detailEntries(url.pathname, url.searchParams).map(({ kind, id }) => ({
      kind,
      id,
    })),
    [
      { kind: 'collection', id: 'collection' },
      { kind: 'film', id: 'later-title' },
    ],
  )
  for (const label of ['Title', 'Released', 'Runtime', 'Watched'])
    assert.ok(drawer.includes(`title="Sort by ${label}"`))
  assert.match(
    drawer,
    /Older imports may not contain the source&#x27;s film order/,
  )
  assert.match(drawer, /aria-label="Close details"/)
})

test('collection card views retain filtering, nested links, and bounded rendering', async () => {
  const seed = collection.items.items[0]
  assert.ok(seed)
  const members = FilmCollectionDetailSchema.parse({
    ...collection,
    filmCount: 305,
    items: {
      ...collection.items,
      totalCount: 305,
      pageCount: 4,
      items: Array.from({ length: 100 }, (_, index) => ({
        ...seed,
        title: `Fixture film ${index + 1}`,
        id: `film-${index + 1}`,
      })),
    },
  })
  for (const view of ['grid', 'list']) {
    const entry = {
      kind: 'collection',
      id: collection.id,
      view: `view=${view}`,
    }
    const search = new URLSearchParams({ inspect: JSON.stringify([entry]) })
    const html = await render(search.toString(), '/playlists', {}, members)
    const drawer = html.slice(
      html.indexOf('aria-label="Film collection details"'),
    )
    const cardCount = (drawer.match(/class="browse-nested-item"/g) ?? []).length
    assert.ok(cardCount > 0 && cardCount < 40, `Rendered ${cardCount} cards`)
    assert.match(drawer, /305 films/)
    assert.match(drawer, /aria-posinset="1" aria-setsize="305"/)
    const label = view === 'grid' ? 'Grid' : 'List'
    assert.match(
      drawer,
      new RegExp(`aria-pressed="true" aria-label="${label} view"`),
    )
    assert.match(drawer, /aria-label="Sort by"/)
    assert.match(drawer, /<span>Filters(?: · \d+)?<\/span>/)
    // Browse's card and row: the stored position before the director.
    assert.match(
      drawer,
      /#2(<!-- -->)? · (<!-- -->)?<span class="inline-values"><a[^>]*>Ada Lune<\/a>/,
    )
    assert.match(drawer, /1h 30m(<!-- -->)? · (<!-- -->)?Unwatched/)
    assert.doesNotMatch(drawer, /Fixture film 100|Visible columns/)
    const href = /<a[^>]* href="([^"]+)"[^>]*>Fixture film 1<\/a>/.exec(
      drawer,
    )?.[1]
    assert.ok(href)
    const url = new URL(href.replaceAll('&amp;', '&'), 'http://localhost')
    assert.deepEqual(detailEntries(url.pathname, url.searchParams), [
      entry,
      { kind: 'film', id: 'film-1' },
    ])
    // The same films in Browse, in the view the list has now.
    const browse = /href="([^"]+)"[^>]*>Show in Films<\/a>/.exec(drawer)?.[1]
    assert.ok(browse)
    const films = new URL(browse.replaceAll('&amp;', '&'), 'http://localhost')
    assert.equal(films.pathname, '/films')
    assert.deepEqual(JSON.parse(films.searchParams.get('filters') ?? ''), [
      { field: 'collection', value: collection.name, mode: 'required' },
    ])
    assert.equal(films.searchParams.get('view'), view)
  }
})

test('collection Sources displays only saved collection destinations', async () => {
  const html = await render('collection=collection&tab=sources')
  const drawer = html.slice(
    html.indexOf('aria-label="Film collection details"'),
  )
  const table = drawer.slice(drawer.indexOf('aria-label="Sources"'))
  assert.match(drawer, /role="tab" aria-selected="true"[^>]*>Sources/)
  assert.match(table, />Fixture</)
  assert.match(table, /href="https:\/\/example.test\/collections\/17"/)
  assert.doesNotMatch(drawer, /aria-label="Collection films"|Refresh selected/)
})

test('album and track navigation retain Playlists without a second Collections link', async () => {
  for (const path of ['/albums', '/tracks']) {
    const html = await render('', path)
    assert.match(
      html,
      path === '/tracks'
        ? /href="\/playlists\?mediaType=track"><svg.*?<\/svg><span>Playlists</
        : /href="\/playlists\?mediaType=album"><svg.*?<\/svg><span>Playlists</,
    )
    const nav = html.slice(0, html.indexOf('</nav>'))
    assert.doesNotMatch(nav, /href="\/collections/)
  }
})

test('the album collection directory opens a scoped collection with album actions', async () => {
  const html = await render('mediaType=album')
  assert.match(html, /aria-label="Collections &amp; series"/)
  assert.match(html, /title="Sort by Albums"/)
  assert.match(html, /title="Filter albums by Synthetic album collection"/)
  const href =
    /<a[^>]* href="([^"]+)"[^>]*>Synthetic album collection<\/a>/.exec(
      html,
    )?.[1]
  assert.ok(href)
  const url = new URL(href.replaceAll('&amp;', '&'), 'http://localhost')
  assert.equal(url.searchParams.get('mediaType'), 'album')
  assert.deepEqual(detailEntries(url.pathname, url.searchParams), [
    { kind: 'collection', id: albumCollection.id, mediaType: 'album' },
  ])
})

test('album collection details open albums and expose each saved destination', async () => {
  const entry = {
    kind: 'collection',
    id: albumCollection.id,
    mediaType: 'album',
    view: 'view=table',
  }
  const search = new URLSearchParams({
    mediaType: 'album',
    inspect: JSON.stringify([entry]),
  })
  const html = await render(search.toString())
  const inspector = html.slice(
    html.indexOf('aria-label="Album collection details"'),
  )
  assert.match(inspector, /aria-label="Search collection albums"/)
  assert.match(inspector, /title="Sort by Artists"/)
  // Duration is the Albums Browse cell.
  assert.match(inspector, /<td data-align="end">25m 0s<\/td>/)
  assert.match(inspector, /Fixture artist/)
  assert.doesNotMatch(inspector, /Filter Watched|Sort by Runtime/)
  assert.match(inspector, /href="\/albums\?filters=[^"]*">Filter albums/)
  for (const [index, link] of albumCollection.sourceLinks.entries())
    assert.ok(
      inspector.includes(
        `href="${link.url}" target="_blank" rel="noopener noreferrer" title="Open on Fixture (${index + 1}): ${albumCollection.name} (new tab)" aria-label="Open on Fixture (${index + 1}): ${albumCollection.name} (opens in a new tab)"`,
      ),
    )
  const href = /href="([^"]+)">Z first album<\/a>/.exec(inspector)?.[1]
  assert.ok(href)
  const url = new URL(href.replaceAll('&amp;', '&'), 'http://localhost')
  assert.deepEqual(detailEntries(url.pathname, url.searchParams), [
    entry,
    { kind: 'album', id: 'later-title-album' },
  ])
  assert.match(
    inspector,
    /href="\/playlists\/collections\/collection\?view=table&amp;mediaType=album"[^>]*>Open page/,
  )
})

test('standalone collections expose the saved destination and the scoped return link', async () => {
  for (const mediaType of ['film', 'album']) {
    const sources =
      mediaType === 'album'
        ? albumCollection.sourceLinks
        : collection.sourceLinks
    const html = await render(
      `mediaType=${mediaType}`,
      '/playlists/collections/collection',
    )
    assert.ok(html.includes(`href="/playlists?mediaType=${mediaType}"`))
    assert.ok(sources.every(({ url }) => html.includes(`href="${url}"`)))
  }
})

test("a collection over its own library's Browse offers Add as filter", async () => {
  const { default: MediaBrowser } = await import('./media-browser')
  const cases: {
    browse: 'album' | 'film'
    collection: 'album' | 'film'
    offered: boolean
  }[] = [
    { browse: 'film', collection: 'film', offered: true },
    { browse: 'album', collection: 'album', offered: true },
    { browse: 'album', collection: 'film', offered: false },
  ]
  for (const { browse, collection: kind, offered } of cases) {
    const album = kind === 'album'
    const search = new URLSearchParams({
      ...(album ? { mediaType: 'album' } : {}),
      inspect: JSON.stringify([
        {
          kind: 'collection',
          id: collection.id,
          ...(album ? { mediaType: 'album' } : {}),
        },
      ]),
    })
    const html = await render(
      search.toString(),
      `/${browse}s`,
      {},
      undefined,
      <AppRouterContext.Provider value={router}>
        <MediaBrowser mediaType={browse} />
      </AppRouterContext.Provider>,
    )
    const drawer = html.slice(
      html.indexOf(
        `aria-label="${album ? 'Album' : 'Film'} collection details"`,
      ),
    )
    assert.match(drawer, /aria-label="Filter options"/)
    assert.match(
      drawer,
      new RegExp(
        `role="menuitem"[^>]*href="/${kind}s\\?filters=[^"]*">Show in ${album ? 'Albums' : 'Films'}</a>`,
      ),
    )
    if (offered)
      assert.match(drawer, /role="menuitem"[^>]*>Add as filter<\/button>/)
    else assert.doesNotMatch(drawer, /Add as filter/)
  }
})
