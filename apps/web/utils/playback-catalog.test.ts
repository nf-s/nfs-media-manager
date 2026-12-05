import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { test } from 'node:test'
import { PlaybackCatalogItemSchema } from '@repo/schemas/playback'
import { toast } from '@repo/ui/components/ui/sonner'
import { createPlaybackCatalogRecorder } from './playback-catalog'

const item = PlaybackCatalogItemSchema.parse({
  kind: 'track',
  spotifyId: 'synthetictrack00000000',
  title: 'Synthetic recording',
  artists: [],
})

function busy() {
  return Response.json(
    {
      statusCode: 503,
      message: 'Temporarily unavailable',
      data: { reason: 'catalog-write-busy' },
    },
    { status: 503 },
  )
}

function saved() {
  return Response.json({ statusCode: 200, message: 'OK', data: { items: [] } })
}

test('a later playback observation retries a genuine save failure and clears its notice', async (t) => {
  const bodies: unknown[] = []
  const fetch = t.mock.method(
    globalThis,
    'fetch',
    async (_url: RequestInfo | URL, init?: RequestInit) => {
      bodies.push(init?.body)
      return bodies.length === 1
        ? Response.json(
            { statusCode: 503, message: 'Temporarily unavailable' },
            { status: 503 },
          )
        : saved()
    },
  )
  const notify = t.mock.method(toast, 'error', () => 42)
  const dismiss = t.mock.method(toast, 'dismiss', () => 42)
  const observe = createPlaybackCatalogRecorder('https://fixture.invalid')
  observe('playback-recovery', [item])
  await setImmediate()
  assert.equal(notify.mock.callCount(), 1)
  observe('playback-recovery', [item])
  await setImmediate()
  assert.equal(fetch.mock.callCount(), 2)
  assert.equal(bodies[0], bodies[1])
  assert.deepEqual(
    dismiss.mock.calls.map(({ arguments: args }) => args),
    [[42]],
  )
  observe('playback-recovery', [item])
  assert.equal(fetch.mock.callCount(), 2)
})

test('a busy background batch retries quietly and remains eligible after both attempts fail', async (t) => {
  const bodies: unknown[] = []
  let resubmitted = () => {}
  const secondAttempt = new Promise<void>((resolve) => {
    resubmitted = resolve
  })
  const fetch = t.mock.method(
    globalThis,
    'fetch',
    async (_url: RequestInfo | URL, init?: RequestInit) => {
      bodies.push(init?.body)
      if (bodies.length === 2) resubmitted()
      return bodies.length <= 2 ? busy() : saved()
    },
  )
  const notify = t.mock.method(toast, 'error', () => 42)
  const observe = createPlaybackCatalogRecorder('https://fixture.invalid')
  observe('playback-recovery', [item])
  await secondAttempt
  await setImmediate()
  assert.equal(fetch.mock.callCount(), 2)
  assert.equal(notify.mock.callCount(), 0)
  observe('playback-recovery', [item])
  await setImmediate()
  assert.deepEqual(bodies, [bodies[0], bodies[0], bodies[0]])
  observe('playback-recovery', [item])
  await setImmediate()
  assert.equal(fetch.mock.callCount(), 3)
})

test('background catalog writes wait for an earlier batch in the same player', async (t) => {
  let release = () => {}
  const first = new Promise<Response>((resolve) => {
    release = () => resolve(saved())
  })
  const fetch = t.mock.method(globalThis, 'fetch', () =>
    fetch.mock.callCount() === 0 ? first : Promise.resolve(saved()),
  )
  const observe = createPlaybackCatalogRecorder('https://fixture.invalid')
  observe('playback-recovery', [item])
  observe('playback-queue', [item])
  await setImmediate()
  assert.equal(fetch.mock.callCount(), 1)
  release()
  await setImmediate()
  assert.equal(fetch.mock.callCount(), 2)
})
