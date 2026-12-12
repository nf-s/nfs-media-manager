import assert from 'node:assert/strict'
import { test } from 'node:test'
import type {
  BrowseSelectionMatchRequest,
  BrowseSelectionRequest,
} from '@repo/schemas/browse-selection'
import {
  carriedSelection,
  carrySelection,
  composeSharedBrowse,
  forgetCarriedSelections,
  rememberBrowseQuery,
  resolveCarriedSelection,
  sharedBrowseIdentity,
  sharedBrowseLibrary,
  sharedBrowseQuery,
  type CarriedSelection,
} from './shared-browse'

const sharedKeys = {
  q: 'night',
  filters: '[{"field":"genre","value":"Jazz"}]',
  ranges: '[{"field":"year","min":1990}]',
  libraryScope: 'library',
  eligibleOnly: 'true',
  includeArchived: 'true',
  editions: 'true',
  tagLevels: 'album',
  listening: '{"period":"year"}',
  listeningSort: '{"period":"year"}',
  limitResults: '50',
  creatorId: 'creator-1',
  creatorRole: 'artist',
  smartPlaylist: 'view-1',
  ratings: '{"ranges":[{"dimension":"score","min":80}]}',
  'ratingRange.score': 'Score 80–100',
  tagPanel: '1',
  tagPanelWide: '1',
  tagSort: 'count',
  tagDir: 'asc',
}
const pageKeys = {
  sortBy: 'score',
  direction: 'asc',
  view: 'table',
  density: 'roomy',
  columns: 'title,score',
  columnOrder: 'score,title',
  overlays: 'ratings',
  report: 'sources',
  ratingX: 'critics',
  ratingY: 'users',
  page: '3',
  size: '100',
}

test('the shared query is every Browse setting except layout, columns, sort and the Ratings view', () => {
  const search = new URLSearchParams({ ...sharedKeys, ...pageKeys })
  assert.deepEqual(Object.fromEntries(sharedBrowseQuery(search)), sharedKeys)
})

test('Browse and Ratings of Albums and Films share a query; other pages do not', () => {
  for (const path of ['/albums', 'albums', '/albums/ratings', 'albums/ratings'])
    assert.equal(sharedBrowseLibrary(path), 'albums')
  for (const path of ['/films', 'films', '/films/ratings', 'films/ratings'])
    assert.equal(sharedBrowseLibrary(path), 'films')
  for (const path of [
    '/albums/123',
    '/albums/changes',
    '/films/matches',
    '/tracks',
    'tracks',
    '/artists',
    '/playlists',
    '/subscriptions',
    '/',
  ])
    assert.equal(sharedBrowseLibrary(path), null)
})

test('a page restores its own layout, columns and sort with the shared query, in both directions', () => {
  const ratings = 'view=table&sortBy=score&report=sources&q=old&tagPanel=1'
  const browse = 'view=grid&sortBy=title&direction=asc&density=roomy&q=old'
  const shared = 'q=new&filters=%5B%5D&tagPanelWide=1'
  assert.equal(
    composeSharedBrowse(ratings, shared),
    'view=table&sortBy=score&report=sources&q=new&filters=%5B%5D&tagPanelWide=1',
  )
  assert.equal(
    composeSharedBrowse(browse, shared),
    'view=grid&sortBy=title&direction=asc&density=roomy&q=new&filters=%5B%5D&tagPanelWide=1',
  )
  // A page never visited opens with the shared query and its defaults.
  assert.equal(composeSharedBrowse(null, shared), shared)
})

test('with no shared query remembered yet, the page keeps what it remembered', () => {
  const page = 'view=table&q=old&filters=%5B%5D'
  assert.equal(composeSharedBrowse(page, null), page)
  assert.equal(composeSharedBrowse(null, null), null)
})

test('an empty shared query means no query, not the page’s old one', () => {
  assert.equal(
    composeSharedBrowse('view=table&q=old&tagPanel=1', ''),
    'view=table',
  )
  assert.equal(composeSharedBrowse(null, ''), '')
})

