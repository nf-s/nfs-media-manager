import assert from 'node:assert/strict'
import { before, mock, test, type TestContext } from 'node:test'
import { act } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  PathnameContext,
  SearchParamsContext,
} from 'next/dist/shared/lib/hooks-client-context.shared-runtime'
import { AppRouterContext } from 'next/dist/shared/lib/app-router-context.shared-runtime'
import { FilmCollectionDetailSchema } from '@repo/schemas/film-collections'
import {
  AlbumCollectionDetailSchema,
  AlbumCollectionRosterPageSchema,
} from '@repo/schemas/album-collections'
import {
  SeriesAlbumMemberDetailSchema,
  SeriesDetailSchema,
} from '@repo/schemas/musicbrainz-series-directory'
import { findCachedRow } from '@/utils/detail-placeholder'
import { collectionPlaceholders } from '@/utils/detail-placeholders/collection'
import { DETAIL_REQUEST_TIMEOUT_MS } from '@/utils/detail-request'
import { libraryWriteState } from '@/utils/library-writes'
import type { MediaScope } from '@/utils/media-scope'
import { clientCacheStaleTime } from '@/utils/query-cache'
import type { CollectionEntries as CollectionEntriesComponent } from './collection-detail'
import { ConfigContext } from './providers'
import { queuedJob } from '../e2e/fixtures/jobs'

// The member views import CSS modules, which Node cannot load; class names are not under test.
require.extensions['.css'] = (module) => {
  module.exports = {}
}

const network = mock.method(globalThis, 'fetch', async () => {
  throw new Error('Network forbidden in collection detail tests')
})

let CollectionEntries: typeof CollectionEntriesComponent
before(async () => {
  CollectionEntries = (await import('./collection-detail')).CollectionEntries
})

/** The app router the members' filter links navigate with. */
const testRouter = {
  back: () => undefined,
  forward: () => undefined,
  refresh: () => undefined,
  hmrRefresh: () => undefined,
  push: () => undefined,
  replace: () => undefined,
  prefetch: () => undefined,
}

const timestamp = '2026-01-01T00:00:00.000Z'
const record = FilmCollectionDetailSchema.parse({
  id: 'collection-fixture',
  name: 'Recorded collection',
  createdAt: timestamp,
  filmCount: 2,
  items: { page: 1, size: 50, totalCount: 0, pageCount: 0, items: [] },
})
/** The collection's Collections row, with values that differ from its record. */
const listRow = {
  id: record.id,
  name: 'Listed collection',
  createdAt: timestamp,
  inLibrary: false,
  filmCount: 7,
  sourceLinks: [],
}
/** The detail's first page of members, as `CollectionEntries` caches it. */
const pageKey = ['film-collection', record.id, 'position', 'asc', '', [], {}, 1]
const sourcesKey = ['film-collection', record.id, 'sources', {}]

/** Later than any write settled so far. */
function fresh() {
  return Math.max(Date.now(), libraryWriteState().settledAt) + 1
}

function seedRow(client: QueryClient) {
  client.setQueryData(
    ['film-collections', 'browse', '', 'name', 'asc', {}, false, 1],
    { items: [listRow], page: 1, size: 100, hasMore: false },
    { updatedAt: fresh() },
  )
}

function renderView(
  client: QueryClient,
  mediaType: MediaScope = 'film',
  params = new URLSearchParams(),
) {
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <AppRouterContext.Provider value={testRouter}>
        <ConfigContext.Provider
          value={{
            appUrl: 'http://localhost:3001',
            apiBaseUrl: 'http://localhost:4001',
          }}
        >
          <PathnameContext.Provider
            value={`/playlists/collections/${record.id}`}
          >
            <SearchParamsContext.Provider value={params}>
              <CollectionEntries id={record.id} mediaType={mediaType} />
            </SearchParamsContext.Provider>
          </PathnameContext.Provider>
        </ConfigContext.Provider>
      </AppRouterContext.Provider>
    </QueryClientProvider>,
  )
}

/** Lets pending promises and response bodies settle. */
async function flush() {
  for (let turn = 0; turn < 5; turn += 1)
    await new Promise((resolve) => setImmediate(resolve))
}

/** The library action and More act; they come with the record. */
const writeControls = /Add to library|More actions|Filter films/

test('a Collections row is found by its library, without the count its scope sets', () => {
  const client = new QueryClient()
  seedRow(client)
  assert.deepEqual(
    findCachedRow(client, collectionPlaceholders.film, record.id),
    { id: record.id, name: 'Listed collection' },
  )
  assert.equal(
    findCachedRow(client, collectionPlaceholders.album, record.id),
    undefined,
  )
})

test('a cached row names the collection while it loads, without its count or controls that act', () => {
  const client = new QueryClient()
  seedRow(client)
  const html = renderView(client)
  assert.match(html, /<h2 class="ds-detail-title">Listed collection<\/h2>/)
  assert.doesNotMatch(html, /7 films|ds-detail-facts/)
  assert.doesNotMatch(html, writeControls)
  assert.equal(client.getQueryData(pageKey), undefined)
  assert.equal(client.getQueryData(sourcesKey), undefined)
  assert.equal(network.mock.callCount(), 0)
})

test('only a fresh directory row can start the series roster before the collection record', () => {
  const series = {
    id: 'series-fixture',
    type: 'Release group series',
    entityType: 'release_group',
  }
  for (const isFresh of [true, false]) {
    const client = new QueryClient()
    client.setQueryData(
      ['album-collections', 'browse', '', 'name', 'asc', {}, false, 1],
      { items: [{ ...listRow, series }], page: 1, size: 100, hasMore: false },
      { updatedAt: isFresh ? fresh() : Date.now() - clientCacheStaleTime - 1 },
    )
    const html = renderView(client, 'album')
    assert.match(html, /Listed collection/)
    assert.doesNotMatch(html, /Show in Albums|More actions/)
    assert.equal(
      client.getQueryCache().findAll({
        queryKey: ['album-collection', record.id, 'series-roster', series.id],
      }).length,
      isFresh ? 1 : 0,
    )
  }
})

