import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  onlineManager,
  QueryClient,
  QueryObserver,
} from '@tanstack/react-query'
import {
  DETAIL_REQUEST_TIMEOUT_MS,
  detailQuery,
  detailRequestSignal,
  detailRetry,
  isDetailTimeout,
} from './detail-request'
import { clientQueryDefaults } from './query-cache'

test('the signal aborts with a TimeoutError after the time limit', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const outer = new AbortController()
  const signal = detailRequestSignal(outer.signal)
  const alone = detailRequestSignal()
  t.mock.timers.tick(DETAIL_REQUEST_TIMEOUT_MS - 1)
  assert.equal(signal.aborted, false)
  assert.equal(alone.aborted, false)
  t.mock.timers.tick(1)
  assert.equal(signal.aborted, true)
  assert.equal(alone.aborted, true)
  assert.ok(isDetailTimeout(signal.reason))
  assert.ok(isDetailTimeout(alone.reason))
  assert.equal(outer.signal.aborted, false)
})

test('the signal aborts with the query signal and its reason', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const outer = new AbortController()
  const signal = detailRequestSignal(outer.signal)
  const reason = new DOMException('Closed', 'AbortError')
  outer.abort(reason)
  assert.equal(signal.aborted, true)
  assert.equal(signal.reason, reason)
  assert.equal(isDetailTimeout(signal.reason), false)
  const aborted = detailRequestSignal(outer.signal)
  assert.equal(aborted.reason, reason)
})

test('no retry after the time limit; three after other failures', () => {
  const timeout = new DOMException('Timed out', 'TimeoutError')
  assert.equal(detailRetry(0, timeout), false)
  assert.equal(detailRetry(0, new Error('Request failed')), true)
  assert.equal(detailRetry(2, { statusCode: 500 }), true)
  assert.equal(detailRetry(3, new Error('Request failed')), false)
})

test('on reconnect a detail without a record is requested again and a fresh record is not', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  t.after(() => onlineManager.setOnline(true))
  const client = new QueryClient({
    defaultOptions: { queries: clientQueryDefaults },
  })
  client.mount()
  t.after(() => client.unmount())
  const flush = async () => {
    for (let turn = 0; turn < 5; turn += 1)
      await new Promise((resolve) => setImmediate(resolve))
  }
  let freshRequests = 0
  const fresh = new QueryObserver(client, {
    queryKey: ['detail', 'fresh'],
    queryFn: async () => {
      freshRequests += 1
      return { id: 'fresh' }
    },
    ...detailQuery,
  })
  t.after(fresh.subscribe(() => undefined))
  await flush()
  assert.equal(fresh.getCurrentResult().status, 'success')

  onlineManager.setOnline(false)
  let failedRequests = 0
  const failed = new QueryObserver(client, {
    queryKey: ['detail', 'failed'],
    queryFn: async () => {
      failedRequests += 1
      if (!onlineManager.isOnline()) throw new TypeError('Failed to fetch')
      return { id: 'failed' }
    },
    ...detailQuery,
  })
  t.after(failed.subscribe(() => undefined))
  // Retries wait 1, 2 and 4 seconds.
  for (let step = 0; step < 8; step += 1) {
    await flush()
    t.mock.timers.tick(1000)
  }
  await flush()
  assert.equal(failed.getCurrentResult().status, 'error')
  assert.equal(failedRequests, 4)

  onlineManager.setOnline(true)
  await flush()
  assert.equal(failedRequests, 5)
  assert.equal(failed.getCurrentResult().status, 'success')
  assert.equal(freshRequests, 1)
})
