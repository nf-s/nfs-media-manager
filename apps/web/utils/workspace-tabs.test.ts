import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { createElement, type RefObject } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { WorkspaceTabs } from '@repo/ui/components/ds/workspace-tabs'
import {
  WorkspaceBrowseNavigation,
  useRememberBrowse,
  useRestoreBrowsePreferences,
} from '@/components/workspace-tab-context'
import {
  captureScroll,
  forgetWorkspace,
  locationHref,
  makeStartTab,
  makeWorkspaceTab,
  readWorkspace,
  saveWorkspace,
  workspaceRoute,
  type WorkspaceState,
  type WorkspaceTab,
} from './workspace-tabs'

function replaceGlobal(
  t: TestContext,
  name: 'document' | 'window',
  value: object,
) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, name)
  Object.defineProperty(globalThis, name, { configurable: true, value })
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, name, previous)
    else Reflect.deleteProperty(globalThis, name)
  })
}

function useSessionStorage(t: TestContext, href: string) {
  const storage = new Map<string, string>()
  replaceGlobal(t, 'window', {
    location: new URL(href, 'https://fixture.test'),
    sessionStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    },
  })
  return storage
}

test('workspace labels follow the route, browse search and known detail title', () => {
  assert.deepEqual(workspaceRoute('/tracks?q=Night+Cities&view=table'), {
    area: 'tracks',
    label: 'Tracks · Night Cities',
    isDetail: false,
  })
  assert.deepEqual(
    workspaceRoute('/films/fixture-7?tab=history', 'Fixture film'),
    { area: 'films', label: 'Fixture film', isDetail: true },
  )
  assert.deepEqual(workspaceRoute('/films/fixture-7'), {
    area: 'films',
    label: 'Films',
    isDetail: true,
  })
  assert.deepEqual(workspaceRoute('/subscriptions/channels'), {
    area: 'subscriptions',
    label: 'Channels',
    isDetail: false,
  })
  assert.deepEqual(
    workspaceRoute('/mixes/shows/fixture?tab=episodes&q=night', 'Fixture show'),
    { area: 'mixes', label: 'Fixture show', isDetail: true },
  )
  assert.equal(
    workspaceRoute('/jobs/metadata?mediaType=artist').label,
    'Metadata',
  )
  assert.equal(workspaceRoute('/tags/hierarchy').label, 'Hierarchy')
  for (const area of ['tracks', 'albums', 'artists'])
    assert.deepEqual(workspaceRoute(`/${area}/changes?actor=owner`), {
      area,
      label: 'History',
      isDetail: false,
    })
  assert.equal(
    workspaceRoute('/films/toString', 'Fixture title').label,
    'Fixture title',
  )
  assert.equal(
    workspaceRoute('/imports/spotify-podcasts').label,
    'Spotify podcasts',
  )
  assert.equal(
    workspaceRoute('/tags?mediaType=film&tag=example', 'Example').label,
    'Example',
  )
  assert.equal(workspaceRoute('/user?mediaType=track').label, 'Account')
  assert.equal(workspaceRoute('/search').label, 'Search')
  assert.equal(
    workspaceRoute('/search?q=Night+Cities').label,
    'Search · Night Cities',
  )
})

test('a new tab opens Search and keeps the library shown in the rail', () => {
  assert.deepEqual(makeStartTab('fixture-1', 'track'), {
    id: 'fixture-1',
    href: '/search',
    label: 'Search',
    scroll: [],
    browse: {},
    library: 'track',
  })
  assert.equal(
    makeWorkspaceTab('fixture-2', '/search?q=night', undefined, 'mix').library,
    'mix',
  )
})

test('the tab bar offers a New tab button and no duplicate action', () => {
  const html = renderToStaticMarkup(
    createElement(WorkspaceTabs, {
      tabs: [makeStartTab('fixture-1', 'album')],
      activeId: 'fixture-1',
      panelId: 'fixture-panel',
      onSelect: () => undefined,
      onClose: () => undefined,
      onNewTab: () => undefined,
    }),
  )
  assert.match(html, /aria-label="New tab" title="New tab"/)
  assert.match(html, /aria-label="Close Search tab"/)
  assert.doesNotMatch(html, /Duplicate/)
})

