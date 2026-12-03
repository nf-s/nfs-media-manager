import { describe, expect, it } from 'vitest'
import { collectionListWeight } from '@repo/schemas/collection-similar'
import {
  collectionListExclusion,
  collectionSimilarityRows,
  nearDuplicateLists,
  type CollectionListStats,
} from './collection-similarity-lists'

const list = (
  id: string,
  memberCount: number,
  facts: Partial<Omit<CollectionListStats, 'id' | 'memberCount'>> = {},
): CollectionListStats => ({
  id,
  memberCount,
  topCreditShare: 0.2,
  releaseSeries: false,
  ...facts,
})

const rowFor = (
  rows: ReturnType<typeof collectionSimilarityRows>,
  id: string,
) => {
  const row = rows.find((candidate) => candidate.playlistId === id)
  if (!row) throw new Error(`No row for ${id}`)
  return row
}

describe('collection list weight', () => {
  it('is one over log2 of one more than the size', () => {
    expect(collectionListWeight(1)).toBe(1)
    expect(collectionListWeight(3)).toBe(0.5)
    expect(collectionListWeight(15)).toBe(0.25)
    expect(collectionListWeight(2000)).toBeCloseTo(1 / Math.log2(2001), 12)
  })

  it('falls as a list grows', () => {
    expect(collectionListWeight(10)).toBeGreaterThan(collectionListWeight(11))
    expect(collectionListWeight(2001)).toBeLessThan(0.1)
  })
})

describe('collection list exclusion', () => {
  it('leaves out a MusicBrainz release series whatever its shape', () => {
    expect(
      collectionListExclusion({
        memberCount: 40,
        topCreditShare: 0.1,
        releaseSeries: true,
      }),
    ).toBe('release-series')
    expect(
      collectionListExclusion({
        memberCount: 1,
        topCreditShare: 1,
        releaseSeries: true,
      }),
    ).toBe('release-series')
  })

  it('leaves out a list of one album', () => {
    expect(
      collectionListExclusion({
        memberCount: 1,
        topCreditShare: 0,
        releaseSeries: false,
      }),
    ).toBe('one-member')
  })

  it('leaves out a list where one artist credit holds 80 % of members', () => {
    expect(
      collectionListExclusion({
        memberCount: 10,
        topCreditShare: 0.8,
        releaseSeries: false,
      }),
    ).toBe('one-artist')
    expect(
      collectionListExclusion({
        memberCount: 2,
        topCreditShare: 1,
        releaseSeries: false,
      }),
    ).toBe('one-artist')
    expect(
      collectionListExclusion({
        memberCount: 10,
        topCreditShare: 0.7,
        releaseSeries: false,
      }),
    ).toBeNull()
  })
})

describe('near-duplicate lists', () => {
  it('joins lists whose album sets overlap by at least half their union', () => {
    // 7 / (11 + 10 - 7) = 0.5
    expect(nearDuplicateLists(11, 10, 7)).toBe(true)
    // 7 / (12 + 10 - 7) < 0.5
    expect(nearDuplicateLists(12, 10, 7)).toBe(false)
    expect(nearDuplicateLists(0, 0, 0)).toBe(false)
  })
})

describe('collection similarity rows', () => {
  it('joins two lists at Jaccard 0.5 and not just below it', () => {
    const rows = collectionSimilarityRows(
      [
        list('list-a', 11),
        list('list-b', 10),
        list('list-c', 12),
        list('list-d', 10),
      ],
      [
        { a: 'list-a', b: 'list-b', shared: 7 },
        { a: 'list-c', b: 'list-d', shared: 7 },
      ],
    )
    expect(rowFor(rows, 'list-b')).toMatchObject({
      familyId: 'list-a',
      weight: collectionListWeight(11),
      excluded: null,
    })
    expect(rowFor(rows, 'list-a').familyId).toBe('list-a')
    expect(rowFor(rows, 'list-c')).toMatchObject({
      familyId: 'list-c',
      weight: collectionListWeight(12),
    })
    expect(rowFor(rows, 'list-d')).toMatchObject({
      familyId: 'list-d',
      weight: collectionListWeight(10),
    })
  })

  it('does not join a small list to a big list it is a subset of', () => {
    const rows = collectionSimilarityRows(
      [list('list-big', 100), list('list-small', 5)],
      [{ a: 'list-big', b: 'list-small', shared: 5 }],
    )
    expect(rowFor(rows, 'list-small')).toMatchObject({
      familyId: 'list-small',
      weight: collectionListWeight(5),
    })
    expect(rowFor(rows, 'list-big')).toMatchObject({
      familyId: 'list-big',
      weight: collectionListWeight(100),
    })
  })

  it('joins a chain of pairs into one family named by the smallest ID and weighted by its largest list', () => {
    const lists = [
      list('list-3', 10),
      list('list-1', 12),
      list('list-2', 11),
      list('list-4', 10),
    ]
    // list-1 and list-3 are not a pair; each joins list-2. list-4 joins
    // list-3 after list-3's family already has a smaller root.
    const pairs = [
      { a: 'list-2', b: 'list-3', shared: 9 },
      { a: 'list-1', b: 'list-2', shared: 9 },
      { a: 'list-3', b: 'list-4', shared: 9 },
    ]
    for (const order of [pairs, [...pairs].reverse()]) {
      const rows = collectionSimilarityRows(lists, order)
      for (const id of ['list-1', 'list-2', 'list-3', 'list-4'])
        expect(rowFor(rows, id)).toMatchObject({
          familyId: 'list-1',
          weight: collectionListWeight(12),
          excluded: null,
        })
    }
  })

  it('keeps excluded lists in their own family weighted by their own size', () => {
    const rows = collectionSimilarityRows(
      [
        list('list-a', 30, { releaseSeries: true }),
        list('list-b', 1),
        list('list-c', 8, { topCreditShare: 0.9 }),
        list('list-d', 9),
        list('list-e', 9),
      ],
      [{ a: 'list-d', b: 'list-e', shared: 9 }],
    )
    expect(
      rows.map((row) => [row.playlistId, row.familyId, row.excluded]),
    ).toEqual([
      ['list-a', 'list-a', 'release-series'],
      ['list-b', 'list-b', 'one-member'],
      ['list-c', 'list-c', 'one-artist'],
      ['list-d', 'list-d', null],
      ['list-e', 'list-d', null],
    ])
    expect(rowFor(rows, 'list-a').weight).toBe(collectionListWeight(30))
    expect(rowFor(rows, 'list-b').weight).toBe(1)
    expect(rowFor(rows, 'list-c')).toMatchObject({
      weight: collectionListWeight(8),
      topCreditShare: 0.9,
      memberCount: 8,
    })
  })

  it('ignores a pair naming a list it was not given', () => {
    const rows = collectionSimilarityRows(
      [list('list-a', 4)],
      [{ a: 'list-a', b: 'list-gone', shared: 4 }],
    )
    expect(rows).toEqual([
      {
        playlistId: 'list-a',
        memberCount: 4,
        topCreditShare: 0.2,
        familyId: 'list-a',
        weight: collectionListWeight(4),
        excluded: null,
      },
    ])
  })
})
