import { createServer } from 'node:net'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import {
  MUSICBRAINZ_LOCAL_ALBUM_CREDIT_ENTRY_LIMIT,
  MusicBrainzLocalAlbumCreditLookupRequestSchema,
  MusicBrainzLocalAlbumCreditLookupResultSchema,
  type MusicBrainzLocalAlbumCredit,
  type MusicBrainzLocalAlbumCreditAlbum,
} from '@repo/schemas/musicbrainz-local'
import { env } from '@/env'
import {
  createMusicBrainzLocalFixture,
  fixtureExport,
  type MusicBrainzLocalFixture,
} from './fixtures/musicbrainz-local'

const local = { url: '' }

vi.mock('@/env', async (importOriginal) => {
  const { env: actual } = await importOriginal<typeof import('@/env')>()
  return {
    env: {
      ...actual,
      RUNTIME_KIND: 'node',
      get MUSICBRAINZ_LOCAL_DATABASE_URL() {
        return local.url
      },
    },
  }
})

import { answerMusicBrainzLocalAlbumCreditLookup } from '@/services/musicbrainz-local/album-credits'
import {
  lookupMusicBrainzLocalAlbumCredits,
  type MusicBrainzLocalLookupSessions,
} from '@/services/musicbrainz-local/lookup'

/** Invented MBIDs for this test's own rows (row IDs 500-699). */
const mb = (n: number) =>
  `00000000-0000-4000-8000-cb${String(n).padStart(10, '0')}`
/** Invented Spotify IDs: a label padded to 22 characters. */
const sp = (label: string) => label.padEnd(22, '0')

const albums = {
  single: sp('AlbumSingle'),
  agree: sp('AlbumAgree'),
  conflict: sp('AlbumConflict'),
  various: sp('AlbumVarious'),
  unknown: sp('AlbumUnknown'),
  ended: sp('AlbumEnded'),
  group: sp('AlbumGroup'),
}
const spotifyArtist = { ondine: sp('ArtistOndine'), pell: sp('ArtistPell') }
const spotifyTrack = sp('TrackFirstLight')

const artist = {
  ondine: mb(500),
  corwin: mb(501),
  assorted: mb(502),
  pell: mb(503),
}
const releaseGroup = {
  single: mb(510),
  agree: mb(511),
  conflict: mb(512),
  various: mb(513),
  ended: mb(514),
  group: mb(515),
}
const release = {
  single: mb(520),
  agreeCd: mb(521),
  agreeDigital: mb(522),
  conflictFirst: mb(523),
  conflictSecond: mb(524),
  various: mb(525),
  ended: mb(526),
  group: mb(527),
}
const recording = {
  firstLight: mb(530),
  secondTide: mb(531),
  thirdWave: mb(532),
  harbourBell: mb(533),
  bonusBell: mb(534),
  quietPier: mb(535),
  lanternSong: mb(536),
  driftwood: mb(537),
  endedSong: mb(538),
}
const track = {
  firstLight: mb(540),
  secondTide: mb(541),
  thirdWave: mb(542),
  harbourBellCd: mb(543),
  harbourBellDigital: mb(544),
  bonusBell: mb(545),
  quietPierFirst: mb(546),
  quietPierSecond: mb(547),
  lanternSong: mb(548),
  driftwood: mb(549),
  endedSong: mb(550),
}

/**
 * Ondine Vale has a Spotify link, Corwin Ash none, and Pell Marrow only an
 * ended one. "Shoreline Hours" is linked by one release; "Harbour Bell" by a
 * CD and a digital release that agree but word a credit differently; "Quiet
 * Pier" by two releases that credit its track to other artists; the various
 * artists compilation "Night Market" credits its tracks to others than the
 * release. One album is linked only through an ended release link, another
 * only on its release group.
 */
