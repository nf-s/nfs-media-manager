import { SPOTIFY_PLAYLIST_ADD_TRACK_TASK } from '@repo/schemas/track-playlist-additions'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { LIBRARY_JOB_PROVIDER, type Job } from '@repo/schemas/job'
import { ALBUM_COLLECTION_SCAN_TASK } from '@repo/schemas/album-collections'
import {
  LASTFM_SCROBBLE_SYNC_TASK,
  LASTFM_SPOTIFY_SEARCH_TASK,
} from '@repo/schemas/lastfm'
import {
  LASTFM_PLAYLIST_EXPLORE_TASK,
  TIDAL_PLAYLIST_EXPLORE_TASK,
} from '@repo/schemas/playlist-explore'
import { PLAYLIST_OVERLAP_TASK } from '@repo/schemas/playlist-overlap'
import {
  SPOTIFY_PLAYLIST_ADD_ALBUM_TASK,
  SPOTIFY_PLAYLIST_LISTING_TASK,
  SPOTIFY_PLAYLIST_RECONCILIATION_TASK,
} from '@repo/schemas/tracks'
import {
  MIX_STATION_SYNC_TASKS,
  MixStationSchema,
  SPOTIFY_PODCAST_SYNC_TASK,
  type MixStation,
} from '@repo/schemas/subscriptions'
import { YOUTUBE_SYNC_TASK } from '@repo/schemas/youtube'
import {
  SONOVAULT_SIMILAR_LOOKUP_TASK,
  SONOVAULT_TRACK_LOOKUP_TASK,
} from '@repo/schemas/sonovault'
import { SONOVAULT_ALBUM_LOOKUP_TASK } from '@repo/schemas/sonovault-album'
import {
  LASTFM_SIMILAR_TASK,
  SPOTIFY_SIMILAR_LOOKUP_TASK,
  TIDAL_SIMILAR_TASK,
  TIDAL_TRACK_MATCH_TASK,
} from '@repo/schemas/tidal'
import { ARTIST_ENRICHMENT_TASK } from '@repo/schemas/artist-profiles'
import {
  activeJobProgressLabel,
  canDismissJob,
  canCancelJob,
  canRetryJob,
  isScrobbleSyncJob,
  isScrobbleSpotifySearchJob,
  isMixSyncJob,
  isSpotifyPodcastSyncJob,
  isSubscriptionSyncJob,
  isYoutubeSyncJob,
  jobTaskTitle,
  unfinishedJobItems,
  updateJobSelection,
} from './job-selection'

function jobItem(
  status: Job['status'],
  mediaItemId: string | null = 'film',
): Job['items'][number] {
  return {
    id: `item-${status}`,
    mediaItemId,
    mediaTitle: null,
    mediaType: 'film',
    provider: 'example',
    status,
    attemptCount: 1,
    message: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    startedAt: null,
    finishedAt: null,
  }
}

const failedJob: Job = {
  id: 'failed-job',
  provider: 'example',
  status: 'failed',
  createdAt: '2026-01-01T00:00:00.000Z',
  startedAt: null,
  finishedAt: null,
  errorMessage: null,
  scope: { mediaItemIds: ['film'], mediaType: 'film', limit: 5 },
  options: {},
  confirmBroadRun: false,
  items: [jobItem('failed')],
  logs: [],
}

test('artist enrichment jobs show their target and can be retried without media items', () => {
  const job: Job = {
    ...failedJob,
    items: [],
    options: {
      task: ARTIST_ENRICHMENT_TASK,
      artistId: 'fixture-artist',
      artistName: 'Fixture artist',
    },
  }
  assert.equal(jobTaskTitle(job), 'Artist enrichment · Fixture artist')
  assert.equal(canRetryJob(job), true)
  assert.equal(
    jobTaskTitle({ options: { task: ARTIST_ENRICHMENT_TASK } }),
    'Artist enrichment',
  )
})

