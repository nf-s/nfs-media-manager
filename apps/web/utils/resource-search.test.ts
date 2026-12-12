import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import {
  keepPreviousData,
  QueryClient,
  QueryObserver,
} from '@tanstack/react-query'
import {
  ProviderSearchResponseSchema,
  ProviderSearchResultSchema,
  type ProviderSearchResponse,
} from '@repo/schemas/provider-search'
import {
  ResourceSearchResponseSchema,
  ResourceSearchResultSchema,
  type ResourceSearchResult,
} from '@repo/schemas/resource-search'
import { clientQueryDefaults } from './query-cache'
import {
  forgetRecentlyOpened,
  moveSearchHighlight,
  playableSearchProviders,
  providerResultParts,
  providerSearchCounts,
  providerSearchDelayMs,
  providerSearchOptions,
  providerSearchView,
  readRecentlyOpened,
  readSearchPageState,
  recentLimit,
  rememberOpened,
  resourceSearchOptions,
  searchEnterAction,
  searchOutsideTotal,
  searchPageHref,
  searchResponseTotal,
  searchResultArtwork,
  searchResultCatalogKind,
  searchResultDestination,
  searchResultLine,
  searchStatusText,
  settleProviderText,
  subscribeRecentlyOpened,
  type PlayableSearchProviderEntry,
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
    { q: 'paper ', libraryScope: 'all', providers: [], kind: 'album' },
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
    { q: '', libraryScope: 'library', providers: [], kind: null },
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

test('the providers searched as well are read from the URL, known and once each', () => {
  const read = (providers: string) =>
    readSearchPageState(new URLSearchParams({ q: 'paper', providers }))
      .providers
  assert.deepEqual(read('spotify'), ['spotify'])
  assert.deepEqual(read('tidal,spotify,spotify,'), ['spotify'])
  assert.deepEqual(read('Spotify'), [])
  assert.deepEqual(
    readSearchPageState(new URLSearchParams({ q: 'paper' })).providers,
    [],
  )
  const open = new URLSearchParams({
    q: 'paper',
    libraryScope: 'all',
    kind: 'album',
  })
  // The toggle keeps the text, the scope and the open group.
  assert.equal(
    searchPageHref(open, { providers: ['spotify', 'spotify'] }),
    '/search?q=paper&libraryScope=all&kind=album&providers=spotify',
  )
  assert.equal(
    searchPageHref(
      new URLSearchParams({ q: 'paper', providers: 'spotify', kind: 'album' }),
      { providers: [] },
    ),
    '/search?q=paper&kind=album',
  )
  // Typing leaves the providers as they are.
  assert.equal(
    searchPageHref(new URLSearchParams({ q: 'pa', providers: 'spotify' }), {
      q: 'pap',
      kind: null,
    }),
    '/search?q=pap&providers=spotify',
  )
  assert.deepEqual(playableSearchProviders, [
    { id: 'spotify', name: 'Spotify' },
  ])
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
  const episode = {
    ...base,
    kind: 'subscription',
    type: 'spotify',
    id: 'episode-1',
    title: 'Episode one',
    creators: [{ id: 'channel-1', name: 'Slow Hours' }],
    publishedAt: '2024-03-01T00:00:00.000Z',
  }
  assert.equal(
    searchResultLine(
      ResourceSearchResultSchema.parse({
        ...episode,
        publishedPrecision: 'month',
      }),
    ),
    'Slow Hours · Mar 2024',
  )
  assert.equal(
    searchResultLine(
      ResourceSearchResultSchema.parse({
        ...episode,
        publishedPrecision: 'year',
      }),
    ),
    'Slow Hours · 2024',
  )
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
  assert.equal(
    searchStatusText(12, 3, [{ name: 'Spotify', count: 5 }]),
    '12 results · 3 outside library · 5 on Spotify',
  )
  assert.equal(
    searchStatusText(0, 0, [{ name: 'Spotify', count: 1 }]),
    '0 results · 1 on Spotify',
  )
  assert.equal(
    searchStatusText(4, 0, [{ name: 'Spotify', count: 0 }]),
    '4 results',
  )
  assert.equal(searchStatusText(null, 0, [{ name: 'Spotify', count: 5 }]), '')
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

/* A provider searched as well (SEARCH-26 to 31) */

const spotifyId = (n: number) =>
  `${'b'.repeat(20)}${String(n).padStart(2, '0')}`
function onSpotify(n: number, kind: string, extra: object = {}) {
  return ProviderSearchResultSchema.parse({
    kind,
    id: spotifyId(n),
    title: `Paper ${n}`,
    url: `https://open.spotify.com/${kind}/${spotifyId(n)}`,
    artworkUrl: null,
    ...extra,
  })
}
function spotifyAnswer(
  query: string,
  count = 1,
  o: Partial<ProviderSearchResponse> = {},
) {
  return ProviderSearchResponseSchema.parse({
    provider: 'spotify',
    query,
    status: 'ok',
    retryAt: null,
    cached: false,
    results: Array.from({ length: count }, (_, index) =>
      onSpotify(index, 'artist'),
    ),
    ...o,
  })
}

test("a Spotify row's line names its kind, then what its kind shows", () => {
  const providerResultLine = (result: ReturnType<typeof onSpotify>) =>
    providerResultParts(result)
      .map((part) => (typeof part === 'string' ? part : part.name))
      .join('')
  assert.equal(
    providerResultLine(
      onSpotify(1, 'album', {
        artists: ['Juno Halvorsen', 'Odo Brecht'],
        releaseDate: '2022-03',
        trackCount: 11,
      }),
    ),
    'Album · Juno Halvorsen, Odo Brecht · 2022',
  )
  assert.equal(
    providerResultLine(
      onSpotify(1, 'album', {
        artists: [],
        releaseDate: null,
        trackCount: null,
      }),
    ),
    'Album',
  )
  assert.equal(
    providerResultLine(
      onSpotify(2, 'track', {
        artists: ['Tamsin Rook'],
        albumId: null,
        albumName: 'Lowland Hours',
      }),
    ),
    'Track · Tamsin Rook · Lowland Hours',
  )
  assert.equal(
    providerResultLine(
      onSpotify(2, 'track', { artists: [], albumId: null, albumName: null }),
    ),
    'Track',
  )
  assert.equal(providerResultLine(onSpotify(3, 'artist')), 'Artist')
  assert.equal(
    providerResultLine(onSpotify(4, 'playlist', { trackCount: 1 })),
    'Playlist · 1 track',
  )
  assert.equal(
    providerResultLine(onSpotify(4, 'playlist', { trackCount: null })),
    'Playlist',
  )
})

const spotify: PlayableSearchProviderEntry = { id: 'spotify', name: 'Spotify' }

test('separate artist credits keep their Spotify IDs when their names match', () => {
  const sameName = 'Paper Orchard'
  const credits = [spotifyId(6), spotifyId(7)].map((id) => ({
    name: sameName,
    id,
  }))
  const parts = providerResultParts(
    onSpotify(2, 'track', {
      artists: [sameName],
      artistCredits: credits,
      albumId: null,
      albumName: null,
    }),
  )
  assert.deepEqual(
    parts.filter((part) => typeof part !== 'string'),
    credits.map(({ name, id }) => ({ kind: 'artist', name, spotifyId: id })),
  )
})

test('a provider section shows six rows, every row with Show all, and is busy until the current answer', () => {
  const view = (o: Partial<Parameters<typeof providerSearchView>[0]> = {}) =>
    providerSearchView({
      provider: spotify,
      text: 'paper',
      settled: 'paper',
      query: {
        data: spotifyAnswer('paper', 9),
        isPlaceholderData: false,
        isError: false,
      },
      expanded: false,
      ...o,
    })
  const answered = view()
  assert.equal(answered.rows.length, 6)
  assert.equal(answered.current, true)
  assert.equal(answered.busy, false)
  assert.equal(view({ expanded: true }).rows.length, 9)
  assert.deepEqual(providerSearchCounts([answered]), [
    { name: 'Spotify', count: 9 },
  ])
  // Typing has not paused yet: the earlier answer stays, busy.
  const typing = view({ text: 'paper m' })
  assert.equal(typing.rows.length, 6)
  assert.equal(typing.busy, true)
  assert.deepEqual(providerSearchCounts([typing]), [])
  const loading = view({
    query: {
      data: spotifyAnswer('pape', 2),
      isPlaceholderData: true,
      isError: false,
    },
  })
  assert.equal(loading.busy, true)
  assert.equal(loading.rows.length, 2)
  assert.deepEqual(providerSearchCounts([loading]), [])
  const first = view({
    query: { data: undefined, isPlaceholderData: false, isError: false },
  })
  assert.equal(first.busy, true)
  assert.deepEqual(first.rows, [])
  const short = view({ text: 'p', settled: 'p' })
  assert.equal(short.short, true)
  assert.equal(short.busy, false)
  assert.deepEqual(short.rows, [])
  const failed = view({
    query: { data: undefined, isPlaceholderData: false, isError: true },
  })
  assert.equal(failed.failed, true)
  assert.equal(failed.busy, false)
  const offline = view({
    query: {
      data: spotifyAnswer('paper', 0, { status: 'not-connected' }),
      isPlaceholderData: false,
      isError: false,
    },
  })
  assert.deepEqual(offline.rows, [])
  assert.deepEqual(providerSearchCounts([offline]), [])
  // The keyboard list runs through the library rows, then these, and wraps.
  const rows = 6 + answered.rows.length
  assert.equal(moveSearchHighlight(5, rows, 'ArrowDown'), 6)
  assert.equal(moveSearchHighlight(11, rows, 'ArrowDown'), 0)
  assert.equal(moveSearchHighlight(0, rows, 'ArrowUp'), 11)
})

test('the provider is asked once typing has paused, and at once for settled text', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let settled = 'pa'
  const settle = (text: string) => {
    settled = text
  }
  assert.equal(settleProviderText('pa', settled, settle), undefined)
  let cancel = settleProviderText('pap', settled, settle)
  t.mock.timers.tick(200)
  cancel?.()
  cancel = settleProviderText('pape', settled, settle)
  t.mock.timers.tick(providerSearchDelayMs - 1)
  assert.equal(settled, 'pa')
  t.mock.timers.tick(1)
  assert.equal(settled, 'pape')
  // Back to the settled text before the pause ends: nothing changes.
  cancel = settleProviderText('paper', settled, settle)
  t.mock.timers.tick(100)
  cancel?.()
  assert.equal(settleProviderText('pape', settled, settle), undefined)
  t.mock.timers.tick(providerSearchDelayMs)
  assert.equal(settled, 'pape')
  assert.equal(providerSearchDelayMs, 350)
})

function stalledProviderFetch(t: TestContext) {
  const calls: {
    url: string
    method: string | undefined
    body: unknown
    signal: AbortSignal | null | undefined
  }[] = []
  const answers: (() => void)[] = []
  t.mock.method(
    globalThis,
    'fetch',
    (input: RequestInfo | URL, init?: RequestInit) => {
      const body: unknown = JSON.parse(String(init?.body))
      calls.push({
        url: String(input),
        method: init?.method,
        body,
        signal: init?.signal,
      })
      const q =
        body !== null && typeof body === 'object' && 'q' in body
          ? String(body.q)
          : ''
      return new Promise<Response>((resolve, reject) => {
        const signal = init?.signal
        signal?.addEventListener('abort', () => reject(signal.reason), {
          once: true,
        })
        answers.push(() =>
          resolve(
            Response.json({
              statusCode: 200,
              message: 'ok',
              data: spotifyAnswer(q),
            }),
          ),
        )
      })
    },
  )
  return { calls, answers }
}

test('nothing is sent to the provider while its toggle is off or the text is short', async (t) => {
  const { calls, answers } = stalledProviderFetch(t)
  const client = new QueryClient({
    defaultOptions: { queries: clientQueryDefaults },
  })
  client.mount()
  t.after(() => {
    client.clear()
    client.unmount()
  })
  const options = (q: string, on: boolean) => ({
    ...providerSearchOptions(
      API,
      { provider: 'spotify', q, libraryScope: 'library' },
      on,
    ),
    placeholderData: keepPreviousData,
  })
  const observer = new QueryObserver(client, options('paper', false))
  t.after(observer.subscribe(() => undefined))
  await flush()
  observer.setOptions(options('papers', false))
  await flush()
  assert.equal(calls.length, 0)
  observer.setOptions(options('p', true))
  await flush()
  assert.equal(calls.length, 0)
  // Switched on with the text settled: asked at once.
  observer.setOptions(options('papers', true))
  await flush()
  assert.equal(calls.length, 1)
  assert.equal(calls[0]?.url, `${API}/api/v1/search/provider`)
  assert.equal(calls[0]?.method, 'POST')
  assert.deepEqual(calls[0]?.body, {
    provider: 'spotify',
    q: 'papers',
    libraryScope: 'library',
  })
  answers[0]?.()
  await flush()
  assert.equal(observer.getCurrentResult().data?.query, 'papers')
})

test('a provider request for earlier text is cancelled, and its answer stays until the next one', async (t) => {
  const { calls, answers } = stalledProviderFetch(t)
  const client = new QueryClient({
    defaultOptions: { queries: clientQueryDefaults },
  })
  client.mount()
  t.after(() => {
    client.clear()
    client.unmount()
  })
  const options = (q: string) => ({
    ...providerSearchOptions(
      API,
      { provider: 'spotify', q, libraryScope: 'all' },
      true,
    ),
    placeholderData: keepPreviousData,
  })
  const observer = new QueryObserver(client, options('pa'))
  t.after(observer.subscribe(() => undefined))
  await flush()
  answers[0]?.()
  await flush()
  assert.equal(observer.getCurrentResult().data?.query, 'pa')
  observer.setOptions(options('pap'))
  await flush()
  observer.setOptions(options('pape'))
  await flush()
  assert.equal(calls.length, 3)
  assert.equal(calls[1]?.signal?.aborted, true)
  assert.equal(calls[2]?.signal?.aborted, false)
  const waiting = observer.getCurrentResult()
  assert.equal(waiting.isPlaceholderData, true)
  assert.equal(waiting.data?.query, 'pa')
  answers[2]?.()
  await flush()
  assert.equal(observer.getCurrentResult().data?.query, 'pape')
})

test('a failed provider search is not retried on its own', async (t) => {
  const calls = t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ statusCode: 502, message: 'Bad gateway' }, { status: 502 }),
  )
  const client = new QueryClient({
    defaultOptions: { queries: clientQueryDefaults },
  })
  client.mount()
  t.after(() => {
    client.clear()
    client.unmount()
  })
  const observer = new QueryObserver(
    client,
    providerSearchOptions(
      API,
      { provider: 'spotify', q: 'paper', libraryScope: 'library' },
      true,
    ),
  )
  t.after(observer.subscribe(() => undefined))
  await flush()
  await flush()
  assert.equal(observer.getCurrentResult().isError, true)
  assert.equal(calls.mock.callCount(), 1)
})