const extraSql = `
  insert into musicbrainz.area (id, gid, name) values (500, '${mb(600)}', 'Invented World');
  insert into musicbrainz.iso_3166_1 (area, code) values (500, 'XW');
  insert into musicbrainz.artist (id, gid, name, sort_name, type, area) values
    (500, '${artist.ondine}', 'Ondine Vale', 'Vale, Ondine', 2, null),
    (501, '${artist.corwin}', 'Corwin Ash', 'Ash, Corwin', 2, null),
    (502, '${artist.assorted}', 'Assorted Performers', 'Assorted Performers', 1, null),
    (503, '${artist.pell}', 'Pell Marrow', 'Marrow, Pell', 2, null);
  insert into musicbrainz.artist_credit (id, name, artist_count, gid) values
    (500, 'Ondine Vale', 1, '${mb(601)}'),
    (510, 'Ondine Vale feat. Corwin Ash', 2, '${mb(602)}'),
    (511, 'Ondine Vale & Corwin Ash', 2, '${mb(603)}'),
    (521, 'Corwin Ash', 1, '${mb(604)}'),
    (530, 'Assorted Performers', 1, '${mb(605)}'),
    (531, 'P. Marrow with Corwin Ash', 2, '${mb(606)}');
  insert into musicbrainz.artist_credit_name
    (artist_credit, position, artist, name, join_phrase) values
    (500, 0, 500, 'Ondine Vale', ''),
    (510, 0, 500, 'Ondine Vale', ' feat. '),
    (510, 1, 501, 'Corwin Ash', ''),
    (511, 0, 500, 'Ondine Vale', ' & '),
    (511, 1, 501, 'Corwin Ash', ''),
    (521, 0, 501, 'Corwin Ash', ''),
    (530, 0, 502, 'Assorted Performers', ''),
    (531, 0, 503, 'P. Marrow', ' with '),
    (531, 1, 501, 'Corwin Ash', '');

  insert into musicbrainz.release_group (id, gid, name, artist_credit, type) values
    (500, '${releaseGroup.single}', 'Shoreline Hours', 500, 1),
    (510, '${releaseGroup.agree}', 'Harbour Bell', 500, 1),
    (520, '${releaseGroup.conflict}', 'Quiet Pier', 500, 1),
    (530, '${releaseGroup.various}', 'Night Market', 530, 1),
    (540, '${releaseGroup.ended}', 'Closed Doors', 500, 1),
    (550, '${releaseGroup.group}', 'Open Fields', 500, 1);
  insert into musicbrainz.release
    (id, gid, name, artist_credit, release_group, status, packaging, barcode, comment)
    values
    (500, '${release.single}', 'Shoreline Hours', 500, 500, 1, null, null, ''),
    (510, '${release.agreeCd}', 'Harbour Bell', 500, 510, 1, null, null, ''),
    (511, '${release.agreeDigital}', 'Harbour Bell', 500, 510, 1, null, null, ''),
    (520, '${release.conflictFirst}', 'Quiet Pier', 500, 520, 1, null, null, ''),
    (521, '${release.conflictSecond}', 'Quiet Pier', 500, 520, 1, null, null, ''),
    (530, '${release.various}', 'Night Market', 530, 530, 1, null, null, ''),
    (540, '${release.ended}', 'Closed Doors', 500, 540, 1, null, null, ''),
    (550, '${release.group}', 'Open Fields', 500, 550, 1, null, null, '');
  -- The CD is earlier and worldwide; the digital release still comes first.
  insert into musicbrainz.release_country (release, country, date_year, date_month, date_day)
    values (510, 500, 2018, 5, 1), (511, 1, 2020, null, null);
  insert into musicbrainz.medium (id, release, position, format, track_count, gid) values
    (500, 500, 1, 2, 3, '${mb(610)}'),
    (510, 510, 1, 1, 1, '${mb(611)}'),
    (511, 511, 1, 2, 2, '${mb(612)}'),
    (520, 520, 1, 2, 1, '${mb(613)}'),
    (521, 521, 1, 1, 1, '${mb(614)}'),
    (530, 530, 1, 2, 2, '${mb(615)}'),
    (540, 540, 1, 2, 1, '${mb(616)}');
  insert into musicbrainz.recording (id, gid, name, artist_credit, length) values
    (500, '${recording.firstLight}', 'First Light', 500, 200000),
    (501, '${recording.secondTide}', 'Second Tide', 500, 240000),
    (502, '${recording.thirdWave}', 'Third Wave', 500, null),
    (503, '${recording.harbourBell}', 'Harbour Bell', 510, 210000),
    (504, '${recording.bonusBell}', 'Bonus Bell', 500, null),
    (505, '${recording.quietPier}', 'Quiet Pier', 500, null),
    (506, '${recording.lanternSong}', 'Lantern Song', 500, null),
    (507, '${recording.driftwood}', 'Driftwood', 531, null),
    (508, '${recording.endedSong}', 'Closed Door', 500, null);
  insert into musicbrainz.track
    (id, gid, recording, medium, position, number, name, artist_credit, length) values
    (500, '${track.firstLight}', 500, 500, 1, '1', 'First Light', 500, 199000),
    (501, '${track.secondTide}', 501, 500, 2, '2', 'Second Tide', 500, null),
    (502, '${track.thirdWave}', 502, 500, 3, '3', 'Third Wave', 500, 180000),
    (510, '${track.harbourBellCd}', 503, 510, 1, '1', 'Harbour Bell', 510, null),
    (511, '${track.harbourBellDigital}', 503, 511, 1, '1', 'Harbour Bell', 511, null),
    (512, '${track.bonusBell}', 504, 511, 2, '2', 'Bonus Bell', 521, null),
    (520, '${track.quietPierFirst}', 505, 520, 1, '1', 'Quiet Pier', 500, null),
    (521, '${track.quietPierSecond}', 505, 521, 1, '1', 'Quiet Pier', 521, null),
    (530, '${track.lanternSong}', 506, 530, 1, '1', 'Lantern Song', 500, null),
    (531, '${track.driftwood}', 507, 530, 2, '2', 'Driftwood', 531, null),
    (540, '${track.endedSong}', 508, 540, 1, '1', 'Closed Door', 500, null);

  insert into musicbrainz.link (id, link_type, attribute_count, ended) values
    (500, 1, 0, false), (501, 1, 0, true), (502, 4, 0, false),
    (503, 4, 0, true), (504, 5, 0, false), (505, 3, 0, false);
  insert into musicbrainz.url (id, gid, url) values
    (500, '${mb(620)}', 'https://open.spotify.com/album/${albums.single}'),
    (501, '${mb(621)}', 'https://open.spotify.com/album/${albums.agree}'),
    (502, '${mb(622)}', 'https://open.spotify.com/album/${albums.conflict}'),
    (503, '${mb(623)}', 'https://open.spotify.com/album/${albums.various}'),
    (504, '${mb(624)}', 'https://open.spotify.com/album/${albums.ended}'),
    (505, '${mb(625)}', 'https://open.spotify.com/album/${albums.group}'),
    (506, '${mb(626)}', 'https://open.spotify.com/artist/${spotifyArtist.ondine}'),
    (507, '${mb(627)}', 'https://open.spotify.com/artist/${spotifyArtist.pell}'),
    (508, '${mb(628)}', 'https://open.spotify.com/track/${spotifyTrack}');
  insert into musicbrainz.l_release_url (id, link, entity0, entity1) values
    (500, 500, 500, 500), (501, 500, 510, 501), (502, 500, 511, 501),
    (503, 500, 520, 502), (504, 500, 521, 502), (505, 500, 530, 503),
    (506, 501, 540, 504);
  insert into musicbrainz.l_release_group_url (id, link, entity0, entity1) values
    (500, 505, 550, 505);
  insert into musicbrainz.l_artist_url (id, link, entity0, entity1) values
    (500, 502, 500, 506), (501, 503, 503, 507);
  insert into musicbrainz.l_recording_url (id, link, entity0, entity1) values
    (500, 504, 500, 508);
`