test('album collection scans have a title and can retry without media items', () => {
  const job: Job = {
    ...failedJob,
    items: [],
    options: { task: ALBUM_COLLECTION_SCAN_TASK, collectionId: 'fixture' },
  }
  assert.equal(jobTaskTitle(job), 'Album collection scan')
  assert.equal(canRetryJob(job), true)
  assert.equal(canRetryJob({ ...job, status: 'cancelled' }), true)
  assert.equal(canRetryJob({ ...job, status: 'succeeded' }), false)
  assert.equal(
    canRetryJob({
      ...job,
      options: { ...job.options, retryJobId: 'fixture-retry' },
    }),
    false,
  )
})

test('retry includes running jobs; dismissal and cancellation keep distinct eligibility', () => {
  const statuses: Job['status'][] = [
    'queued',
    'running',
    'succeeded',
    'failed',
    'cancelled',
  ]
  for (const status of statuses) {
    const job = { ...failedJob, status }
    const eligible = status === 'failed' || status === 'cancelled'
    assert.equal(canRetryJob(job), eligible || status === 'running', status)
    assert.equal(canDismissJob(job), eligible, status)
    assert.equal(
      canCancelJob(job),
      status === 'queued' || status === 'running',
      status,
    )
  }
})

test('unfinished items count only failed or cancelled items with media IDs', () => {
  assert.equal(
    unfinishedJobItems({
      ...failedJob,
      items: [
        jobItem('failed'),
        jobItem('cancelled'),
        jobItem('succeeded'),
        jobItem('queued'),
        jobItem('running'),
        jobItem('failed', null),
        jobItem('cancelled', null),
        jobItem('failed', ''),
      ],
    }),
    2,
  )
  assert.equal(unfinishedJobItems({ ...failedJob, items: [] }), 0)
})

test('retry requires unfinished media items and no existing retry', () => {
  for (const items of [[], [jobItem('succeeded')], [jobItem('failed', null)]]) {
    assert.equal(canRetryJob({ ...failedJob, items }), false)
    assert.equal(canDismissJob({ ...failedJob, items }), true)
  }
  assert.equal(
    canRetryJob({ ...failedJob, items: [jobItem('cancelled')] }),
    true,
  )
  const retried = { ...failedJob, options: { retryJobId: 'retry-job' } }
  assert.equal(canRetryJob(retried), false)
  assert.equal(canDismissJob(retried), true)
})

test('valid dismissal prevents dismissing again without disabling retry', () => {
  const dismissed = {
    ...failedJob,
    options: {
      dismissal: { dismissedAt: '2026-01-01T00:00:00.000Z', userId: null },
    },
  }
  assert.equal(canDismissJob(dismissed), false)
  assert.equal(canRetryJob(dismissed), true)
  const invalidDismissals: Job['options'][string][] = [
    null,
    true,
    {},
    { dismissedAt: 'invalid', userId: null },
  ]
  for (const dismissal of invalidDismissals) {
    assert.equal(canDismissJob({ ...failedJob, options: { dismissal } }), true)
  }
})

const scrobbleSync: Job = {
  ...failedJob,
  id: 'scrobble-sync',
  provider: 'lastfm',
  scope: { mediaItemIds: [], mediaType: 'album', limit: 1 },
  options: { task: LASTFM_SCROBBLE_SYNC_TASK },
  items: [],
}

