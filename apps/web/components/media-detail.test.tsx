import assert from 'node:assert/strict'
import { before, mock, test } from 'node:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  PathnameContext,
  SearchParamsContext,
} from 'next/dist/shared/lib/hooks-client-context.shared-runtime'
import {
  albumBrowseFields,
  BrowseFieldSchema,
  filmBrowseFields,
  type BrowseField,
} from '@repo/schemas/browse'
import { AlbumDetailSchema, FilmDetailSchema } from '@repo/schemas/media'
import { installDeviceSeam } from '@/utils/device-store/seam'
import { DETAIL_REQUEST_TIMEOUT_MS } from '@/utils/detail-request'
import { libraryWriteState } from '@/utils/library-writes'
import { ConfigContext } from './providers'

// The detail imports CSS modules, which Node cannot load; class names are not under test.
require.extensions['.css'] = (module) => {
  module.exports = {}
}

const network = mock.method(globalThis, 'fetch', async () => {
  throw new Error('Network forbidden in media detail tests')
})
let MediaDetail: typeof import('./media-detail').default

before(async () => {
  const detail = await import('./media-detail')
  MediaDetail = detail.default
})

const timestamp = '2026-01-01T00:00:00.000Z'

/** An album's Albums Browse row, with values that differ from its record. */
const albumRow = {
  id: 'album-fixture',
  mediaType: 'album',
  slug: 'synthetic-album',
  title: 'Listed album',
  originalTitle: 'Listed original',
  summary: 'Listed summary.',
  artworkUrl: null,
  releaseDate: '2024-03-01',
  sourceLabel: 'Fixture source',
  metadata: {
    browse: {
      scrobbles: 42,
      lastListenedAt: Date.parse('2026-01-04T00:00:00.000Z'),
      country: 'Fixture country',
    },
  },
  tags: [{ id: 'tag-1', name: 'Listed mood', kind: 'genre' }],
  credits: [
    { id: 'artist-1', name: 'Example artist', role: 'artist', billingOrder: 0 },
  ],
  links: [],
  providerReferences: [],
  playlists: [
    {
      id: 'collection-1',
      name: 'Fixture collection',
      kind: 'collection',
      position: 0,
    },
  ],
  createdAt: timestamp,
  updatedAt: timestamp,
  artistTags: ['Artist mood'],
  listeningScrobbles: 3,
  dateAdded: '2025-02-03T00:00:00.000Z',
  durationSec: 2400,
  spotifyUrl: null,
  trackCount: 9,
}

const albumRecord = AlbumDetailSchema.parse({
  ...albumRow,
  title: 'Loaded album',
  summary: 'Loaded summary.',
  tags: [{ id: 'tag-2', name: 'Loaded mood', kind: 'genre' }],
  metadata: { browse: { scrobbles: 50, country: 'Fixture country' } },
  tracks: [],
  editions: [],
  editionOf: null,
})

/** A film's Films Browse row, with values that differ from its record. */
const filmRow = {
  id: 'film-fixture',
  mediaType: 'film',
  slug: 'synthetic-film',
  title: 'Listed film',
  originalTitle: null,
  summary: 'Listed synopsis.',
  artworkUrl: null,
  releaseDate: '2023-05-06',
  sourceLabel: null,
  metadata: { browse: { country: 'Fixture land', language: 'Fixture tongue' } },
  tags: [
    { id: 'tag-3', name: 'Listed genre', kind: 'genre' },
    { id: 'tag-4', name: 'Listed keyword', kind: 'keyword' },
  ],
  credits: [
    {
      id: 'person-1',
      name: 'Example director',
      role: 'director',
      billingOrder: 0,
    },
    { id: 'person-2', name: 'Example actor', role: 'actor', billingOrder: 1 },
  ],
  links: [],
  providerReferences: [],
  playlists: [],
  createdAt: timestamp,
  updatedAt: timestamp,
  dateAdded: '2025-02-03T00:00:00.000Z',
  runtimeMinutes: 101,
  watched: false,
  sourceKind: null,
  budget: null,
  boxOffice: null,
}

const filmRecord = FilmDetailSchema.parse({
  ...filmRow,
  title: 'Loaded film',
  summary: 'Loaded synopsis.',
})

const fixtures = {
  album: {
    row: albumRow,
    record: albumRecord,
    collection: 'albums',
    fields: albumBrowseFields,
  },
  film: {
    row: filmRow,
    record: filmRecord,
    collection: 'films',
    fields: filmBrowseFields,
  },
}

type MediaType = keyof typeof fixtures

