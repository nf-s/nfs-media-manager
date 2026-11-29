import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import {
  keepPreviousData,
  QueryClient,
  QueryObserver,
} from '@tanstack/react-query'
import {
  ResourceSearchResponseSchema,
  ResourceSearchResultSchema,
  type ResourceSearchResult,
} from '@repo/schemas/resource-search'
import { clientQueryDefaults } from './query-cache'
import {
  forgetRecentlyOpened,
  moveSearchHighlight,
  readRecentlyOpened,
  readSearchPageState,
  recentLimit,
  rememberOpened,
  resourceSearchOptions,
  searchOutsideTotal,
  searchPageHref,
  searchResponseTotal,
  searchResultArtwork,
  searchResultCatalogKind,
  searchResultDestination,
  searchResultLine,
  searchStatusText,
  subscribeRecentlyOpened,
} from './resource-search'

const API = 'http://api.test'
const base = {
  creators: [],
  artworkUrl: null,
  inLibrary: true,
  matchedName: null,
}
const album = ResourceSearchResultSchema.parse({
  ...base,
  kind: 'album',
  id: 'album-1',
  title: 'Paper Moons',
  creators: [{ id: 'artist-1', name: 'Odile Varga' }],
  releaseDate: '2016-04-01',
  trackCount: 9,
  spotifyUrl: null,
  links: [],
  providerReferences: [],
})
const track = ResourceSearchResultSchema.parse({
  ...base,
  kind: 'track',
  id: 'track-1',
  title: 'Paper Boats',
  creators: [{ id: 'artist-1', name: 'Odile Varga' }],
  artists: ['Odile Varga'],
  artistCredits: [{ id: 'artist-1', name: 'Odile Varga' }],
  albumName: 'Paper Moons (Deluxe)',
  album: null,
  spotifyTrackId: null,
  spotifyAlbumId: null,
})
function playlist(
  playlistType: 'imported' | 'library' | 'smart',
  itemCount: number | null = null,
) {
  return ResourceSearchResultSchema.parse({
    ...base,
    kind: 'playlist',
    id: 'smart-1',
    title: 'Late shift',
    playlistType,
    library: 'albums',
    view: { sortBy: 'dateAdded' },
    ownerName: null,
    source: null,
    itemCount,
  })
}
const smart = playlist('smart')
const collection = ResourceSearchResultSchema.parse({
  ...base,
  kind: 'collection',
  id: 'collection-1',
  title: 'Harbour recordings',
  mediaType: 'album',
  itemCount: 14,
})
const channel = ResourceSearchResultSchema.parse({
  ...base,
  kind: 'channel',
  id: 'channel-1',
  title: 'Slow Hours',
  type: 'spotify',
  handle: null,
  inLibrary: false,
})

function response(
  query: string,
  libraryScope: 'library' | 'all',
  /** Each group's total and the part of it outside the library. */
  totals: [number, number][],
) {
  return ResourceSearchResponseSchema.parse({
    query,
    libraryScope,
    groups: totals.map(([total, outsideTotal], index) => ({
      kind: index ? 'track' : 'album',
      total,
      outsideTotal,
      results: [],
    })),
    indexing: false,
  })
}

test('the URL state reads the text, scope and open group, and drops anything else', () => {
  assert.deepEqual(
    readSearchPageState(
      new URLSearchParams({ q: 'paper ', libraryScope: 'all', kind: 'album' }),
    ),
    { q: 'paper ', libraryScope: 'all', kind: 'album' },
  )
  // Outside library is a Browse scope the search does not have.
  assert.deepEqual(
    readSearchPageState(
      new URLSearchParams({
        q: 'x'.repeat(201),
        libraryScope: 'outside',
        kind: 'tag',
      }),
    ),
    { q: '', libraryScope: 'library', kind: null },
  )
  const open = new URLSearchParams({
    q: 'paper',
    kind: 'album',
    inspect: '[{"kind":"album","id":"album-1"}]',
  })
  // Typing replaces the text, closes Show all and keeps an open inspector.
  assert.equal(
    searchPageHref(open, { q: 'paper m', kind: null }),
    `/search?q=paper+m&inspect=${encodeURIComponent('[{"kind":"album","id":"album-1"}]')}`,
  )
  assert.equal(
    searchPageHref(new URLSearchParams({ q: 'a' }), { libraryScope: 'all' }),
    '/search?q=a&libraryScope=all',
  )
  assert.equal(
    searchPageHref(new URLSearchParams({ q: 'a', libraryScope: 'all' }), {
      libraryScope: 'library',
      q: '',
    }),
    '/search',
  )
})