test('scrobble sync jobs have no items but keep retry, cancel and dismiss', () => {
  assert.equal(isScrobbleSyncJob(scrobbleSync), true)
  assert.equal(jobTaskTitle(scrobbleSync), 'Scrobble sync')
  assert.equal(isScrobbleSyncJob(failedJob), false)
  assert.equal(jobTaskTitle(failedJob), null)
  assert.equal(jobTaskTitle({ options: { task: 'other-task' } }), null)
  const playlistImport = {
    task: 'spotify-playlist-import',
    source: 'spotify',
    name: 'Morning',
  }
  assert.equal(
    jobTaskTitle({ options: playlistImport }),
    'Spotify playlist import · Morning',
  )
  assert.equal(
    jobTaskTitle({
      options: { task: 'spotify-playlist-import', source: 'spotify-liked' },
    }),
    'Spotify Liked Songs import',
  )
  assert.equal(
    canRetryJob({ ...failedJob, options: playlistImport, items: [] }),
    true,
  )
  assert.equal(unfinishedJobItems(scrobbleSync), 0)
  assert.equal(canRetryJob(scrobbleSync), true)
  assert.equal(canDismissJob(scrobbleSync), true)
  assert.equal(canRetryJob({ ...scrobbleSync, status: 'succeeded' }), false)
  assert.equal(
    canRetryJob({
      ...scrobbleSync,
      options: { ...scrobbleSync.options, retryJobId: 'next' },
    }),
    false,
  )
  for (const status of ['queued', 'running'] satisfies Job['status'][])
    assert.equal(canCancelJob({ ...scrobbleSync, status }), true, status)
})

test('YouTube subscription syncs are titled task jobs that resume on retry', () => {
  const sync: Job = {
    ...scrobbleSync,
    id: 'youtube-sync',
    provider: 'youtube',
    options: { task: YOUTUBE_SYNC_TASK },
  }
  assert.equal(isYoutubeSyncJob(sync), true)
  assert.equal(isSubscriptionSyncJob(sync), true)
  assert.equal(isScrobbleSyncJob(sync), false)
  assert.equal(isYoutubeSyncJob(scrobbleSync), false)
  assert.equal(isSubscriptionSyncJob(scrobbleSync), false)
  assert.equal(jobTaskTitle(sync), 'YouTube subscription sync')
  assert.equal(unfinishedJobItems(sync), 0)
  assert.equal(canRetryJob(sync), true)
  assert.equal(canRetryJob({ ...sync, status: 'cancelled' }), true)
  assert.equal(canRetryJob({ ...sync, status: 'succeeded' }), false)
  assert.equal(
    canRetryJob({ ...sync, options: { ...sync.options, retryJobId: 'next' } }),
    false,
  )
  assert.equal(canDismissJob(sync), true)
  assert.equal(canCancelJob({ ...sync, status: 'running' }), true)
})

test('Spotify podcast syncs are titled task jobs that resume on retry', () => {
  const sync: Job = {
    ...scrobbleSync,
    id: 'podcast-sync',
    provider: 'spotify',
    options: { task: SPOTIFY_PODCAST_SYNC_TASK },
  }
  assert.equal(isSpotifyPodcastSyncJob(sync), true)
  assert.equal(isSubscriptionSyncJob(sync), true)
  assert.equal(isYoutubeSyncJob(sync), false)
  assert.equal(jobTaskTitle(sync), 'Spotify podcast sync')
  assert.equal(canRetryJob(sync), true)
  assert.equal(canRetryJob({ ...sync, status: 'succeeded' }), false)
})

test('playlist listings, additions and link updates are titled, retryable task jobs', () => {
  const listing: Job = {
    ...scrobbleSync,
    id: 'playlist-listing',
    provider: 'spotify',
    options: { task: SPOTIFY_PLAYLIST_LISTING_TASK },
  }
  const addition: Job = {
    ...listing,
    id: 'playlist-addition',
    options: {
      task: SPOTIFY_PLAYLIST_ADD_ALBUM_TASK,
      albumTitle: 'Album fixture',
      playlistName: 'Synthetic mix',
    },
  }
  assert.equal(jobTaskTitle(listing), 'Spotify playlist list')
  assert.equal(
    jobTaskTitle(addition),
    'Add album to Spotify playlist · Album fixture to Synthetic mix',
  )
  assert.equal(
    jobTaskTitle({ options: { task: SPOTIFY_PLAYLIST_ADD_ALBUM_TASK } }),
    'Add album to Spotify playlist',
  )
  const trackAddition: Job = {
    ...addition,
    options: {
      task: SPOTIFY_PLAYLIST_ADD_TRACK_TASK,
      trackTitle: 'Track fixture',
      playlistName: 'Synthetic mix',
    },
  }
  assert.equal(
    jobTaskTitle(trackAddition),
    'Add track to Spotify playlist · Track fixture to Synthetic mix',
  )
  assert.equal(
    jobTaskTitle({ options: { task: SPOTIFY_PLAYLIST_ADD_TRACK_TASK } }),
    'Add track to Spotify playlist',
  )
  const links: Job = {
    ...listing,
    id: 'playlist-links',
    provider: LIBRARY_JOB_PROVIDER,
    options: {
      task: SPOTIFY_PLAYLIST_RECONCILIATION_TASK,
      playlistName: 'Synthetic mix',
    },
  }
  assert.equal(
    jobTaskTitle(links),
    'Update album and listening links · Synthetic mix',
  )
  for (const job of [listing, addition, trackAddition, links]) {
    assert.equal(canRetryJob(job), job === listing || job === links)
    assert.equal(canRetryJob({ ...job, status: 'succeeded' }), false)
    assert.equal(canDismissJob(job), true)
  }
})

