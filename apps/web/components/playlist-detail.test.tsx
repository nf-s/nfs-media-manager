import assert from 'node:assert/strict'
import { before, mock, test } from 'node:test'
import React, { type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { AppRouterContext } from 'next/dist/shared/lib/app-router-context.shared-runtime'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  PathnameContext,
  SearchParamsContext,
} from 'next/dist/shared/lib/hooks-client-context.shared-runtime'
import {
  PlaylistDetailSchema,
  PlaylistSummarySchema,
  type PlaylistDetail,
} from '@repo/schemas/tracks'
import {
  SoundchartsPlaylistSchema,
  type SoundchartsPlaylist,
  SoundchartsPlacementPageSchema,
} from '@repo/schemas/soundcharts'
import {
  useSoundchartsRead,
  SoundchartsFetchStatus,
  soundchartsReadKey,
} from './soundcharts-refresh'
import { PlaybackViewContext, type PlaybackView } from './playback-provider'
import type PlaylistsWorkspaceComponent from './playlists-workspace'
import { ConfigContext } from './providers'
import { idlePlaybackState } from '@/utils/playback-engine'
import {
  playlistEntryView,
  playlistEntryViewParam,
  type PlaylistTab,
} from '@/utils/playlist-links'
import PlaylistDetailView, { playlistWindowSlots } from './playlist-detail'
import { playlistSyncRequest } from '@/utils/playlist-sync'
import { GAP_FILTER_PARAM, gapFilterParam } from '@/utils/coverage-entries'
import { DETAIL_REQUEST_TIMEOUT_MS } from '@/utils/detail-request'
import { libraryWriteState } from '@/utils/library-writes'
import {
  TrackEntriesTable,
  TrackEntryCell,
  trackEntryKey,
} from './track-entries-table'
import { formatDate, formatDateTime } from '@repo/ui/lib/format'
import {
  gridDensities,
  mediaGridGeometry,
  type GridDensity,
} from '@/utils/media-grid'
import { DetailInspectorProvider } from './detail-inspector-context'
import {
  detailEntries,
  detailEntryParams,
  type DetailEntry,
} from '@/utils/detail-inspector'

/** The app router the detail lists' filter links navigate with. */
const testRouter = {
  back: () => undefined,
  forward: () => undefined,
  refresh: () => undefined,
  hmrRefresh: () => undefined,
  push: () => undefined,
  replace: () => undefined,
  prefetch: () => undefined,
}

// The Tracks browser imports a CSS module, which Node cannot load; class names are not under test.
require.extensions['.css'] = (module) => {
  module.exports = {}
}
let PlaylistsWorkspace: typeof PlaylistsWorkspaceComponent
before(async () => {
  PlaylistsWorkspace = (await import('./playlists-workspace')).default
})

const network = mock.method(globalThis, 'fetch', async () => {
  throw new Error('Network forbidden in UI tests')
})

const summary = PlaylistSummarySchema.parse({
  id: 'playlist-1',
  name: 'Synthetic mix',
  source: 'spotify',
  ownerName: 'Example owner',
  description: null,
  artworkUrl: null,
  spotifyUrl: 'https://open.spotify.com/playlist/1234567890ABCDEFGHIJKL',
  importedAt: '2026-01-02T00:00:00.000Z',
  trackCount: 2,
  linkedTrackCount: 1,
  albumCount: 1,
  durationSec: 400,
  sync: {
    syncable: true,
    schedule: 'daily',
    lastCheckedAt: '2026-01-02T00:00:00.000Z',
    nextScheduledAt: null,
    job: {
      jobId: 'job-1',
      status: 'running',
      errorMessage: null,
      finishedAt: null,
      progress: { pagesRead: 2, totalPages: 5 },
    },
  },
})

function track(id: string, title: string, spotifyTrackId: string) {
  return {
    id,
    mediaType: 'track',
    title,
    artworkUrl: null,
    releaseDate: null,
    artists: ['Example artist'],
    artistCredits: [{ id: 'example-artist', name: 'Example artist' }],
    albumName: 'Spotify album',
    album: id === 'track-1' ? { id: 'album-1', title: 'Fixture album' } : null,
    albumLinkStrategy: id === 'track-1' ? 'spotify-album' : null,
    albumTags: [],
    playlists: [],
    durationSec: 200,
    dateAdded: null,
    spotifyTrackId,
    spotifyMatch: spotifyTrackId ? 'spotify-import' : 'unmatched',
    spotifyUrl: null,
    isrc: null,
    scrobbles: id === 'track-1' ? 12 : 6,
    lastListenedAt: null,
  }
}

function detail(playlist = summary): PlaylistDetail {
  return PlaylistDetailSchema.parse({
    ...playlist,
    items: {
      page: 1,
      size: 100,
      totalCount: 3,
      pageCount: 1,
      maxScrobbles: 12,
      items: [
        {
          kind: 'track',
          position: 1,
          addedAt: '2026-01-01T00:00:00.000Z',
          track: track('track-1', 'Opening track', '1234567890ABCDEFGHIJK1'),
        },
        {
          kind: 'track',
          position: 2,
          addedAt: null,
          track: track('track-2', 'Closing track', '1234567890ABCDEFGHIJK2'),
        },
        {
          kind: 'album',
          position: 0,
          addedAt: null,
          album: {
            id: 'album-2',
            title: 'Member album',
            artists: ['Album artist'],
            artworkUrl: null,
            releaseDate: null,
            spotifyUrl: null,
          },
        },
      ],
    },
  })
}

