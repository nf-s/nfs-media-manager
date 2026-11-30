import type {
  JsonValue,
  MediaPluginScrapeContext,
} from '@repo/media-plugin-sdk'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readAlbumProviderDetails } from '@/lib/album-provider-details'
import { discogsPlugin } from '../discogs'
import {
  discogsCatalogueSnapshot,
  readDiscogsBarcodeCatalogue,
  readDiscogsCatalogue,
} from '../discogs-catalogue'

vi.mock('../discogs-catalogue', { spy: true })

const release = {
  id: 22,
  title: 'Example Album',
  artists: [{ id: 10, name: 'Example Artist' }],
  master_id: 11,
  country: 'AU',
  released: '2001-01-01',
  year: 2001,
  formats: [{ name: 'CD' }],
  labels: [{ name: 'Example Label' }],
  genres: ['Ambient'],
  tracklist: [{ type_: 'track', position: '1', title: 'Example Track' }],
}
const master = {
  id: 11,
  main_release: 22,
  title: release.title,
  genres: release.genres,
  artists: release.artists,
}
const community = { have: 9, want: 3, rating: { count: 4, average: 3 } }

function catalogueRow<T extends typeof master | typeof release>(
  kind: 'master' | 'release',
  record: T,
) {
  return {
    kind,
    id: String(record.id),
    record,
    sourceUrl: 'https://example.test/catalogue.parquet',
    rowGroup: 4,
    raw: { id: record.id, fixture: 'public catalogue test' },
  }
}

function context(type: 'master' | 'release') {
  const id = type === 'master' ? '11' : '22'
  return {
    mediaItemId: 'synthetic-album',
    mediaType: 'album',
    media: {
      title: release.title,
      artists: [release.artists[0]?.name ?? 'Example Artist'],
    },
    existingReferences: [
      {
        referenceType: type,
        externalId: id,
        isPrimary: true,
        metadata: { sourceProvider: 'discogs' },
      },
    ],
    albumCatalogue: {
      hasArtwork: true,
      hasDiscogsCommunity: true,
      communityReleaseId: '22',
      previousDetails: {
        facts: [
          { label: 'Have (release)', value: '9' },
          { label: 'Want (release)', value: '3' },
        ],
      },
    },
    secrets: { token: 'offline-fixture' },
    request: vi.fn<MediaPluginScrapeContext['request']>(async () =>
      Response.json({ ...release, community }),
    ),
    log: vi.fn(async () => undefined),
    recordCatalogueEvidence: vi.fn(),
  } satisfies MediaPluginScrapeContext
}

async function scrape(input: MediaPluginScrapeContext) {
  if (!discogsPlugin.scrapeMediaItem)
    throw new Error('Discogs scrape unavailable')
  return discogsPlugin.scrapeMediaItem(input)
}

afterEach(() => {
  vi.mocked(readDiscogsCatalogue).mockReset()
  vi.mocked(readDiscogsBarcodeCatalogue).mockReset()
})

const barcode = '012345678905'
const barcodeReference = {
  referenceType: 'upc',
  externalId: barcode,
  isPrimary: true,
}
const barcodeIndex = {
  provider: 'discogs',
  snapshotDate: release.released,
  revision: 'barcode-test',
  sourceUrl: 'https://example.test/codes.bin',
}