test('a tab remembers the latest library query without changing either page’s settings', () => {
  const settings = {
    albums: 'q=old&sortBy=dateAdded',
    'albums/ratings': 'q=old&sortBy=score&report=sources',
    'browse-query:films': 'q=films',
  }
  const query = 'q=recent&sortBy=title&tagPanel=true'
  const fromBrowse = rememberBrowseQuery(settings, 'albums', query)
  assert.deepEqual(fromBrowse, {
    ...settings,
    albums: query,
    'browse-query:albums': 'q=recent&tagPanel=true',
  })
  const fromRatings = rememberBrowseQuery(
    fromBrowse,
    'albums/ratings',
    'q=old&sortBy=score&report=sources',
  )
  assert.equal(fromRatings['browse-query:albums'], 'q=old')
  assert.equal(
    composeSharedBrowse(
      fromRatings.albums ?? null,
      fromRatings['browse-query:albums'] ?? null,
    ),
    'sortBy=title&q=old',
  )
  assert.equal(rememberBrowseQuery(fromBrowse, 'albums', query), fromBrowse)
  assert.deepEqual(rememberBrowseQuery({}, 'tracks', 'q=tracks'), {
    tracks: 'q=tracks',
  })
  assert.deepEqual(rememberBrowseQuery({}, 'films', ''), {
    films: '',
    'browse-query:films': '',
  })
})

test('the shared query compares equal whatever the order and the page settings', () => {
  assert.equal(
    sharedBrowseIdentity(
      '/albums',
      new URLSearchParams('q=x&view=grid&filters=%5B%5D&sortBy=title'),
    ),
    sharedBrowseIdentity(
      'albums/ratings',
      new URLSearchParams('report=compare&filters=%5B%5D&inspect=%5B%5D&q=x'),
    ),
  )
  assert.notEqual(
    sharedBrowseIdentity('/albums', new URLSearchParams('q=x')),
    sharedBrowseIdentity('/albums', new URLSearchParams('q=x&tagPanel=1')),
  )
})

function selection(
  patch: Partial<Omit<CarriedSelection, 'page'>> = {},
): Omit<CarriedSelection, 'page'> {
  return {
    identity: 'browse-query-and-order',
    shared: 'q=x',
    request: { table: 'albums', query: { q: 'x', sortBy: 'title' } },
    ranges: [],
    children: [],
    witnesses: new Map(),
    knownIds: new Map(),
    matching: false,
    ...patch,
  }
}

test('a selection carries to the other page of its library in the same tab', () => {
  carrySelection('one', 'albums', selection({ children: ['a'] }))
  assert.equal(carriedSelection('one', 'albums'), null)
  assert.deepEqual(carriedSelection('one', '/albums/ratings')?.children, ['a'])
  assert.equal(carriedSelection('one', 'albums/ratings')?.page, 'albums')
  assert.equal(carriedSelection('other', 'albums/ratings'), null)
  assert.equal(carriedSelection('one', 'films/ratings'), null)
  assert.equal(carriedSelection('one', 'tracks'), null)
  // The other page's own selection replaces it, and goes back the other way.
  carrySelection('one', '/albums/ratings', selection({ ranges: [[0, 1]] }))
  assert.equal(carriedSelection('one', 'albums/ratings'), null)
  assert.deepEqual(carriedSelection('one', 'albums')?.ranges, [[0, 1]])
  // A cleared selection is not brought back.
  carrySelection('one', 'albums/ratings', selection())
  assert.equal(carriedSelection('one', 'albums'), null)
  assert.equal(carriedSelection('one', 'albums/ratings'), null)
  // Pages outside Browse and Ratings keep nothing.
  carrySelection('one', 'tracks', selection({ children: ['t'] }))
  assert.equal(carriedSelection('one', 'tracks'), null)
})

test('a workspace switch can restore its own page and closing it forgets both libraries', () => {
  carrySelection('closed', 'albums', selection({ children: ['a'] }))
  carrySelection('closed', 'films/ratings', selection({ children: ['f'] }))
  carrySelection('open', 'albums', selection({ children: ['other'] }))
  assert.deepEqual(carriedSelection('closed', 'albums', true)?.children, ['a'])
  assert.deepEqual(
    carriedSelection('closed', 'films/ratings', true)?.children,
    ['f'],
  )
  forgetCarriedSelections('closed')
  assert.equal(carriedSelection('closed', 'albums/ratings'), null)
  assert.equal(carriedSelection('closed', 'films'), null)
  assert.deepEqual(carriedSelection('open', 'albums/ratings')?.children, [
    'other',
  ])
  forgetCarriedSelections('open')
})

/** The other page's results, in its own order and with its own cut. */
const ratingsPage: {
  request: Pick<BrowseSelectionMatchRequest, 'table' | 'query'>
  total: number
} = {
  request: {
    table: 'albums',
    query: { q: 'x', sortBy: 'score', ratings: '{"scoredOnly":true}' },
  },
  total: 3,
}

