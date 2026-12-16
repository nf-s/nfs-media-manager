import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { JobBatchEntry } from '@repo/schemas/job'
import { MUSICBRAINZ_SERIES_SHADOWS_TASK } from '@repo/schemas/musicbrainz-series-shadows'
import { ProviderOverviewItemSchema } from '@repo/schemas/provider'
import { SPOTIFY_TRACK_SEARCH_TASK } from '@repo/schemas/spotify-track-search'
import { SONOVAULT_TRACK_LOOKUP_TASK } from '@repo/schemas/sonovault'
import { SONOVAULT_ALBUM_LOOKUP_TASK } from '@repo/schemas/sonovault-album'
import { SPOTIFY_PLAYLIST_IMPORT_TASK } from '@repo/schemas/tracks'
import {
  SOUNDCHARTS_PLACEMENTS_TASK,
  SOUNDCHARTS_SNAPSHOT_TASK,
} from '@repo/schemas/soundcharts'
import {
  batchResult,
  batchStatus,
  batchTarget,
  batchTitle,
  formatWhen,
  jobBatchHref,
  jobResult,
  jobStatus,
  jobTitle,
  spotifyTrackSearchResult,
} from './job-entries'
import {
  isBlockingWait,
  providerQueueStatus,
  waitingLabel,
} from './provider-health'
import { providerNeedsAttention } from './provider-overview'

const now = new Date('2026-11-16T12:00:00')
const batch: JobBatchEntry = {
  kind: 'batch',
  batchId: 'batch-1',
  provider: null,
  providers: ['first', 'second'],
  mediaType: null,
  label: null,
  importId: null,
  total: 1,
  matching: 1,
  queued: 1,
  running: 0,
  succeeded: 0,
  failed: 0,
  cancelled: 0,
  createdAt: '2026-11-16T00:00:00.000Z',
  startedAt: null,
  finishedAt: null,
  waiting: { reason: 'queued', until: null, detail: 'Waiting its turn' },
}

test('names Soundcharts playlist jobs by operation and subject', () => {
  assert.equal(
    jobTitle({
      options: { task: SOUNDCHARTS_PLACEMENTS_TASK, platform: 'apple-music' },
      subject: { title: 'Fixture Recording', artists: 'Fixture Artist' },
      items: [],
    }),
    'Soundcharts playlist placements · Apple Music · Fixture Recording — Fixture Artist',
  )
  assert.equal(
    jobTitle({
      options: { task: SOUNDCHARTS_SNAPSHOT_TASK },
      subject: { title: 'Fixture Playlist', artists: null },
      items: [],
    }),
    'Soundcharts playlist snapshot · Fixture Playlist',
  )
  assert.equal(
    jobTitle({ options: { task: SOUNDCHARTS_SNAPSHOT_TASK }, items: [] }),
    'Soundcharts playlist snapshot',
  )
  assert.equal(
    batchTitle({ label: null, task: SOUNDCHARTS_PLACEMENTS_TASK }),
    'Soundcharts playlist placements',
  )
})

test('queued work waits only when a provider blocks it', () => {
  assert.equal(isBlockingWait('queued'), false)
  assert.equal(isBlockingWait('concurrency'), false)
  assert.equal(isBlockingWait(null), false)
  assert.equal(isBlockingWait('cooldown'), true)
  assert.equal(batchStatus(batch), 'queued')
  assert.equal(
    batchStatus({
      ...batch,
      waiting: { reason: 'budget', until: null, detail: 'Budget used' },
    }),
    'waiting',
  )
  assert.equal(batchStatus({ ...batch, running: 1 }), 'running')
  assert.equal(batchStatus({ ...batch, queued: 0, failed: 1 }), 'failed')
  assert.equal(batchStatus({ ...batch, queued: 0, succeeded: 1 }), 'done')
  assert.equal(
    jobStatus({
      status: 'queued',
      waiting: { reason: 'paused', until: null, detail: 'Paused' },
    }),
    'waiting',
  )
  assert.equal(jobStatus({ status: 'succeeded', waiting: null }), 'done')
})

