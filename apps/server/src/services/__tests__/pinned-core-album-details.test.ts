import { expect, it, vi } from 'vitest'
import type { JsonValue } from '@repo/schemas/common'
import { readPinnedCoreAlbumDetails } from '../pinned-core-album-details'
const stores = vi.hoisted(() => ({
  identity: new Map<string, JsonValue>(),
  details: new Map<string, JsonValue>(),
}))
const snapshotDate = '2026-07-01',
  revision = 'core-2026-07-01-bbbbbbbbbbbb-v1'
vi.mock('../album-catalogue', () => ({
  musicBrainzCatalogueLookup: () => async (key: string) =>
    stores.identity.has(key)
      ? { snapshotDate, revision, value: stores.identity.get(key) }
      : null,
  musicBrainzCatalogueBatchLookup: () => async (keys: string[]) =>
    new Map(
      keys
        .filter((k) => stores.details.has(k))
        .map((k) => [
          k,
          { snapshotDate, revision, value: stores.details.get(k) },
        ]),
    ),
}))
const group = 'abcdef01-1111-4111-8111-111111111111',
  edition = 'abcdef01-2222-4222-8222-222222222222'
it.each([true, false])(
  'keeps edition title and destination scoped to the selected release (expanded=%s)',
  async (expanded) => {
    const relation = {
      type: 'discography entry',
      url: { resource: 'https://www.last.fm/music/Fixture/Group' },
    }
    const credit = (name: string): JsonValue[] => [
      {
        name,
        joinphrase: ' & ',
        artist: { id: 'abcdef01-3333-4333-8333-333333333333', name: 'Fixture' },
      },
      {
        artist: { id: 'abcdef01-4444-4444-8444-444444444444', name: 'Guest' },
      },
    ]
    stores.identity.set('group:' + group, {
      kind: 'group',
      group: {
        id: group,
        title: 'Group title',
        'artist-credit': expanded
          ? [
              {
                name: ' ',
                artist: {
                  id: 'abcdef01-3333-4333-8333-333333333333',
                  name: 'Fixture',
                },
              },
            ]
          : credit('Group artist'),
        'primary-type': 'Album',
        relations: [relation],
      },
    })
    stores.identity.set('edition:' + edition, {
      kind: 'edition',
      groupId: group,
      edition: {
        id: edition,
        title: 'Edition title',
        'artist-credit': credit('Edition artist'),
      },
    })
    stores.details.clear()
    if (expanded) {
      stores.details.set('group:' + group, {
        kind: 'group',
        id: group,
        title: 'Group title',
        artist: 'Pinned group artist & Guest',
        editionCount: 0,
        sections: {},
      })
      stores.details.set('edition:' + edition, {
        kind: 'edition',
        id: edition,
        groupId: group,
        title: 'Edition title',
        artist: 'Edition artist & Guest',
        sections: { identity: 1 },
      })
      stores.details.set('edition:' + edition + ':identity:1', {
        kind: 'edition',
        id: edition,
        section: 'identity',
        page: 1,
        pages: 1,
        items: [],
      })
    }
    const result = await readPinnedCoreAlbumDetails(group, {
      releaseId: edition,
      page: 1,
      revision,
      snapshotDate,
    })
    expect(result.details?.url).toBe(
      'https://musicbrainz.org/release/' + edition,
    )
    expect(result.details?.facts).toContainEqual({
      label: 'Source title',
      value: 'Edition title',
    })
    expect(result.details?.facts).toContainEqual({
      label: 'Source artists',
      value: 'Edition artist & Guest',
    })
    expect(result.details?.links).toContainEqual(
      expect.objectContaining({
        url: relation.url.resource,
        label: expect.stringContaining('Release group'),
      }),
    )
    expect(result.detailCoverage).toBe(
      expanded ? 'expanded' : 'reference-record',
    )
    const groupResult = await readPinnedCoreAlbumDetails(group, {
      page: 1,
      revision,
      snapshotDate,
    })
    expect(groupResult.details?.facts).toContainEqual({
      label: 'Source artists',
      value: expanded ? 'Pinned group artist & Guest' : 'Group artist & Guest',
    })
    expect(groupResult.details?.facts).toContainEqual({
      label: 'Primary type',
      value: 'Album',
    })
    if (expanded) {
      expect(groupResult.details?.facts).toContainEqual({
        label: 'Edition count',
        value: '0',
      })
    }
  },
)
