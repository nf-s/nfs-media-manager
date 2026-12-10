import { beforeEach, describe, expect, it, vi } from 'vitest'
import { MUSICBRAINZ_LOCAL_LOOKUP_BATCH_LIMIT } from '@repo/schemas/musicbrainz-local'

const runtime = vi.hoisted(() => {
  const state: {
    kind: 'node' | 'cloudflare'
    url: string | undefined
    pools: string[]
    connect: () => Promise<never>
  } = {
    kind: 'node',
    url: undefined,
    pools: [],
    connect: () => Promise.reject(new Error('No session')),
  }
  return state
})

vi.mock('@/env', () => ({
  env: {
    get RUNTIME_KIND() {
      return runtime.kind
    },
    get MUSICBRAINZ_LOCAL_DATABASE_URL() {
      return runtime.url
    },
  },
}))
vi.mock('./database', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./database')>()),
  musicBrainzLocalLookupPool: (url: string) => {
    runtime.pools.push(url)
    return { connect: () => runtime.connect() }
  },
}))

import {
  lookupMusicBrainzLocalRecordings,
  readMusicBrainzLocalLookupStatus,
} from './lookup'
import { withMusicBrainzLocalLookupCarrier } from './remote'

const mbid = '00000000-0000-4000-8000-0000000000a1'
const url = 'postgres://fixture@127.0.0.1:1/fixture'
const notConfigured = {
  status: 'unavailable',
  reason: 'not-configured',
  retryAfterMs: null,
}

beforeEach(() => {
  runtime.kind = 'node'
  runtime.url = undefined
  runtime.pools.length = 0
})

describe('lookupMusicBrainzLocalRecordings', () => {
  it('is unavailable, without a session, where no local database is configured', async () => {
    expect(
      await lookupMusicBrainzLocalRecordings([{ key: 'a', mbid }]),
    ).toEqual(notConfigured)
    expect(runtime.pools).toEqual([])
  })

  it('is unavailable on the hosted runtime even with a database URL', async () => {
    runtime.kind = 'cloudflare'
    runtime.url = url
    expect(
      await lookupMusicBrainzLocalRecordings([
        { key: 'a', artist: 'Marla Quince', title: 'Night Ferry' },
      ]),
    ).toEqual(notConfigured)
    expect(runtime.pools).toEqual([])
  })

  it('throws for invalid input whether or not a database is configured', async () => {
    const over = Array.from(
      { length: MUSICBRAINZ_LOCAL_LOOKUP_BATCH_LIMIT + 1 },
      (_, index) => ({ key: String(index), mbid }),
    )
    await expect(lookupMusicBrainzLocalRecordings(over)).rejects.toThrow()
    await expect(
      lookupMusicBrainzLocalRecordings([{ key: 'a' }]),
    ).rejects.toThrow()
    await expect(
      lookupMusicBrainzLocalRecordings([{ key: 'a', mbid }], { timeoutMs: 1 }),
    ).rejects.toThrow()
    expect(
      await lookupMusicBrainzLocalRecordings(
        over.slice(0, MUSICBRAINZ_LOCAL_LOOKUP_BATCH_LIMIT),
      ),
    ).toEqual(notConfigured)
  })

  it('opens one pool where the database is configured and answers unreachable when it refuses', async () => {
    runtime.url = url
    runtime.connect = () =>
      Promise.reject(
        Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }),
      )
    const unreachable = {
      status: 'unavailable',
      reason: 'unreachable',
      retryAfterMs: 30_000,
    }
    expect(
      await lookupMusicBrainzLocalRecordings([{ key: 'a', mbid }]),
    ).toEqual(unreachable)
    expect(
      await lookupMusicBrainzLocalRecordings([{ key: 'b', mbid }]),
    ).toEqual(unreachable)
    expect(runtime.pools).toEqual([url])
  })

  it('behaves on the hosted runtime with nothing configured as before the service existed', async () => {
    runtime.kind = 'cloudflare'
    const answers = await withMusicBrainzLocalLookupCarrier(null, () =>
      Promise.all([
        lookupMusicBrainzLocalRecordings([{ key: 'a', mbid }]),
        readMusicBrainzLocalLookupStatus(),
      ]),
    )
    expect(answers[0]).toEqual(notConfigured)
    expect(answers[1]).toMatchObject({
      configured: false,
      carrier: null,
      reachable: false,
      reason: 'not-configured',
    })
    expect(runtime.pools).toEqual([])
  })

  it('sends the lookup to the service on the hosted runtime when a carrier is supplied', async () => {
    runtime.kind = 'cloudflare'
    runtime.url = url
    const paths: string[] = []
    const answer = await withMusicBrainzLocalLookupCarrier(
      (path) => {
        paths.push(path)
        return Promise.reject(new Error('connection refused'))
      },
      () => lookupMusicBrainzLocalRecordings([{ key: 'a', mbid }]),
    )
    expect(answer).toMatchObject({
      status: 'unavailable',
      reason: 'unreachable',
    })
    expect(paths).toEqual(['/v1/status'])
    expect(runtime.pools).toEqual([])
  })
})
