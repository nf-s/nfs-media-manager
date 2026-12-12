import assert from 'node:assert/strict'
import { mock, test } from 'node:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  PathnameContext,
  SearchParamsContext,
} from 'next/dist/shared/lib/hooks-client-context.shared-runtime'
import { JobSchema, type Job } from '@repo/schemas/job'
import { detailEntries, type DetailEntry } from '@/utils/detail-inspector'
import { findCachedRow } from '@/utils/detail-placeholder'
import { jobPlaceholder } from '@/utils/detail-placeholders/job'
import { DETAIL_REQUEST_TIMEOUT_MS } from '@/utils/detail-request'
import { libraryWriteState } from '@/utils/library-writes'
import { JobDetail } from './job-detail'
import {
  DetailInspectorProvider,
  InspectorEntryContext,
} from './detail-inspector-context'

const network = mock.method(globalThis, 'fetch', async () => {
  throw new Error('Network forbidden in job detail rendering tests')
})
const timestamp = '2026-01-02T00:00:00Z'
const fixture = JobSchema.parse({
  id: 'job-1',
  provider: 'example-provider',
  status: 'failed',
  createdAt: timestamp,
  startedAt: timestamp,
  finishedAt: timestamp,
  errorMessage: 'Synthetic failure',
  scope: { mediaType: 'film' },
  options: {},
  confirmBroadRun: false,
  items: [
    {
      id: 'item-1',
      mediaItemId: 'film-1',
      mediaTitle: 'Synthetic film',
      mediaType: 'film',
      provider: 'example-provider',
      status: 'failed',
      attemptCount: 2,
      message: 'Synthetic failure',
      createdAt: timestamp,
      startedAt: timestamp,
      finishedAt: timestamp,
    },
  ],
  logs: [
    {
      id: 'log-1',
      createdAt: timestamp,
      level: 'error',
      message: 'Synthetic log message',
      metadata: null,
      canMarkBenign: true,
    },
  ],
})

function render({
  job = fixture,
  tab = '',
  error = false,
  nested = false,
  related = [],
  review = false,
}: {
  job?: Job | null
  tab?: string
  error?: boolean
  nested?: boolean
  /** Other jobs already read, such as a retry. */
  related?: Job[]
  review?: boolean
} = {}) {
  const client = new QueryClient({
    defaultOptions: { queries: { enabled: false } },
  })
  const key = ['jobs', 'detail', fixture.id]
  if (job) client.setQueryData(key, job)
  if (review)
    client.setQueryData(
      ['jobs', 'find-match-unresolved', 'film', 'film-1', fixture.id],
      {
        query: 'Synthetic film',
        items: [
          {
            jobId: fixture.id,
            provider: fixture.provider,
            outcome: 'needs-review',
            reason: 'year-mismatch',
            candidates: [
              {
                referenceType: 'group',
                externalId: '101',
                title: 'Candidate film',
                subtitle: 'Fixture Director',
                releaseDate: '2011',
                artworkUrl: null,
                url: 'https://example.test/101',
                current: false,
                type: 'Film',
                reason: 'year-mismatch',
                plausible: true,
              },
            ],
          },
        ],
      },
    )
  for (const other of related)
    client.setQueryData(['jobs', 'detail', other.id], other)
  if (error)
    client
      .getQueryCache()
      .build(client, { queryKey: key })
      .setState({
        status: 'error',
        error: new Error('Synthetic read failure'),
      })
  const parent: DetailEntry = {
    kind: 'film',
    id: 'film-1',
    view: 'tab=sources',
  }
  const active: DetailEntry = {
    kind: 'job',
    id: fixture.id,
    ...(tab ? { view: `tab=${tab}` } : {}),
  }
  const params = nested
    ? new URLSearchParams({
        q: 'Fixture',
        inspect: JSON.stringify([parent, active]),
      })
    : new URLSearchParams(tab ? { tab } : {})
  const content = nested ? (
    <DetailInspectorProvider>
      <InspectorEntryContext.Provider value={{ active, replaceView: () => {} }}>
        <JobDetail id={fixture.id} />
      </InspectorEntryContext.Provider>
    </DetailInspectorProvider>
  ) : (
    <JobDetail id={fixture.id} />
  )
  try {
    const html = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <PathnameContext.Provider
          value={nested ? '/films' : `/jobs/${fixture.id}`}
        >
          <SearchParamsContext.Provider value={params}>
            {content}
          </SearchParamsContext.Provider>
        </PathnameContext.Provider>
      </QueryClientProvider>,
    )
    return {
      html,
      dataQueries: client
        .getQueryCache()
        .findAll({ queryKey: ['jobs', 'data'] }).length,
    }
  } finally {
    client.clear()
    assert.equal(network.mock.callCount(), 0)
  }
}