test('a carried selection keeps only the items among the results of the page it arrives on', async () => {
  const requests: BrowseSelectionRequest[] = []
  const matches: BrowseSelectionMatchRequest[] = []
  const read = async (request: BrowseSelectionRequest) => {
    requests.push(request)
    // Made on Browse; on Ratings only a, e and y have a score.
    return ['a', 'b', 'c', 'e']
  }
  const match = async (request: BrowseSelectionMatchRequest) => {
    matches.push(request)
    return request.ids.filter((id) => ['e', 'y', 'a'].includes(id))
  }
  const carried = {
    ...selection({
      ranges: [
        [0, 2],
        [4, 4],
      ],
      children: ['c', 'z'],
      witnesses: new Map([[4, { index: 4, id: 'e' }]]),
      knownIds: new Map([[1, 'b']]),
    }),
    page: 'albums',
  }
  assert.deepEqual(
    await resolveCarriedSelection(carried, ratingsPage, read, match),
    ['a', 'e'],
  )
  // The selection is read under its own request, the results under the page's.
  assert.deepEqual(requests, [
    {
      table: 'albums',
      query: { q: 'x', sortBy: 'title' },
      ranges: [
        [0, 2],
        [4, 4],
      ],
      witnesses: [{ position: 4, id: 'e' }],
    },
  ])
  assert.deepEqual(matches, [
    { ...ratingsPage.request, ids: ['a', 'b', 'c', 'e', 'z'] },
  ])
  // Loose IDs need no read of their own, only the page's results.
  assert.deepEqual(
    await resolveCarriedSelection(
      { ...selection({ children: ['a', 'b', 'y'] }), page: 'albums' },
      ratingsPage,
      read,
      match,
    ),
    ['a', 'y'],
  )
  assert.equal(requests.length, 1)
  assert.deepEqual(matches[1]?.ids, ['a', 'b', 'y'])
  // Browse lists every scored item too, so Ratings to Browse keeps all.
  assert.deepEqual(
    await resolveCarriedSelection(
      {
        ...selection({ ranges: [[0, 2]], request: ratingsPage.request }),
        page: 'albums/ratings',
      },
      {
        request: { table: 'albums', query: { q: 'x', sortBy: 'title' } },
        total: 5,
      },
      async () => ['e', 'y', 'a'],
      async ({ ids }) =>
        ids.filter((id) => ['a', 'b', 'c', 'e', 'y'].includes(id)),
    ),
    ['e', 'y', 'a'],
  )
})

test('a carried selection that cannot be read as chosen does not carry', async () => {
  const carried = {
    ...selection({ ranges: [[0, 1]], knownIds: new Map([[1, 'b']]) }),
    page: 'films',
  }
  const shown = { request: carried.request, total: 2 }
  const noMatchRead = async () =>
    assert.fail('The source selection could not be read')
  // The results changed since the rows were read.
  assert.equal(
    await resolveCarriedSelection(
      carried,
      shown,
      async () => ['a', 'other'],
      noMatchRead,
    ),
    null,
  )
  assert.equal(
    await resolveCarriedSelection(
      carried,
      shown,
      async () => ['a'],
      noMatchRead,
    ),
    null,
  )
  // A selected ID that disappeared from the arriving results is dropped.
  assert.deepEqual(
    await resolveCarriedSelection(
      { ...carried, ranges: [], children: ['a'] },
      { ...shown, total: 3 },
      async () => assert.fail('There are no selected positions to read'),
      async () => [],
    ),
    [],
  )
  // An individual selection above the resolve limit is never requested.
  let requested = false
  const refuse = async () => {
    requested = true
    return []
  }
  assert.equal(
    await resolveCarriedSelection(
      { ...carried, ranges: [[0, 10_000]], knownIds: new Map() },
      shown,
      refuse,
      refuse,
    ),
    null,
  )
  // A page with no results selects nothing.
  assert.equal(
    await resolveCarriedSelection(
      carried,
      { ...shown, total: 0 },
      refuse,
      refuse,
    ),
    null,
  )
  assert.equal(requested, false)
})

test('one selected item can carry to a result with more than 10,000 items', async () => {
  const carried = {
    ...selection({ ranges: [[10_000, 10_000]] }),
    page: 'albums',
  }
  const reads: (BrowseSelectionRequest | BrowseSelectionMatchRequest)[] = []
  assert.deepEqual(
    await resolveCarriedSelection(
      carried,
      { ...ratingsPage, total: 10_001 },
      async (request) => {
        reads.push(request)
        return ['a']
      },
      async (request) => {
        reads.push(request)
        return ['a']
      },
    ),
    ['a'],
  )
  assert.deepEqual(reads, [
    { ...carried.request, ranges: [[10_000, 10_000]], witnesses: [] },
    { ...ratingsPage.request, ids: ['a'] },
  ])
})
