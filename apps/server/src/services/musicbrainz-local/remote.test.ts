import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  MUSICBRAINZ_LOCAL_LOOKUP_CONTRACT_VERSION,
  MusicBrainzLocalRecordingLookupRequestSchema,
  type MusicBrainzLocalRecordingLookupResult,
} from '@repo/schemas/musicbrainz-local'
import {
  createMusicBrainzLocalRemoteLookup,
  MUSICBRAINZ_LOOKUP_BACKOFF_MS,
  MUSICBRAINZ_LOOKUP_PROBE_AFTER_MS,
  MUSICBRAINZ_LOOKUP_PROBE_TIMEOUT_MS,
  type MusicBrainzLocalLookupCarrier,
} from './remote'

const mbid = '00000000-0000-4000-8000-0000000000a1'
const request = MusicBrainzLocalRecordingLookupRequestSchema.parse({
  inputs: [{ key: 'a', mbid }],
})
const answered: MusicBrainzLocalRecordingLookupResult = {
  status: 'ok',
  exportName: 'fixture-export',
  elapsedMs: 12,
  results: [
    { key: 'a', outcome: 'unmatched', truncated: false, recordings: [] },
  ],
}
const status = {
  contractVersion: MUSICBRAINZ_LOCAL_LOOKUP_CONTRACT_VERSION,
  exportName: 'fixture-export',
  buildCommit: 'fixture',
}

const json = (body: unknown, init?: ResponseInit) =>
  Promise.resolve(Response.json(body, init))
const never = (_path: string, init: { signal: AbortSignal }) =>
  new Promise<Response>((_resolve, reject) => {
    init.signal.addEventListener('abort', () => {
      reject(new Error('aborted'))
    })
  })

