import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  countBrowsePositions,
  hasBrowsePosition,
  setBrowseInterval,
} from './browse-selection'

test('a reversed range includes both endpoints across a thousand unloaded rows', () => {
  const anchor = setBrowseInterval([], 1000, 1000, true)
  const range = setBrowseInterval(anchor, 1000, 0, true)
  assert.deepEqual(range, [[0, 1000]])
  assert.equal(countBrowsePositions(range), 1001)
})

test('unticking holes does not change unrelated intervals or double-count an overlap', () => {
  const range = setBrowseInterval(
    [
      [0, 1000],
      [1100, 1200],
    ],
    900,
    200,
    false,
  )
  assert.deepEqual(range, [
    [0, 199],
    [901, 1000],
    [1100, 1200],
  ])
  assert.equal(countBrowsePositions(range), 401)
  assert.equal(hasBrowsePosition(range, 900), false)
  assert.equal(hasBrowsePosition(range, 901), true)
  assert.deepEqual(setBrowseInterval(range, 200, 901, true), [
    [0, 1000],
    [1100, 1200],
  ])
  assert.deepEqual(setBrowseInterval(range, 2000, 0, false), [])
})
