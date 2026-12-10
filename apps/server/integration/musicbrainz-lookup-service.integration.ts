import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import {
  MUSICBRAINZ_LOCAL_LOOKUP_BATCH_LIMIT,
  MUSICBRAINZ_LOCAL_LOOKUP_BODY_LIMIT_BYTES,
  MUSICBRAINZ_LOCAL_LOOKUP_CONTRACT_VERSION,
  MusicBrainzLocalAlbumCreditLookupRequestSchema,
  MusicBrainzLocalAlbumCreditServiceAnswerSchema,
  MusicBrainzLocalRecordingLookupRequestSchema,
  MusicBrainzLocalLookupStatusSchema,
  type MusicBrainzLocalAlbumCreditAlbum,
  type MusicBrainzLocalAlbumCreditLookupResult,
  type MusicBrainzLocalRecordingLookupInput,
  type MusicBrainzLocalRecordingLookupResult,
} from '@repo/schemas/musicbrainz-local'
import type { MusicBrainzIdPassItem } from '@repo/schemas/musicbrainz-id-pass'
import {
  MusicBrainzLocalIdPassLookupRequestSchema,
  MusicBrainzLocalIdPassServiceAnswerSchema,
  type MusicBrainzLocalIdPassLookupResult,
} from '@repo/schemas/musicbrainz-local-id-pass'
import { env } from '@/env'
import {
  createMusicBrainzLocalFixture,
  fixtureExport,
  fixtureExternalIds as ids,
  fixtureMbids as mbids,
  type MusicBrainzLocalFixture,
} from './fixtures/musicbrainz-local'

const runtime = vi.hoisted(() => {
  const state: { kind: 'node' | 'cloudflare'; url: string | undefined } = {
    kind: 'node',
    url: undefined,
  }
  return state
})

vi.mock('@/env', async (importOriginal) => {
  const { env: actual } = await importOriginal<typeof import('@/env')>()
  return {
    env: {
      ...actual,
      get RUNTIME_KIND() {
        return runtime.kind
      },
      get MUSICBRAINZ_LOCAL_DATABASE_URL() {
        return runtime.url
      },
    },
  }
})

import { resolveMusicBrainzIdPass } from '@/services/musicbrainz-id-pass/resolve'
import { musicBrainzLocalLookupPool } from '@/services/musicbrainz-local/database'
import { answerMusicBrainzLocalAlbumCreditLookup } from '@/services/musicbrainz-local/album-credits'
import { answerMusicBrainzLocalIdPassLookup } from '@/services/musicbrainz-local/id-pass'
import {
  answerMusicBrainzLocalRecordingLookup,
  lookupMusicBrainzLocalAlbumCredits,
  lookupMusicBrainzLocalIdPass,
  lookupMusicBrainzLocalRecordings,
  readMusicBrainzLocalLookupStatus,
  type MusicBrainzLocalLookupSessions,
} from '@/services/musicbrainz-local/lookup'
import {
  musicBrainzLookupServiceHost,
  startMusicBrainzLookupService,
} from '@/services/musicbrainz-local/lookup-service'
import {
  createMusicBrainzLocalRemoteLookup,
  withMusicBrainzLocalLookupCarrier,
  type MusicBrainzLocalLookupCarrier,
} from '@/services/musicbrainz-local/remote'

const token = 'fixture-lookup-token-0123456789abcdef'
const unknownMbid = '00000000-0000-4000-8000-ee0000000099'
const inputs: MusicBrainzLocalRecordingLookupInput[] = [
  { key: 'by-id', mbid: mbids.recording.harbourLights },
  { key: 'by-name', artist: 'Marla Quince', title: 'Night Ferry' },
  { key: 'missing', mbid: unknownMbid },
]

let fixture: MusicBrainzLocalFixture | undefined
let pool: ReturnType<typeof musicBrainzLocalLookupPool> | undefined
let service: { port: number; close: () => Promise<void> } | undefined
const summaries: unknown[] = []

function started() {
  if (!fixture || !pool || !service) throw new Error('Not started')
  return { fixture, pool, service }
}

const origin = () => `http://127.0.0.1:${String(started().service.port)}`

