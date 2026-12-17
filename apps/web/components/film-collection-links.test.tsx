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
import { ItemAppearancePageSchema } from '@repo/schemas/appearances'
import { filmBrowseFields } from '@repo/schemas/browse'
import { AlbumDetailSchema, FilmDetailSchema } from '@repo/schemas/media'
import { detailEntries, type DetailEntry } from '@/utils/detail-inspector'
import { DetailInspectorProvider } from './detail-inspector-context'
import { ConfigContext } from './providers'

require.extensions['.css'] = (module) => {
  module.exports = {}
}

const network = mock.method(globalThis, 'fetch', async () => {
  throw new Error('Network forbidden in film collection link tests')
})
const collection = {
  id: 'stored-collection-17',
  name: 'Synthetic collection',
  kind: 'collection',
  position: 4,
}
const legacy = { name: 'Name-only collection', kind: 'collection', position: 7 }

/** The film's first Appears in page, as the library scope reads it. */
function filmAppearances(
  rows: {
    entity: 'collection' | 'library-playlist'
    id: string
    name: string
    count: number
  }[],
): [unknown[], unknown] {
  return [
    [
      'item-appearances',
      'film',
      'film-fixture',
      { libraryScope: 'library', q: '', sortBy: 'name', direction: 'asc' },
    ],
    {
      pageParams: [1],
      pages: [
        ItemAppearancePageSchema.parse({
          page: 1,
          size: 50,
          totalCount: rows.length,
          pageCount: 1,
          scopeCounts: { library: rows.length, outside: 0 },
          items: rows.map((row) => ({
            id: row.id,
            name: row.name,
            createdAt: '2026-11-20T00:00:00.000Z',
            artworkUrl: null,
            itemCount: row.count,
            source: null,
            ownerName: null,
            description: null,
            spotifyUrl: null,
            importedAt: null,
            trackCount: 0,
            linkedTrackCount: 0,
            albumCount: 0,
            durationSec: 0,
            library: 'films',
            inLibrary: true,
            entity: row.entity,
            appearanceType:
              row.entity === 'collection' ? 'collection' : 'playlist',
            seriesId: null,
            itemTrackCount: null,
            itemAlbumCount: null,
            playlistTrackCount: null,
            subscriberCount: null,
            position: null,
            enteredAt: null,
            positionAt: null,
          })),
        }),
      ],
    },
  ]
}
const sourceUrl = 'https://example.test/collections/upstream-3'
const timestamp = '2026-01-01T00:00:00.000Z'
const film = FilmDetailSchema.parse({
  id: 'film-fixture',
  mediaType: 'film',
  slug: 'synthetic-film',
  title: 'Synthetic film',
  originalTitle: null,
  summary: null,
  artworkUrl: null,
  releaseDate: null,
  sourceLabel: null,
  metadata: null,
  tags: [],
  credits: [],
  links: [],
  providerReferences: [],
  playlists: [collection, legacy],
  collectionSources: [
    {
      name: collection.name,
      provider: 'fixture',
      providerLabel: 'Fixture',
      url: sourceUrl,
    },
  ],
  createdAt: timestamp,
  updatedAt: timestamp,
  runtimeMinutes: 90,
  watched: true,
  sourceKind: null,
  budget: null,
  boxOffice: null,
})
const album = AlbumDetailSchema.parse({
  ...film,
  id: 'album-fixture',
  mediaType: 'album',
  slug: 'synthetic-album',
  title: 'Synthetic album',
  dateAdded: null,
  durationSec: null,
  spotifyUrl: null,
  trackCount: 0,
  tracks: [],
})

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

function render({
  search,
  cache,
  children,
  path = '/films',
}: {
  search: URLSearchParams
  cache: [unknown[], unknown][]
  children: ReactNode
  path?: string
}) {
  const client = new QueryClient()
  for (const [key, data] of cache) client.setQueryData(key, data)
  try {
    return renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <ConfigContext.Provider
          value={{
            appUrl: 'http://localhost:3001',
            apiBaseUrl: 'http://localhost:4001',
          }}
        >
          <PathnameContext.Provider value={path}>
            <SearchParamsContext.Provider value={search}>
              <AppRouterContext.Provider value={router}>
                <DetailInspectorProvider>{children}</DetailInspectorProvider>
              </AppRouterContext.Provider>
            </SearchParamsContext.Provider>
          </PathnameContext.Provider>
        </ConfigContext.Provider>
      </QueryClientProvider>,
    )
  } finally {
    client.clear()
    assert.equal(network.mock.callCount(), 0)
  }
}

function collectionDestination(html: string) {
  const href =
    /<a[^>]* href="([^"]+)"[^>]*><span class="ds-pill-label">Synthetic collection</.exec(
      html,
    )?.[1] ??
    /<a[^>]* href="([^"]+)"[^>]*>Synthetic collection<\/a>/.exec(html)?.[1]
  assert.ok(href, 'Expected the collection name to link to its inspector')
  return new URL(href.replaceAll('&amp;', '&'), 'http://localhost')
}