let fixture: MusicBrainzLocalFixture | undefined

function database() {
  if (!fixture) throw new Error('The fixture database was not created')
  return fixture.pool
}

beforeAll(async () => {
  fixture = await createMusicBrainzLocalFixture(
    {
      host: env.DATABASE_HOST,
      port: env.DATABASE_PORT,
      user: env.DATABASE_USER,
      password: env.DATABASE_PASSWORD,
      database: env.DATABASE_NAME,
    },
    { extraSql },
  )
  local.url = fixture.connectionString
})
afterAll(async () => {
  await fixture?.end()
})

async function lookup(requested: MusicBrainzLocalAlbumCreditAlbum[]) {
  const answer = await lookupMusicBrainzLocalAlbumCredits(requested)
  expect(MusicBrainzLocalAlbumCreditLookupResultSchema.parse(answer)).toEqual(
    answer,
  )
  if (answer.status !== 'ok') throw new Error(`Lookup was ${answer.reason}`)
  expect(answer.exportName).toBe(fixtureExport.exportName)
  return answer.albums
}

const person = (
  mbid: string,
  name: string,
  spotifyArtistIds: string[],
  credited: { creditedAs?: string; joinPhrase?: string } = {},
) => ({
  mbid,
  name,
  creditedAs: credited.creditedAs ?? name,
  joinPhrase: credited.joinPhrase ?? '',
  spotifyArtistIds,
})