test('job overview exposes status, timings, item and actions without mounting stored data or logs', () => {
  const { html, dataQueries } = render()
  for (const text of [
    'Synthetic film',
    'Synthetic failure',
    'Created',
    'Started',
    'Finished',
    '2 attempts',
    'Retry',
    'Dismiss',
  ])
    assert.ok(html.includes(text), `Expected ${text}`)
  assert.match(html, /href="\/films\/film-1"/)
  assert.match(html, /aria-label="Job details"/)
  assert.doesNotMatch(
    html,
    /Synthetic log message|class="ops-data"|<summary>Stored JSON/,
  )
  assert.equal(dataQueries, 0)
})

test('Stored JSON tab mounts only the saved-data reader and Logs exposes existing error review', () => {
  const data = render({ tab: 'data' })
  assert.match(data.html, /class="ops-data"[^>]*>[\s\S]*?class="ds-skel"/)
  assert.equal(data.dataQueries, 1)
  assert.doesNotMatch(data.html, /Synthetic log message/)
  const logs = render({ tab: 'logs' })
  assert.match(logs.html, /Synthetic log message/)
  assert.match(logs.html, /Mark benign/)
  assert.doesNotMatch(logs.html, /class="ops-data"/)
  assert.equal(logs.dataQueries, 0)
})

test('current and failed stages take precedence over earlier page progress', () => {
  const activity = {
    stage: 'Saving releases',
    done: 0,
    total: 12,
    unit: 'releases',
    startedAt: timestamp,
  }
  const job = {
    ...fixture,
    options: { activity, progress: { pagesRead: 5, totalPages: 5 } },
  }
  const running = render({
    job: { ...job, status: 'running', finishedAt: null, errorMessage: null },
  }).html
  assert.match(running, /Saving releases · 0 of 12 releases/)
  assert.doesNotMatch(running, /5 of 5 pages|Last stage/)
  const failed = render({ job }).html
  assert.match(failed, /Last stage · Saving releases · 0 of 12 releases/)
  assert.match(failed, /Synthetic failure/)
  const done = render({
    job: { ...job, status: 'succeeded', errorMessage: null },
  }).html
  assert.match(done, /data-status="done"/)
  assert.doesNotMatch(
    done.split('<header')[1]?.split('</header>')[0] ?? '',
    /Saving releases/,
  )
  assert.match(done, /Last stage[\s\S]*Saving releases/)
})

test('stage logs show counts and the time spent in the previous stage', () => {
  const activity = {
    stage: 'Saving releases',
    done: 3,
    unit: 'releases',
    startedAt: timestamp,
  }
  const job = JobSchema.parse({
    ...fixture,
    logs: [
      ...fixture.logs,
      {
        id: 'log-2',
        createdAt: timestamp,
        level: 'info',
        message: activity.stage,
        metadata: {
          activity,
          previousActivity: {
            stage: 'Reading pages',
            done: 1,
            total: 5,
            unit: 'pages',
            startedAt: timestamp,
            durationMs: 8000,
          },
        },
      },
    ],
  })
  const { html } = render({ job, tab: 'logs' })
  assert.match(html, /Saving releases/)
  assert.match(html, /Progress[\s\S]*3 releases/)
  assert.match(html, /Reading pages · 1 of 5 pages · 8s/)
  assert.match(html, /Synthetic log message/)
})

