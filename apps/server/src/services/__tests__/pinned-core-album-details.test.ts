import { expect, it, vi } from 'vitest'
import type { JsonValue } from '@repo/schemas/common'
import {
  pinnedEditionUrlAddresses,
  readPinnedAlbumRelationships,
  readPinnedCoreAlbumDetails,
} from '../pinned-core-album-details'
import {
  coreAlbumAddresses,
  effectiveCoreAlbumAddress,
} from '../musicbrainz-core-album-addresses'
const stores = vi.hoisted(() => ({
  identity: new Map<string, JsonValue>(),
  details: new Map<string, JsonValue>(),
  editionUrls: new Map<
    string,
    { snapshotDate: string; revision: string; value: JsonValue }
  >(),
}))
const snapshotDate = '2026-07-01',
  revision = 'core-2026-07-01-bbbbbbbbbbbb-v1'
vi.mock('../album-catalogue', () => ({
  musicBrainzCatalogueLookup: () => async (key: string) =>
    stores.identity.has(key)
      ? { snapshotDate, revision, value: stores.identity.get(key) }
      : null,
  musicBrainzCatalogueBatchLookup: (lane: string) => async (keys: string[]) =>
    lane === 'album-edition-urls'
      ? new Map(
          keys.flatMap((key) => {
            const row = stores.editionUrls.get(key)
            return row ? [[key, row]] : []
          }),
        )
      : new Map(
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

it('combines pinned edition addresses with compact streaming links without an expanded pack', async () => {
  const key = `edition:${edition}`
  const discogs = {
    service: 'discogs',
    referenceType: 'release',
    externalId: '456',
    url: 'https://www.discogs.com/release/456',
    relationship: 'discogs',
  }
  const tidal = 'https://tidal.com/browse/album/101'
  const value = {
    kind: 'edition-urls',
    id: edition,
    canonicalId: edition,
    groupId: group,
    addresses: [discogs],
  }
  const row = {
    snapshotDate,
    revision: 'core-edition-urls-2026-07-01-bbbbbbbbbbbb-v2',
    value,
  }
  const pin = { groupId: group, releaseId: edition, revision, snapshotDate }
  stores.details.clear()
  stores.identity.set(key, {
    kind: 'edition',
    groupId: group,
    edition: {
      id: edition,
      relations: [
        { type: 'streaming', 'target-type': 'url', url: { resource: tidal } },
      ],
    },
  })
  stores.editionUrls.set(key, row)
  try {
    expect(pinnedEditionUrlAddresses(pin, row)).toEqual([discogs])
    expect((await readPinnedAlbumRelationships(pin)).edition).toEqual([
      { label: 'discogs', url: discogs.url },
      { label: 'streaming', url: tidal },
    ])
    expect(
      pinnedEditionUrlAddresses(pin, {
        ...row,
        value: { ...value, groupId: edition },
      }),
    ).toBeUndefined()
    expect(
      pinnedEditionUrlAddresses(pin, {
        ...row,
        value: { ...value, id: group },
      }),
    ).toBeUndefined()
    expect(
      pinnedEditionUrlAddresses(pin, {
        ...row,
        value: { ...value, addresses: [{ ...discogs, externalId: '300' }] },
      }),
    ).toBeUndefined()
    stores.editionUrls.set(key, {
      ...row,
      revision: 'core-edition-urls-2026-07-01-aaaaaaaaaaaa-v2',
    })
    expect((await readPinnedAlbumRelationships(pin)).edition).toEqual([
      { label: 'streaming', url: tidal },
    ])
  } finally {
    stores.editionUrls.clear()
  }
})

it('uses compact group addresses and the selected edition from bounded expanded pages', async () => {
  stores.identity.clear()
  stores.details.clear()
  const groupKey = `group:${group}`
  const editionKey = `edition:${edition}`
  stores.identity.set(groupKey, {
    kind: 'group',
    group: {
      id: group,
      relations: [
        {
          type: 'discogs',
          'target-type': 'url',
          ended: false,
          url: { resource: 'http://www.discogs.com/master/100-fixture' },
        },
        {
          type: 'other databases',
          'target-type': 'url',
          ended: false,
          url: { resource: 'https://www.last.fm/music/Fixture/Album' },
        },
        {
          type: 'other databases',
          'target-type': 'url',
          ended: true,
          url: { resource: 'https://www.last.fm/music/Fixture/Ended' },
        },
        {
          type: 'other databases',
          'target-type': 'url',
          ended: false,
          url: {
            resource: 'https://rateyourmusic.com/release/album/fixture/album/',
          },
        },
        {
          type: 'streaming',
          'target-type': 'url',
          ended: false,
          url: { resource: 'https://tidal.com/browse/album/451' },
        },
      ],
    },
  })
  stores.details.set(editionKey, {
    kind: 'edition',
    id: edition,
    groupId: group,
    title: 'Fixture',
    sections: { relationships: 2 },
  })
  stores.details.set(`${editionKey}:relationships:1`, {
    kind: 'edition',
    id: edition,
    section: 'relationships',
    page: 1,
    pages: 2,
    items: [],
  })
  stores.details.set(`${editionKey}:relationships:2`, {
    kind: 'edition',
    id: edition,
    section: 'relationships',
    page: 2,
    pages: 2,
    items: [
      {
        type: { name: 'discogs' },
        direction: 'forward',
        link: { ended: false },
        entity1: {
          kind: 'url',
          raw: { url: 'https://www.discogs.com/release/200' },
        },
      },
    ],
  })
  const pin = { groupId: group, releaseId: edition, revision, snapshotDate }
  const addresses = coreAlbumAddresses(
    pin,
    await readPinnedAlbumRelationships(pin),
  )
  expect(
    addresses.map(({ service, externalId, scope }) => [
      service,
      externalId,
      scope,
    ]),
  ).toEqual([
    ['discogs', '100', 'release-group'],
    ['lastfm', 'https://www.last.fm/music/Fixture/Album', 'release-group'],
    [
      'rym',
      'https://rateyourmusic.com/release/album/fixture/album/',
      'release-group',
    ],
    ['discogs', '200', 'release'],
  ])
  const read = { addresses, references: [], overrides: [], rejected: [] }
  const discogs = { id: 'discogs', identifierTypes: ['master', 'release'] }
  const alias = { id: 'example-rating-adapter', identifierTypes: ['rym-url'] }
  expect(effectiveCoreAlbumAddress(discogs, read)?.externalId).toBe('200')
  expect(effectiveCoreAlbumAddress(alias, read)?.provider).toBe(alias.id)
  expect(
    effectiveCoreAlbumAddress(discogs, {
      ...read,
      overrides: [
        { provider: 'discogs', referenceType: 'release', externalId: '300' },
      ],
    }),
  ).toBeUndefined()
  expect(
    effectiveCoreAlbumAddress(discogs, {
      ...read,
      rejected: [
        {
          provider: 'discogs',
          sourceProvider: 'discogs',
          referenceType: 'release',
          identifier: '200',
          aliases: [],
        },
      ],
    }),
  ).toBeUndefined()
  stores.details.delete(`${editionKey}:relationships:1`)
  expect(
    coreAlbumAddresses(pin, await readPinnedAlbumRelationships(pin)),
  ).not.toEqual(addresses)
  expect(
    coreAlbumAddresses(pin, await readPinnedAlbumRelationships(pin)).every(
      (address) => address.scope === 'release-group',
    ),
  ).toBe(true)
})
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
