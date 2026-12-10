import { describe, expect, it } from 'vitest'
import {
  AlbumCollectionRosterQuerySchema,
  type AlbumCollectionRosterQuery,
} from '@repo/schemas/album-collections'
import type { SeriesMemberRosterPage } from '@repo/schemas/musicbrainz-series-directory'
import { readCollectionRosterWindow } from './collection-roster-window'

async function windowFor(options: Partial<AlbumCollectionRosterQuery>) {
  const count = 207
  const reads: number[] = []
  const resolved: number[] = []
  const query = AlbumCollectionRosterQuerySchema.parse(options)
  const result = await readCollectionRosterWindow({
    sourceTotal: count,
    query,
    async readPage(page) {
      reads.push(page)
      const first = (page - 1) * 50
      return Array.from(
        { length: Math.min(50, count - first) },
        (_, i): SeriesMemberRosterPage['members'][number] => {
          const ordinal = first + i + 1
          return {
            id: String(ordinal),
            title: `Album ${count - ordinal + 1}`,
            artist: ordinal % 2 ? 'First Artist' : 'Second Artist',
            relationId: ordinal,
            entityType: 'release_group',
            sourceOrder: ordinal,
            number: `R${ordinal}`,
            ended: false,
          }
        },
      )
    },
    async resolveRows(_page, entries) {
      resolved.push(...entries.map((entry) => entry.ordinal))
      return entries
        .filter(
          (entry) =>
            query.libraryScope !== 'library' || entry.ordinal % 2 === 0,
        )
        .map(({ member, ordinal }) => ({
          id: String(ordinal),
          title: member.title,
          position: ordinal,
          artists: [member.artist ?? ''],
          durationSec: null,
          source: null,
          dateAdded: null,
          artworkUrl: null,
          releaseDate: null,
          browseItem: null,
          seriesMember: { ...member, savedAlbumId: null, matchId: null },
        }))
    },
  })
  return {
    result,
    reads,
    resolved,
    ranks: result.items.map((row) => row.position),
  }
}

describe('collection roster windows across pinned pages', () => {
  it('reads just the pages spanning the requested slice of the original order', async () => {
    const ascending = await windowFor({ page: 5 })
    expect(ascending.reads).toEqual([5])
    expect(ascending.ranks).toEqual([201, 202, 203, 204, 205, 206, 207])
    const descending = await windowFor({ direction: 'desc', page: 2 })
    expect(descending.reads).toEqual([3, 4])
    expect(descending.ranks).toEqual(
      Array.from({ length: 50 }, (_, i) => 157 - i),
    )
  })

  it('resolves only the displayed source matches after a roster-wide search and sort', async () => {
    const { result, resolved, ranks } = await windowFor({
      q: 'FIRST artist',
      sortBy: 'title',
      page: 2,
    })
    expect(result.total).toBe(104)
    expect(ranks).toEqual(Array.from({ length: 50 }, (_, i) => 107 - 2 * i))
    expect(resolved).toHaveLength(50)
  })

  it('paginates after applying local library membership in reverse order', async () => {
    const { result, ranks } = await windowFor({
      libraryScope: 'library',
      direction: 'desc',
      page: 3,
    })
    expect(result.total).toBe(103)
    expect(result.sourceTotal).toBe(207)
    expect(ranks).toEqual([6, 4, 2])
  })
})
