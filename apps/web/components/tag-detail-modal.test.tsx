import assert from 'node:assert/strict'
import { mock, test } from 'node:test'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { SearchParamsContext } from 'next/dist/shared/lib/hooks-client-context.shared-runtime'
import { TagDetailSchema } from '@repo/schemas/tags'
import { findCachedRow } from '@/utils/detail-placeholder'
import { tagPlaceholder } from '@/utils/detail-placeholders/tag'
import { DETAIL_REQUEST_TIMEOUT_MS } from '@/utils/detail-request'
import { libraryWriteState } from '@/utils/library-writes'
import TagDetailModal, { TagDetail } from './tag-detail-modal'
import { ConfigContext } from './providers'

const network = mock.method(globalThis, 'fetch', async () => {
  throw new Error('Network forbidden in UI tests')
})

const detail = TagDetailSchema.parse({
  tag: {
    mediaType: 'album',
    id: 'tag-1',
    name: 'Synthetic tag',
    kind: 'genre',
    mediaCount: 4,
    trackCount: 3,
    hidden: true,
    mergedNames: [],
    sources: [],
    sourceCount: 2,
  },
  aliases: [{ id: 'alias-1', name: 'Synthetic alias', kind: 'genre' }],
  provenance: {
    mediaType: 'album',
    page: 1,
    size: 50,
    pageCount: 0,
    totalCount: 0,
    items: [],
  },
})

const nested = TagDetailSchema.parse({
  ...detail,
  tag: {
    ...detail.tag,
    id: 'tag-2',
    name: 'Synthetic parent',
    hidden: false,
    parents: [{ id: 'tag-0', name: 'Synthetic root' }],
  },
  children: [
    { id: 'tag-3', name: 'Synthetic child' },
    { id: 'tag-4', name: 'Synthetic sibling' },
  ],
})

function render(node: React.ReactNode, search = '') {
  const client = new QueryClient()
  client.setQueryData(['tag-detail', 'album', 'tag-1', 1], {
    ...detail.provenance,
    summary: detail,
  })
  client.setQueryData(['tag-detail', 'album', 'tag-2', 1], {
    ...nested.provenance,
    summary: nested,
  })
  try {
    return renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <ConfigContext.Provider
          value={{ appUrl: 'http://localhost', apiBaseUrl: 'http://localhost' }}
        >
          <SearchParamsContext.Provider value={new URLSearchParams(search)}>
            {node}
          </SearchParamsContext.Provider>
        </ConfigContext.Provider>
      </QueryClientProvider>,
    )
  } finally {
    client.clear()
    assert.equal(network.mock.callCount(), 0)
  }
}

test('a tag has the shared header and Overview and Sources tabs', () => {
  const html = render(<TagDetail id="tag-1" mediaType="album" />)
  assert.match(html, /<div class="ds-kicker">Tag<\/div>/)
  assert.match(html, /<h2 class="ds-detail-title">Synthetic Tag<\/h2>/)
  assert.match(html, /<span>4 albums<\/span><span>3 tracks<\/span>/)
  // TTAG-15: the tracks carrying the tag themselves, at the Track location.
  assert.match(
    html,
    /href="\/tracks\?filters=%5B%7B%22field%22%3A%22trackTag%22%2C%22value%22%3A%22Synthetic\+tag%22%7D%5D">Browse tracks with this tag</,
  )
  assert.match(html, /data-status="paused">Hidden</)
  const tabs = [...html.matchAll(/role="tab"[^>]*>([^<]+)</g)].map(
    (match) => match[1],
  )
  assert.deepEqual(tabs, ['Overview', 'Sources'])
  assert.match(html, /Synthetic alias/)
  assert.match(html, /<h3>Manage tag<\/h3>/)
  assert.match(html, />Unhide</)
  assert.match(
    html,
    /href="\/albums\?filters=[^"]+">Browse albums with this tag/,
  )
  const sources = render(
    <TagDetail id="tag-1" mediaType="album" />,
    'tab=sources',
  )
  assert.match(sources, /<h3>Detailed provenance<\/h3>/)
  assert.match(sources, /aria-label="Find tag to merge"/)
})

