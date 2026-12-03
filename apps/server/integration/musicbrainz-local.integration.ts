import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  type MusicBrainzLocalInput,
  type MusicBrainzLocalMatch,
} from '@repo/schemas/musicbrainz-local'
import { env } from '@/env'
import { musicBrainzLocalPool } from '@/services/musicbrainz-local/database'
import {
  matchMusicBrainzLocal,
  musicBrainzLocalInputRow,
  readMusicBrainzLocalAlbums,
  readMusicBrainzLocalArtists,
  readMusicBrainzLocalExport,
  readMusicBrainzLocalRecordings,
  readMusicBrainzLocalSeries,
  readMusicBrainzLocalSeriesMemberships,
  resolveMusicBrainzLocal,
} from '@/services/musicbrainz-local/resolver'
import {
  musicBrainzLocalInputTableSql,
  musicBrainzLocalMatchSql,
  musicBrainzLocalReleaseGroupSql,
} from '@/services/musicbrainz-local/resolver-sql'
import {
  createMusicBrainzLocalFixture,
  fixtureExport,
  fixtureExternalIds as ids,
  fixtureMbids as mbids,
  type MusicBrainzLocalFixture,
} from './fixtures/musicbrainz-local'

let fixture: MusicBrainzLocalFixture | undefined

function database() {
  if (!fixture) throw new Error('The fixture database was not created')
  return fixture.pool
}

beforeAll(async () => {
  fixture = await createMusicBrainzLocalFixture({
    host: env.DATABASE_HOST,
    port: env.DATABASE_PORT,
    user: env.DATABASE_USER,
    password: env.DATABASE_PASSWORD,
    database: env.DATABASE_NAME,
  })
})
afterAll(async () => {
  await fixture?.end()
})

async function match(...inputs: MusicBrainzLocalInput[]) {
  return matchMusicBrainzLocal(database(), inputs.map(musicBrainzLocalInputRow))
}

const summary = (matches: MusicBrainzLocalMatch[]) =>
  matches.map((found) => ({
    key: found.key,
    entityType: found.entityType,
    mbid: found.mbid,
    method: found.method,
  }))

async function album(mbid: string) {
  const [found] = await readMusicBrainzLocalAlbums(database(), [mbid])
  if (!found) throw new Error(`No album ${mbid}`)
  return found
}

const seriesReference = {
  harbourCycle: {
    mbid: mbids.series.harbourCycle,
    name: 'Harbour Cycle',
    type: 'Release group series',
    memberType: 'release-group',
    ordering: 'Automatic',
  },
  coastalAnthology: {
    mbid: mbids.series.coastalAnthology,
    name: 'Coastal Anthology',
    type: 'Series of series',
    memberType: 'series',
    ordering: 'Manual',
  },
  completeCoastal: {
    mbid: mbids.series.completeCoastal,
    name: 'Complete Coastal Works',
    type: 'Series of series',
    memberType: 'series',
    ordering: 'Manual',
  },
  laterVolumes: {
    mbid: mbids.series.laterVolumes,
    name: 'Harbour Cycle: Later Volumes',
    type: 'Release group series',
    memberType: 'release-group',
    ordering: 'Automatic',
  },
}

const harbourCycleAncestors = (depth: number) => [
  {
    series: seriesReference.coastalAnthology,
    childMbid: mbids.series.harbourCycle,
    relationship: 'part of',
    position: 1,
    number: 'II',
    depth: depth + 1,
  },
  {
    series: seriesReference.completeCoastal,
    childMbid: mbids.series.coastalAnthology,
    relationship: 'part of',
    position: 1,
    number: '1',
    depth: depth + 2,
  },
]

const glassHarbourMembership = {
  source: {
    entityType: 'release-group',
    mbid: mbids.releaseGroup.glassHarbour,
  },
  series: seriesReference.harbourCycle,
  position: 3,
  number: '2',
  ended: false,
  ancestors: harbourCycleAncestors(0),
}