test("the API's record replaces the row and brings the controls", () => {
  const client = new QueryClient()
  seedRow(client)
  client.setQueryData(pageKey, { ...record.items, summary: record })
  const html = renderView(client)
  assert.match(html, /<h2 class="ds-detail-title">Recorded collection<\/h2>/)
  assert.match(html, /<span>2 films<\/span>/)
  assert.doesNotMatch(html, /Listed collection/)
  assert.match(html, /More actions/)
})

test('a stored outside collection shows membership before its member count', () => {
  const client = new QueryClient()
  client.setQueryData(pageKey, {
    ...record.items,
    summary: { ...record, inLibrary: false },
  })
  const html = renderView(client)
  assert.match(
    html,
    /class="ds-detail-facts"><span>Outside library<\/span><span>2 films<\/span>/,
  )
  assert.match(html, /More actions/)
  client.clear()
})

test('a link to the Series tab of a collection without a series opens Overview', () => {
  const client = new QueryClient()
  client.setQueryData(sourcesKey, record)
  const html = renderView(client, 'film', new URLSearchParams('tab=series'))
  assert.match(html, /aria-selected="true"[^>]*>Overview</)
  assert.doesNotMatch(html, />Series</)
})

test('a failed request keeps the row with a notice and Retry', async (t) => {
  const client = new QueryClient({
    defaultOptions: { queries: { retryOnMount: false } },
  })
  seedRow(client)
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ statusCode: 500, message: 'Failed' }, { status: 500 }),
  )
  renderView(client)
  const query = client.getQueryCache().find({ queryKey: pageKey, exact: true })
  assert.ok(query)
  await query.fetch().catch(() => undefined)
  assert.equal(query.state.status, 'error')
  const html = renderView(client)
  assert.match(html, /<h2 class="ds-detail-title">Listed collection<\/h2>/)
  assert.match(html, /Could not load the rest of this collection\./)
  assert.match(html, />Retry<\/button>/)
  assert.doesNotMatch(html, /role="tab"|Could not load this collection/)
  assert.doesNotMatch(html, writeControls)
})

test('a sources request that never answers ends after the time limit', async (t) => {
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
  const query = client
    .getQueryCache()
    .find({ queryKey: sourcesKey, exact: true })
  assert.ok(query)
  const request = query.fetch().catch(() => undefined)
  await flush()
  t.mock.timers.tick(DETAIL_REQUEST_TIMEOUT_MS)
  await flush()
  await request
  assert.equal(query.state.error?.name, 'TimeoutError')
  assert.equal(fetches.mock.callCount(), 1)
  assert.equal(query.options.networkMode, 'always')
  assert.equal(Reflect.get(query.options, 'refetchOnReconnect'), true)
})

test('a member page that never answers ends after the time limit, with the row or in the error state', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  t.mock.method(
    globalThis,
    'fetch',
    (_url: string, init: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        const signal = init.signal
        signal?.addEventListener('abort', () => reject(signal.reason))
      }),
  )
  for (const cached of [true, false]) {
    const client = new QueryClient({
      defaultOptions: { queries: { retryOnMount: false } },
    })
    if (cached) seedRow(client)
    renderView(client)
    const query = client
      .getQueryCache()
      .find({ queryKey: pageKey, exact: true })
    assert.ok(query)
    void query.fetch().catch(() => undefined)
    await flush()
    t.mock.timers.tick(DETAIL_REQUEST_TIMEOUT_MS)
    await flush()
    assert.equal(query.state.error?.name, 'TimeoutError')
    assert.equal(query.options.networkMode, 'always')
    assert.equal(Reflect.get(query.options, 'refetchOnReconnect'), true)
    const html = renderView(client)
    if (cached) {
      assert.match(html, /<h2 class="ds-detail-title">Listed collection<\/h2>/)
      assert.match(html, /Could not load the rest of this collection\./)
      assert.match(html, />Retry<\/button>/)
    } else assert.match(html, /Could not load this collection/)
  }
})

test('without a local row the loading and error states are unchanged', async () => {
  const pending = renderView(new QueryClient())
  assert.match(pending, /<h2 class="ds-detail-title">Collection<\/h2>/)
  const client = new QueryClient({
    defaultOptions: { queries: { retryOnMount: false } },
  })
  await client
    .prefetchQuery({
      queryKey: pageKey,
      queryFn: () => Promise.reject(new Error('Request failed')),
      retry: false,
    })
    .catch(() => undefined)
  const failed = renderView(client)
  assert.match(failed, /Could not load this collection/)
  assert.doesNotMatch(failed, /Could not load the rest/)
})

test('an unlinked album in a series keeps its facts and stored evidence on album tabs', async () => {
  const { MusicBrainzSeriesAlbumDetail } =
    await import('./musicbrainz-series-album-detail')
  const seriesId = '22222222-2222-4222-8222-222222222211'
  const relationId = 7
  const client = new QueryClient()
  const snapshot = {
    snapshotDate: '2026-11-28',
    revision: 'synthetic-revision',
  }
  client.setQueryData(
    ['musicbrainz-series-album', seriesId, relationId, 1],
    SeriesAlbumMemberDetailSchema.parse({
      ...snapshot,
      series: {
        ...snapshot,
        id: seriesId,
        name: 'Synthetic series',
        type: 'Release group series',
        typeId: '22222222-2222-4222-8222-222222222210',
        entityType: 'release_group',
        ordering: 'Automatic',
        disambiguation: '',
        aliases: [],
        collectionId: null,
      },
      member: {
        id: '22222222-2222-4222-8222-222222222212',
        relationId,
        entityType: 'release_group',
        title: 'Unlinked release',
        artist: 'Synthetic artist',
        number: null,
        sourceOrder: 1,
        ended: false,
        savedAlbumId: null,
        matchId: null,
        releaseDate: '2024',
      },
      albumPin: null,
      artworkUrl: null,
    }),
  )
  const render = (search: string) =>
    renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <AppRouterContext.Provider value={testRouter}>
          <ConfigContext.Provider
            value={{
              appUrl: 'http://localhost:3001',
              apiBaseUrl: 'http://localhost:4001',
            }}
          >
            <PathnameContext.Provider
              value={`/playlists/musicbrainz-series/${seriesId}/albums/${relationId}`}
            >
              <SearchParamsContext.Provider value={new URLSearchParams(search)}>
                <MusicBrainzSeriesAlbumDetail
                  reference={{ seriesId, relationId }}
                />
              </SearchParamsContext.Provider>
            </PathnameContext.Provider>
          </ConfigContext.Provider>
        </AppRouterContext.Provider>
      </QueryClientProvider>,
    )
  const html = render('')
  assert.match(html, /Outside library/)
  assert.match(html, /More actions/)
  assert.match(html, />Overview</)
  assert.match(html, />Sources</)
  assert.match(html, />Tracks</)
  assert.match(html, />Details</)
  assert.match(html, /Synthetic series/)
  assert.match(html, /ds-empty-value/)
  assert.doesNotMatch(html, /Open linked album|synthetic-revision/)
  const sources = render('tab=sources')
  assert.match(sources, /synthetic-revision/)
  assert.match(sources, /ds-empty-value/)
  client.clear()
})