function send(
  path: string,
  init: RequestInit = {},
  bearer: string | null = token,
) {
  const headers = new Headers(init.headers)
  if (bearer !== null) headers.set('authorization', `Bearer ${bearer}`)
  return fetch(`${origin()}${path}`, { ...init, headers })
}

function carrierTo(
  base: () => string,
  bearer = token,
): MusicBrainzLocalLookupCarrier {
  return (path, init) =>
    fetch(`${base()}${path}`, {
      ...init,
      headers: { authorization: `Bearer ${bearer}` },
    })
}

const albums: MusicBrainzLocalAlbumCreditAlbum[] = [
  {
    spotifyAlbumId: ids.spotifyCdAlbum,
    entries: [
      { key: 'cd-by-id', spotifyTrackId: ids.spotifyTrack, title: 'Lights' },
      { key: 'cd-by-title', title: 'undertow' },
    ],
  },
  {
    spotifyAlbumId: ids.spotifyDigitalAlbum,
    entries: [{ key: 'digital-missing', title: 'Not There' }],
  },
]

/** Two invented recordings that share an ISRC, so a track holding it reaches both. */
const twinRecordings = {
  plain: '00000000-0000-4000-8000-7a0000000001',
  live: '00000000-0000-4000-8000-7a0000000002',
}
const twinIsrc = 'XXTWN2600001'
const extraSql = `
  insert into musicbrainz.recording (id, gid, name, artist_credit, length, comment) values
    (600, '${twinRecordings.plain}', 'Twin Signal', 1, 180000, ''),
    (601, '${twinRecordings.live}', 'Twin Signal', 1, 181000, 'live');
  insert into musicbrainz.isrc (id, recording, isrc) values
    (600, 600, '${twinIsrc}'), (601, 601, '${twinIsrc}');
`

const passItem = (
  item: Pick<MusicBrainzIdPassItem, 'kind' | 'id' | 'title' | 'artist'> &
    Partial<MusicBrainzIdPassItem>,
): MusicBrainzIdPassItem => ({
  inLibrary: true,
  identities: [],
  trackCount: null,
  trackIdentities: [],
  ...item,
})
const library = (service: string, kind: string, value: string) => ({
  service,
  kind,
  value,
  origin: 'library' as const,
})
const passItems = {
  album: [
    passItem({
      kind: 'album',
      id: 'album-by-id',
      title: 'Glass Harbour',
      artist: 'Fjørd Æsthetik',
      identities: [library('spotify', 'album', ids.spotifyCdAlbum)],
      trackCount: 2,
      trackIdentities: [{ service: 'isrc', kind: 'isrc', value: ids.isrc }],
    }),
    passItem({
      kind: 'album',
      id: 'album-by-name',
      title: 'Paper Lanterns',
      artist: 'Straßenłicht',
    }),
  ],
  track: [
    passItem({
      kind: 'track',
      id: 'track-by-isrc',
      title: 'Harbour Lights',
      artist: 'Fjørd Æsthetik',
      identities: [library('isrc', 'isrc', ids.isrc)],
    }),
    passItem({
      kind: 'track',
      id: 'track-twin',
      title: 'Twin Signal',
      artist: 'Fjørd Æsthetik',
      identities: [library('isrc', 'isrc', twinIsrc)],
    }),
    passItem({
      kind: 'track',
      id: 'track-unknown',
      title: 'Not There',
      artist: 'Nobody Known',
    }),
  ],
  artist: [
    passItem({
      kind: 'artist',
      id: 'artist-by-spotify',
      title: null,
      artist: 'Fjørd Æsthetik',
      identities: [library('spotify', 'artist', ids.spotifyArtist)],
    }),
  ],
} satisfies Record<MusicBrainzIdPassItem['kind'], MusicBrainzIdPassItem[]>

/** What the pass's resolver answers in-process for the same items. */
async function resolvedInProcess(items: readonly MusicBrainzIdPassItem[]) {
  const session = await started().pool.connect()
  try {
    return await resolveMusicBrainzIdPass(session, items)
  } finally {
    session.release()
  }
}