describe('Discogs catalogue in the regular scrape', () => {
  it('uses the exact corroborated barcode and ignores a catalogue-number posting', async () => {
    const input = {
      ...context('release'),
      existingReferences: [barcodeReference],
    }
    vi.mocked(readDiscogsBarcodeCatalogue).mockResolvedValueOnce({
      ...barcodeIndex,
      releaseIds: ['22', '23'],
    })
    vi.mocked(readDiscogsCatalogue)
      .mockResolvedValueOnce({
        ...catalogueRow('release', release),
        raw: {
          id: 22,
          identifiers: [{ type: 'Barcode', value: '0123 4567 8905' }],
        },
      })
      .mockResolvedValueOnce({
        ...catalogueRow('release', { ...release, id: 23 }),
        raw: { id: 23, identifiers: [{ type: 'Label Code', value: barcode }] },
      })
    const result = await scrape(input)
    expect(input.request).not.toHaveBeenCalled()
    expect(result.normalized.references).toMatchObject([
      { referenceType: 'release', externalId: '22' },
    ])
    expect(result.payload).toMatchObject({
      catalogue: {
        mode: 'snapshot',
        identity: { matchedBy: 'barcode', revision: barcodeIndex.revision },
      },
    })
  })

  it('uses live search when the snapshot barcode fits two pressings', async () => {
    const input = {
      ...context('release'),
      existingReferences: [barcodeReference],
    }
    input.request.mockResolvedValueOnce(
      Response.json({
        results: [
          {
            id: 22,
            type: 'release',
            title: `${release.artists[0]?.name} - ${release.title}`,
          },
        ],
      }),
    )
    vi.mocked(readDiscogsBarcodeCatalogue).mockResolvedValueOnce({
      ...barcodeIndex,
      releaseIds: ['22', '23'],
    })
    const snapshot = {
      ...catalogueRow('release', release),
      raw: { id: 22, identifiers: [{ type: 'Barcode', value: barcode }] },
    }
    vi.mocked(readDiscogsCatalogue)
      .mockResolvedValueOnce(snapshot)
      .mockResolvedValueOnce({
        ...catalogueRow('release', { ...release, id: 23 }),
        raw: { ...snapshot.raw, id: 23 },
      })
      .mockResolvedValueOnce(snapshot)
    const result = await scrape(input)
    expect(input.request).toHaveBeenCalledOnce()
    expect(result.payload).toMatchObject({
      catalogue: { mode: 'mixed', missingFields: ['identity'] },
    })
  })

  it('uses a typed MusicBrainz group link and a corroborating Discogs master', async () => {
    const input = context('master')
    const groupId = '11111111-1111-4111-8111-111111111111'
    const group = {
      id: groupId,
      title: release.title,
      'artist-credit': [
        {
          artist: {
            id: '22222222-2222-4222-8222-222222222222',
            name: 'Example Artist',
          },
        },
      ],
      relations: [
        {
          type: 'discogs',
          'type-id': '99e550f3-5ab4-3110-b5b9-fe01d970b126',
          'target-type': 'url',
          direction: 'forward',
          ended: false,
          url: { resource: 'https://www.discogs.com/master/11-Example-Album' },
        },
      ],
    }
    const source = { revision: 'test-musicbrainz', snapshotDate: '2026-11-28' }
    const rows: Record<string, JsonValue> = {
      'title:example album\texample artist': {
        kind: 'candidates',
        groupIds: [groupId],
        editionIds: [],
        truncated: false,
      },
      [`group:${groupId}`]: { kind: 'group', group },
    }
    const lookup: MediaPluginScrapeContext['lookupMusicBrainzCatalogue'] =
      async (key) => {
        const value = rows[key]
        return value ? { ...source, value } : null
      }
    vi.mocked(readDiscogsCatalogue)
      .mockResolvedValueOnce(catalogueRow('master', master))
      .mockResolvedValueOnce(catalogueRow('release', release))
    const result = await scrape({
      ...input,
      existingReferences: [],
      lookupMusicBrainzCatalogue: lookup,
    })
    expect(input.request).not.toHaveBeenCalled()
    expect(readDiscogsCatalogue).toHaveBeenCalledTimes(2)
    expect(result.payload).toMatchObject({
      catalogue: {
        mode: 'snapshot',
        identity: {
          ...source,
          provider: 'musicbrainz',
          releaseGroupId: groupId,
        },
      },
    })
    expect(result.normalized.references).toMatchObject([
      { referenceType: 'master', externalId: '11' },
    ])
    vi.mocked(readDiscogsCatalogue).mockResolvedValue(undefined)
    input.request.mockResolvedValueOnce(Response.json(master))
    input.request.mockResolvedValueOnce(
      Response.json({ ...release, community }),
    )
    await scrape({
      ...input,
      existingReferences: [],
      lookupMusicBrainzCatalogue: lookup,
    })
    expect(
      input.request.mock.calls.map(([url]) => new URL(String(url)).pathname),
    ).toEqual(['/masters/11', '/releases/22'])
  })
  it('uses the main release from the snapshot and preserves edition-scoped live values', async () => {
    const input = context('master')
    vi.mocked(readDiscogsCatalogue)
      .mockResolvedValueOnce(catalogueRow('master', master))
      .mockResolvedValueOnce(catalogueRow('release', release))
    const result = await scrape(input)
    expect(input.request).not.toHaveBeenCalled()
    expect(input.recordCatalogueEvidence).toHaveBeenCalledTimes(2)
    expect(result.payload).toMatchObject({
      catalogue: {
        ...discogsCatalogueSnapshot,
        mode: 'snapshot',
        missingFields: [],
        records: [
          { kind: 'master', id: '11', raw: { id: 11 } },
          { kind: 'release', id: '22', raw: { id: 22 } },
        ],
        retainedCommunity: { releaseId: '22', have: 9, want: 3 },
      },
    })
    expect(
      readAlbumProviderDetails('discogs', result.payload)?.facts,
    ).toContainEqual({ label: 'Have (release)', value: '9' })
    expect(result.normalized.tracks).toMatchObject([
      { title: 'Example Track', position: 1 },
    ])
    expect(result.normalized.mediaPatch?.metadata?.browse).toMatchObject({
      popularityDiscogs: 12,
    })
    expect(result.normalized.mediaPatch?.metadata?.browse).not.toHaveProperty(
      'ratingDiscogsValue',
    )
  })

  it('fetches the release for community data stamped for a different edition', async () => {
    const input = context('master')
    input.albumCatalogue.communityReleaseId = '24'
    vi.mocked(readDiscogsCatalogue)
      .mockResolvedValueOnce(catalogueRow('master', master))
      .mockResolvedValueOnce(catalogueRow('release', release))
    const result = await scrape(input)
    expect(input.request).toHaveBeenCalledTimes(1)
    expect(input.request.mock.calls[0]?.[0]).toEqual(
      new URL('https://api.discogs.com/releases/22'),
    )
    expect(result.payload).toMatchObject({
      catalogue: { mode: 'mixed', missingFields: ['community'] },
    })
    expect(result.normalized.mediaPatch?.metadata?.browse).toMatchObject({
      ratingDiscogsValue: 3,
      ratingDiscogsVotes: 4,
    })
  })

  it('retains the master snapshot when its main release needs a live lookup', async () => {
    const input = context('master')
    vi.mocked(readDiscogsCatalogue)
      .mockResolvedValueOnce(catalogueRow('master', master))
      .mockResolvedValueOnce(undefined)
    const result = await scrape(input)
    expect(input.request).toHaveBeenCalledTimes(1)
    expect(result.payload).toMatchObject({
      catalogue: {
        mode: 'mixed',
        missingFields: ['release'],
        records: [{ kind: 'master', id: '11' }],
      },
    })
  })

  it('falls back to the API on an exact release miss and records coverage', async () => {
    const input = context('release')
    vi.mocked(readDiscogsCatalogue).mockResolvedValueOnce(undefined)
    const result = await scrape(input)
    expect(input.request).toHaveBeenCalledTimes(1)
    expect(result.payload).toMatchObject({
      catalogue: { mode: 'mixed', missingFields: ['release'], records: [] },
    })
  })

  it('honors the rejected main release after recording the matched master evidence', async () => {
    const input = context('master')
    vi.mocked(readDiscogsCatalogue).mockResolvedValueOnce(
      catalogueRow('master', master),
    )
    await expect(
      scrape({
        ...input,
        isRejectedMatch: (reference) => reference.referenceType === 'release',
      }),
    ).rejects.toThrow('already rejected')
    expect(readDiscogsCatalogue).toHaveBeenCalledTimes(1)
    expect(input.request).not.toHaveBeenCalled()
    expect(input.recordCatalogueEvidence).toHaveBeenCalledOnce()
  })

  it('leaves an explicit refresh on the API path', async () => {
    const input = context('release')
    const result = await scrape({ ...input, albumCatalogue: undefined })
    expect(input.request).toHaveBeenCalledTimes(1)
    expect(readDiscogsCatalogue).not.toHaveBeenCalled()
    expect(result.payload).not.toHaveProperty('catalogue')
  })
})
