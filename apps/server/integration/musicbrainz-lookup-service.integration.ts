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

import { musicBrainzLocalLookupPool } from '@/services/musicbrainz-local/database'
import { answerMusicBrainzLocalAlbumCreditLookup } from '@/services/musicbrainz-local/album-credits'
import {
  answerMusicBrainzLocalRecordingLookup,
  lookupMusicBrainzLocalAlbumCredits,
  lookupMusicBrainzLocalRecordings,
  readMusicBrainzLocalLookupStatus,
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

const withoutTime = (result: MusicBrainzLocalRecordingLookupResult) =>
  result.status === 'ok' ? { ...result, elapsedMs: 0 } : result
const albumsWithoutTime = (result: MusicBrainzLocalAlbumCreditLookupResult) =>
  result.status === 'ok' ? { ...result, elapsedMs: 0 } : result

beforeAll(async () => {
  fixture = await createMusicBrainzLocalFixture({
    host: env.DATABASE_HOST,
    port: env.DATABASE_PORT,
    user: env.DATABASE_USER,
    password: env.DATABASE_PASSWORD,
    database: env.DATABASE_NAME,
  })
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