test('active page-reading jobs show their page progress', () => {
  const running: Job = {
    ...scrobbleSync,
    status: 'running',
    options: {
      task: SPOTIFY_PLAYLIST_LISTING_TASK,
      progress: { pagesRead: 2, totalPages: 4 },
    },
  }
  assert.equal(activeJobProgressLabel(running), '2 of 4 pages')
  assert.equal(
    activeJobProgressLabel({
      ...running,
      options: {
        ...running.options,
        progress: { pagesRead: 1, totalPages: null },
      },
    }),
    '1 page',
  )
  assert.equal(
    activeJobProgressLabel({ ...running, status: 'succeeded' }),
    null,
  )
  assert.equal(activeJobProgressLabel(scrobbleSync), null)
})

const rows = ['a', 'b', 'c', 'd', 'e']

test('scrobble Spotify searches identify their target and keep task actions', () => {
  const search: Job = {
    ...scrobbleSync,
    provider: 'spotify',
    options: {
      task: LASTFM_SPOTIFY_SEARCH_TASK,
      artistName: 'Artist fixture',
      albumName: 'Album fixture',
    },
  }
  assert.equal(isScrobbleSpotifySearchJob(search), true)
  assert.equal(isScrobbleSyncJob(search), false)
  assert.equal(
    jobTaskTitle(search),
    'Spotify album search · Artist fixture — Album fixture',
  )
  assert.equal(
    jobTaskTitle({
      options: { task: LASTFM_SPOTIFY_SEARCH_TASK, albumName: {} },
    }),
    'Spotify album search',
  )
  assert.equal(canRetryJob(search), true)
  assert.equal(canDismissJob(search), true)
  assert.equal(canCancelJob({ ...search, status: 'running' }), true)
  assert.equal(canRetryJob({ ...search, status: 'succeeded' }), false)
  assert.equal(
    canRetryJob({
      ...search,
      options: { ...search.options, retryJobId: 'retry' },
    }),
    false,
  )
})

test('running jobs expose unfinished running and queued items for selected retry', () => {
  const running: Job = {
    ...failedJob,
    status: 'running',
    items: [jobItem('running'), jobItem('queued'), jobItem('succeeded')],
  }
  assert.equal(canRetryJob(running), true)
  assert.equal(unfinishedJobItems(running), 2)
})

test('ordinary click toggles one row without replacing other selections', () => {
  assert.deepEqual(updateJobSelection(['a'], rows, 'c', 'a', false, true), [
    'a',
    'c',
  ])
  assert.deepEqual(
    updateJobSelection(['a', 'c'], rows, 'c', 'a', false, false),
    ['a'],
  )
})

test('shift selects inclusive forward and reverse ranges', () => {
  assert.deepEqual(updateJobSelection(['b'], rows, 'd', 'b', true, true), [
    'b',
    'c',
    'd',
  ])
  assert.deepEqual(
    new Set(updateJobSelection(['d'], rows, 'b', 'd', true, true)),
    new Set(['b', 'c', 'd']),
  )
})