test('the overview lists parent tags and subtags, each removable, with pickers to add one', () => {
  const html = render(<TagDetail id="tag-2" mediaType="album" />)
  assert.match(html, /2 subtags/)
  assert.match(html, /<h3>Parent tags<\/h3>/)
  assert.match(html, /role="group" aria-label="Parent tags"/)
  assert.match(html, /Synthetic Root/)
  assert.match(html, /aria-label="Remove parent Synthetic Root"/)
  assert.match(html, /aria-label="Find parent tag"/)
  assert.match(html, /<h3>Subtags<\/h3>/)
  assert.match(html, /role="group" aria-label="Subtags"/)
  assert.match(html, /aria-label="Remove subtag Synthetic Child"/)
  assert.match(html, /aria-label="Remove subtag Synthetic Sibling"/)
  assert.match(html, /aria-label="Find subtag"/)
  const plain = render(<TagDetail id="tag-1" mediaType="album" />)
  assert.match(plain, /No parent tags\./)
  assert.match(plain, /No subtags\./)
  assert.doesNotMatch(plain, /\d subtags?</)
})

test('outside the app drawer a tag opens in a drawer frame of its own', () => {
  const html = render(
    <TagDetailModal id="tag-1" mediaType="album" onClose={() => {}} />,
  )
  assert.match(html, /<aside aria-label="Tag details" class="media-inspector"/)
  assert.match(html, /aria-label="Close tag details"/)
  assert.doesNotMatch(html, /<dialog/)
  assert.match(html, /Synthetic Tag/)
})

/** The tag's row in the All tags table, with values that differ from its record. */
const tableRow = {
  ...detail.tag,
  id: 'tag-9',
  name: 'listed tag',
  mediaCount: 6,
  trackCount: 5,
  sourceCount: 4,
  hidden: true,
  childCount: 1,
}
const record = TagDetailSchema.parse({
  ...detail,
  tag: { ...tableRow, name: 'recorded tag', hidden: false },
  children: [{ id: 'tag-10', name: 'Synthetic child' }],
})

/** Later than any write settled so far. */
function fresh() {
  return Math.max(Date.now(), libraryWriteState().settledAt) + 1
}

function tablePage(items: unknown[]) {
  return { items, page: 1, size: 50, pageCount: 1, totalCount: items.length }
}

function seedTable(client: QueryClient, row: unknown = tableRow) {
  client.setQueryData(
    ['tags', 'virtual', 'album', false, 'all', '', 'name', 'asc', 1],
    tablePage([row]),
    { updatedAt: fresh() },
  )
}

function seedHierarchy(client: QueryClient, mediaType: 'album' | 'film') {
  client.setQueryData(
    ['tags', 'hierarchy', mediaType],
    {
      mediaType,
      nodes: [
        {
          id: 'tag-9',
          name: 'node tag',
          hidden: false,
          mediaCount: 3,
          totalCount: 8,
          parentIds: [],
        },
      ],
      unplacedCount: 0,
    },
    { updatedAt: fresh() },
  )
}

function renderView(client: QueryClient) {
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <ConfigContext.Provider
        value={{ appUrl: 'http://localhost', apiBaseUrl: 'http://localhost' }}
      >
        <SearchParamsContext.Provider value={new URLSearchParams()}>
          <TagDetail id="tag-9" mediaType="album" />
        </SearchParamsContext.Provider>
      </ConfigContext.Provider>
    </QueryClientProvider>,
  )
}

/** Management, the hierarchy sections, merged names, More and the tabs act or read on their own. */
const writeControls =
  /<button|role="tab"|More actions|Manage tag|Parent tags|Subtags|Merged names|Browse albums with this tag/

test('a tag row is found in the tags tables and the hierarchy of its own media type', () => {
  const client = new QueryClient()
  seedTable(client)
  const row = findCachedRow(client, tagPlaceholder, 'album:tag-9')
  assert.equal(row?.name, 'listed tag')
  assert.equal(row !== undefined && 'sourceCount' in row && row.sourceCount, 4)
  assert.equal(findCachedRow(client, tagPlaceholder, 'film:tag-9'), undefined)
  assert.equal(findCachedRow(client, tagPlaceholder, 'tag-9'), undefined)

  const film = new QueryClient()
  seedTable(film, { ...tableRow, mediaType: 'film' })
  seedHierarchy(film, 'film')
  assert.equal(findCachedRow(film, tagPlaceholder, 'album:tag-9'), undefined)

  const hierarchy = new QueryClient()
  seedHierarchy(hierarchy, 'album')
  assert.deepEqual(findCachedRow(hierarchy, tagPlaceholder, 'album:tag-9'), {
    id: 'tag-9',
    name: 'node tag',
    hidden: false,
    mediaCount: 3,
    mediaType: 'album',
  })
})