const withoutTime = (result: MusicBrainzLocalRecordingLookupResult) =>
  result.status === 'ok' ? { ...result, elapsedMs: 0 } : result
const albumsWithoutTime = (result: MusicBrainzLocalAlbumCreditLookupResult) =>
  result.status === 'ok' ? { ...result, elapsedMs: 0 } : result
const passWithoutTime = (result: MusicBrainzLocalIdPassLookupResult) =>
  result.status === 'ok' ? { ...result, elapsedMs: 0 } : result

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
  pool = musicBrainzLocalLookupPool(fixture.connectionString, 2)
  service = await startMusicBrainzLookupService({
    host: '127.0.0.1',
    port: 0,
    sessions: pool,
    token,
    buildCommit: 'fixture-commit',
    onLookup: (summary) => {
      summaries.push(summary)
    },
  })
})
afterAll(async () => {
  await service?.close()
  await pool?.end()
  await fixture?.end()
})

describe('the MusicBrainz lookup service over HTTP', () => {
  it('reports its export, contract version and build commit', async () => {
    const response = await send('/v1/status')
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      contractVersion: MUSICBRAINZ_LOCAL_LOOKUP_CONTRACT_VERSION,
      exportName: fixtureExport.exportName,
      buildCommit: 'fixture-commit',
    })
  })

  it('answers a lookup exactly as the in-process lookup does, with counts only in its log', async () => {
    const request = MusicBrainzLocalRecordingLookupRequestSchema.parse({
      inputs,
    })
    const response = await send('/v1/lookup', {
      method: 'POST',
      body: JSON.stringify(request),
    })
    expect(response.status).toBe(200)
    const body: unknown = await response.json()
    const local = await answerMusicBrainzLocalRecordingLookup(
      started().pool,
      request,
    )
    expect(local.status).toBe('ok')
    expect(body).toMatchObject({
      contractVersion: MUSICBRAINZ_LOCAL_LOOKUP_CONTRACT_VERSION,
      result: { ...withoutTime(local), elapsedMs: expect.any(Number) },
    })
    expect(summaries.at(-1)).toEqual({
      lookup: 'recordings',
      inputs: 3,
      status: 'ok',
      reason: null,
      elapsedMs: expect.any(Number),
    })
  })

  it('answers an album credit lookup as the in-process lookup does, with counts only in its log', async () => {
    const request = MusicBrainzLocalAlbumCreditLookupRequestSchema.parse({
      albums,
    })
    const response = await send('/v1/album-credits', {
      method: 'POST',
      body: JSON.stringify(request),
    })
    expect(response.status).toBe(200)
    const body = MusicBrainzLocalAlbumCreditServiceAnswerSchema.parse(
      await response.json(),
    )
    const local = await answerMusicBrainzLocalAlbumCreditLookup(
      started().pool,
      request,
    )
    expect(local).toMatchObject({
      status: 'ok',
      albums: [
        {
          outcome: 'matched',
          release: { mbid: mbids.release.glassHarbourCd },
          entries: [
            { outcome: 'paired', method: 'spotify-track' },
            { outcome: 'paired', method: 'title' },
          ],
        },
        {
          outcome: 'matched',
          release: { mbid: mbids.release.glassHarbourDigital },
          entries: [{ outcome: 'unpaired' }],
        },
      ],
    })
    expect(albumsWithoutTime(body.result)).toEqual(albumsWithoutTime(local))
    expect(summaries.at(-1)).toEqual({
      lookup: 'album-credits',
      inputs: 3,
      status: 'ok',
      reason: null,
      elapsedMs: expect.any(Number),
    })
  })

  it('refuses an album credit lookup without the token or with an invalid body', async () => {
    const before = summaries.length
    const valid = JSON.stringify({ albums })
    for (const bearer of [null, `${token}x`]) {
      const response = await send(
        '/v1/album-credits',
        { method: 'POST', body: valid },
        bearer,
      )
      expect(response.status).toBe(401)
      expect(await response.json()).toEqual({ message: 'Unauthorized' })
    }
    for (const body of [
      JSON.stringify({ albums: [...albums, albums[0]] }),
      JSON.stringify({
        albums: [
          { spotifyAlbumId: 'short', entries: [{ key: 'a', title: 'x' }] },
        ],
      }),
      JSON.stringify({ inputs }),
      'not json',
    ]) {
      const response = await send('/v1/album-credits', { method: 'POST', body })
      expect(response.status).toBe(422)
      expect(await response.json()).toEqual({ message: 'Invalid lookup' })
    }
    expect(summaries.length).toBe(before)
  })

  it.each(['album', 'track', 'artist'] as const)(
    'answers an ID pass lookup of %s items as the pass resolves them in-process, with counts only in its log',
    async (kind) => {
      const items = passItems[kind]
      const response = await send('/v1/id-pass', {
        method: 'POST',
        body: JSON.stringify({ kind, items }),
      })
      expect(response.status).toBe(200)
      const body = MusicBrainzLocalIdPassServiceAnswerSchema.parse(
        await response.json(),
      )
      expect(body.result).toMatchObject({
        status: 'ok',
        exportName: fixtureExport.exportName,
      })
      if (body.result.status !== 'ok') throw new Error('Not answered')
      expect(body.result.resolutions).toEqual(await resolvedInProcess(items))
      expect(body.result.resolutions[0]?.matches.length).toBeGreaterThan(0)
      expect(summaries.at(-1)).toEqual({
        lookup: 'id-pass',
        inputs: items.length,
        status: 'ok',
        reason: null,
        elapsedMs: expect.any(Number),
      })
    },
  )

  it('answers the facts of every recording a track whose IDs reach several recordings reaches', async () => {
    const answer = await answerMusicBrainzLocalIdPassLookup(
      started().pool,
      MusicBrainzLocalIdPassLookupRequestSchema.parse({
        kind: 'track',
        items: passItems.track,
      }),
    )
    if (answer.status !== 'ok') throw new Error('Not answered')
    expect(
      [...answer.recordings].sort((a, b) => a.mbid.localeCompare(b.mbid)),
    ).toEqual([
      {
        mbid: twinRecordings.plain,
        name: 'Twin Signal',
        comment: '',
        length: 180000,
      },
      {
        mbid: twinRecordings.live,
        name: 'Twin Signal',
        comment: 'live',
        length: 181000,
      },
    ])
  })

  it('answers timeout, without logging an error, when a statement of an ID pass lookup is cancelled, and its session stays usable', async () => {
    const errors = vi
      .spyOn(console, 'error')
      .mockImplementation(() => undefined)
    // The resolver's second step runs past a short statement timeout of its
    // own, well inside the lookup's deadline.
    const slow: MusicBrainzLocalLookupSessions = {
      connect: async () => {
        const session = await started().pool.connect()
        return {
          query: async (text, values) => {
            if (
              text.startsWith(
                'create temporary table musicbrainz_id_pass_target',
              )
            ) {
              await session.query(
                `select set_config('statement_timeout', '50ms', true)`,
              )
              await session.query('select pg_sleep(1)')
            }
            return session.query(text, values)
          },
          release: (destroy) => {
            session.release(destroy)
          },
        }
      },
    }
    const request = MusicBrainzLocalIdPassLookupRequestSchema.parse({
      kind: 'track',
      items: passItems.track,
      timeoutMs: 5_000,
    })
    try {
      expect(await answerMusicBrainzLocalIdPassLookup(slow, request)).toEqual({
        status: 'unavailable',
        reason: 'timeout',
        retryAfterMs: 0,
      })
      expect(errors).not.toHaveBeenCalled()
    } finally {
      errors.mockRestore()
    }
    // The rollback dropped the temporary tables of every session.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      expect(
        await answerMusicBrainzLocalIdPassLookup(started().pool, request),
      ).toMatchObject({ status: 'ok' })
    }
  })

  it('refuses an ID pass lookup without the token or with an invalid body', async () => {
    const before = summaries.length
    const valid = JSON.stringify({ kind: 'track', items: passItems.track })
    for (const bearer of [null, `${token}x`]) {
      const response = await send(
        '/v1/id-pass',
        { method: 'POST', body: valid },
        bearer,
      )
      expect(response.status).toBe(401)
      expect(await response.json()).toEqual({ message: 'Unauthorized' })
    }
    const [track] = passItems.track
    if (!track) throw new Error('No track item')
    for (const body of [
      JSON.stringify({ kind: 'track', items: [] }),
      JSON.stringify({ kind: 'track', items: [track, track] }),
      JSON.stringify({ kind: 'album', items: passItems.track }),
      JSON.stringify({
        kind: 'track',
        items: Array.from(
          { length: MUSICBRAINZ_LOCAL_LOOKUP_BATCH_LIMIT + 1 },
          (_, index) => ({
            ...track,
            id: `track-${String(index)}`,
          }),
        ),
      }),
      JSON.stringify({
        kind: 'track',
        items: [{ ...track, identities: null }],
      }),
      JSON.stringify({ kind: 'track', items: passItems.track, timeoutMs: 100 }),
      JSON.stringify({ albums }),
      'not json',
    ]) {
      const response = await send('/v1/id-pass', { method: 'POST', body })
      expect(response.status).toBe(422)
      expect(await response.json()).toEqual({ message: 'Invalid lookup' })
    }
    expect(summaries.length).toBe(before)
  })

  it.each([
    ['missing', null],
    ['wrong', `${token}x`],
    ['empty', ''],
  ])('refuses a %s token on every route', async (_label, bearer) => {
    for (const [path, init] of [
      ['/v1/status', {}],
      ['/v1/lookup', { method: 'POST', body: JSON.stringify({ inputs }) }],
      ['/v1/anything', {}],
    ] as const) {
      const response = await send(path, init, bearer)
      expect(response.status).toBe(401)
      expect(await response.json()).toEqual({ message: 'Unauthorized' })
    }
  })

  it('refuses an oversize batch, an invalid lookup and an oversize body', async () => {
    const before = summaries.length
    const over = Array.from(
      { length: MUSICBRAINZ_LOCAL_LOOKUP_BATCH_LIMIT + 1 },
      (_, index) => ({ key: String(index), mbid: unknownMbid }),
    )
    for (const body of [
      JSON.stringify({ inputs: over }),
      JSON.stringify({ inputs: [{ key: 'a' }] }),
      JSON.stringify({ sql: 'select 1' }),
      'not json',
    ]) {
      const response = await send('/v1/lookup', { method: 'POST', body })
      expect(response.status).toBe(422)
    }
    const huge = await send('/v1/lookup', {
      method: 'POST',
      body: 'x'.repeat(MUSICBRAINZ_LOCAL_LOOKUP_BODY_LIMIT_BYTES + 1),
    })
    expect(huge.status).toBe(413)
    expect(summaries.length).toBe(before)
  })

  it('has no other route', async () => {
    for (const [path, method] of [
      ['/v1/lookup', 'GET'],
      ['/v1/status', 'POST'],
      ['/v1/sql', 'POST'],
      ['/', 'GET'],
    ] as const) {
      expect((await send(path, { method })).status).toBe(404)
    }
  })

  it('answers 20 lookups in parallel on two sessions', async () => {
    const responses = await Promise.all(
      Array.from({ length: 20 }, () =>
        send('/v1/lookup', {
          method: 'POST',
          body: JSON.stringify({ inputs }),
        }).then((response) => response.json()),
      ),
    )
    for (const body of responses) {
      expect(body).toMatchObject({ result: { status: 'ok' } })
    }
  })

  it.each(['0.0.0.0', 'localhost', '::1', '192.168.1.10', ''])(
    'refuses to listen on %j',
    async (host) => {
      expect(() => musicBrainzLookupServiceHost(host)).toThrow(
        'listens on 127.0.0.1 only',
      )
      await expect(
        startMusicBrainzLookupService({
          host,
          port: 0,
          sessions: started().pool,
          token,
          buildCommit: null,
        }),
      ).rejects.toThrow('listens on 127.0.0.1 only')
    },
  )
})