test('shift deselection removes only the inclusive range', () => {
  assert.deepEqual(updateJobSelection(rows, rows, 'd', 'b', true, false), [
    'a',
    'e',
  ])
  assert.deepEqual(updateJobSelection(rows, rows, 'b', 'd', true, false), [
    'a',
    'e',
  ])
})

test('shift ranges have no 100-job selection cap in either direction', () => {
  const ids = Array.from({ length: 251 }, (_, index) => `job-${index}`)
  assert.deepEqual(
    updateJobSelection([], ids, 'job-250', 'job-0', true, true),
    ids,
  )
  assert.deepEqual(
    updateJobSelection([], ids, 'job-0', 'job-250', true, true),
    ids,
  )
  assert.deepEqual(
    updateJobSelection(ids, ids, 'job-0', 'job-250', true, false),
    [],
  )
  assert.equal(
    updateJobSelection(ids, [...ids, 'next'], 'next', null, false, true).length,
    252,
  )
})

test('ineligible targets cannot be selected or deselected and inputs stay unchanged', () => {
  const selected = ['a', 'c']
  const eligible = ['a', 'b', 'd', 'e']
  for (const checked of [true, false]) {
    assert.deepEqual(
      updateJobSelection(selected, eligible, 'c', 'a', true, checked),
      selected,
    )
  }
  assert.deepEqual(
    updateJobSelection(selected, eligible, 'd', 'a', true, true),
    ['a', 'c', 'b', 'd'],
  )
  assert.deepEqual(selected, ['a', 'c'])
  assert.deepEqual(eligible, ['a', 'b', 'd', 'e'])
})

test('ranges follow current displayed IDs, skip ineligible jobs and preserve other choices', () => {
  assert.deepEqual(
    updateJobSelection(['e', 'a'], ['d', 'b', 'a'], 'd', 'a', true, true),
    ['e', 'a', 'd', 'b'],
  )
})

test('a missing anchor falls back to one row and a missing target does nothing', () => {
  assert.deepEqual(updateJobSelection([], rows, 'b', 'removed', true, true), [
    'b',
  ])
  assert.deepEqual(
    updateJobSelection(['a'], rows, 'removed', 'a', true, true),
    ['a'],
  )
})

test('station mix syncs are titled task jobs that resume on retry', () => {
  const titles: Record<MixStation, string> = {
    rinse: 'Rinse FM mix sync',
    nts: 'NTS mix sync',
    lotradio: 'The Lot Radio mix sync',
  }
  for (const station of MixStationSchema.options) {
    const title = titles[station]
    const sync: Job = {
      ...scrobbleSync,
      id: `${station}-sync`,
      provider: station,
      options: { task: MIX_STATION_SYNC_TASKS[station] },
    }
    assert.equal(isMixSyncJob(sync), true)
    assert.equal(isSubscriptionSyncJob(sync), false)
    assert.equal(jobTaskTitle(sync), title)
    assert.equal(canRetryJob(sync), true)
    assert.equal(canRetryJob({ ...sync, status: 'succeeded' }), false)
  }
  assert.equal(
    isMixSyncJob({ options: { task: SPOTIFY_PODCAST_SYNC_TASK } }),
    false,
  )
})

test('Playlist Explore lookup jobs name the playlist and cannot retry a confirmation', () => {
  const overlap = {
    ...failedJob,
    options: { task: PLAYLIST_OVERLAP_TASK, playlistTitle: 'Example mix' },
  }
  assert.equal(canRetryJob(overlap), false)
  assert.equal(jobTaskTitle(overlap), 'Find Spotify playlists · Example mix')
  const playlistMatch = {
    kind: 'playlist',
    id: 'fixture',
    title: 'Fixture list',
    receipt: 'a'.repeat(64),
  }
  for (const task of [
    SPOTIFY_SIMILAR_LOOKUP_TASK,
    SONOVAULT_SIMILAR_LOOKUP_TASK,
  ]) {
    const job = { ...failedJob, options: { task, playlistMatch } }
    assert.equal(canRetryJob(job), false)
    assert.equal(
      jobTaskTitle(job),
      task === SPOTIFY_SIMILAR_LOOKUP_TASK
        ? 'Spotify search · Fixture list'
        : 'Sonovault lookup · Fixture list',
    )
  }
})

