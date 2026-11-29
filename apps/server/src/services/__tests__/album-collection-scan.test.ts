import { describe, expect, it } from 'vitest'
import type { AlbumCollectionProviderPage } from '@repo/media-plugin-sdk'
import { checkCollectionPages } from '../album-collection-scan'

function page(
  number: number,
  ids: string[],
  torrentCount: number,
): AlbumCollectionProviderPage {
  return {
    name: 'Fixture collection',
    externalId: 'example',
    referenceType: 'release',
    page: number,
    pages: 2,
    totalGroups: 2,
    groupIds: ['first', 'second'],
    groups: ids.map((id) => ({
      externalId: id,
      artists: ['Fixture artist'],
      title: 'Fixture release',
      torrents: Array.from({ length: torrentCount }, (_, index) => ({
        externalId: `${id}-${index}`,
      })),
    })),
  }
}

describe('complete collection scans', () => {
  it('allows exactly 10,000 individual torrents across two groups', () => {
    const firstPage = page(1, ['first'], 5000)
    const pages = [firstPage, page(2, ['second'], 5000)]
    expect(checkCollectionPages(pages, 'example')).toEqual({
      complete: true,
      oversized: false,
      torrents: 10000,
      groups: 2,
    })
    expect(
      checkCollectionPages([firstPage, page(2, ['second'], 5001)], 'example')
        .oversized,
    ).toBe(true)
  })
  it('stops on a declared total above the cutoff on the first page', () => {
    expect(
      checkCollectionPages(
        [{ ...page(1, ['first'], 1), totalTorrents: 10001 }],
        'example',
      ),
    ).toMatchObject({ complete: false, oversized: true })
  })
  it('rejects a changed order, duplicate IDs, and incomplete totals', () => {
    const first = page(1, ['first'], 1)
    const second = page(2, ['second'], 1)
    expect(() =>
      checkCollectionPages(
        [
          { ...first, groupIds: undefined },
          { ...second, groupIds: undefined, totalGroups: 3 },
        ],
        'example',
      ),
    ).toThrow('pagination changed')
    expect(() =>
      checkCollectionPages(
        [first, { ...second, groupIds: ['second', 'first'] }],
        'example',
      ),
    ).toThrow('membership changed')
    expect(() =>
      checkCollectionPages([first, page(2, ['first'], 1)], 'example'),
    ).toThrow('Duplicate or out-of-order')
    expect(() =>
      checkCollectionPages([first, { ...second, totalTorrents: 3 }], 'example'),
    ).toThrow('final collection totals')
    expect(() =>
      checkCollectionPages(
        [
          first,
          {
            ...second,
            groups: second.groups.map((group) => ({
              ...group,
              torrents: [{ externalId: 'first-0' }],
            })),
          },
        ],
        'example',
      ),
    ).toThrow('Duplicate torrent')
  })
})