const ondine = (joinPhrase = '') =>
  person(artist.ondine, 'Ondine Vale', [spotifyArtist.ondine], { joinPhrase })
const corwin = person(artist.corwin, 'Corwin Ash', [])

const credits = {
  ondine: { name: 'Ondine Vale', artists: [ondine()] },
  ondineFeaturing: {
    name: 'Ondine Vale feat. Corwin Ash',
    artists: [ondine(' feat. '), corwin],
  },
  ondineAnd: {
    name: 'Ondine Vale & Corwin Ash',
    artists: [ondine(' & '), corwin],
  },
  corwin: { name: 'Corwin Ash', artists: [corwin] },
  assorted: {
    name: 'Assorted Performers',
    artists: [person(artist.assorted, 'Assorted Performers', [])],
  },
  // Pell Marrow's only Spotify link has ended.
  marrowWithCorwin: {
    name: 'P. Marrow with Corwin Ash',
    artists: [
      person(artist.pell, 'Pell Marrow', [], {
        creditedAs: 'P. Marrow',
        joinPhrase: ' with ',
      }),
      corwin,
    ],
  },
} satisfies Record<string, MusicBrainzLocalAlbumCredit>

const paired = (
  key: string,
  method: 'spotify-track' | 'title',
  found: {
    mbid: string
    recordingMbid: string
    position: number
    title: string
    lengthMs: number | null
    artistCredit: MusicBrainzLocalAlbumCredit
  },
) => ({
  key,
  outcome: 'paired',
  method,
  track: { mediumPosition: 1, ...found },
})
const unpaired = (key: string) => ({
  key,
  outcome: 'unpaired',
  method: null,
  track: null,
})
const unmatched = (spotifyAlbumId: string, keys: string[]) => ({
  spotifyAlbumId,
  outcome: 'unmatched',
  linkedReleases: 0,
  release: null,
  entries: keys.map(unpaired),
})

