import type { JsonValue } from '@repo/schemas/common'
import type { SeriesMemberRosterPage } from '@repo/schemas/musicbrainz-series-directory'
import { beforeEach, expect, it, vi } from 'vitest'
import {
  decidePinnedSeriesAddressOwners,
  readPinnedSeriesAddresses,
  verifyPinnedSeriesAddressCatalogues,
  type PinnedSeriesAddressEvidence,
} from '../pinned-series-address-owners'

const stores = vi.hoisted(() => ({
  albums: new Map<
    string,
    { revision: string; snapshotDate: string; value: JsonValue }
  >(),
  editions: new Map<
    string,
    { revision: string; snapshotDate: string; value: JsonValue }
  >(),
  lookups: vi.fn(),
  unavailableEdition: false,
}))
vi.mock('../album-catalogue', () => ({
  musicBrainzCatalogueBatchLookup: (
    lane: string,
    pin: { snapshot?: string; expectedSnapshot?: string },
  ) => {
    if (lane === 'album-edition-urls' && stores.unavailableEdition) return
    const store =
      lane === 'album-edition-urls' ? stores.editions : stores.albums
    return async (keys: string[]) => {
      stores.lookups(lane, pin, keys)
      return new Map(
        keys.flatMap((key) => {
          const row = store.get(key)
          return row ? [[key, row]] : []
        }),
      )
    }
  },
}))

const groupId = 'abcdef01-1111-4111-8111-111111111111'
const releaseId = 'abcdef01-2222-4222-8222-222222222222'
const otherReleaseId = 'abcdef01-3333-4333-8333-333333333333'
const mirrorCommit = 'b'.repeat(40)
const snapshotDate = '2026-07-01'
const snapshot = '2026-07-01-bbbbbbbbbbbb'
const revision = `musicbrainz-series-members-${snapshot}-v4`
const compactRevision = `musicbrainz-${snapshot}-v3`
const editionRevision = `core-edition-urls-${snapshot}-v2`
const editionLink = 'https://www.discogs.com/release/456'

function pin(
  member: Pick<
    SeriesMemberRosterPage['members'][number],
    'id' | 'entityType' | 'relationId' | 'groupId'
  >,
) {
  return {
    revision,
    snapshotDate,
    mirrorCommit,
    member: {
      ...member,
      title: 'Example Album',
      artist: 'Example Artist',
      sourceOrder: 0,
      number: '3.5',
      ended: false,
    },
  }
}

const group = pin({ id: groupId, entityType: 'release_group', relationId: 1 })
const edition = pin({
  id: releaseId,
  entityType: 'release',
  groupId,
  relationId: 2,
})
const editionRecord = {
  kind: 'edition-urls',
  id: releaseId,
  canonicalId: releaseId,
  groupId,
  addresses: [
    {
      service: 'discogs',
      referenceType: 'release',
      externalId: '456',
      url: editionLink,
      relationship: 'discogs',
    },
  ],
}
const editionAddress: PinnedSeriesAddressEvidence = {
  provider: 'discogs',
  referenceType: 'release',
  externalId: '456',
  url: editionLink,
  scope: 'release',
  musicBrainzId: releaseId,
  revision: editionRevision,
  snapshotDate,
  mirrorCommit,
}

beforeEach(() => {
  stores.albums.clear()
  stores.editions.clear()
  stores.lookups.mockClear()
  stores.unavailableEdition = false
})

it('reads real compact group shapes separately from exact-edition addresses and retains their source revisions', async () => {
  const lastfm = 'https://www.last.fm/music/Example+Artist/Example+Album'
  const rym =
    'https://rateyourmusic.com/release/album/example-artist/example-album/'
  stores.albums.set(`group:${groupId}`, {
    revision: compactRevision,
    snapshotDate,
    value: {
      kind: 'group',
      group: {
        id: groupId,
        relations: [
          {
            type: 'discogs',
            'target-type': 'url',
            url: { resource: 'https://www.discogs.com/master/1' },
          },
          {
            type: 'discogs',
            'target-type': 'url',
            url: { resource: editionLink },
          },
          { type: 'review', 'target-type': 'url', url: { resource: rym } },
          { type: 'last.fm', 'target-type': 'url', url: { resource: lastfm } },
          {
            type: 'discogs',
            'target-type': 'url',
            ended: true,
            url: { resource: 'https://www.discogs.com/master/9' },
          },
        ],
      },
    },
  })
  stores.editions.set(`edition:${releaseId}`, {
    revision: editionRevision,
    snapshotDate,
    value: editionRecord,
  })
  const result = await readPinnedSeriesAddresses([
    group,
    edition,
    pin({ id: otherReleaseId, entityType: 'release', groupId, relationId: 3 }),
  ])
  expect(result.get(1)?.evidence).toEqual([
    expect.objectContaining({
      provider: 'discogs',
      referenceType: 'master',
      externalId: '1',
      revision: compactRevision,
      scope: 'release-group',
      musicBrainzId: groupId,
    }),
    expect.objectContaining({
      provider: 'rym',
      referenceType: 'rym-url',
      externalId: rym,
      revision: compactRevision,
      scope: 'release-group',
    }),
    expect.objectContaining({
      provider: 'lastfm',
      referenceType: 'url',
      externalId: lastfm,
      revision: compactRevision,
      scope: 'release-group',
    }),
  ])
  expect(result.get(2)?.evidence).toEqual([editionAddress])
  expect(result.get(3)?.evidence).toEqual([])
  expect(stores.lookups.mock.calls).toEqual([
    ['albums', { expectedSnapshot: snapshot }, [`group:${groupId}`]],
    [
      'album-edition-urls',
      { snapshot },
      [`edition:${releaseId}`, `edition:${otherReleaseId}`],
    ],
  ])
})

