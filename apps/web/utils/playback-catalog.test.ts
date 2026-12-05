import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { test } from 'node:test'
import { PlaybackCatalogItemSchema } from '@repo/schemas/playback'
import { toast } from '@repo/ui/components/ui/sonner'
import { createPlaybackCatalogRecorder } from './playback-catalog'

test('a later playback observation retries the failed write and clears its notice', async (t) => {
  const item = PlaybackCatalogItemSchema.parse({
    kind: 'track',
    spotifyId: 'synthetictrack00000000',
    title: 'Synthetic recording',
    artists: [],
  })
  const bodies: unknown[] = []
  const fetch = t.mock.method(
    globalThis,
    'fetch',
    async (_url: RequestInfo | URL, init?: RequestInit) => {
      bodies.push(init?.body)
      return bodies.length === 1
        ? Response.json(
            { statusCode: 503, message: 'The library is busy.' },
            { status: 503 },
          )
        : Response.json({ statusCode: 200, message: 'OK', data: { items: [] } })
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