const singleAlbum = {
  spotifyAlbumId: albums.single,
  entries: [
    { key: 'by id', spotifyTrackId: spotifyTrack, title: 'Another Title' },
    { key: 'by title', title: 'SECOND tide!', durationMs: 243_000 },
    { key: 'no track', title: 'Nothing Here' },
    { key: 'too long', title: 'Third Wave', durationMs: 186_001 },
  ],
}
const singleAnswer = {
  spotifyAlbumId: albums.single,
  outcome: 'matched',
  linkedReleases: 1,
  release: {
    mbid: release.single,
    releaseGroupMbid: releaseGroup.single,
    title: 'Shoreline Hours',
    artistCredit: credits.ondine,
  },
  entries: [
    // The track's own length, not its recording's.
    paired('by id', 'spotify-track', {
      mbid: track.firstLight,
      recordingMbid: recording.firstLight,
      position: 1,
      title: 'First Light',
      lengthMs: 199_000,
      artistCredit: credits.ondine,
    }),
    // The track has no length: its recording's.
    paired('by title', 'title', {
      mbid: track.secondTide,
      recordingMbid: recording.secondTide,
      position: 2,
      title: 'Second Tide',
      lengthMs: 240_000,
      artistCredit: credits.ondine,
    }),
    unpaired('no track'),
    unpaired('too long'),
  ],
}

const variousAlbum = {
  spotifyAlbumId: albums.various,
  entries: [
    { key: 'lantern', title: 'Lantern Song' },
    { key: 'driftwood', title: 'Driftwood' },
  ],
}
const variousAnswer = {
  spotifyAlbumId: albums.various,
  outcome: 'matched',
  linkedReleases: 1,
  release: {
    mbid: release.various,
    releaseGroupMbid: releaseGroup.various,
    title: 'Night Market',
    artistCredit: credits.assorted,
  },
  entries: [
    paired('lantern', 'title', {
      mbid: track.lanternSong,
      recordingMbid: recording.lanternSong,
      position: 1,
      title: 'Lantern Song',
      lengthMs: null,
      artistCredit: credits.ondine,
    }),
    paired('driftwood', 'title', {
      mbid: track.driftwood,
      recordingMbid: recording.driftwood,
      position: 2,
      title: 'Driftwood',
      lengthMs: null,
      artistCredit: credits.marrowWithCorwin,
    }),
  ],
}

const conflictAlbum = {
  spotifyAlbumId: albums.conflict,
  entries: [
    { key: 'pier', title: 'Quiet Pier' },
    { key: 'pier again', title: 'quiet pier' },
  ],
}
const conflictAnswer = {
  spotifyAlbumId: albums.conflict,
  outcome: 'conflict',
  linkedReleases: 2,
  release: null,
  entries: [unpaired('pier'), unpaired('pier again')],
}