test('an older series link opens the collection the series has', () => {
  const seriesId = '22222222-2222-4222-8222-222222222211'
  const client = new QueryClient()
  client.setQueryData(
    ['album-collections', 'browse', '', 'name', 'asc', {}, false, 1],
    { items: [listRow], page: 1, size: 100, hasMore: false },
    { updatedAt: fresh() },
  )
  client.setQueryData(
    ['musicbrainz-series', seriesId],
    SeriesDetailSchema.parse({
      id: seriesId,
      name: 'Invented saved series',
      type: 'Release group series',
      typeId: '22222222-2222-4222-8222-222222222210',
      entityType: 'release_group',
      ordering: 'Automatic',
      disambiguation: '',
      aliases: [],
      snapshotDate: '2026-11-28',
      revision: 'fixture',
      collectionId: record.id,
      relationships: [],
    }),
  )
  const id = 'core-series:' + seriesId
  const html = renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <AppRouterContext.Provider value={testRouter}>
        <ConfigContext.Provider
          value={{
            appUrl: 'http://localhost:3001',
            apiBaseUrl: 'http://localhost:4001',
          }}
        >
          <PathnameContext.Provider value={`/playlists/collections/${id}`}>
            <SearchParamsContext.Provider value={new URLSearchParams()}>
              <CollectionEntries id={id} mediaType="album" />
            </SearchParamsContext.Provider>
          </PathnameContext.Provider>
        </ConfigContext.Provider>
      </AppRouterContext.Provider>
    </QueryClientProvider>,
  )
  assert.match(html, /<h2 class="ds-detail-title">Listed collection<\/h2>/)
  assert.doesNotMatch(html, /Invented saved series/)
})

test('a series without a collection opens its facts, related series and members in the collection detail', () => {
  const seriesId = '22222222-2222-4222-8222-222222222201'
  const parentId = '22222222-2222-4222-8222-222222222202'
  const childId = '22222222-2222-4222-8222-222222222203'
  const id = 'musicbrainz-series:' + seriesId
  const client = new QueryClient()
  const relationship = {
    type: 'part of',
    typeId: '8fe04b66-fe39-40ce-a28f-76b816d3f55a',
    forward: 'part of',
    reverse: 'has parts',
    ended: false,
    linkOrder: 0,
    number: null,
  }
  client.setQueryData(
    ['musicbrainz-series', seriesId],
    SeriesDetailSchema.parse({
      id: seriesId,
      name: 'Invented recording series',
      type: 'Recording series',
      typeId: '22222222-2222-4222-8222-222222222200',
      entityType: 'recording',
      ordering: 'Automatic',
      disambiguation: '',
      aliases: ['Invented alias'],
      snapshotDate: '2026-11-28',
      revision: 'fixture',
      collectionId: null,
      relationships: [
        {
          ...relationship,
          id: 1,
          source: childId,
          target: seriesId,
          direction: 'reverse',
          label: 'has parts',
          relativeRole: 'child',
          relatedId: childId,
          relatedName: 'Invented child series',
          relatedType: 'Recording series',
          relatedCollectionId: 'collection-child',
        },
        {
          ...relationship,
          id: 2,
          source: seriesId,
          target: parentId,
          direction: 'forward',
          label: 'part of',
          relativeRole: 'parent',
          relatedId: parentId,
          relatedName: 'Invented parent series',
          relatedType: 'Series series',
          relatedCollectionId: null,
        },
      ],
    }),
  )
  const render = (detailId: string) =>
    renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <AppRouterContext.Provider value={testRouter}>
          <ConfigContext.Provider
            value={{
              appUrl: 'http://localhost:3001',
              apiBaseUrl: 'http://localhost:4001',
            }}
          >
            <PathnameContext.Provider
              value={`/playlists/collections/${detailId}`}
            >
              <SearchParamsContext.Provider value={new URLSearchParams()}>
                <CollectionEntries id={detailId} mediaType="album" />
              </SearchParamsContext.Provider>
            </PathnameContext.Provider>
          </ConfigContext.Provider>
        </AppRouterContext.Provider>
      </QueryClientProvider>,
    )
  const html = render(id)
  assert.match(html, /class="ds-detail-facts"><span>Outside library<\/span>/)
  assert.match(html, /More actions/)
  for (const label of [
    'Overview',
    'Series',
    'Listening',
    'Coverage',
    'Sources',
  ])
    assert.ok(html.includes(`>${label}</button>`))
  assert.match(
    html,
    /<h2 class="ds-detail-title">Invented recording series<\/h2>/,
  )
  // Links saved before the series pass name the series `core-series:<MBID>`.
  assert.match(
    render('core-series:' + seriesId),
    /<h2 class="ds-detail-title">Invented recording series<\/h2>/,
  )
  assert.match(html, /<dt>Entity type<\/dt><dd>Recording<\/dd>/)
  assert.match(html, /<dt>Aliases<\/dt><dd>Invented alias<\/dd>/)
  assert.match(html, /href="https:\/\/musicbrainz.org\/series\/22222222/)
  // Parent series first; each opens that series in the collection detail.
  assert.ok(
    html.indexOf('Invented parent series') <
      html.indexOf('Invented child series'),
  )
  assert.ok(
    html.includes(
      `/playlists/collections/${encodeURIComponent('musicbrainz-series:' + parentId)}?mediaType=album`,
    ),
  )
  assert.ok(
    html.includes('/playlists/collections/collection-child?mediaType=album'),
  )
  assert.match(html, /Parent series · Series series/)
  assert.match(html, /aria-label="Search members"/)
  assert.match(html, /aria-label="Series members"/)
  // A recording series has no album links to undo.
  assert.doesNotMatch(html, /Actions/)
  assert.doesNotMatch(html, /Add to library|Filter films/)
  assert.equal(network.mock.callCount(), 0)
})

