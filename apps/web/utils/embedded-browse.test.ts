import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  browseStateKeys,
  embeddedBrowseHref,
  embeddedLayout,
  embeddedPlaylistEdits,
  embeddedPlaylistParams,
  withEmbeddedLayout,
  type EmbeddedBrowse,
} from './embedded-browse'
import {
  libraryScopeQuery,
  libraryScopeUpdates,
  readLibraryScope,
} from './library-scope'

const sort = {
  key: 'title',
  direction: 'asc',
} satisfies EmbeddedBrowse['sort']

test('a smart playlist uses its saved query, with only local changes in the detail URL', () => {
  const view = {
    q: 'night',
    creatorId: 'creator',
    limitResults: '20',
    sortBy: 'title',
    direction: 'asc',
    ratings: '{"ranges":[]}',
  }
  const layout = new URLSearchParams(
    'view=list&sortBy=dateAdded&direction=desc',
  )
  const params = embeddedPlaylistParams(
    { library: 'albums', view },
    layout,
    new URLSearchParams(),
  )
  assert.deepEqual(Object.fromEntries(params), { ...view, view: 'list' })
  params.delete('q')
  params.set('direction', 'desc')
  const edits = embeddedPlaylistEdits(view, params)
  assert.deepEqual(Object.fromEntries(edits), {
    q: '',
    direction: 'desc',
    view: 'list',
  })
  const restored = embeddedPlaylistParams(
    { library: 'albums', view },
    layout,
    edits,
  )
  assert.deepEqual(Object.fromEntries(restored), Object.fromEntries(params))
  assert.equal(view.q, 'night')
})

test('a saved show or channel keeps its source and the default library sort', () => {
  const params = embeddedPlaylistParams(
    { library: 'mixes', view: { sourceId: 'rinse.example-show' } },
    new URLSearchParams('columns=title&sortBy=title&direction=asc'),
    new URLSearchParams(),
  )
  assert.deepEqual(Object.fromEntries(params), {
    sourceId: 'rinse.example-show',
    columns: 'title',
  })
})

test('The Show in link carries the scope and the list settings, nothing else', () => {
  const settings = new URLSearchParams({
    tab: 'tracks',
    inspect: '[]',
    q: 'night',
    filters: '[{"field":"genre","value":"Ambient","mode":"required"}]',
    listening: '{"rules":[]}',
    libraryScope: 'all',
    discoverySources: 'similar,spotify-match',
    discoverySourceMode: 'all',
    sortBy: 'scrobbles',
    direction: 'desc',
    view: 'grid',
    columns: '',
  })
  const href = embeddedBrowseHref(
    'tracks',
    { creatorId: 'artist-example' },
    settings,
  )
  const [path, query] = href.split('?')
  assert.equal(path, '/tracks')
  const params = new URLSearchParams(query)
  assert.deepEqual(
    [...params.keys()],
    [
      'creatorId',
      'q',
      'filters',
      'listening',
      'libraryScope',
      'discoverySources',
      'discoverySourceMode',
      'sortBy',
      'direction',
      'view',
    ],
  )
  assert.equal(params.get('creatorId'), 'artist-example')
  assert.equal(params.get('q'), 'night')
  assert.equal(params.get('view'), 'grid')
  assert.equal(params.get('libraryScope'), 'all')
  assert.equal(params.get('discoverySources'), 'similar,spotify-match')
  assert.equal(params.get('discoverySourceMode'), 'all')
})

test('a list setting cannot replace the scope it is held to', () => {
  // `creatorId` is not a list setting, so the detail's own query cannot move
  // the list to another creator.
  assert.equal(
    browseStateKeys.some((key) => key === 'creatorId' || key === 'sourceId'),
    false,
  )
  const href = embeddedBrowseHref(
    'albums',
    { creatorId: 'artist-example' },
    new URLSearchParams({ creatorId: 'artist-other', sortBy: 'title' }),
  )
  assert.equal(href, '/albums?creatorId=artist-example&sortBy=title')
})

test('explicit In library survives for an outside parent while All known remains the default', () => {
  const library = readLibraryScope(new URLSearchParams())
  assert.equal(libraryScopeUpdates(library, true).libraryScope, 'library')
  assert.equal(
    libraryScopeUpdates({ ...library, scope: 'all' }, true).libraryScope,
    null,
  )
  assert.equal(libraryScopeUpdates(library).libraryScope, null)
  assert.equal(
    libraryScopeUpdates({ ...library, scope: 'all' }).libraryScope,
    'all',
  )
})

test('scope requests ignore saved discovery rules in the library view', () => {
  const params = new URLSearchParams({
    discoverySources: 'spotify-match,similar,similar',
    discoverySourceMode: 'all',
  })
  assert.deepEqual(libraryScopeQuery(readLibraryScope(params)), {})
  params.set('libraryScope', 'all')
  assert.deepEqual(libraryScopeQuery(readLibraryScope(params)), {
    libraryScope: 'all',
    discoverySources: 'similar,spotify-match',
    discoverySourceMode: 'all',
  })
  params.set('discoverySources', 'malformed source')
  assert.deepEqual(libraryScopeQuery(readLibraryScope(params)), {
    libraryScope: 'all',
  })
})

test('the remembered layout is the sort and the columns, not search or filters', () => {
  assert.equal(
    embeddedLayout(
      new URLSearchParams({
        tab: 'tracks',
        q: 'night',
        filters: '[]',
        ranges: '[]',
        listening: '{"rules":[]}',
        view: 'grid',
        density: 'compact',
        sortBy: 'scrobbles',
        direction: 'desc',
        columns: 'title,album',
        columnOrder: 'album,title',
      }),
    ),
    'sortBy=scrobbles&direction=desc&columns=title%2Calbum&columnOrder=album%2Ctitle',
  )
})

test('a list starts in its own order until a layout is remembered', () => {
  const fresh = withEmbeddedLayout(new URLSearchParams('tab=tracks'), '', sort)
  assert.equal(fresh.toString(), 'tab=tracks&sortBy=title&direction=asc')

  const remembered = withEmbeddedLayout(
    new URLSearchParams('tab=tracks'),
    'sortBy=scrobbles&direction=desc&columns=title%2Calbum',
    sort,
  )
  assert.equal(remembered.get('sortBy'), 'scrobbles')
  assert.equal(remembered.get('direction'), 'desc')
  assert.equal(remembered.get('columns'), 'title,album')
})

test('the URL wins over the remembered layout', () => {
  const params = withEmbeddedLayout(
    new URLSearchParams('sortBy=releaseDate&columns=title'),
    'sortBy=scrobbles&direction=asc&listeningSort=%7B%7D&columns=title%2Calbum&columnOrder=album%2Ctitle',
    sort,
  )
  assert.equal(params.get('sortBy'), 'releaseDate')
  // The remembered direction and period belong to the remembered sort.
  assert.equal(params.has('direction'), false)
  assert.equal(params.has('listeningSort'), false)
  assert.equal(params.get('columns'), 'title')
  assert.equal(params.get('columnOrder'), 'album,title')
})

test('a direction chosen for the starting order is kept', () => {
  const params = withEmbeddedLayout(
    new URLSearchParams('direction=desc'),
    '',
    sort,
  )
  assert.equal(params.get('sortBy'), 'title')
  assert.equal(params.get('direction'), 'desc')
})
