import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  ProviderOverviewItemSchema,
  type ProviderOverviewItem,
} from '@repo/schemas/provider'
import { formatCompactCount } from '@repo/ui/lib/format'
import { providerNeedsAttention } from '@/utils/provider-overview'
import { libraryNavigation } from './app-navigation'
import { providerQueues } from './jobs-health'

const labels = (view: Parameters<typeof libraryNavigation>[0]) =>
  libraryNavigation(view).map((item) => item.label)

test('each library lists its own pages; the operational pages sit under System', () => {
  assert.deepEqual(labels('album'), [
    'Browse',
    'Ratings',
    'Playlists',
    'Collections',
    'Imports',
  ])
  assert.deepEqual(labels('film'), [
    'Browse',
    'Ratings',
    'People',
    'Playlists',
    'Collections',
    'Imports',
  ])
  assert.deepEqual(labels('track'), ['Browse', 'Playlists', 'Imports'])
  assert.deepEqual(labels('artist'), ['Browse'])
  assert.deepEqual(labels('subscription'), [
    'Browse',
    'Channels',
    'Playlists',
    'Imports',
  ])
  assert.deepEqual(labels('mix'), ['Browse', 'Shows', 'Playlists', 'Imports'])
  for (const view of [
    'album',
    'film',
    'track',
    'artist',
    'subscription',
    'mix',
  ] as const)
    for (const moved of [
      'Jobs',
      'Providers',
      'Metadata',
      'Matches',
      'History',
      'Tags',
    ])
      assert.ok(!labels(view).includes(moved), `${view} lists ${moved}`)
})

test('the System badge stays within three characters', () => {
  for (const [count, shown] of [
    [7, '7'],
    [999, '999'],
    [1_300, '1K'],
    [12_400, '12K'],
  ] as const)
    assert.equal(formatCompactCount(count), shown)
  for (const count of [1, 42, 999, 1_000, 99_999, 999_999, 1_200_000])
    assert.ok(formatCompactCount(count).length <= 3, String(count))
})

function provider(
  id: string,
  change: Partial<Pick<ProviderOverviewItem, 'connection' | 'queue' | 'jobs'>>,
): ProviderOverviewItem {
  return ProviderOverviewItemSchema.parse({
    id,
    name: id,
    description: 'Synthetic',
    group: 'metadata',
    roles: ['album'],
    connection: { state: 'connected', method: 'key', detail: null },
    queue: { state: 'idle', reason: null, until: null, detail: null },
    jobs: { queued: 0, running: 0, failed: 0, attention: 0 },
    lastSuccessAt: null,
    requests24h: Array.from({ length: 24 }, () => 0),
    budget: null,
    runsOn: 'server',
    worker: null,
    concurrency: 1,
    ...change,
  })
}

test('the Providers button and the Providers tab count the same providers', () => {
  const now = new Date('2026-11-16T12:00:00.000Z')
  const providers = [
    provider('idle', {}),
    provider('running', {
      queue: { state: 'running', reason: null, until: null, detail: null },
      jobs: { queued: 3, running: 1, failed: 0, attention: 0 },
    }),
    provider('signed-out', {
      connection: { state: 'needs-sign-in', method: 'account', detail: null },
    }),
    provider('paused', {
      queue: { state: 'paused', reason: 'paused', until: null, detail: null },
    }),
    provider('cooling', {
      queue: {
        state: 'waiting',
        reason: 'cooldown',
        until: '2026-11-16T14:20:00.000Z',
        detail: null,
      },
      jobs: { queued: 5, running: 0, failed: 0, attention: 0 },
    }),
    provider('failed-jobs', {
      jobs: { queued: 0, running: 0, failed: 2, attention: 2 },
    }),
  ]
  const queues = providerQueues(providers, now)
  assert.deepEqual(
    queues.map((queue) => queue.provider.id),
    ['running', 'signed-out', 'paused', 'cooling', 'failed-jobs'],
  )
  const flagged = queues.filter((queue) => queue.needsLook)
  assert.deepEqual(
    flagged.map((queue) => queue.provider.id),
    providers.filter(providerNeedsAttention).map((item) => item.id),
  )
  assert.equal(flagged.length, 4)
  // An idle queue that needs a sign-in shows its connection state.
  assert.equal(
    queues.find((queue) => queue.provider.id === 'signed-out')?.status.label,
    'Needs sign-in',
  )
})
