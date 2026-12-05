import assert from 'node:assert/strict'
import test from 'node:test'
import type { BrowseSourceQueueInput } from '@repo/schemas/browse-sources'
import { submitBrowseSources } from './browse-source-queue'

test('individual tasks retain the reviewed members and one submission across bounded requests', async () => {
  const ids = Array.from({ length: 41 }, (_, i) => 'episode-' + i)
  const calls: BrowseSourceQueueInput[] = []
  const receipt = await submitBrowseSources(
    { target: 'mixes/playlists', action: 'members', ids: ['show-list'] },
    [{ id: 'rinse', ids }],
    async (input) => {
      calls.push(input)
      return {
        batchId: 'batch',
        warnings: [],
        sources: input.sources.map((source) => ({
          ...source,
          jobIds: source.ids.map((id) => 'job-' + id),
        })),
      }
    },
  )
  assert.deepEqual(
    calls.map((call) => call.sources[0]?.ids.length),
    [16, 16, 9],
  )
  assert.ok(calls[0]?.submission)
  assert.equal(new Set(calls.map((call) => call.submission)).size, 1)
  assert.ok(
    calls.every((call) => call.ids.length === 1 && call.ids[0] === 'show-list'),
  )
  assert.deepEqual(receipt.sources[0]?.ids, ids)
})

test('a later failed submission reports the confirmed jobs and stops', async () => {
  const ids = Array.from({ length: 40 }, (_, i) => 'artist-' + i)
  const receipt = await submitBrowseSources(
    { target: 'artists', ids },
    [{ id: 'spotify', ids }],
    async (input) => {
      if (input.ids[0] !== 'artist-0') throw new Error('Request failed')
      return {
        batchId: 'batch',
        warnings: [],
        sources: [{ id: 'spotify', ids: input.ids, jobIds: ['job'] }],
      }
    },
  )
  assert.deepEqual(receipt.sources[0]?.ids, ids.slice(0, 16))
  assert.equal(receipt.warnings.length, 1)
})
