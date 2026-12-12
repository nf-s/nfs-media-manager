import assert from 'node:assert/strict'
import { test } from 'node:test'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { JobIndicator } from '@repo/ui/components/ds/job-indicator'
import { jobStatus } from '@/utils/job-entries'
import { DetailInspectorProvider } from './detail-inspector-context'
import {
  BatchIndicator,
  JobStatusIndicator,
  SyncIndicator,
} from './job-indicator'
import { statusFilter, toggledStatusHref } from './jobs-health'

function render(node: React.ReactNode) {
  return renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <DetailInspectorProvider>{node}</DetailInspectorProvider>
    </QueryClientProvider>,
  )
}

test('one status mapping: a queued job waits only while its provider is blocked', () => {
  assert.equal(jobStatus({ status: 'succeeded' }), 'done')
  assert.equal(jobStatus({ status: 'running' }), 'running')
  assert.equal(jobStatus({ status: 'failed' }), 'failed')
  assert.equal(jobStatus({ status: 'cancelled' }), 'cancelled')
  assert.equal(jobStatus({ status: 'queued', waiting: null }), 'queued')
  for (const reason of ['queued', 'concurrency'] as const)
    assert.equal(jobStatus({ status: 'queued', waiting: { reason } }), 'queued')
  for (const reason of ['cooldown', 'paused', 'stopped'] as const)
    assert.equal(
      jobStatus({ status: 'queued', waiting: { reason } }),
      'waiting',
    )
  assert.equal(
    jobStatus({ status: 'running', waiting: { reason: 'cooldown' } }),
    'running',
  )
})

test('the indicator is a button with its state, count and the job it opens', () => {
  const html = renderToStaticMarkup(
    <JobIndicator state="running" count="9 of 12" name="Search tracks" batch />,
  )
  assert.match(html, /^<button type="button"/)
  assert.match(html, /class="ds-job"/)
  assert.match(
    html,
    /aria-label="Running, 9 of 12\. Open batch: Search tracks"/,
  )
  assert.match(html, /data-status="running" aria-hidden="true">Running</)
  assert.match(html, /class="ds-job-count" aria-hidden="true">9 of 12</)
  assert.match(html, /lucide-chevron-right/)
})

test('Never has no job: the same box, no chevron, not focusable', () => {
  const html = renderToStaticMarkup(
    <JobIndicator state="never" name="Sync scrobbles" />,
  )
  assert.match(html, /^<span class="ds-job" data-disabled="" role="img"/)
  assert.match(html, /aria-label="Never: Sync scrobbles"/)
  assert.doesNotMatch(html, /chevron|<button|<a /)
})

test('a job indicator opens the job in the inspector and says why it failed or waits', () => {
  const failed = render(
    <JobStatusIndicator
      job={{ jobId: 'job-1', status: 'failed', errorMessage: 'No result' }}
      name="Fetch rating"
    />,
  )
  assert.match(failed, /<a [^>]*class="ds-job"/)
  assert.match(failed, /href="[^"]*job-1[^"]*"/)
  assert.match(failed, /title="No result\nOpen job: Fetch rating"/)
  assert.match(failed, /aria-label="Failed\. Open job: Fetch rating"/)
  const waiting = render(
    <JobStatusIndicator
      job={{
        jobId: 'job-2',
        status: 'queued',
        waiting: {
          reason: 'cooldown',
          until: '2099-01-02T14:20:00.000Z',
          detail: 'Cooling down',
        },
      }}
      name="Fetch rating"
    />,
  )
  assert.match(waiting, /data-status="waiting" aria-hidden="true">Until /)
  assert.match(waiting, /title="Cooling down\nOpen job: Fetch rating"/)
  const none = render(<JobStatusIndicator job={null} name="Fetch rating" />)
  assert.match(none, /data-status="never"/)
})

test('queued rows share one provider read and use only blocks for their own provider', () => {
  const client = new QueryClient()
  try {
    client.setQueryData(['providers', 'overview', 'all'], {
      providers: [
        {
          id: 'held',
          queue: {
            reason: 'cooldown',
            detail: 'Source on cooldown',
            until: '2099-01-02T14:20:00.000Z',
          },
        },
        {
          id: 'busy',
          queue: {
            reason: 'concurrency',
            detail: 'Waiting for a running job',
            until: null,
          },
        },
      ],
    })
    const html = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <JobStatusIndicator
          provider="held"
          job={{ jobId: 'held-job', status: 'queued' }}
          name="Read albums"
        />
        <JobStatusIndicator
          provider="busy"
          job={{ jobId: 'busy-job', status: 'queued' }}
          name="Read films"
        />
        <JobStatusIndicator
          provider="absent"
          job={{ jobId: 'other-job', status: 'queued' }}
          name="Read tracks"
        />
        <JobStatusIndicator
          provider="held"
          job={{ jobId: 'known-job', status: 'queued', waiting: null }}
          name="Refresh"
        />
      </QueryClientProvider>,
    )
    assert.match(
      html,
      /title="Source on cooldown\nOpen job: Read albums" aria-label="Until [^"]+" href="\/jobs\/held-job"/,
    )
    for (const id of ['busy-job', 'other-job', 'known-job'])
      assert.match(
        html,
        new RegExp(`aria-label="Queued\\. Open job: [^"]+" href="/jobs/${id}"`),
      )
    assert.equal(client.getQueryCache().getAll().length, 1)
  } finally {
    client.clear()
  }
})

test('a batch indicator opens Jobs filtered to the batch', () => {
  const html = render(
    <BatchIndicator
      batchId="batch-1"
      state="failed"
      label="2 failed"
      count="12 of 12"
      name="Search tracks"
    />,
  )
  assert.match(html, /href="\/jobs\?batchId=batch-1"/)
  assert.match(
    html,
    /aria-label="2 failed, 12 of 12\. Open batch: Search tracks"/,
  )
})

test('a sync shows its own state between runs and its job while it runs', () => {
  const paused = render(
    <SyncIndicator
      sync={{ state: 'paused', job: { id: 'job-3', status: 'succeeded' } }}
      name="Last.fm sync"
    />,
  )
  assert.match(paused, /data-status="paused"/)
  assert.match(paused, /href="[^"]*job-3[^"]*"/)
  const running = render(
    <SyncIndicator
      sync={{ state: 'running', job: { id: 'job-4', status: 'running' } }}
      name="Last.fm sync"
    />,
  )
  assert.match(running, /data-status="running"/)
  const never = render(
    <SyncIndicator sync={{ state: 'never', job: null }} name="Last.fm sync" />,
  )
  assert.match(never, /data-status="never"/)
})

test('the Jobs status toggles read and write one status filter in the address', () => {
  assert.deepEqual(statusFilter(new URLSearchParams('status=attention')), [
    'attention',
  ])
  assert.deepEqual(
    statusFilter(new URLSearchParams('statuses=%5B%22waiting%22%5D')),
    ['waiting'],
  )
  const location = {
    pathname: '/jobs',
    search: '?status=failed&page=3&mediaType=album',
    hash: '',
  }
  assert.equal(
    toggledStatusHref(location, 'running', true),
    '/jobs?mediaType=album&statuses=%5B%22running%22%5D',
  )
  assert.equal(
    toggledStatusHref(
      { ...location, search: '?statuses=%5B%22running%22%5D' },
      'running',
      false,
    ),
    '/jobs',
  )
})
