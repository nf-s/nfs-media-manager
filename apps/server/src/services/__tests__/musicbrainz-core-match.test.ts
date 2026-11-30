import { expect, it } from 'vitest'
import type { JsonValue, PluginReference } from '@repo/media-plugin-sdk'
import { matchCoreIdentity } from '../musicbrainz-core-match'

const recordingId = 'abcdef01-1111-4111-8111-111111111111'
const otherId = 'abcdef02-2222-4222-8222-222222222222'
const spotifyId = '1111111111111111111111'
const tidalId = '123456'
const name = 'Recording Fixture'
const artists = ['Artist Fixture']
const recording = {
  kind: 'recording',
  id: recordingId,
  name,
  aliases: [],
  artists,
  durationMs: 180000,
  services: [],
  isrcs: [],
}
const reference = (
  sourceProvider: string,
  referenceType: string,
  externalId: string,
): PluginReference => ({
  referenceType,
  externalId,
  isPrimary: false,
  metadata: { sourceProvider },
})
const lookup = (rows: Map<string, JsonValue>) => async (key: string) => {
  const value = rows.get(key)
  return value === undefined
    ? null
    : { revision: 'fixture-core', snapshotDate: '2026-01-01', value }
}

it.each([
  ['spotify', spotifyId],
  ['tidal', tidalId],
])(
  'uses a verified stored Sonovault %s track link as Core evidence',
  async (provider, externalId) => {
    const alias = reference('sonovault', `${provider}-track`, externalId)
    const rows = new Map<string, JsonValue>([
      [
        `${provider}-track:${externalId}`,
        { kind: 'identities', ids: [recordingId], truncated: false },
      ],
      [
        `recording:${recordingId}`,
        { ...recording, services: [{ provider, id: externalId }] },
      ],
    ])
    const run = (verified: boolean) =>
      matchCoreIdentity(
        {
          kind: 'track',
          title: name,
          artists,
          references: [{ ...alias, metadata: { ...alias.metadata, verified } }],
        },
        lookup(rows),
      )
    expect(await run(false)).toBeNull()
    expect(await run(true)).toMatchObject({
      matchedBy: `${provider}-track`,
      identities: expect.arrayContaining([
        { provider, referenceType: 'track', externalId },
      ]),
    })
  },
)

it('uses a Sonovault digital barcode only with the stored confirmation from its release response', async () => {
  const receipt = {
    url: null,
    fetchedAt: '2026-01-01T00:00:00Z',
    responseId: 'release-response',
    jobId: 'release-job',
    editionId: null,
    matchedEdition: false,
  }
  const upc = '123456789012'
  const credit = [{ artist: { id: otherId, name: artists[0] ?? '' } }]
  const refs = new Map<string, JsonValue>([
    [
      `barcode:00${upc}`,
      {
        kind: 'candidates',
        groupIds: [otherId],
        editionIds: [recordingId],
        truncated: false,
      },
    ],
    [
      `edition:${recordingId}`,
      {
        kind: 'edition',
        groupId: otherId,
        edition: {
          id: recordingId,
          title: name,
          'artist-credit': credit,
          barcode: upc,
        },
      },
    ],
    [
      `group:${otherId}`,
      {
        kind: 'group',
        group: { id: otherId, title: name, 'artist-credit': credit },
      },
    ],
  ])
  const barcode = reference('sonovault', 'digital-upc', upc)
  const release = reference('sonovault', 'sonovault-release', '87654321')
  const run = (responseId: string) =>
    matchCoreIdentity(
      {
        kind: 'album',
        title: name,
        artists,
        references: [
          { ...barcode, metadata: { ...barcode.metadata, ...receipt } },
          {
            ...release,
            isPrimary: true,
            metadata: {
              ...release.metadata,
              ...receipt,
              responseId,
              confirmedBy: ['upc'],
            },
          },
        ],
      },
      lookup(refs),
    )
  expect(await run('different-response')).toBeNull()
  expect(await run(receipt.responseId)).toMatchObject({ matchedBy: 'barcode' })
})

