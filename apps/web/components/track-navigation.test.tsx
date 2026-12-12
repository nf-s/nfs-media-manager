import assert from 'node:assert/strict'
import { mock, test } from 'node:test'
import React, { type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  PathnameContext,
  SearchParamsContext,
} from 'next/dist/shared/lib/hooks-client-context.shared-runtime'
import { AppRouterContext } from 'next/dist/shared/lib/app-router-context.shared-runtime'
import AppNavigation, { LibraryPageSelector } from './app-navigation'
import ImportsWorkspace, { ImportStatusNotice } from './imports-workspace'
import JobsWorkspace from './jobs-workspace'
import { LibrarySelector, MediaScopeContent } from './media-scope'
import { ConfigContext } from './providers'
import SystemWorkspace from './system-workspace'

const network = mock.method(globalThis, 'fetch', async () => {
  throw new Error('Network forbidden in navigation tests')
})
const router = {
  back: () => {},
  forward: () => {},
  refresh: () => {},
  hmrRefresh: () => {},
  push: () => {},
  replace: () => {},
  prefetch: async () => {},
}

function render(path: string, search: string, children: ReactNode) {
  return renderMarkup(path, search, children)
    .replace(/<svg.*?<\/svg>/g, '')
    .replace(/<span>([^<]*)<\/span>/g, '$1')
}

function renderMarkup(path: string, search: string, children: ReactNode) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  client.setQueryData(
    ['import-formats'],
    [{ id: 'fixture-csv', label: 'Fixture film CSV', kind: 'csv' }],
  )
  try {
    return renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <ConfigContext.Provider
          value={{
            appUrl: 'http://localhost:3001',
            apiBaseUrl: 'http://localhost:4001',
          }}
        >
          <AppRouterContext.Provider value={router}>
            <PathnameContext.Provider value={path}>
              <SearchParamsContext.Provider value={new URLSearchParams(search)}>
                {children}
              </SearchParamsContext.Provider>
            </PathnameContext.Provider>
          </AppRouterContext.Provider>
        </ConfigContext.Provider>
      </QueryClientProvider>,
    )
  } finally {
    client.clear()
    assert.equal(network.mock.callCount(), 0)
  }
}

/** The System tabs by label, and the label of the current one. */
function systemTabs(html: string) {
  const hrefs = new Map<string, string>()
  let current = ''
  for (const [, mark, href, label] of html.matchAll(
    /<a class="ds-tab"( aria-current="page")? href="([^"]*)"><span class="shell-section-text"><span class="ds-truncate">([^<]*)<\/span>/g,
  )) {
    if (label === undefined || href === undefined) continue
    hrefs.set(label, href.replaceAll('&amp;', '&'))
    if (mark) current = label
  }
  return { hrefs, current }
}

/** The rail and the System section as a System page's layout shows them. */
function systemPage(path: string, search: string) {
  return render(
    path,
    search,
    <>
      <AppNavigation />
      <SystemWorkspace>
        <p>Page content</p>
      </SystemWorkspace>
    </>,
  )
}

const currentSystem = /aria-current="page" href="[^"]*">System</
const currentBrowse = /aria-current="page" href="[^"]*">Browse</