test('a cached table row shows at once while the tag loads, without controls that act', () => {
  const client = new QueryClient()
  seedTable(client)
  const html = renderView(client)
  assert.match(html, /<h2 class="ds-detail-title">Listed Tag<\/h2>/)
  assert.match(html, /<div class="ds-detail-by">Album tag<\/div>/)
  assert.match(
    html,
    /<span>6 albums<\/span><span>5 tracks<\/span><span>4 sources<\/span><span><span[^>]*data-status="paused"[^>]*>Hidden/,
  )
  assert.doesNotMatch(html, /subtag/)
  assert.match(html, /role="status" aria-label="Loading the rest of this tag"/)
  assert.doesNotMatch(html, writeControls)
  assert.equal(
    client.getQueryData(['tag-detail', 'album', 'tag-9', 1]),
    undefined,
  )
  assert.equal(network.mock.callCount(), 0)
})

test('a cached hierarchy node shows its name and media count', () => {
  const client = new QueryClient()
  seedHierarchy(client, 'album')
  const html = renderView(client)
  assert.match(html, /<h2 class="ds-detail-title">Node Tag<\/h2>/)
  assert.match(
    html,
    /<div class="ds-detail-facts"><span>3 albums<\/span><\/div>/,
  )
  assert.match(html, /aria-label="Loading the rest of this tag"/)
  assert.doesNotMatch(html, writeControls)
})

test("the tag's record replaces the row and brings the controls", () => {
  const client = new QueryClient()
  seedTable(client)
  client.setQueryData(['tag-detail', 'album', 'tag-9', 1], {
    ...record.provenance,
    summary: record,
  })
  const html = renderView(client)
  assert.match(html, /<h2 class="ds-detail-title">Recorded Tag<\/h2>/)
  assert.match(html, /<span>1 subtag<\/span>/)
  assert.doesNotMatch(html, /Listed Tag|Hidden|Loading the rest/)
  assert.match(html, /role="tab"/)
  assert.match(html, /<h3>Manage tag<\/h3>/)
})

test('a failed tag request keeps the row with a notice and Retry', async (t) => {
  const client = new QueryClient({
    defaultOptions: { queries: { retryOnMount: false } },
  })
  seedTable(client)
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ statusCode: 500, message: 'Failed' }, { status: 500 }),
  )
  renderView(client)
  const query = client
    .getQueryCache()
    .find({ queryKey: ['tag-detail', 'album', 'tag-9', 1], exact: true })
  assert.ok(query)
  await query.fetch().catch(() => undefined)
  assert.equal(query.state.status, 'error')
  const html = renderView(client)
  assert.match(html, /<h2 class="ds-detail-title">Listed Tag<\/h2>/)
  assert.match(html, /Could not load the rest of this tag\./)
  assert.match(html, />Retry<\/button>/)
  assert.doesNotMatch(html, /aria-label="Loading|Could not load this tag/)
})

test('without a local row the tag loading and error states are unchanged', async () => {
  const pending = renderView(new QueryClient())
  assert.match(pending, /role="status" aria-label="Loading tag"/)
  assert.doesNotMatch(pending, /Loading the rest/)
  const client = new QueryClient({
    defaultOptions: { queries: { retryOnMount: false } },
  })
  await client
    .prefetchQuery({
      queryKey: ['tag-detail', 'album', 'tag-9', 1],
      queryFn: () => Promise.reject(new Error('Request failed')),
      retry: false,
    })
    .catch(() => undefined)
  const failed = renderView(client)
  assert.match(failed, /Could not load this tag/)
  assert.doesNotMatch(failed, /Could not load the rest/)
})

test('a page that never answers ends after the time limit, with the row or in the error state', async (t) => {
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
    if (cached) seedTable(client)
    renderView(client)
    const query = client
      .getQueryCache()
      .find({ queryKey: ['tag-detail', 'album', 'tag-9', 1], exact: true })
    assert.ok(query)
    void query.fetch().catch(() => undefined)
    for (let turn = 0; turn < 5; turn += 1)
      await new Promise((resolve) => setImmediate(resolve))
    t.mock.timers.tick(DETAIL_REQUEST_TIMEOUT_MS)
    for (let turn = 0; turn < 5; turn += 1)
      await new Promise((resolve) => setImmediate(resolve))
    assert.equal(query.state.error?.name, 'TimeoutError')
    assert.equal(query.options.networkMode, 'always')
    assert.equal(Reflect.get(query.options, 'refetchOnReconnect'), true)
    const html = renderView(client)
    if (cached) {
      assert.match(html, /<h2 class="ds-detail-title">Listed Tag<\/h2>/)
      assert.match(html, /Could not load the rest of this tag\./)
      assert.match(html, />Retry<\/button>/)
    } else assert.match(html, /Could not load this tag/)
    assert.doesNotMatch(html, /aria-label="Loading/)
  }
})
