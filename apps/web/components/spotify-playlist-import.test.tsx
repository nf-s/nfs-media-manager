import assert from 'node:assert/strict'
import { mock, test } from 'node:test'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  PathnameContext,
  SearchParamsContext,
} from 'next/dist/shared/lib/hooks-client-context.shared-runtime'
import { SpotifyAccountStatusSchema } from '@repo/schemas/spotify'
import type { PlaylistFolderTree } from '@repo/schemas/playlist-folders'
import {
  PlaylistSummarySchema,
  SpotifyPlaylistImportsSchema,
  SpotifyPlaylistListSchema,
} from '@repo/schemas/tracks'
import SpotifyPlaylistImport, {
  importPlaylistSortValue,
  filterImportPlaylists,
  importPlaylistRows,
  type ImportPlaylistSortKey,
} from './spotify-playlist-import'
import { sortTableRows } from '@/utils/secondary-table'
import { ConfigContext } from './providers'

const network = mock.method(globalThis, 'fetch', async () => {
  throw new Error('Network forbidden in UI tests')
})

const account = SpotifyAccountStatusSchema.parse({
  configured: true,
  connected: true,
  expiresAt: null,
  scope: null,
  redirectUri: null,
  playback: false,
  playlists: true,
  playlistChanges: true,
})

const stored = PlaylistSummarySchema.parse({
  id: 'p4',
  name: 'Stored',
  source: 'spotify',
  ownerName: 'Example owner',
  description: null,
  artworkUrl: null,
  spotifyUrl: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  importedAt: '2026-01-02T00:00:00.000Z',
  trackCount: 5,
  linkedTrackCount: 2,
  albumCount: 1,
  durationSec: 1200,
  acceptsAdditions: true,
  sync: {
    syncable: true,
    schedule: 'daily',
    lastCheckedAt: '2026-01-04T00:00:00.000Z',
    nextScheduledAt: '2026-01-05T00:00:00.000Z',
    job: null,
  },
})

const imports = SpotifyPlaylistImportsSchema.parse({
  likedSongs: {
    stored: {
      playlistId: 'liked',
      importedAt: '2026-01-02T00:00:00.000Z',
      trackCount: 40,
      summary: { ...stored, id: 'liked' },
    },
    job: null,
  },
  jobs: {},
})

const row = {
  ownerName: 'Example owner',
  importable: true,
  trackTotal: 10,
  artworkUrl: null,
  stored: null,
  current: true,
  job: null,
}

const listing = SpotifyPlaylistListSchema.parse({
  total: 5,
  listedAt: '2026-01-03T00:00:00.000Z',
  job: null,
  playlists: [
    {
      ...row,
      spotifyId: '1234567890ABCDEFGHIJK1',
      name: 'Running',
      job: {
        jobId: 'job-1',
        status: 'running',
        errorMessage: null,
        finishedAt: null,
        progress: { pagesRead: 2, totalPages: 5 },
      },
    },
    {
      ...row,
      spotifyId: '1234567890ABCDEFGHIJK2',
      name: 'Followed',
      importable: false,
      notImportableReason: 'Owned by someone else fixture reason.',
    },
    {
      ...row,
      spotifyId: '1234567890ABCDEFGHIJK3',
      name: 'Huge',
      trackTotal: 10001,
    },
    {
      ...row,
      spotifyId: '1234567890ABCDEFGHIJK4',
      name: 'Stored',
      job: {
        jobId: 'stored-previous',
        status: 'succeeded',
        errorMessage: null,
        finishedAt: '2026-01-02T00:00:00.000Z',
      },
      stored: {
        playlistId: 'p4',
        importedAt: '2026-01-02T00:00:00.000Z',
        trackCount: 5,
        summary: stored,
      },
      current: false,
    },
    {
      ...row,
      spotifyId: '1234567890ABCDEFGHIJK5',
      name: 'Broken',
      job: {
        jobId: 'job-5',
        status: 'failed',
        errorMessage: 'Spotify refused the fixture request.',
        finishedAt: '2026-01-02T00:00:00.000Z',
        progress: { pagesRead: 1, totalPages: 3 },
      },
    },
  ],
})