test('a row says what it is, whether it is outside, and the other name that matched', () => {
  assert.equal(searchResultLine(album), 'Odile Varga · 2016')
  assert.equal(searchResultLine(track), 'Odile Varga · Paper Moons (Deluxe)')
  assert.equal(
    searchResultLine(album, { kind: true }),
    'Album · Odile Varga · 2016',
  )
  assert.equal(searchResultLine(collection), '14 albums')
  assert.equal(searchResultLine(smart), 'Smart playlist')
  assert.equal(
    searchResultLine(playlist('library', 24), { kind: true }),
    'Playlist · 24 albums',
  )
  assert.equal(searchResultLine(channel), 'Outside library · Podcast')
  assert.equal(
    searchResultLine({
      ...album,
      inLibrary: false,
      matchedName: 'Lunes de papel',
    }),
    'Outside library · Matched “Lunes de papel” · Odile Varga · 2016',
  )
  // Once added, the row is a library row.
  assert.equal(
    searchResultLine({ ...album, inLibrary: false }, { inLibrary: true }),
    'Odile Varga · 2016',
  )
})

test('each kind opens where its own list opens it', () => {
  assert.deepEqual(searchResultDestination(album), {
    target: { kind: 'album', id: 'album-1' },
  })
  assert.deepEqual(searchResultDestination(collection), {
    target: { kind: 'collection', id: 'collection-1', mediaType: 'album' },
  })
  assert.deepEqual(searchResultDestination(playlist('library')), {
    target: { kind: 'library-playlist', id: 'smart-1' },
  })
  assert.deepEqual(searchResultDestination(playlist('imported')), {
    target: { kind: 'playlist', id: 'smart-1' },
  })
  assert.deepEqual(searchResultDestination(smart), {
    href: '/albums?sortBy=dateAdded&smartPlaylist=smart-1',
  })
  assert.equal(searchResultArtwork(collection), 'album')
  assert.equal(searchResultArtwork(channel), 'person')
  assert.equal(searchResultCatalogKind(channel), 'subscription-source')
  assert.equal(searchResultCatalogKind(album), 'album')
})

test('the status line counts every match and those outside the library', () => {
  assert.equal(searchStatusText(null, 0), '')
  assert.equal(searchStatusText(1, 0), '1 result')
  assert.equal(searchStatusText(1280, 0), '1,280 results')
  assert.equal(searchStatusText(12, 3), '12 results · 3 outside library')
  const all = response('paper', 'all', [
    [4, 2],
    [8, 1],
  ])
  assert.equal(searchResponseTotal(all), 12)
  assert.equal(searchOutsideTotal(all), 3)
  assert.equal(searchOutsideTotal(response('paper', 'library', [[6, 0]])), 0)
  assert.equal(searchOutsideTotal(response('zzz', 'all', [])), 0)
})

test('arrow keys move the highlight through the results and wrap', () => {
  assert.equal(moveSearchHighlight(0, 5, 'ArrowDown'), 1)
  assert.equal(moveSearchHighlight(4, 5, 'ArrowDown'), 0)
  assert.equal(moveSearchHighlight(0, 5, 'ArrowUp'), 4)
  assert.equal(moveSearchHighlight(0, 0, 'ArrowDown'), 0)
})

function fakeStorage() {
  const values = new Map<string, string>()
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
  }
  const events = new EventTarget()
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      localStorage: storage,
      addEventListener: events.addEventListener.bind(events),
      removeEventListener: events.removeEventListener.bind(events),
    },
  })
  return { values, restore: () => Reflect.deleteProperty(globalThis, 'window') }
}