it.each(['track', 'artist'] as const)(
  'reconciles a historical %s MBID with its canonical identity',
  async (kind) => {
    const type = kind === 'track' ? 'recording' : 'artist'
    const canonical = { ...recording, kind: type }
    const read = lookup(
      new Map([
        [`${type}:${otherId}`, canonical],
        [`${type}:${recordingId}`, canonical],
      ]),
    )
    const input = {
      kind,
      title: name,
      artists,
      references: [
        reference('musicbrainz', type, otherId),
        reference('musicbrainz', type, recordingId),
      ],
    }
    expect(await matchCoreIdentity(input, read)).toMatchObject({
      identities: [
        {
          provider: 'musicbrainz',
          referenceType: type,
          externalId: recordingId,
        },
      ],
      redirects: [
        { referenceType: type, externalId: otherId, canonicalId: recordingId },
      ],
    })
    expect(
      await matchCoreIdentity(
        input,
        lookup(new Map([[`${type}:${recordingId}`, canonical]])),
      ),
    ).toBeNull()
  },
)

it('reconciles proven historical release-group and edition IDs with their canonical album', async () => {
  const groupId = 'abcdef03-3333-4333-8333-333333333333'
  const oldGroupId = 'abcdef04-4444-4444-8444-444444444444'
  const credit = [{ artist: { id: otherId, name: artists[0] ?? '' } }]
  const group = {
    kind: 'group',
    group: { id: groupId, title: name, 'artist-credit': credit },
  }
  const release = {
    kind: 'edition',
    groupId,
    edition: { id: recordingId, title: name, 'artist-credit': credit },
  }
  const rows = new Map<string, JsonValue>([
    ['group:' + oldGroupId, group],
    ['group:' + groupId, group],
    ['edition:' + otherId, release],
    ['edition:' + recordingId, release],
  ])
  expect(
    await matchCoreIdentity(
      {
        kind: 'album',
        title: name,
        artists,
        references: [
          reference('musicbrainz', 'release-group', oldGroupId),
          reference('musicbrainz', 'release-group', groupId),
          reference('musicbrainz', 'release', otherId),
          reference('musicbrainz', 'release', recordingId),
        ],
      },
      lookup(rows),
    ),
  ).toMatchObject({
    redirects: [
      {
        referenceType: 'release-group',
        externalId: oldGroupId,
        canonicalId: groupId,
      },
      {
        referenceType: 'release',
        externalId: otherId,
        canonicalId: recordingId,
      },
    ],
  })
})

it('uses a known recording even if its supplied streaming IDs are absent from the index', async () => {
  expect(
    await matchCoreIdentity(
      {
        kind: 'track',
        title: name,
        artists,
        references: [
          reference('spotify', 'track', spotifyId),
          reference('musicbrainz', 'recording', recordingId),
          reference('tidal', 'track', tidalId),
        ],
      },
      lookup(new Map([['recording:' + recordingId, recording]])),
    ),
  ).toMatchObject({
    matchedBy: 'recording',
    identities: [
      {
        provider: 'musicbrainz',
        referenceType: 'recording',
        externalId: recordingId,
      },
    ],
  })
})

it('keeps an indexed contradictory service identity unresolved', async () => {
  expect(
    await matchCoreIdentity(
      {
        kind: 'track',
        title: name,
        artists,
        references: [
          reference('musicbrainz', 'recording', recordingId),
          reference('spotify', 'spotify-track', spotifyId),
        ],
      },
      lookup(
        new Map<string, JsonValue>([
          ['recording:' + recordingId, recording],
          [
            'spotify-track:' + spotifyId,
            { kind: 'identities', ids: [otherId], truncated: false },
          ],
        ]),
      ),
    ),
  ).toBeNull()
})