describe('the hosted client against the service', () => {
  it('answers what the service answers, through the hosted runtime', async () => {
    runtime.kind = 'cloudflare'
    runtime.url = started().fixture.connectionString
    try {
      const answer = await withMusicBrainzLocalLookupCarrier(
        carrierTo(origin),
        () => lookupMusicBrainzLocalRecordings(inputs),
      )
      const request = MusicBrainzLocalRecordingLookupRequestSchema.parse({
        inputs,
      })
      expect(withoutTime(answer)).toEqual(
        withoutTime(
          await answerMusicBrainzLocalRecordingLookup(started().pool, request),
        ),
      )
      const status = await withMusicBrainzLocalLookupCarrier(
        carrierTo(origin),
        readMusicBrainzLocalLookupStatus,
      )
      expect(MusicBrainzLocalLookupStatusSchema.parse(status)).toEqual({
        configured: true,
        carrier: 'service',
        reachable: true,
        reason: null,
        exportName: fixtureExport.exportName,
        contractVersion: MUSICBRAINZ_LOCAL_LOOKUP_CONTRACT_VERSION,
        buildCommit: 'fixture-commit',
        elapsedMs: expect.any(Number),
      })
    } finally {
      runtime.kind = 'node'
      runtime.url = undefined
    }
  })

  it('answers album credits as the service answers them, through the hosted client and runtime', async () => {
    const request = MusicBrainzLocalAlbumCreditLookupRequestSchema.parse({
      albums,
    })
    const local = albumsWithoutTime(
      await answerMusicBrainzLocalAlbumCreditLookup(started().pool, request),
    )
    const remote = createMusicBrainzLocalRemoteLookup()
    expect(
      albumsWithoutTime(await remote.albumCredits(carrierTo(origin), request)),
    ).toEqual(local)
    runtime.kind = 'cloudflare'
    runtime.url = started().fixture.connectionString
    try {
      const answer = await withMusicBrainzLocalLookupCarrier(
        carrierTo(origin),
        () => lookupMusicBrainzLocalAlbumCredits(albums),
      )
      expect(albumsWithoutTime(answer)).toEqual(local)
    } finally {
      runtime.kind = 'node'
      runtime.url = undefined
    }
  })

  it('answers ID pass items as the service answers them, through the hosted client and runtime', async () => {
    const request = MusicBrainzLocalIdPassLookupRequestSchema.parse({
      kind: 'track',
      items: passItems.track,
      timeoutMs: 10_000,
    })
    const local = passWithoutTime(
      await answerMusicBrainzLocalIdPassLookup(started().pool, request),
    )
    expect(local).toMatchObject({ status: 'ok' })
    const remote = createMusicBrainzLocalRemoteLookup()
    expect(
      passWithoutTime(await remote.idPass(carrierTo(origin), request)),
    ).toEqual(local)
    runtime.kind = 'cloudflare'
    runtime.url = started().fixture.connectionString
    try {
      const answer = await withMusicBrainzLocalLookupCarrier(
        carrierTo(origin),
        () =>
          lookupMusicBrainzLocalIdPass('track', passItems.track, {
            timeoutMs: 10_000,
          }),
      )
      expect(passWithoutTime(answer)).toEqual(local)
    } finally {
      runtime.kind = 'node'
      runtime.url = undefined
    }
  })

  it('answers out-of-date for the ID pass lookup alone from a service without its route', async () => {
    const remote = createMusicBrainzLocalRemoteLookup()
    // The real service, asked on a path it has no route for.
    const older: MusicBrainzLocalLookupCarrier = (path, init) =>
      fetch(
        `${origin()}${path === '/v1/id-pass' ? '/v1/id-pass-missing' : path}`,
        { ...init, headers: { authorization: `Bearer ${token}` } },
      )
    const request = MusicBrainzLocalIdPassLookupRequestSchema.parse({
      kind: 'artist',
      items: passItems.artist,
    })
    expect(await remote.idPass(older, request)).toEqual({
      status: 'unavailable',
      reason: 'out-of-date',
      retryAfterMs: null,
    })
    expect(
      await remote.lookup(
        older,
        MusicBrainzLocalRecordingLookupRequestSchema.parse({ inputs }),
      ),
    ).toMatchObject({ status: 'ok' })
    expect(
      await remote.albumCredits(
        older,
        MusicBrainzLocalAlbumCreditLookupRequestSchema.parse({ albums }),
      ),
    ).toMatchObject({ status: 'ok' })
  })

  it("answers error for an ID pass answer whose items are not the request's, in order", async () => {
    const errors = vi
      .spyOn(console, 'error')
      .mockImplementation(() => undefined)
    const request = MusicBrainzLocalIdPassLookupRequestSchema.parse({
      kind: 'track',
      items: passItems.track,
    })
    type Resolutions = Extract<
      MusicBrainzLocalIdPassLookupResult,
      { status: 'ok' }
    >['resolutions']
    const altered =
      (
        change: (resolutions: Resolutions) => unknown[],
      ): MusicBrainzLocalLookupCarrier =>
      async (path, init) => {
        const response = await carrierTo(origin)(path, init)
        if (path !== '/v1/id-pass') return response
        const answer = MusicBrainzLocalIdPassServiceAnswerSchema.parse(
          await response.json(),
        )
        if (answer.result.status !== 'ok') throw new Error('Not answered')
        return Response.json({
          ...answer,
          result: {
            ...answer.result,
            resolutions: change(answer.result.resolutions),
          },
        })
      }
    try {
      const changes: ((resolutions: Resolutions) => unknown[])[] = [
        (resolutions) => [...resolutions].reverse(),
        (resolutions) => resolutions.slice(1),
        (resolutions) =>
          resolutions.map((resolution) => ({ ...resolution, kind: 'artist' })),
      ]
      for (const change of changes) {
        const remote = createMusicBrainzLocalRemoteLookup()
        expect(await remote.idPass(altered(change), request)).toEqual({
          status: 'unavailable',
          reason: 'error',
          retryAfterMs: 30_000,
        })
        expect(
          await remote.lookup(
            carrierTo(origin),
            MusicBrainzLocalRecordingLookupRequestSchema.parse({ inputs }),
          ),
        ).toMatchObject({ status: 'ok' })
      }
    } finally {
      errors.mockRestore()
    }
  })

  it('reports the local database as the carrier where it is configured', async () => {
    runtime.url = started().fixture.connectionString
    try {
      expect(await readMusicBrainzLocalLookupStatus()).toMatchObject({
        configured: true,
        carrier: 'local',
        reachable: true,
        exportName: fixtureExport.exportName,
      })
    } finally {
      runtime.url = undefined
    }
  })

  it('answers error for a wrong token', async () => {
    const remote = createMusicBrainzLocalRemoteLookup()
    const request = MusicBrainzLocalRecordingLookupRequestSchema.parse({
      inputs,
    })
    const errors = vi
      .spyOn(console, 'error')
      .mockImplementation(() => undefined)
    expect(
      await remote.lookup(carrierTo(origin, `${token}x`), request),
    ).toEqual({
      status: 'unavailable',
      reason: 'error',
      retryAfterMs: 30_000,
    })
    errors.mockRestore()
  })

  it('answers unreachable in under a second once the service has stopped, and at once after that', async () => {
    const own = await startMusicBrainzLookupService({
      host: '127.0.0.1',
      port: 0,
      sessions: started().pool,
      token,
      buildCommit: null,
    })
    const base = () => `http://127.0.0.1:${String(own.port)}`
    const remote = createMusicBrainzLocalRemoteLookup()
    const request = MusicBrainzLocalRecordingLookupRequestSchema.parse({
      inputs,
    })
    expect(await remote.lookup(carrierTo(base), request)).toMatchObject({
      status: 'ok',
    })
    await own.close()
    const away = createMusicBrainzLocalRemoteLookup()
    const first = performance.now()
    expect(await away.lookup(carrierTo(base), request)).toEqual({
      status: 'unavailable',
      reason: 'unreachable',
      retryAfterMs: 30_000,
    })
    expect(performance.now() - first).toBeLessThan(1_000)
    const second = performance.now()
    expect(await away.lookup(carrierTo(base), request)).toMatchObject({
      reason: 'unreachable',
    })
    expect(performance.now() - second).toBeLessThan(50)
  })
})
