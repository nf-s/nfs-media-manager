import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  DETAIL_REQUEST_TIMEOUT_MS,
  detailRequestSignal,
  detailRetry,
  isDetailTimeout,
} from './detail-request'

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