function render(data: Array<[unknown[], unknown]>, search = '') {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  for (const [key, value] of data) client.setQueryData(key, value)
  try {
    return renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <ConfigContext.Provider
          value={{
            appUrl: 'http://localhost:3001',
            apiBaseUrl: 'http://localhost:4001',
          }}
        >
          <PathnameContext.Provider value="/imports/spotify-playlists">
            <SearchParamsContext.Provider value={new URLSearchParams(search)}>
              <SpotifyPlaylistImport />
            </SearchParamsContext.Provider>
          </PathnameContext.Provider>
        </ConfigContext.Provider>
      </QueryClientProvider>,
    )
  } finally {
    client.clear()
    assert.equal(network.mock.callCount(), 0)
  }
}

test('playlist import asks to reconnect when the connection lacks playlist access', () => {
  const html = render([[['spotify-account'], { ...account, playlists: false }]])
  assert.match(html, /does not include playlist access/)
  assert.match(html, /Reconnect Spotify/)
  assert.doesNotMatch(html, /List playlists|Liked Songs|ds-table/)
})

test('stored imports can be found by parent name and collapsed without changing the selection', () => {
  const item = listing.playlists.find((row) => row.stored)
  if (!item?.stored) throw new Error('Missing imported playlist')
  const tree: PlaylistFolderTree = {
    folders: ['Archive', 'Radio'].map((name, index) => ({
      name,
      id: name,
      library: 'tracks',
      parentId: index ? 'Archive' : null,
      updatedAt: '2026-01-02T00:00:00.000Z',
    })),
    members: [
      {
        playlistId: item.stored.playlistId,
        folderId: 'Radio',
        origin: 'imported',
      },
    ],
  }
  const matches = filterImportPlaylists([item], 'archive', [], [], tree)
  assert.deepEqual(matches, [item])
  assert.deepEqual(
    importPlaylistRows(matches, tree, new Set()).map((row) => row.depth),
    [0, 1, 2],
  )
  assert.equal(
    importPlaylistRows(matches, tree, new Set(['Archive'])).length,
    1,
  )
  assert.deepEqual(matches, [item])
})

test('the stored list renders in the shared table without a listing request', () => {
  const html = render([
    [['spotify-account'], account],
    [['playlists', 'spotify-imports'], imports],
    [['playlists', 'spotify-listing'], listing],
  ])
  assert.match(
    html,
    /class="ds-table-wrap table-scroll secondary-table-scroll" role="region" aria-label="Spotify playlists"/,
  )
  assert.match(html, /<table class="ds-table" aria-label="Spotify playlists"/)
  assert.equal((html.match(/<table/g) ?? []).length, 1)
  assert.match(html, /^<div class="sec-fill sec-review">/)
  assert.match(html, />List again</)
  assert.doesNotMatch(html, /disabled=""[^>]*>List again/)
  assert.match(html, /Listed /)
  assert.match(html, /40 tracks/)
  assert.match(html, /href="\/playlists\/liked\?tab=sync"[^>]*>Daily</)
  assert.match(html, />Import again</)
  assert.match(html, /5 playlists/)
  assert.match(html, /0 selected/)
  assert.doesNotMatch(html, /Allow playlist changes/)
})