test('batch cells name the count and say when work resumes and what failed', () => {
  assert.equal(batchTarget(batch), '1 job')
  assert.equal(batchTarget({ total: 1200, mediaType: 'album' }), '1,200 albums')
  assert.equal(
    batchResult(
      {
        ...batch,
        failed: 2,
        waiting: {
          reason: 'cooldown',
          until: '2026-11-16T14:20:00',
          detail: 'Cooling down',
        },
      },
      now,
    ),
    'Resumes 14:20 · 2 failed',
  )
  assert.equal(
    waitingLabel({
      reason: 'not-configured',
      until: null,
      detail: 'No plugin',
    }),
    'No plugin',
  )
})

test('past times read as clock time today and a date before', () => {
  assert.equal(formatWhen('2026-11-16T09:05:00', now), '09:05')
  assert.equal(formatWhen('2026-11-15T09:05:00', now), '15 Nov 2026')
})

test('failed and cancelled results use the inspector headline and keep the stored error', () => {
  const job: Parameters<typeof jobResult>[0] = {
    status: 'failed',
    items: [],
    options: {},
    errorMessage: 'ProviderRequestError: Request failed (HTTP 401)',
  }
  const summary = {
    headline: 'The provider denied access',
    code: null,
    retryAt: null,
    actions: [],
  }
  assert.equal(jobResult({ ...job, summary }), summary.headline)
  assert.equal(
    jobResult({
      ...job,
      status: 'cancelled',
      summary: { ...summary, headline: 'Cancelled by user' },
    }),
    'Cancelled by user',
  )
  assert.equal(jobResult(job), 'Request failed (HTTP 401)')
  assert.equal(
    jobResult({
      ...job,
      summary: { ...summary, headline: 'Error: Request stopped' },
    }),
    'Request stopped',
  )
  assert.equal(
    job.errorMessage,
    'ProviderRequestError: Request failed (HTTP 401)',
  )
})

test('generated retry times use local dates without rewriting raw evidence', () => {
  const at = new Date(2026, 7, 15, 14, 20).toISOString()
  const message = `Request ${at}. Retry after ${at}. Stored videos are kept; the schedule resumes the sync after ${at}.`
  const job: Parameters<typeof jobResult>[0] = {
    status: 'failed',
    items: [],
    options: {},
    errorMessage: message,
  }
  assert.equal(
    jobResult(job),
    `Request ${at}. Retry after 15 Aug 2026 14:20. Stored videos are kept; the schedule resumes the sync after 15 Aug 2026 14:20.`,
  )
  assert.equal(job.errorMessage, message)
  assert.equal(
    jobResult({ ...job, errorMessage: `Provider is cooling down until ${at}` }),
    'Provider is cooling down until 15 Aug 2026 14:20',
  )
})

test('provider health identifies blocked queues and providers needing the owner', () => {
  const provider = ProviderOverviewItemSchema.parse({
    id: 'fixture',
    name: 'Fixture',
    description: 'Synthetic',
    group: 'metadata',
    roles: ['album'],
    connection: { state: 'connected', method: 'key', detail: null },
    queue: {
      state: 'waiting',
      reason: 'cooldown',
      until: '2026-11-16T14:20:00.000Z',
      detail: 'Cooling down',
    },
    jobs: { queued: 38, running: 0, failed: 2, attention: 2 },
    lastSuccessAt: null,
    requests24h: Array.from({ length: 24 }, () => 0),
    budget: null,
    runsOn: 'server',
    worker: null,
    concurrency: 1,
  })
  const idle = ProviderOverviewItemSchema.parse({
    ...provider,
    queue: { state: 'idle', reason: null, until: null, detail: null },
    jobs: { queued: 0, running: 0, failed: 0, attention: 0 },
  })
  assert.equal(providerQueueStatus(provider, now).state, 'waiting')
  assert.match(providerQueueStatus(provider, now).label, /^Until /)
  assert.deepEqual(providerQueueStatus(idle, now), {
    state: 'done',
    label: 'Idle',
    title: undefined,
  })
  // A queue held back by a cooldown needs a look, as on the Providers page.
  assert.equal(providerNeedsAttention(provider), true)
  assert.equal(providerNeedsAttention(idle), false)
  assert.equal(
    providerNeedsAttention({
      ...idle,
      connection: { state: 'needs-key', method: 'key', detail: null },
    }),
    true,
  )
})