test('retry and item links extend a copied inspector stack while retaining parent tabs', () => {
  const { html } = render({
    job: { ...fixture, options: { retryJobId: 'retry-1' } },
    nested: true,
    related: [{ ...fixture, id: 'retry-1', status: 'queued', options: {} }],
  })
  assert.match(html, /<button class="ds-btn"[^>]*>Retry<\/button>/)
  assert.doesNotMatch(html, /Retry requested|View retry/)
  assert.match(
    html,
    /<span class="ds-muted">Retry<\/span><a [^>]*class="ds-job"[^>]*aria-label="Queued\. Open job: Retry of Synthetic film"/,
  )
  const links = [
    ...html.matchAll(
      /<a[^>]* href="([^"]+)"[^>]*>(<span class="ds-status" data-status="queued"|Synthetic film<\/a>)/g,
    ),
  ]
  assert.equal(links.length, 2)
  for (const [, href, label] of links) {
    assert.ok(href)
    const url = new URL(href.replaceAll('&amp;', '&'), 'http://localhost')
    assert.equal(url.pathname, '/films')
    assert.equal(url.searchParams.get('q'), 'Fixture')
    assert.deepEqual(detailEntries(url.pathname, url.searchParams), [
      { kind: 'film', id: 'film-1', view: 'tab=sources' },
      { kind: 'job', id: fixture.id },
      label === 'Synthetic film</a>'
        ? { kind: 'film', id: 'film-1' }
        : { kind: 'job', id: 'retry-1' },
    ])
  }
})

test('task jobs, empty logs, dismissed jobs and unknown tabs have explicit states', () => {
  const task = {
    ...fixture,
    items: [],
    logs: [],
    options: { task: 'lastfm-scrobble-sync' },
  }
  assert.match(render({ job: task }).html, /Scrobble sync/)
  assert.match(
    render({ job: task, tab: 'logs' }).html,
    /No log entries recorded/,
  )
  assert.match(render({ tab: 'invalid' }).html, /Synthetic failure/)
  assert.match(
    render({
      job: {
        ...fixture,
        options: { dismissal: { dismissedAt: timestamp, userId: null } },
      },
    }).html,
    /Errors retained/,
  )
})

test('loading and read errors are distinct, and a refresh error preserves cached details', () => {
  assert.match(render({ job: null }).html, /Loading job/)
  const failed = render({ job: null, error: true }).html
  assert.match(failed, /Could not load this job/)
  assert.match(failed, /Retry/)
  assert.doesNotMatch(failed, /Synthetic film/)
  const stale = render({ error: true }).html
  assert.match(stale, /Could not refresh this job/)
  assert.match(stale, /Synthetic film/)
})

test('a failed job shows its saved identity and decline reason before a two-step choice', () => {
  const { html } = render({
    job: {
      ...fixture,
      summary: {
        headline: 'Review the match',
        code: null,
        retryAt: null,
        actions: ['find-match'],
      },
    },
    review: true,
  })
  assert.match(html, /Review the match[\s\S]*Candidate film/)
  assert.match(html, /Fixture Director · 2011 · Film · year-mismatch/)
  assert.match(
    html,
    /aria-label="Choose Candidate film"[^>]*aria-haspopup="dialog"/,
  )
  assert.match(html, /Enter identifier/)
  assert.match(html, /No match at this provider/)
  assert.doesNotMatch(html, /Synthetic log message/)
})