test('compact import states preserve progress, reasons, schedules and drawer links in details', () => {
  const html = render([
    [['spotify-account'], account],
    [['playlists', 'spotify-imports'], imports],
    [['playlists', 'spotify-listing'], listing],
  ])
  assert.match(
    html,
    /aria-label="Running\. Open job: Import Running" href="\/jobs\/job-1"/,
  )
  assert.match(html, /<span class="ds-muted"> 2 of 5 pages/)
  assert.equal(html.match(/href="\/jobs\/job-1"/g)?.length, 1)
  assert.match(html, /data-status="failed"[^>]*>Failed</)
  assert.match(html, /Spotify refused the fixture request\./)
  assert.doesNotMatch(html, /1 of 3 pages/)
  assert.match(html, /Owned by someone else fixture reason\./)
  assert.match(html, /Over 10,000 tracks, cannot be imported\./)
  assert.match(html, /Imported [^<]* · 5 tracks · Changed on Spotify/)
  assert.match(
    html,
    /<a class="ds-cell-title" href="\/playlists\/p4">Stored<\/a>/,
  )
  assert.match(html, /href="\/playlists\/p4\?tab=sync"[^>]*>Daily</)
  assert.match(html, /<time dateTime="2026-01-04T00:00:00.000Z" title="/)
  assert.match(html, />Not imported</)
  assert.match(html, />Needs update</)
  assert.match(
    html,
    /aria-label="Done\. Open job: Import Stored" href="\/jobs\/stored-previous"/,
  )
  for (const name of ['Running', 'Followed', 'Huge', 'Stored', 'Broken'])
    assert.match(html, new RegExp(`aria-label="Import details for ${name}"`))
  for (const name of ['Running', 'Followed', 'Huge'])
    assert.match(html, new RegExp(`aria-label="Select ${name}" disabled=""`))
  for (const name of ['Stored', 'Broken'])
    assert.doesNotMatch(
      html,
      new RegExp(`aria-label="Select ${name}" disabled=""`),
    )
  assert.match(html, /disabled=""[^>]*>Import selected/)
})

test('queued playlist imports distinguish Spotify cooldowns from library work', () => {
  const playlists = listing.playlists.slice(0, 2).map((item, index) => ({
    ...item,
    job: {
      jobId: 'import-' + index,
      provider: index ? 'library' : 'spotify',
      status: 'queued',
      errorMessage: null,
      finishedAt: null,
    },
  }))
  const html = render([
    [['spotify-account'], account],
    [['playlists', 'spotify-imports'], imports],
    [
      ['playlists', 'spotify-listing'],
      SpotifyPlaylistListSchema.parse({ ...listing, playlists }),
    ],
    [
      ['providers', 'overview', 'all'],
      {
        providers: [
          {
            id: 'spotify',
            queue: {
              reason: 'cooldown',
              detail: 'Spotify cooldown',
              until: null,
            },
          },
        ],
      },
    ],
  ])
  assert.match(
    html,
    /aria-label="Waiting\. Open job: Import Running" href="\/jobs\/import-0"/,
  )
  assert.match(
    html,
    /aria-label="Queued\. Open job: Import Followed" href="\/jobs\/import-1"/,
  )
})

test('playlist import reasons and progress stay in detail popups instead of growing rows', () => {
  const html = render([
    [['spotify-account'], account],
    [['playlists', 'spotify-imports'], imports],
    [['playlists', 'spotify-listing'], listing],
  ])
  const popovers =
    html.match(/<div[^>]*popover="auto"[^>]*>[\s\S]*?<\/div>/g) ?? []
  assert.ok(popovers.some((popover) => popover.includes('2 of 5 pages')))
  assert.ok(
    popovers.some((popover) =>
      popover.includes('Owned by someone else fixture reason.'),
    ),
  )
  assert.ok(
    popovers.some((popover) =>
      popover.includes('Spotify refused the fixture request.'),
    ),
  )
  const inline = html
    .replace(/<div[^>]*popover="auto"[^>]*>[\s\S]*?<\/div>/g, '')
    .replace(/ title="[^"]*"/g, '')
  assert.doesNotMatch(
    inline,
    /2 of 5 pages|Owned by someone else fixture reason\.|Spotify refused the fixture request\.|Changed on Spotify/,
  )
  assert.match(inline, />Not imported</)
  assert.match(inline, />Needs update</)
})

test('an unlisted account offers List playlists and an empty table state', () => {
  const html = render([
    [['spotify-account'], account],
    [['playlists', 'spotify-imports'], imports],
    [
      ['playlists', 'spotify-listing'],
      SpotifyPlaylistListSchema.parse({ playlists: [], total: 0 }),
    ],
  ])
  assert.match(html, />List playlists</)
  assert.match(html, /nothing is imported/)
  assert.match(html, /No stored playlist list\./)
})

test('a listing in progress shows its page, polls and disables the button', () => {
  const running = {
    ...listing,
    playlists: [],
    total: 0,
    job: {
      jobId: 'listing-1',
      status: 'running',
      errorMessage: null,
      finishedAt: null,
      progress: { pagesRead: 1, totalPages: null },
    },
  }
  const html = render([
    [['spotify-account'], account],
    [['playlists', 'spotify-imports'], imports],
    [['playlists', 'spotify-listing'], running],
  ])
  assert.match(html, /<button[^>]*disabled=""[^>]*>List again</)
  assert.doesNotMatch(html, /data-feedback="running"|View listing job/)
  assert.match(
    html,
    /aria-label="Running\. Open job: List Spotify playlists" href="\/jobs\/listing-1"/,
  )
  assert.match(html, /<span class="ds-muted"> 1 page/)
  assert.match(
    render([
      [['spotify-account'], account],
      [['playlists', 'spotify-imports'], imports],
      [
        ['playlists', 'spotify-listing'],
        {
          ...running,
          job: {
            ...running.job,
            progress: { pagesRead: 2, totalPages: 4 },
          },
        },
      ],
    ]),
    /2 of 4 pages/,
  )
})

test('Liked Songs keeps the job link and page count without repeating the running button', () => {
  const html = render([
    [['spotify-account'], account],
    [
      ['playlists', 'spotify-imports'],
      {
        ...imports,
        likedSongs: {
          ...imports.likedSongs,
          job: {
            jobId: 'liked-import',
            status: 'running',
            errorMessage: null,
            finishedAt: null,
            progress: { pagesRead: 1, totalPages: 3 },
          },
        },
      },
    ],
    [['playlists', 'spotify-listing'], listing],
  ])
  assert.match(html, /<button[^>]*disabled=""[^>]*>Import again</)
  assert.match(
    html,
    /aria-label="Running\. Open job: Import Liked Songs" href="\/jobs\/liked-import"/,
  )
  assert.match(html, /1 of 3 pages/)
  assert.doesNotMatch(
    html,
    /data-feedback="running"|View Liked Songs import job/,
  )
})

test('a failed listing shows its message and keeps the stored list', () => {
  const html = render([
    [['spotify-account'], account],
    [['playlists', 'spotify-imports'], imports],
    [
      ['playlists', 'spotify-listing'],
      {
        ...listing,
        job: {
          jobId: 'listing-2',
          status: 'failed',
          errorMessage: 'Spotify is cooling down.',
          finishedAt: '2026-01-04T00:00:00.000Z',
          progress: { pagesRead: 1, totalPages: 3 },
        },
      },
    ],
  ])
  assert.match(html, /role="alert">.*<span>Spotify is cooling down\./)
  assert.match(
    html,
    /aria-label="Failed\. Open job: List Spotify playlists" href="\/jobs\/listing-2"/,
  )
  assert.doesNotMatch(html, /disabled=""[^>]*>List again/)
  assert.match(html, /aria-label="Select Stored"/)
})

test('track imports open job details and label shared provider settings', () => {
  const configured = render(
    [
      [['spotify-account'], account],
      [['playlists', 'spotify-imports'], imports],
      [
        ['playlists', 'spotify-listing'],
        {
          ...listing,
          job: {
            jobId: 'listing-fixture',
            status: 'failed',
            errorMessage: 'Fixture failure',
            finishedAt: null,
            progress: null,
          },
        },
      ],
    ],
    'mediaType=track',
  )
  assert.match(
    configured,
    /aria-label="Failed\. Open job: List Spotify playlists"/,
  )
  assert.doesNotMatch(configured, /open job in Albums|View job in Albums/)
  assert.match(configured, /href="\/jobs\/listing-fixture"/)
  const unconfigured = render(
    [[['spotify-account'], { ...account, configured: false }]],
    'mediaType=track',
  )
  assert.match(unconfigured, /Spotify provider settings in Albums/)
})

test('a connection without playlist changes offers to allow them', () => {
  const html = render([
    [['spotify-account'], { ...account, playlistChanges: false }],
    [['playlists', 'spotify-imports'], imports],
    [['playlists', 'spotify-listing'], listing],
  ])
  assert.match(
    html,
    /Adding albums to playlists needs playlist change access\./,
  )
  assert.match(html, />Allow playlist changes</)
})

test('playlist import has sortable data columns and a column picker', () => {
  const html = render([
    [['spotify-account'], account],
    [['playlists', 'spotify-imports'], imports],
    [['playlists', 'spotify-listing'], listing],
  ])
  for (const label of [
    'Playlist',
    'Owner',
    'Tracks',
    'Import',
    'Schedule',
    'Last checked',
    'Added to library',
  ])
    assert.match(html, new RegExp(`<button[^>]*>[^<]*${label}`))
  assert.match(html, /> Columns</)
})

test('import sorting uses counts and stored library dates with missing dates last', () => {
  const values = (key: ImportPlaylistSortKey, direction: 'asc' | 'desc') =>
    sortTableRows(
      listing.playlists,
      { key, direction },
      importPlaylistSortValue,
    ).map((playlist) => playlist.name)
  assert.equal(values('tracks', 'desc')[0], 'Huge')
  assert.equal(values('added', 'asc')[0], 'Stored')
  assert.equal(values('added', 'desc')[0], 'Stored')
  assert.equal(values('owner', 'asc').length, 5)
})

test('import dates sort by timestamp rather than displayed text', () => {
  const base = listing.playlists.find((playlist) => playlist.stored)
  assert.ok(base?.stored)
  const date = '2026-01-01T01:00:00+02:00'
  const summary = {
    ...stored,
    createdAt: date,
    sync: { ...stored.sync, lastCheckedAt: date, nextScheduledAt: date },
  }
  const playlist = {
    ...base,
    stored: { ...base.stored, importedAt: date, summary },
  }
  const keys: ImportPlaylistSortKey[] = [
    'added',
    'imported',
    'checked',
    'nextSync',
  ]
  for (const key of keys)
    assert.equal(importPlaylistSortValue(playlist, key), Date.parse(date))
})

test('the complete preview sorts by stored metadata beyond one directory page', () => {
  const base = listing.playlists.find((playlist) => playlist.stored)
  const saved = base?.stored
  assert.ok(base && saved)
  const rows = Array.from({ length: 105 }, (_, linkedTrackCount) => ({
    ...base,
    spotifyId: String(linkedTrackCount).padStart(22, '0'),
    name: `Fixture ${linkedTrackCount}`,
    stored: { ...saved, summary: { ...stored, linkedTrackCount } },
  }))
  const sorted = sortTableRows(
    rows,
    { key: 'linkedTracks', direction: 'desc' },
    importPlaylistSortValue,
  )
  assert.equal(sorted.length, 105)
  assert.equal(sorted[0]?.name, 'Fixture 104')
})

test('import status sorting uses the same changed state shown in the cell', () => {
  const playlist = listing.playlists.find((item) => item.stored)
  assert.ok(playlist)
  assert.equal(importPlaylistSortValue(playlist, 'status'), 'Needs update')
  assert.equal(
    importPlaylistSortValue({ ...playlist, current: true }, 'status'),
    'Imported',
  )
})

test('playlist import places filters in headers and selected actions in the attached footer', () => {
  const html = render([
    [['spotify-account'], account],
    [['playlists', 'spotify-imports'], imports],
    [['playlists', 'spotify-listing'], listing],
  ])
  assert.match(html, /aria-label="Filter Import status"/)
  assert.match(html, /Not imported<\/span>/)
  assert.match(html, /Needs update<\/span>/)
  assert.match(html, /aria-label="Select all importable playlists"/)
  assert.match(html, /aria-label="Filter Owner"/)
  assert.doesNotMatch(html, /<select|>Select all importable<|>Clear</)
  const positions = [
    'class="ds-section-head sec-pad"',
    '>List again<',
    'aria-label="Search playlists"',
    '5 playlists',
    '> Columns',
    'aria-label="Select all importable playlists"',
    'aria-label="Filter Import status"',
    '</table>',
    'class="ds-selectbar sec-selectbar"',
    '>Import selected<',
  ].map((text) => html.indexOf(text))
  assert.ok(positions.every((position) => position >= 0))
  assert.deepEqual(
    positions,
    [...positions].sort((a, b) => a - b),
  )
})

test('playlist import filters can hide imported rows and find changed imports', () => {
  const playlists = listing.playlists
  assert.deepEqual(
    filterImportPlaylists(playlists, '', ['not-imported']).map(
      (playlist) => playlist.name,
    ),
    ['Running', 'Followed', 'Huge', 'Broken'],
  )
  assert.deepEqual(
    filterImportPlaylists(playlists, '', ['imported']).map(
      (playlist) => playlist.name,
    ),
    ['Stored'],
  )
  assert.deepEqual(
    filterImportPlaylists(playlists, '', ['needs-update']).map(
      (playlist) => playlist.name,
    ),
    ['Stored'],
  )
  assert.equal(
    filterImportPlaylists(
      playlists.map((playlist) => ({ ...playlist, current: true })),
      '',
      ['needs-update'],
    ).length,
    0,
  )
  assert.equal(playlists.length, 5)
})

test('playlist import search matches owners and combines with import status', () => {
  assert.equal(
    filterImportPlaylists(listing.playlists, '  EXAMPLE OWNER  ', [
      'not-imported',
    ]).length,
    4,
  )
  assert.deepEqual(
    filterImportPlaylists(listing.playlists, 'stored', ['imported']).map(
      (playlist) => playlist.name,
    ),
    ['Stored'],
  )
  assert.equal(
    filterImportPlaylists(listing.playlists, 'Stored', ['not-imported']).length,
    0,
  )
})

test('playlist filters combine multiple statuses and owners over the complete listing', () => {
  const playlists = listing.playlists.map((playlist, index) => ({
    ...playlist,
    ownerName: index % 2 ? 'Another owner' : 'Example owner',
  }))
  assert.equal(
    filterImportPlaylists(playlists, '', ['not-imported', 'needs-update'])
      .length,
    5,
  )
  assert.deepEqual(
    filterImportPlaylists(
      playlists,
      '',
      ['not-imported', 'needs-update'],
      ['Another owner'],
    ).map((playlist) => playlist.name),
    ['Followed', 'Stored'],
  )
  assert.equal(
    filterImportPlaylists(playlists, '', [], ['Another owner', 'Example owner'])
      .length,
    5,
  )
})

test('plain import statuses omit redundant details and unavailable playlists disable the header checkbox', () => {
  const html = render([
    [['spotify-account'], account],
    [['playlists', 'spotify-imports'], imports],
    [
      ['playlists', 'spotify-listing'],
      {
        ...listing,
        playlists: [
          { ...listing.playlists[0], ...row, name: 'Plain', importable: false },
        ],
      },
    ],
  ])
  assert.match(html, />Not imported</)
  assert.doesNotMatch(html, /Import details for Plain/)
  assert.match(html, /aria-label="Select all importable playlists" disabled=""/)
})