describe('lookupMusicBrainzLocalAlbumCredits', () => {
  it('pairs the entries of an album one release links by Spotify track ID and by title', async () => {
    expect(await lookup([singleAlbum])).toEqual([singleAnswer])
  })

  it('answers the release the order prefers when two linked releases agree', async () => {
    expect(
      await lookup([
        {
          spotifyAlbumId: albums.agree,
          entries: [
            { key: 'bell', title: 'Harbour Bell' },
            { key: 'bonus', title: 'Bonus Bell' },
          ],
        },
      ]),
    ).toEqual([
      {
        spotifyAlbumId: albums.agree,
        outcome: 'matched',
        linkedReleases: 2,
        release: {
          mbid: release.agreeDigital,
          releaseGroupMbid: releaseGroup.agree,
          title: 'Harbour Bell',
          artistCredit: credits.ondine,
        },
        entries: [
          // The CD credits the same artists as `feat.`; only wording differs.
          paired('bell', 'title', {
            mbid: track.harbourBellDigital,
            recordingMbid: recording.harbourBell,
            position: 1,
            title: 'Harbour Bell',
            lengthMs: 210_000,
            artistCredit: credits.ondineAnd,
          }),
          // Only the digital release has a second track.
          paired('bonus', 'title', {
            mbid: track.bonusBell,
            recordingMbid: recording.bonusBell,
            position: 2,
            title: 'Bonus Bell',
            lengthMs: null,
            artistCredit: credits.corwin,
          }),
        ],
      },
    ])
  })

  it('answers a conflict with nothing paired when the linked releases credit other artists on a track', async () => {
    expect(await lookup([conflictAlbum])).toEqual([conflictAnswer])
  })

  it('answers the track credits of a various artists release, with each artist’s current Spotify links only', async () => {
    expect(await lookup([variousAlbum])).toEqual([variousAnswer])
  })

  it('lists the Spotify links of an artist credited next to one without', async () => {
    const [answer] = await lookup([
      {
        spotifyAlbumId: albums.agree,
        entries: [{ key: 'bell', title: 'Harbour Bell' }],
      },
    ])
    expect(answer?.entries[0]?.track?.artistCredit.artists).toEqual([
      {
        mbid: artist.ondine,
        name: 'Ondine Vale',
        creditedAs: 'Ondine Vale',
        joinPhrase: ' & ',
        spotifyArtistIds: [spotifyArtist.ondine],
      },
      {
        mbid: artist.corwin,
        name: 'Corwin Ash',
        creditedAs: 'Corwin Ash',
        joinPhrase: '',
        spotifyArtistIds: [],
      },
    ])
  })

  it('answers unmatched for an unknown album, one linked only through an ended link and one linked only on its release group', async () => {
    const entries = [{ key: 'song', title: 'Closed Door' }]
    expect(
      await lookup([
        { spotifyAlbumId: albums.unknown, entries },
        { spotifyAlbumId: albums.ended, entries: [{ key: 'b', title: 'x' }] },
        { spotifyAlbumId: albums.group, entries: [{ key: 'c', title: 'x' }] },
      ]),
    ).toEqual([
      unmatched(albums.unknown, ['song']),
      unmatched(albums.ended, ['b']),
      unmatched(albums.group, ['c']),
    ])
  })

  it('answers several albums in request order', async () => {
    const answer = await lookup([
      { spotifyAlbumId: albums.unknown, entries: [{ key: 'u', title: 'x' }] },
      variousAlbum,
      conflictAlbum,
      singleAlbum,
    ])
    expect(answer).toEqual([
      unmatched(albums.unknown, ['u']),
      variousAnswer,
      conflictAnswer,
      singleAnswer,
    ])
  })

  it('throws for invalid input', async () => {
    const entries = [{ key: 'a', title: 'First Light' }]
    const many = Array.from(
      { length: MUSICBRAINZ_LOCAL_ALBUM_CREDIT_ENTRY_LIMIT + 1 },
      (_, index) => ({ key: String(index), title: 'First Light' }),
    )
    for (const requested of [
      [
        { spotifyAlbumId: albums.single, entries },
        { spotifyAlbumId: albums.single, entries: [{ key: 'b', title: 'x' }] },
      ],
      [
        { spotifyAlbumId: albums.single, entries },
        { spotifyAlbumId: albums.various, entries },
      ],
      [
        {
          spotifyAlbumId: albums.single,
          entries: [...entries, { key: 'a', title: 'Second Tide' }],
        },
      ],
      [{ spotifyAlbumId: albums.single, entries: many }],
      [
        { spotifyAlbumId: albums.single, entries: many.slice(0, 100) },
        { spotifyAlbumId: albums.various, entries: many.slice(100) },
      ],
      [{ spotifyAlbumId: 'not-a-spotify-id', entries }],
      [{ spotifyAlbumId: albums.single.slice(1), entries }],
      [
        {
          spotifyAlbumId: albums.single,
          entries: [{ key: 'a', spotifyTrackId: 'x', title: 'First Light' }],
        },
      ],
      [{ spotifyAlbumId: albums.single, entries: [] }],
    ]) {
      await expect(
        lookupMusicBrainzLocalAlbumCredits(requested),
      ).rejects.toThrow()
    }
    expect(
      await lookup([
        {
          spotifyAlbumId: albums.single,
          entries: many.slice(0, MUSICBRAINZ_LOCAL_ALBUM_CREDIT_ENTRY_LIMIT),
        },
      ]),
    ).toHaveLength(1)
  })

  it('answers not-configured without a database or a lookup service', async () => {
    const url = local.url
    local.url = ''
    try {
      expect(await lookupMusicBrainzLocalAlbumCredits([singleAlbum])).toEqual({
        status: 'unavailable',
        reason: 'not-configured',
        retryAfterMs: null,
      })
    } finally {
      local.url = url
    }
  })
})