test('film Appears in opens the stored collection on top of the current inspector entry', async () => {
  const { default: MediaDetail } = await import('./media-detail')
  const entry: DetailEntry = { kind: 'film', id: film.id }
  const html = render({
    search: new URLSearchParams({
      q: 'synthetic',
      tab: 'appearances',
      inspect: JSON.stringify([entry]),
    }),
    cache: [
      [['film', film.id], film],
      [['films', 'fields'], filmBrowseFields],
      filmAppearances([
        {
          entity: 'collection',
          id: collection.id,
          name: collection.name,
          count: 3,
        },
      ]),
    ],
    children: <MediaDetail mediaType="film" id={film.id} />,
  })
  assert.match(html, /aria-label="Appears in"/)
  const target = collectionDestination(html)
  assert.equal(target.pathname, '/films')
  assert.equal(target.searchParams.get('q'), 'synthetic')
  assert.equal(target.searchParams.has('filters'), false)
  assert.deepEqual(detailEntries(target.pathname, target.searchParams), [
    entry,
    { kind: 'collection', id: collection.id },
  ])
  assert.match(html, /aria-label="Sources for Synthetic collection"/)
  assert.doesNotMatch(html, /<h3>Collections<\/h3>/)
})

for (const item of [film, album]) {
  const { mediaType } = item
  const path = `/${mediaType}s`
  for (const view of ['table', 'list', 'grid']) {
    test(`${mediaType} Browse ${view} links to the stored collection`, async () => {
      const { default: MediaBrowser } = await import('./media-browser')
      const identity = JSON.stringify({
        q: '',
        filters: [],
        ranges: [],
        sortBy: 'collection',
        direction: 'desc',
        includeArchived: false,
        limitResults: null,
      })
      const html = render({
        path,
        search: new URLSearchParams({
          view,
          sortBy: 'collection',
          columns: 'title,collection',
        }),
        cache: [
          [
            [`${mediaType}s`, 'browse', identity, 1],
            { items: [item], totalCount: 1 },
          ],
        ],
        children: <MediaBrowser mediaType={mediaType} />,
      })
      // Grid size is in the Filters drawer, not on the toolbar.
      assert.doesNotMatch(html, /aria-label="Grid size"/)
      const target = collectionDestination(html)
      assert.equal(target.pathname, path)
      assert.equal(target.searchParams.get('view'), view)
      assert.equal(target.searchParams.has('filters'), false)
      assert.deepEqual(detailEntries(target.pathname, target.searchParams), [
        mediaType === 'album'
          ? { kind: 'collection', id: collection.id, mediaType }
          : { kind: 'collection', id: collection.id },
      ])
    })
  }
}

test('film details offer Add to playlist and Appears in lists the playlists that hold the film', async () => {
  const { default: MediaDetail } = await import('./media-detail')
  const cache: [unknown[], unknown][] = [
    [['film', film.id], film],
    [['films', 'fields'], filmBrowseFields],
    filmAppearances([
      {
        entity: 'library-playlist',
        id: 'pl-films',
        name: 'Weekend shortlist',
        count: 6,
      },
    ]),
  ]
  const html = render({
    search: new URLSearchParams(),
    cache,
    children: <MediaDetail mediaType="film" id={film.id} />,
  })
  assert.match(
    html,
    /<button[^>]*aria-haspopup="dialog"[^>]*><svg[^>]*lucide-list-music[\s\S]*?<\/svg>Add to playlist<svg/,
  )
  assert.match(html, />Add to playlist…</)
  assert.doesNotMatch(html, /<h3>Playlists<\/h3>/)
  const appearances = render({
    search: new URLSearchParams({ tab: 'appearances' }),
    cache,
    children: <MediaDetail mediaType="film" id={film.id} />,
  })
  assert.match(
    appearances,
    /aria-label="Appears in"[\s\S]*>Weekend shortlist<\/a>/,
  )
  const outside = render({
    search: new URLSearchParams(),
    cache: [
      [['film', film.id], { ...film, inLibrary: false }],
      [['films', 'fields'], filmBrowseFields],
    ],
    children: <MediaDetail mediaType="film" id={film.id} />,
  })
  // Outside the library: the header button and More's Add to library, then
  // Add to playlist…, both of which add the film first; no Playlists section.
  assert.match(outside, /Add to playlist<svg/)
  assert.doesNotMatch(outside, /<h3>Playlists<\/h3>/)
  assert.match(
    outside,
    /role="menuitem"[^>]*>(?:(?!<\/button>).)*Add to library<\/button><button[^>]*role="menuitem"[^>]*>(?:(?!<\/button>).)*Add to playlist…</,
  )
})
