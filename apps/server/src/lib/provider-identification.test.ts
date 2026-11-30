import { describe, expect, it } from 'vitest'
import {
  canIdentifyMedia,
  hasProviderIdentifier,
  spotifyAlbumBarcode,
} from '@repo/schemas/provider-identification'
import { tidalPlugin } from '@/plugins/builtin/tidal'
import { spotifyPlugin } from '@/plugins/builtin/spotify'

describe('provider-specific album identification', () => {
  it('accepts shared validated RYM URLs for Serply, including corrected review URLs', () => {
    const provider = { id: 'serply', identifierTypes: ['rym-url'] }
    expect(
      hasProviderIdentifier(provider, 'album', [
        {
          provider: 'google-custom-search',
          referenceType: 'rym-url',
          externalId:
            'https://rateyourmusic.com/release/album/charli-xcx/brat/',
        },
      ]),
    ).toBe(true)
    expect(
      hasProviderIdentifier(provider, 'album', [
        {
          provider: 'retired-provider',
          referenceType: 'rym-url',
          externalId:
            'https://rateyourmusic.com/music-review/cyarbrough/marina-herlop/dja-dja/302502412',
        },
      ]),
    ).toBe(true)
    expect(
      hasProviderIdentifier(provider, 'album', [
        {
          provider: 'retired-provider',
          referenceType: 'rym-url',
          externalId: 'https://attacker.test/release/album/a/b/',
        },
      ]),
    ).toBe(false)
  })
  const provider = { id: 'spotify', identifierTypes: ['album'] }
  it('does not use another provider album ID as a Spotify ID', () => {
    expect(
      hasProviderIdentifier(provider, 'album', [
        { provider: 'lastfm', referenceType: 'album', externalId: 'some-id' },
      ]),
    ).toBe(false)
    expect(
      hasProviderIdentifier(provider, 'album', [
        {
          provider: 'spotify',
          referenceType: 'album',
          externalId: '52kBHAvk3mxswlCWcHrSC4',
        },
      ]),
    ).toBe(true)
  })
  it('permits artist/title matching only when the provider supports it', () => {
    const item = {
      mediaType: 'album',
      title: 'Test album',
      artists: ['Test artist'],
      providerReferences: [],
    } satisfies Parameters<typeof canIdentifyMedia>[1]
    expect(canIdentifyMedia(provider, item)).toBe(false)
    expect(
      canIdentifyMedia({ ...provider, supportsNameLookup: true }, item),
    ).toBe(true)
    expect(
      canIdentifyMedia(
        { ...provider, supportsNameLookup: true },
        { ...item, artists: [] },
      ),
    ).toBe(false)
    expect(
      canIdentifyMedia(
        { ...provider, supportsNameLookup: true },
        { ...item, title: ' ' },
      ),
    ).toBe(false)
  })
  it('allows validated shared barcodes but never treats arbitrary provider IDs as shared', () => {
    const barcodeProvider = { id: 'musicbrainz', identifierTypes: ['upc'] }
    expect(
      hasProviderIdentifier(barcodeProvider, 'album', [
        {
          provider: 'spotify',
          referenceType: 'upc',
          externalId: '0123456789012',
        },
      ]),
    ).toBe(true)
    expect(
      hasProviderIdentifier(barcodeProvider, 'album', [
        {
          provider: 'spotify',
          referenceType: 'upc',
          externalId: 'not-a-barcode',
        },
      ]),
    ).toBe(false)
  })
  it('accepts explicitly namespaced Spotify IDs from CSV imports', () => {
    const spotify = { id: 'spotify', identifierTypes: ['album', 'spotify'] }
    expect(
      hasProviderIdentifier(spotify, 'album', [
        {
          provider: 'album-csv',
          referenceType: 'spotify',
          externalId: '52kBHAvk3mxswlCWcHrSC4',
        },
      ]),
    ).toBe(true)
    expect(
      hasProviderIdentifier(spotify, 'album', [
        {
          provider: 'album-csv',
          referenceType: 'spotify',
          externalId: 'bad-id',
        },
      ]),
    ).toBe(false)
  })
  it('accepts a typed Spotify album URI or URL and ignores blocked references', () => {
    const ref = {
      provider: 'spotify',
      referenceType: 'spotify_album',
      externalId: 'spotify:album:52kBHAvk3mxswlCWcHrSC4',
    }
    expect(hasProviderIdentifier(spotifyPlugin.manifest, 'album', [ref])).toBe(
      true,
    )
    expect(
      hasProviderIdentifier(spotifyPlugin.manifest, 'album', [
        {
          ...ref,
          externalId: 'https://open.spotify.com/album/52kBHAvk3mxswlCWcHrSC4',
        },
      ]),
    ).toBe(true)
    expect(
      hasProviderIdentifier(spotifyPlugin.manifest, 'album', [
        {
          ...ref,
          externalId: 'spotify:track:52kBHAvk3mxswlCWcHrSC4',
        },
      ]),
    ).toBe(false)
    const blocked = { ...ref, metadata: { verified: false } }
    expect(
      hasProviderIdentifier(spotifyPlugin.manifest, 'album', [blocked]),
    ).toBe(false)
  })

  it('recognizes a unique EAN and requires a valid numeric TIDAL album ID', () => {
    const ean = {
      provider: 'spotify',
      referenceType: 'ean',
      externalId: '0012345678901',
    }
    expect(hasProviderIdentifier(tidalPlugin.manifest, 'album', [ean])).toBe(
      true,
    )
    expect(hasProviderIdentifier(spotifyPlugin.manifest, 'album', [ean])).toBe(
      true,
    )
    expect(
      hasProviderIdentifier(tidalPlugin.manifest, 'album', [
        { ...ean, provider: 'discogs' },
      ]),
    ).toBe(false)
    expect(
      hasProviderIdentifier(tidalPlugin.manifest, 'album', [
        {
          provider: 'tidal',
          referenceType: 'album',
          externalId: 'not-an-id',
        },
      ]),
    ).toBe(false)
  })
  it('normalizes barcode aliases for matching and ignores placeholder or conflicting codes', () => {
    expect(
      spotifyAlbumBarcode({ upc: '012345678901', ean: '0012345678901' }),
    ).toBe('012345678901')
    expect(
      spotifyAlbumBarcode({ upc: '000000000000', ean: '0012345678901' }),
    ).toBe('0012345678901')
    expect(
      spotifyAlbumBarcode({ upc: '999999999999', ean: '0012345678901' }),
    ).toBeUndefined()
  })
  it('allows TIDAL album lookup from an exact MusicBrainz edition alone', () => {
    const reference = {
      provider: 'musicbrainz',
      referenceType: 'release',
      externalId: '11111111-1111-4111-8111-111111111111',
    }
    const album = {
      mediaType: 'album',
      title: '',
      artists: [],
      providerReferences: [reference],
    } satisfies Parameters<typeof canIdentifyMedia>[1]
    expect(canIdentifyMedia(tidalPlugin.manifest, album)).toBe(true)
    for (const invalid of [
      { ...reference, referenceType: 'release-group' },
      { ...reference, provider: 'discogs' },
      { ...reference, externalId: 'not-a-mbid' },
    ])
      expect(
        canIdentifyMedia(tidalPlugin.manifest, {
          ...album,
          providerReferences: [invalid],
        }),
      ).toBe(false)
  })
  it('retains shared film identity and validates supported identifiers', () => {
    const filmProvider = { id: 'omdb', identifierTypes: ['imdb'] }
    expect(
      hasProviderIdentifier(filmProvider, 'film', [
        { provider: 'tmdb', referenceType: 'imdb', externalId: 'tt1234' },
      ]),
    ).toBe(true)
    expect(
      hasProviderIdentifier(filmProvider, 'film', [
        { provider: 'tmdb', referenceType: 'imdb', externalId: 'invalid' },
      ]),
    ).toBe(false)
  })
})