test('an answer other than results is asked again when the toggle is switched on again; results are kept', async (t) => {
  const past = '2026-11-29T14:20:00.000Z'
  const cases = [
    { answer: { status: 'cooldown' as const, retryAt: past }, calls: 2 },
    { answer: { status: 'not-connected' as const }, calls: 2 },
    { answer: { status: 'market-required' as const }, calls: 2 },
    { answer: {}, calls: 1 },
  ]
  for (const { answer, calls: expected } of cases) {
    const calls = t.mock.method(globalThis, 'fetch', async () =>
      Response.json({
        statusCode: 200,
        message: 'ok',
        data: spotifyAnswer('paper', 0, answer),
      }),
    )
    const client = new QueryClient({
      defaultOptions: { queries: clientQueryDefaults },
    })
    client.mount()
    const options = (on: boolean) =>
      providerSearchOptions(
        API,
        { provider: 'spotify', q: 'paper', libraryScope: 'library' },
        on,
      )
    const observer = new QueryObserver(client, options(true))
    const unsubscribe = observer.subscribe(() => undefined)
    await flush()
    observer.setOptions(options(false))
    await flush()
    observer.setOptions(options(true))
    await flush()
    unsubscribe()
    client.clear()
    client.unmount()
    assert.equal(calls.mock.callCount(), expected, answer.status ?? 'ok')
    calls.mock.restore()
  }
})

test('Enter opens the highlighted row; Alt+Enter opens a library row in a background tab', () => {
  const enter = (
    workspaceTabGesture: boolean,
    otherModifier: boolean,
    opensNewBrowserTab: boolean,
  ) =>
    searchEnterAction({
      workspaceTabGesture,
      otherModifier,
      opensNewBrowserTab,
    })
  // Library row: Enter, then Alt+Enter (Alt counts as a modifier too).
  assert.equal(enter(false, false, false), 'click')
  assert.equal(enter(true, true, false), 'background-tab')
  // Spotify row: a new browser tab either way, never the background-tab path.
  assert.equal(enter(false, false, true), 'click')
  assert.equal(enter(true, true, true), 'click')
  // Enter with another modifier is left alone.
  assert.equal(enter(false, true, false), 'ignore')
  assert.equal(enter(false, true, true), 'ignore')
})