test('a workspace entry uses its assigned ID and preserves the full filtered destination', () => {
  const href = '/albums?q=Night+Cities&view=table&sortBy=added#results'
  const tab = makeWorkspaceTab('fixture-1', href)
  const copy = makeWorkspaceTab('fixture-2', href)
  assert.deepEqual(tab, {
    id: 'fixture-1',
    href,
    label: 'Albums · Night Cities',
    scroll: [],
    browse: {},
    library: 'album',
  })
  assert.equal(copy.id, 'fixture-2')
  assert.equal(copy.href, tab.href)
  assert.notEqual(copy.scroll, tab.scroll)

  assert.equal(
    makeWorkspaceTab('fixture-3', '/playlists?mediaType=album').library,
    'album',
  )
  assert.equal(
    makeWorkspaceTab('fixture-4', '/jobs?mediaType=album', undefined, 'track')
      .library,
    'track',
  )
})

test('workspace storage restores only the current owner and active address', (t) => {
  const href = '/films?q=Night+Cities&view=list#results'
  useSessionStorage(t, href)
  const owner = 'owner-fixture'
  const scroll: WorkspaceTab['scroll'] = [
    { area: 'browse', index: 0, top: 384, left: 0 },
    { area: 'table', index: 1, top: 0, left: -12 },
  ]
  const open = { ...makeWorkspaceTab('one', href), scroll }
  const other = makeWorkspaceTab('two', '/films/fixture?tab=history')
  const state = { activeId: open.id, tabs: [open, other], entries: {} }

  assert.equal(locationHref(), href)
  assert.equal(readWorkspace(owner, href), null)
  saveWorkspace(owner, state)
  assert.deepEqual(readWorkspace(owner, href), state)
  assert.equal(readWorkspace('different-owner', href), null)
  assert.equal(readWorkspace(owner, other.href), null)
  assert.equal(readWorkspace(owner, '/films?q=Night+Cities&view=list'), null)
  // Back or Forward into an earlier document resumes it at any address.
  assert.deepEqual(readWorkspace(owner, null), state)
  assert.equal(readWorkspace('different-owner', null), null)

  forgetWorkspace()
  assert.equal(readWorkspace(owner, href), null)
})

test('malformed workspace state is discarded before a tab can be restored', (t) => {
  const href = '/tracks?view=table'
  const storage = useSessionStorage(t, href)
  const owner = 'owner-fixture'
  const tab = makeWorkspaceTab('one', href)
  saveWorkspace(owner, { activeId: tab.id, tabs: [tab], entries: {} })
  const [key] = storage.keys()
  assert.ok(key)

  storage.set(key, '{')
  assert.equal(readWorkspace(owner, href), null)

  const malformed: WorkspaceState[] = [
    { activeId: tab.id, tabs: [], entries: {} },
    { activeId: 'missing', tabs: [tab], entries: {} },
    { activeId: tab.id, tabs: [tab, tab], entries: {} },
    {
      activeId: tab.id,
      tabs: [tab, { ...tab, id: 'two', href: 'https://other.test/films' }],
      entries: {},
    },
    {
      activeId: tab.id,
      tabs: [
        {
          ...tab,
          scroll: [{ area: 'browse', index: -1, top: 30, left: 0 }],
        },
      ],
      entries: {},
    },
  ]
  for (const state of malformed) {
    storage.set(key, JSON.stringify({ owner, state }))
    assert.equal(readWorkspace(owner, href), null)
  }
})

test('tab operations tolerate an unavailable session store', (t) => {
  replaceGlobal(t, 'window', {
    get sessionStorage() {
      throw new Error('Storage is unavailable')
    },
  })
  const owner = 'owner-fixture'
  const tab = makeWorkspaceTab('one', '/tracks')
  assert.doesNotThrow(() =>
    saveWorkspace(owner, { activeId: tab.id, tabs: [tab], entries: {} }),
  )
  assert.equal(readWorkspace(owner, tab.href), null)
  assert.doesNotThrow(() => forgetWorkspace())
})