it('distinguishes a catalogue-verified negative address from a missing pack and refuses a wrong-scope edition', async () => {
  expect((await readPinnedSeriesAddresses([group])).get(1)?.evidence).toEqual(
    [],
  )
  stores.unavailableEdition = true
  await expect(verifyPinnedSeriesAddressCatalogues(edition)).rejects.toThrow(
    'catalogue is unavailable',
  )
  await expect(readPinnedSeriesAddresses([edition])).rejects.toThrow(
    'catalogue is unavailable',
  )
  stores.unavailableEdition = false
  stores.editions.set(`edition:${releaseId}`, {
    revision: editionRevision,
    snapshotDate,
    value: { ...editionRecord, groupId: otherReleaseId },
  })
  await expect(readPinnedSeriesAddresses([edition])).rejects.toThrow(
    'catalogue is unavailable',
  )
})

function claim(
  id: string | null,
  source: 'reference' | 'override' = 'reference',
) {
  return {
    id,
    key: '["discogs","release","456"]',
    provider: 'discogs',
    reference_type: 'release',
    external_id: '456',
    metadata: null,
    source,
    hidden: false,
  }
}

const local = claim('album-one')
const sources = new Map([[2, { groupId, evidence: [editionAddress] }]])
const noLocalContext = {
  references: new Map(),
  overrides: new Map(),
  states: new Map(),
  rejections: new Map(),
}

it('accepts one exact release owner and blocks two owners', () => {
  expect(
    decidePinnedSeriesAddressOwners(
      sources,
      new Map([[local.key, [local]]]),
      noLocalContext,
    ).get(2),
  ).toEqual({
    owners: [{ id: local.id, evidence: [editionAddress] }],
    blocked: false,
  })
  expect(
    decidePinnedSeriesAddressOwners(
      sources,
      new Map([[local.key, [local, claim('album-two')]]]),
      noLocalContext,
    ).get(2),
  ).toMatchObject({
    blocked: true,
    owners: [{ id: 'album-one' }, { id: 'album-two' }],
  })
})

it('blocks an explicit rejection, a different typed MusicBrainz edition, and a newer Discogs override', () => {
  const matches = new Map([[local.key, [local]]])
  for (const context of [
    {
      rejections: new Map([
        [
          'album-one',
          [
            {
              provider: 'discogs',
              sourceProvider: 'discogs',
              referenceType: 'release',
              identifier: '456',
              aliases: [],
            },
          ],
        ],
      ]),
    },
    {
      references: new Map([
        [
          'album-one',
          [
            {
              provider: 'musicbrainz',
              referenceType: 'release',
              externalId: otherReleaseId,
            },
          ],
        ],
      ]),
    },
    {
      overrides: new Map([
        [
          'album-one',
          [{ provider: 'discogs', referenceType: 'master', externalId: '1' }],
        ],
      ]),
    },
  ])
    expect(
      decidePinnedSeriesAddressOwners(sources, matches, {
        ...noLocalContext,
        ...context,
      }).get(2),
    ).toEqual({ blocked: true, owners: [] })
})

it('does not revive an old manual address when its target was reassigned', () => {
  const superseded = claim('album-one', 'override')
  const context = {
    ...noLocalContext,
    overrides: new Map([
      [
        'album-one',
        [
          { provider: 'discogs', referenceType: 'release', externalId: '456' },
          { provider: 'discogs', referenceType: 'release', externalId: '999' },
        ],
      ],
    ]),
  }
  expect(
    decidePinnedSeriesAddressOwners(
      sources,
      new Map([[local.key, [superseded]]]),
      context,
    ).get(2),
  ).toEqual({ blocked: false, owners: [] })
})

it('recognizes a registered RYM provider with the same legacy HTTP album address', () => {
  const url =
    'https://rateyourmusic.com/release/album/fixture-artist/fixture-album/'
  const proof: PinnedSeriesAddressEvidence = {
    ...editionAddress,
    provider: 'rym',
    scope: 'release-group',
    musicBrainzId: groupId,
    referenceType: 'rym-url',
    externalId: url,
    url,
  }
  const key =
    '["rym","rym-url","rateyourmusic.com/release/album/fixture-artist/fixture-album"]'
  const row = {
    ...local,
    key,
    provider: 'serply',
    reference_type: 'rym-url',
    external_id:
      'http://www.rateyourmusic.com/release/album/fixture-artist/fixture-album',
  }
  expect(
    decidePinnedSeriesAddressOwners(
      new Map([[1, { groupId, evidence: [proof] }]]),
      new Map([[key, [row]]]),
      noLocalContext,
    ).get(1),
  ).toEqual({
    blocked: false,
    owners: [{ id: 'album-one', evidence: [proof] }],
  })
})