test('a job links to its batch only when it has one', () => {
  assert.equal(
    jobBatchHref({ options: { batchId: 'batch 1' } }),
    '/jobs?batchId=batch%201',
  )
  assert.equal(jobBatchHref({ options: {} }), null)
  assert.equal(jobBatchHref({ options: { batchId: 7 } }), null)
  assert.equal(
    jobBatchHref({
      options: { task: SPOTIFY_TRACK_SEARCH_TASK, batchId: 'batch 1' },
    }),
    '/jobs?batchId=batch%201&mediaType=track',
  )
})

test('Spotify track search jobs show the saved candidate count', () => {
  for (const { matchMethod, expected } of [
    { matchMethod: 'automatic', expected: 'Matched automatically' },
    { matchMethod: 'manual', expected: 'Match confirmed' },
  ]) {
    assert.equal(
      spotifyTrackSearchResult({
        options: {
          task: SPOTIFY_TRACK_SEARCH_TASK,
          resultCount: 1,
          acceptedTrackId: 'linked-track',
          matchMethod,
        },
        status: 'succeeded',
      }),
      expected,
    )
  }
  assert.equal(
    spotifyTrackSearchResult({
      options: { task: SPOTIFY_TRACK_SEARCH_TASK, resultCount: 2 },
      status: 'succeeded',
    }),
    '2 Spotify matches',
  )
  assert.equal(
    spotifyTrackSearchResult({
      options: { task: SPOTIFY_TRACK_SEARCH_TASK },
      status: 'succeeded',
    }),
    'Search skipped',
  )
})

test('batch rows name the task their jobs run and count its units', () => {
  assert.equal(
    batchTitle({ label: 'Library import', task: null }),
    'Library import',
  )
  assert.equal(batchTitle({ label: null, task: null }), 'Metadata lookup')
  assert.equal(batchTitle({ label: null }), 'Batch')
  assert.equal(batchTitle({ label: null, task: 'unknown-task' }), 'Batch')
  assert.equal(
    batchTitle({ label: null, task: SONOVAULT_ALBUM_LOOKUP_TASK }),
    'Sonovault album lookup',
  )
  assert.equal(
    batchTitle({ label: null, task: SPOTIFY_TRACK_SEARCH_TASK }),
    'Spotify track search',
  )
  assert.equal(
    batchTitle({ label: null, task: MUSICBRAINZ_SERIES_SHADOWS_TASK }),
    'MusicBrainz series shadows',
  )
  assert.equal(
    batchTarget({
      total: 2,
      mediaType: null,
      task: MUSICBRAINZ_SERIES_SHADOWS_TASK,
    }),
    '2 windows',
  )
  assert.equal(
    batchTarget({
      total: 1200,
      mediaType: 'album',
      task: SONOVAULT_ALBUM_LOOKUP_TASK,
    }),
    '1,200 albums',
  )
  assert.equal(
    batchTarget({
      total: 12,
      mediaType: 'track',
      task: SONOVAULT_TRACK_LOOKUP_TASK,
    }),
    '12 lookups',
  )
  assert.equal(
    batchTarget({
      total: 4,
      mediaType: 'album',
      task: SPOTIFY_PLAYLIST_IMPORT_TASK,
    }),
    '4 playlists',
  )
})
