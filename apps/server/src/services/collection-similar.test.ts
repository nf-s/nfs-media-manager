import { describe, expect, it } from 'vitest'
import {
  COLLECTION_SIMILAR_SHARED_LIST_LIMIT,
  collectionListWeight,
} from '@repo/schemas/collection-similar'
import {
  rankCollectionSimilar,
  type CollectionSimilarCandidate,
  type CollectionSimilarCandidateList,
} from './collection-similar'

const shared = (
  playlistId: string,
  memberCount: number,
  facts: Partial<CollectionSimilarCandidateList> = {},
): CollectionSimilarCandidateList => ({
  playlistId,
  familyId: playlistId,
  weight: collectionListWeight(memberCount),
  memberCount,
  position: 1,
  ...facts,
})

const candidate = (
  mediaItemId: string,
  lists: CollectionSimilarCandidateList[],
  facts: Partial<Omit<CollectionSimilarCandidate, 'lists'>> = {},
): CollectionSimilarCandidate => ({
  mediaItemId,
  title: `Fixture ${mediaItemId}`,
  inLibrary: true,
  norm: 1,
  lists,
  ...facts,
})

describe('rank collection similar', () => {
  it('divides the shared family weight by the square root of the candidate’s own list weight', () => {
    const lists = [shared('list-a', 3), shared('list-b', 15)]
    const [item] = rankCollectionSimilar([
      candidate('album-1', lists, { norm: 2.25 }),
    ])
    expect(item).toEqual({
      mediaItemId: 'album-1',
      score: (0.5 + 0.25) / 1.5,
      shared: 0.75,
      norm: 2.25,
      listCount: 2,
      lists: [
        { playlistId: 'list-a', weight: 0.5, memberCount: 3, counted: true },
        { playlistId: 'list-b', weight: 0.25, memberCount: 15, counted: true },
      ],
    })
  })

  it('counts a family once and marks the smallest of its lists as counted', () => {
    const weight = collectionListWeight(12)
    const [item] = rankCollectionSimilar([
      candidate('album-1', [
        shared('list-b', 12, { familyId: 'list-a', weight }),
        shared('list-a', 10, { familyId: 'list-a', weight }),
        shared('list-c', 7),
      ]),
    ])
    expect(item?.shared).toBeCloseTo(weight + collectionListWeight(7), 12)
    expect(item?.lists).toEqual([
      {
        playlistId: 'list-c',
        weight: collectionListWeight(7),
        memberCount: 7,
        counted: true,
      },
      { playlistId: 'list-a', weight, memberCount: 10, counted: true },
      { playlistId: 'list-b', weight, memberCount: 12, counted: false },
    ])
  })

  it('keeps the 20 heaviest shared lists and scores from them all', () => {
    // 25 lists in 24 families: the pair shares a family, so one is not counted.
    const lists = Array.from({ length: 25 }, (_, index) =>
      shared(`list-${String(index).padStart(2, '0')}`, index + 2, {
        familyId: `family-${index === 1 ? 0 : index}`,
        weight: collectionListWeight(index === 1 ? 2 : index + 2),
      }),
    )
    const [item] = rankCollectionSimilar([
      candidate('album-1', [...lists].reverse(), { norm: 30 }),
    ])
    const counted = lists.filter((_, index) => index !== 1)
    const sum = counted.reduce((total, list) => total + list.weight, 0)
    expect(COLLECTION_SIMILAR_SHARED_LIST_LIMIT).toBe(20)
    expect(item?.listCount).toBe(25)
    expect(item?.shared).toBeCloseTo(sum, 12)
    expect(item?.norm).toBe(30)
    expect(item?.score).toBeCloseTo(sum / Math.sqrt(30), 12)
    expect(item?.lists).toHaveLength(20)
    expect(item?.lists.map((list) => list.playlistId)).toEqual(
      lists.slice(0, 20).map((list) => list.playlistId),
    )
    expect(item?.lists.map((list) => list.counted)).toEqual(
      lists.slice(0, 20).map((_, index) => index !== 1),
    )
  })

  it('orders by score, then in library, more families, nearer position and title', () => {
    const half = { weight: 0.5, memberCount: 3 }
    const quarter = { weight: 0.25, memberCount: 15 }
    const ranked = rankCollectionSimilar([
      // Lower score.
      candidate('low', [shared('list-a', 3, { ...quarter })]),
      // Outside the library.
      candidate('shadow', [shared('list-a', 3, half)], { inLibrary: false }),
      // One family, later position.
      candidate('late', [shared('list-a', 3, { ...half, position: 9 })], {
        title: 'Aardvark',
      }),
      // Two families of the same total weight.
      candidate('two', [
        shared('list-b', 15, quarter),
        shared('list-c', 15, quarter),
      ]),
      // Same position, ordered by title.
      candidate('beta', [shared('list-a', 3, { ...half, position: 2 })], {
        title: 'Beta',
      }),
      candidate('alpha', [shared('list-a', 3, { ...half, position: 2 })], {
        title: 'Alpha',
      }),
    ])
    expect(ranked.map((item) => item.mediaItemId)).toEqual([
      'two',
      'alpha',
      'beta',
      'late',
      'shadow',
      'low',
    ])
  })

  it('takes the position from the smallest shared list', () => {
    const ranked = rankCollectionSimilar([
      candidate('far', [
        shared('list-small', 4, { position: 4, weight: 0.3 }),
        shared('list-big', 40, { position: 1, weight: 0.2 }),
      ]),
      candidate('near', [
        shared('list-small', 4, { position: 2, weight: 0.3 }),
        shared('list-big', 40, { position: 30, weight: 0.2 }),
      ]),
    ])
    expect(ranked.map((item) => item.mediaItemId)).toEqual(['near', 'far'])
  })

  it('keeps the limit', () => {
    const candidates = Array.from({ length: 60 }, (_, index) =>
      candidate(
        `album-${String(index).padStart(2, '0')}`,
        [shared('list-a', 3)],
        { norm: index + 1 },
      ),
    )
    expect(rankCollectionSimilar(candidates)).toHaveLength(50)
    expect(
      rankCollectionSimilar(candidates, 2).map((item) => item.mediaItemId),
    ).toEqual(['album-00', 'album-01'])
    expect(rankCollectionSimilar([])).toEqual([])
  })
})