test('Sonovault and TIDAL task jobs name their action and subject', () => {
  const subject = { title: 'Fixture Song', artists: 'Fixture Band' }
  const trackIds = Array.from({ length: 100 }, (_, index) => `track-${index}`)
  assert.equal(
    jobTaskTitle({
      options: {
        task: SONOVAULT_TRACK_LOOKUP_TASK,
        trackIds,
        inputType: 'spotify_id',
        refresh: false,
        trackTitle: 'Saved Song',
      },
      subject,
    }),
    'Sonovault track lookup · 100 selected tracks by Spotify ID · Fixture Song — Fixture Band, …',
  )
  assert.equal(
    jobTaskTitle({
      options: {
        task: SONOVAULT_TRACK_LOOKUP_TASK,
        trackIds: ['track-1'],
        inputType: 'isrc',
        refresh: true,
        trackTitle: 'Saved Song',
      },
    }),
    'Sonovault track refresh · 1 track by ISRC · Saved Song',
  )
  assert.equal(
    jobTaskTitle({
      options: {
        task: SONOVAULT_TRACK_LOOKUP_TASK,
        trackIds,
        inputType: 'track_name',
      },
      subject: null,
    }),
    'Sonovault track lookup · 100 selected tracks by artist and title',
  )
  assert.equal(
    jobTaskTitle({
      options: {
        task: SONOVAULT_ALBUM_LOOKUP_TASK,
        albumId: 'album-1',
        albumTitle: 'Saved Album',
      },
      subject: { title: 'Fixture Album', artists: 'Fixture Band' },
    }),
    'Sonovault album lookup · Fixture Album — Fixture Band',
  )
  assert.equal(
    jobTaskTitle({
      options: { task: SONOVAULT_ALBUM_LOOKUP_TASK, albumTitle: 'Saved Album' },
      subject: null,
    }),
    'Sonovault album lookup · Saved Album',
  )
  assert.equal(
    jobTaskTitle({
      options: { task: TIDAL_TRACK_MATCH_TASK, trackTitle: 'Saved Song' },
      subject,
    }),
    'TIDAL track match · Fixture Song — Fixture Band',
  )
  assert.equal(
    jobTaskTitle({
      options: { task: TIDAL_SIMILAR_TASK, kind: 'album', itemTitle: 'Saved' },
      subject: { title: 'Fixture Album', artists: null },
    }),
    'TIDAL similar albums · Fixture Album',
  )
  assert.equal(
    jobTaskTitle({
      options: { task: LASTFM_SIMILAR_TASK, itemTitle: 'Saved Song' },
      subject,
    }),
    'Last.fm similar tracks · Fixture Song — Fixture Band',
  )
  assert.equal(
    jobTaskTitle({
      options: { task: TIDAL_PLAYLIST_EXPLORE_TASK, playlistTitle: 'Saved' },
      subject: { title: 'Current mix', artists: null },
    }),
    'Read TIDAL lists · Current mix',
  )
  assert.equal(
    jobTaskTitle({
      options: { task: LASTFM_PLAYLIST_EXPLORE_TASK, playlistTitle: 'Saved' },
      subject: null,
    }),
    'Read Last.fm lists · Saved',
  )
  assert.equal(
    jobTaskTitle({
      options: {
        task: SPOTIFY_SIMILAR_LOOKUP_TASK,
        kind: 'track',
        codes: ['code-1', 'code-2'],
      },
      subject,
    }),
    'Spotify search · 2 similar tracks of Fixture Song — Fixture Band',
  )
  assert.equal(
    jobTaskTitle({
      options: {
        task: SONOVAULT_SIMILAR_LOOKUP_TASK,
        kind: 'track',
        tracks: [{}],
      },
      subject: null,
    }),
    'Sonovault lookup · 1 similar track',
  )
})