async function render(
  search: string,
  playlist = detail(),
  playback?: PlaybackView,
  page: ReactNode = <PlaylistsWorkspace />,
  path = '/playlists',
  seed?: (client: QueryClient) => void,
): Promise<string> {
  const { AppDetailInspector } = await import('./detail-inspector')
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  client.setQueryData(
    ['playlists', 'browse', { library: 'tracks', q: '' }, 'name', 'asc', 1],
    {
      items: [summary],
      page: 1,
      size: 100,
      hasMore: false,
      totalCount: 1,
    },
  )
  client.setQueryData(['playlist', playlist.id], playlist)
  seed?.(client)
  const view = playlistEntryView(
    new URLSearchParams(
      detailEntries(path, new URLSearchParams(search)).at(-1)?.view,
    ).get('playlistView'),
    playlist.id,
  )
  client.setQueryData(
    [
      'playlist',
      playlist.id,
      'entries',
      view.sortBy,
      view.direction,
      view.q ?? '',
      view.kinds ?? [],
      1,
    ],
    {
      ...playlist.items,
      name: playlist.name,
      items: playlist.items.items.map((entry, index) => ({
        entry,
        key: trackEntryKey(entry),
        index,
      })),
    },
  )
  const albumRows = playlist.items.items.filter(
    (entry) => entry.kind === 'album',
  )
  client.setQueryData(
    [
      'playlist',
      playlist.id,
      'albums',
      view.sortBy,
      view.direction,
      view.q ?? '',
      [],
      1,
    ],
    {
      ...playlist.items,
      name: playlist.name,
      totalCount: albumRows.length,
      items: albumRows.map((entry, index) => ({
        entry,
        key: trackEntryKey(entry),
        index,
      })),
    },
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
          <AppRouterContext.Provider value={testRouter}>
            <PathnameContext.Provider value={path}>
              <SearchParamsContext.Provider value={new URLSearchParams(search)}>
                <DetailInspectorProvider>
                  {playback ? (
                    <PlaybackViewContext.Provider value={playback}>
                      {page}
                      <AppDetailInspector />
                    </PlaybackViewContext.Provider>
                  ) : (
                    <>
                      {page}
                      <AppDetailInspector />
                    </>
                  )}
                </DetailInspectorProvider>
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

function drawerOf(html: string) {
  const start = html.indexOf('aria-label="Playlist details"')
  assert.ok(start >= 0, 'playlist drawer')
  return html.slice(start)
}

function linkTargets(html: string, label: string) {
  const href = html.match(
    new RegExp(`<a[^>]* href="([^"]+)"[^>]*>${label}</a>`),
  )?.[1]
  assert.ok(href)
  const url = new URL(href.replaceAll('&amp;', '&'), 'http://localhost')
  return detailEntries(url.pathname, url.searchParams)
}

function noNavigation(): never {
  throw new Error('Unexpected navigation')
}
const router = {
  back: noNavigation,
  forward: noNavigation,
  refresh: noNavigation,
  hmrRefresh: noNavigation,
  push: noNavigation,
  replace: noNavigation,
  prefetch: noNavigation,
}

test('a nested deep link renders only its active detail and places Back before Open page', async () => {
  const search = detailEntryParams(
    '/playlists',
    new URLSearchParams({ q: 'original' }),
    [
      { kind: 'playlist', id: 'playlist-1' },
      { kind: 'track', id: 'track-1' },
    ],
  )
  const html = await render(search.toString())
  assert.match(html, /aria-label="Track details"/)
  assert.doesNotMatch(html, /aria-label="Playlist details"/)
  const back = html.indexOf('aria-label="Back"')
  const open = html.indexOf('Open page</a>')
  assert.ok(back >= 0 && back < open)
  assert.match(html, /href="\/tracks\/track-1"><svg[\s\S]*?<\/svg>Open page/)
})

test('no drawer opens without the playlist parameter', async () => {
  assert.doesNotMatch(await render(''), /Playlist details/)
})

test('the drawer lists entries in playlist order in the shared table', async () => {
  const html = drawerOf(await render('playlist=playlist-1'))
  assert.match(html, /<h2 class="ds-detail-title">Synthetic mix<\/h2>/)
  assert.match(html, /Example owner/)
  assert.match(html, /2 tracks/)
  assert.match(
    html,
    /href="https:\/\/open\.spotify\.com\/playlist\/1234567890ABCDEFGHIJKL"/,
  )
  assert.match(
    html,
    /<button[^>]*aria-label="Filter options" title="Filter options"[^>]*>/,
  )
  assert.match(
    html,
    /role="menuitem"[^>]*href="\/tracks\?filters=[^"]*Synthetic\+mix[^"]*">Show in Tracks</,
  )
  // Outside a Browse page there is nothing behind the drawer to filter.
  assert.doesNotMatch(html, /Add as filter|Filter tracks|Filter albums/)
  const table = html.match(
    /<table class="ds-table" aria-label="Playlist tracks" aria-rowcount="4" data-layout="fixed"[^>]*>[\s\S]*?<\/table>/,
  )?.[0]
  assert.ok(table, 'compact table of entries')
  assert.match(table, /Select visible rows/)
  assert.match(table, /Select row 1, Opening track/)
  assert.match(table, /Select row 2, Closing track/)
  assert.match(table, /aria-valuetext="6 scrobbles, most played track 12"/)
  assert.doesNotMatch(table, /Select row 3, Member album/)
  assert.equal(
    table.match(/type="checkbox" class="ds-check" aria-label="Select /g)
      ?.length,
    3,
  )
  const order = ['Opening track', 'Closing track', 'Member album'].map(
    (title) => table.indexOf(title),
  )
  assert.ok(order.every((index) => index > 0))
  assert.deepEqual(
    order,
    [...order].sort((left, right) => left - right),
  )
  assert.deepEqual(linkTargets(table, 'Opening track'), [
    { kind: 'playlist', id: 'playlist-1' },
    { kind: 'track', id: 'track-1' },
  ])
  assert.deepEqual(linkTargets(table, 'Example artist'), [
    { kind: 'playlist', id: 'playlist-1' },
    { kind: 'artist', id: 'example-artist' },
  ])
  assert.deepEqual(linkTargets(table, 'Spotify album').at(-1), {
    kind: 'album',
    id: 'album-1',
  })
  assert.deepEqual(linkTargets(table, 'Member album').at(-1), {
    kind: 'album',
    id: 'album-2',
  })
  assert.match(html, /3 entries/)
  assert.doesNotMatch(html, /Load more tracks/)
  assert.match(
    table,
    /aria-label="Play Opening track: Connect Spotify playback in the player\."[^>]*disabled=/,
  )
  assert.match(html, /aria-selected="true"[^>]*>Overview</)
  const tabs = [...html.matchAll(/role="tab"[^>]*>([^<]+)</g)].map(
    (match) => match[1],
  )
  assert.deepEqual(tabs, [
    'Overview',
    'Explore',
    'Listening',
    'Coverage',
    'Sources',
  ])
  // Coverage has its own tab; Overview holds the tracks.
  assert.doesNotMatch(html, /<h3>Coverage<\/h3>/)
  assert.match(html, /aria-label="Play Synthetic mix"[^>]*>.*Play<\/button>/)
})

test('the Explore workspace link drops the contents search and starts on the first ranked page', async () => {
  const params = detailEntryParams('/playlists', new URLSearchParams(), [
    {
      kind: 'playlist',
      id: 'playlist-1',
      view: 'q=First&sortBy=title&direction=asc&explorePage=2',
    },
  ])
  const html = drawerOf(await render(params.toString()))
  const href = html.match(
    /data-workspace-href="([^"]+)" data-workspace-label="Explore"/,
  )?.[1]
  assert.equal(href, '/playlists/playlist-1?tab=explore')
})

test('track rows have play and queue buttons while playback is on', async () => {
  const html = drawerOf(
    await render('playlist=playlist-1', detail(), {
      ...idlePlaybackState,
      enabled: true,
      connection: 'connected',
    }),
  )
  assert.match(html, /aria-label="Play Opening track"/)
  assert.match(html, /aria-label="Play Closing track"/)
  assert.match(html, /aria-label="Add Closing track to queue"/)
  // Albums inside a playlist open first; only their own detail plays them.
  assert.doesNotMatch(html, /aria-label="Play Member album"/)
})

test('album playlists open grouped library albums and can link back to their original tracks', async () => {
  const playlist = detail({ ...summary, presentation: 'albums' })
  const albums = drawerOf(await render('playlist=playlist-1', playlist))
  assert.match(albums, /Album playlist/)
  // Playlist type is a group of choices in More, not a list in the header.
  assert.doesNotMatch(
    albums,
    /<select[^>]*aria-label="Playlist type"|Playlist type<select/,
  )
  assert.match(
    albums,
    /<div role="group" aria-label="Playlist type" class="ds-menu-group"><div class="ds-pop-head" aria-hidden="true">Playlist type<\/div><button type="button" role="menuitemradio" aria-checked="true" class="ds-menu-item"><svg[^>]*>.*?<\/svg>Automatic<\/button><button type="button" role="menuitemradio" aria-checked="false" class="ds-menu-item"><span class="ds-menu-slot"><\/span>Album playlist<\/button><button type="button" role="menuitemradio" aria-checked="false" class="ds-menu-item"><span class="ds-menu-slot"><\/span>Track playlist<\/button><\/div>/,
  )
  assert.match(albums, /class="ds-grid/)
  assert.doesNotMatch(albums, /<table[^>]+aria-label="Playlist albums"/)
  assert.match(albums, /aria-label="Playlist albums"/)
  assert.match(albums, /aria-pressed="true"[^>]*>Albums</)
  assert.match(albums, /aria-label="Play Member album/)
  assert.match(albums, /aria-label="Add Member album to queue/)
  assert.doesNotMatch(
    albums,
    /Opening track|Search playlist entries|Filter Type/,
  )
  const settings = playlistEntryViewParam(playlist.id, {
    ...playlistEntryView(null, playlist.id),
    contents: 'tracks',
  })
  const params = detailEntryParams('/playlists', new URLSearchParams(), [
    {
      kind: 'playlist',
      id: playlist.id,
      view: new URLSearchParams({ playlistView: settings }).toString(),
    },
  ])
  const tracks = drawerOf(await render(params.toString(), playlist))
  assert.match(tracks, /aria-pressed="true"[^>]*>Tracks</)
  assert.match(tracks, /<table[^>]+aria-label="Playlist tracks"/)
  assert.match(tracks, /Opening track/)
})

test('pending and not-sent entries have one final group each with the reason and sync action in each layout', async () => {
  const playlist = detail({
    ...summary,
    acceptsAdditions: true,
    sync: {
      ...summary.sync,
      job: null,
      pendingAdditions: 1,
      duplicatePolicy: 'ask',
    },
  })
  const [first, second] = playlist.items.items
  if (first?.kind !== 'track' || second?.kind !== 'track')
    throw new Error('Missing test tracks')
  playlist.items.items = [
    first,
    {
      ...second,
      pendingState: 'not-sent',
      pendingError: 'No longer on Spotify',
      pendingAdditionId: 'failed-add',
      canRemoveAddition: true,
    },
    {
      ...first,
      position: 3,
      pendingState: 'pending',
      pendingAdditionId: 'waiting-add',
      canRemoveAddition: true,
    },
  ]
  playlist.items.pendingCount = 1
  playlist.items.notSentCount = 1
  for (const view of ['table', 'grid', 'list']) {
    const params = detailEntryParams('/playlists', new URLSearchParams(), [
      { kind: 'playlist', id: playlist.id, view: `view=${view}` },
    ])
    const html = drawerOf(await render(params.toString(), playlist))
    assert.match(html, /Not sent/)
    assert.match(html, /No longer on Spotify/)
    assert.match(html, /Pending/)
    assert.match(html, /5–10 min after the last addition/)
    assert.match(html, />Sync now</)
    assert.ok(html.indexOf('Not sent') < html.indexOf('Pending'))
    assert.match(
      html,
      view === 'table' ? /<tr[^>]*data-group/ : /<section[^>]*data-group/,
    )
  }
  const sources = drawerOf(
    await render('playlist=playlist-1&tab=sync', playlist),
  )
  assert.match(
    sources,
    /aria-label="Schedule"[\s\S]*aria-label="Duplicates"[\s\S]*Skip duplicates[\s\S]*Add again[\s\S]*value="ask" selected="">Ask each time/,
  )
  assert.match(sources, /Pending additions/)
  assert.match(sources, /Latest sync/)
})

test('the sync tab shows the schedule, progress and the latest job', async () => {
  const html = drawerOf(await render('playlist=playlist-1&tab=sync'))
  assert.match(html, /aria-selected="true"[^>]*>Sources</)
  assert.match(html, /aria-label="Sources"/)
  assert.match(html, /<option value="daily" selected="">Daily<\/option>/)
  for (const label of [
    'Off',
    'Every hour',
    'Every 3 hours',
    'Every 6 hours',
    'Weekly',
  ])
    assert.match(html, new RegExp(`>${label}</option>`))
  assert.match(html, /aria-valuenow="2" aria-valuetext="2 of 5"/)
  assert.doesNotMatch(
    html,
    /Import in progress|data-feedback="running"|Open import job/,
  )
  assert.equal(
    html.match(/data-status="running" aria-hidden="true">Running</g)?.length,
    1,
  )
  const job = html.match(
    /aria-label="Running\. Open job: Import playlist" href="([^"]+)"/,
  )?.[1]
  assert.ok(job)
  const jobUrl = new URL(job.replaceAll('&amp;', '&'), 'http://localhost')
  assert.deepEqual(detailEntries(jobUrl.pathname, jobUrl.searchParams), [
    { kind: 'playlist', id: 'playlist-1', view: 'tab=sync' },
    { kind: 'job', id: 'job-1' },
  ])
  assert.match(html, /<button[^>]*disabled=""[^>]*aria-label="Sync now"/)
  assert.match(html, /role="progressbar"/)
})

test('the sync tab explains a missing next sync after a failed import', async () => {
  const failed = detail(
    PlaylistSummarySchema.parse({
      ...summary,
      sync: {
        ...summary.sync,
        job: {
          jobId: 'job-2',
          status: 'failed',
          errorMessage: 'Spotify refused the playlist.',
          finishedAt: '2026-01-02T00:00:00.000Z',
          progress: { pagesRead: 2, totalPages: null },
        },
      },
    }),
  )
  const html = drawerOf(await render('playlist=playlist-1&tab=sync', failed))
  assert.match(html, /2 pages</)
  assert.doesNotMatch(html, /2 of/)
  assert.match(html, /Paused until a manual sync completes\./)
  assert.match(html, /aria-label="Failed\. Open job: Import playlist"/)
  assert.doesNotMatch(html, /last import failed/i)
  assert.match(html, /role="alert">[\s\S]*?Spotify refused the playlist\./)
  assert.doesNotMatch(html, /disabled=""[^>]*>Sync now</)
  assert.doesNotMatch(html, /role="progressbar"/)
})

test('a cancelled import leaves the reason to its indicator when reopening Sync', async () => {
  const cancelled = detail(
    PlaylistSummarySchema.parse({
      ...summary,
      sync: {
        ...summary.sync,
        job: { ...summary.sync.job, status: 'cancelled' },
      },
    }),
  )
  const html = drawerOf(await render('playlist=playlist-1&tab=sync', cancelled))
  assert.match(html, /aria-label="Cancelled\. Open job: Import playlist"/)
  assert.match(html, /Paused until a manual sync completes\./)
  assert.doesNotMatch(html, /last import was cancelled/i)
})

test('a playlist with no import uses the disabled Never job indicator', async () => {
  const empty = detail({ ...summary, sync: { ...summary.sync, job: null } })
  const html = drawerOf(await render('playlist=playlist-1&tab=sync', empty))
  assert.match(
    html,
    /class="ds-job" data-disabled="" role="img" aria-label="Never: Import playlist"/,
  )
  assert.doesNotMatch(html, /No import job/)
})

function seedCooldown(client: QueryClient, id: string, detail: string) {
  client.setQueryData(['providers', 'overview', 'all'], {
    providers: [{ id, queue: { reason: 'cooldown', detail, until: null } }],
  })
}

test('a queued playlist sync uses its recorded provider for the wait reason', async () => {
  for (const provider of ['spotify', 'library']) {
    const queued = detail(
      PlaylistSummarySchema.parse({
        ...summary,
        sync: {
          ...summary.sync,
          job: { ...summary.sync.job, provider, status: 'queued' },
        },
      }),
    )
    const html = drawerOf(
      await render(
        'playlist=playlist-1&tab=sync',
        queued,
        undefined,
        undefined,
        undefined,
        (client) => seedCooldown(client, 'spotify', 'Spotify cooldown'),
      ),
    )
    assert.match(
      html,
      provider === 'spotify'
        ? /aria-label="Waiting\. Open job: Import playlist"/
        : /aria-label="Queued\. Open job: Import playlist"/,
    )
  }
})

test('a legacy playlist says in one line that it is not synced', async () => {
  const legacy = detail(
    PlaylistSummarySchema.parse({
      ...summary,
      source: null,
      spotifyUrl: null,
      sync: undefined,
    }),
  )
  const html = drawerOf(await render('playlist=playlist-1&tab=sync', legacy))
  assert.match(html, /This playlist is not synced from Spotify\./)
  assert.doesNotMatch(html, /Sync now|aria-label="Schedule"/)
})

/** A public Spotify playlist and its saved listing from Social Fetch. */
function publicPlaylist(source: 'spotify' | null) {
  return detail(
    PlaylistSummarySchema.parse({
      ...summary,
      source,
      sync: {
        syncable: false,
        publicImport: true,
        schedule: 'off',
        lastCheckedAt: source ? '2026-01-02T00:00:00.000Z' : null,
        nextScheduledAt: null,
        job: null,
      },
    }),
  )
}

function seedPublicSource(
  client: QueryClient,
  job: SoundchartsPlaylist['job'] = null,
  extras: Partial<SoundchartsPlaylist> = {},
) {
  client.setQueryData(
    [
      'soundcharts',
      'http://localhost:4001',
      '/api/v1/soundcharts/playlists/playlist-1/snapshot',
    ],
    SoundchartsPlaylistSchema.parse({
      configured: true,
      job,
      stale: false,
      selectedProvider: 'social-fetch',
      providers: [
        { provider: 'social-fetch', unavailableReason: null },
        { provider: 'groundsocial', unavailableReason: null },
        { provider: 'soundcharts', unavailableReason: null },
      ],
      source: {
        playlistId: 'playlist-1',
        name: 'Synthetic mix',
        platform: 'spotify',
        storefront: null,
        curator: 'Example curator',
        artworkUrl: null,
        sourceUrl: 'https://open.spotify.com/playlist/1234567890ABCDEFGHIJKL',
        discoveryProvider: 'social-fetch',
      },
      placement: null,
      snapshot: null,
      ...extras,
    }),
  )
}

const queuedRead: NonNullable<SoundchartsPlaylist['job']> = {
  jobId: 'read-public',
  createdAt: '2026-01-01T00:00:00.000Z',
  status: 'queued',
  errorMessage: null,
  finishedAt: null,
}

test('outside playlist coverage waits for a stored listing and labels snapshot albums', async () => {
  const html = drawerOf(
    await render(
      'playlist=playlist-1&tab=coverage',
      { ...publicPlaylist(null), publicSnapshot: true },
      undefined,
      undefined,
      undefined,
      (client) => seedPublicSource(client),
    ),
  )
  assert.match(html, /Load tracks to see coverage\./)
  assert.match(html, /ds-stat-label">albums</)
  assert.doesNotMatch(html, /ds-stat-label">library albums</)
})

test('public playlist refresh and snapshot use the selected provider cooldown', async () => {
  for (const tab of ['sources', 'overview']) {
    const html = drawerOf(
      await render(
        'playlist=playlist-1&tab=' + tab,
        { ...publicPlaylist(null), publicSnapshot: true },
        undefined,
        undefined,
        undefined,
        (client) => {
          seedPublicSource(client, queuedRead)
          seedCooldown(client, 'social-fetch', 'Listing cooldown')
        },
      ),
    )
    assert.match(
      html,
      /title="Listing cooldown\nOpen job: (Refresh playlist|Read playlist from Social Fetch)"/,
    )
    assert.match(
      html,
      /aria-label="Waiting\. Open job: (Refresh playlist|Read playlist from Social Fetch)"/,
    )
  }
})

test('a queued placement read reflects the Soundcharts cooldown while a request is pending', () => {
  const path = '/fixture/placements'
  function Placement() {
    const read = useSoundchartsRead({
      path,
      schema: SoundchartsPlacementPageSchema,
    })
    return (
      <SoundchartsFetchStatus
        read={{ ...read, requesting: true }}
        label="playlists"
      />
    )
  }
  const client = new QueryClient()
  try {
    client.setQueryData(
      soundchartsReadKey('http://localhost:4001', path),
      SoundchartsPlacementPageSchema.parse({
        configured: true,
        job: queuedRead,
        stale: true,
        observedAt: null,
        items: [],
        nextOffset: null,
      }),
    )
    seedCooldown(client, 'soundcharts', 'Placement cooldown')
    const html = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <ConfigContext.Provider
          value={{
            appUrl: 'http://localhost:3001',
            apiBaseUrl: 'http://localhost:4001',
          }}
        >
          <Placement />
        </ConfigContext.Provider>
      </QueryClientProvider>,
    )
    assert.match(
      html,
      /aria-label="Waiting\. Open job: Check Soundcharts for playlists" href="\/jobs\/read-public"/,
    )
  } finally {
    client.clear()
  }
})

test('an imported public playlist keeps its source and Sync now in Sources, with no schedule', async () => {
  const html = drawerOf(
    await render(
      'playlist=playlist-1&tab=sources',
      publicPlaylist('spotify'),
      undefined,
      undefined,
      undefined,
      seedPublicSource,
    ),
  )
  const sync = html.indexOf('>Sync<')
  assert.ok(sync > 0, 'Sync section')
  assert.equal(html.match(/aria-label="Source"/g)?.length, 1)
  assert.ok(html.indexOf('aria-label="Source"') > sync, 'Source in Sync')
  assert.match(html, /<option value="social-fetch" selected="">Social Fetch</)
  assert.match(html, /<button[^>]*>Refresh<\/button>/)
  assert.match(html, /<button[^>]*aria-label="Sync now"[^>]*>Sync now</)
  assert.doesNotMatch(
    html,
    /aria-label="Schedule"|aria-label="Import playlist"|>Import playlist<|Next sync|not synced from Spotify/,
  )
})

test('an account-synced playlist keeps its schedule and account sync however it is opened', async () => {
  const synced = detail(
    PlaylistSummarySchema.parse({
      ...summary,
      sync: { ...summary.sync, job: null },
    }),
  )
  const appearsIn = encodeURIComponent(
    JSON.stringify([
      { kind: 'public-playlist', id: 'playlist-1', view: 'tab=sources' },
    ]),
  )
  for (const search of [
    'playlist=playlist-1&tab=sources',
    `inspect=${appearsIn}`,
  ]) {
    const html = drawerOf(
      await render(
        search,
        synced,
        undefined,
        undefined,
        undefined,
        seedPublicSource,
      ),
    )
    assert.match(html, /aria-label="Schedule"/, search)
    assert.match(html, /<button[^>]*aria-label="Sync now"[^>]*>Sync now</)
    assert.doesNotMatch(
      html,
      /aria-label="Source"|aria-label="Refresh"|can use its credits/,
      search,
    )
  }
  assert.equal(
    playlistSyncRequest(synced)?.path,
    '/api/v1/spotify/playlists/import',
  )
})

test('a public playlist not yet imported offers Import playlist in Sources and nothing in its header', async () => {
  const html = drawerOf(
    await render(
      'playlist=playlist-1&tab=sources',
      publicPlaylist(null),
      undefined,
      undefined,
      undefined,
      seedPublicSource,
    ),
  )
  const sync = html.indexOf('>Sync<')
  assert.ok(sync > 0, 'Sync section')
  assert.ok(html.indexOf('aria-label="Source"') > sync, 'Source in Sync')
  assert.ok(html.indexOf('>Refresh<') > sync, 'Refresh in Sync')
  assert.match(html, /<button[^>]*aria-label="Import playlist"[^>]*>Import/)
  assert.equal(html.match(/>Import playlist</g)?.length, 1)
  assert.doesNotMatch(html, /aria-label="Schedule"|Sync now/)
})

test('eligible public playlists have bounded loading and separate sync settings', async () => {
  const playlist = { ...publicPlaylist(null), publicSnapshot: true }
  const seed = (client: QueryClient) =>
    seedPublicSource(client, null, {
      syncSettings: { limit: 100, mode: 'new', schedule: 'off' },
    })
  const overview = drawerOf(
    await render(
      'playlist=playlist-1&tab=overview',
      playlist,
      undefined,
      undefined,
      undefined,
      seed,
    ),
  )
  assert.match(overview, /aria-label="Tracks to load"/)
  assert.match(overview, /<option value="100" selected="">First 100/)
  assert.match(overview, /Social Fetch · 2 credits for 100 tracks/)
  assert.match(overview, />Sync settings</)
  const sources = drawerOf(
    await render(
      'playlist=playlist-1&tab=sources',
      playlist,
      undefined,
      undefined,
      undefined,
      seed,
    ),
  )
  assert.match(sources, /aria-label="Track limit"/)
  assert.match(sources, /aria-label="Sync mode"/)
  assert.match(sources, /aria-label="Schedule"/)
  assert.match(
    sources,
    /<button[^>]*disabled=""[^>]*aria-label="Import playlist"/,
  )
  assert.match(sources, /Load tracks before the first sync/)
})

test('an Apple Music public snapshot can configure a sync without Spotify import actions', async () => {
  const playlist = {
    ...publicPlaylist(null),
    spotifyUrl: null,
    publicSnapshot: true,
    sync: { ...publicPlaylist(null).sync, publicImport: false },
  }
  const sources = drawerOf(
    await render(
      'playlist=playlist-1&tab=sources',
      playlist,
      undefined,
      undefined,
      undefined,
      (client) =>
        seedPublicSource(client, null, {
          syncSettings: { limit: 100, mode: 'new', schedule: 'daily' },
          selectedProvider: 'soundcharts',
          providers: [{ provider: 'soundcharts', unavailableReason: null }],
          source: {
            playlistId: 'playlist-1',
            name: 'Synthetic mix',
            platform: 'apple-music',
            storefront: null,
            curator: null,
            artworkUrl: null,
            sourceUrl: null,
          },
        }),
    ),
  )
  assert.match(sources, /aria-label="Track limit"/)
  assert.match(sources, /aria-label="Sync mode"/)
  assert.match(sources, /aria-label="Schedule"/)
  assert.doesNotMatch(sources, /aria-label="Source"|>Import playlist</)
})

test('the Tracks browser opens the same drawer and filters itself by the playlist', async () => {
  const { default: TrackBrowser } = await import('./track-browser')
  const html = drawerOf(
    await render(
      'playlist=playlist-1&item=track-9',
      detail(),
      undefined,
      <TrackBrowser />,
      '/tracks',
    ),
  )
  assert.match(
    html,
    /href="\/playlists\/playlist-1"><svg[\s\S]*?<\/svg>Open page/,
  )
  assert.match(html, /<button[^>]*role="menuitem"[^>]*>Add as filter<\/button>/)
  assert.match(html, /role="menuitem"[^>]*>Show in Tracks<\/a>/)
  assert.doesNotMatch(html, /Filter tracks|Filter albums/)
  assert.deepEqual(linkTargets(html, 'Opening track').at(-1), {
    kind: 'track',
    id: 'track-1',
  })
  assert.doesNotMatch(html, /aria-label="Track details"/)
})

test('Albums Browse offers Add as filter for a playlist; Films Browse does not', async () => {
  const { default: MediaBrowser } = await import('./media-browser')
  const albums = drawerOf(
    await render(
      detailEntryParams('/albums', new URLSearchParams(), [
        { kind: 'playlist', id: 'playlist-1' },
      ]).toString(),
      detail(),
      undefined,
      <AppRouterContext.Provider value={router}>
        <MediaBrowser mediaType="album" />
      </AppRouterContext.Provider>,
      '/albums',
    ),
  )
  assert.match(albums, /role="menuitem"[^>]*>Add as filter<\/button>/)
  const films = drawerOf(
    await render(
      detailEntryParams('/films', new URLSearchParams(), [
        { kind: 'playlist', id: 'playlist-1' },
      ]).toString(),
      detail(),
      undefined,
      <AppRouterContext.Provider value={router}>
        <MediaBrowser mediaType="film" />
      </AppRouterContext.Provider>,
      '/films',
    ),
  )
  assert.match(films, /role="menuitem"[^>]*>Show in Tracks<\/a>/)
  assert.doesNotMatch(films, /Add as filter/)
})

test('the scrobbles figure opens the Listening tab', async () => {
  const html = drawerOf(await render('playlist=playlist-1'))
  assert.match(
    html,
    /<div class="ds-detail-facts">[^]*?<a class="ds-fact-figure" data-workspace-href="\/playlists\/playlist-1\?tab=listening" data-workspace-label="Open Listening"[^>]*href="\/playlists\/playlist-1\?tab=listening"[^>]*>[^<]*<span class="ds-empty-value">–<\/span> scrobbles<\/a>/,
  )
})

test('the filter menu leaves out Show in Tracks while Metadata gaps is on', async () => {
  const html = drawerOf(
    await render(
      new URLSearchParams({
        playlist: 'playlist-1',
        [GAP_FILTER_PARAM]: gapFilterParam('playlist-1', { gap: 'missing' }),
      }).toString(),
    ),
  )
  assert.doesNotMatch(html, /Show in Tracks|aria-label="Filter options"/)
})

test('playlist data columns share sortable headers and column controls', async () => {
  const html = await render('')
  for (const label of ['Playlist', 'Type', 'Source', 'Tracks', 'Updated'])
    assert.match(
      html,
      new RegExp(`<button[^>]*title="Sort by ${label}"[^>]*>${label}`),
    )
  assert.match(html, /> Columns</)
  // Every column the page had stays available under Columns.
  for (const label of [
    'Owner',
    'In album library',
    'Albums',
    'Duration',
    'Imported',
    'Schedule',
    'Last checked',
    'Added to library',
    'Description',
    'Next import',
  ])
    assert.match(html, new RegExp(`/>${label}</label>`))
})

test('playlist entries expose sorting for every data column', async () => {
  const html = drawerOf(await render('playlist=playlist-1'))
  for (const view of ['Grid', 'List', 'Table'])
    assert.ok(html.includes(`aria-label="${view} view"`))
  for (const label of ['Title', 'Artists', 'Album', 'Duration', 'Added'])
    assert.match(html, new RegExp(`<button[^>]*>[^<]*${label}`))
  assert.match(html, /<span>Filters(?: · \d+)?<\/span>/)
  assert.match(html, /class="ds-toolbar"/)
  assert.match(
    html,
    /<button class="ds-btn" data-icon="" type="button" aria-label="Sort descending"/,
  )
  assert.ok(
    html.indexOf('aria-label="Search playlist entries"') <
      html.indexOf('<thead>'),
  )
  assert.ok(html.indexOf('aria-label="Filter Type"') > html.indexOf('<thead>'))
  assert.doesNotMatch(html, /<select[^>]*aria-label="Entry type"/)
  assert.match(html, /aria-label="Resize details panel"/)
})

test('the playlist table has the Tracks Browse columns and cells, with Position and Added to playlist', async () => {
  const html = drawerOf(await render('playlist=playlist-1'))
  const table = html.match(/<table class="ds-table"[\s\S]*?<\/table>/)?.[0]
  assert.ok(table)
  const heads = [...table.matchAll(/<th[^>]*>([\s\S]*?)<\/th>/g)].map(
    ([, cell = '']) =>
      cell
        .replace(/<span class="ds-th-resizer"[\s\S]*?<\/span>/g, '')
        .replace(/<[^>]+>/g, ''),
  )
  // The Type heading also holds its filter menu.
  const labels = heads
    .filter(Boolean)
    .map((head) => head.replace(/^Type.*/, 'Type'))
  assert.deepEqual(labels, [
    'Position',
    'Title',
    'Artists',
    'Album',
    'Type',
    'Duration',
    'Added to playlist',
    'Scrobbles',
    'Share',
    'Playlists',
    'Tags',
  ])
  // The title cell is Tracks Browse's: artwork, linked title and the play group.
  const title = table.match(
    /<span class="ds-cell-id">[\s\S]*?Opening track[\s\S]*?<\/span><\/td>/,
  )?.[0]
  assert.ok(title)
  assert.match(title, /class="ds-cell-title"/)
  assert.match(title, /class="bi-thumb-link"/)
  assert.match(title, /aria-label="Play Opening track/)
})

test('imported playlist rows format Position, Added to playlist and album entries as before', async () => {
  const base = detail()
  const playlist = PlaylistDetailSchema.parse({
    ...base,
    items: {
      ...base.items,
      items: base.items.items.map((entry) =>
        entry.kind === 'track' && entry.position === 1
          ? { ...entry, position: 1234 }
          : entry,
      ),
    },
  })
  const table = drawerOf(await render('playlist=playlist-1', playlist)).match(
    /<table class="ds-table"[\s\S]*?<\/table>/,
  )?.[0]
  assert.ok(table)
  assert.match(table, /<td[^>]*class="[^"]*ds-muted[^"]*"[^>]*>1,234<\/td>/)
  const addedAt = '2026-01-01T00:00:00.000Z'
  assert.ok(
    table.includes(
      `<time dateTime="${addedAt}" title="${formatDateTime(addedAt)}">${formatDate(addedAt)}</time>`,
    ),
  )
  // An album entry's artists keep their full text on hover.
  assert.match(
    table,
    /<div class="secondary-cell-text" title="Album artist">Album artist<\/div>/,
  )
})

test("an album entry's release date is formatted as a date", () => {
  const releaseDate = '2019-05-03'
  const html = renderToStaticMarkup(
    <TrackEntryCell
      entryPlaylist={{ kind: 'imported', id: 'playlist-1' }}
      column={{
        key: 'releaseDate',
        label: 'Released',
        width: 110,
        sortable: true,
      }}
      entry={{
        kind: 'album',
        position: 1,
        addedAt: null,
        album: {
          id: 'album-2',
          title: 'Member album',
          artists: ['Album artist'],
          artworkUrl: null,
          releaseDate,
          spotifyUrl: null,
        },
      }}
      groupedAlbums
      filtering={{ onFilter: () => undefined }}
    />,
  )
  assert.equal(
    html,
    `<time dateTime="${releaseDate}">${formatDate(releaseDate)}</time>`,
  )
})

test('grouped album cards, which have no tags, leave no room for a tags line', async () => {
  const playlist = detail({ ...summary, presentation: 'albums' })
  const html = drawerOf(await render('playlist=playlist-1', playlist))
  const rows = html.match(/grid-auto-rows:([\d.]+)px/)?.[1]
  assert.ok(rows, 'grid rows')
  const height = (density: GridDensity, tags: boolean) => {
    const grid = mediaGridGeometry({
      width: 480,
      mediaType: 'album',
      density,
      tagsBelowArtwork: tags,
    })
    return grid.rowHeight - grid.gap
  }
  const densities = gridDensities
  assert.ok(
    densities.some(
      (density) => Math.abs(height(density, false) - Number(rows)) < 0.01,
    ),
    rows,
  )
  assert.ok(
    densities.every(
      (density) => Math.abs(height(density, true) - Number(rows)) >= 0.01,
    ),
    rows,
  )
})

test('playlist grid and list keep artwork, playback, navigation, and the visible result window', async () => {
  const entries = detail().items.items.map((entry, index) => {
    const artworkUrl = `https://example.test/${entry.kind}-${index}.jpg`
    const item =
      entry.kind === 'track'
        ? { ...entry, track: { ...entry.track, artworkUrl } }
        : { ...entry, album: { ...entry.album, artworkUrl } }
    return { index, item: { index, key: trackEntryKey(entry), entry: item } }
  })
  const views: ('grid' | 'list')[] = ['grid', 'list']
  for (const view of views) {
    const label = view === 'grid' ? 'Grid' : 'List'
    const html = await render(
      'playlist=playlist-1',
      detail(),
      { ...idlePlaybackState, enabled: true, connection: 'connected' },
      <TrackEntriesTable
        playlistId="playlist-1"
        scope="playlist"
        view={view}
        maxScrobbles={24}
        onViewChange={() => {}}
        window={{
          slots: [...entries, { index: 3, item: null }],
          total: 684,
          rowHeight: 64,
          height: 684 * 64,
          columns: view === 'grid' ? 2 : 1,
          density: 'standard',
          gap: 0,
          padTop: 0,
          padBottom: 0,
          scroller: () => {},
          onScroll: () => {},
        }}
        search="Fixture"
        onSearch={() => {}}
        sortBy="position"
        direction="asc"
        onSort={() => {}}
        kindFilter={{ value: [], onChange: () => {} }}
        empty="No tracks."
      />,
    )
    const cards = html.slice(0, html.indexOf('aria-label="Playlist details"'))
    assert.match(
      cards,
      new RegExp(`aria-pressed="true" aria-label="${label} view"`),
    )
    assert.match(
      cards,
      /aria-label="Search playlist entries"[^>]*value="Fixture"/,
    )
    assert.match(cards, /aria-label="Sort by"/)
    assert.match(cards, /<span>Filters(?: · \d+)?<\/span>/)
    assert.match(cards, /aria-posinset="3" aria-setsize="684"/)
    if (view === 'list') {
      assert.match(cards, /aria-valuetext="12 scrobbles, most played track 24"/)
      assert.match(cards, /aria-valuetext="6 scrobbles, most played track 24"/)
    } else assert.doesNotMatch(cards, /data-meter=/)
    assert.match(cards, /class="ds-(?:card|row)" aria-hidden="true"/)
    assert.doesNotMatch(cards, /<table|Visible columns/)
    assert.match(cards, /src="https:\/\/example\.test\/track-0\.jpg"/)
    assert.match(cards, /src="https:\/\/example\.test\/album-2\.jpg"/)
    const play = cards.indexOf('Play Opening track')
    assert.ok(play >= 0 && play < cards.indexOf('Add Opening track to queue'))
    assert.deepEqual(linkTargets(cards, 'Opening track'), [
      { kind: 'playlist', id: 'playlist-1' },
      { kind: 'track', id: 'track-1' },
    ])
    assert.deepEqual(linkTargets(cards, 'Member album').at(-1), {
      kind: 'album',
      id: 'album-2',
    })
  }
})

test('a playback return URL restores the playlist table search and sorting', async () => {
  const params = new URLSearchParams({
    playlist: 'playlist-1',
    playlistView: playlistEntryViewParam('playlist-1', {
      ...playlistEntryView(null, 'playlist-1'),
      sortBy: 'title',
      direction: 'desc',
      q: 'Fixture',
      kinds: ['track'],
    }),
  })
  const html = drawerOf(await render(params.toString()))
  assert.match(html, /aria-label="Search playlist entries"[^>]*value="Fixture"/)
  assert.match(html, /aria-sort="descending"><div[^>]*><button[^>]*>Title/)
  assert.match(html, /matching entries/)
})

test('the playlist list links to Browse with its own search, order and view', async () => {
  const params = new URLSearchParams({
    playlist: 'playlist-1',
    playlistView: playlistEntryViewParam('playlist-1', {
      ...playlistEntryView(null, 'playlist-1'),
      sortBy: 'title',
      direction: 'desc',
      q: 'Fixture',
    }),
  })
  const html = drawerOf(await render(params.toString()))
  const href = html.match(/href="([^"]+)"[^>]*>Show in Tracks<\/a>/)?.[1]
  assert.ok(href)
  const url = new URL(href.replaceAll('&amp;', '&'), 'http://localhost')
  assert.equal(url.pathname, '/tracks')
  assert.deepEqual(JSON.parse(url.searchParams.get('filters') ?? ''), [
    { field: 'playlist', value: summary.name, mode: 'required' },
  ])
  assert.equal(url.searchParams.get('q'), 'Fixture')
  assert.equal(url.searchParams.get('sortBy'), 'title')
  assert.equal(url.searchParams.get('direction'), 'desc')
  assert.equal(url.searchParams.get('view'), 'table')

  const albums = drawerOf(
    await render(
      'playlist=playlist-1',
      detail({ ...summary, presentation: 'albums' }),
    ),
  )
  assert.match(albums, /href="\/albums\?[^"]+"[^>]*>Show in Albums<\/a>/)
  assert.doesNotMatch(albums, /Show in Tracks/)
})

test('a playlist inspector link restores Details independently of the workspace view', async () => {
  const entry: DetailEntry = {
    kind: 'playlist',
    id: summary.id,
    view: new URLSearchParams({
      view: 'list',
      playlistView: playlistEntryViewParam(summary.id, {
        ...playlistEntryView(null, summary.id),
        sortBy: 'title',
        direction: 'desc',
      }),
    }).toString(),
  }
  const params = detailEntryParams(
    '/playlists',
    new URLSearchParams({ view: 'grid' }),
    [entry],
  )
  const html = drawerOf(await render(params.toString()))
  assert.match(html, /aria-pressed="true" aria-label="List view"/)
  assert.match(html, /aria-label="Sort by: Title"/)
  assert.deepEqual(linkTargets(html, 'Opening track'), [
    entry,
    { kind: 'track', id: 'track-1' },
  ])
  assert.doesNotMatch(html, /<table/)
})

test('overlapping playlist pages reserve duplicate row space and keep playback offsets', () => {
  const page = detail()
  const first = page.items.items[0]
  const second = page.items.items[1]
  const third = page.items.items[2]
  assert.ok(first)
  assert.ok(second)
  assert.ok(third)
  const slots = [first, second, second, third].map((entry, index) => ({
    index,
    item: { entry, key: trackEntryKey(entry), index },
  }))
  const rows = playlistWindowSlots(slots)
  assert.deepEqual(
    rows.map(({ index, item }) => [index, item?.index ?? null]),
    [
      [0, 0],
      [1, 1],
      [2, null],
      [3, 3],
    ],
  )
  assert.equal(rows[3]?.item?.entry, third)
})

function renderView(
  client: QueryClient,
  id: string,
  tab: PlaylistTab = 'overview',
) {
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <ConfigContext.Provider
        value={{
          appUrl: 'http://localhost:3001',
          apiBaseUrl: 'http://localhost:4001',
        }}
      >
        <AppRouterContext.Provider value={testRouter}>
          <PathnameContext.Provider value={`/playlists/${id}`}>
            <SearchParamsContext.Provider value={new URLSearchParams()}>
              <PlaylistDetailView
                id={id}
                tab={tab}
                onTabChange={() => undefined}
              />
            </SearchParamsContext.Provider>
          </PathnameContext.Provider>
        </AppRouterContext.Provider>
      </ConfigContext.Provider>
    </QueryClientProvider>,
  )
}

/** The playlist's directory row, with values that differ from its record. */
const listRow = {
  ...summary,
  name: 'Listed mix',
  description: 'Listed description',
  trackCount: 7,
  linkedTrackCount: 6,
  albumCount: 0,
  origin: 'imported',
  itemCount: 7,
}

/** Caches a Playlists directory page holding the row, fetched after any write settled. */
function seedRow(client: QueryClient) {
  client.setQueryData(
    ['playlists', 'browse', { library: 'tracks', q: '' }, 'name', 'asc', 1],
    { items: [listRow], page: 1, size: 100, hasMore: false },
    { updatedAt: Math.max(Date.now(), libraryWriteState().settledAt) + 1 },
  )
}

/** Lets pending promises and response bodies settle. */
async function flush() {
  for (let turn = 0; turn < 5; turn += 1)
    await new Promise((resolve) => setImmediate(resolve))
}

const writeControls =
  /<button|role="tab"|aria-label="More actions"|aria-label="Play |Sync now|Playlist type/

test('a cached list row shows at once while the playlist loads, without controls that act', () => {
  const client = new QueryClient()
  seedRow(client)
  const html = renderView(client, summary.id)
  assert.match(html, /<h2 class="ds-detail-title">Listed mix<\/h2>/)
  assert.match(html, /from Spotify · by Example owner/)
  assert.match(html, /<span>7 tracks<\/span>/)
  assert.match(
    html,
    /href="https:\/\/open\.spotify\.com\/playlist\/1234567890ABCDEFGHIJKL"/,
  )
  // Scrobbles does not open Listening until the tabs come with the record.
  assert.match(
    html,
    /<div class="ds-detail-facts"><span>7 tracks<\/span><span>7 min<\/span><span class="ds-fact-figure"><span class="ds-empty-value">–<\/span> scrobbles<\/span><span class="ds-fact-figure">Last played <span class="ds-empty-value">–<\/span><\/span><\/div>/,
  )
  assert.doesNotMatch(html, /ds-stats|linked tracks/)
  assert.match(
    html,
    /<h3>About<\/h3>[\s\S]*<p class="dtl-text">Listed description<\/p>/,
  )
  assert.match(
    html,
    /role="status" aria-label="Loading the rest of this playlist"/,
  )
  assert.doesNotMatch(html, writeControls)
  assert.doesNotMatch(html, /aria-label="Loading playlist"|Latest import/)
  assert.equal(client.getQueryData(['playlist', summary.id]), undefined)
  assert.equal(network.mock.callCount(), 0)
})

test("the API's record replaces the placeholder and brings the controls", () => {
  const client = new QueryClient()
  seedRow(client)
  client.setQueryData(['playlist', summary.id], detail())
  const html = renderView(client, summary.id)
  assert.match(html, /<h2 class="ds-detail-title">Synthetic mix<\/h2>/)
  assert.match(html, /<span>2 tracks<\/span>/)
  assert.doesNotMatch(html, /Listed mix|Listed description|Loading the rest/)
  assert.match(
    html,
    /<div class="ds-detail-facts"><span>2 tracks<\/span><span>7 min<\/span><a class="ds-fact-figure"[^>]*>[^<]*<span class="ds-empty-value">–<\/span> scrobbles<\/a><span class="ds-fact-figure">Last played <span class="ds-empty-value">–<\/span><\/span><\/div>/,
  )
  assert.doesNotMatch(html, /ds-stats|Updated 2/)
  assert.match(html, /role="tab"/)
  assert.match(html, /aria-label="More actions"/)
  assert.match(html, /aria-label="Play Synthetic mix/)
})

test('the Coverage tab starts with the library albums and linked tracks', () => {
  const client = new QueryClient()
  client.setQueryData(['playlist', summary.id], detail())
  const html = renderView(client, summary.id, 'coverage')
  assert.match(
    html,
    /role="tabpanel"[^>]*><section class="ds-section" data-flush=""><div class="ds-stats"><div class="ds-stat"><span class="ds-stat-value">\d+<\/span><span class="ds-stat-label">library albums<\/span><\/div><div class="ds-stat"><span class="ds-stat-value">1<\/span><span class="ds-stat-label">linked tracks<\/span><\/div><\/div><\/section>/,
  )
})

test('a failed request keeps the row with a notice and Retry, and Retry shows the record', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  // The view stays mounted after a failure; a fresh static render must not refetch.
  const client = new QueryClient({
    defaultOptions: { queries: { retryOnMount: false } },
  })
  seedRow(client)
  let answer: 'fail' | 'record' = 'fail'
  const fetches = t.mock.method(globalThis, 'fetch', async () =>
    answer === 'fail'
      ? Response.json({ statusCode: 500, message: 'Failed' }, { status: 500 })
      : Response.json({ statusCode: 200, message: 'OK', data: detail() }),
  )
  assert.match(renderView(client, summary.id), /Loading the rest/)
  const query = client
    .getQueryCache()
    .find({ queryKey: ['playlist', summary.id], exact: true })
  assert.ok(query)
  const failed = query.fetch().catch(() => undefined)
  for (let step = 0; step < 10; step += 1) {
    await flush()
    t.mock.timers.tick(1000)
  }
  await failed
  assert.equal(query.state.status, 'error')
  assert.equal(fetches.mock.callCount(), 4)
  const html = renderView(client, summary.id)
  assert.match(html, /<h2 class="ds-detail-title">Listed mix<\/h2>/)
  assert.match(html, /<p class="dtl-text">Listed description<\/p>/)
  assert.match(html, /Could not load the rest of this playlist\./)
  assert.match(html, />Retry<\/button>/)
  assert.doesNotMatch(html, /aria-label="Loading/)

  answer = 'record'
  const retried = query.fetch()
  await flush()
  await retried
  const loaded = renderView(client, summary.id)
  assert.match(loaded, /<h2 class="ds-detail-title">Synthetic mix<\/h2>/)
  assert.doesNotMatch(loaded, /Could not load the rest|Listed mix/)
})

test('a request that never answers ends in the failure state after the time limit', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const client = new QueryClient({
    defaultOptions: { queries: { retryOnMount: false } },
  })
  seedRow(client)
  const fetches = t.mock.method(
    globalThis,
    'fetch',
    (_url: string, init: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        const signal = init.signal
        signal?.addEventListener('abort', () => reject(signal.reason))
      }),
  )
  renderView(client, summary.id)
  const query = client
    .getQueryCache()
    .find({ queryKey: ['playlist', summary.id], exact: true })
  assert.ok(query)
  const request = query.fetch().catch(() => undefined)
  await flush()
  t.mock.timers.tick(DETAIL_REQUEST_TIMEOUT_MS)
  await flush()
  await request
  assert.equal(query.state.status, 'error')
  assert.equal(query.state.error?.name, 'TimeoutError')
  assert.equal(query.options.networkMode, 'always')
  assert.equal(fetches.mock.callCount(), 1)
  const html = renderView(client, summary.id)
  assert.match(html, /Listed mix/)
  assert.match(html, /Could not load the rest of this playlist\./)
  assert.doesNotMatch(html, /aria-label="Loading/)
})

test('without a local row the loading and error states are unchanged', async () => {
  const pending = renderView(new QueryClient(), summary.id)
  assert.match(pending, /role="status" aria-label="Loading playlist"/)
  assert.doesNotMatch(pending, /Loading the rest/)
  const client = new QueryClient({
    defaultOptions: { queries: { retryOnMount: false } },
  })
  await client
    .prefetchQuery({
      queryKey: ['playlist', summary.id],
      queryFn: () => Promise.reject(new Error('Request failed')),
      retry: false,
    })
    .catch(() => undefined)
  const failed = renderView(client, summary.id)
  assert.match(failed, /Could not load this playlist/)
  assert.doesNotMatch(failed, /Could not load the rest/)
})

test('a library playlist row in the directory is not shown as an imported playlist', () => {
  const client = new QueryClient()
  client.setQueryData(
    ['playlists', 'browse', { library: 'tracks', q: '' }, 'name', 'asc', 1],
    {
      items: [
        {
          ...listRow,
          origin: 'library',
          type: 'playlist',
          library: 'tracks',
          view: null,
          updatedAt: '2026-01-05T00:00:00.000Z',
        },
      ],
      page: 1,
      size: 100,
      hasMore: false,
    },
    { updatedAt: Math.max(Date.now(), libraryWriteState().settledAt) + 1 },
  )
  const html = renderView(client, summary.id)
  assert.doesNotMatch(html, /Listed mix/)
  assert.match(html, /aria-label="Loading playlist"/)
})
