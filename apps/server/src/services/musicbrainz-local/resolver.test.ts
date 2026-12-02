import { describe, expect, it } from 'vitest'
import { MusicBrainzLocalInputRowSchema } from '@repo/schemas/musicbrainz-local'
import { musicBrainzLocalInputRow } from './resolver'

const empty = {
  entityType: null,
  service: null,
  kind: null,
  value: null,
  artistKey: null,
  artistPartKeys: [],
  titleKey: null,
  baseTitleKey: null,
}
const mbid = '00000000-0000-4000-8000-0000000000a1'

describe('musicBrainzLocalInputRow', () => {
  it('stores MBIDs in lower case with an optional entity type', () => {
    expect(
      musicBrainzLocalInputRow({
        type: 'mbid',
        key: 'a',
        mbid: mbid.toUpperCase(),
      }),
    ).toEqual({ ...empty, key: 'a', type: 'mbid', value: mbid })
    expect(
      musicBrainzLocalInputRow({
        type: 'mbid',
        key: 'b',
        mbid,
        entityType: 'release-group',
      }),
    ).toEqual({
      ...empty,
      key: 'b',
      type: 'mbid',
      entityType: 'release-group',
      value: mbid,
    })
  })

  it('passes external IDs through unchanged', () => {
    expect(
      musicBrainzLocalInputRow({
        type: 'external-id',
        key: 'id',
        service: 'spotify',
        kind: 'album',
        value: '1111111111111111111111',
      }),
    ).toEqual({
      ...empty,
      key: 'id',
      type: 'external-id',
      service: 'spotify',
      kind: 'album',
      value: '1111111111111111111111',
    })
  })

  it('turns a recognised URL into an external ID and any other into a URL row', () => {
    expect(
      musicBrainzLocalInputRow({
        type: 'url',
        key: 'url',
        url: 'https://open.spotify.com/album/1111111111111111111111?si=x',
      }),
    ).toEqual({
      ...empty,
      key: 'url',
      type: 'external-id',
      service: 'spotify',
      kind: 'album',
      value: '1111111111111111111111',
    })
    expect(
      musicBrainzLocalInputRow({
        type: 'url',
        key: 'other',
        url: '  https://example.org/invented ',
      }),
    ).toEqual({
      ...empty,
      key: 'other',
      type: 'url',
      value: 'https://example.org/invented',
    })
  })

  it('normalises ISRCs and barcodes', () => {
    expect(
      musicBrainzLocalInputRow({
        type: 'isrc',
        key: 'i',
        isrc: 'xx-zzz-26 00001',
      }),
    ).toEqual({ ...empty, key: 'i', type: 'isrc', value: 'XXZZZ2600001' })
    expect(
      musicBrainzLocalInputRow({
        type: 'barcode',
        key: 'b',
        barcode: '0 12345-67890 5',
      }),
    ).toEqual({ ...empty, key: 'b', type: 'barcode', value: '12345678905' })
    expect(
      musicBrainzLocalInputRow({ type: 'barcode', key: 'none', barcode: '--' }),
    ).toEqual({ ...empty, key: 'none', type: 'barcode', value: '' })
  })

  it('keys album and recording text with the app’s key functions', () => {
    expect(
      musicBrainzLocalInputRow({
        type: 'album',
        key: 'album',
        artist: 'The Fjørd Æsthetik & Marla Quince',
        title: 'Glass Harbour (Deluxe Edition)',
      }),
    ).toEqual({
      ...empty,
      key: 'album',
      type: 'album',
      artistKey: 'fjord aesthetik and marla quince',
      artistPartKeys: ['fjord aesthetik', 'marla quince'],
      titleKey: 'glass harbour deluxe edition',
      baseTitleKey: 'glass harbour',
    })
    expect(
      musicBrainzLocalInputRow({
        type: 'recording',
        key: 'recording',
        artist: 'Straßenłicht',
        title: 'Kaltes Łicht',
      }),
    ).toEqual({
      ...empty,
      key: 'recording',
      type: 'recording',
      artistKey: 'strassenlicht',
      artistPartKeys: [],
      titleKey: 'kaltes licht',
      baseTitleKey: 'kaltes licht',
    })
  })

  it('keys artist names and drops a part equal to the whole name', () => {
    expect(
      musicBrainzLocalInputRow({
        type: 'artist',
        key: 'artist',
        name: 'Hollow Straße',
      }),
    ).toEqual({
      ...empty,
      key: 'artist',
      type: 'artist',
      artistKey: 'hollow strasse',
    })
  })

  it('returns rows that satisfy the input row schema', () => {
    const row = musicBrainzLocalInputRow({
      type: 'album',
      key: 'k',
      artist: 'Marla Quince feat. Oren Dask',
      title: 'Night Ferry',
    })
    expect(MusicBrainzLocalInputRowSchema.parse(row)).toEqual(row)
    expect(row.artistPartKeys).toEqual(['marla quince', 'oren dask'])
  })

  it('rejects invalid input', () => {
    expect(() =>
      musicBrainzLocalInputRow({
        type: 'artist',
        key: '',
        name: 'Marla Quince',
      }),
    ).toThrow()
    expect(() =>
      musicBrainzLocalInputRow({ type: 'mbid', key: 'bad', mbid: 'not-an-id' }),
    ).toThrow()
  })
})
