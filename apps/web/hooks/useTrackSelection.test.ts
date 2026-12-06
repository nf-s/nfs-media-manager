import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readTrackPositions } from './useTrackSelection'

test('playlist ranges read only selected pages and preserve positions, repeats and non-track rows', async () => {
  const pages: number[] = []
  const readPage = async (page: number) => {
    pages.push(page)
    return {
      items:
        page === 1
          ? [{ id: 'a' }, { id: null }, { id: 'b' }]
          : [{ id: 'b' }, { id: 'c' }, { id: 'd' }],
    }
  }
  const ids = await readTrackPositions(
    { pageSize: 3, readPage },
    (row) => row.id,
    [
      [0, 1],
      [2, 3],
      [7, 8],
    ],
  )
  assert.deepEqual(pages, [1, 2, 3])
  assert.deepEqual(ids, ['a', null, 'b', 'b', 'c', 'd'])
})

test('a missing position never shifts a playlist action onto a different track', async () => {
  await assert.rejects(
    readTrackPositions(
      { pageSize: 2, readPage: async () => ({ items: [{ id: 'one' }] }) },
      (row) => row.id,
      [[0, 1]],
    ),
    /playlist changed/,
  )
})