/** An album's Albums Browse item. */
function albumItem(id: string, title: string) {
  return {
    id,
    mediaType: 'album',
    slug: id,
    title,
    originalTitle: null,
    summary: null,
    artworkUrl: null,
    releaseDate: '2001-05-01',
    sourceLabel: 'Fixture source',
    metadata: { browse: { scrobbles: 14 } },
    tags: [{ id: 'tag-1', name: 'Invented tag', kind: 'genre' }],
    credits: [
      { id: 'artist-1', name: 'Mira Kestrel', role: 'artist', billingOrder: 0 },
    ],
    links: [],
    providerReferences: [],
    playlists: [],
    createdAt: timestamp,
    updatedAt: timestamp,
    artistTags: [],
    dateAdded: timestamp,
    durationSec: 1500,
    spotifyUrl: null,
    trackCount: 9,
  }
}

/** A collection member row; `browseItem` is its Albums Browse item. */
function albumRow(position: number, browseItem: unknown) {
  return {
    id: `album-${position}`,
    position,
    title: `Member ${position}`,
    artworkUrl: null,
    releaseDate: '2001-05-01T00:00:00.000Z',
    source: 'Fixture source',
    dateAdded: timestamp,
    artists: ['Mira Kestrel'],
    durationSec: 1500,
    browseItem,
  }
}

const albumRecord = AlbumCollectionDetailSchema.parse({
  id: record.id,
  name: 'Album collection',
  createdAt: timestamp,
  albumCount: 1,
  items: {
    page: 1,
    size: 50,
    totalCount: 1,
    pageCount: 1,
    items: [albumRow(3, albumItem('album-3', 'Member 3'))],
  },
})

/** The album collection with its first page of members cached. */
function albumClient(spotifyLink = false, collection = albumRecord) {
  const client = new QueryClient()
  const key = ['album-collection', record.id]
  client.setQueryData([...key, 'identity'], collection)
  client.setQueryData(
    [
      ...key,
      'position',
      'asc',
      '',
      [],
      {},
      ...(spotifyLink ? ['missing'] : []),
      1,
    ],
    { ...collection.items, summary: collection },
  )
  return client
}