describe('local MusicBrainz resolver', () => {
  it('resolves an ID found only on a release to that release and its group', async () => {
    const matches = await match({
      type: 'external-id',
      key: 'cd',
      service: 'spotify',
      kind: 'album',
      value: ids.spotifyCdAlbum,
    })
    expect(matches).toEqual([
      {
        key: 'cd',
        entityType: 'release',
        mbid: mbids.release.glassHarbourCd,
        method: 'external-id',
        ended: false,
        releaseGroups: [
          {
            mbid: mbids.releaseGroup.glassHarbour,
            releaseMbid: mbids.release.glassHarbourCd,
          },
        ],
      },
    ])
    const found = await album(mbids.releaseGroup.glassHarbour)
    expect(found.links).toContainEqual({
      source: { entityType: 'release', mbid: mbids.release.glassHarbourCd },
      url: `https://open.spotify.com/album/${ids.spotifyCdAlbum}`,
      linkType: 'streaming',
      ended: false,
      service: 'spotify',
      kind: 'album',
      value: ids.spotifyCdAlbum,
    })
  })

  it('keeps each release’s own album ID in the group’s links', async () => {
    const found = await album(mbids.releaseGroup.glassHarbour)
    const spotify = found.links.filter((link) => link.service === 'spotify')
    expect(spotify).toHaveLength(2)
    expect(
      spotify.map((link) => [link.source.mbid, link.value]).sort(),
    ).toEqual(
      [
        [mbids.release.glassHarbourCd, ids.spotifyCdAlbum],
        [mbids.release.glassHarbourDigital, ids.spotifyDigitalAlbum],
      ].sort(),
    )
    expect(found.links).toHaveLength(6)
    expect(found.releases.map((release) => release.mbid)).toEqual([
      mbids.release.glassHarbourCd,
      mbids.release.glassHarbourDigital,
    ])
    expect(found).toMatchObject({
      title: 'Glass Harbour',
      primaryType: 'Album',
      secondaryTypes: [],
      firstReleaseDate: '2026-03',
      artistCredit: {
        name: 'Fjørd Æsthetik',
        artists: [
          {
            mbid: mbids.artist.fjord,
            name: 'Fjørd Æsthetik',
            creditedAs: 'Fjørd Æsthetik',
            joinPhrase: '',
          },
        ],
      },
    })
    expect(found.releases[0]).toEqual({
      mbid: mbids.release.glassHarbourCd,
      title: 'Glass Harbour',
      disambiguation: '',
      artistCredit: found.artistCredit,
      status: 'Official',
      packaging: 'Jewel Case',
      barcode: ids.barcode,
      coverArt: 'present',
      events: [{ date: '2026-03-14', country: 'XA' }],
      labels: [
        {
          mbid: mbids.label,
          name: 'Invented Records',
          catalogNumber: 'INV-001',
        },
      ],
      media: [{ position: 1, format: 'CD', trackCount: 2 }],
    })
    expect(found.releases[1]).toMatchObject({
      barcode: '',
      coverArt: 'absent',
      events: [{ date: '2026', country: null }],
      labels: [{ mbid: null, name: null, catalogNumber: 'none' }],
    })
  })

  it('resolves current and redirected MBIDs, within a type when one is given', async () => {
    const matches = await match(
      { type: 'mbid', key: 'group', mbid: mbids.redirect.releaseGroup },
      { type: 'mbid', key: 'release', mbid: mbids.redirect.release },
      { type: 'mbid', key: 'recording', mbid: mbids.redirect.recording },
      { type: 'mbid', key: 'artist', mbid: mbids.redirect.artist },
      {
        type: 'mbid',
        key: 'current',
        mbid: mbids.releaseGroup.glassHarbour.toUpperCase(),
      },
      {
        type: 'mbid',
        key: 'typed',
        mbid: mbids.releaseGroup.glassHarbour,
        entityType: 'release-group',
      },
      {
        type: 'mbid',
        key: 'wrong-type',
        mbid: mbids.releaseGroup.glassHarbour,
        entityType: 'release',
      },
    )
    expect(summary(matches)).toEqual([
      {
        key: 'artist',
        entityType: 'artist',
        mbid: mbids.artist.fjord,
        method: 'mbid-redirect',
      },
      {
        key: 'current',
        entityType: 'release-group',
        mbid: mbids.releaseGroup.glassHarbour,
        method: 'mbid',
      },
      {
        key: 'group',
        entityType: 'release-group',
        mbid: mbids.releaseGroup.glassHarbour,
        method: 'mbid-redirect',
      },
      {
        key: 'recording',
        entityType: 'recording',
        mbid: mbids.recording.harbourLights,
        method: 'mbid-redirect',
      },
      {
        key: 'release',
        entityType: 'release',
        mbid: mbids.release.glassHarbourCd,
        method: 'mbid-redirect',
      },
      {
        key: 'typed',
        entityType: 'release-group',
        mbid: mbids.releaseGroup.glassHarbour,
        method: 'mbid',
      },
    ])
  })

  it('matches names whose letters fold, in either direction', async () => {
    const matches = await match(
      { type: 'artist', key: 'plain-fjord', name: 'Fjord Aesthetik' },
      { type: 'artist', key: 'plain-strasse', name: 'Strassenlicht' },
      { type: 'artist', key: 'folded-hollow', name: 'Hollow Straße' },
      {
        type: 'album',
        key: 'album-plain',
        artist: 'Strassenlicht',
        title: 'Paper Lanterns',
      },
      {
        type: 'album',
        key: 'album-folded',
        artist: 'Hollow Straße',
        title: 'Quiet Engines',
      },
      {
        type: 'recording',
        key: 'recording-plain',
        artist: 'Strassenlicht',
        title: 'Kaltes Licht',
      },
      {
        type: 'recording',
        key: 'recording-folded',
        artist: 'Fjørd Æsthetik',
        title: 'Harbour Lights',
      },
    )
    expect(summary(matches)).toEqual([
      {
        key: 'album-folded',
        entityType: 'release-group',
        mbid: mbids.releaseGroup.quietEngines,
        method: 'name',
      },
      {
        key: 'album-plain',
        entityType: 'release-group',
        mbid: mbids.releaseGroup.paperLanterns,
        method: 'name',
      },
      {
        key: 'folded-hollow',
        entityType: 'artist',
        mbid: mbids.artist.hollow,
        method: 'name',
      },
      {
        key: 'plain-fjord',
        entityType: 'artist',
        mbid: mbids.artist.fjord,
        method: 'name',
      },
      {
        key: 'plain-strasse',
        entityType: 'artist',
        mbid: mbids.artist.strassenlicht,
        method: 'name',
      },
      {
        key: 'recording-folded',
        entityType: 'recording',
        mbid: mbids.recording.harbourLights,
        method: 'name',
      },
      {
        key: 'recording-plain',
        entityType: 'recording',
        mbid: mbids.recording.kaltesLicht,
        method: 'name',
      },
    ])
  })

  it('flags an ended URL relationship on the match and the album link', async () => {
    const matches = await match({
      type: 'external-id',
      key: 'deezer',
      service: 'deezer',
      kind: 'album',
      value: ids.deezerAlbum,
    })
    expect(matches).toMatchObject([
      {
        entityType: 'release',
        mbid: mbids.release.glassHarbourCd,
        method: 'external-id',
        ended: true,
      },
    ])
    const found = await album(mbids.releaseGroup.glassHarbour)
    expect(found.links).toContainEqual({
      source: { entityType: 'release', mbid: mbids.release.glassHarbourCd },
      url: `https://www.deezer.com/album/${ids.deezerAlbum}`,
      linkType: 'free streaming',
      ended: true,
      service: 'deezer',
      kind: 'album',
      value: ids.deezerAlbum,
    })
  })

  it('resolves an ISRC to a recording and every release that uses it', async () => {
    const matches = await match(
      { type: 'isrc', key: 'hyphenated', isrc: 'xx-zzz-26-00001' },
      { type: 'isrc', key: 'compact', isrc: 'xxzzz2600001' },
    )
    const releaseGroups = [
      {
        mbid: mbids.releaseGroup.glassHarbour,
        releaseMbid: mbids.release.glassHarbourCd,
      },
      {
        mbid: mbids.releaseGroup.glassHarbour,
        releaseMbid: mbids.release.glassHarbourDigital,
      },
      {
        mbid: mbids.releaseGroup.lowTide,
        releaseMbid: mbids.release.lowTideSessions,
      },
    ]
    expect(matches).toEqual(
      ['compact', 'hyphenated'].map((key) => ({
        key,
        entityType: 'recording',
        mbid: mbids.recording.harbourLights,
        method: 'isrc',
        ended: null,
        releaseGroups,
      })),
    )
    const [recording] = await readMusicBrainzLocalRecordings(database(), [
      mbids.recording.harbourLights,
    ])
    expect(recording).toMatchObject({
      title: 'Harbour Lights',
      lengthMs: 201000,
      video: false,
      isrcs: [ids.isrc, ids.secondIsrc],
      aliases: [
        {
          name: 'Lights of the Harbour',
          sortName: 'Lights of the Harbour',
          locale: 'en',
          type: 'Recording name',
          primary: true,
        },
      ],
      links: [
        {
          source: {
            entityType: 'recording',
            mbid: mbids.recording.harbourLights,
          },
          url: `https://open.spotify.com/track/${ids.spotifyTrack}`,
          linkType: 'streaming',
          ended: false,
          service: 'spotify',
          kind: 'track',
          value: ids.spotifyTrack,
        },
      ],
      series: [],
      appearanceCount: 3,
      appearances: [
        {
          releaseGroupMbid: mbids.releaseGroup.glassHarbour,
          releaseMbid: mbids.release.glassHarbourCd,
          trackMbid: mbids.track.harbourLightsCd,
          mediumPosition: 1,
          trackPosition: 1,
          trackNumber: '1',
        },
        {
          releaseGroupMbid: mbids.releaseGroup.glassHarbour,
          releaseMbid: mbids.release.glassHarbourDigital,
          trackMbid: mbids.track.harbourLightsDigital,
          mediumPosition: 1,
          trackPosition: 1,
          trackNumber: 'A1',
        },
        {
          releaseGroupMbid: mbids.releaseGroup.lowTide,
          releaseMbid: mbids.release.lowTideSessions,
          trackMbid: mbids.track.harbourLightsSessions,
          mediumPosition: 1,
          trackPosition: 1,
          trackNumber: '1',
        },
      ],
    })
  })

  it('matches barcodes with or without leading zeros, never an empty one', async () => {
    const matches = await match(
      { type: 'barcode', key: 'short', barcode: '12345678905' },
      { type: 'barcode', key: 'padded', barcode: ids.barcode },
      { type: 'barcode', key: 'zeros', barcode: '000000000000' },
      { type: 'barcode', key: 'no-digits', barcode: '--' },
    )
    expect(summary(matches)).toEqual(
      ['padded', 'short'].map((key) => ({
        key,
        entityType: 'release',
        mbid: mbids.release.glassHarbourCd,
        method: 'barcode',
      })),
    )
  })

  it('matches albums by artist and title in each exact form', async () => {
    const matches = await match(
      {
        type: 'album',
        key: 'name',
        artist: 'Fjørd Æsthetik',
        title: 'Glass Harbour',
      },
      {
        type: 'album',
        key: 'credited-artist',
        artist: 'Marla Quince',
        title: 'Night Ferry',
      },
      {
        type: 'album',
        key: 'artist-part',
        artist: 'Marla Quince feat. Oren Dask',
        title: 'Night Ferry',
      },
      {
        type: 'album',
        key: 'release-name',
        artist: 'Fjørd Æsthetik',
        title: 'Low Tide Signals: Harbour Sessions',
      },
      {
        type: 'album',
        key: 'base-name',
        artist: 'Straßenłicht',
        title: 'Paper Lanterns (Deluxe Edition)',
      },
      {
        type: 'album',
        key: 'other-artist',
        artist: 'Tessaly Vond',
        title: 'Paper Lanterns',
      },
    )
    expect(
      matches.map(({ key, entityType, mbid, method, releaseGroups }) => ({
        key,
        entityType,
        mbid,
        method,
        releaseGroups,
      })),
    ).toEqual([
      {
        key: 'artist-part',
        entityType: 'release-group',
        mbid: mbids.releaseGroup.nightFerry,
        method: 'name-artist-part',
        releaseGroups: [
          { mbid: mbids.releaseGroup.nightFerry, releaseMbid: null },
        ],
      },
      {
        key: 'base-name',
        entityType: 'release-group',
        mbid: mbids.releaseGroup.paperLanterns,
        method: 'base-name',
        releaseGroups: [
          { mbid: mbids.releaseGroup.paperLanterns, releaseMbid: null },
        ],
      },
      {
        key: 'credited-artist',
        entityType: 'release-group',
        mbid: mbids.releaseGroup.nightFerry,
        method: 'name',
        releaseGroups: [
          { mbid: mbids.releaseGroup.nightFerry, releaseMbid: null },
        ],
      },
      {
        key: 'name',
        entityType: 'release-group',
        mbid: mbids.releaseGroup.glassHarbour,
        method: 'name',
        releaseGroups: [
          { mbid: mbids.releaseGroup.glassHarbour, releaseMbid: null },
        ],
      },
      {
        key: 'release-name',
        entityType: 'release',
        mbid: mbids.release.lowTideSessions,
        method: 'release-name',
        releaseGroups: [
          {
            mbid: mbids.releaseGroup.lowTide,
            releaseMbid: mbids.release.lowTideSessions,
          },
        ],
      },
    ])
  })

  it('suggests trigram candidates only for inputs without an exact match', async () => {
    const resolution = await resolveMusicBrainzLocal(
      database(),
      [
        {
          type: 'album',
          key: 'misspelt-title',
          artist: 'Fjørd Æsthetik',
          title: 'Glass Harbr',
        },
        {
          type: 'album',
          key: 'misspelt-artist',
          artist: 'Fjord Aesthetk',
          title: 'Glass Harbour',
        },
        { type: 'artist', key: 'misspelt-name', name: 'Hollow Strase' },
        {
          type: 'album',
          key: 'exact',
          artist: 'Fjørd Æsthetik',
          title: 'Glass Harbour',
        },
      ],
      { details: false },
    )
    const result = (key: string) => {
      const found = resolution.results.find((entry) => entry.key === key)
      if (!found) throw new Error(`No result for ${key}`)
      return found
    }
    for (const key of ['misspelt-title', 'misspelt-artist', 'misspelt-name']) {
      const { matches, candidates } = result(key)
      expect(matches, key).toEqual([])
      expect(candidates.length, key).toBeGreaterThan(0)
      for (const candidate of candidates) {
        expect(candidate.score).toBeGreaterThan(0)
        expect(candidate.score).toBeLessThanOrEqual(1)
      }
      const scores = candidates.map((candidate) => candidate.score)
      expect(scores).toEqual([...scores].sort((a, b) => b - a))
    }
    expect(result('misspelt-title').candidates[0]).toMatchObject({
      entityType: 'release-group',
      mbid: mbids.releaseGroup.glassHarbour,
      name: 'Glass Harbour',
      artistCredit: 'Fjørd Æsthetik',
      method: 'trigram-artist',
    })
    expect(result('misspelt-artist').candidates[0]).toMatchObject({
      entityType: 'release-group',
      mbid: mbids.releaseGroup.glassHarbour,
      method: 'trigram-artist',
    })
    expect(result('misspelt-name').candidates[0]).toMatchObject({
      entityType: 'artist',
      mbid: mbids.artist.hollow,
      name: 'Hollow Strasse',
      artistCredit: null,
      method: 'trigram-artist',
    })
    expect(result('exact').matches).toHaveLength(1)
    expect(result('exact').candidates).toEqual([])
  })

  it('lists series members in display order with memberships up two parents', async () => {
    const [cycle, songbook] = await readMusicBrainzLocalSeries(database(), [
      mbids.series.harbourCycle,
      mbids.series.songbook,
    ])
    expect(cycle).toMatchObject({
      mbid: mbids.series.harbourCycle,
      name: 'Harbour Cycle',
      type: 'Release group series',
      memberType: 'release-group',
      ordering: 'Automatic',
      memberCount: 7,
      parents: [
        {
          series: seriesReference.coastalAnthology,
          relationship: 'part of',
          position: 1,
          number: 'II',
        },
      ],
      links: [],
    })
    expect(
      cycle?.members.map(({ mbid, position, number, artistCredit }) => ({
        mbid,
        position,
        number,
        artistCredit,
      })),
    ).toEqual([
      {
        mbid: mbids.releaseGroup.lowTide,
        position: 1,
        number: '1',
        artistCredit: 'Fjørd Æsthetik',
      },
      {
        mbid: mbids.releaseGroup.otherGlassHarbour,
        position: 2,
        number: '2',
        artistCredit: 'Tessaly Vond',
      },
      {
        mbid: mbids.releaseGroup.glassHarbour,
        position: 3,
        number: '2',
        artistCredit: 'Fjørd Æsthetik',
      },
      {
        mbid: mbids.releaseGroup.paperLanterns,
        position: 4,
        number: '12b',
        artistCredit: 'Straßenłicht',
      },
      {
        mbid: mbids.releaseGroup.quietEngines,
        position: 5,
        number: '12a',
        artistCredit: 'Hollow Strasse',
      },
      {
        mbid: mbids.releaseGroup.tidewater9,
        position: 6,
        number: null,
        artistCredit: 'Fjørd Æsthetik',
      },
      {
        mbid: mbids.releaseGroup.tidewater10,
        position: 7,
        number: null,
        artistCredit: 'Fjørd Æsthetik',
      },
    ])
    expect(songbook).toMatchObject({
      memberType: 'work',
      ordering: 'Manual',
      memberCount: 3,
      parents: [],
      members: [
        {
          entityType: 'work',
          mbid: mbids.work.anthem9,
          name: 'Anthem 9',
          artistCredit: null,
          position: 1,
          number: '9',
          ended: false,
        },
        {
          entityType: 'work',
          mbid: mbids.work.anthem10,
          name: 'Anthem 10',
          artistCredit: null,
          position: 2,
          number: '10',
          ended: false,
        },
        {
          entityType: 'work',
          mbid: mbids.work.songForAFerry,
          name: 'Song for a Ferry',
          artistCredit: null,
          position: 3,
          number: null,
          ended: false,
        },
      ],
    })

    const [anthology] = await readMusicBrainzLocalSeries(database(), [
      mbids.series.coastalAnthology,
    ])
    expect(anthology?.parents).toEqual([
      {
        series: seriesReference.completeCoastal,
        relationship: 'part of',
        position: 1,
        number: '1',
      },
    ])
    expect(anthology?.members).toMatchObject([
      { entityType: 'series', mbid: mbids.series.harbourCycle, number: 'II' },
    ])

    const memberships = await readMusicBrainzLocalSeriesMemberships(
      database(),
      'release-group',
      [mbids.releaseGroup.glassHarbour, mbids.releaseGroup.nightFerry],
    )
    expect(memberships).toEqual([glassHarbourMembership])
    expect((await album(mbids.releaseGroup.glassHarbour)).series).toEqual([
      glassHarbourMembership,
    ])
    expect((await album(mbids.releaseGroup.nightFerry)).series).toEqual([])

    const page = await readMusicBrainzLocalSeries(
      database(),
      [mbids.series.harbourCycle],
      { memberLimit: 2, memberOffset: 2 },
    )
    expect(page[0]?.members.map((member) => member.position)).toEqual([3, 4])
  })

  it('follows subseries edges to parents and ancestors', async () => {
    const [laterVolumes] = await readMusicBrainzLocalSeries(database(), [
      mbids.series.laterVolumes,
    ])
    expect(laterVolumes).toMatchObject({
      memberCount: 1,
      parents: [
        {
          series: seriesReference.harbourCycle,
          relationship: 'subseries',
          position: null,
          number: null,
        },
      ],
    })
    expect(
      await readMusicBrainzLocalSeriesMemberships(database(), 'release-group', [
        mbids.releaseGroup.tidewater10,
      ]),
    ).toEqual([
      {
        source: {
          entityType: 'release-group',
          mbid: mbids.releaseGroup.tidewater10,
        },
        series: seriesReference.harbourCycle,
        position: 7,
        number: null,
        ended: false,
        ancestors: harbourCycleAncestors(0),
      },
      {
        source: {
          entityType: 'release-group',
          mbid: mbids.releaseGroup.tidewater10,
        },
        series: seriesReference.laterVolumes,
        position: 1,
        number: '10',
        ended: false,
        ancestors: [
          {
            series: seriesReference.harbourCycle,
            childMbid: mbids.series.laterVolumes,
            relationship: 'subseries',
            position: null,
            number: null,
            depth: 1,
          },
          ...harbourCycleAncestors(1),
        ],
      },
    ])
  })

  it('parses URL inputs and keeps unrecognised URLs as plain links', async () => {
    const resolution = await resolveMusicBrainzLocal(
      database(),
      [
        {
          type: 'url',
          key: 'spotify',
          url: `https://open.spotify.com/album/${ids.spotifyCdAlbum}?si=abc`,
        },
        { type: 'url', key: 'unknown', url: ids.unrecognisedUrl },
        { type: 'url', key: 'plain', url: ids.plainReleaseUrl },
        {
          type: 'url',
          key: 'absent',
          url: 'https://plain-links.example/album/404',
        },
      ],
      { details: false },
    )
    expect(resolution.results).toEqual([
      {
        key: 'spotify',
        matches: [
          {
            entityType: 'release',
            mbid: mbids.release.glassHarbourCd,
            method: 'external-id',
            ended: false,
            releaseGroups: [
              {
                mbid: mbids.releaseGroup.glassHarbour,
                releaseMbid: mbids.release.glassHarbourCd,
              },
            ],
          },
        ],
        candidates: [],
      },
      {
        key: 'unknown',
        matches: [
          {
            entityType: 'release-group',
            mbid: mbids.releaseGroup.glassHarbour,
            method: 'url',
            ended: false,
            releaseGroups: [
              { mbid: mbids.releaseGroup.glassHarbour, releaseMbid: null },
            ],
          },
        ],
        candidates: [],
      },
      {
        key: 'plain',
        matches: [
          {
            entityType: 'release',
            mbid: mbids.release.glassHarbourCd,
            method: 'url',
            ended: true,
            releaseGroups: [
              {
                mbid: mbids.releaseGroup.glassHarbour,
                releaseMbid: mbids.release.glassHarbourCd,
              },
            ],
          },
        ],
        candidates: [],
      },
      { key: 'absent', matches: [], candidates: [] },
    ])
    const found = await album(mbids.releaseGroup.glassHarbour)
    expect(found.links).toContainEqual({
      source: {
        entityType: 'release-group',
        mbid: mbids.releaseGroup.glassHarbour,
      },
      url: ids.unrecognisedUrl,
      linkType: 'other databases',
      ended: false,
      service: null,
      kind: null,
      value: null,
    })
  })

  it('answers a temporary input table in one set-based statement', async () => {
    const inputs: MusicBrainzLocalInput[] = [
      { type: 'mbid', key: 'redirect', mbid: mbids.redirect.releaseGroup },
      {
        type: 'external-id',
        key: 'cd',
        service: 'spotify',
        kind: 'album',
        value: ids.spotifyCdAlbum,
      },
      { type: 'isrc', key: 'isrc', isrc: ids.isrc },
      { type: 'barcode', key: 'barcode', barcode: ids.barcode },
      {
        type: 'album',
        key: 'album',
        artist: 'Marla Quince feat. Oren Dask',
        title: 'Night Ferry',
      },
      { type: 'artist', key: 'artist', name: 'Fjord Aesthetik' },
      { type: 'url', key: 'unknown', url: ids.unrecognisedUrl },
      { type: 'artist', key: 'nothing', name: 'Nobody Invented' },
    ]
    const rows = inputs.map(musicBrainzLocalInputRow)
    const session = await database().connect()
    let setBased: {
      key: string
      mbid: string
      method: string
      releaseGroups: string[]
    }[]
    try {
      await session.query(musicBrainzLocalInputTableSql('resolver_input'))
      for (const row of rows) {
        await session.query(
          `insert into resolver_input (key, type, entity_type, service, kind,
              value, artist_key, artist_part_keys, title_key, base_title_key)
            values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
          [
            row.key,
            row.type,
            row.entityType,
            row.service,
            row.kind,
            row.value,
            row.artistKey,
            row.artistPartKeys,
            row.titleKey,
            row.baseTitleKey,
          ],
        )
      }
      await session.query('analyze resolver_input')
      const result = await session.query(
        `with matched as materialized (
            ${musicBrainzLocalMatchSql('resolver_input')}),
          reached as (${musicBrainzLocalReleaseGroupSql('matched')})
        select matched.key, matched.mbid::text, matched.method,
          coalesce(array_agg(
            reached.release_group_mbid::text || '/'
              || coalesce(reached.release_mbid::text, '')
            order by reached.release_group_id, reached.release_id)
            filter (where reached.key is not null), '{}') as release_groups
        from matched
        left join reached on reached.key = matched.key
          and reached.entity_type = matched.entity_type
          and reached.entity_id = matched.entity_id
        group by matched.key, matched.entity_type, matched.entity_id,
          matched.mbid, matched.method
        order by matched.key, matched.entity_type, matched.entity_id,
          matched.method`,
      )
      setBased = z
        .array(
          z.object({
            key: z.string(),
            mbid: z.string(),
            method: z.string(),
            release_groups: z.array(z.string()),
          }),
        )
        .parse(result.rows)
        .map((row) => ({
          key: row.key,
          mbid: row.mbid,
          method: row.method,
          releaseGroups: row.release_groups,
        }))
    } finally {
      await session.query('drop table if exists resolver_input')
      session.release()
    }
    const direct = await matchMusicBrainzLocal(database(), rows)
    expect(direct.map((found) => found.key)).toEqual([
      'album',
      'artist',
      'barcode',
      'cd',
      'isrc',
      'redirect',
      'unknown',
    ])
    expect(setBased).toEqual(
      direct.map((found) => ({
        key: found.key,
        mbid: found.mbid,
        method: found.method,
        releaseGroups: found.releaseGroups.map(
          (reached) => `${reached.mbid}/${reached.releaseMbid ?? ''}`,
        ),
      })),
    )

    const view = await database().query(
      `select release_group_gid::text, source_type, source_gid::text, service,
          kind, value, ended
        from media_manager.album_external_id
        where release_group_gid = $1
        order by source_type, source_gid, service, value`,
      [mbids.releaseGroup.glassHarbour],
    )
    expect(view.rows).toEqual([
      {
        release_group_gid: mbids.releaseGroup.glassHarbour,
        source_type: 'release',
        source_gid: mbids.release.glassHarbourCd,
        service: 'deezer',
        kind: 'album',
        value: ids.deezerAlbum,
        ended: true,
      },
      {
        release_group_gid: mbids.releaseGroup.glassHarbour,
        source_type: 'release',
        source_gid: mbids.release.glassHarbourCd,
        service: 'spotify',
        kind: 'album',
        value: ids.spotifyCdAlbum,
        ended: false,
      },
      {
        release_group_gid: mbids.releaseGroup.glassHarbour,
        source_type: 'release',
        source_gid: mbids.release.glassHarbourDigital,
        service: 'spotify',
        kind: 'album',
        value: ids.spotifyDigitalAlbum,
        ended: false,
      },
      {
        release_group_gid: mbids.releaseGroup.glassHarbour,
        source_type: 'release-group',
        source_gid: mbids.releaseGroup.glassHarbour,
        service: 'discogs',
        kind: 'master',
        value: ids.discogsMaster,
        ended: false,
      },
    ])
  })

  it('resolves a mixed batch end to end and reads the export and artists', async () => {
    const inputs: MusicBrainzLocalInput[] = [
      { type: 'mbid', key: 'group', mbid: mbids.releaseGroup.glassHarbour },
      { type: 'isrc', key: 'isrc', isrc: ids.isrc },
      { type: 'artist', key: 'artist', name: 'Fjørd Æsthetik' },
      { type: 'barcode', key: 'nothing', barcode: '9990000000017' },
    ]
    const resolution = await resolveMusicBrainzLocal(database(), inputs)
    expect(resolution.results.map((result) => result.key)).toEqual([
      'group',
      'isrc',
      'artist',
      'nothing',
    ])
    expect(resolution.results[3]).toEqual({
      key: 'nothing',
      matches: [],
      candidates: [],
    })
    expect(resolution.albums.map((found) => found.mbid)).toEqual([
      mbids.releaseGroup.glassHarbour,
      mbids.releaseGroup.lowTide,
    ])
    expect(resolution.albums[1]?.secondaryTypes).toEqual(['Live'])
    expect(resolution.albums[1]?.firstReleaseDate).toBe('2025')
    expect(resolution.recordings.map((found) => found.mbid)).toEqual([
      mbids.recording.harbourLights,
    ])
    expect(resolution.artists).toEqual(
      await readMusicBrainzLocalArtists(database(), [mbids.artist.fjord]),
    )
    expect(resolution.artists).toEqual([
      {
        mbid: mbids.artist.fjord,
        name: 'Fjørd Æsthetik',
        sortName: 'Æsthetik, Fjørd',
        disambiguation: '',
        type: 'Group',
        area: 'Invented Coast',
        aliases: [
          {
            name: 'Fjord Aesthetic Ensemble',
            sortName: 'Fjord Aesthetic Ensemble',
            locale: 'en',
            type: 'Artist name',
            primary: true,
          },
        ],
        creditedNames: ['F. Aesthetik'],
        links: [
          {
            source: { entityType: 'artist', mbid: mbids.artist.fjord },
            url: `https://open.spotify.com/artist/${ids.spotifyArtist}`,
            linkType: 'streaming',
            ended: false,
            service: 'spotify',
            kind: 'artist',
            value: ids.spotifyArtist,
          },
        ],
        series: [],
      },
    ])

    await expect(
      resolveMusicBrainzLocal(database(), [
        { type: 'artist', key: 'same', name: 'Marla Quince' },
        { type: 'artist', key: 'same', name: 'Tessaly Vond' },
      ]),
    ).rejects.toThrow('Resolver input keys must be unique within a batch')

    expect(await readMusicBrainzLocalExport(database())).toEqual({
      ...fixtureExport,
      builtAt: expect.any(String),
    })
  })

  it('works through the read-only pool', async () => {
    if (!fixture) throw new Error('The fixture database was not created')
    const pool = musicBrainzLocalPool(fixture.connectionString, 2)
    try {
      const setting = await pool.query('show transaction_read_only')
      expect(setting.rows).toEqual([{ transaction_read_only: 'on' }])
      await expect(
        pool.query('create table media_manager.not_allowed (id integer)'),
      ).rejects.toThrow(/read-only transaction/)
      const resolution = await resolveMusicBrainzLocal(pool, [
        {
          type: 'external-id',
          key: 'cd',
          service: 'spotify',
          kind: 'album',
          value: ids.spotifyCdAlbum,
        },
        {
          type: 'album',
          key: 'misspelt',
          artist: 'Fjørd Æsthetik',
          title: 'Glass Harbr',
        },
      ])
      expect(resolution.results[0]?.matches).toHaveLength(1)
      expect(resolution.results[1]?.candidates.length).toBeGreaterThan(0)
      expect(resolution.albums.map((found) => found.mbid)).toEqual([
        mbids.releaseGroup.glassHarbour,
      ])
      expect(
        await readMusicBrainzLocalSeries(pool, [mbids.series.harbourCycle]),
      ).toHaveLength(1)
      expect(await readMusicBrainzLocalExport(pool)).toMatchObject(
        fixtureExport,
      )
    } finally {
      await pool.end()
    }
  })
})