test('Recently opened keeps the newest results once each, and ignores a list it cannot read', (t) => {
  const { values, restore } = fakeStorage()
  let changes = 0
  const stop = subscribeRecentlyOpened(() => (changes += 1))
  t.after(() => {
    stop()
    restore()
  })
  assert.deepEqual(readRecentlyOpened(), [])
  rememberOpened(album)
  rememberOpened(track)
  rememberOpened(album)
  assert.deepEqual(
    readRecentlyOpened().map((item) => item.id),
    ['album-1', 'track-1'],
  )
  assert.equal(changes, 3)
  const many: ResourceSearchResult[] = Array.from(
    { length: 9 },
    (_, index) => ({
      ...collection,
      id: `collection-${index}`,
    }),
  )
  for (const item of many) rememberOpened(item)
  assert.equal(readRecentlyOpened().length, recentLimit)
  assert.equal(readRecentlyOpened()[0]?.id, 'collection-8')

  values.set('media-manager:recently-opened', '[{"kind":"album"}]')
  assert.deepEqual(readRecentlyOpened(), [])
  values.set('media-manager:recently-opened', 'not json')
  assert.deepEqual(readRecentlyOpened(), [])
  rememberOpened(track)
  forgetRecentlyOpened()
  assert.equal(values.has('media-manager:recently-opened'), false)
})

function stalledFetch(t: TestContext) {
  const calls: { url: string; signal: AbortSignal | null | undefined }[] = []
  const answers = new Map<string, () => void>()
  t.mock.method(
    globalThis,
    'fetch',
    (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      calls.push({ url, signal: init?.signal })
      return new Promise<Response>((resolve, reject) => {
        const signal = init?.signal
        signal?.addEventListener('abort', () => reject(signal.reason), {
          once: true,
        })
        answers.set(url, () =>
          resolve(
            Response.json({
              statusCode: 200,
              message: 'ok',
              data: response(
                new URL(url).searchParams.get('q') ?? '',
                'library',
                [[1, 0]],
              ),
            }),
          ),
        )
      })
    },
  )
  return { calls, answers }
}

async function flush() {
  for (let turn = 0; turn < 5; turn += 1)
    await new Promise((resolve) => setImmediate(resolve))
}

test('typing cancels the request for the earlier text, and earlier results stay until the next answer', async (t) => {
  const { calls, answers } = stalledFetch(t)
  const client = new QueryClient({
    defaultOptions: { queries: clientQueryDefaults },
  })
  client.mount()
  t.after(() => {
    client.clear()
    client.unmount()
  })
  const options = (q: string) => ({
    ...resourceSearchOptions(API, { q, libraryScope: 'library' }),
    placeholderData: keepPreviousData,
  })
  const observer = new QueryObserver(client, options('pa'))
  t.after(observer.subscribe(() => undefined))
  await flush()
  assert.equal(calls.length, 1)
  assert.equal(calls[0]?.url, `${API}/api/v1/search?q=pa&libraryScope=library`)
  answers.get(calls[0]?.url ?? '')?.()
  await flush()
  assert.equal(observer.getCurrentResult().data?.query, 'pa')

  observer.setOptions(options('pap'))
  await flush()
  observer.setOptions(options('pape'))
  await flush()
  assert.equal(calls.length, 3)
  // The request for "pap" was left behind and is aborted.
  assert.equal(calls[1]?.signal?.aborted, true)
  assert.equal(calls[2]?.signal?.aborted, false)
  // "pa" stays on screen while "pape" loads.
  const waiting = observer.getCurrentResult()
  assert.equal(waiting.isPlaceholderData, true)
  assert.equal(waiting.data?.query, 'pa')

  answers.get(calls[2]?.url ?? '')?.()
  await flush()
  assert.equal(observer.getCurrentResult().data?.query, 'pape')
  assert.equal(observer.getCurrentResult().isPlaceholderData, false)
})
