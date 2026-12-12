import assert from 'node:assert/strict'
import { test } from 'node:test'
import { RatingsBrowseConfigSchema } from '@repo/schemas/ratings-explorer'
import {
  browseRatingsConfig,
  clearRatingRange,
  ratingRangePills,
  ratingsRequestConfig,
  readRatingsConfig,
  setRatingRange,
} from './ratings-browse'

const settings = { minSources: 3 }
const score = { dimension: 'score', first: 6, last: 8 }
const counted = { dimension: 'counted', first: 2, last: 2 }

function ratingsParam(patch: object) {
  return JSON.stringify({ settings, ...patch })
}

test('reads the ratings parameter with its defaults, or nothing when invalid', () => {
  const config = readRatingsConfig(ratingsParam({ ranges: [score] }))
  assert.equal(config?.settings.minSources, 3)
  assert.equal(config?.scoredOnly, true)
  assert.equal(config?.adjustedSort, false)
  assert.deepEqual(config?.ranges, [score])
  assert.equal(readRatingsConfig(null), undefined)
  assert.equal(readRatingsConfig('not json'), undefined)
  assert.equal(readRatingsConfig('{"ranges":"score"}'), undefined)
})

test('Adjusted orders a Ratings request only while a rating source is sorted', () => {
  const config = RatingsBrowseConfigSchema.parse({ adjustedSort: true })
  assert.equal(
    JSON.parse(ratingsRequestConfig(config, true)).adjustedSort,
    true,
  )
  assert.equal(
    JSON.parse(ratingsRequestConfig(config, false)).adjustedSort,
    false,
  )
})

test('Browse sends the rating ranges with the scoring, without Hide or Adjusted', () => {
  const value = browseRatingsConfig(
    ratingsParam({ ranges: [score], scoredOnly: true, adjustedSort: true }),
  )
  assert.ok(value)
  const sent = JSON.parse(value)
  assert.deepEqual(sent.ranges, [score])
  assert.equal(sent.settings.minSources, 3)
  assert.equal(sent.scoredOnly, false)
  assert.equal(sent.adjustedSort, false)
  assert.ok(RatingsBrowseConfigSchema.safeParse(sent).success)
})

test('Browse sends no ratings value without ranges', () => {
  assert.equal(browseRatingsConfig(null), undefined)
  assert.equal(browseRatingsConfig('not json'), undefined)
  assert.equal(
    browseRatingsConfig(ratingsParam({ ranges: [], scoredOnly: false })),
    undefined,
  )
})

test('range pills take their label from the URL, else the bins', () => {
  const params = new URLSearchParams({
    ratings: ratingsParam({ ranges: [counted, score] }),
    'ratingRange.score': 'Score 60–80',
  })
  assert.deepEqual(ratingRangePills(params), [
    { dimension: 'counted', label: 'counted 2–2' },
    { dimension: 'score', label: 'Score 60–80' },
  ])
  assert.deepEqual(ratingRangePills(new URLSearchParams()), [])
  assert.deepEqual(
    ratingRangePills(new URLSearchParams({ ratings: 'not json' })),
    [],
  )
})

test('setting a range replaces that dimension and keeps dimension order', () => {
  const config = RatingsBrowseConfigSchema.parse({ ranges: [score] })
  const params = new URLSearchParams({ q: 'night' })
  setRatingRange(params, config, 'counted', {
    range: counted,
    label: 'Ratings counted 2',
  })
  assert.deepEqual(readRatingsConfig(params.get('ratings'))?.ranges, [
    counted,
    score,
  ])
  assert.equal(params.get('ratingRange.counted'), 'Ratings counted 2')
  assert.equal(params.get('q'), 'night')
  const next = { dimension: 'score', first: 1, last: 2 }
  setRatingRange(params, config, 'score', { range: next, label: 'Score 10–30' })
  assert.deepEqual(readRatingsConfig(params.get('ratings'))?.ranges, [next])
  assert.equal(params.get('ratingRange.score'), 'Score 10–30')
})

test('clearing a range keeps the other ranges and the Ratings settings', () => {
  const params = new URLSearchParams({
    ratings: ratingsParam({
      ranges: [counted, score],
      scoredOnly: false,
      adjustedSort: true,
    }),
    'ratingRange.score': 'Score 60–80',
    'ratingRange.counted': 'Ratings counted 2',
  })
  clearRatingRange(params, 'score')
  const config = readRatingsConfig(params.get('ratings'))
  assert.deepEqual(config?.ranges, [counted])
  assert.equal(config?.scoredOnly, false)
  assert.equal(config?.adjustedSort, true)
  assert.equal(config?.settings.minSources, 3)
  assert.equal(params.has('ratingRange.score'), false)
  assert.equal(params.get('ratingRange.counted'), 'Ratings counted 2')
  clearRatingRange(params, 'counted')
  assert.deepEqual(readRatingsConfig(params.get('ratings'))?.ranges, [])
  assert.equal(browseRatingsConfig(params.get('ratings')), undefined)
})

test('clearing a range from an invalid ratings parameter drops only its label', () => {
  const params = new URLSearchParams({
    ratings: 'not json',
    'ratingRange.score': 'Score 60–80',
  })
  clearRatingRange(params, 'score')
  assert.equal(params.get('ratings'), 'not json')
  assert.equal(params.has('ratingRange.score'), false)
})