test('an unranked album has its artist credit without a zero position', () => {
  const collection = {
    ...albumRecord,
    items: {
      ...albumRecord.items,
      items: albumRecord.items.items.map((row) => ({ ...row, position: 0 })),
    },
  }
  for (const view of ['grid', 'list', 'table']) {
    const html = renderView(
      albumClient(false, collection),
      'album',
      new URLSearchParams({ view }),
    )
    assert.match(html, /Mira Kestrel/)
    assert.doesNotMatch(html, /#0\b|ds-muted[^>]*>0<\/td>/)
  }
})

test('collection albums render through the Albums Browse card, list row and table cells', () => {
  const grid = renderView(
    albumClient(),
    'album',
    new URLSearchParams('view=grid&density=standard'),
  )
  const card = grid.slice(grid.indexOf('<article class="ds-card"'))
  // Albums Browse's card: the play group on the artwork, the position before
  // the artists, the year with the duration, and the tags line.
  assert.match(card, /<span class="ds-play" data-place="tile">/)
  assert.match(card, /aria-label="Play Member 3/)
  assert.match(
    card,
    /<span class="ds-card-by">#3(<!-- -->)? · (<!-- -->)?<span class="inline-values"><a[^>]*>Mira Kestrel<\/a>/,
  )
  assert.match(card, /<span class="ds-card-meta"><span>2001 · 25:00<\/span>/)
  assert.match(card, /Invented Tag/)

  const list = renderView(
    albumClient(),
    'album',
    new URLSearchParams('view=list'),
  )
  const row = list.slice(list.indexOf('<div class="ds-row"'))
  assert.match(row, /class="browse-thumb-link"/)
  assert.match(row, /<span class="ds-play" data-place="row">/)
  assert.match(row, /#3(<!-- -->)? · (<!-- -->)?<span class="inline-values">/)
  assert.match(row, /25:00/)
  assert.match(row, /aria-valuetext="14 scrobbles, most played album 14"/)

  const table = renderView(
    albumClient(),
    'album',
    new URLSearchParams('view=table'),
  )
  const head = table.slice(table.indexOf('<thead>'), table.indexOf('</thead>'))
  const order = [
    'Stored position',
    'Title',
    'Artists',
    'Released',
    'Added',
    'Duration',
    'Tracks',
    'Scrobbles',
    'RYM',
    'Tags',
  ]
  const at = order.map((label) => head.indexOf(`>${label}<`))
  assert.ok(
    at.every((index, i) => index > 0 && (i === 0 || index > (at[i - 1] ?? 0))),
    `Columns in order: ${at.join(', ')}`,
  )
  // Sorting stays on the collection's own sorts.
  for (const label of ['Stored position', 'Title', 'Artists', 'Duration'])
    assert.ok(head.includes(`title="Sort by ${label}"`), label)
  for (const label of ['Tracks', 'Scrobbles', 'RYM', 'Tags'])
    assert.ok(!head.includes(`title="Sort by ${label}"`), label)
  // Source, hidden by default, stays a column and a sort.
  assert.doesNotMatch(head, />Source</)
  assert.match(
    table,
    /role="option"[^>]*><span class="ds-menu-slot"><\/span>Source<\/button>/,
  )
  assert.doesNotMatch(head, />Artwork</)
  // Browse widths: 60px position, then Title at 280px and Artists at 180px.
  assert.match(
    table,
    /<colgroup><col style="width:min\(60px, var\(--ds-col-max, 60px\)\)"\/><col style="width:min\(280px, var\(--ds-col-max, 280px\)\)"\/><col style="width:min\(180px, var\(--ds-col-max, 180px\)\)"\/>/,
  )
  const body = table.slice(table.indexOf('<tbody>'))
  assert.match(
    body,
    /<td data-sticky="edge" style="--ds-sticky-left:60px"><span class="ds-cell-id"><a[^>]*class="browse-thumb-link"/,
  )
  assert.match(body, /<td data-align="end">25m 0s<\/td>/)
  assert.match(body, /<td data-align="end">9<\/td>/)
  assert.match(body, /Invented Tag/)
})

test('compact collection cards hide the headline rating, as Albums Browse does', () => {
  const meta = (density: string) => {
    const grid = renderView(
      albumClient(),
      'album',
      new URLSearchParams(`view=grid&density=${density}`),
    )
    const start = grid.indexOf('<span class="ds-card-meta">')
    return grid.slice(start, grid.indexOf('</span></span>', start))
  }
  // The fixture has no RYM rating, so the standard card shows its empty value.
  assert.match(
    meta('standard'),
    /<span>2001 · 25:00<\/span><span class="ds-empty-value">/,
  )
  assert.match(meta('compact'), /<span>2001 · 25:00$/)
})

const rosterSeriesId = '33333333-3333-4333-8333-333333333301'

/** An album collection whose series roster has a saved and an unsaved member. */
function rosterClient() {
  const seriesId = rosterSeriesId
  const series = {
    id: seriesId,
    type: 'Release group series',
    entityType: 'release_group',
  }
  const member = {
    entityType: 'release_group',
    artist: 'Mira Kestrel',
    sourceOrder: 0,
    ended: false,
    matchId: null,
  }
  const roster = AlbumCollectionRosterPageSchema.parse({
    page: 1,
    pageSize: 50,
    total: 2,
    sourceTotal: 2,
    items: [
      {
        ...albumRow(1, albumItem('album-saved', 'Member 1')),
        // A saved member pinned to a partial date keeps that date.
        releaseDate: '1981-03-01T00:00:00.000Z',
        partialReleaseDate: '1981-03',
        seriesMember: {
          ...member,
          relationId: 11,
          id: '33333333-3333-4333-8333-333333333311',
          title: 'Member 1',
          number: '1',
          savedAlbumId: 'album-saved',
        },
      },
      {
        ...albumRow(2, null),
        id: 'release_group:33333333-3333-4333-8333-333333333312:12',
        releaseDate: '1999-01-01T00:00:00.000Z',
        partialReleaseDate: '1999',
        dateAdded: null,
        durationSec: null,
        source: 'MusicBrainz',
        seriesMember: {
          ...member,
          relationId: 12,
          id: '33333333-3333-4333-8333-333333333312',
          title: 'Member 2',
          number: '7',
          savedAlbumId: null,
        },
      },
    ],
  })
  const client = new QueryClient()
  client.setQueryData(['album-collection', record.id, 'identity'], {
    ...albumRecord,
    series,
  })
  /** Fills the roster page the mounted list asked for. */
  function seed() {
    const [query] = client.getQueryCache().findAll({
      queryKey: ['album-collection', record.id, 'series-roster', seriesId],
    })
    assert.ok(query)
    client.setQueryData([...query.queryKey.slice(0, -1), 1], {
      items: roster.items,
      totalCount: roster.total,
      sourceTotal: roster.sourceTotal,
      summary: undefined,
    })
  }
  return { client, seed }
}

test('a series roster keeps its numbers, unsaved member links and album matches', () => {
  const seriesId = rosterSeriesId
  function render(view: string) {
    const { client, seed } = rosterClient()
    const params = new URLSearchParams(`view=${view}`)
    renderView(client, 'album', params)
    seed()
    return renderView(client, 'album', params)
  }
  const unsavedHref = `/playlists/musicbrainz-series/${seriesId}/albums/12`

  const table = render('table')
  const head = table.slice(table.indexOf('<thead>'), table.indexOf('</thead>'))
  for (const label of ['Series position', 'Source number', 'Album match'])
    assert.ok(head.includes(`>${label}<`), label)
  assert.ok(head.indexOf('Source number') < head.indexOf('>Title<'))
  assert.ok(head.indexOf('>Tags<') < head.indexOf('Album match'))
  const rows = table.slice(table.indexOf('<tbody>')).split('<tr ')
  const unsaved = rows.find((row) => row.includes('>Member 2<'))
  assert.ok(unsaved)
  // The unsaved member's title cell is Browse's and opens its series page.
  assert.match(
    unsaved,
    new RegExp(
      `<span class="ds-cell-id"><a[^>]*class="browse-thumb-link"[^>]*href="${unsavedHref}[^"]*">.*?<a[^>]*class="ds-cell-title"[^>]*href="${unsavedHref}[^"]*">Member 2</a>`,
    ),
  )
  assert.match(unsaved, /<time dateTime="1999">1999<\/time>/)
  assert.match(unsaved, /<td data-align="end"[^>]*>7<\/td>/)
  assert.match(unsaved, />Match open</)
  assert.doesNotMatch(unsaved, /data-place="row"/)
  const saved = rows.find((row) => row.includes('>Member 1<'))
  assert.ok(saved)
  assert.match(saved, />Linked album</)
  assert.match(saved, /<time dateTime="1981-03">Mar 1981<\/time>/)
  assert.doesNotMatch(saved, /2001/)
  assert.match(saved, /<span class="ds-play" data-place="row">/)

  const grid = render('grid')
  const card = grid.slice(grid.indexOf('Member 2</a>') - 2000)
  assert.match(card, new RegExp(`href="${unsavedHref}`))
  assert.match(card, /No\. 7(<!-- -->)? · (<!-- -->)?#2(<!-- -->)? · /)
  assert.match(
    card,
    /<span class="ds-card-meta"><span>1999<\/span>.*?Match open/,
  )

  const list = render('list')
  // Compact rows hide tags, so the match stays the row's action after the
  // Browse values.
  assert.match(list, /<div class="ds-list[^"]*" data-compact=""/)
  const listRow = list.slice(list.indexOf('Member 2</a>'))
  const meta = listRow.slice(
    listRow.indexOf('<div class="ds-row-meta">'),
    listRow.indexOf('Match open'),
  )
  assert.match(meta, /^<div class="ds-row-meta">.*?<\/div>/)
  assert.doesNotMatch(meta.slice(0, meta.indexOf('</div>')), /Match/)
  assert.match(listRow, /<div class="ds-row-meta">.*?<\/div>.*?Match open/)
  assert.match(listRow, /<div class="ds-row-tags"><\/div>/)
})

test('a wide roster List shows the album match in the tags column', async (t) => {
  const { client, seed } = rosterClient()
  const screen = await mountEntries(t, {
    client,
    params: 'view=list',
    size: { width: 1200, height: 800 },
  })
  await act(async () => {
    seed()
    await flush()
  })
  const hasClass = (node: TestNode, name: string) =>
    (node.getAttribute('class') ?? '').split(' ').includes(name)
  const memberRow = () =>
    screen.find(
      'DIV',
      (node) =>
        hasClass(node, 'ds-row') && node.textContent.includes('Member 2'),
    )
  // The rows arrive after the head, however many turns that takes.
  const deadline = Date.now() + 10_000
  while (!memberRow() && Date.now() < deadline) await act(async () => flush())
  const list = screen.find('DIV', (node) => hasClass(node, 'ds-list'))
  assert.ok(list)
  assert.equal(list.getAttribute('data-compact'), null)
  const head = screen.find('DIV', (node) => hasClass(node, 'ds-listhead'))
  assert.ok(head)
  assert.match(head.textContent, /Album match/)
  assert.doesNotMatch(head.textContent, /Tags/)
  assert.equal(head.getAttribute('data-action'), null)
  const row = memberRow()
  assert.ok(row)
  assert.equal(row.getAttribute('data-action'), null)
  const tags = row
    .descendants()
    .find((node) => node.nodeName === 'DIV' && hasClass(node, 'ds-row-tags'))
  assert.ok(tags)
  assert.equal(tags.textContent, 'Match open')
})

test('without a confirmed Spotify link, selection stays in the table and list', () => {
  const params = (view: string) =>
    new URLSearchParams(`view=${view}&spotifyLink=missing`)
  const table = renderView(albumClient(true), 'album', params('table'))
  assert.match(table, /aria-label="Select loaded albums"/)
  assert.match(
    table,
    /<td data-sticky="" style="--ds-sticky-left:0px"><input type="checkbox"[^>]*aria-label="Select Member 3"/,
  )
  // The position and title pin after the selection.
  assert.match(table, /data-sticky="edge" style="--ds-sticky-left:96px"/)
  const list = renderView(albumClient(true), 'album', params('list'))
  const row = list.slice(list.indexOf('<div class="ds-row"'))
  assert.match(row, /^<div class="ds-row"[^>]*data-action=""/)
  assert.match(row, /aria-label="Select Member 3"/)
})

test('without a confirmed Spotify link, Grid keeps the Browse card and its title checkbox', () => {
  const grid = renderView(
    albumClient(true),
    'album',
    new URLSearchParams('view=grid&density=standard&spotifyLink=missing'),
  )
  const card = grid.slice(grid.indexOf('<article class="ds-card"'))
  assert.match(
    card,
    /<span class="ds-cell-id">.*?Member 3<\/a>.*?<input type="checkbox" class="ds-check" aria-label="Select Member 3"/,
  )
  assert.match(card, /<span class="ds-play" data-place="tile">/)
  assert.match(card, /aria-label="Play Member 3/)
  assert.match(card, /<span class="ds-card-by">#3.*?Mira Kestrel<\/a>/)
  assert.match(card, /<span class="ds-card-meta"><span>2001 · 25:00<\/span>/)
  assert.match(card, /Invented Tag/)
  assert.match(grid, />Select all matching</)

  // Without the filter the Grid draws the Albums Browse card, without a checkbox.
  const browse = renderView(
    albumClient(),
    'album',
    new URLSearchParams('view=grid&density=standard'),
  )
  assert.match(browse, /<span class="ds-play" data-place="tile">/)
  assert.doesNotMatch(browse, /type="checkbox"/)
  assert.doesNotMatch(browse, />Select all matching</)
})

/**
 * The web tests have no DOM library. As in the Track detail test, these few
 * nodes stand in for the document so React can mount and take a click.
 */
class TestNode {
  childNodes: TestNode[] = []
  parentNode: TestNode | null = null
  nodeValue: string | null = null
  checked = false
  open = false
  showModal() {
    this.open = true
  }
  close() {
    this.open = false
  }
  /** Zero, as unmeasured, unless the document gives elements a size. */
  clientWidth = 0
  clientHeight = 0
  readonly namespaceURI = null
  readonly style = { setProperty() {}, removeProperty() {} }
  private readonly attributes = new Map<string, string>()
  private readonly listeners = new Map<
    string,
    Array<(event: unknown) => void>
  >()
  constructor(
    readonly ownerDocument: TestDocument | null,
    readonly nodeType: number,
    readonly nodeName: string,
  ) {}
  get tagName() {
    return this.nodeName
  }
  get firstChild() {
    return this.childNodes[0] ?? null
  }
  get options() {
    return this.descendants().filter((node) => node.nodeName === 'OPTION')
  }
  get value() {
    return this.getAttribute('value') ?? ''
  }
  set value(value: string) {
    this.setAttribute('value', value)
  }
  get textContent(): string {
    return this.nodeValue ?? this.childNodes.map((n) => n.textContent).join('')
  }
  set textContent(text: string) {
    for (const node of this.childNodes) node.parentNode = null
    this.childNodes = []
    if (text && this.ownerDocument)
      this.appendChild(this.ownerDocument.createTextNode(text))
  }
  appendChild(node: TestNode) {
    return this.insertBefore(node, null)
  }
  insertBefore(node: TestNode, before: TestNode | null) {
    node.parentNode?.removeChild(node)
    const index = before ? this.childNodes.indexOf(before) : -1
    if (index < 0) this.childNodes.push(node)
    else this.childNodes.splice(index, 0, node)
    node.parentNode = this
    return node
  }
  removeChild(node: TestNode) {
    this.childNodes = this.childNodes.filter((child) => child !== node)
    node.parentNode = null
    return node
  }
  getAttribute(name: string) {
    return this.attributes.get(name) ?? null
  }
  setAttribute(name: string, value: unknown) {
    this.attributes.set(name, String(value))
  }
  removeAttribute(name: string) {
    this.attributes.delete(name)
  }
  addEventListener(type: string, listener: (event: unknown) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener])
  }
  removeEventListener() {}
  /** No page frame here, so a list fitted to its detail keeps its size. */
  closest() {
    return null
  }
  listensFor(type: string) {
    return this.listeners.has(type)
  }
  /** Delivers an event to this node's listeners, as the root container. */
  dispatch(type: string, event: unknown) {
    for (const listener of this.listeners.get(type) ?? []) listener(event)
  }
  /** Elements below this one, in document order. */
  descendants(): TestNode[] {
    return this.childNodes.flatMap((child) => [child, ...child.descendants()])
  }
}

class TestDocument extends TestNode {
  activeElement = null
  body = null
  readonly defaultView = { document: this, HTMLIFrameElement: TestNode }
  /** The size every element measures, when a test needs a wide list. */
  constructor(private readonly size = { width: 0, height: 0 }) {
    super(null, 9, '#document')
  }
  /** Every element created, so a test can reach the root container. */
  readonly elements: TestNode[] = []
  createElement(name: string) {
    const element = new TestNode(this, 1, name.toUpperCase())
    element.clientWidth = this.size.width
    element.clientHeight = this.size.height
    this.elements.push(element)
    return element
  }
  /** The element React listens on for clicks: the root container. */
  root() {
    return this.elements.find((element) => element.listensFor('click'))
  }
  createElementNS(_namespace: string, name: string) {
    return this.createElement(name)
  }
  createTextNode(text: string) {
    const node = new TestNode(this, 3, '#text')
    node.nodeValue = text
    return node
  }
}

/** Mounts the album collection's members without a confirmed Spotify link. */
function mountSelection(t: TestContext, view: string) {
  return mountEntries(t, {
    client: albumClient(true),
    params: `view=${view}&density=standard&spotifyLink=missing`,
  })
}

/** Mounts the album collection's members, at `size` when the list is measured. */
async function mountEntries(
  t: TestContext,
  {
    client,
    params,
    size,
  }: {
    client: QueryClient
    params: string
    size?: { width: number; height: number }
  },
) {
  const testDocument = new TestDocument(size)
  const restores: Array<() => void> = []
  const testWindow = {
    event: undefined,
    document: testDocument,
    location: {
      pathname: `/playlists/collections/${record.id}`,
      search: '',
      href: `http://localhost:3001/playlists/collections/${record.id}`,
      assign() {},
    },
    setTimeout,
    clearTimeout,
    requestAnimationFrame: (callback: () => void) => setTimeout(callback),
    cancelAnimationFrame: clearTimeout,
    addEventListener() {},
    removeEventListener() {},
    localStorage: {
      getItem: () => null,
      setItem() {},
      removeItem() {},
    },
  }
  const shims: [string, unknown][] = [
    ['document', testDocument],
    ['HTMLElement', TestNode],
    ['window', testWindow],
    ['self', testWindow],
    ['getComputedStyle', () => ({})],
    ['requestAnimationFrame', (callback: () => void) => setTimeout(callback)],
    ['cancelAnimationFrame', clearTimeout],
    // The list measures its scroller; the viewport keeps its default size.
    [
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    ],
  ]
  for (const [name, value] of shims) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name)
    Object.defineProperty(globalThis, name, { configurable: true, value })
    restores.push(() => {
      if (previous) Object.defineProperty(globalThis, name, previous)
      else Reflect.deleteProperty(globalThis, name)
    })
  }
  Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true)
  restores.push(() =>
    Reflect.deleteProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT'),
  )
  const { createRoot } = await import('react-dom/client')
  t.after(() => client.clear())
  const root = createRoot(document.createElement('div'))
  const container = testDocument.root()
  assert.ok(container)
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <AppRouterContext.Provider value={testRouter}>
          <ConfigContext.Provider
            value={{
              appUrl: 'http://localhost:3001',
              apiBaseUrl: 'http://localhost:4001',
            }}
          >
            <PathnameContext.Provider
              value={`/playlists/collections/${record.id}`}
            >
              <SearchParamsContext.Provider value={new URLSearchParams(params)}>
                <CollectionEntries id={record.id} mediaType="album" />
              </SearchParamsContext.Provider>
            </PathnameContext.Provider>
          </ConfigContext.Provider>
        </AppRouterContext.Provider>
      </QueryClientProvider>,
    )
    await flush()
  })
  t.after(() => act(async () => root.unmount()))
  t.after(() => {
    for (const restore of restores) restore()
  })
  function find(name: string, predicate: (node: TestNode) => boolean) {
    return container
      ?.descendants()
      .find((node) => node.nodeName === name && predicate(node))
  }
  return {
    container,
    text: () => container.textContent,
    find,
    click: (target: TestNode, checked?: boolean) =>
      act(async () => {
        if (checked !== undefined) target.checked = checked
        container.dispatch('click', {
          type: 'click',
          target,
          button: 0,
          shiftKey: false,
          timeStamp: 0,
          defaultPrevented: false,
          preventDefault() {},
          stopPropagation() {},
        })
        await flush()
      }),
  }
}