/** Caches a Browse page holding the row, fetched after any write settled. */
function seedRow(client: QueryClient, mediaType: MediaType) {
  const { row, collection, fields } = fixtures[mediaType]
  client.setQueryData([collection, 'fields'], fields)
  client.setQueryData(
    [collection, 'browse', 'identity', 1],
    { items: [row], page: 1, size: 50, totalCount: 1, pageCount: 1 },
    { updatedAt: Math.max(Date.now(), libraryWriteState().settledAt) + 1 },
  )
}

function renderView(
  client: QueryClient,
  mediaType: MediaType,
  browseMetric?: { field: BrowseField; value: number },
  searchParams = new URLSearchParams(),
) {
  const { row, collection } = fixtures[mediaType]
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <ConfigContext.Provider
        value={{
          appUrl: 'http://localhost:3001',
          apiBaseUrl: 'http://localhost:4001',
        }}
      >
        <PathnameContext.Provider value={`/${collection}`}>
          <SearchParamsContext.Provider value={searchParams}>
            <MediaDetail
              mediaType={mediaType}
              id={row.id}
              browseMetric={browseMetric}
            />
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

const periodScrobbles = BrowseFieldSchema.parse({
  key: 'listeningScrobbles',
  label: 'Period scrobbles',
  type: 'number',
})

/**
 * Play and Add to queue, Add to playlist (its dialog), More and its menu,
 * the tabs, the edit form, All fields, tag sources and Find album tags.
 */
const albumControls =
  /aria-label="Play |to queue"|aria-haspopup="dialog"|More actions|role="menuitem"|role="tab"|Save changes|All fields|Sources for |Find album tags/
/** Watched (a pressed toggle), Identify film and the controls both share. */
const filmControls =
  /aria-pressed=|Identify film|aria-haspopup="dialog"|More actions|role="menuitem"|role="tab"|Save changes|All fields|Sources for /

test('a cached album row shows at once while the album loads, without controls that act', () => {
  const client = new QueryClient()
  seedRow(client, 'album')
  const html = renderView(client, 'album', {
    field: periodScrobbles,
    value: 3,
  })
  assert.match(html, /<h2 class="ds-detail-title">Listed album<\/h2>/)
  assert.match(
    html,
    /by <span[^>]*><a[^>]*href="\/artists\/artist-1">Example artist</,
  )
  assert.match(html, />Listed original</)
  assert.match(html, />2024-03-01</)
  assert.match(html, />9 tracks</)
  assert.match(html, />40:00</)
  assert.match(
    html,
    /ds-stat-value">3<\/span><span class="ds-stat-label">Period scrobbles/,
  )
  assert.match(
    html,
    /ds-stat-value">42<\/span><span class="ds-stat-label">scrobbles/,
  )
  assert.match(html, /<h3>About<\/h3>.*Listed summary\./)
  assert.match(html, /<h3>Album tags<\/h3>.*>Listed Mood</)
  assert.match(html, /<h3>Artist tags<\/h3>.*>Artist Mood</)
  assert.match(html, /<h3>Collections<\/h3>.*Fixture collection/)
  assert.match(html, /<h3>Details<\/h3>.*Fixture country/)
  assert.match(
    html,
    /role="status" aria-label="Loading the rest of this album"/,
  )
  assert.doesNotMatch(html, /<h3>Tracks<\/h3>/)
  assert.doesNotMatch(html, albumControls)
  assert.doesNotMatch(html, /aria-label="Loading album"/)
  assert.equal(client.getQueryData(['album', albumRow.id]), undefined)
  assert.equal(network.mock.callCount(), 0)
})

test('a cached film row shows at once while the film loads, without controls that act', () => {
  const client = new QueryClient()
  seedRow(client, 'film')
  const html = renderView(client, 'film')
  assert.match(html, /<h2 class="ds-detail-title">Listed film<\/h2>/)
  assert.match(
    html,
    /directed by <span[^>]*><a[^>]*href="\/people\/person-1">Example director</,
  )
  assert.match(html, />2023-05-06</)
  assert.match(html, />1h 41m</)
  assert.match(html, />Fixture land</)
  assert.match(html, /<h3>Synopsis<\/h3>.*Listed synopsis\./)
  assert.match(html, /<h3>Cast and crew<\/h3>.*Example actor/)
  assert.match(html, /<h3>Genres<\/h3>.*>Listed Genre</)
  assert.match(html, /<h3>Keywords<\/h3>.*>Listed Keyword</)
  assert.match(html, /<h3>Details<\/h3>.*Fixture tongue/)
  assert.match(html, /role="status" aria-label="Loading the rest of this film"/)
  assert.doesNotMatch(html, filmControls)
  assert.doesNotMatch(html, /aria-label="Loading film"/)
  assert.equal(client.getQueryData(['film', filmRow.id]), undefined)
  assert.equal(network.mock.callCount(), 0)
})

const mediaTypes: MediaType[] = ['album', 'film']

for (const mediaType of mediaTypes) {
  const { row, record } = fixtures[mediaType]
  const listed = row.title
  const loaded = record.title

  test(`the API's ${mediaType} record replaces the placeholder and brings the controls`, () => {
    const client = new QueryClient()
    seedRow(client, mediaType)
    client.setQueryData([mediaType, row.id], record)
    const html = renderView(client, mediaType)
    assert.match(html, new RegExp(`<h2 class="ds-detail-title">${loaded}</h2>`))
    assert.doesNotMatch(
      html,
      new RegExp(`${listed}|Listed (summary|synopsis|mood)|Loading the rest`),
    )
    assert.match(html, /role="tab"/)
    assert.match(html, /aria-haspopup="dialog"/)
    assert.match(html, /More actions/)
    assert.match(html, /All fields/)
    assert.match(html, /Sources for /)
    if (mediaType === 'album') {
      assert.match(html, /aria-label="Play Loaded album"/)
      assert.match(html, /<h3>Tracks<\/h3>/)
      assert.match(html, /ds-stat-value">50<\/span>/)
    } else {
      assert.match(html, /aria-pressed="false">Watched/)
      assert.match(html, />Identify film</)
    }
  })

  test(`a failed ${mediaType} request keeps the row with a notice and Retry, and Retry shows the record`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    // The view stays mounted after a failure; a fresh static render must not refetch.
    const client = new QueryClient({
      defaultOptions: { queries: { retryOnMount: false } },
    })
    seedRow(client, mediaType)
    let answer: 'fail' | 'record' = 'fail'
    const fetches = t.mock.method(globalThis, 'fetch', async () =>
      answer === 'fail'
        ? Response.json({ statusCode: 500, message: 'Failed' }, { status: 500 })
        : Response.json({ statusCode: 200, message: 'OK', data: record }),
    )
    assert.match(renderView(client, mediaType), /Loading the rest/)
    const query = client.getQueryCache().find({ queryKey: [mediaType, row.id] })
    assert.ok(query)
    const failed = query.fetch().catch(() => undefined)
    for (let step = 0; step < 10; step += 1) {
      await flush()
      t.mock.timers.tick(1000)
    }
    await failed
    assert.equal(query.state.status, 'error')
    assert.equal(fetches.mock.callCount(), 4)
    const html = renderView(client, mediaType)
    assert.match(html, new RegExp(`<h2 class="ds-detail-title">${listed}</h2>`))
    assert.match(
      html,
      new RegExp(`Could not load the rest of this ${mediaType}\\.`),
    )
    assert.match(html, />Retry<\/button>/)
    assert.doesNotMatch(html, /aria-label="Loading/)

    answer = 'record'
    const retried = query.fetch()
    await flush()
    await retried
    const shown = renderView(client, mediaType)
    assert.match(
      shown,
      new RegExp(`<h2 class="ds-detail-title">${loaded}</h2>`),
    )
    assert.doesNotMatch(shown, new RegExp(`Could not load|${listed}`))
  })

  test(`a ${mediaType} request that never answers ends in the failure state after the time limit`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const client = new QueryClient({
      defaultOptions: { queries: { retryOnMount: false } },
    })
    seedRow(client, mediaType)
    const fetches = t.mock.method(
      globalThis,
      'fetch',
      (_url: string, init: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          const signal = init.signal
          signal?.addEventListener('abort', () => reject(signal.reason))
        }),
    )
    renderView(client, mediaType)
    const query = client.getQueryCache().find({ queryKey: [mediaType, row.id] })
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
    const html = renderView(client, mediaType)
    assert.match(html, new RegExp(listed))
    assert.match(
      html,
      new RegExp(`Could not load the rest of this ${mediaType}\\.`),
    )
    assert.doesNotMatch(html, /aria-label="Loading/)
  })

  test(`without a local ${mediaType} row the loading and error states are unchanged`, async () => {
    const pending = renderView(new QueryClient(), mediaType)
    assert.match(
      pending,
      new RegExp(`role="status" aria-label="Loading ${mediaType}"`),
    )
    assert.doesNotMatch(pending, /Loading the rest/)
    const client = new QueryClient({
      defaultOptions: { queries: { retryOnMount: false } },
    })
    await client
      .prefetchQuery({
        queryKey: [mediaType, row.id],
        queryFn: () => Promise.reject(new Error('Request failed')),
        retry: false,
      })
      .catch(() => undefined)
    const failed = renderView(client, mediaType)
    assert.match(failed, new RegExp(`Could not load this ${mediaType}`))
    assert.doesNotMatch(failed, /Could not load the rest/)
    assert.equal(network.mock.callCount(), 0)
  })

  test(`with the copy installed and no cached row, the copy's ${mediaType} row is shown`, async (t) => {
    const paths: string[] = []
    installDeviceSeam({
      read: async (path) => {
        paths.push(path)
        return { data: { entity: mediaType, item: row } }
      },
      beginWrite: () => () => undefined,
      unauthorized: () => undefined,
    })
    t.after(() => installDeviceSeam(undefined))
    const client = new QueryClient()
    assert.match(
      renderView(client, mediaType),
      new RegExp(`aria-label="Loading ${mediaType}"`),
    )
    const reads = client
      .getQueryCache()
      .findAll({ queryKey: ['detail-placeholder'] })
    assert.equal(reads.length, 1)
    await Promise.all(reads.map((query) => query.fetch()))
    const html = renderView(client, mediaType)
    assert.match(html, new RegExp(`<h2 class="ds-detail-title">${listed}</h2>`))
    assert.match(html, new RegExp(`Loading the rest of this ${mediaType}`))
    assert.deepEqual(paths, [`/api/v1/device/items/${mediaType}/${row.id}`])
    assert.equal(client.getQueryData([mediaType, row.id]), undefined)
    assert.equal(network.mock.callCount(), 0)
  })
}

test('a film header shows its trailer as the last service logo', () => {
  const client = new QueryClient()
  seedRow(client, 'film')
  client.setQueryData(
    ['film', filmRow.id],
    FilmDetailSchema.parse({
      ...filmRow,
      title: 'Loaded film',
      links: [
        {
          provider: 'imdb',
          label: 'IMDb',
          url: 'https://www.imdb.com/title/tt0000001/',
        },
        {
          provider: 'youtube-trailer',
          label: 'Trailer',
          url: 'https://www.youtube.com/watch?v=Abc_123-xyz',
        },
      ],
    }),
  )
  const html = renderView(client, 'film')
  const links = html.slice(html.indexOf('class="ds-detail-links"'))
  assert.match(
    links,
    /^class="ds-detail-links"><span class="service-links"[^>]*><a href="https:\/\/www.imdb.com[^>]*><span[^>]*><\/span><\/a><a href="https:\/\/www.youtube.com\/watch\?v=Abc_123-xyz"[^>]*aria-label="Watch trailer on YouTube: Loaded film \(opens in a new tab\)"/,
  )
})

test('a film with only a trailer still shows the logo row', () => {
  const client = new QueryClient()
  seedRow(client, 'film')
  client.setQueryData(
    ['film', filmRow.id],
    FilmDetailSchema.parse({
      ...filmRow,
      title: 'Loaded film',
      links: [
        {
          provider: 'youtube-trailer',
          label: 'Trailer',
          url: 'https://youtu.be/Abc_123-xyz',
        },
      ],
    }),
  )
  assert.match(
    renderView(client, 'film'),
    /class="ds-detail-links">.*aria-label="Watch trailer on YouTube: Loaded film/,
  )
})

for (const mediaType of ['album', 'film'] as const) {
  test(`a ${mediaType} opened from filtered Browse has no summary of the filters`, () => {
    const client = new QueryClient()
    seedRow(client, mediaType)
    client.setQueryData(
      [mediaType, fixtures[mediaType].row.id],
      fixtures[mediaType].record,
    )
    const html = renderView(
      client,
      mediaType,
      undefined,
      new URLSearchParams({
        filters: JSON.stringify([{ field: 'genre', value: 'Loaded mood' }]),
      }),
    )
    assert.doesNotMatch(html, /Browse with|dtl-filters/)
  })
}

test("an album's scrobbles figure opens its Listening tab", () => {
  const client = new QueryClient()
  seedRow(client, 'album')
  client.setQueryData(['album', albumRow.id], albumRecord)
  assert.match(
    renderView(client, 'album'),
    /<a data-workspace-href="[^"]*tab=listening[^"]*" data-workspace-label="Open Listening"[^>]*class="ds-stat"[^>]*href="[^"]*tab=listening[^"]*"[^>]*><span class="ds-stat-value">50<\/span><span class="ds-stat-label">scrobbles/,
  )
})