/** Sessions of the fixture that run `before` ahead of each statement. */
function sessions(
  before: (text: string, client: pg.PoolClient) => Promise<void>,
): MusicBrainzLocalLookupSessions {
  return {
    connect: async () => {
      const client = await database().connect()
      return {
        query: async (text, values) => {
          await before(text, client)
          return client.query(text, values)
        },
        release: (destroy) => {
          client.release(destroy)
        },
      }
    },
  }
}

const pause = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms)
  })

async function settled() {
  await vi.waitFor(() => {
    expect(database().idleCount).toBe(database().totalCount)
  })
}

async function closedPort() {
  const server = createServer()
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  await new Promise((resolve) => server.close(resolve))
  if (address === null || typeof address === 'string') {
    throw new Error('No port was assigned')
  }
  return address.port
}

describe('answerMusicBrainzLocalAlbumCreditLookup', () => {
  const request = MusicBrainzLocalAlbumCreditLookupRequestSchema.parse({
    albums: [singleAlbum],
    timeoutMs: 500,
  })
  const timeout = { status: 'unavailable', reason: 'timeout', retryAfterMs: 0 }

  it('answers as the lookup does when there is time', async () => {
    expect(
      await answerMusicBrainzLocalAlbumCreditLookup(database(), request),
    ).toMatchObject({ status: 'ok', albums: [singleAnswer] })
  })

  it('is unavailable with a timeout when the deadline passes', async () => {
    const started = performance.now()
    expect(
      await answerMusicBrainzLocalAlbumCreditLookup(
        sessions(async (text, client) => {
          if (text.includes('media_manager.external_id')) {
            await client.query('select pg_sleep(5)')
          }
        }),
        request,
      ),
    ).toEqual(timeout)
    expect(performance.now() - started).toBeLessThan(800)
    expect(
      await answerMusicBrainzLocalAlbumCreditLookup(
        sessions(async (text) => {
          if (text.includes('media_manager.external_id')) await pause(900)
        }),
        request,
      ),
    ).toEqual(timeout)
    expect(
      await answerMusicBrainzLocalAlbumCreditLookup(
        {
          connect: async () => {
            await pause(700)
            return database().connect()
          },
        },
        request,
      ),
    ).toEqual(timeout)
    await settled()
    expect(
      await answerMusicBrainzLocalAlbumCreditLookup(database(), request),
    ).toMatchObject({ status: 'ok' })
  })

  it('is unavailable as unreachable when the server or the database is not there', async () => {
    const server = {
      host: env.DATABASE_HOST,
      user: env.DATABASE_USER,
      password: env.DATABASE_PASSWORD,
    }
    for (const pool of [
      new pg.Pool({ ...server, host: '127.0.0.1', port: await closedPort() }),
      new pg.Pool({
        ...server,
        port: env.DATABASE_PORT,
        database: 'musicbrainz_local_test_absent',
      }),
    ]) {
      try {
        expect(
          await answerMusicBrainzLocalAlbumCreditLookup(pool, request),
        ).toEqual({
          status: 'unavailable',
          reason: 'unreachable',
          retryAfterMs: 30_000,
        })
      } finally {
        await pool.end()
      }
    }
  })
})
