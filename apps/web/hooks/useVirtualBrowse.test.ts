import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  QueryClient,
  QueryClientProvider,
  skipToken,
} from '@tanstack/react-query'
import { useInLibraryBrowseCount, useVirtualBrowse } from './useVirtualBrowse'
import { useCountedVirtualTable } from './useVirtualTable'

type InLibraryCount = ReturnType<typeof useInLibraryBrowseCount>

function inLibraryCount(
  client: QueryClient,
  view: Record<string, string>,
  total = 128,
) {
  let result: InLibraryCount | undefined
  function Probe() {
    result = useInLibraryBrowseCount({
      apiBaseUrl: 'http://localhost:4001',
      collection: 'tracks',
      params: new URLSearchParams({ q: 'rain', ...view }),
      enabled: true,
      total,
    })
    return null
  }
  renderToStaticMarkup(
    createElement(QueryClientProvider, { client }, createElement(Probe)),
  )
  assert.ok(result)
  return result
}

const countQueries = (client: QueryClient) =>
  client
    .getQueryCache()
    .getAll()
    .filter(({ queryKey }) => queryKey[1] === 'browse-count')

test('the In library count of a whole-result selection is the view’s own count at that scope', () => {
  const client = new QueryClient()
  assert.deepEqual(inLibraryCount(client, {}), {
    total: 128,
    outside: false,
    error: null,
  })
  // No request is made for it.
  assert.ok(
    countQueries(client).every((query) => query.options.queryFn === skipToken),
  )
})

test('at the All scope the Browse count is read at the In library scope', () => {
  const client = new QueryClient()
  client.setQueryData(
    ['tracks', 'browse-count', 'libraryScope=library&q=rain'],
    {
      totalCount: 77,
    },
  )
  assert.deepEqual(inLibraryCount(client, { libraryScope: 'all' }), {
    total: 77,
    outside: false,
    error: null,
  })
  const [query] = countQueries(client)
  assert.notEqual(query?.options.queryFn, skipToken)
})

test('at the Outside scope nothing can be added and no count is requested', () => {
  const client = new QueryClient()
  assert.deepEqual(inLibraryCount(client, { libraryScope: 'outside' }), {
    total: 0,
    outside: true,
    error: null,
  })
  assert.ok(
    countQueries(client).every((query) => query.options.queryFn === skipToken),
  )
})

test('a failed count gives its request’s message', () => {
  // The failure stands until it is retried, as after a failed request.
  const client = new QueryClient({
    defaultOptions: { queries: { retryOnMount: false } },
  })
  const query = client.getQueryCache().build(client, {
    queryKey: ['tracks', 'browse-count', 'libraryScope=library&q=rain'],
  })
  query.setState({
    status: 'error',
    error: new Error('Count timed out'),
    fetchStatus: 'idle',
  })
  assert.deepEqual(inLibraryCount(client, { libraryScope: 'all' }), {
    total: undefined,
    outside: false,
    error: 'Count timed out',
  })
})

function queriesAfterRender(use: () => void) {
  const client = new QueryClient()
  function Probe() {
    use()
    return null
  }
  renderToStaticMarkup(
    createElement(QueryClientProvider, { client }, createElement(Probe)),
  )
  return client
    .getQueryCache()
    .getAll()
    .map(({ queryKey, options }) => ({
      kind: queryKey[1],
      networkMode: options.networkMode,
    }))
}

const neverLoads = () => new Promise<never>(() => undefined)

test('a deferred directory count runs only when its first page needs an exact extent', () => {
  type Page = { items: string[]; hasMore: boolean; totalCount?: number }
  function counted(firstPage?: Page) {
    const client = new QueryClient()
    if (firstPage) client.setQueryData(['collections', 'browse', 1], firstPage)
    function Probe() {
      useCountedVirtualTable<Page>({
        queryKey: ['collections', 'browse'],
        countKey: ['collections', 'browse-count'],
        loadPage: neverLoads,
        loadCount: neverLoads,
        deferCount: true,
      })
      return null
    }
    renderToStaticMarkup(
      createElement(QueryClientProvider, { client }, createElement(Probe)),
    )
    const options = client
      .getQueryCache()
      .find({ queryKey: ['collections', 'browse-count'] })?.options
    assert.ok(options && 'enabled' in options)
    return options.enabled
  }
  assert.equal(counted(), false)
  assert.equal(counted({ items: [], hasMore: false, totalCount: 0 }), false)
  assert.equal(counted({ items: ['one'], hasMore: true, totalCount: 2 }), false)
  assert.equal(counted({ items: ['one'], hasMore: true }), true)
})

test('Browse rows and their count are requested under the Browse network rules', () => {
  const queries = queriesAfterRender(() =>
    useVirtualBrowse({
      apiBaseUrl: 'http://localhost:4001',
      collection: 'tracks',
      identity: 'view',
      params: new URLSearchParams(),
      enabled: true,
      columns: 1,
      rowHeight: 40,
      scrollTop: 0,
      viewportHeight: 400,
      headerHeight: 0,
    }),
  )
  assert.deepEqual(queries, [
    { kind: 'browse', networkMode: 'always' },
    { kind: 'browse-count', networkMode: 'always' },
  ])
})

test('a counted table’s rows and count are requested under the Browse network rules', () => {
  const queries = queriesAfterRender(() =>
    useCountedVirtualTable({
      queryKey: ['playlists', 'browse'],
      countKey: ['playlists', 'browse-count'],
      loadCount: neverLoads,
      loadPage: neverLoads,
      rowHeight: 40,
    }),
  )
  assert.deepEqual(queries, [
    { kind: 'browse-count', networkMode: 'always' },
    { kind: 'browse', networkMode: 'always' },
  ])
})

test('a polled counted table’s rows keep the default network mode, so its polls pause offline', () => {
  const queries = queriesAfterRender(() =>
    useCountedVirtualTable({
      queryKey: ['artists', 'browse'],
      countKey: ['artists', 'browse-count'],
      loadCount: neverLoads,
      loadPage: neverLoads,
      rowHeight: 40,
      refetchInterval: 3000,
    }),
  )
  assert.deepEqual(queries, [
    { kind: 'browse-count', networkMode: 'always' },
    { kind: 'browse', networkMode: undefined },
  ])
})
