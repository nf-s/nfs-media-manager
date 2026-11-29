import assert from 'node:assert/strict'
import { test } from 'node:test'
import { z } from 'zod'
import { SONOS_PAGE_HEADER, SonosPageHeaderSchema } from '@repo/schemas/sonos'
import { createSessionApi } from './playback-sync'
import { fetchApiData } from './api'
import { libraryWriteState } from './library-writes'

test('Sonos reads from one page share a diagnostic ID and report its current visibility', async (t) => {
  const document = { visibilityState: 'visible' }
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: document,
  })
  t.after(() => {
    Reflect.deleteProperty(globalThis, 'document')
  })
  const pages: Array<string | null> = []
  t.mock.method(
    globalThis,
    'fetch',
    async (_url: string, init: RequestInit) => {
      pages.push(new Headers(init.headers).get(SONOS_PAGE_HEADER))
      return Response.json({ statusCode: 200, message: 'OK', data: 'ok' })
    },
  )
  await fetchApiData('', '/api/v1/sonos/rooms', z.string())
  document.visibilityState = 'hidden'
  await fetchApiData('', '/api/v1/sonos/groups/example/state', z.string())
  await fetchApiData('', '/api/v1/playback/session', z.string(), {
    method: 'POST',
  })
  await fetchApiData('', '/api/v1/healthcheck', z.string())
  const [page, visibility] = SonosPageHeaderSchema.parse(pages[0])
  assert.equal(visibility, 'visible')
  assert.deepEqual(SonosPageHeaderSchema.parse(pages[1]), [page, 'hidden'])
  assert.deepEqual(SonosPageHeaderSchema.parse(pages[2]), [page, 'hidden'])
  assert.equal(pages[3], null)
})

test('a newer player can share Spotify with an older API and detects a server upgrade', async (t) => {
  const api = createSessionApi('')
  const input = {
    clientId: 'test-player',
    clientName: 'Fixture',
    revision: 0,
    claim: false,
    sonosManaged: true,
  } satisfies Parameters<typeof api.sync>[0]
  const calls: boolean[] = []
  let upgraded = false
  t.mock.method(
    globalThis,
    'fetch',
    async (_url: string, init: RequestInit) => {
      const body = z
        .object({ sonosManaged: z.boolean().optional() })
        .parse(JSON.parse(String(init.body)))
      calls.push(body.sonosManaged === true)
      if (body.sonosManaged && !upgraded)
        return Response.json(
          {
            statusCode: 422,
            message: 'Validation Error',
            data: { issues: [{ code: 'unrecognized_keys', path: '(root)' }] },
          },
          { status: 422 },
        )
      return Response.json({
        statusCode: 200,
        message: 'OK',
        data: {
          role: 'driver',
          driver: null,
          changed: false,
          revision: 0,
          state: null,
          ...(upgraded && { sonosManaged: Boolean(body.sonosManaged) }),
        },
      })
    },
  )
  assert.equal((await api.sync(input)).sonosManaged, undefined)
  assert.equal((await api.sync(input)).sonosManaged, undefined)
  upgraded = true
  assert.equal((await api.sync(input)).sonosManaged, false)
  assert.equal((await api.sync(input)).sonosManaged, true)
  assert.deepEqual(calls, [true, false, false, false, true])
})

const errorData = {
  status: 409,
  schema: z.object({ code: z.literal('known-conflict'), targetId: z.string() }),
}
const conflict = {
  statusCode: 409,
  message: 'Recordings conflict.',
  data: { code: 'known-conflict', targetId: 'existing-item' },
}

test('API requests opt in to validated error details for a specific status', async (t) => {
  t.mock.method(
    globalThis,
    'fetch',
    async (_url: string, init: RequestInit) => {
      assert.equal(init.method, 'POST')
      assert.equal(Object.hasOwn(init, 'errorData'), false)
      return Response.json(
        {
          ...conflict,
          data: { ...conflict.data, extra: 'field outside the schema' },
        },
        { status: 409 },
      )
    },
  )

  await assert.rejects(
    fetchApiData('', '/accept', z.string(), { method: 'POST', errorData }),
    (error: unknown) => {
      assert.deepEqual(error, conflict)
      return true
    },
  )
})

test('API errors preserve generic fields with missing opt-in, mismatched status or invalid details', async (t) => {
  const { data, ...expected } = conflict
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json(conflict, { status: 409 }),
  )
  const checkError = (error: unknown) => {
    assert.deepEqual(error, expected)
    return true
  }
  await assert.rejects(fetchApiData('', '/accept', z.string()), checkError)

  t.mock.restoreAll()
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json(conflict, { status: 500 }),
  )
  await assert.rejects(
    fetchApiData('', '/accept', z.string(), { errorData }),
    checkError,
  )

  t.mock.restoreAll()
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ ...conflict, data: { code: data.code } }, { status: 409 }),
  )
  await assert.rejects(
    fetchApiData('', '/accept', z.string(), { errorData }),
    checkError,
  )
})

test('library writes are pending while a non-GET request runs and settle when it fails', async (t) => {
  const pendingDuringFetch: number[] = []
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    pendingDuringFetch.push(libraryWriteState().pending)
    return url.endsWith('/fails')
      ? Response.json({ statusCode: 500, message: 'Failed' }, { status: 500 })
      : Response.json({ statusCode: 200, message: 'OK', data: 'ok' })
  })
  for (const method of ['POST', 'PATCH', 'DELETE'])
    await fetchApiData('', '/api/v1/tracks/track-1/tags', z.string(), {
      method,
    })
  await assert.rejects(
    fetchApiData('', '/api/v1/tracks/fails', z.string(), { method: 'POST' }),
  )
  assert.deepEqual(pendingDuringFetch, [1, 1, 1, 1])
  assert.equal(libraryWriteState().pending, 0)
  const generation = libraryWriteState().generation
  await fetchApiData('', '/api/v1/tracks/track-1', z.string())
  await fetchApiData('', '/api/v1/tracks/track-1', z.string(), {
    method: 'HEAD',
  })
  const reads = [
    '/api/v1/playback/session',
    '/api/v1/playback/session/release',
    '/api/v1/sonos/groups/example/play',
    '/api/v1/ai/search',
    '/api/v1/search/provider',
    '/api/v1/ratings/report',
    '/api/v1/lastfm/scrobbles',
    '/api/v1/spotify/playback/token',
    '/api/v1/manual-add/membership',
    '/api/v1/tidal/tracks/match/status',
    '/api/v1/spotify/tracks/search/status',
    '/api/v1/sonovault/tracks/lookup/status',
    '/api/v1/sonovault/tracks/candidates/status',
  ]
  for (const path of reads)
    await fetchApiData('', path, z.string(), { method: 'POST' })
  assert.deepEqual(
    pendingDuringFetch.slice(4),
    Array.from({ length: reads.length + 2 }, () => 0),
  )
  assert.equal(libraryWriteState().generation, generation)
  // A path that only begins like one of them is a write: a track's ID can be any text.
  for (const path of [
    '/api/v1/tidal/tracks/match/status/accept',
    '/api/v1/sonovault/tracks/candidates/status/reject',
    '/api/v1/playback/catalog',
    '/api/v1/manual-add/add',
  ])
    await fetchApiData('', path, z.string(), { method: 'POST' })
  assert.deepEqual(pendingDuringFetch.slice(-4), [1, 1, 1, 1])
})