for (const view of ['grid', 'list', 'table'])
  test(`without a confirmed Spotify link, ${view} selection reaches the metadata review`, async (t) => {
    const screen = await mountSelection(t, view)
    assert.doesNotMatch(screen.text(), /selected/)
    const checkbox = screen.find(
      'INPUT',
      (node) => node.getAttribute('aria-label') === 'Select Member 3',
    )
    assert.ok(checkbox, 'The member has a checkbox')
    await screen.click(checkbox, true)
    assert.match(screen.text(), /1 selected/)
    assert.match(screen.text(), /Scrape albums…/)
    await screen.click(checkbox, false)
    assert.doesNotMatch(screen.text(), /selected/)

    const matching = screen.find(
      'BUTTON',
      (node) => node.textContent === 'Select all matching',
    )
    assert.ok(matching, 'Select all matching is offered')
    await screen.click(matching)
    assert.match(screen.text(), /1 selected/)
  })

test('the collection review keeps matching selection through a stale plan and cancellation', async (t) => {
  const requests: unknown[] = []
  const submissions: unknown[] = []
  t.mock.method(
    globalThis,
    'fetch',
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input))
      if (url.pathname.endsWith('/metadata-preview')) {
        assert.equal(typeof init?.body, 'string')
        requests.push(JSON.parse(String(init?.body)))
        return Response.json({
          statusCode: 200,
          message: 'OK',
          data: {
            total: 1,
            outsideCount: 1,
            providers: [
              {
                id: 'spotify',
                label: 'Spotify',
                have: 0,
                missing: 1,
                eligible: 1,
              },
            ],
            items: [
              {
                id: 'outside-fixture',
                title: 'Outside fixture',
                artists: ['Invented artist'],
                position: 0,
                inLibrary: false,
                have: [],
                eligible: ['spotify'],
                queued: ['spotify'],
                blocked: [],
                failed: [],
                review: [],
              },
            ],
            jobCount: 1,
            albumCount: 1,
            paidCount: 0,
            token: 'a'.repeat(64),
          },
        })
      }
      if (url.pathname.endsWith('/activity'))
        return Response.json({
          statusCode: 200,
          message: 'OK',
          data: { scanJobId: null, batchId: null, paused: false },
        })
      if (url.pathname.endsWith('/metadata-jobs')) {
        submissions.push(JSON.parse(String(init?.body)))
        return Response.json(
          { statusCode: 409, message: 'The reviewed plan changed.' },
          { status: 409 },
        )
      }
      throw new Error('Unexpected collection request')
    },
  )

  const screen = await mountSelection(t, 'table')
  const matching = screen.find(
    'BUTTON',
    (node) => node.textContent === 'Select all matching',
  )
  assert.ok(matching)
  await screen.click(matching)
  const review = screen.find(
    'BUTTON',
    (node) => node.textContent === 'Scrape albums…',
  )
  assert.ok(review)
  await screen.click(review)
  assert.deepEqual(requests, [
    {
      query: { sortBy: 'position', direction: 'asc', spotifyLink: 'missing' },
      selection: { kind: 'matching', excludedIds: [] },
      providers: ['spotify'],
      limit: 'all',
    },
  ])
  async function waitForButton(label: string) {
    const deadline = Date.now() + 1000
    let button = screen.find('BUTTON', (node) => node.textContent === label)
    while (!button && Date.now() < deadline) {
      await act(async () => flush())
      button = screen.find('BUTTON', (node) => node.textContent === label)
    }
    return button
  }
  const confirm = await waitForButton('Queue 1 job')
  assert.ok(confirm)
  await screen.click(confirm)
  assert.equal(submissions.length, 1)
  const refresh = await waitForButton('Refresh preview')
  assert.ok(refresh)
  assert.match(screen.text(), /The reviewed plan changed/)
  await screen.click(refresh)
  assert.equal(requests.length, 2)
  assert.deepEqual(requests[1], requests[0])
  const close = screen.find('BUTTON', (node) => node.textContent === 'Cancel')
  assert.ok(close)
  await screen.click(close)
  assert.match(screen.text(), /1 selected/)
})