test('overview leads with the summary headline, code, retry time and its actions in order', () => {
  const { html } = render({
    job: {
      ...fixture,
      summary: {
        headline: 'No matching item at the provider',
        code: 'request-failed',
        retryAt: '2099-01-02T14:20:00.000Z',
        actions: ['find-match', 'retry', 'open-provider'],
      },
    },
  })
  assert.match(html, /<h2 class="ds-detail-title">Synthetic film<\/h2>/)
  assert.match(html, /class="ops-headline">No matching item at the provider</)
  assert.match(html, /Code request-failed/)
  assert.match(html, /Can retry after [23] Jan 2099 /)
  const find = html.indexOf('>Find match<')
  const retry = html.indexOf('>Retry</button>')
  const provider = html.indexOf('>Open provider<')
  assert.ok(find > -1 && find < retry && retry < provider)
  assert.match(html, /data-variant="primary"[^>]*href="[^"]*"[^>]*>Find match</)
  const findHref = /href="([^"]*)"[^>]*>Find match</.exec(html)?.[1] ?? ''
  const findUrl = new URL(findHref.replaceAll('&amp;', '&'), 'http://localhost')
  assert.equal(findUrl.pathname, '/films/film-1')
  assert.deepEqual(Object.fromEntries(findUrl.searchParams), {
    tab: 'sources',
    sourceProvider: 'example-provider',
    sourceMode: 'match',
  })
  assert.match(html, /href="\/providers\/example-provider">Open provider</)
  assert.match(html, /Request and response/)
  assert.match(html, /aria-label="Job items"/)
})

test('a waiting job says why and when it resumes', () => {
  const { html } = render({
    job: {
      ...fixture,
      status: 'queued',
      errorMessage: null,
      waiting: {
        reason: 'cooldown',
        until: '2099-01-02T14:20:00.000Z',
        detail: 'Cooling down: provider rate limit',
      },
    },
  })
  assert.match(html, /data-status="waiting"[^>]*>Waiting until [23] Jan 2099 /)
  assert.match(
    html,
    /data-tone="attention"[\s\S]*Cooling down: provider rate limit/,
  )
})

/** The job's Jobs row, with values that differ from its record. */
const listRow = {
  ...fixture,
  status: 'running',
  finishedAt: null,
  errorMessage: 'Listed failure',
  items: fixture.items.map((item) => ({ ...item, mediaTitle: 'Listed film' })),
}

function jobPage(items: unknown[]) {
  return { items, page: 1, size: 25, pageCount: 1, totalCount: items.length }
}

/** Later than any write settled so far. */
function fresh() {
  return Math.max(Date.now(), libraryWriteState().settledAt) + 1
}

function seedRow(client: QueryClient) {
  client.setQueryData(
    ['jobs', 'table', null, '[]', null, '', '[]', 'createdAt', 'desc', 1],
    jobPage([listRow]),
    { updatedAt: fresh() },
  )
}

/** Renders the detail with its query enabled, as the drawer and page do. */
function renderView(client: QueryClient) {
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <PathnameContext.Provider value={`/jobs/${fixture.id}`}>
        <SearchParamsContext.Provider value={new URLSearchParams()}>
          <JobDetail id={fixture.id} />
        </SearchParamsContext.Provider>
      </PathnameContext.Provider>
    </QueryClientProvider>,
  )
}

/** Lets pending promises and response bodies settle. */
async function flush() {
  for (let turn = 0; turn < 5; turn += 1)
    await new Promise((resolve) => setImmediate(resolve))
}

function detailQuery(client: QueryClient) {
  const query = client
    .getQueryCache()
    .find({ queryKey: ['jobs', 'detail', fixture.id], exact: true })
  assert.ok(query)
  return query
}

/** Next steps, bulk actions, Open film, More and the tabs act or read on their own. */
const writeControls =
  /<button|role="tab"|More actions|Open film|View retry|Listed failure|ops-headline/

test('a job row is found in the table, grouped entries and batch children, and a batch is not a job', () => {
  const table = new QueryClient()
  seedRow(table)
  const row = findCachedRow(table, jobPlaceholder, fixture.id)
  assert.equal(row?.items[0]?.mediaTitle, 'Listed film')
  assert.equal(row !== undefined && 'summary' in row, false)
  assert.equal(row !== undefined && 'logs' in row, false)

  const entries = new QueryClient()
  entries.setQueryData(
    ['jobs', 'entries', null, '[]', null, '', '[]', 'createdAt', 'desc', 1],
    jobPage([
      {
        kind: 'batch',
        batchId: 'batch-1',
        id: 'batch-1',
        provider: 'example-provider',
        providers: ['example-provider'],
        mediaType: 'film',
        label: null,
        importId: null,
        total: 1,
        matching: 1,
        queued: 0,
        running: 1,
        succeeded: 0,
        failed: 0,
        cancelled: 0,
        createdAt: timestamp,
        startedAt: timestamp,
        finishedAt: null,
        waiting: null,
      },
      { kind: 'job', job: listRow },
    ]),
    { updatedAt: fresh() },
  )
  assert.equal(
    findCachedRow(entries, jobPlaceholder, fixture.id)?.status,
    'running',
  )
  assert.equal(findCachedRow(entries, jobPlaceholder, 'batch-1'), undefined)

  const children = new QueryClient()
  children.setQueryData(
    [
      'jobs',
      'batch-children',
      'batch-1',
      null,
      '[]',
      '',
      '[]',
      'createdAt',
      'desc',
    ],
    jobPage([listRow]),
    { updatedAt: fresh() },
  )
  assert.equal(
    findCachedRow(children, jobPlaceholder, fixture.id)?.status,
    'running',
  )
})

