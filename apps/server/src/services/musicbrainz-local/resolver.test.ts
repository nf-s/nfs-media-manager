import { describe, expect, it } from 'vitest'
import {
  MusicBrainzLocalInputRowSchema,
  MusicBrainzLocalSeriesMembershipSchema,
} from '@repo/schemas/musicbrainz-local'
import { seriesMembershipLinkTypes, subseriesLinkType } from './derived-tables'
import { musicBrainzLocalIndexes } from './indexes'
import { musicBrainzLocalInputRow } from './resolver'
import {
  musicBrainzLocalMatchSql,
  musicBrainzLocalRecordingIdentifierSql,
  seriesParentRowsSql,
  seriesRowsSql,
} from './resolver-sql'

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

describe('release-track MBIDs', () => {
  it('reads a track and a merged track only for an MBID without an entity type', () => {
    const sql = musicBrainzLocalMatchSql('input')
    const untyped = `input.type = 'mbid' and input.value ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    and input.entity_type is null`
    expect(sql).toContain(`'track'::text, null::boolean
    from input input
    join musicbrainz.track track on track.gid = input.value::uuid
    join musicbrainz.recording recording on recording.id = track.recording
    where ${untyped}`)
    expect(sql).toContain(`join musicbrainz.track_gid_redirect redirect
      on redirect.gid = input.value::uuid
    join musicbrainz.track track on track.id = redirect.new_id
    join musicbrainz.recording recording on recording.id = track.recording
    where ${untyped}`)
  })

  it('has an index for each step from a track MBID to its recording', () => {
    expect(
      musicBrainzLocalIndexes(new Set(['track', 'track_gid_redirect'])).map(
        (statement) => statement.replace(/\s+/g, ' '),
      ),
    ).toEqual([
      'create index if not exists mm_track_medium on musicbrainz.track (medium)',
      'create index if not exists mm_track_recording on musicbrainz.track (recording) include (medium)',
      'create index if not exists mm_track_gid on musicbrainz.track (gid)',
      'create unique index if not exists mm_track_id on musicbrainz.track (id) include (recording)',
      'create index if not exists mm_track_gid_redirect_gid on musicbrainz.track_gid_redirect (gid)',
    ])
  })
})

describe('recording identifiers', () => {
  it('lists each input’s recordings up to a whole limit of at least one', () => {
    expect(
      musicBrainzLocalRecordingIdentifierSql('input', { limit: 20.9 }),
    ).toContain('where position <= 20\n')
    expect(
      musicBrainzLocalRecordingIdentifierSql('input', { limit: 0 }),
    ).toContain('where position <= 1\n')
    expect(() =>
      musicBrainzLocalRecordingIdentifierSql('input; drop', { limit: 1 }),
    ).toThrow()
  })
})

describe('series parents', () => {
  it('reads part of and subseries edges, each filtered by the child', () => {
    const sql = seriesParentRowsSql('child.id')
    expect(subseriesLinkType).not.toBe(seriesMembershipLinkTypes.series)
    expect(sql).toContain(`link_type.gid = '${subseriesLinkType}'`)
    expect(sql).toContain(`edge.member_type = 'series'`)
    expect(sql).toContain('edge.member_id = child.id')
    expect(sql).toContain('edge.entity1 = child.id')
  })

  it('follows both edges for direct and recursive ancestors', () => {
    const sql = seriesRowsSql('release-group', 'entity.id', 'entity.gid')
    expect(sql).toContain(seriesParentRowsSql('member.series_id'))
    expect(sql).toContain(seriesParentRowsSql('ancestor.series_id'))
    expect(sql).toContain('ancestor.depth < 8')
    expect(sql).toContain('parent.series_id <> all(ancestor.path)')
  })

  it('accepts a subseries ancestor without position or number', () => {
    const series = {
      mbid: '00000000-0000-4000-8000-0000000000d1',
      name: 'Invented Cycle',
      type: 'Release group series',
      memberType: 'release-group',
      ordering: 'Automatic',
    }
    const membership = {
      source: { entityType: 'release-group', mbid },
      series,
      position: 1,
      number: '1',
      ended: false,
      ancestors: [
        {
          series,
          childMbid: mbid,
          relationship: 'subseries',
          position: null,
          number: null,
          depth: 1,
        },
      ],
    }
    expect(MusicBrainzLocalSeriesMembershipSchema.parse(membership)).toEqual(
      membership,
    )
    expect(() =>
      MusicBrainzLocalSeriesMembershipSchema.parse({
        ...membership,
        ancestors: [
          { ...membership.ancestors[0], relationship: 'named after' },
        ],
      }),
    ).toThrow()
  })
})
