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
  it('counts skipped groups in manifest order, torrent totals and the group limit', () => {
    const skipped = {
      externalId: 'first',
      categoryId: 'other',
      reason: 'non-music',
      pagePosition: 1,
      torrents: [{ externalId: 'first-edition' }],
    } satisfies NonNullable<
      AlbumCollectionProviderPage['skippedGroups']
    >[number]
    const first = { ...page(1, [], 0), skippedGroups: [skipped] }
    const second = { ...page(2, ['second'], 1), totalTorrents: 2 }
    expect(checkCollectionPages([first, second], 'example')).toEqual({
      complete: true,
      oversized: false,
      groups: 2,
      torrents: 2,
    })
    expect(
      checkCollectionPages([{ ...first, totalGroups: 10001 }], 'example')
        .oversized,
    ).toBe(true)
    const mixed = { ...second, page: 1, pages: 1, skippedGroups: [skipped] }
    expect(checkCollectionPages([mixed], 'example').groups).toBe(2)
    expect(() =>
      checkCollectionPages(
        [{ ...mixed, skippedGroups: [{ ...skipped, pagePosition: 2 }] }],
        'example',
      ),
    ).toThrow('out-of-order')
    expect(() =>
      checkCollectionPages(
        [{ ...mixed, skippedGroups: [{ ...skipped, pagePosition: 3 }] }],
        'example',
      ),
    ).toThrow('Invalid skipped group position')
    expect(() =>
      checkCollectionPages(
        [{ ...mixed, skippedGroups: [skipped, skipped] }],
        'example',
      ),
    ).toThrow('Repeated skipped group position')
    expect(() =>
      checkCollectionPages(
        [
          {
            ...mixed,
            skippedGroups: [
              { ...skipped, torrents: [{ externalId: 'second-0' }] },
            ],
          },
        ],
        'example',
      ),
    ).toThrow('Duplicate torrent')
  })
  it('allows two groups containing more than 10,000 torrents', () => {
    const firstPage = page(1, ['first'], 5000)
    const pages = [
      firstPage,
      { ...page(2, ['second'], 5001), totalTorrents: 10001 },
    ]
    expect(checkCollectionPages(pages, 'example')).toEqual({
      complete: true,
      oversized: false,
      torrents: 10001,
      groups: 2,
    })
  })
  it('allows exactly 10,000 distinct groups and stops if more are observed', () => {
    const ids = Array.from({ length: 10_000 }, (_, i) => String(i))
    const first = {
      ...page(1, ids, 1),
      pages: 1,
      groupIds: ids,
      totalGroups: ids.length,
    }
    expect(checkCollectionPages([first], 'example')).toMatchObject({
      complete: true,
      oversized: false,
      groups: 10_000,
    })
    const second = {
      ...page(2, ['extra'], 1),
      groupIds: undefined,
      totalGroups: ids.length,
    }
    expect(
      checkCollectionPages(
        [{ ...first, pages: 2, groupIds: undefined }, second],
        'example',
      ),
    ).toMatchObject({ oversized: true, groups: 10_001 })
  })
  it('stops on a declared group total above the cutoff on the first page', () => {
    expect(
      checkCollectionPages(
        [
          {
            ...page(1, ['first'], 1),
            groupIds: undefined,
            totalGroups: 10_001,
          },
        ],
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