it('uses only verified cross-provider recording IDs and does not replace an unindexed service identity', async () => {
  const externalId = ` ${recordingId.toUpperCase()} `
  const stored = reference('sonovault', 'musicbrainz-recording', externalId)
  const coreLookup = lookup(
    new Map([
      [
        'recording:' + recordingId,
        { ...recording, services: [{ provider: 'tidal', id: '456789' }] },
      ],
    ]),
  )
  const input = {
    kind: 'track' as const,
    title: name,
    artists,
    references: [stored, reference('tidal', 'track', tidalId)],
  }
  expect(await matchCoreIdentity(input, coreLookup)).toBeNull()
  expect(
    await matchCoreIdentity(
      {
        ...input,
        references: [
          { ...stored, metadata: { ...stored.metadata, verified: true } },
          ...input.references.slice(1),
        ],
      },
      coreLookup,
    ),
  ).toMatchObject({
    identities: [
      {
        provider: 'musicbrainz',
        referenceType: 'recording',
        externalId: recordingId,
      },
    ],
  })
})

it('accepts a Last.fm artist MBID as an artist identity only', async () => {
  const coreLookup = lookup(
    new Map<string, JsonValue>([
      [
        'artist:' + recordingId,
        { ...recording, kind: 'artist', artists: [], durationMs: null },
      ],
      ['recording:' + recordingId, recording],
    ]),
  )
  const references = [reference('lastfm', 'artist', recordingId)]
  expect(
    await matchCoreIdentity(
      { kind: 'artist', title: name, artists: [], references },
      coreLookup,
    ),
  ).toMatchObject({
    identities: [
      {
        provider: 'musicbrainz',
        referenceType: 'artist',
        externalId: recordingId,
      },
    ],
  })
  expect(
    await matchCoreIdentity(
      { kind: 'track', title: name, artists, references },
      coreLookup,
    ),
  ).toBeNull()
})

it('uses the verified Sonovault edition, excluding different pressings from the merged source release', async () => {
  const release = reference('sonovault', 'musicbrainz-release', recordingId)
  const otherEdition = reference('sonovault', 'musicbrainz-release', otherId)
  const groupId = 'abcdef03-3333-4333-8333-333333333333'
  const credit = [{ artist: { id: otherId, name: artists[0] ?? '' } }]
  const coreLookup = lookup(
    new Map<string, JsonValue>([
      [
        'edition:' + recordingId,
        {
          kind: 'edition',
          groupId,
          edition: { id: recordingId, title: name, 'artist-credit': credit },
        },
      ],
      [
        'group:' + groupId,
        {
          kind: 'group',
          group: { id: groupId, title: name, 'artist-credit': credit },
        },
      ],
    ]),
  )
  expect(
    await matchCoreIdentity(
      {
        kind: 'album',
        title: name,
        artists,
        references: [
          {
            ...release,
            metadata: { ...release.metadata, matchedEdition: true },
          },
          {
            ...otherEdition,
            metadata: { ...otherEdition.metadata, matchedEdition: false },
          },
        ],
      },
      coreLookup,
    ),
  ).toMatchObject({
    identities: [
      {
        provider: 'musicbrainz',
        referenceType: 'release-group',
        externalId: groupId,
      },
      {
        provider: 'musicbrainz',
        referenceType: 'release',
        externalId: recordingId,
      },
    ],
  })
})

it('leaves disagreeing album barcodes unresolved and ignores a zero placeholder', async () => {
  const releaseId = recordingId
  const groupId = otherId
  const credit = [{ artist: { id: otherId, name: artists[0] ?? '' } }]
  const upc = '123456789012'
  const rows = new Map<string, JsonValue>([
    [
      'barcode:00' + upc,
      {
        kind: 'candidates',
        editionIds: [releaseId],
        groupIds: [groupId],
        truncated: false,
      },
    ],
    [
      'edition:' + releaseId,
      {
        kind: 'edition',
        groupId,
        edition: {
          id: releaseId,
          title: name,
          'artist-credit': credit,
          barcode: upc,
        },
      },
    ],
    [
      'group:' + groupId,
      {
        kind: 'group',
        group: { id: groupId, title: name, 'artist-credit': credit },
      },
    ],
  ])
  const run = (ean: string) =>
    matchCoreIdentity(
      {
        kind: 'album',
        title: name,
        artists,
        references: [
          reference('spotify', 'upc', upc),
          reference('spotify', 'ean', ean),
        ],
      },
      lookup(rows),
    )
  expect(await run('1111111111111')).toBeNull()
  expect(await run('0000000000000')).toMatchObject({ matchedBy: 'barcode' })
})