test('a completed scan refreshes coverage and a cancelled paused batch releases the controls', async (t) => {
  const path = `/api/v1/album-collections/${record.id}`
  const scanId = 'collection-scan-fixture'
  const jobId = 'collection-metadata-fixture'
  const batchId = 'collection-batch-fixture'
  let paused = true
  let scanStatus: 'queued' | 'succeeded' = 'queued'
  let metadataStatus: 'queued' | 'cancelled' = 'queued'
  let activityReads = 0
  let coverageReads = 0
  const scan = () => ({ ...queuedJob(scanId), status: scanStatus })
  const batch = () => ({
    page: 1,
    size: 1,
    totalCount: 1,
    pageCount: 1,
    items: [
      { kind: 'job', job: { ...queuedJob(jobId), status: metadataStatus } },
    ],
  })
  function answer<T>(data: T) {
    return Response.json({ statusCode: 200, message: 'OK', data })
  }
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const url = new URL(String(input))
    if (url.pathname === `${path}/activity`) {
      activityReads++
      const outside = scanStatus === 'succeeded' ? 3 : 2
      return answer({
        scanJobId: scanId,
        batchId,
        paused,
        counts: { all: outside, library: 0, outside },
      })
    }
    if (url.pathname === `${path}/scan`) return answer({ providers: [] })
    if (url.pathname.endsWith(`/jobs/${scanId}`)) return answer(scan())
    if (url.pathname.endsWith('/jobs/entries')) return answer(batch())
    if (url.pathname === `${path}/metadata-preview`) {
      coverageReads++
      const outsideCount = scanStatus === 'succeeded' ? 3 : 2
      return answer({
        total: outsideCount,
        outsideCount,
        providers: [
          {
            id: 'spotify',
            label: 'Spotify',
            have: 0,
            missing: outsideCount,
            eligible: outsideCount,
          },
        ],
        items: [],
        jobCount: outsideCount,
        albumCount: outsideCount,
        paidCount: 0,
        token: 'a'.repeat(64),
      })
    }
    if (url.pathname === path) {
      return answer({
        ...albumRecord,
        albumCount: scanStatus === 'succeeded' ? 3 : 2,
      })
    }
    throw new Error('Unexpected collection request')
  })
  const client = albumClient()
  const screen = await mountEntries(t, {
    client,
    params: 'tab=coverage&view=table',
  })
  async function waitFor(predicate: () => boolean) {
    const deadline = Date.now() + 2000
    while (!predicate() && Date.now() < deadline) await act(async () => flush())
    assert.ok(predicate())
  }
  await waitFor(
    () =>
      /Resume batch/.test(screen.text()) &&
      /No verified scan source/.test(screen.text()) &&
      /2 missing/.test(screen.text()) &&
      /2 outside library/.test(screen.text()),
  )
  const before = { activityReads, coverageReads }
  paused = false
  scanStatus = 'succeeded'
  metadataStatus = 'cancelled'
  await act(async () => {
    client.setQueryData(['jobs', 'detail', scanId], scan())
    client.setQueryData(['jobs', 'button-batch', batchId], batch())
    await flush()
  })
  await waitFor(
    () =>
      activityReads > before.activityReads &&
      coverageReads > before.coverageReads &&
      /3 outside library/.test(screen.text()),
  )
  await waitFor(
    () =>
      /3 missing/.test(screen.text()) && !/Resume batch/.test(screen.text()),
  )
  const scrape = screen.find(
    'BUTTON',
    (node) => node.textContent === 'Scrape albums…',
  )
  assert.ok(scrape)
  assert.equal(scrape.getAttribute('disabled'), null)
})
