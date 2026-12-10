import assert from 'node:assert/strict'
import { test } from 'node:test'
import { systemPageLibrary, systemTabForPath } from './media-scope'
import {
  providerCountScope,
  systemHref,
  systemLibraryOptions,
  systemSectionItems,
} from './system-section'

test('every older System URL opens its tab', () => {
  const expected = {
    '/jobs': 'jobs',
    '/jobs/fixture-job': 'jobs',
    '/jobs/metadata': 'metadata',
    '/jobs/new': 'metadata',
    '/jobs/refresh': 'metadata',
    '/providers': 'providers',
    '/providers/fixture': 'providers',
    '/albums/matches': 'matches',
    '/tracks/matches': 'matches',
    '/artists/matches': 'matches',
    '/films/matches': 'matches',
    '/subscriptions/matches': 'matches',
    '/albums/changes': 'history',
    '/tracks/changes': 'history',
    '/artists/changes': 'history',
    '/tags': 'tags',
    '/tags/all': 'tags',
    '/tags/hidden': 'tags',
    '/tags/hierarchy': 'tags',
  }
  for (const [path, tab] of Object.entries(expected))
    assert.equal(systemTabForPath(path), tab, path)
  for (const path of [
    '/albums',
    '/albums/ratings',
    '/mixes/matches',
    '/films/changes',
    '/imports',
    '/search',
    '/jobsite',
  ])
    assert.equal(systemTabForPath(path), null, path)
})

test('System opens on Jobs with six tabs in order', () => {
  assert.equal(systemHref('album'), '/jobs')
  assert.equal(systemHref('track'), '/jobs?mediaType=track')
  const items = systemSectionItems('/jobs', null, 'album')
  assert.deepEqual(
    items.map((item) => item.label),
    ['Jobs', 'Providers', 'Metadata', 'Matches', 'History', 'Tags'],
  )
  assert.deepEqual(
    items.map((item) => item.href),
    [
      '/jobs',
      '/providers',
      '/jobs/metadata?mediaType=album',
      '/albums/matches',
      '/albums/changes',
      '/tags?mediaType=album',
    ],
  )
})

test('System tabs keep the open library where they have it', () => {
  const hrefs = (path: string, mediaType: string | null) =>
    Object.fromEntries(
      systemSectionItems(path, mediaType, 'album').map((item) => [
        item.id,
        item.href,
      ]),
    )
  // Films Matches: Films everywhere except History, which has no Films.
  assert.deepEqual(hrefs('/films/matches', null), {
    jobs: '/jobs?mediaType=film',
    providers: '/providers?mediaType=film',
    metadata: '/jobs/metadata?mediaType=film',
    matches: '/films/matches',
    history: '/albums/changes',
    tags: '/tags?mediaType=film',
  })
  // Tracks History: Providers and Tags have no Tracks.
  assert.deepEqual(hrefs('/tracks/changes', null), {
    jobs: '/jobs?mediaType=track',
    providers: '/providers',
    metadata: '/jobs/metadata?mediaType=track',
    matches: '/tracks/matches',
    history: '/tracks/changes',
    tags: '/tags?mediaType=album',
  })
  // Unfiltered Jobs falls back to the rail's library for per-library tabs.
  const rail = Object.fromEntries(
    systemSectionItems('/jobs', null, 'artist').map((item) => [
      item.id,
      item.href,
    ]),
  )
  assert.equal(rail.jobs, '/jobs')
  assert.equal(rail.matches, '/artists/matches')
  assert.equal(rail.history, '/artists/changes')
  assert.equal(rail.tags, '/tags?mediaType=album')
  // Tags without a library shows films, as the Tags page does.
  assert.equal(systemPageLibrary('/tags', null), 'film')
  assert.equal(systemPageLibrary('/albums/changes', 'film'), 'album')
  assert.equal(systemPageLibrary('/jobs', 'mix'), 'mix')
  assert.equal(systemPageLibrary('/providers', null), null)
})

test('Matches, History and Tags choose their library inside the page', () => {
  assert.deepEqual(
    systemLibraryOptions('matches', '/films/matches').map((option) => [
      option.label,
      option.href,
    ]),
    [
      ['Albums', '/albums/matches'],
      ['Tracks', '/tracks/matches'],
      ['Artists', '/artists/matches'],
      ['Films', '/films/matches'],
      ['Subscriptions', '/subscriptions/matches'],
    ],
  )
  assert.deepEqual(
    systemLibraryOptions('history', '/albums/changes').map(
      (option) => option.href,
    ),
    ['/albums/changes', '/tracks/changes', '/artists/changes'],
  )
  assert.deepEqual(
    systemLibraryOptions('tags', '/tags/hidden').map((option) => option.href),
    ['/tags/hidden?mediaType=album', '/tags/hidden?mediaType=film'],
  )
})

test('the Providers tab counts the library of the Jobs Providers button, else of the Providers page', () => {
  const cases: [
    string,
    string | null,
    ReturnType<typeof providerCountScope>,
  ][] = [
    ['/jobs', null, { mediaType: null, spotifyOnly: false }],
    ['/jobs', 'film', { mediaType: 'film', spotifyOnly: false }],
    [
      '/jobs/fixture-job',
      'subscription',
      { mediaType: 'subscription', spotifyOnly: false },
    ],
    ['/jobs', 'track', { mediaType: null, spotifyOnly: true }],
    ['/providers', 'album', { mediaType: 'album', spotifyOnly: false }],
    ['/providers', 'track', { mediaType: null, spotifyOnly: false }],
    ['/jobs/metadata', 'artist', { mediaType: 'artist', spotifyOnly: false }],
    ['/films/matches', null, { mediaType: 'film', spotifyOnly: false }],
    ['/tracks/changes', null, { mediaType: null, spotifyOnly: false }],
  ]
  for (const [path, mediaType, scope] of cases)
    assert.deepEqual(
      providerCountScope(path, mediaType),
      scope,
      `${path}?${mediaType}`,
    )
})
