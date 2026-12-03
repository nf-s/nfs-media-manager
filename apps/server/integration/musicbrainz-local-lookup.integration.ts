import { createServer } from 'node:net'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import {
  MUSICBRAINZ_LOCAL_LOOKUP_BATCH_LIMIT,
  MUSICBRAINZ_LOCAL_LOOKUP_RECORDING_LIMIT,
  MusicBrainzLocalRecordingLookupRequestSchema,
  MusicBrainzLocalRecordingLookupResultSchema,
  type MusicBrainzLocalRecordingLookupInput,
} from '@repo/schemas/musicbrainz-local'
import { env } from '@/env'
import {
  createMusicBrainzLocalFixture,
  fixtureExport,
  fixtureExternalIds as ids,
  fixtureMbids as mbids,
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

import {
  answerMusicBrainzLocalRecordingLookup,
  lookupMusicBrainzLocalRecordings,
  type MusicBrainzLocalLookupSessions,
} from '@/services/musicbrainz-local/lookup'
import {
  matchMusicBrainzLocal,
  musicBrainzLocalInputRow,
} from '@/services/musicbrainz-local/resolver'

/** Invented MBIDs for this test's own rows (row IDs 300-399). */
const mb = (n: number) =>
  `00000000-0000-4000-8000-ca${String(n).padStart(10, '0')}`
const unknownMbid = '00000000-0000-4000-8000-ee0000000099'

const own = {
  secondUndertow: mb(30),
  secondUndertowIsrc: 'XXZZZ2600030',
  kaltesLichtIsrcs: ['XXZZZ2600011', 'XXZZZ2600012'],
  endedSpotifyTrack: '5555555555555555555555',
  tidalTrack: '900021',
  manyTidesSpotifyTrack: '6666666666666666666666',
}

const manyTides = Array.from({ length: 25 }, (_, index) => index + 1)

/**
 * Twenty-five recordings of one title by one artist, two with an ISRC and one
 * with a Spotify track ID; a second "Undertow" with an ISRC; and, on "Kaltes
 * Łicht", ISRCs out of order with one repeated, an ended Spotify link and a
 * TIDAL link.
 */
const extraSql = `
  insert into musicbrainz.recording (id, gid, name, artist_credit, length) values
    ${manyTides
      .map(
        (n) =>
          `(${String(300 + n)}, '${mb(n)}', 'Many Tides', 5, ${String(180000 + n)})`,
      )
      .join(', ')},
    (330, '${own.secondUndertow}', 'Undertow', 6, 187000);
  insert into musicbrainz.isrc (id, recording, isrc) values
    (310, 310, 'XXZZZ2600310'), (320, 320, 'XXZZZ2600320'),
    (330, 330, '${own.secondUndertowIsrc}'),
    (340, 3, '${own.kaltesLichtIsrcs[1] ?? ''}'),
    (341, 3, '${own.kaltesLichtIsrcs[0] ?? ''}'),
    (342, 3, '${own.kaltesLichtIsrcs[1] ?? ''}');
  insert into musicbrainz.link (id, link_type, attribute_count, ended) values
    (300, 5, 0, true), (301, 5, 0, false);
  insert into musicbrainz.url (id, gid, url) values
    (300, '${mb(90)}', 'https://open.spotify.com/track/${own.endedSpotifyTrack}'),
    (301, '${mb(91)}', 'https://tidal.com/track/${own.tidalTrack}'),
    (302, '${mb(92)}', 'https://open.spotify.com/track/${own.manyTidesSpotifyTrack}');
  insert into musicbrainz.l_recording_url (id, link, entity0, entity1) values
    (300, 300, 3, 300), (301, 301, 3, 301), (302, 301, 325, 302);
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

async function lookup(
  inputs: MusicBrainzLocalRecordingLookupInput[],
  options?: { timeoutMs?: number },
) {
  const answer = await lookupMusicBrainzLocalRecordings(inputs, options)
  expect(MusicBrainzLocalRecordingLookupResultSchema.parse(answer)).toEqual(
    answer,
  )
  if (answer.status !== 'ok') throw new Error(`Lookup was ${answer.reason}`)
  return answer
}

const harbourLights = {
  mbid: mbids.recording.harbourLights,
  lengthMs: 201000,
  isrcs: [ids.isrc, ids.secondIsrc],
  spotifyTrackIds: [ids.spotifyTrack],
  tidalTrackIds: [],
}
const kaltesLicht = {
  mbid: mbids.recording.kaltesLicht,
  lengthMs: null,
  isrcs: own.kaltesLichtIsrcs,
  spotifyTrackIds: [],
  tidalTrackIds: [own.tidalTrack],
}
const undertow = {
  mbid: mbids.recording.undertow,
  lengthMs: null,
  isrcs: [],
  spotifyTrackIds: [],
  tidalTrackIds: [],
}
const secondUndertow = {
  mbid: own.secondUndertow,
  lengthMs: 187000,
  isrcs: [own.secondUndertowIsrc],
  spotifyTrackIds: [],
  tidalTrackIds: [],
}

const kaltesLichtName = { artist: 'Straßenłicht', title: 'Kaltes Łicht' }

describe('local MusicBrainz resolver: release-track MBIDs', () => {
  it('resolves an untyped release-track MBID to its recording', async () => {
    const matches = await matchMusicBrainzLocal(
      database(),
      [
        { type: 'mbid', key: 'track', mbid: mbids.track.undertowCd },
        { type: 'mbid', key: 'merged', mbid: mbids.redirect.track },
        {
          type: 'mbid',
          key: 'typed',
          mbid: mbids.track.undertowCd,
          entityType: 'recording',
        },
        {
          type: 'mbid',
          key: 'typed-merged',
          mbid: mbids.redirect.track,
          entityType: 'recording',
        },
      ].map((input) => musicBrainzLocalInputRow(input)),
    )
    expect(
      matches.map(({ key, entityType, mbid, method }) => ({
        key,
        entityType,
        mbid,
        method,
      })),
    ).toEqual([
      {
        key: 'merged',
        entityType: 'recording',
        mbid: mbids.recording.kaltesLicht,
        method: 'track-redirect',
      },
      {
        key: 'track',
        entityType: 'recording',
        mbid: mbids.recording.undertow,
        method: 'track',
      },
    ])
    expect(matches[1]?.releaseGroups).toEqual([
      {
        mbid: mbids.releaseGroup.glassHarbour,
        releaseMbid: mbids.release.glassHarbourCd,
      },
    ])
  })
})

describe('lookupMusicBrainzLocalRecordings', () => {
  it('answers recording and release-track MBIDs, current and merged, with identifiers only', async () => {
    const answer = await lookup([
      { key: 'recording', mbid: mbids.recording.harbourLights.toUpperCase() },
      { key: 'merged recording', mbid: mbids.redirect.recording },
      { key: 'track', mbid: mbids.track.harbourLightsDigital },
      { key: 'merged track', mbid: mbids.redirect.track },
      { key: 'nothing', mbid: unknownMbid },
      { key: 'an artist', mbid: mbids.artist.fjord },
    ])
    expect(answer.exportName).toBe(fixtureExport.exportName)
    expect(answer.elapsedMs).toBeGreaterThanOrEqual(0)
    expect(answer.results).toEqual([
      {
        key: 'recording',
        outcome: 'matched',
        truncated: false,
        recordings: [{ ...harbourLights, method: 'mbid' }],
      },
      {
        key: 'merged recording',
        outcome: 'matched',
        truncated: false,
        recordings: [{ ...harbourLights, method: 'mbid-redirect' }],
      },
      {
        key: 'track',
        outcome: 'matched',
        truncated: false,
        recordings: [{ ...harbourLights, method: 'track' }],
      },
      {
        key: 'merged track',
        outcome: 'matched',
        truncated: false,
        // ISRCs once each and sorted; the ended Spotify link is left out.
        recordings: [{ ...kaltesLicht, method: 'track-redirect' }],
      },
      {
        key: 'nothing',
        outcome: 'unmatched',
        truncated: false,
        recordings: [],
      },
      {
        key: 'an artist',
        outcome: 'unmatched',
        truncated: false,
        recordings: [],
      },
    ])
  })

  it('matches a name to one recording, by the whole artist or one part of it', async () => {
    const answer = await lookup([
      { key: 'whole', ...kaltesLichtName },
      {
        key: 'part',
        artist: 'Marla Quince & Nobody Else',
        title: 'Night Ferry',
      },
      { key: 'no such title', artist: 'Straßenłicht', title: 'Warmes Licht' },
      { key: 'no such artist', artist: 'Nobody Else', title: 'Kaltes Łicht' },
    ])
    expect(answer.results).toEqual([
      {
        key: 'whole',
        outcome: 'matched',
        truncated: false,
        recordings: [{ ...kaltesLicht, method: 'name' }],
      },
      {
        key: 'part',
        outcome: 'matched',
        truncated: false,
        recordings: [
          {
            mbid: mbids.recording.nightFerry,
            method: 'name-artist-part',
            lengthMs: null,
            isrcs: [],
            spotifyTrackIds: [],
            tidalTrackIds: [],
          },
        ],
      },
      {
        key: 'no such title',
        outcome: 'unmatched',
        truncated: false,
        recordings: [],
      },
      {
        key: 'no such artist',
        outcome: 'unmatched',
        truncated: false,
        recordings: [],
      },
    ])
  })

  it('lists twenty of many name matches, those with an ISRC or Spotify track ID first', async () => {
    const input = { key: 'many', artist: 'Tessaly Vond', title: 'Many Tides' }
    const answer = await lookup([input])
    const [result] = answer.results
    expect(result?.outcome).toBe('matched')
    expect(result?.truncated).toBe(true)
    expect(result?.recordings).toHaveLength(
      MUSICBRAINZ_LOCAL_LOOKUP_RECORDING_LIMIT,
    )
    expect(result?.recordings.map((recording) => recording.mbid)).toEqual(
      [
        10, 20, 25, 1, 2, 3, 4, 5, 6, 7, 8, 9, 11, 12, 13, 14, 15, 16, 17, 18,
      ].map(mb),
    )
    expect(result?.recordings.slice(0, 4)).toEqual([
      {
        mbid: mb(10),
        method: 'name',
        lengthMs: 180010,
        isrcs: ['XXZZZ2600310'],
        spotifyTrackIds: [],
        tidalTrackIds: [],
      },
      {
        mbid: mb(20),
        method: 'name',
        lengthMs: 180020,
        isrcs: ['XXZZZ2600320'],
        spotifyTrackIds: [],
        tidalTrackIds: [],
      },
      {
        mbid: mb(25),
        method: 'name',
        lengthMs: 180025,
        isrcs: [],
        spotifyTrackIds: [own.manyTidesSpotifyTrack],
        tidalTrackIds: [],
      },
      {
        mbid: mb(1),
        method: 'name',
        lengthMs: 180001,
        isrcs: [],
        spotifyTrackIds: [],
        tidalTrackIds: [],
      },
    ])
    expect((await lookup([input])).results).toEqual(answer.results)
  })

  it('tries the name when the mbid finds no recording or none with a code', async () => {
    const answer = await lookup([
      { key: 'mbid misses', mbid: unknownMbid, ...kaltesLichtName },
      {
        key: 'mbid has no code',
        mbid: mbids.track.undertowCd,
        artist: 'Fjørd Æsthetik',
        title: 'Undertow',
      },
      {
        key: 'mbid has a code',
        mbid: mbids.recording.harbourLights,
        ...kaltesLichtName,
      },
      {
        key: 'both miss',
        mbid: unknownMbid,
        artist: 'Nobody Else',
        title: 'Nothing',
      },
    ])
    expect(answer.results).toEqual([
      {
        key: 'mbid misses',
        outcome: 'matched',
        truncated: false,
        recordings: [{ ...kaltesLicht, method: 'name' }],
      },
      {
        key: 'mbid has no code',
        outcome: 'matched',
        truncated: false,
        // The name also matches the recording the MBID found: listed once.
        recordings: [
          { ...undertow, method: 'track' },
          { ...secondUndertow, method: 'name' },
        ],
      },
      {
        key: 'mbid has a code',
        outcome: 'matched',
        truncated: false,
        recordings: [{ ...harbourLights, method: 'mbid' }],
      },
      {
        key: 'both miss',
        outcome: 'unmatched',
        truncated: false,
        recordings: [],
      },
    ])
  })

  it('throws for invalid input', async () => {
    const over = Array.from(
      { length: MUSICBRAINZ_LOCAL_LOOKUP_BATCH_LIMIT + 1 },
      (_, index) => ({ key: String(index), mbid: unknownMbid }),
    )
    await expect(lookupMusicBrainzLocalRecordings(over)).rejects.toThrow()
    expect(
      (await lookup(over.slice(0, MUSICBRAINZ_LOCAL_LOOKUP_BATCH_LIMIT)))
        .results,
    ).toHaveLength(MUSICBRAINZ_LOCAL_LOOKUP_BATCH_LIMIT)
    for (const inputs of [
      [
        { key: 'same', mbid: unknownMbid },
        { key: 'same', mbid: unknownMbid },
      ],
      [{ key: 'no title', artist: 'Straßenłicht' }],
      [{ key: 'nothing to look up' }],
      [{ key: 'bad mbid', mbid: 'not-an-id' }],
      [{ key: '', mbid: unknownMbid }],
      [{ key: 'k'.repeat(2001), mbid: unknownMbid }],
      [{ key: 'blank artist', artist: ' ', title: 'Kaltes Łicht' }],
    ]) {
      await expect(lookupMusicBrainzLocalRecordings(inputs)).rejects.toThrow()
    }
    for (const timeoutMs of [499, 20_001, 1000.5]) {
      await expect(
        lookupMusicBrainzLocalRecordings([], { timeoutMs }),
      ).rejects.toThrow()
    }
    expect((await lookup([])).results).toEqual([])
    const longKey = 'k'.repeat(2000)
    expect(
      (await lookup([{ key: longKey, mbid: unknownMbid }])).results,
    ).toEqual([
      { key: longKey, outcome: 'unmatched', truncated: false, recordings: [] },
    ])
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

/** Calls `act` ahead of the nth `analyze`: the first is the MBIDs', the second the first chunk of names'. */
function beforeAnalyze(
  n: number,
  act: (client: pg.PoolClient) => Promise<void>,
) {
  let seen = 0
  return sessions(async (text, client) => {
    if (!text.startsWith('analyze')) return
    seen += 1
    if (seen === n) await act(client)
  })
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

describe('answerMusicBrainzLocalRecordingLookup', () => {
  const request = MusicBrainzLocalRecordingLookupRequestSchema.parse({
    inputs: [
      { key: 'by id', mbid: mbids.recording.harbourLights },
      {
        key: 'id without a code',
        mbid: mbids.track.undertowCd,
        ...kaltesLichtName,
      },
      { key: 'id misses', mbid: unknownMbid, ...kaltesLichtName },
      { key: 'by name', ...kaltesLichtName },
      { key: 'id misses, no name', mbid: unknownMbid },
    ],
    timeoutMs: 500,
  })
  const afterIds = [
    {
      key: 'by id',
      outcome: 'matched',
      truncated: false,
      recordings: [{ ...harbourLights, method: 'mbid' }],
    },
    {
      key: 'id without a code',
      // Its name was not reached; what the MBID found is still listed.
      outcome: 'skipped',
      truncated: false,
      recordings: [{ ...undertow, method: 'track' }],
    },
    { key: 'id misses', outcome: 'skipped', truncated: false, recordings: [] },
    { key: 'by name', outcome: 'skipped', truncated: false, recordings: [] },
    {
      key: 'id misses, no name',
      outcome: 'unmatched',
      truncated: false,
      recordings: [],
    },
  ]

  it('answers every key when there is time', async () => {
    const answer = await answerMusicBrainzLocalRecordingLookup(
      database(),
      request,
    )
    expect(answer).toMatchObject({
      status: 'ok',
      results: [
        afterIds[0],
        {
          key: 'id without a code',
          outcome: 'matched',
          truncated: false,
          recordings: [
            { ...undertow, method: 'track' },
            { ...kaltesLicht, method: 'name' },
          ],
        },
        {
          key: 'id misses',
          outcome: 'matched',
          truncated: false,
          recordings: [{ ...kaltesLicht, method: 'name' }],
        },
        {
          key: 'by name',
          outcome: 'matched',
          truncated: false,
          recordings: [{ ...kaltesLicht, method: 'name' }],
        },
        afterIds[4],
      ],
    })
  })

  it('returns at the deadline with the names not yet tried skipped', async () => {
    const started = performance.now()
    const answer = await answerMusicBrainzLocalRecordingLookup(
      beforeAnalyze(2, () => pause(900)),
      request,
    )
    expect(performance.now() - started).toBeLessThan(800)
    expect(answer).toMatchObject({ status: 'ok', results: afterIds })
    await settled()
  })

  it('keeps the MBID answers when the server cancels a name statement', async () => {
    const answer = await answerMusicBrainzLocalRecordingLookup(
      beforeAnalyze(2, async (client) => {
        await client.query('select pg_sleep(5)')
      }),
      request,
    )
    expect(answer).toMatchObject({ status: 'ok', results: afterIds })
    await settled()
  })

  it('is unavailable with a timeout when the deadline comes before the MBIDs are answered', async () => {
    const cancelled = await answerMusicBrainzLocalRecordingLookup(
      beforeAnalyze(1, async (client) => {
        await client.query('select pg_sleep(5)')
      }),
      request,
    )
    expect(cancelled).toEqual({
      status: 'unavailable',
      reason: 'timeout',
      retryAfterMs: 0,
    })
    const waiting = await answerMusicBrainzLocalRecordingLookup(
      {
        connect: async () => {
          await pause(700)
          return database().connect()
        },
      },
      request,
    )
    expect(waiting).toEqual(cancelled)
    await settled()
    expect(
      await answerMusicBrainzLocalRecordingLookup(database(), request),
    ).toMatchObject({ status: 'ok' })
  })

  it('is unavailable as unreachable when the server or the database is not there', async () => {
    const unreachable = {
      status: 'unavailable',
      reason: 'unreachable',
      retryAfterMs: 30_000,
    }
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
          await answerMusicBrainzLocalRecordingLookup(pool, request),
        ).toEqual(unreachable)
      } finally {
        await pool.end()
      }
    }
  })

  it('is unavailable with an error, without throwing, when a statement fails', async () => {
    const logged = vi
      .spyOn(console, 'error')
      .mockImplementation(() => undefined)
    try {
      const answer = await answerMusicBrainzLocalRecordingLookup(
        beforeAnalyze(2, async (client) => {
          await client.query('select 1 / 0')
        }),
        request,
      )
      expect(answer).toEqual({
        status: 'unavailable',
        reason: 'error',
        retryAfterMs: 30_000,
      })
      expect(logged).toHaveBeenCalledWith(
        'Local MusicBrainz lookup failed (22012).',
      )
    } finally {
      logged.mockRestore()
    }
    await settled()
  })
})