test('a bare tab restored after first render keeps its own Browse settings', (t) => {
  const stored = new Map([
    ['browse-view-version:films', '2'],
    ['browse:films', 'view=list&q=other-tab'],
  ])
  replaceGlobal(t, 'window', {
    location: new URL('/films', 'https://fixture.test'),
    localStorage: {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => stored.set(key, value),
      removeItem: (key: string) => stored.delete(key),
    },
  })
  const restored: RefObject<WorkspaceTab | null> = { current: null }
  const replacements: string[] = []
  const tabQueries = new Map<string, string>()
  const navigation = {
    tabId: 'one',
    ownsPage: () => true,
    restored,
    replace: (href: string) => replacements.push(href),
    remembered: (collection: string) => tabQueries.get(collection) ?? null,
    remember: (collection: string, query: string) =>
      tabQueries.set(collection, query),
  }
  let restorePreferences: (collection: string, pageHref: string) => void = () =>
    assert.fail('Browse did not render')
  let rememberBrowse: (
    collection: string,
    settings: URLSearchParams,
  ) => void = () => assert.fail('Browse did not render')
  function Browse() {
    restorePreferences = useRestoreBrowsePreferences()
    rememberBrowse = useRememberBrowse()
    return null
  }
  renderToStaticMarkup(
    createElement(
      WorkspaceBrowseNavigation.Provider,
      { value: navigation },
      createElement(Browse),
    ),
  )
  // A tab that has not used Films gets the shared view, not another tab's search.
  restorePreferences('films', '/films')
  assert.deepEqual(replacements, ['/films?view=list'])
  // Workspace hydration selects the saved tab before Browse runs its mount effect.
  restored.current = makeWorkspaceTab('original', '/films')
  restorePreferences('films', '/films')
  assert.deepEqual(replacements, ['/films?view=list'])
  restored.current = null
  // The tab keeps its query; storage keeps only what every tab shares.
  rememberBrowse('films', new URLSearchParams('q=night&sortBy=title&view=grid'))
  assert.equal(tabQueries.get('films'), 'q=night&sortBy=title&view=grid')
  assert.equal(stored.get('browse:films'), 'view=grid')
  restorePreferences('films', '/films')
  assert.deepEqual(replacements, [
    '/films?view=list',
    '/films?q=night&sortBy=title&view=grid',
  ])
})

test('tabs saved before Browse queries moved to tabs still restore', (t) => {
  const storage = useSessionStorage(t, '/tracks')
  const { browse, ...legacy } = makeWorkspaceTab('one', '/tracks')
  assert.deepEqual(browse, {})
  storage.set(
    'media-manager:workspace-tabs',
    JSON.stringify({
      owner: 'owner',
      state: { activeId: 'one', tabs: [legacy] },
    }),
  )
  assert.deepEqual(readWorkspace('owner', '/tracks')?.tabs[0]?.browse, {})
})

test('scroll capture keeps area and index for independent scroll regions', (t) => {
  const scrollRegions: Record<
    string,
    { scrollTop: number; scrollLeft: number }[]
  > = {
    '.app-main': [{ scrollTop: 12, scrollLeft: 0 }],
    '.app-main :is(.browse-scroller, .browse-scroll):not([data-inspector-scroll])':
      [
        { scrollTop: 0, scrollLeft: 0 },
        { scrollTop: 300, scrollLeft: 0 },
      ],
    '.media-inspector:not(.player-sheet) [data-inspector-scroll]': [
      { scrollTop: 0, scrollLeft: 24 },
    ],
  }
  replaceGlobal(t, 'document', {
    querySelectorAll: (selector: string) => scrollRegions[selector] ?? [],
  })

  assert.deepEqual(captureScroll(), [
    { area: 'page', index: 0, top: 12, left: 0 },
    { area: 'browse', index: 1, top: 300, left: 0 },
    { area: 'detailTable', index: 0, top: 0, left: 24 },
  ])
})