/** A carrier answering like a current service, with its calls recorded. */
function service(
  overrides: Partial<
    Record<'/v1/lookup' | '/v1/status', MusicBrainzLocalLookupCarrier>
  > = {},
) {
  const calls: string[] = []
  const carrier: MusicBrainzLocalLookupCarrier = (path, init) => {
    calls.push(path)
    const override = overrides[path]
    if (override) return override(path, init)
    return path === '/v1/status'
      ? json(status)
      : json({
          contractVersion: MUSICBRAINZ_LOCAL_LOOKUP_CONTRACT_VERSION,
          result: answered,
        })
  }
  return { calls, carrier }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('the lookup service client', () => {
  it('probes first, then answers without probing while the service keeps answering', async () => {
    const remote = createMusicBrainzLocalRemoteLookup()
    const { calls, carrier } = service()
    expect(await remote.lookup(carrier, request)).toEqual(answered)
    await vi.advanceTimersByTimeAsync(MUSICBRAINZ_LOOKUP_PROBE_AFTER_MS - 1)
    expect(await remote.lookup(carrier, request)).toEqual(answered)
    expect(calls).toEqual(['/v1/status', '/v1/lookup', '/v1/lookup'])
    await vi.advanceTimersByTimeAsync(MUSICBRAINZ_LOOKUP_PROBE_AFTER_MS + 1)
    await remote.lookup(carrier, request)
    expect(calls.slice(3)).toEqual(['/v1/status', '/v1/lookup'])
  })

  it('answers unreachable within the probe deadline when the service does not answer, then holds off for 30 s', async () => {
    const remote = createMusicBrainzLocalRemoteLookup()
    const { calls, carrier } = service({ '/v1/status': never })
    const pending = remote.lookup(carrier, request)
    await vi.advanceTimersByTimeAsync(MUSICBRAINZ_LOOKUP_PROBE_TIMEOUT_MS)
    expect(await pending).toEqual({
      status: 'unavailable',
      reason: 'unreachable',
      retryAfterMs: MUSICBRAINZ_LOOKUP_BACKOFF_MS,
    })
    await vi.advanceTimersByTimeAsync(10_000)
    expect(await remote.lookup(carrier, request)).toEqual({
      status: 'unavailable',
      reason: 'unreachable',
      retryAfterMs: MUSICBRAINZ_LOOKUP_BACKOFF_MS - 10_000,
    })
    expect(calls).toEqual(['/v1/status'])
    await vi.advanceTimersByTimeAsync(MUSICBRAINZ_LOOKUP_BACKOFF_MS - 10_000)
    void remote.lookup(carrier, request)
    expect(calls).toEqual(['/v1/status', '/v1/status'])
    await vi.advanceTimersByTimeAsync(MUSICBRAINZ_LOOKUP_PROBE_TIMEOUT_MS)
  })

  it('answers unreachable at once when the carrier cannot connect', async () => {
    const remote = createMusicBrainzLocalRemoteLookup()
    const { carrier } = service({
      '/v1/status': () => Promise.reject(new Error('connection refused')),
    })
    expect(await remote.lookup(carrier, request)).toMatchObject({
      reason: 'unreachable',
    })
  })

  it('shares one probe between lookups that start together', async () => {
    const remote = createMusicBrainzLocalRemoteLookup()
    const { calls, carrier } = service()
    await Promise.all([
      remote.lookup(carrier, request),
      remote.lookup(carrier, request),
      remote.lookup(carrier, request),
    ])
    expect(calls.filter((path) => path === '/v1/status')).toHaveLength(1)
  })

  it.each([
    [530, 'unreachable'],
    [502, 'unreachable'],
    [401, 'error'],
    [500, 'error'],
  ] as const)(
    'reads HTTP %i from the tunnel or service as %s',
    async (code, reason) => {
      const remote = createMusicBrainzLocalRemoteLookup()
      const { carrier } = service({
        '/v1/lookup': () => json({ message: 'no' }, { status: code }),
      })
      expect(await remote.lookup(carrier, request)).toEqual({
        status: 'unavailable',
        reason,
        retryAfterMs: MUSICBRAINZ_LOOKUP_BACKOFF_MS,
      })
    },
  )

  it.each([
    MUSICBRAINZ_LOCAL_LOOKUP_CONTRACT_VERSION - 1,
    MUSICBRAINZ_LOCAL_LOOKUP_CONTRACT_VERSION + 1,
  ])(
    'answers out-of-date for a service on contract version %i',
    async (version) => {
      const remote = createMusicBrainzLocalRemoteLookup()
      const { calls, carrier } = service({
        '/v1/status': () => json({ ...status, contractVersion: version }),
      })
      const outOfDate = {
        status: 'unavailable',
        reason: 'out-of-date',
        retryAfterMs: null,
      }
      expect(await remote.lookup(carrier, request)).toEqual(outOfDate)
      expect(await remote.lookup(carrier, request)).toEqual(outOfDate)
      expect(calls).toEqual(['/v1/status'])
    },
  )

  it('answers out-of-date when the lookup answer carries another version', async () => {
    const remote = createMusicBrainzLocalRemoteLookup()
    const { carrier } = service({
      '/v1/lookup': () =>
        json({ contractVersion: 2, result: { any: 'shape' } }),
    })
    expect(await remote.lookup(carrier, request)).toMatchObject({
      reason: 'out-of-date',
    })
  })

  it('answers error for an answer that does not fit the contract or the request', async () => {
    for (const result of [
      { status: 'ok' },
      { ...answered, results: [{ ...answered.results[0], key: 'b' }] },
    ]) {
      const remote = createMusicBrainzLocalRemoteLookup()
      const { carrier } = service({
        '/v1/lookup': () =>
          json({
            contractVersion: MUSICBRAINZ_LOCAL_LOOKUP_CONTRACT_VERSION,
            result,
          }),
      })
      expect(await remote.lookup(carrier, request)).toMatchObject({
        reason: 'error',
      })
    }
  })

  it('answers timeout at the deadline when the lookup is not answered, and holds off', async () => {
    const remote = createMusicBrainzLocalRemoteLookup()
    const { calls, carrier } = service({ '/v1/lookup': never })
    const pending = remote.lookup(carrier, request)
    await vi.advanceTimersByTimeAsync(request.timeoutMs)
    expect(await pending).toEqual({
      status: 'unavailable',
      reason: 'timeout',
      retryAfterMs: MUSICBRAINZ_LOOKUP_BACKOFF_MS,
    })
    expect(await remote.lookup(carrier, request)).toMatchObject({
      reason: 'timeout',
    })
    expect(calls).toEqual(['/v1/status', '/v1/lookup'])
  })

  it('sends the service the deadline less the time spent and a margin', async () => {
    const remote = createMusicBrainzLocalRemoteLookup()
    const bodies: unknown[] = []
    const { carrier } = service({
      '/v1/lookup': (_path, init) => {
        bodies.push(JSON.parse(init.body ?? 'null'))
        return json({
          contractVersion: MUSICBRAINZ_LOCAL_LOOKUP_CONTRACT_VERSION,
          result: answered,
        })
      },
    })
    await remote.lookup(carrier, request)
    expect(
      await remote.lookup(carrier, { ...request, timeoutMs: 600 }),
    ).toEqual(answered)
    expect(bodies).toEqual([
      { inputs: request.inputs, timeoutMs: 3_700 },
      { inputs: request.inputs, timeoutMs: 500 },
    ])
  })

  it('sends a short lookup after a cold probe, and does not hold off when its deadline runs out', async () => {
    const remote = createMusicBrainzLocalRemoteLookup()
    let slow = false
    const { calls, carrier } = service({
      '/v1/status': () =>
        new Promise((resolve) => {
          setTimeout(() => {
            resolve(Response.json(status))
          }, 5)
        }),
      '/v1/lookup': (_path, init) =>
        slow
          ? never(_path, init)
          : json({
              contractVersion: MUSICBRAINZ_LOCAL_LOOKUP_CONTRACT_VERSION,
              result: answered,
            }),
    })
    const cold = remote.lookup(carrier, { ...request, timeoutMs: 500 })
    await vi.advanceTimersByTimeAsync(5)
    expect(await cold).toEqual(answered)
    slow = true
    const short = remote.lookup(carrier, { ...request, timeoutMs: 500 })
    await vi.advanceTimersByTimeAsync(500)
    expect(await short).toEqual({
      status: 'unavailable',
      reason: 'timeout',
      retryAfterMs: 0,
    })
    slow = false
    expect(await remote.lookup(carrier, request)).toEqual(answered)
    expect(calls).toEqual([
      '/v1/status',
      '/v1/lookup',
      '/v1/lookup',
      '/v1/lookup',
    ])
  })

  it('holds off when the service answers that its database is unreachable, not when it ran out of time', async () => {
    for (const [reason, holds] of [
      ['unreachable', true],
      ['timeout', false],
    ] as const) {
      const remote = createMusicBrainzLocalRemoteLookup()
      const result = {
        status: 'unavailable',
        reason,
        retryAfterMs: reason === 'timeout' ? 0 : 30_000,
      }
      const { calls, carrier } = service({
        '/v1/lookup': () =>
          json({
            contractVersion: MUSICBRAINZ_LOCAL_LOOKUP_CONTRACT_VERSION,
            result,
          }),
      })
      expect(await remote.lookup(carrier, request)).toEqual(result)
      await remote.lookup(carrier, request)
      expect(calls).toHaveLength(holds ? 2 : 3)
    }
  })

  it('reports status by probing every time, and a good probe ends the hold', async () => {
    const remote = createMusicBrainzLocalRemoteLookup()
    let up = false
    const { calls, carrier } = service({
      '/v1/status': () =>
        up ? json(status) : Promise.reject(new Error('connection refused')),
    })
    expect(await remote.status(carrier)).toMatchObject({
      ok: false,
      reason: 'unreachable',
    })
    up = true
    expect(await remote.status(carrier)).toMatchObject({ ok: true, status })
    expect(await remote.lookup(carrier, request)).toEqual(answered)
    expect(calls).toEqual(['/v1/status', '/v1/status', '/v1/lookup'])
  })
})