test('a cached job row shows its title and facts at once, without controls that act', () => {
  const client = new QueryClient()
  seedRow(client)
  const html = renderView(client)
  assert.match(html, /<h2 class="ds-detail-title">Listed film<\/h2>/)
  assert.match(html, /data-status="running"[^>]*>Running</)
  assert.match(html, /href="\/providers\/example-provider">example-provider</)
  assert.match(html, /Started /)
  assert.match(html, /role="status" aria-label="Loading the rest of this job"/)
  assert.doesNotMatch(html, writeControls)
  assert.doesNotMatch(html, /aria-label="Loading job"/)
  assert.equal(client.getQueryData(['jobs', 'detail', fixture.id]), undefined)
  assert.equal(network.mock.callCount(), 0)
})

test("the job's record replaces the row and brings the controls", () => {
  const client = new QueryClient()
  seedRow(client)
  client.setQueryData(['jobs', 'detail', fixture.id], fixture)
  const html = renderView(client)
  assert.match(html, /<h2 class="ds-detail-title">Synthetic film<\/h2>/)
  assert.doesNotMatch(html, /Listed film|Loading the rest/)
  assert.match(html, /role="tab"/)
  assert.match(html, /More actions/)
})

test('a failed job request keeps the row with a notice and Retry, and Retry shows the record', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const client = new QueryClient({
    defaultOptions: { queries: { retryOnMount: false } },
  })
  seedRow(client)
  let answer: 'fail' | 'record' = 'fail'
  const fetches = t.mock.method(globalThis, 'fetch', async () =>
    answer === 'fail'
      ? Response.json({ statusCode: 500, message: 'Failed' }, { status: 500 })
      : Response.json({ statusCode: 200, message: 'OK', data: fixture }),
  )
  renderView(client)
  const query = detailQuery(client)
  const failed = query.fetch().catch(() => undefined)
  for (let step = 0; step < 10; step += 1) {
    await flush()
    t.mock.timers.tick(1000)
  }
  await failed
  assert.equal(query.state.status, 'error')
  assert.equal(fetches.mock.callCount(), 4)
  const html = renderView(client)
  assert.match(html, /<h2 class="ds-detail-title">Listed film<\/h2>/)
  assert.match(html, /Could not load the rest of this job\./)
  assert.match(html, />Retry<\/button>/)
  assert.doesNotMatch(html, /aria-label="Loading/)

  answer = 'record'
  const retried = query.fetch()
  await flush()
  await retried
  const loaded = renderView(client)
  assert.match(loaded, /<h2 class="ds-detail-title">Synthetic film<\/h2>/)
  assert.doesNotMatch(loaded, /Could not load the rest|Listed film/)
})

test('a job request that never answers ends in the failure state after the time limit', async (t) => {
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
  renderView(client)
  const query = detailQuery(client)
  const request = query.fetch().catch(() => undefined)
  await flush()
  t.mock.timers.tick(DETAIL_REQUEST_TIMEOUT_MS)
  await flush()
  await request
  assert.equal(query.state.error?.name, 'TimeoutError')
  assert.equal(query.options.networkMode, 'always')
  assert.equal(fetches.mock.callCount(), 1)
  assert.match(renderView(client), /Could not load the rest of this job\./)
})
