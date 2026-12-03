import { beforeEach, describe, expect, it, vi } from 'vitest'

const settings = vi.hoisted(() => {
  const state: Record<string, string | undefined> = {}
  return state
})

vi.mock('@/env', () => ({
  env: new Proxy(
    {},
    {
      get: (_target, name) =>
        typeof name === 'string' ? settings[name] : undefined,
    },
  ),
}))

import { musicBrainzLookupCarrier } from './musicbrainz-lookup'

const token = 'fixture-lookup-token-0123456789abcdef'
const signal = new AbortController().signal
const requests: Request[] = []

function record(input: RequestInfo | URL, init?: RequestInit) {
  requests.push(new Request(input, init))
  return Promise.resolve(Response.json({ ok: true }))
}

const binding: Fetcher = {
  fetch: record,
  connect: () => {
    throw new Error('Not used')
  },
}

beforeEach(() => {
  for (const name of Object.keys(settings)) settings[name] = undefined
  requests.length = 0
  vi.unstubAllGlobals()
})

describe('musicBrainzLookupCarrier', () => {
  it('is null without the token, the binding or an address', () => {
    expect(musicBrainzLookupCarrier({})).toBeNull()
    expect(musicBrainzLookupCarrier({ MUSICBRAINZ_LOOKUP: binding })).toBeNull()
    settings['MUSICBRAINZ_LOOKUP_TOKEN'] = token
    expect(musicBrainzLookupCarrier({})).toBeNull()
  })

  it('sends through the service binding with the bearer token', async () => {
    settings['MUSICBRAINZ_LOOKUP_TOKEN'] = token
    settings['MUSICBRAINZ_LOOKUP_URL'] = 'https://lookup.example.invalid'
    const carrier = musicBrainzLookupCarrier({ MUSICBRAINZ_LOOKUP: binding })
    await carrier?.('/v1/lookup', { method: 'POST', body: '{}', signal })
    expect(requests.map((request) => new URL(request.url).pathname)).toEqual([
      '/v1/lookup',
    ])
    expect(requests[0]?.method).toBe('POST')
    expect(requests[0]?.headers.get('authorization')).toBe(`Bearer ${token}`)
  })

  it('sends to the address with the Access service token when there is no binding', async () => {
    vi.stubGlobal('fetch', record)
    settings['MUSICBRAINZ_LOOKUP_TOKEN'] = token
    settings['MUSICBRAINZ_LOOKUP_URL'] = 'https://lookup.example.invalid'
    settings['MUSICBRAINZ_LOOKUP_ACCESS_CLIENT_ID'] = 'fixture-client'
    settings['MUSICBRAINZ_LOOKUP_ACCESS_CLIENT_SECRET'] = 'fixture-secret'
    await musicBrainzLookupCarrier({})?.('/v1/status', {
      method: 'GET',
      signal,
    })
    expect(requests[0]?.url).toBe('https://lookup.example.invalid/v1/status')
    expect(requests[0]?.headers.get('authorization')).toBe(`Bearer ${token}`)
    expect(requests[0]?.headers.get('cf-access-client-id')).toBe(
      'fixture-client',
    )
    expect(requests[0]?.headers.get('cf-access-client-secret')).toBe(
      'fixture-secret',
    )
  })
})