test('Tracks navigation offers only supported destinations without changing library', () => {
  const html = render('/tracks', 'q=fixture', <AppNavigation />)
  assert.match(html, /aria-current="page" href="\/tracks\?q=fixture">Browse/)
  assert.match(html, /href="\/playlists\?mediaType=track">Playlists/)
  assert.match(html, /href="\/imports\?mediaType=track">Imports/)
  assert.doesNotMatch(html, />Tags<|mediaType=album/)
  assert.doesNotMatch(html, /href="\/artists/)
  // Jobs and Providers sit once inside System, which opens on Track jobs.
  assert.match(html, /href="\/jobs\?mediaType=track">System</)
  assert.doesNotMatch(html, />Jobs<|>Providers<|>Matches<|>History</)
})

test('each library’s Matches page marks System and its Matches tab current, not Browse', () => {
  for (const path of [
    '/tracks',
    '/albums',
    '/artists',
    '/films',
    '/subscriptions',
  ]) {
    const html = systemPage(`${path}/matches`, 'q=fixture')
    assert.match(html, currentSystem, path)
    assert.doesNotMatch(html, currentBrowse, path)
    const tabs = systemTabs(html)
    assert.equal(tabs.current, 'Matches', path)
    assert.equal(tabs.hrefs.get('Matches'), `${path}/matches`, path)
  }
})

test('Ratings is a separate destination in the film and album libraries', () => {
  for (const path of ['/films', '/albums']) {
    const html = render(`${path}/ratings`, '', <AppNavigation />)
    assert.ok(
      html.includes(
        `data-level="2" aria-current="page" href="${path}/ratings">Ratings`,
      ),
    )
    assert.ok(html.includes(`href="${path}">Browse`))
    assert.ok(!html.includes(`aria-current="page" href="${path}">Browse`))
  }
  for (const path of ['/tracks', '/artists', '/subscriptions', '/mixes'])
    assert.doesNotMatch(render(path, '', <AppNavigation />), />Ratings</)
})

test('Tracks History marks System and its History tab current, not Browse or Matches', () => {
  const html = systemPage('/tracks/changes', 'actor=owner')
  assert.match(html, currentSystem)
  assert.doesNotMatch(html, currentBrowse)
  const tabs = systemTabs(html)
  assert.equal(tabs.current, 'History')
  assert.equal(tabs.hrefs.get('History'), '/tracks/changes')
  assert.equal(tabs.hrefs.get('Matches'), '/tracks/matches')
  assert.ok(html.indexOf('>Matches<') < html.indexOf('>History<'))
})

test('Ratings is the second-level item directly under Browse in Films and Albums', () => {
  for (const path of ['/films', '/albums']) {
    const html = render(path, '', <AppNavigation />)
    const items = [
      ...html.matchAll(/<a class="ds-nav-item"([^>]*)>([^<]*)</g),
    ].map(([, attributes = '', label]) => ({ attributes, label }))
    const browse = items.findIndex((item) => item.label === 'Browse')
    assert.equal(items[browse + 1]?.label, 'Ratings')
    assert.match(items[browse + 1]?.attributes ?? '', /^ data-level="2" /)
    assert.doesNotMatch(items[browse]?.attributes ?? '', /data-level/)
    assert.equal(
      items.filter((item) => item.attributes.includes('data-level')).length,
      1,
    )
  }
  const tracks = render('/tracks', '', <AppNavigation />)
  assert.doesNotMatch(tracks, />Ratings<|data-level/)
})

test('the Page select also offers Ratings for Films and Albums', () => {
  const albums = render('/albums', 'q=fixture', <LibraryPageSelector />)
  assert.match(albums, /<select[^>]+aria-label="Page"/)
  assert.match(albums, /<option value="\/albums" selected="">Browse<\/option>/)
  assert.match(albums, /<option value="\/albums\/ratings">Ratings<\/option>/)
  const films = render('/films/ratings', '', <LibraryPageSelector />)
  assert.match(films, /<option value="\/films">Browse<\/option>/)
  assert.match(
    films,
    /<option value="\/films\/ratings" selected="">Ratings<\/option>/,
  )
  const tracks = render('/tracks', 'q=fixture', <LibraryPageSelector />)
  assert.match(tracks, /<select[^>]+aria-label="Page"/)
  assert.deepEqual(tracks.match(/<option[^>]*>[^<]*<\/option>/g), [
    '<option value="/tracks" selected="">Browse</option>',
  ])
  for (const path of [
    '/tracks/matches',
    '/tracks/changes',
    '/albums/matches',
    '/albums/one',
    '/artists',
    '/search',
  ])
    assert.equal(render(path, '', <LibraryPageSelector />), '')
})

test('Albums and Artists History mark System and their History tab current, and the rail has no History', () => {
  for (const library of ['albums', 'artists']) {
    const html = systemPage(`/${library}/changes`, 'actor=automatic')
    assert.match(html, currentSystem, library)
    assert.doesNotMatch(html, currentBrowse, library)
    const tabs = systemTabs(html)
    assert.equal(tabs.current, 'History', library)
    assert.equal(tabs.hrefs.get('History'), `/${library}/changes`)
    assert.equal(tabs.hrefs.get('Matches'), `/${library}/matches`)
    assert.ok(html.indexOf('>Matches<') < html.indexOf('>History<'))
  }
  for (const path of ['/albums', '/films'])
    assert.doesNotMatch(render(path, '', <AppNavigation />), />History</)
})

test('Artists is a library choice with Browse, including legacy artist links', () => {
  for (const search of ['', 'mediaType=album', 'mediaType=track']) {
    const html = render(
      '/artists',
      search,
      <>
        <LibrarySelector />
        <AppNavigation />
      </>,
    )
    assert.match(html, /<option value="artist" selected="">Artists<\/option>/)
    assert.match(html, /href="\/jobs">System/)
    assert.match(
      html,
      /aria-current="page" href="\/artists(?:\?mediaType=(?:album|track))?">Browse/,
    )
    assert.doesNotMatch(html, />Tags<|>Imports<|>Playlists</)
  }
  const albums = render('/albums', '', <AppNavigation />)
  assert.doesNotMatch(albums, /href="\/artists|>Artists</)
  const films = render('/films', '', <AppNavigation />)
  assert.match(films, /href="\/people\?mediaType=film">People/)
})

test('Metadata opened with the Artists filter keeps artists in the System tabs', () => {
  const html = render(
    '/jobs/metadata',
    'mediaType=artist',
    <>
      <LibrarySelector />
      <AppNavigation />
      <SystemWorkspace>
        <JobsWorkspace>
          <p>Artist metadata content</p>
        </JobsWorkspace>
      </SystemWorkspace>
    </>,
  )
  assert.match(html, currentSystem)
  const tabs = systemTabs(html)
  assert.equal(tabs.current, 'Metadata')
  assert.equal(tabs.hrefs.get('Metadata'), '/jobs/metadata?mediaType=artist')
  assert.equal(tabs.hrefs.get('Jobs'), '/jobs?mediaType=artist')
  assert.equal(tabs.hrefs.get('Matches'), '/artists/matches')
  assert.equal(tabs.hrefs.get('History'), '/artists/changes')
  assert.match(html, /Artist metadata content/)
})

test('Track Metadata keeps the Tracks filter across the System tabs', () => {
  const html = render(
    '/jobs/metadata',
    'mediaType=track',
    <MediaScopeContent>
      <SystemWorkspace>
        <JobsWorkspace>Track metadata content</JobsWorkspace>
      </SystemWorkspace>
    </MediaScopeContent>,
  )
  const tabs = systemTabs(html)
  assert.equal(tabs.current, 'Metadata')
  assert.equal(tabs.hrefs.get('Metadata'), '/jobs/metadata?mediaType=track')
  assert.equal(tabs.hrefs.get('Jobs'), '/jobs?mediaType=track')
  assert.equal(tabs.hrefs.get('Matches'), '/tracks/matches')
  assert.equal(tabs.hrefs.get('History'), '/tracks/changes')
  assert.match(html, /Track metadata content/)
})

test('shared track import pages retain Tracks in the selector and navigation', () => {
  for (const path of ['/imports/lastfm', '/imports/spotify-playlists']) {
    const html = render(
      path,
      'mediaType=track',
      <>
        <LibrarySelector />
        <AppNavigation />
      </>,
    )
    assert.match(html, /<option value="track" selected="">Tracks<\/option>/)
    assert.match(html, /href="\/tracks">Browse/)
    assert.match(
      html,
      /aria-current="page" href="\/imports\?mediaType=track">Imports/,
    )
    assert.doesNotMatch(html, />Tags<|mediaType=album/)
  }
})

test('Tracks imports expose Spotify and Last.fm without film or album import controls', () => {
  const html = render(
    '/imports/lastfm',
    'mediaType=track',
    <ImportsWorkspace>
      <ImportStatusNotice />
      <p>Track sync content</p>
    </ImportsWorkspace>,
  )
  assert.match(html, /href="\/imports\/spotify-playlists\?mediaType=track"/)
  assert.match(
    html,
    /aria-current="page" href="\/imports\/lastfm\?mediaType=track"/,
  )
  assert.match(html, /Last.fm tracks/)
  assert.match(html, /Track sync content/)
  assert.doesNotMatch(
    html,
    /Recent imports|CSV|NFO|Legacy|saved albums|Loading imports/,
  )
})

test('invalid track-scoped metadata destinations never mount another library’s content', () => {
  for (const path of ['/tags', '/providers', '/imports/csv']) {
    const html = render(
      path,
      'mediaType=track',
      <MediaScopeContent>
        <p>Wrong library content</p>
      </MediaScopeContent>,
    )
    assert.equal(html, '')
  }
})
